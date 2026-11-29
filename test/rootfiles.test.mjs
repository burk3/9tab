// SPDX-License-Identifier: MIT
// The root's files fetched on first use (node --test), without a kernel:
// the manifest format and the content checks (host/rootfiles.mjs); the
// tree's lazy refetchable files under a budget (host/rootfs.mjs, through
// fs9p); the site loader (host/rootfetch.mjs siteFiles, fetchManifest),
// its errors, console lines and retries; persistence and the export of
// the grid's own files over lazy files (host/rootstate.mjs); the hub's
// serving of the content directory (server/hub.mjs). And, with the build
// and the seed: the base image with its manifest is exactly the full
// system root (tools/mkseedroot.mjs --full), path by path.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import zlib from 'node:zlib';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Fs9p, IOHDRSZ } from '../host/fs9p.mjs';
import { Tree, loadTar } from '../host/rootfs.mjs';
import { tar, untar } from '../host/tar.mjs';
import { formatManifest, parseManifest, checkContent, contentPath, HASHLEN, MANIFEST } from '../host/rootfiles.mjs';
import { loadRootImage, addManifest } from '../host/rootimage.mjs';
import { siteFiles, fetchManifest } from '../host/rootfetch.mjs';
import { openState, MemoryStore, ownFiles, baseline } from '../host/rootstate.mjs';
import { diskFiles } from '../host/rootdisk.mjs';
import { createHub, IMMUTABLE } from '../server/hub.mjs';
import { seedPath } from '../tools/mkseedroot.mjs';
import { Client, P9Error, text, OREAD, ORDWR } from './helpers/9pclient.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const te = new TextEncoder();
const td = new TextDecoder();
const sha = (b) => createHash('sha256').update(b).digest();
const hash = (b) => sha(b).toString('hex').slice(0, HASHLEN);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** a manifest entry for content b at p */
const entry = (p, b, o = {}) => ({ path: p, hash: hash(b), length: b.length, mode: 0o664, mtime: 100, uid: 'sys', gid: 'sys', ...o });

/** an image (directories only, or a few files) and manifest files with their contents */
function fixture(files, imageFiles = {}) {
	const dirs = new Set();
	for (const p of [...Object.keys(files), ...Object.keys(imageFiles)])
		for (let d = p.slice(0, p.lastIndexOf('/')); d; d = d.slice(0, d.lastIndexOf('/'))) dirs.add(d);
	const img = tar([
		...[...dirs].sort().map((d) => ({ name: d.slice(1), type: 'dir', mode: 0o775, uid: 'sys', gid: 'sys', mtime: 50 })),
		...Object.entries(imageFiles).map(([p, s]) => ({ name: p.slice(1), type: 'file', data: te.encode(s), mode: 0o664, uid: 'sys', gid: 'sys', mtime: 60 })),
	]);
	const contents = new Map();
	const entries = Object.entries(files).sort().map(([p, s]) => {
		const b = te.encode(s);
		contents.set(hash(b), b);
		return entry(p, b);
	});
	return { img, entries, contents, manifest: formatManifest(entries) };
}

/** a 9P client attached to a tree, as glenda */
async function client(tree) {
	const srv = new Fs9p(tree, { permissive: true });
	const c = new Client(srv.request);
	await c.version(8192 + IOHDRSZ);
	await c.attach(0, 'glenda');
	return c;
}

let nextFid = 100;
/** open a path, read it whole, clunk it */
async function cat(c, p) {
	const fid = nextFid++;
	await c.walk(0, fid, p.split('/').filter(Boolean));
	await c.open(fid, OREAD);
	const r = await c.readAll(fid);
	await c.clunk(fid);
	return text(r);
}

describe('manifest and contents', () => {
	test('the manifest round-trips; a content is checked by length and hash', async () => {
		const b = te.encode('hello\n');
		const e = entry('/lib/a b', b, { mode: 0o755, uid: 'glenda', gid: 'sys', mtime: 1234 });
		const m = formatManifest([e]);
		assert.match(m, /^9back root files 1\n[0-9a-f]{24} 6 755 1234 glenda sys \/lib\/a b\n$/);
		assert.deepEqual(parseManifest(m), [e]);
		assert.deepEqual(parseManifest(te.encode(m)), [e]);
		assert.throws(() => parseManifest('something else\n'), /not a 9back root manifest/);
		assert.equal(contentPath(e.hash), `rootfiles/${e.hash.slice(0, 2)}/${e.hash}`);
		assert.equal(checkContent(e, b, null), b);
		assert.throws(() => checkContent(e, te.encode('hello'), null), /it has 5 bytes, not 6/);
		const digest = (x) => crypto.subtle.digest('SHA-256', x);
		assert.equal(await checkContent(e, b, digest), b);
		await assert.rejects(Promise.resolve().then(() => checkContent(e, te.encode('HELLO\n'), digest)), /not the one listed/);
		/* without a digest (no crypto.subtle) only the length is checked */
		assert.equal(checkContent(e, te.encode('HELLO\n'), null).length, 6);
	});

	test('a manifest file is lazy with its attributes; stat and directory reads load nothing', async () => {
		const f = fixture({ '/lib/x': 'x content\n', '/lib/sub/y': 'y\n' }, { '/lib/inimage': 'i\n' });
		let loads = 0;
		const img = await loadRootImage(f.img, { files: { manifest: f.manifest, load: (e) => { loads++; return f.contents.get(e.hash); } } });
		assert.equal(img.lazy, 2);
		const st = img.tree.stat('/lib/x');
		assert.deepEqual([st.length, st.mode, st.uid, st.gid, st.mtime], [10, 0o664, 'sys', 'sys', 100]);
		/* the directories keep the image's times */
		assert.equal(img.tree.stat('/lib').mtime, 50);
		const c = await client(img.tree);
		await c.walk(0, 1, ['lib']);
		await c.open(1, OREAD);
		const names = Client.dirs((await c.read(1, 0, 8192)).data).map((d) => `${d.name}:${d.length}`).sort();
		assert.deepEqual(names, ['inimage:2', 'sub:0', 'x:10']);
		assert.equal(loads, 0);
		assert.equal(await cat(c, '/lib/x'), 'x content\n');
		assert.equal(loads, 1);
	});
});

describe('the budget of fetched contents', () => {
	/** n files of size bytes each, all lazy and refetchable, in a tree with this budget */
	function lazyTree(n, size, budget) {
		const tree = new Tree({ uid: 'sys', gid: 'sys', budget });
		const calls = new Map();
		for (let i = 0; i < n; i++) {
			const b = new Uint8Array(size).fill(65 + i);
			tree.writeFile(`/f${i}`, () => { calls.set(i, (calls.get(i) ?? 0) + 1); return Promise.resolve(b); }, { length: size, refetch: true });
		}
		return { tree, calls };
	}

	test('the least recently used unopened contents go back to lazy; they load again', async () => {
		const { tree, calls } = lazyTree(6, 100, 250);
		const c = await client(tree);
		for (let i = 0; i < 6; i++) assert.equal(await cat(c, `/f${i}`), String.fromCharCode(65 + i).repeat(100));
		assert.ok(tree.lazyStats.bytes <= 250, `${tree.lazyStats.bytes} bytes kept`);
		assert.equal(tree.lazyStats.evictions, 4);
		assert.ok(tree.walk('/f0').lazy && tree.walk('/f3').lazy && !tree.walk('/f4').lazy && !tree.walk('/f5').lazy);
		/* stat still knows the length; reading again fetches again */
		assert.equal(tree.stat('/f0').length, 100);
		assert.equal(await cat(c, '/f0'), 'A'.repeat(100));
		assert.equal(calls.get(0), 2);
	});

	test('an open file is not dropped; a written one is the tree\'s own and is never dropped', async () => {
		const { tree } = lazyTree(6, 100, 150);
		const c = await client(tree);
		/* f0 held open */
		await c.walk(0, 1, ['f0']);
		await c.open(1, OREAD);
		/* f1 written: no longer the source's */
		await c.walk(0, 2, ['f1']);
		await c.open(2, ORDWR);
		await c.write(2, 0, te.encode('mine'));
		await c.clunk(2);
		for (let i = 2; i < 6; i++) await cat(c, `/f${i}`);
		assert.equal(tree.walk('/f0').lazy, null, 'the open file stayed');
		assert.equal(text((await c.read(1, 0, 4)).data), 'AAAA');
		const f1 = tree.walk('/f1');
		assert.equal(f1.lazy, null);
		assert.equal(f1.source, null);
		assert.equal(td.decode(f1.data.subarray(0, 6)), 'mineBB');
		assert.ok(tree.lazyStats.bytes <= 150 + 100, 'only the open file is over the budget');
		/* closed, f0 may go at the next load */
		await c.clunk(1);
		await cat(c, '/f2');
		assert.ok(tree.walk('/f0').lazy, 'dropped once closed');
		assert.equal(tree.walk('/f1').lazy, null);
	});

	test('a connection that goes away lets go of its open files', async () => {
		const { tree } = lazyTree(3, 100, 100);
		const srv = new Fs9p(tree, { permissive: true });
		const conn = srv.connection();
		const c = new Client(conn.request);
		await c.version(8192 + IOHDRSZ);
		await c.attach(0, 'glenda');
		await c.walk(0, 1, ['f0']);
		await c.open(1, OREAD);
		assert.equal(tree.walk('/f0').opens, 1);
		conn.close();
		assert.equal(tree.walk('/f0').opens, 0);
	});
});

/** a fetch over contents in a Map, by URL path; `down` makes it fail as a dead site does */
function fakeSite(contents, manifest) {
	const site = { down: false, requests: /** @type {string[]} */ ([]), corrupt: new Set() };
	site.fetch = async (url, init) => {
		const u = new URL(url);
		site.requests.push(u.pathname);
		if (site.down) throw new TypeError('fetch failed');
		if (u.pathname === `/build/${MANIFEST}`) return manifest === null ? new Response('not found', { status: 404 }) : new Response(manifest);
		const m = /\/build\/rootfiles\/[0-9a-f]{2}\/([0-9a-f]+)$/.exec(u.pathname);
		const b = m && contents.get(m[1]);
		if (!b) return new Response('not found', { status: 404 });
		if (site.corrupt.has(m[1])) { const x = b.slice(); x[0] ^= 1; return new Response(x); }
		return new Response(b);
	};
	return site;
}

describe('the site loader', () => {
	test('fetches by hash, checks, says once when it cannot and once when it can again; the file stays lazy', async () => {
		const f = fixture({ '/lib/a': 'aaa\n', '/lib/b': 'bbb\n', '/lib/c': 'ccc\n' });
		const site = fakeSite(f.contents, f.manifest);
		const lines = [];
		const sf = siteFiles('http://site.test/build/', { fetch: site.fetch, onLine: (l) => lines.push(l) });
		const img = await loadRootImage(f.img, { files: { manifest: f.manifest, load: sf.load } });
		const c = await client(img.tree);
		assert.equal(await cat(c, '/lib/a'), 'aaa\n');
		assert.match(site.requests.at(-1), new RegExp(`^/build/rootfiles/${f.entries[0].hash.slice(0, 2)}/${f.entries[0].hash}$`));
		site.down = true;
		await assert.rejects(cat(c, '/lib/b'), (e) => e instanceof P9Error && /cannot fetch it from the site: fetch failed/.test(e.message));
		await assert.rejects(cat(c, '/lib/c'), P9Error);
		assert.deepEqual(lines, ['9back: cannot fetch /lib/b from the site (fetch failed)']);
		assert.ok(img.tree.walk('/lib/b').lazy, 'still lazy');
		site.down = false;
		assert.equal(await cat(c, '/lib/b'), 'bbb\n');
		assert.deepEqual(lines.slice(1), ['9back: files are fetched from the site again']);
		/* a wrong content is an error, never the file */
		site.corrupt.add(f.entries[2].hash);
		await assert.rejects(cat(c, '/lib/c'), (e) => /not the one listed/.test(e.message));
		assert.ok(img.tree.walk('/lib/c').lazy);
		site.corrupt.clear();
		assert.equal(await cat(c, '/lib/c'), 'ccc\n');
	});

	test('without crypto.subtle only the length is checked; an HTTP error or a short file is an error', async () => {
		const f = fixture({ '/x': 'xxxx' });
		const site = fakeSite(f.contents, f.manifest);
		const sf = siteFiles('http://site.test/build/', { fetch: site.fetch, digest: null });
		site.corrupt.add(f.entries[0].hash);
		assert.equal(td.decode(await sf.load(f.entries[0])), 'yxxx');
		const missing = entry('/y', te.encode('not on the site'));
		await assert.rejects(sf.load(missing), /HTTP 404/);
		await assert.rejects(sf.load({ ...f.entries[0], length: 9 }), /it has 4 bytes, not 9/);
	});

	test('a fetch that receives nothing fails after the idle time, it does not hang', async () => {
		const e = entry('/slow', te.encode('z'));
		const never = (url, init) => new Promise((_, rej) => init.signal.addEventListener('abort', () => rej(init.signal.reason)));
		const sf = siteFiles('http://site.test/build/', { fetch: never, idle: 200 });
		const t0 = Date.now();
		await assert.rejects(sf.load(e), /no answer for 0.2 s/);
		assert.ok(Date.now() - t0 < 2000);
		/* headers, then a body that stalls */
		const stall = async () => new Response(new ReadableStream({ start(c) { c.enqueue(new Uint8Array(0)); } }));
		await assert.rejects(siteFiles('http://site.test/build/', { fetch: stall, idle: 200 }).load(e), /no data for 0.2 s/);
	});

	test('a site without a manifest: why, for the console line', async () => {
		const site = fakeSite(new Map(), null);
		const r = await fetchManifest('http://site.test/build/', { fetch: site.fetch });
		assert.match(/** @type {any} */ (r).missing, /the site has no list of the root's other files \(build\/root\.files\.txt\)/);
		site.down = true;
		assert.match(/** @type {any} */ (await fetchManifest('http://site.test/build/', { fetch: site.fetch })).missing, /could not be fetched \(fetch failed\)/);
		const ok = await fetchManifest('http://site.test/build/', { fetch: fakeSite(new Map(), 'm').fetch });
		assert.deepEqual(ok, { manifest: 'm' });
	});
});

describe('persistence over lazy files', () => {
	const FILES = { '/lib/a': 'image a\n', '/lib/b': 'image b\n', '/lib/c': 'image c\n', '/lib/d': 'image d\n', '/lib/sub/e': 'e\n' };

	/** the tree a first node loads: the image and its manifest; loads counted */
	async function open(f, store, o = {}) {
		const loads = [];
		const img = await loadRootImage(f.img, { files: { manifest: f.manifest, load: (e) => { loads.push(e.path); if (o.fail?.()) throw new Error('site down'); return f.contents.get(e.hash); } } });
		const lines = [];
		const st = await openState(img.tree, store, { delay: 10, onLine: (l) => lines.push(l) });
		return { tree: img.tree, st, loads, lines, c: await client(img.tree) };
	}

	test('loading writes no record; a change saves the whole file; a removal is a tombstone; a resume brings them back', async () => {
		const f = fixture(FILES);
		const store = new MemoryStore();
		const a = await open(f, store);
		/* read a, b: loads, no records */
		assert.equal(await cat(a.c, '/lib/a'), 'image a\n');
		assert.equal(await cat(a.c, '/lib/b'), 'image b\n');
		await a.st.flush();
		assert.equal(store.records.size, 0);
		/* chmod c (not loaded): its record is the whole file, loaded for it */
		const n = a.tree.walk('/lib/c');
		n.mode = 0o600;
		n.vers++;
		a.tree._emit('wstat', n);
		/* append to d through 9P; remove b */
		await a.c.walk(0, 50, ['lib', 'd']);
		await a.c.open(50, ORDWR);
		await a.c.write(50, 8, te.encode('more\n'));
		await a.c.clunk(50);
		a.tree._remove(a.tree.walk('/lib/b'));
		/* a rename of the directory: sub/e is saved whole under its new name */
		a.tree._rename(a.tree.walk('/lib/sub'), 'sub2');
		a.tree._emit('wstat', a.tree.walk('/lib/sub2'), '/lib/sub');
		await a.st.flush();
		const recs = Object.fromEntries([...store.records.values()].map((r) => [r.path, r]));
		assert.equal(td.decode(recs['/lib/c'].data), 'image c\n');
		assert.equal(recs['/lib/c'].mode, 0o600);
		assert.equal(td.decode(recs['/lib/d'].data), 'image d\nmore\n');
		assert.equal(recs['/lib/b'].kind, 'gone');
		assert.equal(td.decode(recs['/lib/sub2/e'].data), 'e\n');
		assert.equal(recs['/lib/sub'].kind, 'gone');
		assert.ok(!recs['/lib/a'], 'a read file has no record');
		assert.equal(a.loads.filter((p) => p === '/lib/a').length, 1);

		/* resume on a rebuilt image: a changed, d changed; the record of d wins, a shows the new version */
		const f2 = fixture({ ...FILES, '/lib/a': 'new image a\n', '/lib/d': 'new image d\n' });
		const b = await open(f2, store);
		assert.equal(await cat(b.c, '/lib/a'), 'new image a\n');
		assert.equal(await cat(b.c, '/lib/d'), 'image d\nmore\n');
		assert.equal(await cat(b.c, '/lib/c'), 'image c\n');
		assert.equal(b.tree.walk('/lib/c').mode, 0o600);
		assert.equal(b.tree.walk('/lib/b'), null);
		assert.equal(b.tree.walk('/lib/sub'), null);
		assert.equal(await cat(b.c, '/lib/sub2/e'), 'e\n');
		/* a written-back file is the grid's own: never dropped, and a flush writes nothing new */
		assert.equal(b.tree.walk('/lib/d').source, null);
		const commits = store.commits;
		await b.st.flush();
		assert.equal(store.commits, commits);
		/* a rebuilt image leaves the records' contents loaded from the store, not fetched */
		assert.ok(!b.loads.includes('/lib/d') && !b.loads.includes('/lib/c'));
	});

	test('a change to a lazy file while the site is down is saved once it can be fetched; nothing crashes', async () => {
		const f = fixture(FILES);
		const store = new MemoryStore();
		let down = true;
		const a = await open(f, store, { fail: () => down });
		const n = a.tree.walk('/lib/a');
		n.mode = 0o640;
		n.vers++;
		a.tree._emit('wstat', n);
		await a.st.flush();
		assert.equal(store.records.size, 0);
		assert.equal(a.st.pending, 1, 'still to be saved');
		down = false;
		await a.st.flush();
		assert.equal(store.records.get('/lib/a')?.mode, 0o640);
		assert.equal(td.decode(store.records.get('/lib/a').data), 'image a\n');
		await a.st.close();
	});

	test("the export is the grid's own files only: nothing of the image is fetched for it", async () => {
		const f = fixture(FILES, { '/adm/users': 'u\n', '/lib/inimage': 'in image\n' });
		const loads = [];
		const img = await loadRootImage(f.img, { files: { manifest: f.manifest, load: (e) => { loads.push(e.path); return f.contents.get(e.hash); } } });
		const base = baseline(img.tree);
		const c = await client(img.tree);
		await cat(c, '/lib/a');
		img.tree.writeFile('/usr/glenda/new', 'mine\n', { uid: 'glenda', gid: 'glenda' });
		const n = img.tree.walk('/lib/c');
		n.mode = 0o600;
		img.tree._remove(img.tree.walk('/lib/b'));
		const before = loads.length;
		const own = await ownFiles(img.tree, base);
		/* /lib is in it too: a removal changed its time */
		assert.deepEqual(own.entries.map((e) => `${e.type} ${e.name}`), ['dir lib', 'file lib/c', 'dir usr', 'dir usr/glenda', 'file usr/glenda/new']);
		assert.deepEqual(own.gone, ['/lib/b']);
		assert.equal(own.files, 2);
		/* only the changed lazy file was loaded */
		assert.deepEqual(loads.slice(before), ['/lib/c']);
	});
});

describe('the hub serves the content directory', () => {
	test('immutable, compressed whatever the name, ranges, 304; the encodings cache is bounded; the event loop stays free', async (t) => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), '9back-rootfiles-'));
		t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
		for (const d of ['web', 'host', 'build']) fs.mkdirSync(path.join(dir, d), { recursive: true });
		const files = [];
		/* hex digits of a pseudo-random sequence: about half compressible, so the encodings add up */
		let seed = 1;
		const rnd = (n) => Array.from({ length: n }, () => ((seed = (seed * 1103515245 + 12345) >>> 0) >>> 20).toString(16)).join('');
		for (let i = 0; i < 300; i++) {
			const b = te.encode(`file ${i}\n` + rnd(1500 + i));
			const h = hash(b);
			fs.mkdirSync(path.join(dir, 'build', 'rootfiles', h.slice(0, 2)), { recursive: true });
			fs.writeFileSync(path.join(dir, 'build', 'rootfiles', h.slice(0, 2), h), b);
			files.push({ h, b });
		}
		fs.writeFileSync(path.join(dir, 'build', 'root.files.txt'), 'm\n');
		const hub = createHub({ root: dir, maxCache: 64 << 10 });
		const { port } = await hub.listen(0, '127.0.0.1');
		/* a browser's few connections at a time, not 300 connects at once */
		const agent = new http.Agent({ keepAlive: true, maxSockets: 16 });
		t.after(() => { agent.destroy(); return hub.close(); });
		/** @returns {Promise<{ status: number, headers: http.IncomingHttpHeaders, body: Buffer }>} */
		const get = (p, headers = {}) => new Promise((res, rej) => {
			http.get({ host: '127.0.0.1', port, path: p, headers, agent }, (r) => {
				const parts = [];
				r.on('data', (d) => parts.push(d));
				r.on('end', () => res({ status: r.statusCode ?? 0, headers: r.headers, body: Buffer.concat(parts) }));
			}).on('error', rej);
		});
		const url = (h) => `/build/rootfiles/${h.slice(0, 2)}/${h}`;
		const { h, b } = files[0];
		const r = await get(url(h), { 'Accept-Encoding': 'br, gzip' });
		assert.equal(r.status, 200);
		assert.equal(r.headers['cache-control'], IMMUTABLE);
		assert.equal(r.headers['content-encoding'], 'br');
		assert.equal(r.headers['x-decoded-length'], String(b.length));
		assert.ok(zlib.brotliDecompressSync(r.body).equals(Buffer.from(b)));
		const g = await get(url(h), { 'Accept-Encoding': 'gzip' });
		assert.equal(g.headers['content-encoding'], 'gzip');
		assert.ok(zlib.gunzipSync(g.body).equals(Buffer.from(b)));
		const nm = await get(url(h), { 'If-None-Match': String(r.headers.etag) });
		assert.equal(nm.status, 304);
		assert.equal(nm.headers['cache-control'], IMMUTABLE);
		const rg = await get(url(h), { Range: 'bytes=5-9' });
		assert.equal(rg.status, 206);
		assert.equal(rg.body.toString(), td.decode(b.subarray(5, 10)));
		/* the rest of the site still revalidates */
		assert.equal((await get('/build/root.files.txt')).headers['cache-control'], 'no-cache');

		/* many at once: the event loop answers on time meanwhile, and the cache stays within its bound */
		let late = 0, ticking = true;
		const tick = (async () => {
			while (ticking) {
				const t0 = performance.now();
				await sleep(5);
				late = Math.max(late, performance.now() - t0 - 5);
			}
		})();
		let all;
		try {
			all = await Promise.all(files.map(({ h }) => get(url(h), { 'Accept-Encoding': 'br' })));
		} finally {
			ticking = false;
			await tick;
		}
		for (let i = 0; i < files.length; i++) assert.ok(zlib.brotliDecompressSync(all[i].body).equals(Buffer.from(files[i].b)), `file ${i}`);
		assert.ok(late < 200, `the event loop was ${late.toFixed(0)} ms late`);
		assert.ok(hub.stats.encodedBytes <= 64 << 10, `${hub.stats.encodedBytes} bytes of encodings kept`);
		assert.ok(hub.stats.encodedBytes > 32 << 10, 'the cache was filled');
		/* a dropped encoding is made again */
		const again = await get(url(files[0].h), { 'Accept-Encoding': 'br' });
		assert.ok(zlib.brotliDecompressSync(again.body).equals(Buffer.from(files[0].b)));
		console.log(`# 300 contents compressed at once: event loop at most ${late.toFixed(0)} ms late; ${hub.stats.encodedBytes} bytes of encodings kept`);
		/* precompress leaves the content directory alone */
		const before = hub.stats.compressions.br;
		await hub.precompress();
		assert.ok(hub.stats.compressions.br - before <= 1, 'only root.files.txt');
	});
});

describe('the base image and its manifest are the full root', () => {
	const image = path.join(ROOT, 'build', 'root.tar.gz');
	const files = fs.existsSync(image) ? diskFiles(image) : null;
	const seed = fs.existsSync(seedPath()) ? seedPath() : null;
	test('path by path: type, mode, owners, mtime, length and contents', { skip: !files ? 'no build/root.files.txt (node tools/mkseedroot.mjs)' : !seed ? 'no seed' : false }, async () => {
		const { mkseedroot } = await import('../tools/mkseedroot.mjs');
		const full = new Tree({ uid: 'sys', gid: 'sys' });
		loadTar(full, mkseedroot({ full: true }).tar);
		const img = await loadRootImage(new Uint8Array(fs.readFileSync(image)), { files: /** @type {any} */ (files), budget: 1 << 30 });
		const got = img.tree;
		let n = 0, lazy = 0;
		const walk = async (a, p) => {
			const b = got.walk(p);
			assert.ok(b, `${p} missing`);
			const attrs = (x) => ({ dir: x.isDir, mode: x.mode, uid: x.uid, gid: x.gid, muid: x.muid, mtime: x.mtime });
			if (p !== '/') assert.deepEqual(attrs(b), attrs(a), p);
			n++;
			if (a.isDir) {
				assert.deepEqual([...b.children.keys()].sort(), [...a.children.keys()].sort(), p);
				for (const c of a.children.values()) await walk(c, p === '/' ? '/' + c.name : p + '/' + c.name);
				return;
			}
			if (b.lazy) lazy++;
			assert.equal(b.length, a.length, p);
			const want = a.data.subarray(0, a.length), have = await got.readFile(p);
			assert.ok(Buffer.from(have).equals(Buffer.from(want)), `${p}: contents differ`);
		};
		await walk(full.root, '/');
		console.log(`# ${n} paths the same, ${lazy} of them from the manifest`);
		assert.ok(lazy > 5000);
	});
});
