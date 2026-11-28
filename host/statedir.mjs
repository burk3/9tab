// SPDX-License-Identifier: MIT
/**
 * A StateStore (host/rootstate.mjs) in a directory, for the Node CLI
 * (`--state <dir>`). Node-only: loaded by host/cli.mjs (and tests), never
 * by the shared modules.
 *
 * The directory holds numbered batch files, `0000000001.b`, ..., one per
 * commit, and `meta.json` (the node's identity: MAC, name). A commit
 * writes its batch to `<n>.b.tmp`, fsyncs it, renames it to `<n>.b` and
 * fsyncs the directory, so a kill at any instant leaves either the whole
 * batch or none of it (a `.tmp` left behind is deleted at the next load).
 * Loading replays the batches in order from the newest *base* batch (one
 * that holds the whole state; older ones are deleted). When the batches
 * hold more than twice the live data (or more than MAXBATCHES files), a
 * commit is followed by a compaction: every live record into a new base
 * batch, written the same way, then the older batches are deleted.
 *
 * Batch file: "9BST", version 1, flags (1: base), 2 bytes zero, the
 * record count (u32 LE); then per record a u32 LE header length, the
 * header (JSON: p path, k kind file|dir|gone|del, m mode, u uid, g gid,
 * w muid, t mtime, f fresh, s data size) and `s` data bytes; then the
 * count again and "END.". `del` drops the path's record. A batch that does
 * not parse is skipped (and reported by `warnings`).
 *
 * @module statedir
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

const MAGIC = [0x39, 0x42, 0x53, 0x54];	/* "9BST" */
const END = [0x45, 0x4e, 0x44, 0x2e];	/* "END." */
const VERSION = 1;
const BASE = 1;
const MAXBATCHES = 256;
const utf8 = new TextEncoder();
const text = new TextDecoder();

/** @param {number} n */
const batchName = (n) => String(n).padStart(10, '0') + '.b';

/** @param {string} dir */
async function syncDir(dir) {
	let fh;
	try {
		fh = await fsp.open(dir, 'r');
		await fh.sync();
	} catch {
		/* Windows cannot open a directory; NTFS orders the rename with the data */
	} finally {
		await fh?.close().catch(() => {});
	}
}

/**
 * Write a file atomically: tmp, fsync, rename, fsync the directory.
 * @param {string} file @param {Uint8Array[]} parts
 */
async function atomicWrite(file, parts) {
	const tmp = file + '.tmp';
	const fh = await fsp.open(tmp, 'w');
	try {
		await fh.writev(parts);
		await fh.sync();
	} finally {
		await fh.close();
	}
	await fsp.rename(tmp, file);
	await syncDir(path.dirname(file));
}

/**
 * @typedef {{ p: string, k: 'file'|'dir'|'gone'|'del', m?: number, u?: string, g?: string, w?: string, t?: number, f?: boolean, s?: number }} Header
 * @typedef {{ h: Header, file: number, off: number }} Entry  where a live record's data is
 */

/**
 * Parse one batch file.
 * @param {Uint8Array} b
 * @returns {{ base: boolean, recs: Array<{ h: Header, off: number }> }}
 */
function parseBatch(b) {
	const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
	if (b.length < 20 || MAGIC.some((x, i) => b[i] !== x) || b[4] !== VERSION) throw new Error('not a state batch');
	const count = dv.getUint32(8, true);
	let o = 12;
	const recs = [];
	for (let i = 0; i < count; i++) {
		if (o + 4 > b.length) throw new Error('truncated');
		const hl = dv.getUint32(o, true);
		o += 4;
		if (o + hl > b.length) throw new Error('truncated');
		/** @type {Header} */
		const h = JSON.parse(text.decode(b.subarray(o, o + hl)));
		o += hl;
		const s = h.s ?? 0;
		if (typeof h.p !== 'string' || o + s > b.length) throw new Error('bad record');
		recs.push({ h, off: o });
		o += s;
	}
	if (o + 8 !== b.length || dv.getUint32(o, true) !== count || END.some((x, i) => b[o + 4 + i] !== x)) throw new Error('bad trailer');
	return { base: (b[5] & BASE) !== 0, recs };
}

/**
 * Encode a batch.
 * @param {Array<{ h: Header, data?: Uint8Array }>} recs @param {boolean} base
 * @returns {{ parts: Uint8Array[], offs: number[], size: number }}
 */
function encodeBatch(recs, base) {
	const head = new Uint8Array(12);
	head.set(MAGIC);
	head[4] = VERSION;
	head[5] = base ? BASE : 0;
	new DataView(head.buffer).setUint32(8, recs.length, true);
	const parts = [head];
	const offs = [];
	let o = 12;
	for (const r of recs) {
		const hb = utf8.encode(JSON.stringify(r.h));
		const l = new Uint8Array(4);
		new DataView(l.buffer).setUint32(0, hb.length, true);
		parts.push(l, hb);
		o += 4 + hb.length;
		offs.push(o);
		if (r.data && r.data.length) {
			parts.push(r.data);
			o += r.data.length;
		}
	}
	const tail = new Uint8Array(8);
	new DataView(tail.buffer).setUint32(0, recs.length, true);
	tail.set(END, 4);
	parts.push(tail);
	return { parts, offs, size: o + 8 };
}

/** @param {import('./rootstate.mjs').StateRecord} r @returns {Header} */
function header(r) {
	if (r.kind === 'gone') return { p: r.path, k: 'gone' };
	/** @type {Header} */
	const h = { p: r.path, k: r.kind, m: r.mode, u: r.uid, g: r.gid, w: r.muid, t: r.mtime };
	if (r.kind === 'dir') h.f = !!r.fresh;
	else h.s = r.data?.length ?? 0;
	return h;
}

/** @param {Header} h @param {Uint8Array} [data] @returns {import('./rootstate.mjs').StateRecord} */
function record(h, data) {
	if (h.k === 'gone') return { path: h.p, kind: 'gone' };
	/** @type {import('./rootstate.mjs').StateRecord} */
	const r = { path: h.p, kind: /** @type {'file'|'dir'} */ (h.k), mode: h.m, uid: h.u, gid: h.g, muid: h.w, mtime: h.t };
	if (h.k === 'dir') r.fresh = !!h.f;
	else r.data = data ?? new Uint8Array(0);
	return r;
}

/** A StateStore in a directory. */
export class DirStore {
	/** @param {string} dir */
	constructor(dir) {
		this.dir = path.resolve(dir);
		/** @type {Map<string, Entry>} */
		this.index = new Map();
		/** batch number -> its size in bytes */
		/** @type {Map<number, number>} */
		this.files = new Map();
		this.next = 1;
		/** batches that did not parse at the last load */
		/** @type {string[]} */
		this.warnings = [];
		/** @type {Promise<any>} */
		this.chain = Promise.resolve();
		this.compactions = 0;
	}

	/** @param {() => Promise<any>} f */
	_serial(f) {
		const p = this.chain.then(f);
		this.chain = p.catch(() => {});
		return p;
	}

	/** The node's identity saved with the state, or null. */
	readMeta() {
		try {
			return JSON.parse(fs.readFileSync(path.join(this.dir, 'meta.json'), 'utf8'));
		} catch {
			return null;
		}
	}

	/** @param {object} meta */
	async writeMeta(meta) {
		await fsp.mkdir(this.dir, { recursive: true });
		await atomicWrite(path.join(this.dir, 'meta.json'), [utf8.encode(JSON.stringify(meta) + '\n')]);
	}

	/** @returns {Promise<import('./rootstate.mjs').StateRecord[]>} */
	load() {
		return this._serial(async () => {
			await fsp.mkdir(this.dir, { recursive: true });
			const names = await fsp.readdir(this.dir);
			for (const n of names) if (n.endsWith('.tmp')) await fsp.unlink(path.join(this.dir, n)).catch(() => {});
			const nums = names.map((n) => /^(\d{10})\.b$/.exec(n)).filter(Boolean).map((m) => Number(m[1])).sort((a, b) => a - b);
			this.warnings = [];
			/** @type {Array<{ n: number, buf: Uint8Array, base: boolean, recs: Array<{ h: Header, off: number }> }>} */
			const batches = [];
			for (const n of nums) {
				const buf = new Uint8Array(await fsp.readFile(path.join(this.dir, batchName(n))));
				try {
					batches.push({ n, buf, ...parseBatch(buf) });
				} catch (e) {
					this.warnings.push(`${batchName(n)}: ${/** @type {Error} */ (e).message}`);
				}
			}
			let from = 0;
			for (let i = batches.length - 1; i >= 0; i--) if (batches[i].base) { from = i; break; }
			for (const b of batches.slice(0, from)) await fsp.unlink(path.join(this.dir, batchName(b.n))).catch(() => {});
			this.index.clear();
			this.files.clear();
			/** @type {Map<string, Uint8Array>} */
			const bufs = new Map();
			for (const b of batches.slice(from)) {
				this.files.set(b.n, b.buf.length);
				for (const { h, off } of b.recs) {
					if (h.k === 'del') {
						this.index.delete(h.p);
						bufs.delete(h.p);
					} else {
						this.index.set(h.p, { h, file: b.n, off });
						if (h.s) bufs.set(h.p, b.buf.subarray(off, off + h.s));
						else bufs.delete(h.p);
					}
				}
			}
			this.next = (nums.length ? nums[nums.length - 1] : 0) + 1;
			return [...this.index.values()].map((e) => record(e.h, bufs.get(e.h.p)));
		});
	}

	/** @param {{ put?: import('./rootstate.mjs').StateRecord[], del?: string[] }} batch */
	commit(batch) {
		return this._serial(async () => {
			/** @type {Array<{ h: Header, data?: Uint8Array }>} */
			const recs = [];
			for (const p of batch.del ?? []) recs.push({ h: { p, k: 'del' } });
			for (const r of batch.put ?? []) recs.push({ h: header(r), data: r.kind === 'file' ? r.data : undefined });
			if (!recs.length) return;
			await fsp.mkdir(this.dir, { recursive: true });
			const n = this.next++;
			const enc = encodeBatch(recs, false);
			await atomicWrite(path.join(this.dir, batchName(n)), enc.parts);
			this.files.set(n, enc.size);
			recs.forEach((r, i) => {
				if (r.h.k === 'del') this.index.delete(r.h.p);
				else this.index.set(r.h.p, { h: r.h, file: n, off: enc.offs[i] });
			});
			let live = 0, disk = 0;
			for (const e of this.index.values()) live += e.h.s ?? 0;
			for (const s of this.files.values()) disk += s;
			if (this.files.size > MAXBATCHES || disk > 2 * live + (4 << 20)) await this._compact();
		});
	}

	/** Every live record into one new base batch; the older batches go. */
	async _compact() {
		const entries = [...this.index.values()];
		/** @type {Map<number, import('node:fs/promises').FileHandle>} */
		const open = new Map();
		/** @type {Array<{ h: Header, data?: Uint8Array }>} */
		const recs = [];
		try {
			for (const e of entries) {
				let data;
				if (e.h.s) {
					let fh = open.get(e.file);
					if (!fh) open.set(e.file, (fh = await fsp.open(path.join(this.dir, batchName(e.file)), 'r')));
					data = new Uint8Array(e.h.s);
					await fh.read(data, 0, e.h.s, e.off);
				}
				recs.push({ h: e.h, data });
			}
		} finally {
			for (const fh of open.values()) await fh.close();
		}
		const n = this.next++;
		const enc = encodeBatch(recs, true);
		await atomicWrite(path.join(this.dir, batchName(n)), enc.parts);
		const old = [...this.files.keys()];
		this.files.clear();
		this.files.set(n, enc.size);
		recs.forEach((r, i) => this.index.set(r.h.p, { h: r.h, file: n, off: enc.offs[i] }));
		for (const o of old) await fsp.unlink(path.join(this.dir, batchName(o))).catch(() => {});
		this.compactions++;
	}

	clear() {
		return this._serial(async () => {
			for (const n of this.files.keys()) await fsp.unlink(path.join(this.dir, batchName(n))).catch(() => {});
			this.files.clear();
			this.index.clear();
			/* an empty base batch, so that anything older that is left is ignored */
			const n = this.next++;
			const enc = encodeBatch([], true);
			await fsp.mkdir(this.dir, { recursive: true });
			await atomicWrite(path.join(this.dir, batchName(n)), enc.parts);
			this.files.set(n, enc.size);
		});
	}

	/** bytes in the batch files */
	get diskBytes() { let s = 0; for (const v of this.files.values()) s += v; return s; }
}
