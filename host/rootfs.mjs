// SPDX-License-Identifier: MIT
/**
 * In-memory file tree served by host/fs9p.mjs.
 *
 * Every node carries the Plan 9 Dir attributes (name, mode with DMDIR and
 * friends, uid, gid, muid, atime, mtime, a unique stable qid path and a
 * version that bumps on modification). A file's content is a growable byte
 * buffer or a lazy source, `() => Uint8Array | Promise<Uint8Array>`,
 * resolved on first open/read (that is what makes fs9p replies async).
 *
 * Buffers handed to the tree (writeFile with a Uint8Array, tar members,
 * lazy results) are borrowed, not copied: the tree never writes into them;
 * the first modification copies the file into a buffer of its own.
 *
 * A lazy file written with `refetch` (the root image's manifest files,
 * host/rootimage.mjs) has a source that can be called again: once loaded,
 * its content counts against the tree's `budget` (LAZY_BUDGET), and the
 * least recently used of those that no fid has open (`Node.opens`) are
 * dropped back to lazy when the loaded total is over it. A refetchable
 * file that is written, truncated or replaced is the tree's own from then
 * on (its `source` is gone) and is never dropped. `onLoad` hears every
 * call of a lazy source (tools/rootuse.mjs records what a boot opens).
 *
 * @module rootfs
 */

import { untar, isGzip } from './tar.mjs';

export const DMDIR = 0x80000000;
export const DMAPPEND = 0x40000000;
export const DMEXCL = 0x20000000;
export const DMTMP = 0x04000000;
/** Mode bits a node may carry: DMDIR|DMAPPEND|DMEXCL|DMTMP|0777. */
export const DMVALID = (DMDIR | DMAPPEND | DMEXCL | DMTMP | 0o777) >>> 0;

export const QTDIR = 0x80;
export const QTAPPEND = 0x40;
export const QTEXCL = 0x20;
export const QTTMP = 0x04;

const EMPTY = new Uint8Array(0);
const utf8 = new TextEncoder();

/**
 * Bytes of loaded refetchable content (files that can be fetched again) a
 * tree keeps by default; beyond it the least recently used, unopened ones
 * go back to lazy. A tab that reads all of /lib keeps at most this much of
 * it (plus what programs hold open).
 */
export const LAZY_BUDGET = 64 << 20;

/**
 * @typedef {() => (Uint8Array | Promise<Uint8Array>)} LazySource
 * @typedef {Uint8Array | ArrayBuffer | string | LazySource} FileData
 *
 * @typedef {object} NodeOpts
 * @property {number} [mode]   permission bits (0777 part; DMAPPEND/DMEXCL/DMTMP also honoured)
 * @property {string} [uid]
 * @property {string} [gid]
 * @property {string} [muid]
 * @property {number} [mtime]  seconds since the epoch
 * @property {boolean} [parents] create missing parent directories (default true)
 *
 * @typedef {NodeOpts & { length?: number, refetch?: boolean }} FileOpts
 *   `length`: the size of a lazy file, so stat and directory reads need not load it;
 *   `refetch`: the lazy source can be called again, so the loaded content may be
 *   dropped under the tree's budget.
 *
 * @typedef {object} StatInfo
 * @property {string} name
 * @property {'file'|'dir'} type
 * @property {number} mode
 * @property {string} uid
 * @property {string} gid
 * @property {string} muid
 * @property {number} atime
 * @property {number} mtime
 * @property {number | null} length  null for a lazy file of unknown size not yet loaded
 * @property {{ type: number, vers: number, path: number }} qid
 *
 * @typedef {object} ChangeEvent
 * @property {'create'|'write'|'remove'|'wstat'} op
 * @property {string} path     path of the node (after the change; for remove, before it)
 * @property {Node} node
 * @property {string} [oldPath]  for a rename
 */

/** One file or directory. Fields are read by fs9p; mutate through Tree. */
export class Node {
	/**
	 * @param {number} path qid path
	 * @param {string} name
	 * @param {number} mode
	 * @param {string} uid
	 * @param {string} gid
	 * @param {number} time
	 */
	constructor(path, name, mode, uid, gid, time) {
		this.path = path;
		this.vers = 0;
		this.name = name;
		/** UTF-8 of name, cached for stat encoding. */
		this.nameBytes = utf8.encode(name);
		this.mode = mode >>> 0;
		this.uid = uid;
		this.gid = gid;
		this.muid = uid;
		this.atime = time;
		this.mtime = time;
		/** @type {Node | null} */
		this.parent = null;
		/** @type {Map<string, Node> | null} */
		this.children = (this.mode & DMDIR) ? new Map() : null;
		/** Content; valid bytes are [0, min(data.length, length)), the rest of [0,length) reads as zero. */
		this.data = EMPTY;
		/** Logical length; -1 while a lazy file of unknown size is unloaded. */
		this.length = 0;
		/** True when `data` is not ours to write into. */
		this.borrowed = false;
		/** @type {LazySource | null} */
		this.lazy = null;
		/** @type {Promise<void> | null} */
		this.loading = null;
		/**
		 * The refetchable source whose content this file holds (loaded or not),
		 * null once the file is the tree's own (written, truncated, replaced).
		 * @type {LazySource | null}
		 */
		this.source = null;
		/** Bytes this file's loaded content counts in the tree's budget (0: not counted). */
		this.cached = 0;
		/** Fids holding the file open, and other pins: its loaded content is not dropped meanwhile. */
		this.opens = 0;
		/** Number of fids holding this DMEXCL file open. */
		this.excl = 0;
		this.removed = false;
	}

	get isDir() { return (this.mode & DMDIR) !== 0; }
	/** qid.type: the high byte of mode. */
	get qtype() { return (this.mode >>> 24) & 0xff; }
}

/**
 * @param {FileData} data
 * @returns {Uint8Array | LazySource}
 */
function toData(data) {
	if (typeof data === 'function') return data;
	if (typeof data === 'string') return utf8.encode(data);
	if (data instanceof Uint8Array) return data;
	if (data instanceof ArrayBuffer) return new Uint8Array(data);
	if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
	throw new TypeError('file data must be Uint8Array, ArrayBuffer, string or function');
}

/**
 * Split a slash-separated path into elements; '' and '.' are dropped.
 * @param {string} path
 * @returns {string[]}
 */
export function splitPath(path) {
	const out = [];
	for (const e of String(path).split('/')) {
		if (e === '' || e === '.') continue;
		if (e === '..') throw new Error(`'..' not allowed in host path: ${path}`);
		out.push(e);
	}
	return out;
}

/** The tree. */
export class Tree {
	/**
	 * @param {object} [opts]
	 * @param {string} [opts.uid]  owner of the root and default owner (default 'glenda')
	 * @param {string} [opts.gid]  default group (default: uid)
	 * @param {number} [opts.mode] root permission bits (default 0775)
	 * @param {() => number} [opts.now] clock in seconds (default wall clock)
	 * @param {(ev: ChangeEvent) => void} [opts.onChange]
	 * @param {number} [opts.budget] bytes of loaded refetchable content kept (default LAZY_BUDGET)
	 */
	constructor(opts = {}) {
		this.uid = opts.uid ?? 'glenda';
		this.gid = opts.gid ?? this.uid;
		this.now = opts.now ?? (() => Math.floor(Date.now() / 1000));
		/** @type {((ev: ChangeEvent) => void) | null} */
		this.onChange = opts.onChange ?? null;
		/** @type {((node: Node) => void) | null} called whenever a lazy source is called */
		this.onLoad = null;
		this.budget = opts.budget ?? LAZY_BUDGET;
		/** loaded refetchable files, least recently used first */
		/** @type {Map<Node, true>} */
		this._lru = new Map();
		/** bytes: loaded refetchable content counted; loads: lazy sources called; evictions: contents dropped */
		this.lazyStats = { bytes: 0, loads: 0, evictions: 0 };
		this._next = 0;
		this.root = this._node('/', (DMDIR | ((opts.mode ?? 0o775) & 0o777)) >>> 0, this.uid, this.gid);
	}

	/** @returns {Node} */
	_node(name, mode, uid, gid) {
		return new Node(this._next++, name, mode, uid, gid, this.now());
	}

	/**
	 * @param {ChangeEvent['op']} op
	 * @param {Node} node
	 * @param {string} [oldPath]
	 */
	_emit(op, node, oldPath) {
		if (!this.onChange) return;
		/** @type {ChangeEvent} */
		const ev = { op, path: this.pathOf(node), node };
		if (oldPath !== undefined) ev.oldPath = oldPath;
		this.onChange(ev);
	}

	/**
	 * Absolute path of a node ('/' for the root).
	 * @param {Node} node
	 */
	pathOf(node) {
		const parts = [];
		for (let n = node; n.parent; n = n.parent) parts.push(n.name);
		return '/' + parts.reverse().join('/');
	}

	/**
	 * Look a path up. Returns null when it does not exist.
	 * @param {string} path
	 * @returns {Node | null}
	 */
	walk(path) {
		let n = this.root;
		for (const e of splitPath(path)) {
			if (!n.children) return null;
			const c = n.children.get(e);
			if (!c) return null;
			n = c;
		}
		return n;
	}

	/**
	 * @param {string[]} parts
	 * @param {boolean} parents
	 * @returns {Node} the directory that holds the last element
	 */
	_parentDir(parts, parents) {
		let n = this.root;
		for (let i = 0; i < parts.length - 1; i++) {
			let c = n.children.get(parts[i]);
			if (!c) {
				if (!parents) throw new Error(`${'/' + parts.slice(0, i + 1).join('/')}: file does not exist`);
				c = this._create(n, parts[i], (DMDIR | 0o775) >>> 0, this.uid, this.gid);
			} else if (!c.isDir) {
				throw new Error(`${'/' + parts.slice(0, i + 1).join('/')}: not a directory`);
			}
			n = c;
		}
		return n;
	}

	/**
	 * Create a directory (and missing parents). An existing directory gets
	 * the given attributes.
	 * @param {string} path
	 * @param {NodeOpts} [opts]
	 * @returns {Node}
	 */
	mkdir(path, opts = {}) {
		const parts = splitPath(path);
		if (parts.length === 0) {
			this._setAttrs(this.root, opts, true);
			return this.root;
		}
		const dir = this._parentDir(parts, opts.parents ?? true);
		const name = parts[parts.length - 1];
		let n = dir.children.get(name);
		if (n) {
			if (!n.isDir) throw new Error(`${path}: file already exists (not a directory)`);
			this._setAttrs(n, opts, true);
			return n;
		}
		n = this._create(dir, name, (DMDIR | ((opts.mode ?? 0o775) & (DMVALID & ~DMDIR))) >>> 0,
			opts.uid ?? this.uid, opts.gid ?? this.gid);
		this._setAttrs(n, opts, false);
		return n;
	}

	/**
	 * @param {Node} n
	 * @param {NodeOpts} opts
	 * @param {boolean} mode apply opts.mode too
	 */
	_setAttrs(n, opts, mode) {
		if (mode && opts.mode !== undefined)
			n.mode = ((n.mode & DMDIR) | (opts.mode & (DMVALID & ~DMDIR))) >>> 0;
		if (opts.uid !== undefined) n.uid = opts.uid;
		if (opts.gid !== undefined) n.gid = opts.gid;
		n.muid = opts.muid ?? opts.uid ?? n.muid;
		if (opts.mtime !== undefined) n.atime = n.mtime = opts.mtime;
	}

	/**
	 * Create or replace a file.
	 * @param {string} path
	 * @param {FileData} data  bytes (borrowed, not copied), a string, or a lazy source
	 * @param {FileOpts} [opts]
	 * @returns {Node}
	 */
	writeFile(path, data, opts = {}) {
		const parts = splitPath(path);
		if (parts.length === 0) throw new Error('cannot write the root directory');
		const dir = this._parentDir(parts, opts.parents ?? true);
		const name = parts[parts.length - 1];
		let n = dir.children.get(name);
		let created = false;
		if (n) {
			if (n.isDir) throw new Error(`${path}: file is a directory`);
			this._setAttrs(n, opts, true);
		} else {
			n = this._create(dir, name, (opts.mode ?? 0o664) & (DMVALID & ~DMDIR),
				opts.uid ?? this.uid, opts.gid ?? this.gid, true);
			this._setAttrs(n, opts, false);
			created = true;
		}
		const d = toData(data);
		n.loading = null;
		this._own(n);
		if (typeof d === 'function') {
			n.lazy = d;
			n.data = EMPTY;
			n.borrowed = false;
			n.length = opts.length ?? -1;
			if (opts.refetch) n.source = d;
		} else {
			n.lazy = null;
			n.data = d;
			n.borrowed = true;
			n.length = d.length;
		}
		if (!created) n.vers++;
		if (opts.mtime === undefined) n.mtime = n.atime = this.now();
		if (created) this._emit('create', n);
		else this._emit('write', n);
		return n;
	}

	/**
	 * File content as a fresh Uint8Array, or a Promise for a lazy file
	 * that has to be loaded asynchronously.
	 * @param {string} path
	 * @returns {Uint8Array | Promise<Uint8Array>}
	 */
	readFile(path) {
		const n = this.walk(path);
		if (!n) throw new Error(`${path}: file does not exist`);
		if (n.isDir) throw new Error(`${path}: file is a directory`);
		const p = this.load(n);
		if (p) return p.then(() => this._contents(n));
		return this._contents(n);
	}

	/** @param {Node} n */
	_contents(n) {
		const out = new Uint8Array(n.length);
		out.set(n.data.subarray(0, Math.min(n.data.length, n.length)));
		return out;
	}

	/**
	 * @param {string} path
	 * @returns {StatInfo}
	 */
	stat(path) {
		const n = this.walk(path);
		if (!n) throw new Error(`${path}: file does not exist`);
		return {
			name: n.name, type: n.isDir ? 'dir' : 'file', mode: n.mode,
			uid: n.uid, gid: n.gid, muid: n.muid, atime: n.atime, mtime: n.mtime,
			length: n.isDir ? 0 : (n.length < 0 ? null : n.length),
			qid: { type: n.qtype, vers: n.vers, path: n.path },
		};
	}

	/**
	 * Remove a file or directory.
	 * @param {string} path
	 * @param {{ recursive?: boolean }} [opts]
	 */
	remove(path, opts = {}) {
		const n = this.walk(path);
		if (!n) throw new Error(`${path}: file does not exist`);
		if (!n.parent) throw new Error('cannot remove the root');
		if (n.isDir && n.children.size) {
			if (!opts.recursive) throw new Error(`${path}: directory not empty`);
			for (const c of [...n.children.values()]) this.remove(this.pathOf(c), opts);
		}
		this._remove(n);
	}

	/** Names of a directory's entries, in creation order. */
	list(path) {
		const n = this.walk(path);
		if (!n) throw new Error(`${path}: file does not exist`);
		if (!n.isDir) throw new Error(`${path}: not a directory`);
		return [...n.children.keys()];
	}

	// ---- primitives used by fs9p (no permission checks here) ----

	/**
	 * @param {Node} dir
	 * @param {string} name
	 * @param {number} mode
	 * @param {string} uid
	 * @param {string} gid
	 * @param {boolean} [quiet] do not emit a create event
	 * @returns {Node}
	 */
	_create(dir, name, mode, uid, gid, quiet = false) {
		const n = this._node(name, mode, uid, gid);
		n.parent = dir;
		dir.children.set(name, n);
		dir.mtime = dir.atime = n.mtime;
		dir.muid = uid;
		dir.vers++;
		if (!quiet) this._emit('create', n);
		return n;
	}

	/** @param {Node} n */
	_remove(n) {
		const dir = n.parent;
		if (!dir || n.removed) return;
		this._emit('remove', n);
		dir.children.delete(n.name);
		dir.mtime = dir.atime = this.now();
		dir.vers++;
		n.removed = true;
		this._uncount(n);
	}

	/**
	 * The file is the tree's own from now on: its content is no longer the
	 * refetchable source's and is never dropped.
	 * @param {Node} n
	 */
	_own(n) {
		n.source = null;
		this._uncount(n);
	}

	/** @param {Node} n  take n's loaded content out of the budget */
	_uncount(n) {
		if (!n.cached) return;
		this._lru.delete(n);
		this.lazyStats.bytes -= n.cached;
		n.cached = 0;
	}

	/**
	 * n was used: it is the most recently used of the dropped-when-over-budget files.
	 * @param {Node} n
	 */
	touch(n) {
		if (!n.cached) return;
		this._lru.delete(n);
		this._lru.set(n, true);
	}

	/**
	 * Drop loaded refetchable contents, least recently used first, until the
	 * total is within the budget; files open (or pinned) and `keep` stay.
	 * @param {Node | null} [keep]
	 */
	evict(keep = null) {
		const st = this.lazyStats;
		if (st.bytes <= this.budget) return;
		for (const n of this._lru.keys()) {
			if (st.bytes <= this.budget) break;
			if (n === keep || n.opens > 0 || n.loading || !n.source) continue;
			this._uncount(n);
			n.lazy = n.source;
			n.data = EMPTY;
			n.borrowed = false;
			st.evictions++;
		}
	}

	/**
	 * Start loading a lazy file. Returns null when the content is present
	 * (possibly loaded synchronously just now), else a Promise that settles
	 * when the load finishes (rejects with the source's error; the file
	 * stays lazy so a later access retries).
	 * @param {Node} n
	 * @returns {Promise<void> | null}
	 */
	load(n) {
		const src = n.lazy;
		if (!src) return null;
		if (n.loading) return n.loading;
		let v;
		this.lazyStats.loads++;
		try {
			this.onLoad?.(n);
			v = src();
		} catch (e) {
			return Promise.reject(e);
		}
		if (!(v && typeof (/** @type {any} */(v)).then === 'function')) {
			this._loaded(n, src, /** @type {Uint8Array} */(v));
			return null;
		}
		const p = Promise.resolve(v).then(
			(d) => { if (n.loading === p) n.loading = null; this._loaded(n, src, d); },
			(e) => { if (n.loading === p) n.loading = null; throw e; });
		n.loading = p;
		return p;
	}

	/**
	 * @param {Node} n
	 * @param {LazySource} src
	 * @param {any} d
	 */
	_loaded(n, src, d) {
		if (n.lazy !== src) return;	/* replaced or truncated meanwhile */
		const b = toData(d);
		if (typeof b === 'function') throw new TypeError('lazy source returned a function');
		n.lazy = null;
		n.data = b;
		n.borrowed = true;
		n.length = b.length;
		if (n.source === src && !n.removed && b.length) {
			n.cached = b.length;
			this.lazyStats.bytes += b.length;
			this._lru.set(n, true);
			this.evict(n);
		}
	}

	/**
	 * Write n bytes of src at off, growing the file.
	 * @param {Node} n
	 * @param {number} off
	 * @param {Uint8Array} src
	 * @param {string} user
	 */
	_write(n, off, src, user) {
		this._own(n);
		const end = off + src.length;
		const valid = Math.min(n.data.length, Math.max(n.length, 0));
		if (n.borrowed || end > n.data.length) {
			/* a borrowed buffer that is big enough is copied as is; growth doubles (in steps of at most 64 MiB) */
			const cap = end <= n.data.length ? Math.max(valid, end)
				: Math.max(end, Math.min(2 * n.data.length, end + (1 << 26)), 64);
			const nb = new Uint8Array(cap);
			nb.set(n.data.subarray(0, valid));
			n.data = nb;
			n.borrowed = false;
		} else if (off > valid) {
			n.data.fill(0, valid, off);
		}
		n.data.set(src, off);
		if (end > n.length) n.length = end;
		this._modified(n, user);
		this._emit('write', n);
	}

	/**
	 * Set the length (truncate or extend with zeros).
	 * @param {Node} n
	 * @param {number} len
	 * @param {string} user
	 * @param {boolean} [quiet]
	 */
	_truncate(n, len, user, quiet = false) {
		this._own(n);
		n.lazy = null;
		n.loading = null;
		if (n.length < 0) n.length = 0;
		if (len === 0) {
			n.data = EMPTY;
			n.borrowed = false;
		} else if (len < n.data.length) {
			if (n.borrowed) n.data = n.data.subarray(0, len);
			else n.data.fill(0, len, Math.min(n.length, n.data.length));
		}
		n.length = len;
		this._modified(n, user);
		if (!quiet) this._emit('write', n);
	}

	/** @param {Node} n @param {string} user */
	_modified(n, user) {
		n.mtime = n.atime = this.now();
		n.muid = user;
		n.vers++;
	}

	/**
	 * Rename within the parent directory (caller checked the name).
	 * @param {Node} n
	 * @param {string} name
	 */
	_rename(n, name) {
		const dir = /** @type {Node} */ (n.parent);
		dir.children.delete(n.name);
		n.name = name;
		n.nameBytes = utf8.encode(name);
		dir.children.set(name, n);
		dir.mtime = dir.atime = this.now();
		dir.vers++;
	}
}

/**
 * Populate a tree from a tar image (uncompressed; run gunzipMaybe from
 * tar.mjs first for .tar.gz). Member data is borrowed from `bytes`.
 * Missing parent directories are created 0775 with the tree's default
 * owner; Plan 9 modes are the tar mode's 0777 bits plus DMDIR for
 * directories. Links and special files are skipped and listed.
 *
 * @param {Tree} tree
 * @param {Uint8Array} bytes
 * @param {{ prefix?: string }} [opts] directory inside the tree to load into
 * @returns {{ files: number, dirs: number, skipped: string[] }}
 */
export function loadTar(tree, bytes, opts = {}) {
	if (isGzip(bytes)) throw new Error('loadTar: image is gzip-compressed; pass it through gunzipMaybe first');
	const prefix = splitPath(opts.prefix ?? '/');
	const base = prefix.length ? tree.mkdir('/' + prefix.join('/')) : tree.root;
	const res = { files: 0, dirs: 0, skipped: /** @type {string[]} */ ([]) };
	/** directories' times, set again at the end: creating their entries moved them to the load's */
	/** @type {Array<[Node, number]>} */
	const times = [];
	for (const e of untar(bytes)) {
		let parts;
		try {
			parts = splitPath(e.name);
		} catch {
			res.skipped.push(e.name);	/* '..' in a member name */
			continue;
		}
		const path = '/' + prefix.concat(parts).join('/');
		const attrs = { mode: e.mode & 0o777, uid: e.uid || tree.uid, gid: e.gid || tree.gid, mtime: e.mtime };
		if (e.type === 'dir') {
			if (parts.length === 0) tree._setAttrs(base, attrs, true);
			else tree.mkdir(path, attrs);
			if (e.mtime) times.push([parts.length ? /** @type {Node} */ (tree.walk(path)) : base, e.mtime]);
			res.dirs++;
		} else if (e.type === 'file' && parts.length) {
			const n = tree.walk(path);
			if (n && n.isDir) { res.skipped.push(e.name); continue; }
			tree.writeFile(path, e.data, attrs);
			res.files++;
		} else {
			res.skipped.push(e.name);
		}
	}
	for (const [n, t] of times) n.mtime = n.atime = t;
	return res;
}
