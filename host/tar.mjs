// SPDX-License-Identifier: MIT
/**
 * tar reader and writer.
 *
 * Reads what 9front's tar(1) writes (POSIX ustar, "ustar\0" "00", names up
 * to 100 bytes in the name field and longer ones in a pax 'x' path record,
 * directories as typeflag '5' with a trailing '/', plain files as '\0')
 * and what other tars write: the ustar prefix field, GNU 'L' long names
 * and old-GNU "ustar  " headers, pax 'x'/'g' records, base-256 sizes.
 * Links are reported (type 'link'/'symlink'), other member types skipped.
 *
 * Writes ustar that 9front tar reads: prefix splitting for long names,
 * pax 'x' records when a name or user/group name does not fit.
 *
 * @module tar
 */

const BLOCK = 512;
const utf8e = new TextEncoder();
const utf8d = new TextDecoder();

/**
 * @typedef {object} TarEntry
 * @property {string} name   member path, without leading '/' or './' and without a trailing '/'
 * @property {number} mode   the header's mode value (permission bits; may include 0o40000 etc.)
 * @property {string} uid    user name (uname, else the numeric uid as a string)
 * @property {string} gid    group name (gname, else the numeric gid as a string)
 * @property {number} mtime  seconds since the epoch
 * @property {'file'|'dir'|'link'|'symlink'} type
 * @property {Uint8Array} data  file content, a view into the input (empty for others)
 * @property {string} [linkname]  target, for links
 *
 * @typedef {object} TarInput
 * @property {string} name
 * @property {'file'|'dir'} [type]  default: 'dir' if name ends in '/' or mode has DMDIR, else 'file'
 * @property {number} [mode]   permission bits (default 0664 files, 0775 dirs); DMDIR is understood
 * @property {string} [uid]    default 'glenda'
 * @property {string} [gid]    default: uid
 * @property {number} [mtime]  default 0
 * @property {Uint8Array | string} [data]
 */

/** @param {Uint8Array} b @param {number} o @param {number} n */
function cstr(b, o, n) {
	let e = o;
	while (e < o + n && b[e] !== 0) e++;
	return utf8d.decode(b.subarray(o, e));
}

/**
 * Octal (space/NUL padded) or base-256 numeric field.
 * @param {Uint8Array} b @param {number} o @param {number} n
 */
function num(b, o, n) {
	if (b[o] & 0x80) {
		if (b[o] === 0xff) return 0;	/* negative: insane */
		let v = b[o] & 0x7f;
		for (let i = 1; i < n; i++) v = v * 256 + b[o + i];
		return v;
	}
	let i = o;
	const e = o + n;
	while (i < e && (b[i] === 0x20 || b[i] === 0)) i++;
	let v = 0;
	while (i < e && b[i] >= 0x30 && b[i] <= 0x37) v = v * 8 + (b[i++] - 0x30);
	return v;
}

/** @param {Uint8Array} h */
function checksum(h) {
	let u = 0, s = 0;
	for (let i = 0; i < BLOCK; i++) {
		const c = i >= 148 && i < 156 ? 0x20 : h[i];
		u += c;
		s += c > 127 ? c - 256 : c;
	}
	return [u, s];
}

/**
 * Parse pax extended header records ("%d key=value\n").
 * @param {Uint8Array} d
 * @returns {Record<string, string>}
 */
function parsePax(d) {
	/** @type {Record<string, string>} */
	const out = {};
	let p = 0;
	while (p < d.length && d[p] !== 0) {
		let q = p, len = 0;
		while (q < d.length && d[q] >= 0x30 && d[q] <= 0x39) len = len * 10 + (d[q++] - 0x30);
		if (q >= d.length || d[q] !== 0x20 || len <= q - p) throw new Error('tar: bad pax record');
		const end = p + len;
		if (end > d.length) throw new Error('tar: truncated pax record');
		const rec = d.subarray(q + 1, d[end - 1] === 0x0a ? end - 1 : end);
		const eq = rec.indexOf(0x3d);
		if (eq > 0) out[utf8d.decode(rec.subarray(0, eq))] = utf8d.decode(rec.subarray(eq + 1));
		p = end;
	}
	return out;
}

/** @param {string} name */
function cleanName(name) {
	for (;;) {
		if (name.startsWith('/')) name = name.slice(1);
		else if (name.startsWith('./')) name = name.slice(2);
		else break;
	}
	if (name === '.') name = '';
	while (name.endsWith('/')) name = name.slice(0, -1);
	return name;
}

/**
 * Iterate the members of an (uncompressed) tar image.
 * @param {Uint8Array} bytes
 * @returns {Generator<TarEntry>}
 */
export function* untar(bytes) {
	let off = 0;
	/** @type {string | null} */
	let longName = null;
	/** @type {string | null} */
	let longLink = null;
	/** @type {Record<string, string> | null} */
	let pax = null;
	/** @type {Record<string, string>} */
	const gpax = {};
	while (off + BLOCK <= bytes.length) {
		const h = bytes.subarray(off, off + BLOCK);
		const magic = cstr(h, 257, 6);
		const posix = magic === 'ustar' && h[262] === 0;	/* "ustar\0": prefix field valid */
		const ustar = posix || magic.startsWith('ustar');
		let name = cstr(h, 0, 100);
		if (posix && h[345] !== 0) name = cstr(h, 345, 155) + '/' + name;
		if (name === '') break;		/* end of archive (as 9front tar's eotar) */
		const [us, ss] = checksum(h);
		const want = num(h, 148, 8);
		if (want !== us && want !== ss) throw new Error(`tar: bad header checksum at offset ${off} (${name})`);
		const tf = String.fromCharCode(h[156]);
		const mode = num(h, 100, 8);
		let size = num(h, 124, 12);
		if (pax && pax.size !== undefined) size = Number(pax.size);
		const isdir = tf === '5' || ((tf === '0' || tf === '\0') && (name.endsWith('/') || (mode & 0o170000) === 0o40000));
		const islink = tf === '1' || tf === '2' || tf === 's';
		const arsize = isdir || islink ? 0 : size;
		const data = off + BLOCK;
		const next = data + Math.ceil(arsize / BLOCK) * BLOCK;
		if (next > bytes.length) throw new Error(`tar: truncated member ${name}`);
		const body = bytes.subarray(data, data + arsize);
		off = next;
		if (tf === 'L') { longName = cstr(body, 0, body.length); continue; }
		if (tf === 'K') { longLink = cstr(body, 0, body.length); continue; }
		if (tf === 'x' || tf === 'X') { pax = Object.assign(pax ?? {}, parsePax(body)); continue; }
		if (tf === 'g') { Object.assign(gpax, parsePax(body)); continue; }

		const full = pax?.path ?? longName ?? name;
		const linkname = pax?.linkpath ?? longLink ?? cstr(h, 157, 100);
		const uname = pax?.uname ?? (ustar ? cstr(h, 265, 32) : '');
		const gname = pax?.gname ?? (ustar ? cstr(h, 297, 32) : '');
		const mt = pax?.mtime ?? null;
		/** @type {TarEntry} */
		const e = {
			name: cleanName(full),
			mode,
			uid: uname || gpax.uname || String(num(h, 108, 8)),
			gid: gname || gpax.gname || String(num(h, 116, 8)),
			mtime: mt !== null ? Math.floor(Number(mt)) : num(h, 136, 12),
			type: 'file',
			data: body,
		};
		pax = null;
		longName = null;
		longLink = null;
		if (isdir) {
			e.type = 'dir';
		} else if (islink) {
			e.type = tf === '1' ? 'link' : 'symlink';
			e.linkname = linkname;
		} else if (tf !== '0' && tf !== '\0' && tf !== '7') {
			continue;	/* devices, fifos, vendor types: skipped */
		}
		yield e;
	}
	if (off < bytes.length && off + BLOCK > bytes.length) throw new Error('tar: truncated header');
}

// ---- writer ----

/** @param {Uint8Array} h @param {number} o @param {number} n @param {Uint8Array} s */
function putBytes(h, o, n, s) {
	h.set(s.subarray(0, n), o);
}

/**
 * Octal field of width n: n-1 zero-padded digits and a NUL; base-256
 * when the value does not fit (size only).
 * @param {Uint8Array} h @param {number} o @param {number} n @param {number} v
 */
function putOct(h, o, n, v) {
	const s = Math.floor(v).toString(8);
	if (s.length > n - 1) {
		h[o] = 0x80;
		for (let i = n - 1; i > 0; i--) { h[o + i] = v % 256; v = Math.floor(v / 256); }
		return;
	}
	putBytes(h, o, n - 1, utf8e.encode(s.padStart(n - 1, '0')));
	h[o + n - 1] = 0;
}

/** @param {Uint8Array} h */
function putChecksum(h) {
	h.fill(0x20, 148, 156);
	let s = 0;
	for (let i = 0; i < BLOCK; i++) s += h[i];
	putBytes(h, 148, 6, utf8e.encode(s.toString(8).padStart(6, '0')));
	h[154] = 0;
	h[155] = 0x20;
}

/**
 * One ustar header block.
 * @param {{ name: Uint8Array, prefix?: Uint8Array, mode: number, size: number, mtime: number,
 *   type: number, uname: Uint8Array, gname: Uint8Array }} a
 */
function header(a) {
	const h = new Uint8Array(BLOCK);
	putBytes(h, 0, 100, a.name);
	putOct(h, 100, 8, a.mode);
	putOct(h, 108, 8, 0);
	putOct(h, 116, 8, 0);
	putOct(h, 124, 12, a.size);
	putOct(h, 136, 12, a.mtime);
	h[156] = a.type;
	putBytes(h, 257, 6, utf8e.encode('ustar\0'));
	putBytes(h, 263, 2, utf8e.encode('00'));
	putBytes(h, 265, 32, a.uname);
	putBytes(h, 297, 32, a.gname);
	putOct(h, 329, 8, 0);
	putOct(h, 337, 8, 0);
	if (a.prefix) putBytes(h, 345, 155, a.prefix);
	putChecksum(h);
	return h;
}

/**
 * Longest prefix of s (a string) whose UTF-8 fits in n bytes.
 * @param {string} s @param {number} n
 */
function truncUtf8(s, n) {
	const b = utf8e.encode(s);
	if (b.length <= n) return b;
	let e = n;
	while (e > 0 && (b[e] & 0xc0) === 0x80) e--;
	return b.subarray(0, e);
}

/**
 * Split a name for name[100] + prefix[155]; null if impossible.
 * @param {Uint8Array} b
 * @returns {[Uint8Array, Uint8Array] | null}
 */
function splitName(b) {
	for (let i = 0; i < b.length && i <= 155; i++) {
		if (b[i] !== 0x2f) continue;
		const rest = b.length - i - 1;
		if (rest > 0 && rest <= 100) return [b.subarray(0, i), b.subarray(i + 1)];
	}
	return null;
}

/** @param {string} k @param {string} v */
function paxRecord(k, v) {
	const kv = utf8e.encode(` ${k}=${v}\n`);
	let n = kv.length + 1, nn = 0;
	while ((nn = kv.length + String(n).length) !== n) n = nn;
	return utf8e.encode(`${n} ${k}=${v}\n`);
}

/**
 * Write a ustar image (ends with two zero blocks, padded to a 10240-byte record).
 * @param {Iterable<TarInput>} entries
 * @returns {Uint8Array}
 */
export function tar(entries) {
	/** @type {Uint8Array[]} */
	const out = [];
	let total = 0;
	/** @param {Uint8Array} b */
	const push = (b) => { out.push(b); total += b.length; };
	/** @param {Uint8Array} d */
	const pushData = (d) => {
		push(d);
		const pad = (BLOCK - d.length % BLOCK) % BLOCK;
		if (pad) push(new Uint8Array(pad));
	};
	for (const e of entries) {
		const isdir = e.type ? e.type === 'dir' : (e.name.endsWith('/') || ((e.mode ?? 0) & 0x80000000) !== 0);
		let name = cleanName(e.name);
		if (name === '') continue;
		if (isdir) name += '/';
		const data = isdir ? new Uint8Array(0) : (typeof e.data === 'string' ? utf8e.encode(e.data) : (e.data ?? new Uint8Array(0)));
		const uid = e.uid ?? 'glenda', gid = e.gid ?? uid;
		const mode = (e.mode ?? (isdir ? 0o775 : 0o664)) & 0o7777;
		const mtime = Math.max(0, Math.floor(e.mtime ?? 0));
		const nb = utf8e.encode(name), ub = utf8e.encode(uid), gb = utf8e.encode(gid);
		/** @type {Uint8Array[]} */
		const recs = [];
		let hname = nb, prefix;
		if (nb.length > 100) {
			const sp = splitName(nb);
			if (sp) [prefix, hname] = sp;
			else {
				recs.push(paxRecord('path', name));
				hname = truncUtf8(name, 100);
			}
		}
		if (ub.length > 32) recs.push(paxRecord('uname', uid));
		if (gb.length > 32) recs.push(paxRecord('gname', gid));
		if (recs.length) {
			let n = 0;
			for (const r of recs) n += r.length;
			const body = new Uint8Array(n);
			n = 0;
			for (const r of recs) { body.set(r, n); n += r.length; }
			push(header({ name: truncUtf8('PaxHeaders/' + name.replace(/\/$/, '').split('/').pop(), 100),
				mode: 0o644, size: body.length, mtime, type: 0x78, uname: truncUtf8(uid, 32), gname: truncUtf8(gid, 32) }));
			pushData(body);
		}
		push(header({ name: hname, prefix, mode, size: data.length, mtime, type: isdir ? 0x35 : 0x30,
			uname: truncUtf8(uid, 32), gname: truncUtf8(gid, 32) }));
		if (data.length) pushData(data);
	}
	total += 2 * BLOCK;
	total = Math.ceil(total / 10240) * 10240;
	const img = new Uint8Array(total);
	let o = 0;
	for (const b of out) { img.set(b, o); o += b.length; }
	return img;
}

// ---- gzip ----

/** @param {Uint8Array} b */
export function isGzip(b) {
	return b.length >= 2 && b[0] === 0x1f && b[1] === 0x8b;
}

/**
 * @param {ReadableStream<Uint8Array>} s
 * @returns {Promise<Uint8Array>}
 */
async function collect(s) {
	/** @type {Uint8Array[]} */
	const parts = [];
	let n = 0;
	const r = s.getReader();
	for (;;) {
		const { done, value } = await r.read();
		if (done) break;
		parts.push(value);
		n += value.length;
	}
	if (parts.length === 1) return parts[0];
	const out = new Uint8Array(n);
	n = 0;
	for (const p of parts) { out.set(p, n); n += p.length; }
	return out;
}

/**
 * Decompress if the input starts with the gzip magic, else return it as is.
 * Uses DecompressionStream (Node and browsers, also in workers).
 * @param {Uint8Array | ArrayBuffer | ReadableStream<Uint8Array>} input
 * @returns {Promise<Uint8Array>}
 */
export async function gunzipMaybe(input) {
	if (input instanceof ArrayBuffer) input = new Uint8Array(input);
	if (input instanceof Uint8Array) {
		if (!isGzip(input)) return input;
		const bytes = input;
		const src = new ReadableStream({ start(c) { c.enqueue(bytes); c.close(); } });
		return collect(src.pipeThrough(new DecompressionStream('gzip')));
	}
	/* a stream: peek at the first bytes, then replay them */
	const reader = input.getReader();
	/** @type {Uint8Array[]} */
	const head = [];
	let n = 0, done = false;
	while (n < 2) {
		const r = await reader.read();
		if (r.done) { done = true; break; }
		head.push(r.value);
		n += r.value.length;
	}
	if (head.length > 1) {
		const h = new Uint8Array(n);
		let o = 0;
		for (const p of head) { h.set(p, o); o += p.length; }
		head.length = 0;
		head.push(h);
	}
	const gz = head.length === 1 && isGzip(head[0]);
	const replay = new ReadableStream({
		pull(c) {
			if (head.length) { c.enqueue(/** @type {Uint8Array} */ (head.shift())); return; }
			if (done) { c.close(); return; }
			return reader.read().then((r) => { if (r.done) c.close(); else c.enqueue(r.value); });
		},
		cancel(why) { return reader.cancel(why); },
	});
	if (gz) return collect(replay.pipeThrough(new DecompressionStream('gzip')));
	return collect(replay);
}
