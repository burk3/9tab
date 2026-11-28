// SPDX-License-Identifier: MIT
// host/authkeys.mjs against real 9front: the nvram and /adm/keys it makes
// are read by readnvram, auth/keyfs, auth/authsrv and factotum inside the
// 9front arm64 VM (tools/p9vm.mjs). Skipped when QEMU or the image is
// missing. Script: test/authkeys/vm.rc. Set AUTHKEYS_VM_LOG=file to keep
// the console transcript.

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { available, makeTar, runVm } from '../tools/p9vm.mjs';
import { untar } from '../host/tar.mjs';
import { gridSecrets, makeKeysFile, parseKeysFile, passToAesKey, NV, toHex } from '../host/authkeys.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(HERE, 'authkeys');

/** The console text of section `## name` up to the next section. */
function section(log, name) {
	log = log.replace(/\r/g, '');
	const i = log.indexOf(`\n## ${name}\n`);
	if (i < 0) return null;
	const rest = log.slice(i + name.length + 5);
	const j = rest.search(/\n## /);
	return (j < 0 ? rest : rest.slice(0, j)).replace(/\r/g, '');
}

test('9front reads our nvram and /adm/keys and serves dp9ik from them', { skip: !available() && 'QEMU or 9front image missing', timeout: 600000 }, async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'authkeys-vm-'));
	try {
		const joinKey = crypto.randomBytes(16).toString('base64url');
		const DOM = 'ak' + crypto.randomBytes(4).toString('hex') + '.9back';
		const g = gridSecrets(joinKey, { authdom: DOM });
		const PW = {
			glenda: g.password,
			alice: crypto.randomBytes(12).toString('base64url'),
			bob: crypto.randomBytes(12).toString('base64url'),
			carol: crypto.randomBytes(12).toString('base64url'),
			dave: crypto.randomBytes(15).toString('base64url'),
			eve: crypto.randomBytes(12).toString('base64url'),
			frank: crypto.randomBytes(45).toString('base64url'),	/* 60 bytes: longer than getpass takes */
		};
		const users = [
			{ name: 'alice', password: PW.alice, expire: 4000000000 },
			{ name: 'bob', password: PW.bob, status: 'disabled' },
			{ name: 'carol', password: PW.carol, expire: 1000 },
			{ name: 'dave', password: PW.dave, warnings: 2, secret: 'popsecret' },
			{ name: 'frank', password: PW.frank },
		];
		const keys = g.keysFile(users);
		const bad = (off) => { const b = g.nvram.slice(); b[off] ^= 0x20; return b; };
		const vars = [
			`DOM=${DOM}`,
			...Object.entries(PW).map(([u, p]) => `PW_${u}='${p}'`),
			'USERS=(glenda alice bob carol dave frank)',
			'REFUSERS=(alice dave)',
			'FKEYS=(alice bob carol dave eve frank)',
			'AUTHUSERS=(glenda alice bob carol dave frank eve)',
		].join('\n') + '\n';
		const input = path.join(dir, 'in.tar');
		fs.writeFileSync(input, makeTar([
			{ name: 'nvram', data: Buffer.from(g.nvram) },
			{ name: 'nv.badid', data: Buffer.from(bad(NV.authid + 1)) },
			{ name: 'nv.baddom', data: Buffer.from(bad(NV.authdomsum)) },
			{ name: 'nv.badmach', data: Buffer.from(bad(NV.machkey)) },
			{ name: 'nv.badaes', data: Buffer.from(bad(NV.aesmachkey)) },
			{ name: 'nv.short', data: Buffer.from(g.nvram.subarray(0, 126)) },	/* the fields alone: too short for sizeof(Nvrsafe) */
			{ name: 'keys', data: Buffer.from(keys) },
			{ name: 'vars.rc', data: vars },
			{ name: 'nvread.c', data: fs.readFileSync(path.join(SRC, 'nvread.c')) },
			{ name: 'authtest.c', data: fs.readFileSync(path.join(SRC, 'authtest.c')) },
			{ name: 'mkref.c', data: fs.readFileSync(path.join(SRC, 'mkref.c')) },
		]));
		const out = path.join(dir, 'out.tar');
		let log = '';
		const r = await runVm({
			script: fs.readFileSync(path.join(SRC, 'vm.rc'), 'utf8'),
			input, outputPath: out, outSizeMiB: 4, timeoutMs: 300000,
			logPath: process.env.AUTHKEYS_VM_LOG || path.join(dir, 'vm.log'),
			onConsole: (s) => { log += s; },
		});
		assert.equal(r.status, '', 'script status; console:\n' + log.slice(-4000));
		const files = new Map();
		for (const e of untar(new Uint8Array(fs.readFileSync(out)))) if (e.data) files.set(e.name.replace(/^.*\//, ''), e.data);
		const hexf = (n) => (files.has(n) ? toHex(files.get(n)) : null);

		/* 1. readnvram: 7c lays Nvrsafe out at our offsets */
		assert.match(section(log, 'nvread nvram'), /offsets machsum=7 authkey=8 config=16 configsum=30 authid=31 authidsum=59 authdom=60 authdomsum=108 aesmachkey=109 aesmachsum=125/);
		const aes = toHex(g.aesKey);
		assert.match(section(log, 'nvread nvram'), new RegExp(`readnvram=0 sizeof=128 authid=\\[glenda\\] authdom=\\[${DOM.replace(/\./g, '\\.')}\\] aes=${aes} des=0{14}`));
		assert.match(section(log, 'nvread nvram'), /status=\s*$/m);
		assert.match(section(log, 'nvread nv.badid'), /bad authentication id[\s\S]*readnvram=-1 .*authid=\[\]/);
		assert.match(section(log, 'nvread nv.baddom'), /bad authentication domain[\s\S]*readnvram=-1 .*authdom=\[\]/);
		assert.match(section(log, 'nvread nv.badmach'), /bad nvram des key[\s\S]*readnvram=-1/);
		/* a bad aes sum alone: readnvram succeeds with the aes key zeroed */
		assert.match(section(log, 'nvread nv.badaes'), new RegExp(`readnvram=0 .*authid=\\[glenda\\].* aes=0{32}`));
		assert.match(section(log, 'nvread nv.short'), /readnvram=-1/);
		assert.match(section(log, 'nvread nv.missing'), /readnvram=-1/);

		/* 2. keyfs on our file */
		const ours = section(log, 'keyfs ours');
		assert.match(ours, /6 keys read in AES format/);
		assert.match(ours, /user glenda status ok expire never warnings 0/);
		assert.match(ours, /user alice status ok expire 4000000000 warnings 0/);
		assert.match(ours, /user bob status disabled expire never/);
		assert.match(ours, /user carol status expired expire 1000/);
		assert.match(ours, /user dave status ok expire never warnings 2/);
		assert.match(ours, /bob aeskey unreadable: .*user disabled/);
		assert.match(ours, /carol aeskey unreadable: .*user expired/);
		assert.equal(hexf('ours.glenda.aeskey'), aes);
		assert.equal(hexf('ours.alice.aeskey'), toHex(passToAesKey(PW.alice)));
		assert.equal(files.get('ours.alice.pakhash')?.length, 448);

		/* the reference written by 9front's keyfs (users installed with libauthsrv passtokey, as changeuser does) */
		const ref = parseKeysFile(files.get('refkeys'), g.aesKey);
		assert.deepEqual(ref.map((u) => u.name).sort(), ['alice', 'dave']);
		for (const u of ref) {
			assert.equal(toHex(u.aesKey), toHex(passToAesKey(PW[u.name])));
			assert.equal(u.status, 'ok');
			assert.equal(u.expire, 0);
			assert.equal(toHex(u.desKey), hexf(`ref.${u.name}.key`));
		}
		for (const u of ['alice', 'dave']) {
			assert.equal(hexf(`ours.${u}.aeskey`), hexf(`ref.${u}.aeskey`));
			assert.equal(hexf(`ours.${u}.pakhash`), hexf(`ref.${u}.pakhash`), `${u} pakhash`);
			assert.match(ours, new RegExp(`${u} aeskey\\+pakhash identical to 9front reference`));
		}
		/* and a file we make from 9front's records decrypts to the same keys */
		assert.deepEqual(parseKeysFile(makeKeysFile({ machineAesKey: g.aesKey, users: ref.map((u) => ({ name: u.name, aesKey: u.aesKey })) }), g.aesKey).map((u) => toHex(u.aesKey)), ref.map((u) => toHex(u.aesKey)));

		/* 3. dp9ik end to end through authsrv */
		assert.match(section(log, 'factotum -S'), new RegExp(`key proto=dp9ik user=glenda dom=${DOM.replace(/\./g, '\\.')} !hex\\?`));
		for (const u of ['glenda', 'alice', 'dave', 'frank']) {
			const s = section(log, `authtest ${u}`);
			const c = s.match(/client: ok cuid=(\S+) suid=(\S+) nsecret=\d+ secret=([0-9a-f]+)/);
			const v = s.match(/server: ok cuid=(\S+) suid=(\S+) nsecret=\d+ secret=([0-9a-f]+)/);
			assert.ok(c && v, `${u}:\n${s}`);
			assert.equal(c[1], u); assert.equal(v[1], u);
			assert.equal(c[2], u); assert.equal(v[2], u);	/* the ticket's suid: tr.uid, the client's user */
			assert.equal(c[3], v[3]);
		}
		for (const u of ['bob', 'carol', 'eve', 'alice wrong password']) {
			const s = section(log, `authtest ${u}`);
			assert.doesNotMatch(s, /server: ok/, u);
			assert.match(s, /client: fail: .*bad key/, u);
			assert.match(s, /status=\S/, u);
		}
		const alog = section(log, 'auth log');
		assert.match(alog, /tr-ok alice@alice\S* -> alice@glenda/);
		for (const u of ['bob', 'carol', 'eve']) assert.match(alog, new RegExp(`pak-fail no AES key for id ${u}`));
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
