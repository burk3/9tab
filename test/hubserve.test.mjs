// SPDX-License-Identifier: MIT
/* The hub's file serving: content negotiation, compression once per file version, validators. */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, utimesSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { createHub, negotiate, brWindow } from '../server/hub.mjs';
import { tar } from '../host/tar.mjs';

/** Compressible text of about n bytes (words, not one repeated byte). @param {number} n @param {number} [seed] */
function text(n, seed = 1) {
	const words = ['plan', 'nine', 'from', 'bell', 'labs', 'kernel', 'wasm', 'grid', 'glenda', 'rio', 'acme', 'sam', 'factotum', 'venti', 'fossil', 'cwfs'];
	let s = '', x = seed;
	while (s.length < n) {
		x = (x * 1103515245 + 12345) >>> 0;
		s += words[x >>> 28] + ((x >>> 8) & 7 ? ' ' : '\n');
	}
	return Buffer.from(s.slice(0, n));
}

const root = mkdtempSync(join(tmpdir(), '9back-hubserve-'));
for (const d of ['web', 'host', 'build']) mkdirSync(join(root, d));
/** path -> content, for the compressible types */
const files = {
	'/index.html': text(5000, 2),
	'/style.css': text(3000, 3),
	'/icon.svg': text(2000, 4),
	'/data.json': text(2500, 5),
	'/host/mod.mjs': text(8000, 6),
	'/build/k.wasm': Buffer.concat([Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]), text(20000, 7)]),
};
const big = Buffer.concat([Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]), text(600 << 10, 8)]);
const gz = zlib.gzipSync(text(10000, 9));
const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), text(4000, 10)]);
const tiny = Buffer.from('x=1');
/** @param {string} p */
const fileOf = (p) => join(root, p.startsWith('/host/') || p.startsWith('/build/') ? '' : 'web', p);
for (const [p, b] of Object.entries(files)) writeFileSync(fileOf(p), b);
writeFileSync(join(root, 'build', 'big.wasm'), big);
writeFileSync(join(root, 'build', 'root.tar.gz'), gz);
/* a plain root tar, big enough for the fast and best brotli passes */
const rootTar = Buffer.from(tar([
	{ name: 'adm', type: 'dir', mode: 0o775 },
	{ name: 'adm/users', data: 'glenda:glenda:glenda:\n' },
	{ name: 'lib/words', data: text(400 << 10, 30) },
	{ name: 'rc/bin/x', mode: 0o775, data: text(100 << 10, 31) },
]));
writeFileSync(join(root, 'build', 'img.tar'), rootTar);
writeFileSync(join(root, 'web', 'pic.png'), png);
writeFileSync(join(root, 'web', 'tiny.js'), tiny);
test.after(() => rmSync(root, { recursive: true, force: true }));

async function startHub(t, opts = {}) {
	const hub = createHub({ root, ...opts });
	t.after(() => hub.close());
	const { port } = await hub.listen(0, '127.0.0.1');
	return { hub, port };
}

/**
 * One raw request (no decoding by the client).
 * @returns {Promise<{ status: number, headers: http.IncomingHttpHeaders, body: Buffer }>}
 */
function req(port, path, headers = {}, method = 'GET') {
	return new Promise((resolve, reject) => {
		http.request({ host: '127.0.0.1', port, path, method, headers, agent: false }, (r) => {
			const chunks = [];
			r.on('data', (c) => chunks.push(c));
			r.on('end', () => resolve({ status: r.statusCode ?? 0, headers: r.headers, body: Buffer.concat(chunks) }));
			r.on('error', reject);
		}).on('error', reject).end();
	});
}

/** @param {Buffer} b @param {string | undefined} coding */
function decode(b, coding) {
	if (coding === 'br') return zlib.brotliDecompressSync(b);
	if (coding === 'gzip') return zlib.gunzipSync(b);
	assert.equal(coding, undefined);
	return b;
}

/** Poll for a condition. */
function until(cond, ms = 20000) {
	return new Promise((resolve, reject) => {
		const t0 = Date.now();
		const tick = () => {
			if (cond()) return resolve(undefined);
			if (Date.now() - t0 > ms) return reject(new Error('timed out'));
			setTimeout(tick, 5);
		};
		tick();
	});
}

test('negotiate: brotli where accepted, else gzip, else identity; q-values and *', () => {
	assert.equal(negotiate(undefined), 'identity');
	assert.equal(negotiate(''), 'identity');
	assert.equal(negotiate('gzip, deflate, br'), 'br');
	assert.equal(negotiate('gzip, deflate'), 'gzip');
	assert.equal(negotiate('deflate'), 'identity');
	assert.equal(negotiate('identity'), 'identity');
	assert.equal(negotiate('br;q=0, gzip'), 'gzip');
	assert.equal(negotiate('br;q=0.5, gzip;q=0.9'), 'gzip');
	assert.equal(negotiate('br;q=1.0, gzip;q=0.9'), 'br');
	assert.equal(negotiate('BR'), 'br');
	assert.equal(negotiate('*'), 'br');
	assert.equal(negotiate('*;q=0'), 'identity');
	assert.equal(negotiate('gzip;q=0, *'), 'br');
	assert.equal(negotiate('x-gzip'), 'gzip');
	assert.equal(negotiate('gzip;q=0'), 'identity');
	assert.equal(negotiate('zstd, gzip'), 'gzip');
});

test('each compressible type in each encoding decodes to the file; Vary and Content-Length right', async (t) => {
	const { port } = await startHub(t);
	for (const [p, want] of Object.entries(files)) {
		for (const [ae, coding] of [['gzip, deflate, br', 'br'], ['gzip, deflate', 'gzip'], [undefined, undefined], ['identity', undefined], ['br;q=0, gzip', 'gzip']]) {
			const r = await req(port, p, ae === undefined ? {} : { 'Accept-Encoding': ae });
			assert.equal(r.status, 200, p);
			assert.equal(r.headers['content-encoding'], coding, `${p} with ${ae}`);
			assert.equal(r.headers.vary, 'Accept-Encoding', p);
			assert.equal(Number(r.headers['content-length']), r.body.length, p);
			assert.equal(r.headers['cache-control'], 'no-cache');
			assert.ok(r.headers['last-modified']);
			assert.deepEqual(decode(r.body, coding), want, `${p} with ${ae}`);
			assert.equal(r.headers['x-decoded-length'], coding ? String(want.length) : undefined);
			if (coding) assert.ok(r.body.length < want.length, `${p}: ${coding} is smaller`);
		}
	}
	const wasm = await req(port, '/build/k.wasm', { 'Accept-Encoding': 'br' });
	assert.equal(wasm.headers['content-type'], 'application/wasm');
	/* three representations, three ETags, of one version */
	const tags = new Set();
	for (const ae of ['br', 'gzip', '']) tags.add((await req(port, '/build/k.wasm', { 'Accept-Encoding': ae })).headers.etag);
	assert.equal(tags.size, 3);
	const [v] = [...tags].map((x) => /^"([0-9a-f]+-[0-9a-f]+)/.exec(String(x))?.[1]);
	for (const x of tags) assert.ok(String(x).startsWith(`"${v}`), String(x));
});

test('already compressed and binary types go as they are, without Vary', async (t) => {
	const { port } = await startHub(t);
	for (const [p, want] of [['/build/root.tar.gz', gz], ['/pic.png', png]]) {
		const r = await req(port, p, { 'Accept-Encoding': 'gzip, deflate, br' });
		assert.equal(r.status, 200);
		assert.equal(r.headers['content-encoding'], undefined, p);
		assert.equal(r.headers.vary, undefined, p);
		assert.equal(r.headers['accept-ranges'], 'bytes');
		assert.equal(Number(r.headers['content-length']), want.length);
		assert.deepEqual(r.body, want);
	}
	/* a file that does not get smaller goes as it is */
	const r = await req(port, '/tiny.js', { 'Accept-Encoding': 'br, gzip' });
	assert.equal(r.headers['content-encoding'], undefined);
	assert.equal(r.headers.vary, 'Accept-Encoding');
	assert.deepEqual(r.body, tiny);
	/* compress: false turns it off */
	const off = await startHub(t, { compress: false });
	const r2 = await req(off.port, '/build/k.wasm', { 'Accept-Encoding': 'br' });
	assert.equal(r2.headers['content-encoding'], undefined);
	assert.deepEqual(r2.body, files['/build/k.wasm']);
});

test('304 for If-None-Match (any representation of the version, W/, *) and If-Modified-Since', async (t) => {
	const { port } = await startHub(t);
	const p = '/host/mod.mjs';
	for (const ae of ['br', 'gzip', '']) {
		const r = await req(port, p, { 'Accept-Encoding': ae });
		for (const inm of [r.headers.etag, `W/${r.headers.etag}`, `"nope", ${r.headers.etag}`, '*']) {
			/* a validator from one encoding is good for any other of the same version */
			for (const ae2 of ['br', 'gzip', '']) {
				const c = await req(port, p, { 'Accept-Encoding': ae2, 'If-None-Match': String(inm) });
				assert.equal(c.status, 304, `${inm} ${ae2}`);
				assert.equal(c.body.length, 0);
				assert.equal(c.headers.vary, 'Accept-Encoding');
				assert.equal(c.headers['cache-control'], 'no-cache');
				assert.ok(c.headers.etag);
			}
		}
	}
	assert.equal((await req(port, p, { 'If-None-Match': '"other"' })).status, 200);
	assert.equal((await req(port, p, { 'If-None-Match': '"0-0"' })).status, 200);
	const lm = String((await req(port, p)).headers['last-modified']);
	assert.equal((await req(port, p, { 'If-Modified-Since': lm })).status, 304);
	assert.equal((await req(port, p, { 'If-Modified-Since': new Date(Date.now() + 86400e3).toUTCString() })).status, 304);
	assert.equal((await req(port, p, { 'If-Modified-Since': new Date(Date.parse(lm) - 2000).toUTCString() })).status, 200);
	assert.equal((await req(port, p, { 'If-Modified-Since': 'garbage' })).status, 200);
	/* If-None-Match wins over If-Modified-Since */
	assert.equal((await req(port, p, { 'If-None-Match': '"other"', 'If-Modified-Since': lm })).status, 200);
	/* also for files that are not compressed */
	const g = await req(port, '/build/root.tar.gz');
	assert.equal((await req(port, '/build/root.tar.gz', { 'If-None-Match': String(g.headers.etag) })).status, 304);
});

test('a changed file gets a new ETag and is served fresh at once, in every encoding', async (t) => {
	const { port } = await startHub(t);
	const f = join(root, 'web', 'change.js');
	const v1 = text(6000, 20), v2 = text(6000, 21);
	writeFileSync(f, v1);
	const before = {};
	for (const ae of ['br', 'gzip', '']) {
		const r = await req(port, '/change.js', { 'Accept-Encoding': ae });
		assert.deepEqual(decode(r.body, r.headers['content-encoding']), v1);
		before[ae] = r.headers.etag;
	}
	/* same size, a new mtime (also within the same second) */
	writeFileSync(f, v2);
	const st = statSync(f);
	utimesSync(f, st.atime, new Date(st.mtimeMs + 1));
	for (const ae of ['br', 'gzip', '']) {
		const r = await req(port, '/change.js', { 'Accept-Encoding': ae, 'If-None-Match': before[ae] });
		assert.equal(r.status, 200, ae);
		assert.notEqual(r.headers.etag, before[ae]);
		assert.deepEqual(decode(r.body, r.headers['content-encoding']), v2, ae);
	}
});

test('HEAD: the headers of GET, no body', async (t) => {
	const { port } = await startHub(t);
	for (const ae of ['br', 'gzip', '']) {
		const g = await req(port, '/build/k.wasm', { 'Accept-Encoding': ae });
		const h = await req(port, '/build/k.wasm', { 'Accept-Encoding': ae }, 'HEAD');
		assert.equal(h.status, 200);
		assert.equal(h.body.length, 0);
		for (const k of ['content-encoding', 'content-length', 'etag', 'vary', 'content-type', 'last-modified'])
			assert.equal(h.headers[k], g.headers[k], `${ae} ${k}`);
	}
});

test('Range requests get ranges of the unencoded file, whatever Accept-Encoding says', async (t) => {
	const { port } = await startHub(t);
	const want = files['/build/k.wasm'];
	const id = await req(port, '/build/k.wasm');
	const r = await req(port, '/build/k.wasm', { 'Accept-Encoding': 'br, gzip', Range: 'bytes=4-99' });
	assert.equal(r.status, 206);
	assert.equal(r.headers['content-encoding'], undefined);
	assert.equal(r.headers['content-range'], `bytes 4-99/${want.length}`);
	assert.equal(r.headers.vary, 'Accept-Encoding');
	assert.deepEqual(r.body, want.subarray(4, 100));
	/* If-Range takes the identity's ETag */
	const ir = await req(port, '/build/k.wasm', { 'Accept-Encoding': 'br', Range: 'bytes=0-3', 'If-Range': String(id.headers.etag) });
	assert.equal(ir.status, 206);
	const br = await req(port, '/build/k.wasm', { 'Accept-Encoding': 'br' });
	const stale = await req(port, '/build/k.wasm', { 'Accept-Encoding': 'br', Range: 'bytes=0-3', 'If-Range': String(br.headers.etag) });
	assert.equal(stale.status, 200, 'If-Range with an encoded ETag: the whole file');
	assert.deepEqual(stale.body, want);
	assert.equal(stale.headers['content-encoding'], undefined);
});

test('many simultaneous first requests compress a file once; a big file gets the best brotli later', async (t) => {
	const { hub, port } = await startHub(t);
	const N = 24;
	const rs = await Promise.all(Array.from({ length: N }, (_, i) => req(port, '/build/big.wasm', { 'Accept-Encoding': i % 2 ? 'gzip' : 'br, gzip' })));
	assert.equal(hub.stats.compressions.br, 1);
	assert.equal(hub.stats.compressions.gzip, 1);
	for (const r of rs) assert.deepEqual(decode(r.body, r.headers['content-encoding']), big);
	const fast = rs[0];
	assert.match(String(fast.headers.etag), /-br5"$/);
	/* the best pass runs in the background, once */
	await until(() => hub.stats.compressions.brBest === 1);
	const best = await req(port, '/build/big.wasm', { 'Accept-Encoding': 'br' });
	assert.match(String(best.headers.etag), /-br11"$/);
	assert.ok(best.body.length <= fast.body.length);
	assert.deepEqual(decode(best.body, 'br'), big);
	/* the fast pass's ETag still validates */
	assert.equal((await req(port, '/build/big.wasm', { 'Accept-Encoding': 'br', 'If-None-Match': String(fast.headers.etag) })).status, 304);
	await Promise.all(Array.from({ length: N }, () => req(port, '/build/big.wasm', { 'Accept-Encoding': 'br' })));
	assert.deepEqual(hub.stats.compressions, { br: 1, gzip: 1, brBest: 1 });
});

test('precompress prepares every encoding ahead of the first request', async (t) => {
	const { hub, port } = await startHub(t);
	await hub.precompress();
	const before = { ...hub.stats.compressions };
	assert.ok(before.brBest >= 1 && before.gzip >= 8);
	const r = await req(port, '/build/big.wasm', { 'Accept-Encoding': 'br' });
	assert.match(String(r.headers.etag), /-br11"$/);
	await req(port, '/host/mod.mjs', { 'Accept-Encoding': 'gzip' });
	await req(port, '/index.html', { 'Accept-Encoding': 'br' });
	assert.deepEqual(hub.stats.compressions, before);
});

test('a plain tar: brotli or gzip, an ETag per encoding, 304 from any, ranges of the tar itself', async (t) => {
	const { hub, port } = await startHub(t);
	const p = '/build/img.tar';
	/** @type {Map<string, string>} */
	const tags = new Map();
	for (const [ae, coding] of [['gzip, deflate, br', 'br'], ['gzip, deflate', 'gzip'], ['', undefined]]) {
		const r = await req(port, p, { 'Accept-Encoding': ae });
		assert.equal(r.status, 200);
		assert.equal(r.headers['content-type'], 'application/x-tar');
		assert.equal(r.headers['content-encoding'], coding, ae);
		assert.equal(r.headers.vary, 'Accept-Encoding');
		assert.equal(Number(r.headers['content-length']), r.body.length);
		assert.equal(r.headers['x-decoded-length'], coding ? String(rootTar.length) : undefined);
		assert.deepEqual(decode(r.body, coding), rootTar, ae);
		if (coding) assert.ok(r.body.length < rootTar.length / 4, `${coding}: ${r.body.length}`);
		tags.set(ae, String(r.headers.etag));
		/* HEAD: the same headers, no body */
		const h = await req(port, p, { 'Accept-Encoding': ae }, 'HEAD');
		assert.equal(h.body.length, 0);
		for (const k of ['content-encoding', 'content-length', 'etag', 'x-decoded-length']) assert.equal(h.headers[k], r.headers[k], `HEAD ${ae} ${k}`);
	}
	assert.equal(new Set(tags.values()).size, 3);
	assert.match(tags.get('gzip, deflate, br') ?? '', /-br5"$/);
	assert.match(tags.get('gzip, deflate') ?? '', /-gz"$/);
	for (const etag of tags.values()) for (const ae of ['br', 'gzip', '']) {
		const c = await req(port, p, { 'Accept-Encoding': ae, 'If-None-Match': etag });
		assert.equal(c.status, 304, `${etag} ${ae}`);
		assert.equal(c.body.length, 0);
	}
	const lm = String((await req(port, p)).headers['last-modified']);
	assert.equal((await req(port, p, { 'Accept-Encoding': 'br', 'If-Modified-Since': lm })).status, 304);
	/* a range is of the tar, never encoded; If-Range takes the identity's ETag */
	const r = await req(port, p, { 'Accept-Encoding': 'br, gzip', Range: 'bytes=512-1535', 'If-Range': tags.get('') ?? '' });
	assert.equal(r.status, 206);
	assert.equal(r.headers['content-encoding'], undefined);
	assert.equal(r.headers['content-range'], `bytes 512-1535/${rootTar.length}`);
	assert.deepEqual(r.body, rootTar.subarray(512, 1536));
	const tail = await req(port, p, { 'Accept-Encoding': 'br', Range: 'bytes=-1024' });
	assert.deepEqual(tail.body, rootTar.subarray(rootTar.length - 1024));
	/* the best pass replaces the fast one, and the fast pass's ETag still validates */
	await until(() => hub.stats.compressions.brBest >= 1);
	const best = await req(port, p, { 'Accept-Encoding': 'br' });
	assert.match(String(best.headers.etag), /-br11"$/);
	assert.deepEqual(decode(best.body, 'br'), rootTar);
	assert.equal((await req(port, p, { 'Accept-Encoding': 'br', 'If-None-Match': tags.get('gzip, deflate, br') ?? '' })).status, 304);
});

test('a file is read again for an encoding wanted after every pass on it ended', async (t) => {
	const { hub, port } = await startHub(t);
	const p = '/build/img.tar';
	await req(port, p, { 'Accept-Encoding': 'br' });
	await until(() => hub.stats.compressions.brBest >= 1);
	const g = await req(port, p, { 'Accept-Encoding': 'gzip' });
	assert.equal(g.headers['content-encoding'], 'gzip');
	assert.deepEqual(decode(g.body, 'gzip'), rootTar);
});

test('brotli window: the default up to 4 MiB, the size above, at most 16 MiB', () => {
	assert.equal(brWindow(0), 22);
	assert.equal(brWindow(1000), 22);
	assert.equal(brWindow(4 << 20), 22);
	assert.equal(brWindow((4 << 20) + 1), 23);
	assert.equal(brWindow(8 << 20), 23);
	assert.equal(brWindow(9 << 20), 24);
	assert.equal(brWindow(23603200), 24);
	assert.equal(brWindow(1 << 30), 24);
});
