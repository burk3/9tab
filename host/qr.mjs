// SPDX-License-Identifier: MIT
/*
 * Derived from Project Nayuki's QR Code generator library (TypeScript),
 * https://github.com/nayuki/QR-Code-generator, file
 * typescript-javascript/qrcodegen.ts: its tables, the closed forms of
 * rawDataModules and alignmentPositions, the module placement, the
 * format and version bit layout, the mask search and the penalty rules
 * follow that code. Its notice, as upstream has it:
 *
 * QR Code generator library (TypeScript)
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
 *
 * 9tab's changes are under the same licence.
 */
/**
 * QR code generator (ISO/IEC 18004), byte mode only, versions 1..40,
 * error correction L/M/Q/H, all eight masks with the standard penalty
 * score. No dependencies; Node and browsers.
 *
 *   const qr = encodeQR('http://10.0.0.5:8080/join#grid=...', { ecl: 'M' });
 *   qr.size; qr.modules[y * qr.size + x];   // 1 = dark
 *   qrToSvg(qr, { border: 4, scale: 8 });   // standalone SVG text
 *   qrToTerminal(qr);                       // half-block text with ANSI colours
 *
 * @module qr
 */

/** EC level -> 2-bit format code. */
const ECL_BITS = { L: 1, M: 0, Q: 3, H: 2 };
const ECL_INDEX = { L: 0, M: 1, Q: 2, H: 3 };

/* Per version (index 1..40): EC codewords per block, and number of blocks, for L, M, Q, H. */
const ECC_PER_BLOCK = [
	[-1, 7, 10, 15, 20, 26, 18, 20, 24, 30, 18, 20, 24, 26, 30, 22, 24, 28, 30, 28, 28, 28, 28, 30, 30, 26, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
	[-1, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26, 26, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28],
	[-1, 13, 22, 18, 26, 18, 24, 18, 22, 20, 24, 28, 26, 24, 20, 30, 24, 28, 28, 26, 30, 28, 30, 30, 30, 30, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
	[-1, 17, 28, 22, 16, 22, 28, 26, 26, 24, 28, 24, 28, 22, 24, 24, 30, 28, 28, 26, 28, 30, 24, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
];
const NUM_BLOCKS = [
	[-1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 4, 4, 4, 4, 4, 6, 6, 6, 6, 7, 8, 8, 9, 9, 10, 12, 12, 12, 13, 14, 15, 16, 17, 18, 19, 19, 20, 21, 22, 24, 25],
	[-1, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16, 17, 17, 18, 20, 21, 23, 25, 26, 28, 29, 31, 33, 35, 37, 38, 40, 43, 45, 47, 49],
	[-1, 1, 1, 2, 2, 4, 4, 6, 6, 8, 8, 8, 10, 12, 16, 12, 17, 16, 18, 21, 20, 23, 23, 25, 27, 29, 34, 34, 35, 38, 40, 43, 45, 48, 51, 53, 56, 59, 62, 65, 68],
	[-1, 1, 1, 2, 4, 4, 4, 5, 6, 8, 8, 11, 11, 16, 16, 18, 16, 19, 21, 25, 25, 25, 34, 30, 32, 35, 37, 40, 42, 45, 48, 51, 54, 57, 60, 63, 66, 70, 74, 77, 81],
];

/**
 * Modules available for data and EC codewords (including remainder bits).
 * @param {number} ver
 */
export function rawDataModules(ver) {
	let r = (16 * ver + 128) * ver + 64;
	if (ver >= 2) {
		const na = Math.floor(ver / 7) + 2;
		r -= (25 * na - 10) * na - 55;
		if (ver >= 7) r -= 36;
	}
	return r;
}

/**
 * Data codewords for a version and level.
 * @param {number} ver @param {'L'|'M'|'Q'|'H'} ecl
 */
export function dataCodewords(ver, ecl) {
	const e = ECL_INDEX[ecl];
	return Math.floor(rawDataModules(ver) / 8) - ECC_PER_BLOCK[e][ver] * NUM_BLOCKS[e][ver];
}

/**
 * Centre coordinates of the alignment patterns of a version.
 * @param {number} ver
 * @returns {number[]}
 */
export function alignmentPositions(ver) {
	if (ver === 1) return [];
	const n = Math.floor(ver / 7) + 2;
	const step = ver === 32 ? 26 : Math.ceil((ver * 4 + 4) / (n * 2 - 2)) * 2;
	const out = [6];
	for (let p = ver * 4 + 10; out.length < n; p -= step) out.splice(1, 0, p);
	return out;
}

// ---- GF(256), polynomial 0x11d ----

const EXP = new Uint8Array(512), LOG = new Uint8Array(256);
for (let i = 0, x = 1; i < 255; i++) {
	EXP[i] = x;
	LOG[x] = i;
	x <<= 1;
	if (x & 0x100) x ^= 0x11d;
}
for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
/** @param {number} a @param {number} b */
const gmul = (a, b) => (a && b ? EXP[LOG[a] + LOG[b]] : 0);

/** Generator polynomial of degree n (coefficients, highest first, leading 1 dropped). */
function rsGenerator(n) {
	let g = [1];
	for (let i = 0; i < n; i++) {
		const next = new Array(g.length + 1).fill(0);
		for (let j = 0; j < g.length; j++) {
			next[j] ^= g[j];
			next[j + 1] ^= gmul(g[j], EXP[i]);
		}
		g = next;
	}
	return g.slice(1);
}

/** @param {Uint8Array} data @param {number[]} gen */
function rsRemainder(data, gen) {
	const r = new Uint8Array(gen.length);
	for (const b of data) {
		const f = b ^ r[0];
		r.copyWithin(0, 1);
		r[r.length - 1] = 0;
		for (let i = 0; i < gen.length; i++) r[i] ^= gmul(gen[i], f);
	}
	return r;
}

/** BCH remainder of v << (deg) by poly. */
function bch(v, poly, deg) {
	let r = v << deg;
	for (let i = 31 - Math.clz32(r); i >= deg; i = 31 - Math.clz32(r)) r ^= poly << (i - deg);
	return (v << deg) | r;
}

/**
 * 15-bit format information (masked with 0x5412).
 * @param {'L'|'M'|'Q'|'H'} ecl @param {number} mask
 */
export function formatBits(ecl, mask) {
	return bch((ECL_BITS[ecl] << 3) | mask, 0x537, 10) ^ 0x5412;
}

/** 18-bit version information (versions 7..40). @param {number} ver */
export function versionBits(ver) {
	return bch(ver, 0x1f25, 12);
}

const MASKS = [
	(x, y) => (x + y) % 2 === 0,
	(x, y) => y % 2 === 0,
	(x, y) => x % 3 === 0,
	(x, y) => (x + y) % 3 === 0,
	(x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
	(x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
	(x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
	(x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
];

/**
 * @typedef {object} QR
 * @property {number} version
 * @property {'L'|'M'|'Q'|'H'} ecl
 * @property {number} mask
 * @property {number} size        modules per side (17 + 4 * version)
 * @property {Uint8Array} modules row-major, 1 = dark
 */

class Matrix {
	/** @param {number} ver */
	constructor(ver) {
		this.ver = ver;
		this.size = ver * 4 + 17;
		this.m = new Uint8Array(this.size * this.size);
		this.fn = new Uint8Array(this.size * this.size);
	}
	/** set a function module @param {number} x @param {number} y @param {boolean|number} dark */
	f(x, y, dark) {
		const i = y * this.size + x;
		this.m[i] = dark ? 1 : 0;
		this.fn[i] = 1;
	}
	functionPatterns() {
		const s = this.size;
		for (let i = 0; i < s; i++) {
			this.f(6, i, i % 2 === 0);
			this.f(i, 6, i % 2 === 0);
		}
		for (const [cx, cy] of [[3, 3], [s - 4, 3], [3, s - 4]]) {
			for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) {
				const x = cx + dx, y = cy + dy;
				if (x < 0 || y < 0 || x >= s || y >= s) continue;
				const d = Math.max(Math.abs(dx), Math.abs(dy));
				this.f(x, y, d !== 2 && d !== 4);
			}
		}
		const ap = alignmentPositions(this.ver);
		const n = ap.length;
		for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) {
			if ((i === 0 && j === 0) || (i === 0 && j === n - 1) || (i === n - 1 && j === 0)) continue;
			for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++)
				this.f(ap[i] + dx, ap[j] + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
		}
		this.format('L', 0);	/* reserve; real bits drawn later */
		if (this.ver >= 7) {
			const v = versionBits(this.ver);
			for (let i = 0; i < 18; i++) {
				const bit = (v >>> i) & 1, a = s - 11 + (i % 3), b = Math.floor(i / 3);
				this.f(a, b, bit);
				this.f(b, a, bit);
			}
		}
	}
	/** @param {'L'|'M'|'Q'|'H'} ecl @param {number} mask */
	format(ecl, mask) {
		const s = this.size, v = formatBits(ecl, mask);
		const bit = (i) => (v >>> i) & 1;
		for (let i = 0; i <= 5; i++) this.f(8, i, bit(i));
		this.f(8, 7, bit(6));
		this.f(8, 8, bit(7));
		this.f(7, 8, bit(8));
		for (let i = 9; i < 15; i++) this.f(14 - i, 8, bit(i));
		for (let i = 0; i < 8; i++) this.f(s - 1 - i, 8, bit(i));
		for (let i = 8; i < 15; i++) this.f(8, s - 15 + i, bit(i));
		this.f(8, s - 8, 1);	/* dark module */
	}
	/** @param {Uint8Array} cw */
	place(cw) {
		const s = this.size;
		let i = 0;
		for (let right = s - 1; right >= 1; right -= 2) {
			if (right === 6) right = 5;
			for (let vert = 0; vert < s; vert++) {
				for (let j = 0; j < 2; j++) {
					const x = right - j;
					const up = ((right + 1) & 2) === 0;
					const y = up ? s - 1 - vert : vert;
					const k = y * s + x;
					if (this.fn[k]) continue;
					if (i < cw.length * 8) this.m[k] = (cw[i >>> 3] >>> (7 - (i & 7))) & 1;
					i++;
				}
			}
		}
	}
	/** XOR a mask into the data modules @param {number} mask */
	mask(mask) {
		const s = this.size, f = MASKS[mask];
		for (let y = 0; y < s; y++) for (let x = 0; x < s; x++) {
			const k = y * s + x;
			if (!this.fn[k] && f(x, y)) this.m[k] ^= 1;
		}
	}
	penalty() {
		const s = this.size, m = this.m;
		let p = 0;
		/* N1 runs and N3 finder-like patterns, rows then columns */
		const line = new Uint8Array(s + 8);
		for (let pass = 0; pass < 2; pass++) {
			for (let a = 0; a < s; a++) {
				for (let b = 0; b < s; b++) line[b + 4] = pass ? m[b * s + a] : m[a * s + b];
				let run = 1;
				for (let b = 1; b < s; b++) {
					if (line[b + 4] === line[b + 3]) {
						run++;
						if (run === 5) p += 3;
						else if (run > 5) p += 1;
					} else run = 1;
				}
				for (let b = 0; b + 11 <= s + 8; b++) {
					const w = (k) => line[b + k];
					if (w(0) === 1 && w(1) === 0 && w(2) === 1 && w(3) === 1 && w(4) === 1 && w(5) === 0 && w(6) === 1) {
						if ((w(7) | w(8) | w(9) | w(10)) === 0) p += 40;
					}
					if ((w(0) | w(1) | w(2) | w(3)) === 0 && w(4) === 1 && w(5) === 0 && w(6) === 1 && w(7) === 1 && w(8) === 1 && w(9) === 0 && w(10) === 1)
						p += 40;
				}
			}
		}
		/* N2 2x2 blocks */
		for (let y = 0; y < s - 1; y++) for (let x = 0; x < s - 1; x++) {
			const c = m[y * s + x];
			if (c === m[y * s + x + 1] && c === m[(y + 1) * s + x] && c === m[(y + 1) * s + x + 1]) p += 3;
		}
		/* N4 dark proportion */
		let dark = 0;
		for (const v of m) dark += v;
		const total = s * s;
		const k = Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1;
		p += Math.max(0, k) * 10;
		return p;
	}
}

/**
 * Encode text (UTF-8) or bytes as a QR code in byte mode.
 * @param {string | Uint8Array} input
 * @param {{ ecl?: 'L'|'M'|'Q'|'H', minVersion?: number, maxVersion?: number, mask?: number }} [opts]
 * @returns {QR}
 */
export function encodeQR(input, opts = {}) {
	const ecl = opts.ecl ?? 'M';
	if (!(ecl in ECL_INDEX)) throw new RangeError(`bad error correction level ${ecl}`);
	const data = typeof input === 'string' ? new TextEncoder().encode(input) : input;
	const minV = opts.minVersion ?? 1, maxV = opts.maxVersion ?? 40;
	let ver = 0;
	for (let v = minV; v <= maxV; v++) {
		const bits = 4 + (v <= 9 ? 8 : 16) + data.length * 8;
		if (bits <= dataCodewords(v, ecl) * 8) { ver = v; break; }
	}
	if (!ver) throw new RangeError(`data too long for a QR code (${data.length} bytes at level ${ecl}, versions ${minV}..${maxV})`);

	/* bit stream: mode 0100, count, bytes, terminator, padding */
	const cap = dataCodewords(ver, ecl);
	const cw = new Uint8Array(cap);
	let bitlen = 0;
	const put = (v, n) => {
		for (let i = n - 1; i >= 0; i--, bitlen++) if ((v >>> i) & 1) cw[bitlen >>> 3] |= 0x80 >>> (bitlen & 7);
	};
	put(4, 4);
	put(data.length, ver <= 9 ? 8 : 16);
	for (const b of data) put(b, 8);
	put(0, Math.min(4, cap * 8 - bitlen));
	bitlen = (bitlen + 7) & ~7;
	for (let pad = 0xec; bitlen < cap * 8; pad ^= 0xec ^ 0x11) put(pad, 8);

	/* blocks and Reed-Solomon, interleaved */
	const e = ECL_INDEX[ecl];
	const nb = NUM_BLOCKS[e][ver], ecc = ECC_PER_BLOCK[e][ver];
	const raw = Math.floor(rawDataModules(ver) / 8);
	const nshort = nb - (raw % nb), shortlen = Math.floor(raw / nb);
	const gen = rsGenerator(ecc);
	/** @type {Uint8Array[]} */
	const blocks = [];
	/** @type {Uint8Array[]} */
	const eccs = [];
	for (let i = 0, k = 0; i < nb; i++) {
		const dlen = shortlen - ecc + (i < nshort ? 0 : 1);
		const d = cw.subarray(k, k + dlen);
		k += dlen;
		blocks.push(d);
		eccs.push(rsRemainder(d, gen));
	}
	const out = new Uint8Array(raw);
	let o = 0;
	for (let i = 0; i <= shortlen - ecc; i++) for (const b of blocks) if (i < b.length) out[o++] = b[i];
	for (let i = 0; i < ecc; i++) for (const b of eccs) out[o++] = b[i];

	const mx = new Matrix(ver);
	mx.functionPatterns();
	mx.place(out);
	let best = opts.mask ?? -1;
	if (best < 0) {
		let bestp = Infinity;
		for (let k = 0; k < 8; k++) {
			mx.mask(k);
			mx.format(ecl, k);
			const p = mx.penalty();
			if (p < bestp) { bestp = p; best = k; }
			mx.mask(k);
		}
	}
	mx.mask(best);
	mx.format(ecl, best);
	return { version: ver, ecl, mask: best, size: mx.size, modules: mx.m };
}

/**
 * SVG for a QR code: one path of dark modules on a white background.
 * Without `scale` the SVG has only a viewBox (it fills its container).
 * @param {QR} qr
 * @param {{ border?: number, scale?: number, dark?: string, light?: string }} [opts]
 */
export function qrToSvg(qr, opts = {}) {
	const b = opts.border ?? 4, n = qr.size + 2 * b;
	const dark = opts.dark ?? '#000', light = opts.light ?? '#fff';
	let d = '';
	for (let y = 0; y < qr.size; y++) for (let x = 0; x < qr.size; x++)
		if (qr.modules[y * qr.size + x]) d += `M${x + b} ${y + b}h1v1h-1z`;
	const wh = opts.scale ? ` width="${n * opts.scale}" height="${n * opts.scale}"` : '';
	return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${n} ${n}"${wh} shape-rendering="crispEdges">` +
		`<rect width="${n}" height="${n}" fill="${light}"/><path d="${d}" fill="${dark}"/></svg>`;
}

/**
 * Terminal rendering, two module rows per text line (U+2580/2584/2588).
 * With `ansi` (default) the code is drawn black on white explicitly, so it
 * scans on dark and light terminals alike; without, light modules are
 * drawn as blocks (for a light-on-dark terminal).
 * @param {QR} qr
 * @param {{ border?: number, ansi?: boolean }} [opts]
 */
export function qrToTerminal(qr, opts = {}) {
	const b = opts.border ?? 4, ansi = opts.ansi ?? true, s = qr.size;
	const at = (x, y) => (x >= 0 && y >= 0 && x < s && y < s ? qr.modules[y * s + x] : 0);
	const lines = [];
	for (let y = -b; y < s + b; y += 2) {
		let line = ansi ? '\x1b[30;107m' : '';
		for (let x = -b; x < s + b; x++) {
			let top = at(x, y), bot = y + 1 < s + b ? at(x, y + 1) : 0;
			if (!ansi) { top ^= 1; bot = y + 1 < s + b ? bot ^ 1 : 0; }
			line += top ? (bot ? '█' : '▀') : (bot ? '▄' : ' ');
		}
		lines.push(line + (ansi ? '\x1b[0m' : ''));
	}
	return lines.join('\n') + '\n';
}
