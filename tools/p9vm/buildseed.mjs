#!/usr/bin/env node
// SPDX-License-Identifier: MIT
//
// Build initcode, boot, qemu.bootfs.paq (arm64 qemu kernel config) and a
// hello test program from our source tree inside the 9front VM, with the
// kernel mkfile's own rules, and deliver them to build/seed/.
//
//   node tools/p9vm/buildseed.mjs [--src reference/9front] [--log build/seed/vm.log]
//
// The input tar carries sys/src/9/{port,arm64,boot,ip} from --src and
// tools/p9vm/hello.c; tools/p9vm/buildseed.rc runs mk in the guest.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeTar, runVm } from '../p9vm.mjs';
import { readTar } from './manifest.mjs';
import { parseAout } from './aout.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');

function arg(name, def) {
	const i = process.argv.indexOf('--' + name);
	return i > 0 ? process.argv[i + 1] : def;
}

function addTree(list, base, rel) {
	const abs = path.join(base, rel);
	list.push({ name: rel.split(path.sep).join('/'), dir: true });
	for (const e of fs.readdirSync(abs, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : 1)) {
		const r = path.join(rel, e.name);
		if (e.isDirectory()) addTree(list, base, r);
		else if (e.isFile()) {
			// Windows checkouts carry no exec bits: scripts are the #! files.
			const data = fs.readFileSync(path.join(base, r));
			const exec = data[0] === 0x23 && data[1] === 0x21;
			list.push({ name: r.split(path.sep).join('/'), data, mode: exec ? 0o755 : 0o644 });
		}
	}
}

const src = path.resolve(ROOT, arg('src', 'reference/9front'));
const outDir = path.join(ROOT, 'build', 'seed');
fs.mkdirSync(outDir, { recursive: true });
const files = [{ name: 'sys', dir: true }, { name: 'sys/src', dir: true }, { name: 'sys/src/9', dir: true }];
for (const d of ['port', 'arm64', 'boot', 'ip']) addTree(files, src, path.join('sys', 'src', '9', d));
files.push({ name: 'hello', dir: true }, { name: 'hello/hello.c', data: fs.readFileSync(path.join(HERE, 'hello.c')) });
const inTar = path.join(outDir, 'vm-in.tar');
const outTar = path.join(outDir, 'vm-out.tar');
fs.writeFileSync(inTar, makeTar(files));

const r = await runVm({
	script: fs.readFileSync(path.join(HERE, 'buildseed.rc'), 'utf8'),
	input: inTar,
	outputPath: outTar,
	outSizeMiB: 64,
	timeoutMs: 20 * 60 * 1000,
	logPath: arg('log', path.join(outDir, 'vm.log')),
	onConsole: process.argv.includes('--quiet') ? undefined : (s) => process.stdout.write(s),
});
process.stderr.write(`\n[buildseed] status '${r.status}' boot ${(r.bootMs / 1000).toFixed(1)}s total ${(r.totalMs / 1000).toFixed(1)}s\n`);
if (!r.ok) process.exit(1);

// unpack the (flat) output tar
const buf = fs.readFileSync(outTar);
let off = 0;
for (const e of readTar(outTar)) {
	// readTar gives sizes in order; walk the buffer alongside it
	off += 512;
	if (e.type === '-') {
		fs.writeFileSync(path.join(outDir, path.basename(e.path)), buf.subarray(off, off + e.size));
		off += Math.ceil(e.size / 512) * 512;
	}
}
fs.rmSync(inTar);
fs.rmSync(outTar);

const facts = ['# a.out facts (tools/p9vm/aout.mjs, header per sys/include/a.out.h)'];
for (const f of ['initcode.out', 'boot', 'hello']) {
	const a = parseAout(fs.readFileSync(path.join(outDir, f)));
	facts.push(`${f}: ${a.arch} magic 0x${a.magic.toString(16)} header ${a.hdrSize} text ${a.text} data ${a.data} bss ${a.bss} ` +
		`syms ${a.syms} spsz ${a.spsz} pcsz ${a.pcsz} entry 0x${a.entry.toString(16)} file ${a.fileSize}`);
}
fs.writeFileSync(path.join(outDir, 'aout-facts.txt'), facts.join('\n') + '\n');
console.log(facts.join('\n'));
