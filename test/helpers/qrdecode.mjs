// SPDX-License-Identifier: MIT
/**
 * A QR decoder for tests, written separately from host/qr.mjs: it samples
 * a module matrix, checks the fixed patterns, reads and BCH-checks format
 * and version information, unmasks, reads codewords in placement order,
 * de-interleaves, checks every Reed-Solomon block has all-zero syndromes,
 * and decodes the byte-mode payload. Throws on any inconsistency.
 *
 * Its tables are transcribed from ISO 18004, but its format-information
 * positions and its pad-codeword check are written as host/qr.mjs writes
 * them, which follows Project Nayuki's QR Code generator library
 * (https://github.com/nayuki/QR-Code-generator), so it carries that
 * library's notice:
 *
 * Copyright (c) Project Nayuki. (MIT License)
 * https://www.nayuki.io/page/qr-code-generator-library
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy of
 * this software and associated documentation files (the "Software"), to deal in
 * the Software without restriction, including without limitation the rights to
 * use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of
 * the Software, and to permit persons to whom the Software is furnished to do so,
 * subject to the following conditions:
 * - The above copyright notice and this permission notice shall be included in
 *   all copies or substantial portions of the Software.
 * - The Software is provided "as is", without warranty of any kind, express or
 *   implied, including but not limited to the warranties of merchantability,
 *   fitness for a particular purpose and noninfringement. In no event shall the
 *   authors or copyright holders be liable for any claim, damages or other
 *   liability, whether in an action of contract, tort or otherwise, arising from,
 *   out of or in connection with the Software or the use or other dealings in the
 *   Software.
 */

/** Alignment centres per version, transcribed from the ISO 18004 table (Annex E), v1..v20. */
export const ALIGN = [null, [],
	[6, 18], [6, 22], [6, 26], [6, 30], [6, 34],
	[6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50], [6, 30, 54], [6, 32, 58], [6, 34, 62],
	[6, 26, 46, 66], [6, 26, 48, 70], [6, 26, 50, 74], [6, 30, 54, 78], [6, 30, 56, 82], [6, 30, 58, 86], [6, 34, 62, 90],
];

/** Data codewords per version and level (ISO 18004 Table 7), v1..v15, plus v40. */
export const DATA_CW = {
	1: { L: 19, M: 16, Q: 13, H: 9 }, 2: { L: 34, M: 28, Q: 22, H: 16 }, 3: { L: 55, M: 44, Q: 34, H: 26 },
	4: { L: 80, M: 64, Q: 48, H: 36 }, 5: { L: 108, M: 86, Q: 62, H: 46 }, 6: { L: 136, M: 108, Q: 76, H: 60 },
	7: { L: 156, M: 124, Q: 88, H: 66 }, 8: { L: 194, M: 154, Q: 110, H: 86 }, 9: { L: 232, M: 182, Q: 132, H: 100 },
	10: { L: 274, M: 216, Q: 154, H: 122 }, 11: { L: 324, M: 254, Q: 180, H: 140 }, 12: { L: 370, M: 290, Q: 206, H: 158 },
	13: { L: 428, M: 334, Q: 244, H: 180 }, 14: { L: 461, M: 365, Q: 261, H: 197 }, 15: { L: 523, M: 415, Q: 295, H: 223 },
	40: { L: 2956, M: 2334, Q: 1666, H: 1276 },
};
/** Total codewords per version (Table 1). */
export const TOTAL_CW = { 1: 26, 2: 44, 3: 70, 4: 100, 5: 134, 6: 172, 7: 196, 8: 242, 9: 292, 10: 346, 11: 404, 12: 466, 13: 532, 14: 581, 15: 655, 40: 3706 };
/** EC block structure (Table 9) for v1..v15: [[count, total, data], ...]. */
export const BLOCKS = {
	1: { L: [[1, 26, 19]], M: [[1, 26, 16]], Q: [[1, 26, 13]], H: [[1, 26, 9]] },
	2: { L: [[1, 44, 34]], M: [[1, 44, 28]], Q: [[1, 44, 22]], H: [[1, 44, 16]] },
	3: { L: [[1, 70, 55]], M: [[1, 70, 44]], Q: [[2, 35, 17]], H: [[2, 35, 13]] },
	4: { L: [[1, 100, 80]], M: [[2, 50, 32]], Q: [[2, 50, 24]], H: [[4, 25, 9]] },
	5: { L: [[1, 134, 108]], M: [[2, 67, 43]], Q: [[2, 33, 15], [2, 34, 16]], H: [[2, 33, 11], [2, 34, 12]] },
	6: { L: [[2, 86, 68]], M: [[4, 43, 27]], Q: [[4, 43, 19]], H: [[4, 43, 15]] },
	7: { L: [[2, 98, 78]], M: [[4, 49, 31]], Q: [[2, 32, 14], [4, 33, 15]], H: [[4, 39, 13], [1, 40, 14]] },
	8: { L: [[2, 121, 97]], M: [[2, 60, 38], [2, 61, 39]], Q: [[4, 40, 18], [2, 41, 19]], H: [[4, 40, 14], [2, 41, 15]] },
	9: { L: [[2, 146, 116]], M: [[3, 58, 36], [2, 59, 37]], Q: [[4, 36, 16], [4, 37, 17]], H: [[4, 36, 12], [4, 37, 13]] },
	10: { L: [[2, 86, 68], [2, 87, 69]], M: [[4, 69, 43], [1, 70, 44]], Q: [[6, 43, 19], [2, 44, 20]], H: [[6, 43, 15], [2, 44, 16]] },
	11: { L: [[4, 101, 81]], M: [[1, 80, 50], [4, 81, 51]], Q: [[4, 50, 22], [4, 51, 23]], H: [[3, 36, 12], [8, 37, 13]] },
	12: { L: [[2, 116, 92], [2, 117, 93]], M: [[6, 58, 36], [2, 59, 37]], Q: [[4, 46, 20], [6, 47, 21]], H: [[7, 42, 14], [4, 43, 15]] },
	13: { L: [[4, 133, 107]], M: [[8, 59, 37], [1, 60, 38]], Q: [[8, 44, 20], [4, 45, 21]], H: [[12, 33, 11], [4, 34, 12]] },
	14: { L: [[3, 145, 115], [1, 146, 116]], M: [[4, 64, 40], [5, 65, 41]], Q: [[11, 36, 16], [5, 37, 17]], H: [[11, 36, 12], [5, 37, 13]] },
	15: { L: [[5, 109, 87], [1, 110, 88]], M: [[5, 65, 41], [5, 66, 42]], Q: [[5, 54, 24], [7, 55, 25]], H: [[11, 36, 12], [7, 37, 13]] },
};

const EXP = [], LOG = [];
{
	let x = 1;
	for (let i = 0; i < 255; i++) { EXP[i] = x; LOG[x] = i; x = (x << 1) ^ (x & 0x80 ? 0x11d : 0); x &= 0xff; }
}
const mul = (a, b) => (a === 0 || b === 0 ? 0 : EXP[(LOG[a] + LOG[b]) % 255]);

/** Syndromes S_i = r(alpha^i), i = 0..n-1, of a received block. */
export function syndromes(block, n) {
	const out = [];
	for (let i = 0; i < n; i++) {
		let s = 0;
		for (const c of block) s = mul(s, EXP[i]) ^ c;
		out.push(s);
	}
	return out;
}

/** Polynomial remainder mod 2 (bit polynomials as integers). */
function polymod(v, g) {
	const gd = 31 - Math.clz32(g);
	for (let d = 31 - Math.clz32(v); d >= gd; d = 31 - Math.clz32(v)) v ^= g << (d - gd);
	return v;
}
const FORMAT_CODES = [];
for (let d = 0; d < 32; d++) FORMAT_CODES.push(((d << 10) | polymod(d << 10, 0b10100110111)) ^ 0b101010000010010);
export const versionCode = (v) => (v << 12) | polymod(v << 12, 0b1111100100101);

const ECL_OF = ['M', 'L', 'H', 'Q'];	/* format bits 00 M, 01 L, 10 H, 11 Q */

/**
 * @param {{ size: number, modules: Uint8Array }} qr
 * @returns {{ text: string, bytes: Uint8Array, version: number, ecl: string, mask: number }}
 */
export function decodeQR(qr) {
	const s = qr.size, M = qr.modules;
	if ((s - 17) % 4 || s < 21) throw new Error(`bad size ${s}`);
	const ver = (s - 17) / 4;
	const at = (x, y) => M[y * s + x];
	const fn = new Uint8Array(s * s);
	const mark = (x, y) => { fn[y * s + x] = 1; };
	const expect = (x, y, v, what) => { if (at(x, y) !== v) throw new Error(`${what} wrong at (${x},${y})`); mark(x, y); };

	/* finders and separators */
	for (const [ox, oy] of [[0, 0], [s - 7, 0], [0, s - 7]]) {
		for (let y = -1; y <= 7; y++) for (let x = -1; x <= 7; x++) {
			const X = ox + x, Y = oy + y;
			if (X < 0 || Y < 0 || X >= s || Y >= s) continue;
			const ring = Math.max(Math.abs(x - 3), Math.abs(y - 3));
			expect(X, Y, ring === 2 || ring === 4 ? 0 : 1, 'finder/separator');
		}
	}
	/* timing */
	for (let i = 8; i < s - 8; i++) {
		expect(i, 6, i % 2 ? 0 : 1, 'timing row');
		expect(6, i, i % 2 ? 0 : 1, 'timing column');
	}
	/* alignment */
	const al = ALIGN[ver];
	if (!al) throw new Error(`no alignment table for version ${ver}`);
	for (const ay of al) for (const ax of al) {
		if ((ax < 9 && ay < 9) || (ax > s - 9 && ay < 9) || (ax < 9 && ay > s - 9)) continue;
		for (let y = -2; y <= 2; y++) for (let x = -2; x <= 2; x++)
			expect(ax + x, ay + y, Math.max(Math.abs(x), Math.abs(y)) === 1 ? 0 : 1, 'alignment');
	}
	/* dark module */
	expect(8, s - 8, 1, 'dark module');

	/* format information, both copies */
	const f1pos = [];
	for (let i = 0; i <= 5; i++) f1pos.push([8, i]);
	f1pos.push([8, 7], [8, 8], [7, 8]);
	for (let i = 9; i < 15; i++) f1pos.push([14 - i, 8]);
	const f2pos = [];
	for (let i = 0; i < 8; i++) f2pos.push([s - 1 - i, 8]);
	for (let i = 8; i < 15; i++) f2pos.push([8, s - 15 + i]);
	const read = (pos) => pos.reduce((v, [x, y], i) => { mark(x, y); return v | (at(x, y) << i); }, 0);
	const fa = read(f1pos), fb = read(f2pos);
	if (fa !== fb) throw new Error('format copies differ');
	const d = FORMAT_CODES.indexOf(fa);
	if (d < 0) throw new Error(`format bits ${fa.toString(2)} are not a BCH codeword`);
	const ecl = ECL_OF[d >> 3], mask = d & 7;

	/* version information */
	if (ver >= 7) {
		let va = 0, vb = 0;
		for (let i = 0; i < 18; i++) {
			const a = s - 11 + (i % 3), b = Math.floor(i / 3);
			va |= at(a, b) << i; mark(a, b);
			vb |= at(b, a) << i; mark(b, a);
		}
		if (va !== vb) throw new Error('version copies differ');
		if (va !== versionCode(ver)) throw new Error(`version bits ${va.toString(16)} != ${versionCode(ver).toString(16)}`);
	}

	/* data modules in placement order, unmasked */
	const maskf = [
		(i, j) => (i + j) % 2 === 0, (i) => i % 2 === 0, (i, j) => j % 3 === 0, (i, j) => (i + j) % 3 === 0,
		(i, j) => (Math.floor(i / 2) + Math.floor(j / 3)) % 2 === 0, (i, j) => ((i * j) % 2) + ((i * j) % 3) === 0,
		(i, j) => (((i * j) % 2) + ((i * j) % 3)) % 2 === 0, (i, j) => (((i * j) % 3) + ((i + j) % 2)) % 2 === 0,
	][mask];	/* i = row, j = column, as written in the standard */
	const bits = [];
	let upward = true;
	for (let col = s - 1; col > 0; col -= 2) {
		if (col === 6) col--;
		for (let k = 0; k < s; k++) {
			const y = upward ? s - 1 - k : k;
			for (const x of [col, col - 1]) {
				if (fn[y * s + x]) continue;
				bits.push(at(x, y) ^ (maskf(y, x) ? 1 : 0));
			}
		}
		upward = !upward;
	}
	const total = TOTAL_CW[ver];
	if (Math.floor(bits.length / 8) !== total) throw new Error(`${bits.length} data modules, expected ${total} codewords`);
	const cw = [];
	for (let i = 0; i < total; i++) {
		let v = 0;
		for (let b = 0; b < 8; b++) v = (v << 1) | bits[i * 8 + b];
		cw.push(v);
	}

	/* de-interleave */
	const groups = BLOCKS[ver]?.[ecl];
	if (!groups) throw new Error(`no block table for ${ver}-${ecl}`);
	const blocks = [];
	for (const [n, t, k] of groups) for (let i = 0; i < n; i++) blocks.push({ t, k, b: [] });
	let p = 0;
	const maxk = Math.max(...blocks.map((b) => b.k));
	for (let i = 0; i < maxk; i++) for (const b of blocks) if (i < b.k) b.b.push(cw[p++]);
	const ecc = blocks[0].t - blocks[0].k;
	for (let i = 0; i < ecc; i++) for (const b of blocks) b.b.push(cw[p++]);
	if (p !== total) throw new Error('interleave length mismatch');
	const data = [];
	for (const b of blocks) {
		if (b.t - b.k !== ecc) throw new Error('blocks with different EC lengths');
		const syn = syndromes(b.b, ecc);
		if (syn.some((x) => x !== 0)) throw new Error(`RS syndromes not zero: ${syn}`);
		data.push(...b.b.slice(0, b.k));
	}
	if (data.length !== DATA_CW[ver][ecl]) throw new Error('data codeword count mismatch');

	/* payload */
	let bp = 0;
	const take = (n) => {
		let v = 0;
		for (let i = 0; i < n; i++, bp++) v = (v << 1) | ((data[bp >> 3] >> (7 - (bp & 7))) & 1);
		return v;
	};
	const mode = take(4);
	if (mode !== 4) throw new Error(`mode ${mode}, expected byte mode`);
	const n = take(ver <= 9 ? 8 : 16);
	const bytes = new Uint8Array(n);
	for (let i = 0; i < n; i++) bytes[i] = take(8);
	const left = data.length * 8 - bp;
	if (take(Math.min(4, left)) !== 0) throw new Error('terminator not zero');
	if (bp % 8) take(8 - (bp % 8));
	for (let pad = 0xec; bp < data.length * 8; pad ^= 0xec ^ 0x11)
		if (take(8) !== pad) throw new Error('bad pad codeword');
	return { text: new TextDecoder('utf-8', { fatal: false }).decode(bytes), bytes, version: ver, ecl, mask };
}
