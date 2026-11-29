// SPDX-License-Identifier: MIT
/**
 * 9P2000 file server (the Plan 9 dialect: no .u, no .L) over a
 * host/rootfs.mjs Tree.
 *
 * `request(t)` takes exactly one complete T-message and returns exactly
 * one complete R-message: a Uint8Array when the answer is immediate, a
 * Promise only when the request has to wait for a lazy file to load. A
 * pending request that is flushed (Tflush) or aborted by Tversion settles
 * its Promise with `null`: nothing must be sent for it.
 *
 * Behaviour follows sys/man/5 and lib9p (srv.c, ramfs.c) of 9front; error
 * strings are the ones Plan 9 programs match on (see `Errors`).
 *
 * @module fs9p
 */

import { Tree, DMDIR, DMAPPEND, DMEXCL, DMTMP, DMVALID } from './rootfs.mjs';

export const Tversion = 100, Rversion = 101, Tauth = 102, Rauth = 103,
	Tattach = 104, Rattach = 105, Rerror = 107, Tflush = 108, Rflush = 109,
	Twalk = 110, Rwalk = 111, Topen = 112, Ropen = 113, Tcreate = 114,
	Rcreate = 115, Tread = 116, Rread = 117, Twrite = 118, Rwrite = 119,
	Tclunk = 120, Rclunk = 121, Tremove = 122, Rremove = 123, Tstat = 124,
	Rstat = 125, Twstat = 126, Rwstat = 127;

export const NOTAG = 0xffff;
export const NOFID = 0xffffffff;
/** Room for the Twrite/Rread header; iounit = msize - IOHDRSZ. */
export const IOHDRSZ = 24;
export const MAXWELEM = 16;
/** Fixed part of a stat entry, including its leading size[2]. */
export const STATFIXLEN = 49;
export const VERSION9P = '9P2000';

export const OREAD = 0, OWRITE = 1, ORDWR = 2, OEXEC = 3, OTRUNC = 0x10, ORCLOSE = 0x40;

const AEXEC = 1, AWRITE = 2, AREAD = 4;
const ACCESS = [AREAD, AWRITE, AREAD | AWRITE, AEXEC];

/** Error strings (Rerror ename). */
export const Errors = Object.freeze({
	nonexist: 'file does not exist',		/* port/error.h Enonexist */
	exist: 'file already exists',		/* Eexist */
	perm: 'permission denied',		/* Eperm */
	notdir: 'not a directory',		/* Enotdir */
	isdir: 'file is a directory',		/* Eisdir */
	fidinuse: 'fid in use',
	unknownfid: 'unknown fid',		/* lib9p */
	botch: '9P protocol botch',		/* lib9p: fid not (or already) open, wrong mode */
	openclone: 'cannot clone open fid',	/* lib9p */
	notempty: 'directory not empty',		/* devshr.c */
	locked: 'file is locked',		/* ramfs: DMEXCL */
	notowner: 'not owner',			/* ramfs */
	badoffset: 'bad offset',			/* lib9p: directory offset rule */
	short: 'i/o count too small',		/* Eshort: no whole dir entry fits */
	msize: 'message size too small',		/* Emsize */
	toobig: 'message larger than msize',
	auth: 'authentication not required',	/* lib9p, without its argv0 prefix */
	duptag: 'duplicate tag',			/* lib9p */
	badmsg: 'malformed 9P message',
	unknownmsg: 'unknown message type',
	filename: 'file name syntax',		/* Efilename */
	baddir: 'bad directory in wstat',		/* lib9p */
	wpath: 'wstat -- attempt to change qid.path',
	wvers: 'wstat -- attempt to change qid.vers',
	wtype: 'wstat -- attempt to change qid.type',
	wmismatch: 'wstat -- qid.type/mode mismatch',
	wbits: 'wstat -- unknown bits in mode',
	wuid: 'wstat -- attempt to change uid',
	deleted: 'create in deleted directory',	/* lib9p createfile */
});

class P9Error extends Error {}
/** @param {string} msg @returns {never} */
function fail(msg) { throw new P9Error(msg); }

/** Marker returned by handlers that must wait for a load, then be re-run. */
class Wait {
	/** @param {Promise<void>} promise */
	constructor(promise) { this.promise = promise; }
}

const utf8e = new TextEncoder();
const utf8d = new TextDecoder();
/** @type {Map<string, Uint8Array>} */
const strcache = new Map();
/** @param {string} s */
function sbytes(s) {
	let b = strcache.get(s);
	if (!b) {
		b = utf8e.encode(s);
		if (strcache.size < 4096) strcache.set(s, b);
	}
	return b;
}

// ---- little-endian primitives ----

/** @param {Uint8Array} b @param {number} o */
const g16 = (b, o) => b[o] | (b[o + 1] << 8);
/** @param {Uint8Array} b @param {number} o */
const g32 = (b, o) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
/** @param {Uint8Array} b @param {number} o @param {number} v */
function p16(b, o, v) { b[o] = v; b[o + 1] = v >>> 8; }
/** @param {Uint8Array} b @param {number} o @param {number} v */
function p32(b, o, v) { b[o] = v; b[o + 1] = v >>> 8; b[o + 2] = v >>> 16; b[o + 3] = v >>> 24; }
/** @param {Uint8Array} b @param {number} o @param {number} v non-negative integer < 2^53 */
function p64(b, o, v) {
	p32(b, o, v >>> 0 === v ? v : v % 4294967296);
	p32(b, o + 4, v > 0xffffffff ? Math.floor(v / 4294967296) : 0);
}
/** @param {Uint8Array} b @param {number} o @param {Uint8Array} s @returns {number} */
function pstr(b, o, s) { p16(b, o, s.length); b.set(s, o + 2); return o + 2 + s.length; }

/**
 * Header of an R-message of `size` bytes.
 * @param {number} size @param {number} type @param {number} tag
 */
function rmsg(size, type, tag) {
	const b = new Uint8Array(size);
	p32(b, 0, size);
	b[4] = type;
	p16(b, 5, tag);
	return b;
}

/** @param {import('./rootfs.mjs').Node} n @param {Uint8Array} b @param {number} o */
function pqid(b, o, n) {
	b[o] = n.qtype;
	p32(b, o + 1, n.vers);
	p64(b, o + 5, n.path);
}

/** @param {number} tag @param {string} msg */
function rerror(tag, msg) {
	let s = utf8e.encode(msg);
	if (s.length > 4096) s = s.subarray(0, 4096);
	const b = rmsg(9 + s.length, Rerror, tag);
	pstr(b, 7, s);
	return b;
}

/** @param {import('./rootfs.mjs').Node} n */
function statsize(n) {
	return STATFIXLEN + n.nameBytes.length + sbytes(n.uid).length + sbytes(n.gid).length + sbytes(n.muid).length;
}

/**
 * Encode n's stat entry (convD2M layout) at b[o]; returns the end offset.
 * @param {Uint8Array} b @param {number} o @param {import('./rootfs.mjs').Node} n
 */
function pstat(b, o, n) {
	const start = o;
	o += 2;
	p16(b, o, 0); o += 2;		/* type */
	p32(b, o, 0); o += 4;		/* dev */
	pqid(b, o, n); o += 13;
	p32(b, o, n.mode); o += 4;
	p32(b, o, n.atime); o += 4;
	p32(b, o, n.mtime); o += 4;
	p64(b, o, n.isDir ? 0 : Math.max(n.length, 0)); o += 8;
	o = pstr(b, o, n.nameBytes);
	o = pstr(b, o, sbytes(n.uid));
	o = pstr(b, o, sbytes(n.gid));
	o = pstr(b, o, sbytes(n.muid));
	p16(b, start, o - start - 2);
	return o;
}

/**
 * Decoded T-message.
 * @typedef {object} Fcall
 * @property {number} type
 * @property {number} tag
 * @property {number} [fid]
 * @property {number} [newfid]
 * @property {number} [afid]
 * @property {number} [msize]
 * @property {string} [version]
 * @property {string} [uname]
 * @property {string} [aname]
 * @property {number} [oldtag]
 * @property {string[]} [wname]
 * @property {number} [mode]
 * @property {number} [perm]
 * @property {string} [name]
 * @property {number} [offset]  -1 when negative as a vlong
 * @property {number} [count]
 * @property {Uint8Array} [data]
 * @property {Uint8Array} [stat]
 */

/** Bounds-checked reader over one message. */
class Reader {
	/** @param {Uint8Array} b */
	constructor(b) { this.b = b; this.o = 7; }
	/** @param {number} n */
	need(n) { if (this.o + n > this.b.length) fail(Errors.badmsg); }
	u8() { this.need(1); return this.b[this.o++]; }
	u16() { this.need(2); const v = g16(this.b, this.o); this.o += 2; return v; }
	u32() { this.need(4); const v = g32(this.b, this.o); this.o += 4; return v; }
	/** vlong offset: -1 if negative, else the value (exact below 2^53). */
	off() {
		this.need(8);
		const lo = g32(this.b, this.o), hi = g32(this.b, this.o + 4);
		this.o += 8;
		if (hi & 0x80000000) return -1;
		return hi * 4294967296 + lo;
	}
	str() {
		const n = this.u16();
		this.need(n);
		const s = utf8d.decode(this.b.subarray(this.o, this.o + n));
		this.o += n;
		return s;
	}
	/** @param {number} n */
	bytes(n) {
		this.need(n);
		const s = this.b.subarray(this.o, this.o + n);
		this.o += n;
		return s;
	}
}

/**
 * Decode one T-message (convM2S rules: the size field must equal the
 * buffer length and the body must be consumed exactly).
 * @param {Uint8Array} b
 * @returns {Fcall}
 */
export function decodeT(b) {
	const r = new Reader(b);
	const type = b[4], tag = g16(b, 5);
	/** @type {Fcall} */
	const f = { type, tag };
	switch (type) {
	case Tversion: f.msize = r.u32(); f.version = r.str(); break;
	case Tauth: f.afid = r.u32(); f.uname = r.str(); f.aname = r.str(); break;
	case Tattach: f.fid = r.u32(); f.afid = r.u32(); f.uname = r.str(); f.aname = r.str(); break;
	case Tflush: f.oldtag = r.u16(); break;
	case Twalk: {
		f.fid = r.u32(); f.newfid = r.u32();
		const n = r.u16();
		if (n > MAXWELEM) fail(Errors.badmsg);
		f.wname = [];
		for (let i = 0; i < n; i++) f.wname.push(r.str());
		break;
	}
	case Topen: f.fid = r.u32(); f.mode = r.u8(); break;
	case Tcreate: f.fid = r.u32(); f.name = r.str(); f.perm = r.u32(); f.mode = r.u8(); break;
	case Tread: f.fid = r.u32(); f.offset = r.off(); f.count = r.u32(); break;
	case Twrite: f.fid = r.u32(); f.offset = r.off(); f.count = r.u32(); f.data = r.bytes(f.count); break;
	case Tclunk: case Tremove: case Tstat: f.fid = r.u32(); break;
	case Twstat: f.fid = r.u32(); f.stat = r.bytes(r.u16()); break;
	default: fail(Errors.unknownmsg);
	}
	if (r.o !== b.length) fail(Errors.badmsg);
	return f;
}

/**
 * Decoded Twstat Dir; integers are null for "don't touch" (~0), strings ''.
 * @typedef {object} WDir
 * @property {number|null} qtype
 * @property {number|null} qvers
 * @property {boolean} qpathdt  qid.path is don't-touch
 * @property {number} qpathlo
 * @property {number} qpathhi
 * @property {number|null} mode
 * @property {number|null} atime
 * @property {number|null} mtime
 * @property {number|null} length  -1 if beyond 2^53
 * @property {string} name
 * @property {string} uid
 * @property {string} gid
 * @property {string} muid
 */

/**
 * Decode a stat entry for wstat (convM2D plus statcheck).
 * @param {Uint8Array} s
 * @returns {WDir}
 */
function decodeWstat(s) {
	if (s.length < STATFIXLEN || g16(s, 0) + 2 !== s.length) fail(Errors.baddir);
	let o = 2 + 2 + 4;		/* size, type, dev: type and dev are ignored */
	const qt = s[o], qv = g32(s, o + 1), qlo = g32(s, o + 5), qhi = g32(s, o + 9);
	o += 13;
	const mode = g32(s, o), atime = g32(s, o + 4), mtime = g32(s, o + 8);
	const llo = g32(s, o + 12), lhi = g32(s, o + 16);
	o += 20;
	const strs = [];
	for (let i = 0; i < 4; i++) {
		if (o + 2 > s.length) fail(Errors.baddir);
		const n = g16(s, o);
		if (o + 2 + n > s.length) fail(Errors.baddir);
		strs.push(utf8d.decode(s.subarray(o + 2, o + 2 + n)));
		o += 2 + n;
	}
	if (o !== s.length) fail(Errors.baddir);
	const M = 0xffffffff;
	return {
		qtype: qt === 0xff ? null : qt,
		qvers: qv === M ? null : qv,
		qpathdt: qlo === M && qhi === M, qpathlo: qlo, qpathhi: qhi,
		mode: mode === M ? null : mode,
		atime: atime === M ? null : atime,
		mtime: mtime === M ? null : mtime,
		length: llo === M && lhi === M ? null : (lhi >= 0x200000 ? -1 : lhi * 4294967296 + llo),
		name: strs[0], uid: strs[1], gid: strs[2], muid: strs[3],
	};
}

/** Per-fid state. */
class Fid {
	/** @param {import('./rootfs.mjs').Node} node @param {string} user */
	constructor(node, user) {
		this.node = node;
		this.user = user;
		/** Open mode, -1 when not open. */
		this.omode = -1;
		/** Holds a DMEXCL open. */
		this.excl = false;
		/** Directory read state: offset the next read must use, snapshot, index. */
		this.diroff = 0;
		/** @type {import('./rootfs.mjs').Node[] | null} */
		this.dirlist = null;
		this.diridx = 0;
	}
}

/**
 * @typedef {object} Fs9pOptions
 * @property {number} [msize]  largest msize the server accepts (default 1 MiB, the 9front
 *   kernel's upper bound; minimum 256)
 * @property {string} [user]   if set, every attach acts as this user whatever its uname
 * @property {boolean} [permissive] skip permission and ownership checks (default false)
 * @property {Record<string, string[]> | Map<string, string[]>} [groups]
 *   group name -> member user names; a user is always a member (and the leader) of the
 *   group named like itself
 */

/** One 9P connection: its own msize, fid table and pending requests. */
export class Connection {
	/** @param {Fs9p} srv */
	constructor(srv) {
		this.srv = srv;
		this.tree = srv.tree;
		/** Negotiated msize (the server maximum until Tversion). */
		this.msize = srv.msize;
		/** @type {Map<number, Fid>} */
		this.fids = new Map();
		/** @type {Map<number, { cancelled: boolean }>} */
		this.pending = new Map();
		this.request = this.request.bind(this);
	}

	/** Number of requests waiting (for lazy loads). */
	get npending() { return this.pending.size; }

	/** The client went away: every fid is clunked (ORCLOSE honoured), pending requests dropped. */
	close() {
		for (const e of this.pending.values()) e.cancelled = true;
		this.pending.clear();
		for (const x of this.fids.values()) this._release(x, true);
		this.fids.clear();
	}

	/**
	 * Serve one T-message.
	 * @param {Uint8Array} t exactly one complete T-message
	 * @returns {Uint8Array | Promise<Uint8Array | null>}
	 */
	request(t) {
		if (!(t instanceof Uint8Array)) throw new TypeError('request: Uint8Array expected');
		if (t.length < 7) return rerror(NOTAG, Errors.badmsg);
		const tag = g16(t, 5);
		if (g32(t, 0) !== t.length) return rerror(tag, Errors.badmsg);
		if (t.length > this.msize) return rerror(tag, Errors.toobig);
		/** @type {Fcall} */
		let f;
		try {
			f = decodeT(t);
		} catch (e) {
			return rerror(tag, e instanceof P9Error ? e.message : Errors.badmsg);
		}
		if (f.type === Tflush) return this._flush(f);
		if (f.type === Tversion) return this._version(f);
		if (this.pending.has(f.tag)) return rerror(f.tag, Errors.duptag);
		const r = this._dispatch(f);
		if (r instanceof Wait) return this._wait(f, r);
		return r;
	}

	/**
	 * @param {Fcall} f
	 * @param {Wait} w
	 * @returns {Promise<Uint8Array | null>}
	 */
	async _wait(f, w) {
		const entry = { cancelled: false };
		this.pending.set(f.tag, entry);
		try {
			/** @type {Uint8Array | Wait} */
			let r = w;
			while (r instanceof Wait) {
				try {
					await r.promise;
				} catch (e) {
					if (entry.cancelled) return null;
					return rerror(f.tag, String((e && e.message) || e || 'load failed'));
				}
				if (entry.cancelled) return null;
				r = this._dispatch(f);
			}
			return entry.cancelled ? null : r;
		} finally {
			if (this.pending.get(f.tag) === entry) this.pending.delete(f.tag);
		}
	}

	/**
	 * @param {Fcall} f
	 * @returns {Uint8Array | Wait}
	 */
	_dispatch(f) {
		try {
			switch (f.type) {
			case Tauth: return rerror(f.tag, Errors.auth);
			case Tattach: return this._attach(f);
			case Twalk: return this._walk(f);
			case Topen: return this._open(f);
			case Tcreate: return this._create(f);
			case Tread: return this._read(f);
			case Twrite: return this._write(f);
			case Tclunk: return this._clunk(f);
			case Tremove: return this._remove(f);
			case Tstat: return this._stat(f);
			case Twstat: return this._wstat(f);
			default: return rerror(f.tag, Errors.unknownmsg);
			}
		} catch (e) {
			if (e instanceof P9Error) return rerror(f.tag, e.message);
			return rerror(f.tag, String((e && e.message) || e));
		}
	}

	/** @param {number} fid */
	_fid(fid) {
		const x = this.fids.get(fid);
		if (!x) fail(Errors.unknownfid);
		return x;
	}

	/**
	 * Drop a fid's open state; ORCLOSE removes the file.
	 * @param {Fid} x
	 * @param {boolean} rclose honour ORCLOSE
	 */
	_release(x, rclose) {
		if (x.excl) {
			x.node.excl--;
			x.excl = false;
		}
		if (rclose && x.omode !== -1 && (x.omode & ORCLOSE)) {
			const n = x.node;
			if (n.parent && !(n.isDir && n.children.size)) this.tree._remove(n);
		}
		if (x.omode !== -1) {
			x.node.opens--;
			this.tree.touch(x.node);
		}
		x.omode = -1;
		x.dirlist = null;
	}

	/** @param {Fcall} f */
	_version(f) {
		for (const e of this.pending.values()) e.cancelled = true;
		this.pending.clear();
		for (const x of this.fids.values()) this._release(x, true);
		this.fids.clear();
		if (f.msize < 256) return rerror(f.tag, Errors.msize);
		let v = /** @type {string} */ (f.version);
		const dot = v.indexOf('.');
		if (dot >= 0) v = v.slice(0, dot);
		const m = /^9P(\d+)$/.exec(v);
		const reply = m && Number(m[1]) >= 2000 ? VERSION9P : 'unknown';
		this.msize = Math.min(/** @type {number} */ (f.msize), this.srv.msize);
		const s = sbytes(reply);
		const b = rmsg(7 + 4 + 2 + s.length, Rversion, f.tag);
		p32(b, 7, this.msize);
		pstr(b, 11, s);
		return b;
	}

	/** @param {Fcall} f */
	_flush(f) {
		const e = this.pending.get(/** @type {number} */ (f.oldtag));
		if (e) {
			e.cancelled = true;
			this.pending.delete(/** @type {number} */ (f.oldtag));
		}
		return rmsg(7, Rflush, f.tag);
	}

	/** @param {Fcall} f */
	_attach(f) {
		const fid = /** @type {number} */ (f.fid);
		if (this.fids.has(fid)) fail(Errors.fidinuse);
		if (f.afid !== NOFID) fail(Errors.unknownfid);	/* no Tauth ever succeeds */
		const user = this.srv.user ?? /** @type {string} */ (f.uname);
		const root = this.tree.root;
		this.fids.set(fid, new Fid(root, user));
		const b = rmsg(20, Rattach, f.tag);
		pqid(b, 7, root);
		return b;
	}

	/** @param {Fcall} f */
	_walk(f) {
		const x = this._fid(/** @type {number} */ (f.fid));
		if (x.omode !== -1) fail(Errors.openclone);
		const names = /** @type {string[]} */ (f.wname);
		if (names.length && !x.node.isDir) fail(Errors.notdir);
		const clone = f.newfid !== f.fid;
		if (clone && this.fids.has(/** @type {number} */ (f.newfid))) fail(Errors.fidinuse);
		const srv = this.srv;
		/** @type {import('./rootfs.mjs').Node[]} */
		const qids = [];
		let n = x.node;
		/** @type {string | null} */
		let err = null;
		for (const name of names) {
			if (!n.isDir) { err = Errors.notdir; break; }
			if (!srv._perm(n, x.user, AEXEC)) { err = Errors.perm; break; }
			let c;
			if (name === '..') c = n.parent ?? n;
			else c = /** @type {Map<string, any>} */ (n.children).get(name);
			if (!c) { err = Errors.nonexist; break; }
			n = c;
			qids.push(n);
		}
		if (qids.length === 0 && names.length) fail(/** @type {string} */ (err));
		if (qids.length === names.length) {
			if (clone) this.fids.set(/** @type {number} */ (f.newfid), new Fid(n, x.user));
			else x.node = n;
		}
		const b = rmsg(9 + 13 * qids.length, Rwalk, f.tag);
		p16(b, 7, qids.length);
		for (let i = 0; i < qids.length; i++) pqid(b, 9 + 13 * i, qids[i]);
		return b;
	}

	_iounit() { return this.msize - IOHDRSZ; }

	/**
	 * @param {number} type Ropen or Rcreate
	 * @param {number} tag
	 * @param {import('./rootfs.mjs').Node} n
	 */
	_ropen(type, tag, n) {
		const b = rmsg(24, type, tag);
		pqid(b, 7, n);
		p32(b, 20, this._iounit());
		return b;
	}

	/** @param {Fcall} f */
	_open(f) {
		const x = this._fid(/** @type {number} */ (f.fid));
		if (x.omode !== -1) fail(Errors.botch);
		const n = x.node, mode = /** @type {number} */ (f.mode), srv = this.srv;
		if (n.isDir && ((mode & 3) !== OREAD || (mode & OTRUNC))) fail(Errors.isdir);
		let p = ACCESS[mode & 3];
		if (mode & OTRUNC) p |= AWRITE;
		if (!srv._perm(n, x.user, p)) fail(Errors.perm);
		if ((mode & ORCLOSE) && !(n.parent && srv._perm(n.parent, x.user, AWRITE))) fail(Errors.perm);
		if ((n.mode & DMEXCL) && n.excl > 0) fail(Errors.locked);
		const trunc = !n.isDir && (mode & OTRUNC) !== 0 && (n.mode & DMAPPEND) === 0;
		if (!trunc && n.lazy) {
			const w = this.tree.load(n);
			if (w) return new Wait(w);
		}
		if (trunc) this.tree._truncate(n, 0, x.user);
		if (n.mode & DMEXCL) {
			n.excl++;
			x.excl = true;
		}
		x.omode = mode;
		x.diroff = 0;
		x.dirlist = null;
		n.atime = this.tree.now();
		n.opens++;
		this.tree.touch(n);
		return this._ropen(Ropen, f.tag, n);
	}

	/** @param {Fcall} f */
	_create(f) {
		const x = this._fid(/** @type {number} */ (f.fid));
		if (x.omode !== -1) fail(Errors.botch);
		const dir = x.node, srv = this.srv, mode = /** @type {number} */ (f.mode);
		const name = /** @type {string} */ (f.name);
		if (!dir.isDir) fail(Errors.notdir);
		if (dir.removed) fail(Errors.deleted);
		if (name === '' || name === '.' || name === '..' || name.includes('/') || name.includes('\0'))
			fail(Errors.filename);
		if (!srv._perm(dir, x.user, AWRITE)) fail(Errors.perm);
		if (/** @type {Map<string, any>} */ (dir.children).has(name)) fail(Errors.exist);
		let perm = /** @type {number} */ (f.perm) >>> 0;
		if (perm & DMDIR) {
			if ((mode & 3) !== OREAD || (mode & OTRUNC)) fail(Errors.isdir);
			perm = perm & (~0o777 | (dir.mode & 0o777));
		} else {
			perm = perm & (~0o666 | (dir.mode & 0o666));
		}
		perm = (perm & DMVALID) >>> 0;
		const n = this.tree._create(dir, name, perm, x.user, dir.gid);
		x.node = n;
		if (n.mode & DMEXCL) {
			n.excl++;
			x.excl = true;
		}
		x.omode = mode;
		x.diroff = 0;
		x.dirlist = null;
		n.opens++;
		return this._ropen(Rcreate, f.tag, n);
	}

	/** @param {Fcall} f */
	_read(f) {
		const x = this._fid(/** @type {number} */ (f.fid));
		const om = x.omode;
		if (om === -1 || (om & 3) === OWRITE) fail(Errors.botch);
		const off = /** @type {number} */ (f.offset);
		if (off < 0) fail(Errors.badoffset);
		let count = /** @type {number} */ (f.count);
		const max = this._iounit();
		if (count > max) count = max;
		const n = x.node;
		if (n.isDir) return this._readdir(x, f.tag, off, count);
		if (n.lazy) {
			const w = this.tree.load(n);
			if (w) return new Wait(w);
		}
		const len = n.length;
		const cnt = off >= len ? 0 : Math.min(count, len - off);
		const b = rmsg(11 + cnt, Rread, f.tag);
		p32(b, 7, cnt);
		if (cnt) {
			const valid = Math.min(n.data.length, len);
			if (off < valid) b.set(n.data.subarray(off, Math.min(off + cnt, valid)), 11);
			n.atime = this.tree.now();
		}
		return b;
	}

	/**
	 * Directory read: whole stat entries; offset 0 restarts, any other
	 * offset must be where the previous read ended (read(5)).
	 * @param {Fid} x @param {number} tag @param {number} off @param {number} count
	 */
	_readdir(x, tag, off, count) {
		if (off !== 0 && off !== x.diroff) fail(Errors.badoffset);
		const dir = x.node;
		let list = x.dirlist, start = x.diridx;
		if (off === 0 || !list) {
			list = [.../** @type {Map<string, any>} */ (dir.children).values()];
			start = 0;
		}
		let i = start, size = 0, more = false;
		for (; i < list.length; i++) {
			const c = list[i];
			if (c.removed) continue;
			if (c.length < 0 && c.lazy) {
				const w = this.tree.load(c);
				if (w) return new Wait(w);
			}
			const s = statsize(c);
			if (size + s > count) { more = true; break; }
			size += s;
		}
		if (size === 0 && more) fail(Errors.short);
		const b = rmsg(11 + size, Rread, tag);
		p32(b, 7, size);
		let o = 11;
		for (let j = start; j < i; j++) if (!list[j].removed) o = pstat(b, o, list[j]);
		x.dirlist = list;
		x.diridx = i;
		x.diroff = off + size;
		dir.atime = this.tree.now();
		return b;
	}

	/** @param {Fcall} f */
	_write(f) {
		const x = this._fid(/** @type {number} */ (f.fid));
		const om = x.omode;
		if (om === -1 || (om & 3) === OREAD || (om & 3) === OEXEC) fail(Errors.botch);
		const n = x.node;
		if (n.isDir) fail(Errors.isdir);
		let off = /** @type {number} */ (f.offset);
		if (off < 0) fail(Errors.badoffset);
		if (n.lazy) {
			const w = this.tree.load(n);
			if (w) return new Wait(w);
		}
		let data = /** @type {Uint8Array} */ (f.data);
		const max = this._iounit();
		if (data.length > max) data = data.subarray(0, max);
		if (n.mode & DMAPPEND) off = n.length;
		if (off + data.length > Number.MAX_SAFE_INTEGER) fail(Errors.badoffset);
		if (data.length) this.tree._write(n, off, data, x.user);
		const b = rmsg(11, Rwrite, f.tag);
		p32(b, 7, data.length);
		return b;
	}

	/** @param {Fcall} f */
	_clunk(f) {
		const x = this._fid(/** @type {number} */ (f.fid));
		this.fids.delete(/** @type {number} */ (f.fid));
		this._release(x, true);
		return rmsg(7, Rclunk, f.tag);
	}

	/** @param {Fcall} f */
	_remove(f) {
		const x = this._fid(/** @type {number} */ (f.fid));
		this.fids.delete(/** @type {number} */ (f.fid));	/* clunked even if the remove fails */
		this._release(x, false);
		const n = x.node, srv = this.srv;
		if (!n.parent) fail(Errors.perm);
		if (!srv._perm(n.parent, x.user, AWRITE)) fail(Errors.perm);
		if (n.isDir && /** @type {Map<string, any>} */ (n.children).size) fail(Errors.notempty);
		this.tree._remove(n);
		return rmsg(7, Rremove, f.tag);
	}

	/** @param {Fcall} f */
	_stat(f) {
		const x = this._fid(/** @type {number} */ (f.fid));
		const n = x.node;
		if (n.length < 0 && n.lazy) {
			const w = this.tree.load(n);
			if (w) return new Wait(w);
		}
		const s = statsize(n);
		if (9 + s > this.msize) fail(Errors.msize);
		const b = rmsg(9 + s, Rstat, f.tag);
		p16(b, 7, s);
		pstat(b, 9, n);
		return b;
	}

	/** @param {Fcall} f */
	_wstat(f) {
		const x = this._fid(/** @type {number} */ (f.fid));
		const d = decodeWstat(/** @type {Uint8Array} */ (f.stat));
		const n = x.node, srv = this.srv, u = x.user, tree = this.tree;
		/* qid checks, as lib9p's swstat */
		if (!d.qpathdt && (d.qpathlo !== n.path % 4294967296 || d.qpathhi !== Math.floor(n.path / 4294967296)))
			fail(Errors.wpath);
		if (d.qvers !== null && d.qvers !== n.vers) fail(Errors.wvers);
		if (d.mode !== null) {
			if (d.mode & ~DMVALID) fail(Errors.wbits);
			if (d.qtype !== null && d.qtype !== ((d.mode >>> 24) & 0xff)) fail(Errors.wmismatch);
			if ((d.mode & DMDIR) !== (n.mode & DMDIR)) fail(Errors.wtype);
		} else if (d.qtype !== null && d.qtype !== n.qtype) {
			fail(Errors.wtype);
		}
		if (d.uid !== '' && d.uid !== n.uid) fail(Errors.wuid);
		const strict = !srv.permissive;

		/* length: write permission on the file; a directory's can only be 0 */
		const setlen = d.length !== null && (n.isDir ? d.length !== 0 : d.length !== n.length);
		if (setlen) {
			if (n.isDir) fail(Errors.isdir);
			if (d.length === null || d.length < 0 || d.length > Number.MAX_SAFE_INTEGER) fail(Errors.badoffset);
			if (strict && !srv._perm(n, u, AWRITE)) fail(Errors.perm);
		}
		/* name: write permission in the parent, no clash */
		const rename = d.name !== '' && d.name !== n.name;
		if (rename) {
			if (d.name === '.' || d.name === '..' || d.name.includes('/') || d.name.includes('\0'))
				fail(Errors.filename);
			if (!n.parent) fail(Errors.perm);
			if (strict && !srv._perm(n.parent, u, AWRITE)) fail(Errors.perm);
			if (/** @type {Map<string, any>} */ (n.parent.children).has(d.name)) fail(Errors.exist);
		}
		/* mode and mtime: owner or leader of the file's group */
		const setmode = d.mode !== null && (d.mode >>> 0) !== n.mode;
		const setmtime = d.mtime !== null && d.mtime !== n.mtime;
		if ((setmode || setmtime) && strict && u !== n.uid && !srv._leader(u, n.gid)) fail(Errors.notowner);
		/* gid: owner and member of the new group, or leader of both */
		const setgid = d.gid !== '' && d.gid !== n.gid;
		if (setgid && strict &&
		    !(u === n.uid && srv._member(u, d.gid)) &&
		    !(srv._leader(u, n.gid) && srv._leader(u, d.gid)))
			fail(Errors.notowner);

		if (!(setlen || rename || setmode || setmtime || setgid))
			return rmsg(7, Rwstat, f.tag);	/* nothing to change (all don't-touch: a sync) */
		if (setlen && n.lazy) {
			const w = tree.load(n);
			if (w) return new Wait(w);
		}

		const oldPath = tree.pathOf(n);
		if (setlen) tree._truncate(n, /** @type {number} */ (d.length), u, true);
		if (rename) tree._rename(n, d.name);
		if (setmode) n.mode = d.mode >>> 0;
		if (setgid) n.gid = d.gid;
		if (!setlen) n.vers++;
		if (setmtime) n.mtime = /** @type {number} */ (d.mtime);
		if (!n.removed) {
			if (setlen) tree._emit('write', n);
			tree._emit('wstat', n, rename ? oldPath : undefined);
		}
		return rmsg(7, Rwstat, f.tag);
	}
}

/** The server: shared tree and options; one default connection. */
export class Fs9p {
	/**
	 * @param {Tree} tree
	 * @param {Fs9pOptions} [opts]
	 */
	constructor(tree, opts = {}) {
		if (!(tree instanceof Tree)) throw new TypeError('Fs9p: a rootfs Tree is required');
		this.tree = tree;
		this.msize = Math.max(256, Math.min(opts.msize ?? (1 << 20), 0xffffffff));
		/** @type {string | null} */
		this.user = opts.user ?? null;
		this.permissive = opts.permissive ?? false;
		/** @type {Map<string, Set<string>>} */
		this.groups = new Map();
		const g = opts.groups;
		if (g) for (const [k, v] of (g instanceof Map ? g : Object.entries(g))) this.groups.set(k, new Set(v));
		this.default = new Connection(this);
		/** Serve one T-message on the default connection (see Connection.request). */
		this.request = this.default.request;
	}

	/** A new connection with its own fids and msize. */
	connection() { return new Connection(this); }

	/** @param {string} user @param {string} group */
	_member(user, group) {
		return user === group || (this.groups.get(group)?.has(user) ?? false);
	}

	/** Group leader: the user named like the group. @param {string} user @param {string} group */
	_leader(user, group) { return user === group; }

	/**
	 * Owner/group/other permission check (lib9p hasperm, with group membership).
	 * @param {import('./rootfs.mjs').Node} n @param {string} user @param {number} p AREAD|AWRITE|AEXEC
	 */
	_perm(n, user, p) {
		if (this.permissive) return true;
		let m = n.mode & 7;
		if ((p & m) === p) return true;
		if (n.uid === user) {
			m |= (n.mode >>> 6) & 7;
			if ((p & m) === p) return true;
		}
		if (this._member(user, n.gid)) {
			m |= (n.mode >>> 3) & 7;
			if ((p & m) === p) return true;
		}
		return false;
	}
}
