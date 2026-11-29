// SPDX-License-Identifier: MIT
/**
 * A persistent root tree: the difference between a live host/rootfs.mjs
 * Tree and the root image it was loaded from, kept in a state store and
 * applied again when the tree is next loaded from an image (AGENTS.md
 * "Grid and join", decision 10).
 *
 * The saved state is a set of records, one per path the user changed:
 *
 *   { path, kind: 'file', mode, uid, gid, muid, mtime, data }  a file's whole content and attributes
 *   { path, kind: 'dir', mode, uid, gid, muid, mtime, fresh }  a directory's attributes; `fresh`: it
 *       is not the image's directory (created, or removed and created again, or renamed onto this
 *       path), so the image's entries under it do not show through
 *   { path, kind: 'gone' }                                     a tombstone: the image's path was removed
 *
 * `path` is absolute ('/' is the root); `mode` the Plan 9 mode (DMDIR and
 * friends included), `mtime` seconds. A path without a record shows the
 * image's current version, so a rebuilt image shows through wherever the
 * user changed nothing; a path with one keeps the user's version.
 *
 * Loading (`openState`): load the image into a tree, snapshot it (the
 * baseline), read the records and apply them in path order (parents first);
 * then follow the tree's change events and flush write-behind: within about
 * a second of a change (FLUSHMS), and on `flush()`. A flush computes the
 * record of every path changed since the last one against the baseline (no
 * record when it is the image's again) and hands the store one atomic batch.
 *
 * The storage interface (`StateStore`), implemented by MemoryStore here,
 * host/statedir.mjs (a directory, Node CLI only) and web/stateidb.mjs
 * (IndexedDB, the browser's node worker):
 *
 *   load(): Promise<StateRecord[]>       every record saved (any order)
 *   commit({ put, del }): Promise<void>  one atomic batch: records to write (replacing a record
 *                                        of the same path) and paths whose record goes; all or nothing
 *   clear(): Promise<void>               forget everything
 *
 * A store's failure (unavailable, full, failing) is not fatal: the tree
 * goes on in memory, `onLine` gets one line saying the files are not being
 * saved and why; flushes are retried quietly (RETRYMS) and a later success
 * gets one line too.
 *
 * No Node-only or browser-only APIs.
 *
 * @module rootstate
 */

/** Write-behind: a change is flushed this long after it at the latest (plus the store's time). */
export const FLUSHMS = 1000;
/** After a failed flush, the next try. */
export const RETRYMS = 30000;

/**
 * @typedef {object} StateRecord
 * @property {string} path
 * @property {'file'|'dir'|'gone'} kind
 * @property {number} [mode]
 * @property {string} [uid]
 * @property {string} [gid]
 * @property {string} [muid]
 * @property {number} [mtime]
 * @property {boolean} [fresh]  dir: not the image's directory
 * @property {Uint8Array} [data] file: the whole content
 *
 * @typedef {object} StateStore
 * @property {() => Promise<StateRecord[]>} load
 * @property {(batch: { put?: StateRecord[], del?: string[] }) => Promise<void>} commit
 * @property {() => Promise<void>} clear
 *
 * @typedef {object} BaseEntry  one image path, as loaded
 * @property {import('./rootfs.mjs').Node} node
 * @property {boolean} dir
 * @property {number} mode
 * @property {string} uid
 * @property {string} gid
 * @property {string} muid
 * @property {number} mtime
 * @property {number} length
 * @property {Uint8Array} data
 * @property {import('./rootfs.mjs').LazySource | null} src  a manifest file's refetchable source
 *   (its content need not be loaded to be the image's)
 */

/** @param {string} p */
const parentOf = (p) => (p === '/' ? null : p.slice(0, p.lastIndexOf('/')) || '/');
/** @param {string} p @param {string} dir */
const under = (p, dir) => (dir === '/' ? p !== '/' : p.startsWith(dir + '/'));
/** path order with parents before children: compare element by element */
const byPath = (a, b) => {
	const x = a.split('/'), y = b.split('/');
	for (let i = 0; i < Math.min(x.length, y.length); i++)
		if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
	return x.length - y.length;
};

/**
 * Snapshot a tree as loaded from its image: path -> attributes and content.
 * The content is the image's own buffer (the tree never writes into a
 * borrowed buffer; its first change copies it).
 * @param {import('./rootfs.mjs').Tree} tree
 * @returns {Map<string, BaseEntry>}
 */
export function baseline(tree) {
	/** @type {Map<string, BaseEntry>} */
	const m = new Map();
	/** @param {import('./rootfs.mjs').Node} n @param {string} p */
	const walk = (n, p) => {
		m.set(p, { node: n, dir: n.isDir, mode: n.mode, uid: n.uid, gid: n.gid, muid: n.muid, mtime: n.mtime,
			length: n.length, data: n.data, src: n.source });
		if (n.children) for (const c of n.children.values()) walk(c, p === '/' ? '/' + c.name : p + '/' + c.name);
	};
	walk(tree.root, '/');
	return m;
}

/** @param {Uint8Array} a @param {number} alen @param {Uint8Array} b @param {number} blen */
function sameBytes(a, alen, b, blen) {
	if (alen !== blen) return false;
	if (a === b) return true;
	const n = Math.min(a.length, alen), m = Math.min(b.length, blen);
	for (let i = 0; i < alen; i++) if ((i < n ? a[i] : 0) !== (i < m ? b[i] : 0)) return false;
	return true;
}

/** @param {import('./rootfs.mjs').Node} n @param {BaseEntry | undefined} b  same attributes as the image's */
const sameAttrs = (n, b) => !!b && b.mode === n.mode && b.uid === n.uid && b.gid === n.gid && b.muid === n.muid && b.mtime === n.mtime;

/**
 * The image's file at its own path, holding the image's (refetchable)
 * content, loaded or not: the content is the image's without comparing it.
 * @param {import('./rootfs.mjs').Node} n @param {BaseEntry | undefined} b
 */
const imageContent = (n, b) => !!b && !b.dir && b.node === n && b.src !== null && n.source === b.src;

/**
 * Whether the record of a path needs the content of a lazy file there
 * (it differs from the image's in some way): load it first. A lazy file
 * that is the image's, attributes and all, needs no load: it has no record.
 * @param {import('./rootfs.mjs').Tree} tree
 * @param {Map<string, BaseEntry>} base
 * @param {string} path
 */
export function needsLoad(tree, base, path) {
	const n = tree.walk(path);
	if (!n || !n.lazy) return false;
	const b = base.get(path);
	return !(imageContent(n, b) && sameAttrs(n, b));
}

/**
 * The record a path needs now (null: none, the path is the image's).
 * A lazy file must be loaded first when needsLoad says so.
 * @param {import('./rootfs.mjs').Tree} tree
 * @param {Map<string, BaseEntry>} base
 * @param {string} path
 * @returns {StateRecord | null}
 */
export function recordOf(tree, base, path) {
	const n = tree.walk(path);
	const b = base.get(path);
	if (!n) return b ? { path, kind: 'gone' } : null;
	const attrs = { mode: n.mode, uid: n.uid, gid: n.gid, muid: n.muid, mtime: n.mtime };
	if (n.isDir) {
		const fresh = !b || b.node !== n;
		if (!fresh && b.dir && sameAttrs(n, b)) return null;
		return { path, kind: 'dir', ...attrs, fresh };
	}
	/* a refetchable image file not loaded at load time has no bytes in the baseline to compare */
	if (b && !b.dir && sameAttrs(n, b) && (imageContent(n, b)
	    || ((!b.src || b.data.length >= b.length) && sameBytes(n.data, n.length, b.data, b.length))))
		return null;
	if (n.lazy) throw new Error(`${path}: lazy file not loaded`);
	const data = new Uint8Array(n.length);
	data.set(n.data.subarray(0, Math.min(n.data.length, n.length)));
	return { path, kind: 'file', ...attrs, data };
}

/**
 * Apply saved records to a tree just loaded from its image (`base` its
 * baseline): structure in path order (tombstones remove, a fresh directory
 * drops the image's entries under it), then the attributes, so that
 * creating children does not leave their parents' times at the load's.
 * Directories the load touched that have no record get their image times
 * back.
 * @param {import('./rootfs.mjs').Tree} tree
 * @param {Map<string, BaseEntry>} base
 * @param {StateRecord[]} records
 */
export function applyRecords(tree, base, records) {
	const recs = [...records].sort((a, b) => byPath(a.path, b.path));
	const have = new Set(recs.map((r) => r.path));
	/** @type {Set<string>} */
	const touched = new Set();
	const touch = (p) => { const q = parentOf(p); if (q) touched.add(q); };
	for (const r of recs) {
		const n = tree.walk(r.path);
		if (r.kind === 'gone') {
			if (n && n.parent) { tree.remove(r.path, { recursive: true }); touch(r.path); }
			continue;
		}
		if (r.kind === 'dir') {
			if (n && (!n.isDir || (r.fresh && n.parent))) {
				tree.remove(r.path, { recursive: true });
				touch(r.path);
			} else if (n && r.fresh) {
				/* the root, fresh: drop its entries, keep the node */
				for (const c of [...n.children.keys()]) tree.remove('/' + c, { recursive: true });
			}
			tree.mkdir(r.path, { mode: r.mode });
			touch(r.path);
			continue;
		}
		if (n && n.isDir) tree.remove(r.path, { recursive: true });
		tree.writeFile(r.path, r.data ?? new Uint8Array(0), { mode: r.mode });
		touch(r.path);
	}
	for (const r of recs) {
		if (r.kind === 'gone') continue;
		const n = tree.walk(r.path);
		if (n) tree._setAttrs(n, { mode: r.mode, uid: r.uid, gid: r.gid, muid: r.muid, mtime: r.mtime }, true);
	}
	for (const p of touched) {
		if (have.has(p)) continue;
		const n = tree.walk(p), b = base.get(p);
		if (n && b && b.node === n) {
			n.mtime = n.atime = b.mtime;
			n.muid = b.muid;
		}
	}
}

/**
 * The grid's own files: every path of the tree that differs from the image
 * (`base`, its baseline), as tar entries (host/tar.mjs) with the
 * directories on the way to them, in path order; and the image's paths
 * that were removed (a tar cannot say so). What the image has unchanged is
 * not in it: no lazy file of the image is loaded for it. A changed lazy
 * file is loaded (its record is its whole content).
 * @param {import('./rootfs.mjs').Tree} tree
 * @param {Map<string, BaseEntry>} base
 * @param {{ exclude?: (path: string) => boolean }} [o]
 * @returns {Promise<{ entries: import('./tar.mjs').TarInput[], files: number, bytes: number, gone: string[] }>}
 */
export async function ownFiles(tree, base, o = {}) {
	const exclude = o.exclude ?? (() => false);
	/** @type {import('./tar.mjs').TarInput[]} */
	const entries = [];
	/** @type {Set<string>} */
	const emitted = new Set();
	let files = 0, bytes = 0;
	/** @param {import('./rootfs.mjs').Node} n @param {string} p */
	const dirEntry = (n, p) => {
		if (p === '/' || emitted.has(p)) return;
		const q = parentOf(p);
		if (q && q !== '/') dirEntry(/** @type {any} */ (n.parent), q);
		emitted.add(p);
		entries.push({ name: p.slice(1), type: 'dir', mode: n.mode & 0o777, uid: n.uid, gid: n.gid, mtime: n.mtime });
	};
	/** @param {import('./rootfs.mjs').Node} n @param {string} p */
	const walk = async (n, p) => {
		for (const c of [...n.children.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
			const q = p === '/' ? '/' + c.name : p + '/' + c.name;
			if (exclude(q)) continue;
			if (c.isDir) {
				if (recordOf(tree, base, q)) dirEntry(c, q);
				await walk(c, q);
				continue;
			}
			if (needsLoad(tree, base, q)) {
				c.opens++;
				try { await tree.load(c); } finally { c.opens--; }
			}
			const r = recordOf(tree, base, q);
			if (!r || r.kind !== 'file') continue;
			dirEntry(/** @type {any} */ (c.parent), p);
			entries.push({ name: q.slice(1), type: 'file', mode: c.mode & 0o777, uid: c.uid, gid: c.gid, mtime: c.mtime, data: /** @type {Uint8Array} */ (r.data) });
			files++;
			bytes += /** @type {Uint8Array} */ (r.data).length;
		}
	};
	await walk(tree.root, '/');
	tree.evict();
	/** @type {string[]} */
	const gone = [];
	for (const p of base.keys()) if (!exclude(p) && !tree.walk(p) && !(parentOf(p) && gone.some((g) => under(p, g)))) gone.push(p);
	return { entries, files, bytes, gone };
}

/**
 * An in-memory StateStore (tests; also what a node without storage would
 * use). `fail`: make every commit (or load) throw, as a broken store does.
 */
export class MemoryStore {
	/** @param {{ failCommit?: boolean | (() => boolean), failLoad?: boolean }} [o] */
	constructor(o = {}) {
		/** @type {Map<string, StateRecord>} */
		this.records = new Map();
		this.o = o;
		this.commits = 0;
	}

	async load() {
		if (this.o.failLoad) throw new Error('storage unavailable');
		return [...this.records.values()].map((r) => ({ ...r }));
	}

	/** @param {{ put?: StateRecord[], del?: string[] }} batch */
	async commit(batch) {
		const f = this.o.failCommit;
		if (typeof f === 'function' ? f() : f) throw new Error('storage failing');
		for (const p of batch.del ?? []) this.records.delete(p);
		for (const r of batch.put ?? []) this.records.set(r.path, { ...r });
		this.commits++;
	}

	async clear() { this.records.clear(); }
}

/** @param {any} e */
function why(e) {
	const name = e?.name ?? '';
	if (name === 'QuotaExceededError' || /quota|ENOSPC|no space/i.test(String(e?.message ?? e)))
		return 'the storage is full';
	return String(e?.message ?? e ?? 'unknown error').split('\n')[0];
}

/**
 * Make a tree persistent: apply what `store` saved, then flush its
 * changes there. Call it right after the image is loaded, before anything
 * else writes the tree (so that the baseline is the image).
 *
 * @param {import('./rootfs.mjs').Tree} tree
 * @param {StateStore} store
 * @param {{ exclude?: (path: string) => boolean, onLine?: (line: string) => void, delay?: number }} [o]
 *   exclude: paths never saved nor applied (files the host writes anyway);
 *   onLine: where the one line about a failing store goes
 * @returns {Promise<PersistentTree>}
 */
export async function openState(tree, store, o = {}) {
	const base = baseline(tree);
	const exclude = o.exclude ?? (() => false);
	const onLine = o.onLine ?? (() => {});
	const delay = o.delay ?? FLUSHMS;
	/** path -> size of the record's data, for every record the store holds */
	/** @type {Map<string, number>} */
	const saved = new Map();
	let failing = false;
	let records = [];
	const t0 = Date.now();
	try {
		records = await store.load();
	} catch (e) {
		failing = true;
		onLine(`9back: the grid's files are not being saved (${why(e)}); they live in this node's memory only`);
	}
	records = records.filter((r) => !exclude(r.path));
	applyRecords(tree, base, records);
	for (const r of records) saved.set(r.path, r.data?.length ?? 0);
	const loadms = Date.now() - t0;

	/** @type {Set<string>} */
	let dirty = new Set();
	/** @type {any} */
	let timer = null;
	/** @type {Promise<void> | null} */
	let running = null;
	let closed = false;
	const stats = { flushes: 0, records: records.length, loadms, lastms: 0, put: 0, del: 0 };

	const schedule = (ms) => {
		if (timer !== null || closed) return;
		timer = setTimeout(() => { timer = null; flush(); }, ms);
	};
	/** @param {string} p */
	const mark = (p) => {
		if (!exclude(p)) dirty.add(p);
	};
	const prev = tree.onChange;
	tree.onChange = (ev) => {
		prev?.(ev);
		if (exclude(ev.path) && (!ev.oldPath || exclude(ev.oldPath))) return;
		mark(ev.path);
		const pp = parentOf(ev.path);
		if (pp) mark(pp);
		if (ev.oldPath !== undefined) {
			mark(ev.oldPath);
			const op = parentOf(ev.oldPath);
			if (op) mark(op);
			if (ev.node.isDir) {
				/* everything that was under the old name, and everything under the new one */
				for (const p of base.keys()) if (under(p, ev.oldPath)) mark(p);
				for (const p of saved.keys()) if (under(p, ev.oldPath)) mark(p);
				const walk = (n, p) => {
					if (!n.children) return;
					for (const c of n.children.values()) {
						const q = p + '/' + c.name;
						mark(q);
						walk(c, q);
					}
				};
				walk(ev.node, ev.path);
			}
		}
		if (!failing) schedule(delay);
	};

	async function flushOnce() {
		let paths = [...dirty];
		dirty = new Set();
		if (!paths.length) return;
		/*
		 * lazy files whose record needs their content: load them first (held,
		 * so that the tree's budget does not drop them meanwhile), then take
		 * every record at one instant. One that cannot be loaded now (its
		 * site is unreachable) waits for a later flush.
		 */
		/** @type {import('./rootfs.mjs').Node[]} */
		const held = [];
		/** @type {string[]} */
		const later = [];
		/** @type {StateRecord[]} */
		const put = [];
		/** @type {string[]} */
		const del = [];
		try {
			for (const p of paths) {
				if (!needsLoad(tree, base, p)) continue;
				const n = /** @type {import('./rootfs.mjs').Node} */ (tree.walk(p));
				n.opens++;
				held.push(n);
				try {
					await tree.load(n);
				} catch {
					later.push(p);
				}
			}
			if (later.length) {
				const skip = new Set(later);
				paths = paths.filter((p) => !skip.has(p));
			}
			for (const p of paths) {
				if (needsLoad(tree, base, p)) { later.push(p); continue; }	/* changed again meanwhile */
				const r = recordOf(tree, base, p);
				if (r) put.push(r);
				else if (saved.has(p)) del.push(p);
			}
		} finally {
			for (const n of held) n.opens--;
			tree.evict();
		}
		for (const p of later) dirty.add(p);
		if (later.length && timer === null && !closed) timer = setTimeout(() => { timer = null; flush(); }, RETRYMS);
		if (!put.length && !del.length) return;
		const t = Date.now();
		try {
			await store.commit({ put, del });
		} catch (e) {
			for (const p of paths) dirty.add(p);
			if (!failing) onLine(`9back: the grid's files are not being saved (${why(e)}); they live in this node's memory only`);
			failing = true;
			if (timer === null && !closed) timer = setTimeout(() => { timer = null; flush(); }, RETRYMS);
			return;
		}
		for (const p of del) saved.delete(p);
		for (const r of put) saved.set(r.path, r.data?.length ?? 0);
		stats.flushes++;
		stats.put += put.length;
		stats.del += del.length;
		stats.lastms = Date.now() - t;
		stats.records = saved.size;
		if (failing) {
			failing = false;
			onLine("9back: the grid's files are being saved again");
		}
	}

	/** @returns {Promise<void>} */
	function flush() {
		if (timer !== null) {
			clearTimeout(timer);
			timer = null;
		}
		/* one flush at a time; a flush asked for meanwhile runs after it */
		const p = (running ?? Promise.resolve()).then(() => flushOnce());
		const mine = p.finally(() => { if (running === mine) running = null; });
		running = mine;
		return mine;
	}

	return {
		flush,
		/** flush, then stop following the tree */
		async close() {
			await flush();
			closed = true;
			if (timer !== null) clearTimeout(timer);
			timer = null;
		},
		get pending() { return dirty.size; },
		get failing() { return failing; },
		/** bytes of file data saved */
		get size() { let s = 0; for (const v of saved.values()) s += v; return s; },
		stats,
		base,
	};
}

/**
 * @typedef {object} PersistentTree
 * @property {() => Promise<void>} flush  save every change made so far (resolves when the store has it, or failed)
 * @property {() => Promise<void>} close
 * @property {number} pending  paths changed and not yet saved
 * @property {boolean} failing
 * @property {number} size
 * @property {{ flushes: number, records: number, loadms: number, lastms: number, put: number, del: number }} stats
 * @property {Map<string, BaseEntry>} base
 */
