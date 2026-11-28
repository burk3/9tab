// SPDX-License-Identifier: MIT
/**
 * 9front authentication blobs, made on the host so no node ever asks for a
 * password: the nvram record that `factotum -S`, `auth/keyfs` and every
 * other `readnvram` caller reads, and the `/adm/keys` key database that
 * `auth/keyfs` serves to `auth/authsrv`.
 *
 * Plain ESM, no dependencies, no `crypto.subtle` (absent on plain-http
 * pages): SHA-1, HMAC-SHA1, PBKDF2 and AES-128 are implemented here.
 * Randomness comes from `crypto.getRandomValues` (available in insecure
 * contexts too).
 *
 * Formats (9front: sys/include/authsrv.h, libauthsrv/readnvram.c,
 * nvcsum.c, passtokey.c, cmd/auth/keyfs.c, libsec/port/aesCBC.c):
 *
 * Nvrsafe: 126 bytes of fields (no padding between them), but
 * sizeof(Nvrsafe) is 128 on arm64 (7c rounds the struct up), and readnvram
 * insists on reading exactly sizeof(Nvrsafe) bytes, so the file is 128
 * bytes: the fields and two zero bytes (126 bytes fail there; a longer file
 * is fine). Every checksum is nvcsum = (9 + sum of
 * the field's bytes) mod 256:
 *
 *	off len  field
 *	  0   7  machkey     DES key (p9sk1); zero here (no p9sk1)
 *	  7   1  machsum     checked by readnvram
 *	  8   7  authkey     unused; zero
 *	 15   1  authsum     not checked; 9 here
 *	 16  14  config      secstore key; zero (cleared on a bad sum)
 *	 30   1  configsum
 *	 31  28  authid      NUL-padded, at most 27 bytes; checked
 *	 59   1  authidsum
 *	 60  48  authdom     NUL-padded, at most 47 bytes; checked
 *	108   1  authdomsum
 *	109  16  aesmachkey  dp9ik key = passtoaeskey(password); zeroed on a bad sum
 *	125   1  aesmachsum
 *
 * With `nvram=<file>` (no "/9fat" in the name) readnvram reads exactly
 * sizeof(Nvrsafe) bytes at offset 0, so neither `nvroff` nor `nvrlen` is
 * needed. If that read fails, keyfs and `factotum -S` fall back to
 * prompting on /dev/cons.
 *
 * /adm/keys, AES format:
 *
 *	"AES KEYS" (8 bytes, plaintext)
 *	then AES-128 "CBC" (libsec aesCBCencrypt, zero IV, key = the machine's
 *	aesmachkey) over: 16 random bytes, then one 89-byte record per user:
 *	name[28] NUL-padded (<= 27 bytes) | des[7] | status (0 ok, 1 disabled)
 *	| warnings | expire u32 LE (0 never) | secret[32] NUL-terminated | aes[16]
 *	A final partial block (length mod 16) is XORed with AES(previous
 *	ciphertext block), CFB style; the decryptor must see the same length.
 *
 * keyfs computes each user's dp9ik `pakhash` (authpak_hash, ed448) itself
 * from `aes` and the name when it reads the file, so it is not stored and
 * not computed here.
 */

const enc = new TextEncoder();
const dec = new TextDecoder();

export const ANAMELEN = 28;
export const DOMLEN = 48;
export const DESKEYLEN = 7;
export const AESKEYLEN = 16;
export const CONFIGLEN = 14;
export const SECRETLEN = 32;
export const NVRSAFELEN = 126;	/* bytes of fields */
export const NVRAMFILELEN = 128;	/* sizeof(Nvrsafe) on arm64: what readnvram reads */
export const KEYDBRECLEN = ANAMELEN + DESKEYLEN + 1 + 1 + 4 + SECRETLEN + AESKEYLEN;	/* 89 */
export const KEYDBOFF = 8 + 16;	/* "AES KEYS" + random block */

/** Nvrsafe field offsets. */
export const NV = Object.freeze({
	machkey: 0, machsum: 7, authkey: 8, authsum: 15, config: 16, configsum: 30,
	authid: 31, authidsum: 59, authdom: 60, authdomsum: 108, aesmachkey: 109, aesmachsum: 125,
});

/* ---------------- SHA-1 ---------------- */

/** SHA-1 compression of one 64-byte block at `p[o..]` into state `h` (5 words). */
function sha1block(h, p, o, w) {
	for (let i = 0; i < 16; i++, o += 4) w[i] = (p[o] << 24) | (p[o + 1] << 16) | (p[o + 2] << 8) | p[o + 3];
	for (let i = 16; i < 80; i++) {
		const x = w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16];
		w[i] = (x << 1) | (x >>> 31);
	}
	let a = h[0], b = h[1], c = h[2], d = h[3], e = h[4];
	for (let i = 0; i < 80; i++) {
		let f, k;
		if (i < 20) { f = (b & c) | (~b & d); k = 0x5a827999; }
		else if (i < 40) { f = b ^ c ^ d; k = 0x6ed9eba1; }
		else if (i < 60) { f = (b & c) | (b & d) | (c & d); k = 0x8f1bbcdc; }
		else { f = b ^ c ^ d; k = 0xca62c1d6; }
		const t = (((a << 5) | (a >>> 27)) + f + e + k + w[i]) | 0;
		e = d; d = c; c = (b << 30) | (b >>> 2); b = a; a = t;
	}
	h[0] = (h[0] + a) | 0; h[1] = (h[1] + b) | 0; h[2] = (h[2] + c) | 0;
	h[3] = (h[3] + d) | 0; h[4] = (h[4] + e) | 0;
}

const SHA1IV = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0];

/**
 * SHA-1 of `data`, continuing from state `h` after `pre` bytes (a multiple
 * of 64) were already hashed into it.
 */
function sha1from(h0, pre, data) {
	const h = Int32Array.from(h0);
	const w = new Int32Array(80);
	const n = data.length;
	let o = 0;
	for (; o + 64 <= n; o += 64) sha1block(h, data, o, w);
	const tail = new Uint8Array((n - o) < 56 ? 64 : 128);
	tail.set(data.subarray(o));
	tail[n - o] = 0x80;
	const bits = (pre + n) * 8;
	const end = tail.length;
	tail[end - 1] = bits & 0xff; tail[end - 2] = (bits >>> 8) & 0xff;
	tail[end - 3] = (bits >>> 16) & 0xff; tail[end - 4] = (bits >>> 24) & 0xff;
	const hi = Math.floor(bits / 0x100000000);
	tail[end - 5] = hi & 0xff; tail[end - 6] = (hi >>> 8) & 0xff;
	tail[end - 7] = (hi >>> 16) & 0xff; tail[end - 8] = (hi >>> 24) & 0xff;
	for (let t = 0; t < end; t += 64) sha1block(h, tail, t, w);
	const out = new Uint8Array(20);
	for (let i = 0; i < 5; i++) {
		out[4 * i] = h[i] >>> 24; out[4 * i + 1] = h[i] >>> 16; out[4 * i + 2] = h[i] >>> 8; out[4 * i + 3] = h[i];
	}
	return out;
}

/** @param {Uint8Array|string} data @returns {Uint8Array} 20 bytes */
export function sha1(data) {
	return sha1from(SHA1IV, 0, bytes(data));
}

/** Inner and outer SHA-1 states of HMAC for `key`, so each MAC costs two short hashes. */
function hmacstate(key) {
	key = bytes(key);
	if (key.length > 64) key = sha1(key);
	const w = new Int32Array(80);
	const pad = new Uint8Array(64);
	const st = (x) => {
		pad.fill(x);
		for (let i = 0; i < key.length; i++) pad[i] ^= key[i];
		const h = Int32Array.from(SHA1IV);
		sha1block(h, pad, 0, w);
		return h;
	};
	return { inner: st(0x36), outer: st(0x5c) };
}

function hmacwith(s, data) {
	return sha1from(s.outer, 64, sha1from(s.inner, 64, data));
}

/** HMAC-SHA1. @returns {Uint8Array} 20 bytes */
export function hmacSha1(key, data) {
	return hmacwith(hmacstate(key), bytes(data));
}

/** PBKDF2-HMAC-SHA1 (RFC 2898), as libsec pbkdf2_x with hmac_sha1. */
export function pbkdf2Sha1(password, salt, rounds, dklen) {
	const s = hmacstate(password);
	salt = bytes(salt);
	const out = new Uint8Array(dklen);
	const blk = new Uint8Array(salt.length + 4);
	blk.set(salt);
	for (let i = 1, off = 0; off < dklen; i++, off += 20) {
		const L = salt.length;
		blk[L] = i >>> 24; blk[L + 1] = i >>> 16; blk[L + 2] = i >>> 8; blk[L + 3] = i;
		let u = hmacwith(s, blk);
		const t = u.slice();
		for (let j = 1; j < rounds; j++) {
			u = hmacwith(s, u);
			for (let k = 0; k < 20; k++) t[k] ^= u[k];
		}
		out.set(t.subarray(0, Math.min(20, dklen - off)), off);
	}
	return out;
}

/**
 * 9front passtoaeskey: PBKDF2-HMAC-SHA1 of the whole password (strlen, no
 * truncation), salt "Plan 9 key derivation", 9001 rounds, 16 bytes.
 * @param {string} password
 * @returns {Uint8Array}
 */
export function passToAesKey(password) {
	if (typeof password !== 'string' || password.length === 0) throw new TypeError('passToAesKey: empty password');
	const p = enc.encode(password);
	if (p.includes(0)) throw new TypeError('passToAesKey: NUL in password');
	return pbkdf2Sha1(p, 'Plan 9 key derivation', 9001, AESKEYLEN);
}

/* ---------------- AES-128 ---------------- */

const SBOX = new Uint8Array(256), INV = new Uint8Array(256);
const TE = [0, 1, 2, 3].map(() => new Uint32Array(256));
const TD = [0, 1, 2, 3].map(() => new Uint32Array(256));
{
	const xt = (a) => ((a << 1) ^ (a & 0x80 ? 0x11b : 0)) & 0xff;
	const mul = (a, b) => { let r = 0; for (; b; b >>= 1, a = xt(a)) if (b & 1) r ^= a; return r; };
	let p = 1, q = 1;
	do {
		p = p ^ xt(p);	/* p *= 3 */
		q ^= q << 1; q ^= q << 2; q ^= q << 4; q &= 0xff; if (q & 0x80) q ^= 0x09;	/* q /= 3 */
		const x = q ^ ((q << 1) | (q >> 7)) ^ ((q << 2) | (q >> 6)) ^ ((q << 3) | (q >> 5)) ^ ((q << 4) | (q >> 4));
		SBOX[p] = (x ^ 0x63) & 0xff;
	} while (p !== 1);
	SBOX[0] = 0x63;
	for (let i = 0; i < 256; i++) INV[SBOX[i]] = i;
	for (let i = 0; i < 256; i++) {
		const s = SBOX[i], e = ((mul(s, 2) << 24) | (s << 16) | (s << 8) | mul(s, 3)) >>> 0;
		const v = INV[i], d = ((mul(v, 14) << 24) | (mul(v, 9) << 16) | (mul(v, 13) << 8) | mul(v, 11)) >>> 0;
		for (let r = 0; r < 4; r++) {
			TE[r][i] = ((e >>> (8 * r)) | (e << (32 - 8 * r))) >>> 0;
			TD[r][i] = ((d >>> (8 * r)) | (d << (32 - 8 * r))) >>> 0;
		}
	}
}

/** Expanded AES-128 key: 44 encryption words and 44 decryption words. */
function aesExpand(key) {
	if (key.length !== 16) throw new TypeError('AES-128 key must be 16 bytes');
	const ek = new Uint32Array(44);
	for (let i = 0; i < 4; i++) ek[i] = ((key[4 * i] << 24) | (key[4 * i + 1] << 16) | (key[4 * i + 2] << 8) | key[4 * i + 3]) >>> 0;
	for (let i = 4, rc = 1; i < 44; i++) {
		let t = ek[i - 1];
		if (i % 4 === 0) {
			t = ((SBOX[(t >>> 16) & 0xff] << 24) | (SBOX[(t >>> 8) & 0xff] << 16) | (SBOX[t & 0xff] << 8) | SBOX[t >>> 24]) ^ (rc << 24);
			rc = ((rc << 1) ^ (rc & 0x80 ? 0x11b : 0)) & 0xff;
		}
		ek[i] = (ek[i - 4] ^ t) >>> 0;
	}
	/* equivalent inverse cipher: reversed round keys, InvMixColumns on the middle ones */
	const dk = new Uint32Array(44);
	for (let r = 0; r <= 10; r++)
		for (let j = 0; j < 4; j++) {
			const w = ek[4 * (10 - r) + j];
			dk[4 * r + j] = (r === 0 || r === 10) ? w
				: (TD[0][SBOX[w >>> 24]] ^ TD[1][SBOX[(w >>> 16) & 0xff]] ^ TD[2][SBOX[(w >>> 8) & 0xff]] ^ TD[3][SBOX[w & 0xff]]) >>> 0;
		}
	return { ek, dk };
}

function aesRounds(k, T, S, src, so, dst, d0, inverse) {
	let s0 = ((src[so] << 24) | (src[so + 1] << 16) | (src[so + 2] << 8) | src[so + 3]) ^ k[0];
	let s1 = ((src[so + 4] << 24) | (src[so + 5] << 16) | (src[so + 6] << 8) | src[so + 7]) ^ k[1];
	let s2 = ((src[so + 8] << 24) | (src[so + 9] << 16) | (src[so + 10] << 8) | src[so + 11]) ^ k[2];
	let s3 = ((src[so + 12] << 24) | (src[so + 13] << 16) | (src[so + 14] << 8) | src[so + 15]) ^ k[3];
	const [T0, T1, T2, T3] = T;
	/* encryption takes columns (0,1,2,3) shifted left, decryption right */
	const a = inverse ? 3 : 1, b = 2, c = inverse ? 1 : 3;
	for (let r = 1; r < 10; r++) {
		const s = [s0, s1, s2, s3];
		const n = [0, 0, 0, 0];
		for (let j = 0; j < 4; j++)
			n[j] = T0[s[j] >>> 24] ^ T1[(s[(j + a) & 3] >>> 16) & 0xff] ^ T2[(s[(j + b) & 3] >>> 8) & 0xff] ^ T3[s[(j + c) & 3] & 0xff] ^ k[4 * r + j];
		[s0, s1, s2, s3] = n;
	}
	const s = [s0, s1, s2, s3];
	for (let j = 0; j < 4; j++) {
		const w = ((S[s[j] >>> 24] << 24) | (S[(s[(j + a) & 3] >>> 16) & 0xff] << 16) | (S[(s[(j + b) & 3] >>> 8) & 0xff] << 8) | S[s[(j + c) & 3] & 0xff]) ^ k[40 + j];
		dst[d0 + 4 * j] = w >>> 24; dst[d0 + 4 * j + 1] = w >>> 16; dst[d0 + 4 * j + 2] = w >>> 8; dst[d0 + 4 * j + 3] = w;
	}
}

/** AES-128 of one 16-byte block. */
export function aesEncryptBlock(key, block) {
	const out = new Uint8Array(16);
	aesRounds(aesExpand(bytes(key)).ek, TE, SBOX, block, 0, out, 0, false);
	return out;
}

/** AES-128 inverse of one 16-byte block. */
export function aesDecryptBlock(key, block) {
	const out = new Uint8Array(16);
	aesRounds(aesExpand(bytes(key)).dk, TD, INV, block, 0, out, 0, true);
	return out;
}

/**
 * libsec aesCBCencrypt: CBC over whole blocks from `iv` (default zero), then
 * any final partial block XORed with AES(last ciphertext block). Returns a
 * new array of the same length.
 */
export function aesCbcEncrypt(key, data, iv = new Uint8Array(16)) {
	const { ek } = aesExpand(bytes(key));
	const p = Uint8Array.from(data);
	const v = Uint8Array.from(iv);
	let o = 0;
	for (; o + 16 <= p.length; o += 16) {
		for (let i = 0; i < 16; i++) v[i] ^= p[o + i];
		aesRounds(ek, TE, SBOX, v, 0, v, 0, false);
		p.set(v, o);
	}
	if (o < p.length) {
		aesRounds(ek, TE, SBOX, v, 0, v, 0, false);
		for (let i = 0; o < p.length; i++, o++) p[o] ^= v[i];
	}
	return p;
}

/** libsec aesCBCdecrypt, the inverse of aesCbcEncrypt for the same length. */
export function aesCbcDecrypt(key, data, iv = new Uint8Array(16)) {
	const { ek, dk } = aesExpand(bytes(key));
	const p = Uint8Array.from(data);
	const v = Uint8Array.from(iv);
	const t = new Uint8Array(16);
	let o = 0;
	for (; o + 16 <= p.length; o += 16) {
		t.set(p.subarray(o, o + 16));
		aesRounds(dk, TD, INV, p, o, p, o, true);
		for (let i = 0; i < 16; i++) p[o + i] ^= v[i];
		v.set(t);
	}
	if (o < p.length) {
		aesRounds(ek, TE, SBOX, v, 0, v, 0, false);
		for (let i = 0; o < p.length; i++, o++) p[o] ^= v[i];
	}
	return p;
}

/* ---------------- helpers ---------------- */

/** @param {Uint8Array|string} x */
function bytes(x) {
	if (typeof x === 'string') return enc.encode(x);
	if (x instanceof Uint8Array) return x;
	if (ArrayBuffer.isView(x)) return new Uint8Array(x.buffer, x.byteOffset, x.byteLength);
	if (x instanceof ArrayBuffer) return new Uint8Array(x);
	throw new TypeError('expected bytes or string');
}

/** libauthsrv nvcsum: 9 + the sum of the bytes, mod 256. */
export function nvcsum(b) {
	let s = 9;
	for (let i = 0; i < b.length; i++) s += b[i];
	return s & 0xff;
}

/** NUL-terminated string from `b[o..o+n]`. */
function cstr(b, o, n) {
	let e = o;
	while (e < o + n && b[e] !== 0) e++;
	return dec.decode(b.subarray(o, e));
}

/** Put `s` NUL-padded into `b[o..o+n]`, at most n-1 bytes. */
function putstr(b, o, n, s, what) {
	const v = enc.encode(s);
	if (v.length >= n) throw new RangeError(`${what} longer than ${n - 1} bytes`);
	if (v.includes(0)) throw new RangeError(`${what} contains NUL`);
	b.fill(0, o, o + n);
	b.set(v, o);
}

/** 16-byte key from `{ aesKey }` or `{ password }`. */
function keyOf(o, what) {
	if (o.aesKey != null) {
		const k = bytes(o.aesKey);
		if (k.length !== AESKEYLEN) throw new RangeError(`${what}: aesKey must be 16 bytes`);
		return Uint8Array.from(k);
	}
	if (o.password != null) return passToAesKey(o.password);
	throw new TypeError(`${what}: need password or aesKey`);
}

function randomBytes(n) {
	const b = new Uint8Array(n);
	globalThis.crypto.getRandomValues(b);
	return b;
}

export function toHex(b) {
	return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}

/* ---------------- nvram ---------------- */

/**
 * The 128-byte (NVRAMFILELEN) Nvrsafe that `readnvram(&safe, 0)` accepts when `$nvram`
 * names a file holding it (offset 0, no `nvroff`/`nvrlen`). machkey (DES,
 * p9sk1), authkey and config are zero with valid sums.
 * @param {{ authid: string, authdom: string, password?: string, aesKey?: Uint8Array }} o
 * @returns {Uint8Array}
 */
export function makeNvram(o) {
	const b = new Uint8Array(NVRAMFILELEN);
	if (!o.authid) throw new TypeError('makeNvram: empty authid');
	if (!o.authdom) throw new TypeError('makeNvram: empty authdom');
	putstr(b, NV.authid, ANAMELEN, o.authid, 'authid');
	putstr(b, NV.authdom, DOMLEN, o.authdom, 'authdom');
	b.set(keyOf(o, 'makeNvram'), NV.aesmachkey);
	b[NV.machsum] = nvcsum(b.subarray(NV.machkey, NV.machkey + DESKEYLEN));
	b[NV.authsum] = nvcsum(b.subarray(NV.authkey, NV.authkey + DESKEYLEN));
	b[NV.configsum] = nvcsum(b.subarray(NV.config, NV.config + CONFIGLEN));
	b[NV.authidsum] = nvcsum(b.subarray(NV.authid, NV.authid + ANAMELEN));
	b[NV.authdomsum] = nvcsum(b.subarray(NV.authdom, NV.authdom + DOMLEN));
	b[NV.aesmachsum] = nvcsum(b.subarray(NV.aesmachkey, NV.aesmachkey + AESKEYLEN));
	return b;
}

/**
 * Decode an Nvrsafe the way readnvram does. `ok.all` is what readnvram
 * returns 0 for: machkey, authid and authdom sums good, authid and
 * authdom non-empty. A bad config or aesmachkey sum only zeroes that
 * field (readnvram still succeeds), as reflected in `aesKey`.
 * @param {Uint8Array} b
 */
export function parseNvram(b) {
	b = bytes(b);
	if (b.length < NVRSAFELEN) throw new RangeError(`nvram: ${b.length} bytes, need ${NVRSAFELEN}`);
	const f = (o, n) => b.subarray(o, o + n);
	const ok = {
		machsum: nvcsum(f(NV.machkey, DESKEYLEN)) === b[NV.machsum],
		authsum: nvcsum(f(NV.authkey, DESKEYLEN)) === b[NV.authsum],
		configsum: nvcsum(f(NV.config, CONFIGLEN)) === b[NV.configsum],
		authidsum: nvcsum(f(NV.authid, ANAMELEN)) === b[NV.authidsum],
		authdomsum: nvcsum(f(NV.authdom, DOMLEN)) === b[NV.authdomsum],
		aesmachsum: nvcsum(f(NV.aesmachkey, AESKEYLEN)) === b[NV.aesmachsum],
		all: false,
	};
	const authid = ok.authidsum ? cstr(b, NV.authid, ANAMELEN) : '';
	const authdom = ok.authdomsum ? cstr(b, NV.authdom, DOMLEN) : '';
	ok.all = ok.machsum && ok.authidsum && ok.authdomsum && authid !== '' && authdom !== '';
	return {
		authid, authdom,
		aesKey: ok.aesmachsum ? Uint8Array.from(f(NV.aesmachkey, AESKEYLEN)) : new Uint8Array(AESKEYLEN),
		desKey: ok.machsum ? Uint8Array.from(f(NV.machkey, DESKEYLEN)) : new Uint8Array(DESKEYLEN),
		config: ok.configsum ? Uint8Array.from(f(NV.config, CONFIGLEN)) : new Uint8Array(CONFIGLEN),
		ok,
	};
}

/* ---------------- /adm/keys ---------------- */

const STATUS = ['ok', 'disabled'];

/** keyfs userok(): <= 27 bytes, valid UTF-8, no control characters, space or '/'. */
function nameok(name) {
	if (typeof name !== 'string' || name === '') return false;
	if (enc.encode(name).length >= ANAMELEN) return false;
	return !/[\x00-\x1f\x7f /�]/.test(name);
}

/**
 * An AES-format /adm/keys for `auth/keyfs` holding `machineAesKey` (the
 * aesmachkey of the nvram it runs with).
 * @param {{
 *   machineAesKey: Uint8Array,
 *   users: { name: string, password?: string, aesKey?: Uint8Array,
 *            status?: 'ok'|'disabled', expire?: number, warnings?: number, secret?: string }[],
 *   random?: (n: number) => Uint8Array,
 * }} o
 * @returns {Uint8Array}
 */
export function makeKeysFile(o) {
	const mk = bytes(o.machineAesKey);
	if (mk.length !== AESKEYLEN) throw new RangeError('makeKeysFile: machineAesKey must be 16 bytes');
	const users = o.users ?? [];
	const seen = new Set();
	const plain = new Uint8Array(KEYDBOFF + users.length * KEYDBRECLEN);
	plain.set(enc.encode('AES KEYS'));
	plain.set((o.random ?? randomBytes)(16).subarray(0, 16), 8);
	users.forEach((u, i) => {
		if (!nameok(u.name)) throw new RangeError(`makeKeysFile: bad user name ${JSON.stringify(u.name)}`);
		if (seen.has(u.name)) throw new RangeError(`makeKeysFile: duplicate user ${u.name}`);
		seen.add(u.name);
		const r = KEYDBOFF + i * KEYDBRECLEN;
		putstr(plain, r, ANAMELEN, u.name, 'user name');
		/* des[7] stays zero: no p9sk1 */
		const st = STATUS.indexOf(u.status ?? 'ok');
		if (st < 0) throw new RangeError(`makeKeysFile: bad status ${u.status}`);
		plain[r + 35] = st;
		plain[r + 36] = (u.warnings ?? 0) & 0xff;
		const ex = u.expire ?? 0;
		if (!Number.isInteger(ex) || ex < 0 || ex > 0xffffffff) throw new RangeError('makeKeysFile: bad expire');
		plain[r + 37] = ex & 0xff; plain[r + 38] = (ex >>> 8) & 0xff; plain[r + 39] = (ex >>> 16) & 0xff; plain[r + 40] = ex >>> 24;
		if (u.secret != null) putstr(plain, r + 41, SECRETLEN, u.secret, 'secret');
		plain.set(keyOf(u, `makeKeysFile: user ${u.name}`), r + 73);
	});
	const out = plain.slice();
	out.set(aesCbcEncrypt(mk, plain.subarray(8)), 8);
	return out;
}

/**
 * Decrypt and decode an AES-format /adm/keys, keeping the records keyfs
 * would accept.
 * @param {Uint8Array} b
 * @param {Uint8Array} machineAesKey
 */
export function parseKeysFile(b, machineAesKey) {
	b = bytes(b);
	if (!(b.length > 24 && dec.decode(b.subarray(0, 8)) === 'AES KEYS')) throw new Error('keys file is not in AES format');
	const p = aesCbcDecrypt(bytes(machineAesKey), b.subarray(8));
	const n = Math.floor((b.length - KEYDBOFF) / KEYDBRECLEN);
	const users = [];
	for (let i = 0; i < n; i++) {
		const r = KEYDBOFF - 8 + i * KEYDBRECLEN;
		const raw = p.subarray(r, r + ANAMELEN);
		if (raw[ANAMELEN - 1] !== 0) continue;
		const name = cstr(p, r, ANAMELEN);
		if (!nameok(name)) continue;
		const st = p[r + 35];
		users.push({
			name,
			desKey: p.slice(r + 28, r + 35),
			status: STATUS[st] ?? `bad(${st})`,
			warnings: p[r + 36],
			expire: (p[r + 37] | (p[r + 38] << 8) | (p[r + 39] << 16) | (p[r + 40] << 24)) >>> 0,
			secret: cstr(p, r + 41, SECRETLEN - 1),
			aesKey: p.slice(r + 73, r + 89),
		});
	}
	return users;
}

/* ---------------- the grid's derivation ---------------- */

/**
 * Everything a grid node needs from the join key. The password is the
 * join key string itself, byte for byte (base64url, so ASCII);
 * aesKey = passToAesKey(password). The authid's key is also the machine
 * key: on the first node (auth server) `/adm/keys` is encrypted with it
 * and holds the authid with the same key.
 * @param {string} joinKey
 * @param {{ authid?: string, authdom: string }} o
 */
export function gridSecrets(joinKey, { authid = 'glenda', authdom } = /** @type {any} */ ({})) {
	if (typeof joinKey !== 'string' || !/^[A-Za-z0-9_-]{1,}$/.test(joinKey)) throw new TypeError('gridSecrets: join key must be base64url');
	if (!authdom) throw new TypeError('gridSecrets: authdom required');
	const password = joinKey;
	const aesKey = passToAesKey(password);
	const nvram = makeNvram({ authid, authdom, aesKey });
	return {
		authid, authdom, password, aesKey, nvram,
		/** factotum ctl line equivalent to what `factotum -S` loads from the nvram */
		factotumKey: `key proto=dp9ik user=${authid} dom=${authdom} !hex=${toHex(aesKey)} !password=______`,
		/** a fresh /adm/keys for the auth server, holding authid plus `users` */
		keysFile: (users = []) => makeKeysFile({ machineAesKey: aesKey, users: [{ name: authid, aesKey }, ...users] }),
	};
}
