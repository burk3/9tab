// SPDX-License-Identifier: MIT
// host/authkeys.mjs against node:crypto, and its 9front blob formats.

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
	sha1, hmacSha1, pbkdf2Sha1, passToAesKey, aesEncryptBlock, aesDecryptBlock,
	aesCbcEncrypt, aesCbcDecrypt, nvcsum, makeNvram, parseNvram, makeKeysFile,
	parseKeysFile, gridSecrets, NV, NVRSAFELEN, NVRAMFILELEN, KEYDBRECLEN, KEYDBOFF, toHex,
} from '../host/authkeys.mjs';

const rnd = (n) => new Uint8Array(crypto.randomBytes(n));
const rint = (n) => crypto.randomInt(n);
const hex = (b) => Buffer.from(b).toString('hex');
const pw = () => crypto.randomBytes(16).toString('base64url');

test('SHA-1 matches node:crypto on random lengths (0..300, block edges)', () => {
	for (const n of [0, 1, 55, 56, 63, 64, 65, 119, 120, 127, 128, 1000, ...Array.from({ length: 60 }, () => rint(300))]) {
		const d = rnd(n);
		assert.equal(hex(sha1(d)), crypto.createHash('sha1').update(d).digest('hex'), `len ${n}`);
	}
	assert.equal(hex(sha1('abc')), 'a9993e364706816aba3e25717850c26c9cd0d89d');
});

test('HMAC-SHA1 matches node:crypto (short and >64-byte keys)', () => {
	for (let i = 0; i < 60; i++) {
		const k = rnd(rint(150)), d = rnd(rint(300));
		assert.equal(hex(hmacSha1(k, d)), crypto.createHmac('sha1', k).update(d).digest('hex'));
	}
});

test('PBKDF2-HMAC-SHA1 matches node:crypto, including 9front parameters', () => {
	for (let i = 0; i < 10; i++) {
		const p = rnd(1 + rint(40)), s = rnd(rint(30)), r = 1 + rint(50), n = 1 + rint(70);
		assert.equal(hex(pbkdf2Sha1(p, s, r, n)), crypto.pbkdf2Sync(p, s, r, n, 'sha1').toString('hex'));
	}
	for (let i = 0; i < 4; i++) {
		const p = pw();
		assert.equal(hex(passToAesKey(p)), crypto.pbkdf2Sync(p, 'Plan 9 key derivation', 9001, 16, 'sha1').toString('hex'));
	}
	/* long passwords are not truncated (passtoaeskey uses strlen) */
	const long = crypto.randomBytes(60).toString('base64url');
	assert.equal(hex(passToAesKey(long)), crypto.pbkdf2Sync(long, 'Plan 9 key derivation', 9001, 16, 'sha1').toString('hex'));
});

test('AES-128 blocks and CBC match node:crypto; tail is CFB-style like libsec', () => {
	/* FIPS-197 C.1 */
	const k0 = Buffer.from('000102030405060708090a0b0c0d0e0f', 'hex');
	const p0 = Buffer.from('00112233445566778899aabbccddeeff', 'hex');
	assert.equal(hex(aesEncryptBlock(k0, p0)), '69c4e0d86a7b0430d8cdb78070b4c55a');
	assert.equal(hex(aesDecryptBlock(k0, Buffer.from('69c4e0d86a7b0430d8cdb78070b4c55a', 'hex'))), hex(p0));
	for (let i = 0; i < 50; i++) {
		const k = rnd(16), iv = rnd(16), nb = rint(8), tail = rint(16);
		const d = rnd(nb * 16 + tail);
		const ours = aesCbcEncrypt(k, d, iv);
		const c = crypto.createCipheriv('aes-128-cbc', k, iv).setAutoPadding(false);
		const whole = Buffer.concat([c.update(d.subarray(0, nb * 16)), c.final()]);
		assert.equal(hex(ours.subarray(0, nb * 16)), hex(whole));
		/* tail: XOR with AES(previous ciphertext block, or IV) */
		const prev = nb ? whole.subarray(whole.length - 16) : Buffer.from(iv);
		const ks = crypto.createCipheriv('aes-128-ecb', k, null).setAutoPadding(false).update(prev);
		for (let j = 0; j < tail; j++) assert.equal(ours[nb * 16 + j], d[nb * 16 + j] ^ ks[j]);
		assert.equal(hex(aesCbcDecrypt(k, ours, iv)), hex(d));
		const dc = crypto.createDecipheriv('aes-128-cbc', k, iv).setAutoPadding(false);
		assert.equal(hex(Buffer.concat([dc.update(ours.subarray(0, nb * 16)), dc.final()])), hex(d.subarray(0, nb * 16)));
	}
});

test('nvram: 128-byte file (126 bytes of fields), field offsets, checksums, round trip', () => {
	const password = pw(), authdom = 'dom-' + pw().slice(0, 8);
	const nv = makeNvram({ authid: 'glenda', authdom, password });
	assert.equal(nv.length, NVRAMFILELEN);
	assert.equal(NVRAMFILELEN, 128);
	assert.equal(NVRSAFELEN, 126);
	assert.equal(hex(nv.subarray(126)), '0000');
	assert.equal(Buffer.from(nv.subarray(31, 37)).toString(), 'glenda');
	assert.equal(nv[37], 0);
	assert.equal(Buffer.from(nv.subarray(60, 60 + authdom.length)).toString(), authdom);
	assert.equal(hex(nv.subarray(109, 125)), hex(passToAesKey(password)));
	assert.equal(nv[NV.machsum], 9);
	assert.equal(nv[NV.configsum], 9);
	let s = 9;
	for (const c of Buffer.from('glenda')) s += c;
	assert.equal(nv[59], s & 0xff);
	assert.equal(nv[125], nvcsum(nv.subarray(109, 125)));
	const p = parseNvram(nv);
	assert.equal(p.authid, 'glenda');
	assert.equal(p.authdom, authdom);
	assert.equal(hex(p.aesKey), hex(passToAesKey(password)));
	assert.ok(Object.values(p.ok).every(Boolean));
	const k = rnd(16);
	assert.equal(hex(parseNvram(makeNvram({ authid: 'bootes', authdom: 'x', aesKey: k })).aesKey), hex(k));
	assert.throws(() => makeNvram({ authid: 'a'.repeat(28), authdom: 'x', aesKey: k }), /authid/);
	assert.throws(() => makeNvram({ authid: 'a', authdom: 'd'.repeat(48), aesKey: k }), /authdom/);
	makeNvram({ authid: 'a'.repeat(27), authdom: 'd'.repeat(47), aesKey: k });
});

test('nvram: corruption is detected the way readnvram treats it', () => {
	const nv = makeNvram({ authid: 'glenda', authdom: 'grid', aesKey: rnd(16) });
	for (const [field, sum, fatal] of [
		[NV.authid, 'authidsum', true], [NV.authdom, 'authdomsum', true], [NV.machkey, 'machsum', true],
		[NV.aesmachkey + 3, 'aesmachsum', false], [NV.config, 'configsum', false],
	]) {
		const b = nv.slice();
		b[field] ^= 0x41;
		const p = parseNvram(b);
		assert.equal(p.ok[sum], false, sum);
		assert.equal(p.ok.all, !fatal, sum);
		if (sum === 'aesmachsum') assert.equal(hex(p.aesKey), '00'.repeat(16));
	}
	assert.throws(() => parseNvram(nv.subarray(0, 125)));
});

test('keys file: layout, encryption, round trip', () => {
	const mk = rnd(16);
	const users = [
		{ name: 'glenda', aesKey: mk },
		{ name: 'alice', password: pw(), expire: 4000000000 },
		{ name: 'bob', password: pw(), status: 'disabled', secret: 'pop-secret' },
		{ name: 'x'.repeat(27), aesKey: rnd(16), warnings: 3 },
	];
	const iv = rnd(16);
	const f = makeKeysFile({ machineAesKey: mk, users, random: () => iv });
	assert.equal(f.length, KEYDBOFF + users.length * KEYDBRECLEN);
	assert.equal(KEYDBRECLEN, 89);
	assert.equal(Buffer.from(f.subarray(0, 8)).toString(), 'AES KEYS');
	/* the whole thing after the signature is libsec-CBC with zero IV */
	const plain = aesCbcDecrypt(mk, f.subarray(8));
	assert.equal(hex(plain.subarray(0, 16)), hex(iv));
	const r1 = plain.subarray(16 + 89, 16 + 2 * 89);
	assert.equal(Buffer.from(r1.subarray(0, 5)).toString(), 'alice');
	assert.equal(hex(r1.subarray(28, 35)), '00'.repeat(7));
	assert.equal(r1[35], 0);
	assert.equal(Buffer.from(r1.subarray(37, 41)).readUInt32LE(0), 4000000000);
	assert.equal(hex(r1.subarray(73, 89)), hex(passToAesKey(users[1].password)));
	const got = parseKeysFile(f, mk);
	assert.deepEqual(got.map((u) => [u.name, u.status, u.expire, u.warnings, u.secret]), [
		['glenda', 'ok', 0, 0, ''], ['alice', 'ok', 4000000000, 0, ''], ['bob', 'disabled', 0, 0, 'pop-secret'], ['x'.repeat(27), 'ok', 0, 3, ''],
	]);
	assert.equal(hex(got[0].aesKey), hex(mk));
	assert.equal(hex(got[2].aesKey), hex(passToAesKey(users[2].password)));
	/* wrong key gives garbage names, which keyfs (and we) drop */
	assert.ok(parseKeysFile(f, rnd(16)).length < users.length);
	/* random header: two files differ */
	assert.notEqual(hex(makeKeysFile({ machineAesKey: mk, users })), hex(makeKeysFile({ machineAesKey: mk, users })));
	assert.throws(() => makeKeysFile({ machineAesKey: mk, users: [{ name: 'a b', aesKey: mk }] }), /name/);
	assert.throws(() => makeKeysFile({ machineAesKey: mk, users: [{ name: 'a'.repeat(28), aesKey: mk }] }), /name/);
	assert.throws(() => makeKeysFile({ machineAesKey: mk, users: [{ name: 'a', aesKey: mk }, { name: 'a', aesKey: mk }] }), /duplicate/);
	assert.equal(makeKeysFile({ machineAesKey: mk, users: [] }).length, 24);
});

test('gridSecrets: password is the join key; nvram and keys agree', () => {
	const key = crypto.randomBytes(16).toString('base64url');
	const g = gridSecrets(key, { authdom: 'g1.9back' });
	assert.equal(g.password, key);
	assert.equal(g.authid, 'glenda');
	assert.equal(hex(g.aesKey), crypto.pbkdf2Sync(key, 'Plan 9 key derivation', 9001, 16, 'sha1').toString('hex'));
	const p = parseNvram(g.nvram);
	assert.equal(p.authid, 'glenda');
	assert.equal(p.authdom, 'g1.9back');
	assert.equal(hex(p.aesKey), hex(g.aesKey));
	assert.match(g.factotumKey, new RegExp(`^key proto=dp9ik user=glenda dom=g1\\.9back !hex=${toHex(g.aesKey)} `));
	const u = parseKeysFile(g.keysFile([{ name: 'alice', password: 'x' }]), g.aesKey);
	assert.deepEqual(u.map((x) => x.name), ['glenda', 'alice']);
	assert.equal(hex(u[0].aesKey), hex(g.aesKey));
	assert.throws(() => gridSecrets(key, {}), /authdom/);
	assert.throws(() => gridSecrets('not a key!', { authdom: 'd' }));
});

test('works with crypto.subtle unavailable (plain-http pages)', () => {
	const code = `
		const P = Object.getPrototypeOf(globalThis.crypto);
		Object.defineProperty(P, 'subtle', { get() { throw new Error('subtle used'); } });
		const m = await import(process.argv[1]);
		const g = m.gridSecrets('${'A'.repeat(22)}', { authdom: 'd' });
		const u = m.parseKeysFile(g.keysFile(), g.aesKey);
		if (u[0].name !== 'glenda' || !m.parseNvram(g.nvram).ok.all) throw new Error('bad');
		console.log('ok');`;
	const r = spawnSync(process.execPath, ['--input-type=module', '-e', code, new URL('../host/authkeys.mjs', import.meta.url).href], { encoding: 'utf8' });
	assert.equal(r.stderr, '');
	assert.equal(r.stdout.trim(), 'ok');
});
