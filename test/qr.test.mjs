// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';

import {
	encodeQR, qrToSvg, qrToTerminal, formatBits, versionBits, alignmentPositions, dataCodewords, rawDataModules,
} from '../host/qr.mjs';
import { decodeQR, ALIGN, DATA_CW, TOTAL_CW, BLOCKS, versionCode } from './helpers/qrdecode.mjs';

const LEVELS = ['L', 'M', 'Q', 'H'];

test('capacity tables agree with ISO 18004 Tables 1, 7 and 9', () => {
	for (const v of Object.keys(TOTAL_CW).map(Number)) {
		assert.equal(Math.floor(rawDataModules(v) / 8), TOTAL_CW[v], `total codewords v${v}`);
		for (const l of LEVELS) assert.equal(dataCodewords(v, l), DATA_CW[v][l], `data codewords ${v}-${l}`);
	}
	for (const [v, byl] of Object.entries(BLOCKS)) for (const [l, groups] of Object.entries(byl)) {
		let t = 0, k = 0;
		for (const [n, tt, kk] of groups) { t += n * tt; k += n * kk; }
		assert.equal(t, TOTAL_CW[v], `block totals ${v}-${l}`);
		assert.equal(k, DATA_CW[v][l], `block data ${v}-${l}`);
	}
	/* byte-mode capacities everyone knows: 1-M 14, 1-L 17, 40-L 2953 */
	assert.equal(encodeQR('x'.repeat(14), { ecl: 'M' }).version, 1);
	assert.equal(encodeQR('x'.repeat(15), { ecl: 'M' }).version, 2);
	assert.equal(encodeQR('x'.repeat(17), { ecl: 'L' }).version, 1);
	assert.equal(encodeQR('x'.repeat(2953), { ecl: 'L' }).version, 40);
	assert.throws(() => encodeQR('x'.repeat(2954), { ecl: 'L' }), RangeError);
});

test('format and version information against known codewords', () => {
	assert.equal(formatBits('M', 0), 0b101010000010010);
	assert.equal(formatBits('L', 0), 0b111011111000100);
	assert.equal(formatBits('H', 7), 0b000100000111011);
	assert.equal(formatBits('Q', 3), 0b011101000000110);
	assert.equal(versionBits(7), 0x07c94);
	assert.equal(versionBits(15), 0x0f928);
	assert.equal(versionBits(40), 0x28c69);
	for (let v = 7; v <= 40; v++) assert.equal(versionBits(v), versionCode(v));
});

test('alignment positions match the ISO table', () => {
	for (let v = 1; v < ALIGN.length; v++) assert.deepEqual(alignmentPositions(v), ALIGN[v], `v${v}`);
	assert.deepEqual(alignmentPositions(32), [6, 34, 60, 86, 112, 138]);
	assert.deepEqual(alignmentPositions(40), [6, 30, 58, 86, 114, 142, 170]);
});

test('round trip through an independent decoder: versions 1..15, all levels', () => {
	const seen = new Set();
	for (const ecl of LEVELS) {
		for (let v = 1; v <= 15; v++) {
			/* the longest payload that still selects version v */
			const cap = DATA_CW[v][ecl] - (v <= 9 ? 2 : 3);
			for (const len of [cap, Math.max(1, cap - 7)]) {
				let text = '';
				for (let i = 0; i < len; i++) text += String.fromCharCode(33 + ((i * 37 + v * 11) % 94));
				const qr = encodeQR(text, { ecl });
				if (len === cap) assert.equal(qr.version, v, `${len} bytes at ${ecl}`);
				assert.equal(qr.size, 17 + 4 * qr.version);
				const d = decodeQR(qr);
				assert.equal(d.text, text);
				assert.equal(d.ecl, ecl);
				assert.equal(d.version, qr.version);
				assert.equal(d.mask, qr.mask);
				seen.add(qr.mask);
			}
		}
	}
	assert.ok(seen.size >= 4, 'mask selection varies');
});

test('every mask decodes; UTF-8 and binary payloads; ~300-character join URL', () => {
	for (let m = 0; m < 8; m++) {
		const qr = encodeQR('mask test ' + m, { mask: m, ecl: 'Q' });
		assert.equal(qr.mask, m);
		assert.equal(decodeQR(qr).text, 'mask test ' + m);
	}
	const u = 'grid ü 网格 \u{1F600}';
	assert.equal(decodeQR(encodeQR(u)).text, u);
	const bin = new Uint8Array(256).map((_, i) => i);
	assert.deepEqual(decodeQR(encodeQR(bin, { ecl: 'L' })).bytes, bin);
	const url = 'http://192.168.100.200:8080/join#grid=' + 'a1b2c3d4'.repeat(4) + '&key=' + 'Zm9vYmFy'.repeat(28) + '&role=term';
	assert.ok(url.length > 290 && url.length < 330);
	const qr = encodeQR(url);
	assert.ok(qr.version <= 15, `version ${qr.version}`);
	assert.equal(decodeQR(qr).text, url);
	assert.throws(() => encodeQR('x', { ecl: 'X' }), RangeError);
	assert.throws(() => encodeQR('x'.repeat(500), { maxVersion: 10 }), RangeError);
});

test('a flipped module is caught by the decoder (the checks bite)', () => {
	const qr = encodeQR('integrity', { ecl: 'M' });
	const bad = { size: qr.size, modules: qr.modules.slice() };
	bad.modules[(qr.size - 1) * qr.size + qr.size - 1] ^= 1;	/* first data module */
	assert.throws(() => decodeQR(bad), /syndromes/);
	const bad2 = { size: qr.size, modules: qr.modules.slice() };
	bad2.modules[3 * qr.size + 3] ^= 1;			/* finder centre */
	assert.throws(() => decodeQR(bad2), /finder/);
});

test('SVG and terminal renderings', () => {
	const qr = encodeQR('svg');
	const svg = qrToSvg(qr, { scale: 4 });
	const n = qr.size + 8;
	assert.match(svg, new RegExp(`^<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${n} ${n}" width="${n * 4}" height="${n * 4}"`));
	const dark = qr.modules.reduce((a, b) => a + b, 0);
	assert.equal((svg.match(/h1v1h-1z/g) ?? []).length, dark);
	assert.match(svg, /M4 4h1v1h-1z/);			/* top-left finder corner, after the border */
	assert.doesNotMatch(qrToSvg(qr, { border: 0 }), /<svg[^>]*width=/);

	const t = qrToTerminal(qr, { ansi: false, border: 0 });
	const lines = t.slice(0, -1).split('\n');
	assert.equal(lines.length, Math.ceil(qr.size / 2));
	assert.ok(lines.every((l) => [...l].length === qr.size));
	/* without ansi, dark modules are blank: finder rows 0 (dark) and 1 (dark, 5 light, dark) */
	assert.equal([...lines[0]].slice(0, 7).join(''), ' ▄▄▄▄▄ ');
	/* rebuild the matrix from the ansi rendering */
	const a = qrToTerminal(qr, { border: 0 }).trimEnd().split('\n').map((l) => [...l.replace(/\x1b\[[0-9;]*m/g, '')]);
	for (let y = 0; y < qr.size; y++) for (let x = 0; x < qr.size; x++) {
		const ch = a[y >> 1][x];
		const v = y & 1 ? (ch === '▄' || ch === '█') : (ch === '▀' || ch === '█');
		assert.equal(v ? 1 : 0, qr.modules[y * qr.size + x]);
	}
});
