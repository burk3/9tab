// SPDX-License-Identifier: MIT
/**
 * A small 9P2000 client for tests. It has its own codec (DataView based,
 * written from sys/man/5 and fcall.h, sharing nothing with host/fs9p.mjs)
 * so that codec bugs in the server do not cancel out.
 */

export const T = {
	version: 100, auth: 102, attach: 104, flush: 108, walk: 110, open: 112,
	create: 114, read: 116, write: 118, clunk: 120, remove: 122, stat: 124, wstat: 126,
};
export const R = {
	version: 101, auth: 103, attach: 105, error: 107, flush: 109, walk: 111, open: 113,
	create: 115, read: 117, write: 119, clunk: 121, remove: 123, stat: 125, wstat: 127,
};
export const NOTAG = 0xffff, NOFID = 0xffffffff;
export const OREAD = 0, OWRITE = 1, ORDWR = 2, OEXEC = 3, OTRUNC = 0x10, ORCLOSE = 0x40;
export const DMDIR = 0x80000000, DMAPPEND = 0x40000000, DMEXCL = 0x20000000, DMTMP = 0x04000000;

const te = new TextEncoder(), td = new TextDecoder();

/** Message builder. */
class W {
	constructor() { this.parts = []; this.n = 0; }
	/** @param {number} v */ u8(v) { this.parts.push([1, v]); this.n += 1; return this; }
	/** @param {number} v */ u16(v) { this.parts.push([2, v]); this.n += 2; return this; }
	/** @param {number} v */ u32(v) { this.parts.push([4, v]); this.n += 4; return this; }
	/** @param {number|bigint} v */ u64(v) { this.parts.push([8, BigInt(v)]); this.n += 8; return this; }
	/** @param {string} s */ str(s) { const b = te.encode(s); this.u16(b.length); return this.raw(b); }
	/** @param {Uint8Array} b */ raw(b) { this.parts.push([0, b]); this.n += b.length; return this; }
	bytes() {
		const out = new Uint8Array(this.n);
		const dv = new DataView(out.buffer);
		let o = 0;
		for (const [k, v] of this.parts) {
			if (k === 1) dv.setUint8(o, v);
			else if (k === 2) dv.setUint16(o, v, true);
			else if (k === 4) dv.setUint32(o, v, true);
			else if (k === 8) dv.setBigUint64(o, v, true);
			else out.set(v, o);
			o += k || v.length;
		}
		return out;
	}
}

/**
 * Encode a T-message.
 * @param {number} type
 * @param {number} tag
 * @param {(w: W) => void} [body]
 */
export function tmsg(type, tag, body) {
	const w = new W();
	if (body) body(w);
	const b = w.bytes();
	const out = new Uint8Array(7 + b.length);
	const dv = new DataView(out.buffer);
	dv.setUint32(0, out.length, true);
	dv.setUint8(4, type);
	dv.setUint16(5, tag, true);
	out.set(b, 7);
	return out;
}

/** Reader. */
class Rd {
	/** @param {Uint8Array} b @param {number} o */
	constructor(b, o = 0) { this.b = b; this.dv = new DataView(b.buffer, b.byteOffset, b.byteLength); this.o = o; }
	u8() { return this.dv.getUint8(this.o++); }
	u16() { const v = this.dv.getUint16(this.o, true); this.o += 2; return v; }
	u32() { const v = this.dv.getUint32(this.o, true); this.o += 4; return v; }
	u64() { const v = this.dv.getBigUint64(this.o, true); this.o += 8; return v; }
	str() { const n = this.u16(); const s = td.decode(this.b.subarray(this.o, this.o + n)); this.o += n; return s; }
	raw(n) { const s = this.b.subarray(this.o, this.o + n); this.o += n; return s; }
	qid() { return { type: this.u8(), vers: this.u32(), path: this.u64() }; }
}

/**
 * @typedef {{ type: number, vers: number, path: bigint }} Qid
 * @typedef {{ size: number, type: number, dev: number, qid: Qid, mode: number, atime: number,
 *   mtime: number, length: bigint, name: string, uid: string, gid: string, muid: string }} Dir
 */

/**
 * Decode one stat entry at b[o]. Returns [dir, nextOffset].
 * @param {Uint8Array} b @param {number} [o]
 * @returns {[Dir, number]}
 */
export function decodeDir(b, o = 0) {
	const r = new Rd(b, o);
	const size = r.u16();
	const d = {
		size, type: r.u16(), dev: r.u32(), qid: r.qid(), mode: r.u32(), atime: r.u32(), mtime: r.u32(),
		length: r.u64(), name: r.str(), uid: r.str(), gid: r.str(), muid: r.str(),
	};
	if (r.o !== o + 2 + size) throw new Error(`stat entry size ${size} but fields end at ${r.o - o - 2}`);
	return [d, r.o];
}

/**
 * Encode a stat entry; omitted fields are "don't touch".
 * @param {Partial<{ type: number, dev: number, qid: { type: number, vers: number, path: bigint },
 *   mode: number, atime: number, mtime: number, length: bigint|number, name: string, uid: string,
 *   gid: string, muid: string }>} d
 */
export function encodeDir(d) {
	const w = new W();
	const q = d.qid ?? { type: 0xff, vers: 0xffffffff, path: 0xffffffffffffffffn };
	w.u16(d.type ?? 0xffff).u32(d.dev ?? 0xffffffff)
		.u8(q.type).u32(q.vers).u64(q.path)
		.u32(d.mode ?? 0xffffffff).u32(d.atime ?? 0xffffffff).u32(d.mtime ?? 0xffffffff)
		.u64(d.length ?? 0xffffffffffffffffn)
		.str(d.name ?? '').str(d.uid ?? '').str(d.gid ?? '').str(d.muid ?? '');
	const body = w.bytes();
	const out = new Uint8Array(2 + body.length);
	new DataView(out.buffer).setUint16(0, body.length, true);
	out.set(body, 2);
	return out;
}

/**
 * Decode an R-message into a plain object.
 * @param {Uint8Array} b
 */
export function decodeR(b) {
	const r = new Rd(b);
	const size = r.u32();
	if (size !== b.length) throw new Error(`R-message size field ${size} != length ${b.length}`);
	const type = r.u8(), tag = r.u16();
	/** @type {any} */
	const m = { type, tag };
	switch (type) {
	case R.version: m.msize = r.u32(); m.version = r.str(); break;
	case R.auth: m.aqid = r.qid(); break;
	case R.error: m.ename = r.str(); break;
	case R.attach: m.qid = r.qid(); break;
	case R.walk: { const n = r.u16(); m.wqid = []; for (let i = 0; i < n; i++) m.wqid.push(r.qid()); break; }
	case R.open: case R.create: m.qid = r.qid(); m.iounit = r.u32(); break;
	case R.read: { const n = r.u32(); m.data = r.raw(n); break; }
	case R.write: m.count = r.u32(); break;
	case R.stat: { const n = r.u16(); m.stat = r.raw(n); m.dir = decodeDir(m.stat)[0]; break; }
	case R.flush: case R.clunk: case R.remove: case R.wstat: break;
	default: throw new Error(`unexpected R type ${type}`);
	}
	if (r.o !== b.length) throw new Error(`R-message type ${type}: ${b.length - r.o} trailing bytes`);
	return m;
}

export class P9Error extends Error {}

/** Client over an Fs9p connection's request function. */
export class Client {
	/** @param {(t: Uint8Array) => Uint8Array | Promise<Uint8Array|null>} request */
	constructor(request) {
		this.request = request;
		this.tag = 1;
		/** Set by each rpc: whether the reply came back synchronously. */
		this.sync = true;
	}

	/**
	 * Send a T-message, decode the reply; Rerror throws P9Error(ename).
	 * @param {Uint8Array} t
	 */
	async rpc(t) {
		let r = this.request(t);
		this.sync = r instanceof Uint8Array;
		r = await r;
		if (r === null) throw new Error('request was flushed');
		const m = decodeR(r);
		const tag = new DataView(t.buffer, t.byteOffset).getUint16(5, true);
		if (m.tag !== tag) throw new Error(`reply tag ${m.tag} != ${tag}`);
		if (m.type === R.error) throw new P9Error(m.ename);
		const ttype = t[4];
		if (m.type !== ttype + 1) throw new Error(`reply type ${m.type} for T ${ttype}`);
		return m;
	}

	nexttag() { const t = this.tag; this.tag = (this.tag + 1) % 0xffff; return t; }

	version(msize = 8216, version = '9P2000') {
		return this.rpc(tmsg(T.version, NOTAG, (w) => w.u32(msize).str(version)));
	}
	attach(fid, uname = 'glenda', aname = '', afid = NOFID) {
		return this.rpc(tmsg(T.attach, this.nexttag(), (w) => w.u32(fid).u32(afid).str(uname).str(aname)));
	}
	auth(afid, uname = 'glenda', aname = '') {
		return this.rpc(tmsg(T.auth, this.nexttag(), (w) => w.u32(afid).str(uname).str(aname)));
	}
	/** @param {number} fid @param {number} newfid @param {string[]} names */
	walk(fid, newfid, names) {
		return this.rpc(tmsg(T.walk, this.nexttag(), (w) => { w.u32(fid).u32(newfid).u16(names.length); for (const n of names) w.str(n); }));
	}
	open(fid, mode) { return this.rpc(tmsg(T.open, this.nexttag(), (w) => w.u32(fid).u8(mode))); }
	create(fid, name, perm, mode) {
		return this.rpc(tmsg(T.create, this.nexttag(), (w) => w.u32(fid).str(name).u32(perm >>> 0).u8(mode)));
	}
	read(fid, offset, count) {
		return this.rpc(tmsg(T.read, this.nexttag(), (w) => w.u32(fid).u64(offset).u32(count)));
	}
	/** @param {number} fid @param {number|bigint} offset @param {Uint8Array|string} data */
	write(fid, offset, data) {
		const b = typeof data === 'string' ? te.encode(data) : data;
		return this.rpc(tmsg(T.write, this.nexttag(), (w) => w.u32(fid).u64(offset).u32(b.length).raw(b)));
	}
	clunk(fid) { return this.rpc(tmsg(T.clunk, this.nexttag(), (w) => w.u32(fid))); }
	remove(fid) { return this.rpc(tmsg(T.remove, this.nexttag(), (w) => w.u32(fid))); }
	stat(fid) { return this.rpc(tmsg(T.stat, this.nexttag(), (w) => w.u32(fid))); }
	/** @param {number} fid @param {Uint8Array} st encoded stat entry */
	wstat(fid, st) { return this.rpc(tmsg(T.wstat, this.nexttag(), (w) => w.u32(fid).u16(st.length).raw(st))); }

	/** Read a whole file (or directory) through an open fid. */
	async readAll(fid, count = 8192) {
		const parts = [];
		let off = 0;
		for (;;) {
			const m = await this.read(fid, off, count);
			if (m.data.length === 0) break;
			parts.push(m.data.slice());
			off += m.data.length;
		}
		const out = new Uint8Array(off);
		let o = 0;
		for (const p of parts) { out.set(p, o); o += p.length; }
		return out;
	}

	/** Decode a sequence of stat entries (a directory read). */
	static dirs(b) {
		const out = [];
		for (let o = 0; o < b.length;) {
			const [d, n] = decodeDir(b, o);
			out.push(d);
			o = n;
		}
		return out;
	}
}

export const text = (b) => td.decode(b);
