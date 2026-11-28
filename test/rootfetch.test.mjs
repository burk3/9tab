// SPDX-License-Identifier: MIT
/*
 * Which root image the page downloads (host/rootfetch.mjs): the plain tar
 * only when the hub sends it encoded and cheaper than the .gz; the .gz from
 * a static host without the tar or serving it as it is, from a client the
 * hub can give only gzip, and from a host that refuses HEAD; never both.
 * And the tree loaded from build/root.tar is the one from build/root.tar.gz.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

import { chooseRoot, probeOf, decodedLength, fetchRootImage, TAR_RATIO } from '../host/rootfetch.mjs';
import { createHub } from '../server/hub.mjs';
import { tar, gunzipMaybe } from '../host/tar.mjs';
import { gzip9 } from '../tools/mkseedroot.mjs';
import { loadRootImage } from '../host/rootimage.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/** @param {number} status @param {string} [encoding] @param {number} [length] */
const P = (status, encoding = 'identity', length = NaN) => ({ status, encoding, length });

test('chooseRoot: the tar only when encoded and at most TAR_RATIO of the .gz', () => {
	const gz = P(200, 'identity', 9_880_081);
	/* the hub with brotli */
	assert.equal(chooseRoot(P(200, 'br', 2_260_930), gz), 'tar');
	assert.equal(chooseRoot(P(200, 'br', 3_055_034), gz), 'tar');
	assert.equal(chooseRoot(P(200, 'br', Math.floor(9_880_081 * TAR_RATIO)), gz), 'tar');
	assert.equal(chooseRoot(P(200, 'br', Math.floor(9_880_081 * TAR_RATIO) + 1), gz), 'gz');
	/* the hub with gzip only (plain http): no smaller than the .gz */
	assert.equal(chooseRoot(P(200, 'gzip', 9_880_081), gz), 'gz');
	/* a static host: the tar as it is, or not there, or no HEAD */
	assert.equal(chooseRoot(P(200, 'identity', 23_603_200), gz), 'gz');
	assert.equal(chooseRoot(P(404), gz), 'gz');
	assert.equal(chooseRoot(P(405), P(405)), 'gz');
	assert.equal(chooseRoot(P(0), P(0)), 'gz');
	assert.equal(chooseRoot(P(200, 'br', 1000), P(405)), 'gz');
	assert.equal(chooseRoot(P(200, 'br', 1000), P(500)), 'gz');
	/* encoded with no length (a CDN that streams it): nothing to compare */
	assert.equal(chooseRoot(P(200, 'br'), gz), 'gz');
	assert.equal(chooseRoot(P(200, 'br', 1000), P(200)), 'gz');
	assert.equal(chooseRoot(P(200, 'br', 0), P(200, 'identity', 0)), 'gz');
	/* only the tar exists */
	assert.equal(chooseRoot(P(200, 'identity', 23_603_200), P(404)), 'tar');
	assert.equal(chooseRoot(P(200, 'br', 3_000_000), P(404)), 'tar');
	/* neither: the .gz, whose 404 the page explains */
	assert.equal(chooseRoot(P(404), P(404)), 'gz');
});

test('probeOf and decodedLength read the headers', () => {
	const r = (h, status = 200) => new Response(null, { status, headers: h });
	assert.deepEqual(probeOf(r({ 'Content-Encoding': 'BR', 'Content-Length': '123' })), { status: 200, encoding: 'br', length: 123 });
	assert.deepEqual(probeOf(r({ 'Content-Length': '9' })), { status: 200, encoding: 'identity', length: 9 });
	const none = probeOf(r({}, 404));
	assert.equal(none.status, 404);
	assert.ok(Number.isNaN(none.length));
	assert.ok(Number.isNaN(probeOf(r({ 'Content-Length': 'x' })).length));
	assert.equal(probeOf(null).status, 0);
	assert.equal(decodedLength(r({ 'Content-Encoding': 'br', 'Content-Length': '5', 'X-Decoded-Length': '50' })), 50);
	assert.equal(decodedLength(r({ 'Content-Encoding': 'br', 'Content-Length': '5' })), 0);
	assert.equal(decodedLength(r({ 'Content-Length': '7' })), 7);
	assert.equal(decodedLength(r({})), 0);
});

/* a small root image, as mkseedroot writes it: the tar and its gzip -9 */
function text(n, seed) {
	const words = ['plan', 'nine', 'glenda', 'rio', 'acme', 'sam', 'factotum', 'venti'];
	let s = '', x = seed;
	while (s.length < n) {
		x = (x * 1103515245 + 12345) >>> 0;
		s += words[x >>> 29] + ((x >>> 8) & 7 ? ' ' : '\n');
	}
	return s.slice(0, n);
}
const img = tar([
	{ name: 'adm', type: 'dir', mode: 0o775, uid: 'adm', gid: 'adm', mtime: 1000 },
	{ name: 'adm/users', data: 'adm:adm:adm:glenda\nglenda:glenda:glenda:\n', uid: 'adm', gid: 'adm', mtime: 1000 },
	{ name: 'lib', type: 'dir', mode: 0o775, uid: 'sys', gid: 'sys', mtime: 1000 },
	{ name: 'lib/words', data: text(500 << 10, 3), uid: 'sys', gid: 'sys', mtime: 1001 },
	{ name: 'lib/binary', data: new Uint8Array(200 << 10).map((_, i) => (i * 2654435761) >>> 24), uid: 'sys', gid: 'sys', mtime: 1002 },
]);
const imgGz = gzip9(img);

const dir = mkdtempSync(join(tmpdir(), '9back-rootfetch-'));
for (const d of ['web', 'host', 'build']) mkdirSync(join(dir, d));
writeFileSync(join(dir, 'build', 'root.tar'), img);
writeFileSync(join(dir, 'build', 'root.tar.gz'), imgGz);
test.after(() => rmSync(dir, { recursive: true, force: true }));

/** fetch with this Accept-Encoding (Node's fetch offers no brotli of its own), counting requests by method and path */
function counting(ae) {
	/** @type {string[]} */
	const log = [];
	/** @type {typeof fetch} */
	const f = (u, init = {}) => {
		log.push(`${init.method ?? 'GET'} ${new URL(String(u)).pathname}`);
		return fetch(u, { ...init, headers: { 'Accept-Encoding': ae } });
	};
	return { f, log };
}

/** @param {ReadableStream<Uint8Array> | null} body */
async function bytesOf(body) {
	return gunzipMaybe(new Uint8Array(await new Response(body).arrayBuffer()));
}

/**
 * A static host: `files` path -> bytes, served as they are with
 * Content-Length; HEAD refused when noHead.
 * @param {Record<string, Uint8Array>} files
 */
async function staticHost(t, files, { noHead = false } = {}) {
	const srv = http.createServer((q, r) => {
		const b = files[new URL(q.url ?? '/', 'http://x').pathname];
		if (noHead && q.method === 'HEAD') { r.writeHead(405, { 'Content-Length': 0 }); return r.end(); }
		if (!b) { r.writeHead(404, { 'Content-Length': 0 }); return r.end(); }
		r.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': b.length });
		r.end(q.method === 'HEAD' ? undefined : b);
	});
	await new Promise((res) => srv.listen(0, '127.0.0.1', () => res(undefined)));
	t.after(() => new Promise((res) => { srv.close(() => res(undefined)); srv.closeAllConnections?.(); }));
	return `http://127.0.0.1:${/** @type {any} */ (srv.address()).port}/build/`;
}

test('the hub with brotli: the tar, brotli, with its decoded length', async (t) => {
	const hub = createHub({ root: dir });
	t.after(() => hub.close());
	const { port } = await hub.listen(0, '127.0.0.1');
	const { f, log } = counting('gzip, deflate, br');
	const r = await fetchRootImage(`http://127.0.0.1:${port}/build/`, { fetch: f });
	assert.equal(r.which, 'tar');
	assert.equal(r.res.headers.get('content-encoding'), 'br');
	assert.equal(r.total, img.length);
	assert.ok(r.tar.length < imgGz.length * TAR_RATIO, `${r.tar.length} vs ${imgGz.length}`);
	assert.deepEqual(await bytesOf(r.res.body), img);
	assert.deepEqual(log.sort(), ['GET /build/root.tar', 'HEAD /build/root.tar', 'HEAD /build/root.tar.gz']);
});

test('the hub with gzip only: the .gz, as it is', async (t) => {
	const hub = createHub({ root: dir });
	t.after(() => hub.close());
	const { port } = await hub.listen(0, '127.0.0.1');
	const { f, log } = counting('gzip, deflate');
	const r = await fetchRootImage(`http://127.0.0.1:${port}/build/`, { fetch: f });
	assert.equal(r.which, 'gz');
	assert.equal(r.tar.encoding, 'gzip');
	assert.equal(r.res.headers.get('content-encoding'), null);
	assert.equal(r.total, imgGz.length);
	assert.deepEqual(await bytesOf(r.res.body), img);
	assert.deepEqual(log.sort(), ['GET /build/root.tar.gz', 'HEAD /build/root.tar', 'HEAD /build/root.tar.gz']);
});

test('outside a secure context: the .gz at once, unprobed', async (t) => {
	const hub = createHub({ root: dir });
	t.after(() => hub.close());
	const { port } = await hub.listen(0, '127.0.0.1');
	const { f, log } = counting('gzip, deflate');
	const r = await fetchRootImage(`http://127.0.0.1:${port}/build/`, { fetch: f, secure: false });
	assert.equal(r.which, 'gz');
	assert.equal(r.total, imgGz.length);
	assert.deepEqual(await bytesOf(r.res.body), img);
	assert.deepEqual(log, ['GET /build/root.tar.gz']);
	assert.equal(hub.stats.compressions.gzip, 0, 'the hub compressed the tar for nobody');
});

test('a static host serving the tar as it is: the .gz, and no byte of the tar', async (t) => {
	const base = await staticHost(t, { '/build/root.tar': img, '/build/root.tar.gz': imgGz });
	const { f, log } = counting('gzip, deflate, br');
	const r = await fetchRootImage(base, { fetch: f });
	assert.equal(r.which, 'gz');
	assert.equal(r.total, imgGz.length);
	assert.deepEqual(await bytesOf(r.res.body), img);
	assert.ok(!log.includes('GET /build/root.tar'), log.join(', '));
});

test('a static host without the tar, or refusing HEAD: the .gz', async (t) => {
	for (const [files, opts] of [[{ '/build/root.tar.gz': imgGz }, {}], [{ '/build/root.tar': img, '/build/root.tar.gz': imgGz }, { noHead: true }]]) {
		const base = await staticHost(t, files, opts);
		const { f, log } = counting('gzip, deflate, br');
		const r = await fetchRootImage(base, { fetch: f });
		assert.equal(r.which, 'gz');
		assert.equal(r.res.status, 200);
		assert.deepEqual(await bytesOf(r.res.body), img);
		assert.deepEqual(log.filter((l) => l.startsWith('GET')), ['GET /build/root.tar.gz']);
	}
	/* nothing there: the .gz's 404, for the page to explain */
	const none = await fetchRootImage(await staticHost(t, {}), { fetch: counting('br').f });
	assert.equal(none.which, 'gz');
	assert.equal(none.res.status, 404);
	await none.res.body?.cancel();
});

test('the tree from build/root.tar is the tree from build/root.tar.gz', async () => {
	const tarPath = join(ROOT, 'build', 'root.tar'), gzPath = join(ROOT, 'build', 'root.tar.gz');
	if (!existsSync(tarPath) || !existsSync(gzPath)) {
		console.log('# no build/root.tar and build/root.tar.gz (node tools/mkseedroot.mjs)');
		return;
	}
	const t = new Uint8Array(readFileSync(tarPath)), g = new Uint8Array(readFileSync(gzPath));
	assert.ok(Buffer.from(zlib.gunzipSync(g)).equals(Buffer.from(t)), 'root.tar.gz is not the gzip of root.tar');
	const a = await loadRootImage(t), b = await loadRootImage(g);
	assert.equal(a.files, b.files);
	assert.equal(a.dirs, b.dirs);
	/** @param {any} tree */
	const walk = async (tree) => {
		const out = [];
		/** @param {any} n @param {string} p */
		const go = async (n, p) => {
			for (const c of [...n.children.values()].sort((x, y) => (x.name < y.name ? -1 : 1))) {
				const q = p + '/' + c.name;
				out.push([q, c.mode, c.uid, c.gid, c.mtime, c.isDir ? null : Buffer.from(await tree.readFile(q)).toString('base64')]);
				if (c.isDir) await go(c, q);
			}
		};
		await go(tree.root, '');
		return out;
	};
	assert.deepEqual(await walk(a.tree), await walk(b.tree));
});
