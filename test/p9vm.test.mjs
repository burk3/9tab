// SPDX-License-Identifier: MIT
// p9vm: tar helpers always; a real VM round trip when QEMU and the 9front
// arm64 image are present (skipped otherwise).

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { available, makeTar, tarLength, runVm } from '../tools/p9vm.mjs';

test('tarLength finds the end of a tar inside a larger raw disk', () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p9vm-test-'));
	try {
		const t = makeTar([{ name: 'a', data: 'hello\n' }, { name: 'b/c', data: Buffer.alloc(700, 1) }]);
		const f = path.join(dir, 'disk');
		fs.writeFileSync(f, Buffer.concat([t, Buffer.alloc(8192)]));
		assert.equal(tarLength(f), t.length);
		fs.writeFileSync(f, Buffer.alloc(4096));
		assert.equal(tarLength(f), 0);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('VM runs a script, takes input, returns output and status', { skip: !available() && 'QEMU or 9front image missing', timeout: 300000 }, async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p9vm-test-'));
	try {
		const input = path.join(dir, 'in.tar');
		fs.writeFileSync(input, makeTar([{ name: 'msg', data: 'round trip\n' }]));
		const out = path.join(dir, 'out.tar');
		const r = await runVm({
			script: 'cat msg >$p9outdir/got\necho $cputype >$p9outdir/cputype\n',
			input, outputPath: out, timeoutMs: 240000,
		});
		assert.equal(r.status, '');
		assert.ok(r.outputBytes > 0);
		const tar = fs.readFileSync(out);
		assert.ok(tar.includes('round trip\n'));
		assert.ok(tar.includes('arm64\n'));
		const bad = await runVm({ script: 'exit oops\n', timeoutMs: 240000 });
		assert.equal(bad.ok, false);
		assert.match(bad.status, /oops/);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
