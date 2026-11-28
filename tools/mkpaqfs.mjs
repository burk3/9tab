#!/usr/bin/env node
// SPDX-License-Identifier: MIT
/**
 * mkpaqfs on the host: 9front's paqfs(4) image format, written as
 * sys/src/cmd/paqfs/mkpaqfs.c writes it, from a tree described by
 * disk/mkfs proto files (libdisk/proto.c rules), so the kernel build
 * needs no Plan 9 system.
 *
 *	node tools/mkpaqfs.mjs [-1..-9] [-b blocksize] [-l label] [-t time] [-C dir]
 *		[--seed seed.tar] [--overlay dir|--no-overlay] [-v] -o out.paq proto...
 *	node tools/mkpaqfs.mjs --ls file.paq     # the image's tree: mode uid gid size mtime path sha1
 *
 * Proto source paths: an absolute path (or a line without one) names a
 * file in the 9back system root (tools/rootsrc.mjs: the seed with root/
 * applied), as `disk/mkfs -s /` takes them from the installed system; a
 * relative one is a host file relative to -C (default sys/src/9/wasm, the
 * kernel directory, as 9front's bootfs.proto is read from the kernel's).
 * $objtype is arm64.  Output is deterministic: entries are sorted by name
 * and the header time is -t (default: the newest mtime in the tree).
 *
 * Format (paqfs.h): header (44 bytes), blocks (12-byte header, then the
 * block, raw-deflated when that is shorter), trailer (28 bytes: magic,
 * root offset, SHA-1 of everything before the trailer's digest). A file is
 * a pointer block of 4-byte offsets of its data blocks (the last one
 * zero-padded); a directory is a pointer block of directory blocks, each a
 * run of entries (size[2] qid[4] mode[4] mtime[4] length[4] offset[4]
 * name uid gid, strings as len+2[2] bytes). Integers are big-endian;
 * block checksums are libflate's adler32 started at 0 over the whole
 * unencoded block. Qids number the entries in post order from 1.
 *
 * @module mkpaqfs
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { encodePath, decodeName } from './hostpath.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const HeaderMagic = 0x529ab12b, HeaderSize = 44, BigHeaderMagic = 0x25a9;
export const BlockMagic = 0x198a1cbf, BlockSize = 12, BigBlockMagic = 0x91a8;
export const TrailerMagic = 0x6b46e688, TrailerSize = 28, Version = 1;
export const MaxBlockSize = 512 * 1024, MinBlockSize = 512, MinDirSize = 28;
export const DirBlock = 0, DataBlock = 1, PointerBlock = 2;
export const NoEnc = 0, DeflateEnc = 1;
const DMDIR = 0x80000000, DMAPPEND = 0x40000000, DMEXCL = 0x20000000;
const OffsetSize = 4;

/** libflate adler32(0, b, n): note the start value 0, not zlib's 1 */
export function adler32(b) {
	let s1 = 0, s2 = 0;
	for (let i = 0; i < b.length;) {
		const e = Math.min(b.length, i + 5552);
		for (; i < e; i++) { s1 += b[i]; s2 += s1; }
		s1 %= 65521;
		s2 %= 65521;
	}
	return ((s2 << 16) | s1) >>> 0;
}

const utf8 = new TextEncoder();
const utf8d = new TextDecoder();

/**
 * @typedef {object} PaqNode
 * @property {string} name
 * @property {number} mode   permission bits, plus DMDIR for a directory (DMAPPEND kept)
 * @property {string} uid
 * @property {string} gid
 * @property {number} mtime
 * @property {Uint8Array} [data]       files
 * @property {PaqNode[]} [children]    directories
 */

/**
 * Write a paqfs image.
 * @param {PaqNode} root
 * @param {{ blocksize?: number, level?: number, label?: string, time?: number, uncompressed?: boolean }} [opts]
 * @returns {Uint8Array}
 */
export function mkpaqfs(root, opts = {}) {
	const bs = opts.blocksize ?? 4096;
	if (bs < MinBlockSize || bs > MaxBlockSize) throw new Error(`mkpaqfs: block size ${bs} out of range`);
	const level = opts.level ?? 6;
	/** @type {Uint8Array[]} */
	const out = [];
	let off = 0;
	const sha = crypto.createHash('sha1');
	const write = (b) => { out.push(b); off += b.length; sha.update(b); };
	let qid = 1;

	// header
	const h = new Uint8Array(HeaderSize);
	const hv = new DataView(h.buffer);
	if (bs < 65536) {
		hv.setUint32(0, HeaderMagic);
		hv.setUint16(4, Version);
		hv.setUint16(6, bs);
	} else {
		hv.setUint16(0, BigHeaderMagic);
		hv.setUint16(2, Version);
		hv.setUint32(4, bs);
	}
	hv.setUint32(8, (opts.time ?? 0) >>> 0);
	const label = utf8.encode(opts.label ?? root.name).subarray(0, 31);
	h.set(label, 12);
	write(h);

	/** @param {Uint8Array} b a whole block @param {number} type @returns {number} its offset */
	const writeBlock = (b, type) => {
		const at = off;
		let enc = NoEnc, body = b;
		if (!opts.uncompressed) {
			const c = new Uint8Array(deflateRawSync(b, { level }));
			if (c.length > 0 && c.length < bs) { enc = DeflateEnc; body = c; }
		}
		const bh = new Uint8Array(BlockSize);
		const v = new DataView(bh.buffer);
		if (body.length < 65536) {
			v.setUint32(0, BlockMagic);
			v.setUint16(4, body.length);
		} else {
			v.setUint16(0, BigBlockMagic);
			v.setUint32(2, body.length);
		}
		bh[6] = type;
		bh[7] = enc;
		v.setUint32(8, adler32(b));
		write(bh);
		write(body);
		return at;
	};

	/** @param {PaqNode} n */
	const dirSize = (n) => MinDirSize + utf8.encode(n.name).length + utf8.encode(n.uid).length + utf8.encode(n.gid).length;

	/**
	 * @param {Uint8Array} b @param {number} o
	 * @param {{ qid: number, mode: number, mtime: number, length: number, offset: number, name: string, uid: string, gid: string }} d
	 */
	const putDir = (b, o, d) => {
		const v = new DataView(b.buffer, b.byteOffset);
		const strs = [d.name, d.uid, d.gid].map((s) => utf8.encode(s));
		const size = MinDirSize + strs.reduce((a, s) => a + s.length, 0);
		if (size >= 65536) throw new Error(`mkpaqfs: entry too large: ${d.name}`);
		v.setUint16(o, size);
		v.setUint32(o + 2, d.qid);
		v.setUint32(o + 6, d.mode);
		v.setUint32(o + 10, d.mtime);
		v.setUint32(o + 14, d.length);
		v.setUint32(o + 18, d.offset);
		let p = o + 22;
		for (const s of strs) {
			v.setUint16(p, s.length + 2);
			b.set(s, p + 2);
			p += 2 + s.length;
		}
		return size;
	};

	/** @param {PaqNode} n @param {number} offset @param {number} length */
	const alloc = (n, offset, length) => ({
		qid: qid++, mode: (n.mode & (DMDIR | DMAPPEND | 0o777)) >>> 0, mtime: n.mtime >>> 0,
		length, offset, name: n.name, uid: n.uid, gid: n.gid,
	});

	/** @param {PaqNode} n */
	const file = (n) => {
		const data = n.data ?? new Uint8Array(0);
		const ptr = new Uint8Array(bs);
		const pv = new DataView(ptr.buffer);
		let nb = 0;
		for (let o = 0; o < data.length; o += bs) {
			if (nb >= bs / OffsetSize) throw new Error(`mkpaqfs: file too big for blocksize: ${n.name}`);
			let blk = data.subarray(o, o + bs);
			if (blk.length < bs) { const p = new Uint8Array(bs); p.set(blk); blk = p; }
			pv.setUint32(nb++ * OffsetSize, writeBlock(blk, DataBlock));
		}
		return alloc(n, writeBlock(ptr, PointerBlock), data.length);
	};

	/** @param {PaqNode} n */
	const dir = (n) => {
		const kids = (n.children ?? []).slice().sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
		const ptr = new Uint8Array(bs);
		const pv = new DataView(ptr.buffer);
		let blk = new Uint8Array(bs), used = 0, nb = 0;
		const flush = () => {
			if (nb >= bs / OffsetSize) throw new Error(`mkpaqfs: directory too big for blocksize: ${n.name}`);
			pv.setUint32(nb++ * OffsetSize, writeBlock(blk, DirBlock));
			blk = new Uint8Array(bs);
			used = 0;
		};
		for (const k of kids) {
			const d = k.mode & DMDIR ? dir(k) : file(k);
			if (used + dirSize(k) >= bs) flush();
			if (used + dirSize(k) >= bs) throw new Error(`mkpaqfs: directory entry does not fit in a block: ${k.name}`);
			used += putDir(blk, used, d);
		}
		if (used > 0) flush();
		return alloc(n, writeBlock(ptr, PointerBlock), 0);
	};

	const rd = root.mode & DMDIR ? dir(root) : file(root);
	const rb = new Uint8Array(bs);
	putDir(rb, 0, rd);
	const rootoff = writeBlock(rb, DirBlock);

	const t = new Uint8Array(TrailerSize);
	const tv = new DataView(t.buffer);
	tv.setUint32(0, TrailerMagic);
	tv.setUint32(4, rootoff);
	sha.update(t.subarray(0, 8));
	t.set(sha.digest(), 8);
	out.push(t);
	off += TrailerSize;

	const img = new Uint8Array(off);
	let o = 0;
	for (const b of out) { img.set(b, o); o += b.length; }
	return img;
}

/**
 * Read a paqfs image back (checking magics, adler32s and the digest).
 * @param {Uint8Array} img
 * @returns {{ label: string, time: number, blocksize: number, sha1: string, root: PaqNode & { qid: number } }}
 */
export function readPaq(img) {
	const v = new DataView(img.buffer, img.byteOffset, img.byteLength);
	let bs, ver;
	if (v.getUint16(0) === BigHeaderMagic) { ver = v.getUint16(2); bs = v.getUint32(4); }
	else if (v.getUint32(0) === HeaderMagic) { ver = v.getUint16(4); bs = v.getUint16(6); }
	else throw new Error('paq: bad header magic');
	if (ver !== Version) throw new Error('paq: unknown version');
	const time = v.getUint32(8);
	const lb = img.subarray(12, 44);
	const label = utf8d.decode(lb.subarray(0, lb.indexOf(0) < 0 ? 32 : lb.indexOf(0)));
	const tr = img.length - TrailerSize;
	if (v.getUint32(tr) !== TrailerMagic) throw new Error('paq: bad trailer magic');
	const digest = crypto.createHash('sha1').update(img.subarray(0, tr + 8)).digest();
	if (Buffer.compare(digest, Buffer.from(img.subarray(tr + 8, tr + 28))) !== 0) throw new Error('paq: digest mismatch');
	const block = (at, type) => {
		let size, magic16 = v.getUint16(at);
		if (magic16 === BigBlockMagic) size = v.getUint32(at + 2);
		else if (v.getUint32(at) === BlockMagic) size = v.getUint16(at + 4);
		else throw new Error(`paq: bad block magic at ${at}`);
		if (img[at + 6] !== type) throw new Error(`paq: block at ${at}: type ${img[at + 6]}, want ${type}`);
		const body = img.subarray(at + BlockSize, at + BlockSize + (img[at + 7] === DeflateEnc ? size : bs));
		let data = img[at + 7] === DeflateEnc ? new Uint8Array(inflateRawSync(body)) : body;
		if (data.length !== bs) throw new Error(`paq: block at ${at}: ${data.length} bytes, want ${bs}`);
		if (adler32(data) !== v.getUint32(at + 8)) throw new Error(`paq: block at ${at}: bad adler32`);
		return data;
	};
	const getDir = (b, o) => {
		const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
		const d = { size: dv.getUint16(o), qid: dv.getUint32(o + 2), mode: dv.getUint32(o + 6), mtime: dv.getUint32(o + 10), length: dv.getUint32(o + 14), offset: dv.getUint32(o + 18) };
		let p = o + 22;
		const strs = [];
		for (let i = 0; i < 3; i++) {
			const n = dv.getUint16(p);
			strs.push(utf8d.decode(b.subarray(p + 2, p + n)));
			p += n;
		}
		return { ...d, name: strs[0], uid: strs[1], gid: strs[2] };
	};
	const node = (d) => {
		const ptr = block(d.offset, PointerBlock);
		const pv = new DataView(ptr.buffer, ptr.byteOffset);
		const n = { name: d.name, mode: d.mode, uid: d.uid, gid: d.gid, mtime: d.mtime, qid: d.qid };
		if (d.mode & DMDIR) {
			n.children = [];
			for (let i = 0; i < bs / OffsetSize; i++) {
				const at = pv.getUint32(i * OffsetSize);
				if (at === 0) break;
				const b = block(at, DirBlock);
				for (let o = 0; o + 2 <= bs && new DataView(b.buffer, b.byteOffset).getUint16(o) !== 0;) {
					const e = getDir(b, o);
					o += e.size;
					n.children.push(node(e));
				}
			}
		} else {
			const data = new Uint8Array(d.length);
			for (let i = 0, o = 0; o < d.length; i++, o += bs) {
				const b = block(pv.getUint32(i * OffsetSize), DataBlock);
				data.set(b.subarray(0, Math.min(bs, d.length - o)), o);
			}
			n.data = data;
		}
		return n;
	};
	const root = node(getDir(block(v.getUint32(tr + 4), DirBlock), 0));
	return { label, time, blocksize: bs, sha1: Buffer.from(img.subarray(tr + 8, tr + 28)).toString('hex'), root };
}

/**
 * The tree as listing lines: `mode uid gid length mtime path sha1`
 * (mode in octal with a leading d for directories, sha1 '-' for them),
 * sorted by path; the root is '/'.
 * @param {PaqNode} root
 */
export function listTree(root) {
	const lines = [];
	const walk = (n, p) => {
		const d = (n.mode & DMDIR) !== 0;
		const mode = (d ? 'd' : '-') + (n.mode & 0o777).toString(8).padStart(4, '0');
		const len = d ? 0 : n.data.length;
		const sum = d ? '-' : crypto.createHash('sha1').update(n.data).digest('hex');
		lines.push(`${mode} ${n.uid} ${n.gid} ${len} ${n.mtime} ${p || '/'} ${sum}`);
		if (d) for (const k of n.children) walk(k, `${p}/${k.name}`);
	};
	walk(root, '');
	return lines.sort((a, b) => {
		const pa = a.split(' ')[5], pb = b.split(' ')[5];
		return pa < pb ? -1 : pa > pb ? 1 : 0;
	});
}

/* ---------------- protos (libdisk/proto.c) ---------------- */

/**
 * Build a tree from proto files, as `disk/mkfs -s / -d dir proto...`
 * then `mkpaqfs dir` would.
 * @param {string[]} protos  proto file paths
 * @param {{ src: import('./rootsrc.mjs').RootSource, dir?: string, env?: Record<string,string>,
 *   name?: string, warn?: (m: string) => void }} o
 * @returns {PaqNode}
 */
export function protoTree(protos, o) {
	const env = { objtype: 'arm64', cputype: 'arm64', ...(o.env ?? {}) };
	const dir = o.dir ?? path.join(ROOT, 'sys', 'src', '9', 'wasm');
	const warn = o.warn ?? ((m) => process.stderr.write(`mkpaqfs: ${m}\n`));
	/** @type {PaqNode} */
	const root = { name: o.name ?? 'bootfs', mode: (DMDIR | 0o755) >>> 0, uid: 'sys', gid: 'sys', mtime: o.src.newest, children: [] };
	/** @type {Map<string, PaqNode>} */
	const nodes = new Map([['', root]]);

	/** what a source path names: an entry like a Dir */
	const stat = (old) => {
		if (old.startsWith('/')) {
			const e = o.src.get(old);
			if (!e) return null;
			return { ...e, host: null };
		}
		const h = path.resolve(dir, encodePath(old));
		if (!fs.existsSync(h)) return null;
		const st = fs.statSync(h);
		if (st.isDirectory()) return { type: 'dir', mode: 0o775, uid: 'sys', gid: 'sys', mtime: o.src.newest, host: h };
		const data = new Uint8Array(fs.readFileSync(h));
		return { type: 'file', mode: 0o664, uid: 'sys', gid: 'sys', mtime: o.src.newest, data, host: h };
	};
	/** names inside a source directory */
	const readdir = (old, s) => {
		if (s.host) return fs.readdirSync(s.host).map(decodeName).sort();
		return [...(o.src.get(old)?.kids ?? [])].sort();
	};

	/** enter one member at new (mkfs's protoenum) */
	const enter = (newp, d) => {
		const parent = newp.includes('/') ? newp.slice(0, newp.lastIndexOf('/')) : '';
		const pn = nodes.get(parent);
		if (!pn) { warn(`no parent directory for ${newp}`); return; }
		const name = newp.slice(newp.lastIndexOf('/') + 1);
		const isdir = d.type === 'dir';
		const mode = ((isdir ? DMDIR : 0) | (d.mode & (DMAPPEND | DMEXCL | 0o777))) >>> 0;
		let n = nodes.get(newp);
		if (n) Object.assign(n, { mode, uid: d.uid, gid: d.gid, mtime: d.mtime }, isdir ? {} : { data: d.data });
		else {
			n = { name, mode, uid: d.uid, gid: d.gid, mtime: d.mtime };
			if (isdir) n.children = []; else n.data = d.data ?? new Uint8Array(0);
			pn.children.push(n);
			nodes.set(newp, n);
		}
	};

	/**
	 * copyfile: the proto line's mode/uid/gid over the source's
	 * @param {{ new: string, uid: string, gid: string, mode: number|null }} f
	 * @param {object} d  source attributes
	 * @param {boolean} permonly
	 */
	const copy = (f, d, permonly) => {
		d = { ...d };
		if (f.uid !== '-') d.uid = f.uid;
		if (f.gid !== '-') d.gid = f.gid;
		if (f.mode !== null) {
			const fdir = (f.mode & DMDIR) !== 0;
			if (permonly) d.mode = (d.mode & ~0o666) | (f.mode & 0o666);
			else if (fdir !== (d.type === 'dir')) warn(`inconsistent mode for ${f.new}`);
			else d.mode = f.mode & 0o7777;
		}
		enter(f.new, d);
		return d.type === 'dir';
	};

	const tree = (f, old, rec) => {
		const s = stat(old);
		if (!s || s.type !== 'dir') { warn(`can't open ${old}`); return; }
		for (const name of readdir(old, s)) {
			const cold = (old.endsWith('/') ? old : old + '/') + name;
			const cs = stat(cold);
			if (!cs) continue;
			const child = { ...f, new: f.new ? `${f.new}/${name}` : name };
			if ((cs.type !== 'dir' || rec) && copy(child, cs, true) && rec) tree(child, cold, rec);
		}
	};

	for (const proto of protos) {
		const lines = [];
		for (const raw of fs.readFileSync(proto, 'utf8').split('\n')) {
			let indent = 0, i = 0;
			for (; i < raw.length; i++) {
				if (raw[i] === ' ') indent++;
				else if (raw[i] === '\t') indent += 8;
				else break;
			}
			const rest = raw.slice(i).replace(/\r$/, '');
			if (rest === '' || rest[0] === '#') continue;
			if (rest.includes('=')) { warn(`${proto}: options (${rest}) are not supported`); continue; }
			const w = rest.split(/[ \t]+/);
			const sub = (s) => (s && s[0] === '$' ? env[s.slice(1)] ?? (warn(`can't read environment variable ${s.slice(1)}`), null) : s);
			lines.push({ indent, w: w.map(sub), text: rest });
		}
		let li = 0;
		const parseMode = (s) => {
			if (!s || s === '-') return null;
			let m = 0, k = 0;
			if (s[k] === 'd') { m |= DMDIR; k++; }
			if (s[k] === 'a') { m |= DMAPPEND; k++; }
			if (s[k] === 'l') { m |= DMEXCL; k++; }
			if (!/^[0-7]{4}$/.test(s.slice(k)) && !/^[0-7]{3}$/.test(s.slice(k))) { warn(`bad mode specification ${s}`); return null; }
			return (m | parseInt(s.slice(k), 8)) >>> 0;
		};
		const skip = (level) => { while (li < lines.length && lines[li].indent > level) li++; };
		/** domkfs */
		const level = (me, lvl) => {
			if (li >= lines.length || lines[li].indent <= lvl) return;
			const first = lines[li];
			if ((first.w[0] === '+' || first.w[0] === '*') && first.w.length >= 1) {
				li++;
				const f = { new: me.new, uid: first.w[2] || '-', gid: first.w[3] || '-', mode: parseMode(first.w[1]) };
				tree(f, '/' + me.new, first.w[0] === '+');
			}
			while (li < lines.length && lines[li].indent > lvl) {
				const l = lines[li++];
				const ind = l.indent;
				if (l.w[0] === null) { skip(ind); continue; }
				const f = {
					new: me.new ? `${me.new}/${l.w[0]}` : l.w[0],
					mode: parseMode(l.w[1]), uid: l.w[2] || '-', gid: l.w[3] || '-',
				};
				const oldp = l.w[4] && l.w[4] !== '-' ? l.w[4] : null;
				const old = oldp ?? '/' + f.new;
				const s = stat(old);
				if (!s) { warn(`can't stat file ${old}`); skip(ind); continue; }
				if (copy(f, s, false)) level({ new: f.new, old }, ind);
			}
		};
		level({ new: '', old: '/' }, -1);
	}
	return root;
}

/* ---------------- command ---------------- */

async function main(argv) {
	const o = { level: 6, blocksize: 4096, label: null, time: null, dir: null, seed: null, overlay: undefined, out: null, verbose: false };
	const protos = [];
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		const val = () => { if (i + 1 >= argv.length) throw new Error(`${a} needs a value`); return argv[++i]; };
		if (/^-[1-9]$/.test(a)) o.level = Number(a[1]);
		else if (a === '-b') { const s = val(); o.blocksize = s.endsWith('k') ? parseInt(s) * 1024 : Number(s); }
		else if (a === '-l') o.label = val();
		else if (a === '-t') o.time = Number(val());
		else if (a === '-C') o.dir = val();
		else if (a === '-o') o.out = val();
		else if (a === '-v') o.verbose = true;
		else if (a === '--seed') o.seed = val();
		else if (a === '--overlay') o.overlay = val();
		else if (a === '--no-overlay') o.overlay = null;
		else if (a === '--ls') {
			const p = readPaq(new Uint8Array(fs.readFileSync(val())));
			process.stdout.write(`# label ${p.label} time ${p.time} blocksize ${p.blocksize} sha1 ${p.sha1}\n` + listTree(p.root).join('\n') + '\n');
			return;
		}
		else if (a.startsWith('-')) throw new Error(`unknown option ${a}`);
		else protos.push(a);
	}
	if (!o.out || protos.length === 0) {
		process.stderr.write('usage: node tools/mkpaqfs.mjs [-1..-9] [-b blocksize] [-l label] [-t time] [-C dir] [--seed seed.tar] [--overlay dir|--no-overlay] -o out.paq proto...\n       node tools/mkpaqfs.mjs --ls file.paq\n');
		process.exit(2);
	}
	const { loadRootSource } = await import('./rootsrc.mjs');
	const { seedPath } = await import('./mkseedroot.mjs');
	const { src } = loadRootSource({ seed: seedPath(o.seed), overlay: o.overlay });
	const img = buildPaq(protos, { ...o, src });
	fs.writeFileSync(o.out, img);
	if (o.verbose) process.stdout.write(`mkpaqfs: ${o.out}: ${img.length} bytes\n`);
}

/**
 * protoTree + mkpaqfs.
 * @param {string[]} protos
 * @param {{ src: import('./rootsrc.mjs').RootSource, dir?: string|null, level?: number, blocksize?: number,
 *   label?: string|null, time?: number|null, name?: string }} o
 */
export function buildPaq(protos, o) {
	const tree = protoTree(protos, { src: o.src, dir: o.dir ?? undefined, name: o.name });
	return mkpaqfs(tree, { blocksize: o.blocksize, level: o.level, label: o.label ?? tree.name, time: o.time ?? o.src.newest });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	main(process.argv.slice(2)).catch((e) => {
		process.stderr.write(`mkpaqfs: ${e.message}\n`);
		process.exit(1);
	});
}
