#!/usr/bin/env node
// SPDX-License-Identifier: MIT
//
// Print file(1)-style facts about Plan 9 a.out files, from the header
// layout in reference/9front/sys/include/a.out.h: eight big-endian 32-bit
// words (magic text data bss syms entry spsz pcsz), followed for
// HDR_MAGIC formats (amd64, power64, arm64) by a 64-bit big-endian entry.
//
//   node tools/p9vm/aout.mjs file...

import fs from 'node:fs';

const HDR_MAGIC = 0x8000;
const magic = (f, b) => f | ((4 * b + 0) * b + 7);
const NAMES = new Map([
	[magic(0, 8), '68020'], [magic(0, 11), '386'], [magic(0, 13), 'sparc'],
	[magic(0, 16), 'mips BE'], [magic(0, 18), 'mips4000 BE'], [magic(0, 20), 'arm'],
	[magic(0, 21), 'power'], [magic(0, 22), 'mips4000 LE'], [magic(0, 24), 'mips LE'],
	[magic(0, 25), 'sparc64'], [magic(HDR_MAGIC, 26), 'amd64'],
	[magic(HDR_MAGIC, 27), 'power64'], [magic(HDR_MAGIC, 28), 'arm64'],
]);

/** @param {Buffer} b */
export function parseAout(b) {
	const w = (i) => b.readUInt32BE(i * 4);
	const h = { magic: w(0), text: w(1), data: w(2), bss: w(3), syms: w(4), entry: BigInt(w(5)), spsz: w(6), pcsz: w(7) };
	const arch = NAMES.get(h.magic & ~0x80000000);
	if (!arch) throw new Error(`not a Plan 9 a.out (magic ${h.magic.toString(16)})`);
	let hdr = 32;
	if (h.magic & HDR_MAGIC) {
		h.entry = b.readBigUInt64BE(32);
		hdr = 40;
	}
	return { ...h, arch, hdrSize: hdr, fileSize: b.length, expected: hdr + h.text + h.data + h.syms + h.spsz + h.pcsz };
}

if (process.argv[1] && process.argv[1].endsWith('aout.mjs')) {
	for (const f of process.argv.slice(2)) {
		const a = parseAout(fs.readFileSync(f));
		console.log(`${f}: Plan 9 a.out ${a.arch}, magic 0x${a.magic.toString(16)}, header ${a.hdrSize} bytes, ` +
			`text ${a.text} (0x${a.text.toString(16)}) data ${a.data} bss ${a.bss} syms ${a.syms} spsz ${a.spsz} pcsz ${a.pcsz}, ` +
			`entry 0x${a.entry.toString(16)}, file ${a.fileSize} bytes (header+sections ${a.expected})` +
			(a.syms === 0 ? ', stripped' : ''));
	}
}
