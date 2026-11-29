// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import net from 'node:net';

import { createHub, MIME, BAD_PORTS } from '../server/hub.mjs';
import { openEther, macToString } from '../host/ether.mjs';
import { rawConnect, closeCode } from './helpers/wsraw.mjs';

/* a site root: web/, host/, build/, plus things that must never be served */
const root = mkdtempSync(join(tmpdir(), '9tab-hub-'));
mkdirSync(join(root, 'web', 'sub'), { recursive: true });
mkdirSync(join(root, 'host'));
mkdirSync(join(root, 'build'));
writeFileSync(join(root, 'web', 'index.html'), '<!doctype html>index');
writeFileSync(join(root, 'web', 'sub', 'index.html'), 'sub index');
writeFileSync(join(root, 'web', '.secret'), 'dotfile');
writeFileSync(join(root, 'host', 'mod.mjs'), 'export const x = 1;\n');
writeFileSync(join(root, 'build', '9tab.wasm'), new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 9, 9]));
writeFileSync(join(root, 'secret.txt'), 'outside the mounts');
test.after(() => rmSync(root, { recursive: true, force: true }));

/** A hub on an ephemeral port, closed when the test ends (also on failure). */
async function startHub(t, opts = {}, port = 0) {
	const hub = createHub({ root, ...opts });
	t.after(() => hub.close());
	const { port: p } = await hub.listen(port, '127.0.0.1');
	return { hub, port: p, base: `http://127.0.0.1:${p}` };
}

const mac = (n) => new Uint8Array([2, 0, 0, 0, 0, n]);
const BCAST = new Uint8Array(6).fill(0xff);
function frame(dst, src, kind, seq = 0, len = 60) {
	const f = new Uint8Array(len);
	f.set(dst, 0);
	f.set(src, 6);
	f[12] = 0x08;
	f[14] = kind;
	f[15] = seq;
	return f;
}

/** Poll for a condition; the deadline is generous because test machines are often loaded. */
function until(cond, ms = 10000) {
	return new Promise((resolve, reject) => {
		const t0 = Date.now();
		const tick = () => {
			if (cond()) return resolve();
			if (Date.now() - t0 > ms) return reject(new Error('timed out'));
			setTimeout(tick, 2);
		};
		tick();
	});
}

/** A ws port that records its frames, closed when the test ends. */
async function port(t, base, grid, n, hello = {}) {
	const p = openEther({ transport: 'ws', url: base, grid, mac: mac(n), hello: { name: 'n' + n, role: 'term', ...hello }, backoff: { min: 50, max: 200 } });
	t.after(() => p.close());
	p.got = [];
	p.onframe = (f) => p.got.push(f);
	await until(() => p.state === 'open');
	return p;
}

/** A raw WebSocket client, closed when the test ends. */
async function raw(t, ...args) {
	const x = await rawConnect(...args);
	t.after(() => x.end());
	return x;
}

test('handshake, hello, peers and /api/grid with Node\'s WebSocket client', async (t) => {
	const { hub, base } = await startHub(t);
	try {
		const ws = new WebSocket(base.replace('http', 'ws') + '/ether/g1');
		t.after(() => ws.close());
		const msgs = [];
		ws.onmessage = (e) => msgs.push(JSON.parse(e.data));
		await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
		await until(() => msgs.length === 1);
		assert.equal(msgs[0].t, 'peers');
		assert.equal(msgs[0].peers.length, 1);
		assert.equal(msgs[0].peers[0].mac, '');
		ws.send(JSON.stringify({ t: 'hello', mac: '02:00:00:00:00:07', name: 'phone', role: 'term', device: { ua: 'x', screen: [390, 844] } }));
		await until(() => msgs.length === 2);
		const me = msgs[1].peers[0];
		assert.deepEqual({ ...me, id: undefined, since: undefined },
			{ id: undefined, since: undefined, mac: '02:00:00:00:00:07', name: 'phone', role: 'term', device: { ua: 'x', screen: [390, 844] }, boot: '' });
		assert.match(me.id, /^[0-9a-f]{12}$/);
		/* an unchanged hello does not republish */
		ws.send(JSON.stringify({ t: 'hello', mac: '02:00:00:00:00:07', name: 'phone' }));
		const b = await port(t, base, 'g1', 8, { name: 'laptop', role: 'cpu' });
		/* wait for the list that carries b's hello, on both sockets */
		await until(() => msgs.at(-1).peers[1]?.role === 'cpu' && b.peers[1]?.role === 'cpu');
		assert.equal(msgs.length, 4, 'join and hello of b: two lists, the unchanged hello none');
		assert.deepEqual(msgs[3].peers.map((x) => x.name), ['phone', 'laptop']);
		assert.deepEqual(b.peers.map((x) => x.role), ['term', 'cpu']);
		const api = await (await fetch(base + '/api/grid/g1')).json();
		assert.deepEqual(api, { grid: 'g1', peers: msgs[3].peers });
		assert.deepEqual(await (await fetch(base + '/api/grid/nobody')).json(), { grid: 'nobody', peers: [] });
		assert.equal((await fetch(base + '/api/grid/bad%20id')).status, 400);
		/* setHello republishes; bye removes at once */
		b.setHello({ name: 'renamed' });
		await until(() => msgs.at(-1).peers[1]?.name === 'renamed');
		ws.send('{"t":"bye"}');
		await until(() => b.peers.length === 1);
		b.close();
	} finally {
		await hub.close();
	}
});

test('switching: learned unicast, flooding, broadcast, no echo', async (t) => {
	const { hub, base } = await startHub(t);
	try {
		const [a, b, c] = [await port(t, base, 'sw', 1), await port(t, base, 'sw', 2), await port(t, base, 'sw', 3)];
		const marker = async (from, k) => {
			from.send(frame(BCAST, from.mac, 0xee, k));
			const others = [a, b, c].filter((p) => p !== from);
			await until(() => others.every((p) => p.got.some((f) => f[14] === 0xee && f[15] === k)));
		};
		const kinds = (p) => p.got.filter((f) => f[14] !== 0xee).map((f) => f[14]);
		/* b's MAC is unknown to the switch until b sends: flooded */
		a.send(frame(b.mac, a.mac, 1));
		await marker(a, 1);
		assert.deepEqual(kinds(b), [1]);
		assert.deepEqual(kinds(c), [1]);
		/* once b and c have sent, the switch knows them: unicast reaches only b */
		await marker(b, 10);
		await marker(c, 11);
		a.got.length = b.got.length = c.got.length = 0;
		a.send(frame(b.mac, a.mac, 2));
		await marker(a, 2);
		assert.deepEqual(kinds(b), [2]);
		assert.deepEqual(kinds(c), []);
		assert.deepEqual(kinds(a), []);
		/* broadcast and multicast flood, never back to the sender */
		c.send(frame(BCAST, c.mac, 3));
		c.send(frame(new Uint8Array([0x01, 0, 0x5e, 0, 0, 1]), c.mac, 4));
		await marker(c, 3);
		assert.deepEqual(kinds(a), [3, 4]);
		assert.deepEqual(kinds(b), [2, 3, 4]);
		assert.deepEqual(kinds(c), []);
		/* to its own MAC: dropped, not echoed */
		a.send(frame(a.mac, a.mac, 5));
		await marker(a, 4);
		assert.ok(!a.got.some((f) => f[14] === 5));
		assert.equal(hub.grids.get('sw').stats.dropEcho, 1);
		/* a learned MAC ages out and is flooded again */
		const g = hub.grids.get('sw');
		g.fdb.get(g.fdb.keys().next().value).seen = -1e12;
		hub.tick();
		assert.ok(g.fdb.size < 3);
		for (const p of [a, b, c]) p.close();
	} finally {
		await hub.close();
	}
});

test('MAC ownership: frames from a MAC another socket uses are dropped', async (t) => {
	const { hub, base, port: pnum } = await startHub(t, { maxMacsPerSocket: 2 });
	try {
		const a = await port(t, base, 'own', 1), b = await port(t, base, 'own', 2);
		a.send(frame(BCAST, a.mac, 1));
		await until(() => b.got.length === 1);
		/* a raw socket claiming a's MAC */
		const x = await raw(t, pnum, '/ether/own');
		x.send(2, frame(BCAST, a.mac, 2));
		x.send(2, frame(BCAST, mac(9), 3));		/* its own MAC: fine */
		await until(() => b.got.length === 2);
		assert.equal(b.got[1][14], 3);
		const st = hub.grids.get('own').stats;
		assert.equal(st.dropSpoof, 1);
		/* a group address as source, and more MACs than allowed */
		x.send(2, frame(BCAST, new Uint8Array([3, 0, 0, 0, 0, 1]), 4));
		x.send(2, frame(BCAST, mac(10), 5));		/* second MAC: allowed */
		x.send(2, frame(BCAST, mac(11), 6));		/* third: refused */
		x.send(2, frame(BCAST, mac(9), 7));
		await until(() => b.got.some((f) => f[14] === 7));
		assert.deepEqual(b.got.map((f) => f[14]), [1, 3, 5, 7]);
		assert.equal(st.dropSpoof, 3);
		/* a hello cannot take an owned MAC either */
		x.send(1, Buffer.from(JSON.stringify({ t: 'hello', mac: macToString(a.mac), name: 'evil' })));
		await until(() => b.peers.some((p) => p.name === 'evil'));
		assert.equal(b.peers.find((p) => p.name === 'evil').mac, '');
		/* ownership ends with the socket */
		a.close();
		await until(() => b.peers.length === 2);
		const y = await raw(t, pnum, '/ether/own');
		y.send(2, frame(BCAST, a.mac, 8));
		await until(() => b.got.some((f) => f[14] === 8));
		x.end();
		y.end();
		b.close();
	} finally {
		await hub.close();
	}
});

test('size limits: frames outside 14..1514 dropped, oversized messages close the socket', async (t) => {
	const { hub, base, port: pnum } = await startHub(t, { maxMessage: 4096 });
	try {
		const b = await port(t, base, 'sz', 2);
		const x = await raw(t, pnum, '/ether/sz');
		x.send(2, new Uint8Array(13));
		x.send(2, frame(BCAST, mac(5), 1, 0, 1515));
		x.send(2, frame(BCAST, mac(5), 2, 0, 1514));
		x.send(2, frame(BCAST, mac(5), 3, 0, 14));
		await until(() => b.got.length === 2);
		assert.deepEqual(b.got.map((f) => f.length), [1514, 14]);
		assert.equal(hub.grids.get('sz').stats.dropSize, 2);
		x.send(2, new Uint8Array(5000));
		const f = await x.waitFrame((f) => f.op === 8);
		assert.equal(closeCode(f), 1009);
		await x.whenClosed;
		/* a 64-bit length with high bits set */
		const y = await raw(t, pnum, '/ether/sz');
		y.send(2, new Uint8Array(0), { len64: true, lenOverride: 2 ** 33 });
		assert.equal(closeCode(await y.waitFrame((f) => f.op === 8)), 1009);
		b.close();
	} finally {
		await hub.close();
	}
});

test('RFC 6455 details: masking, fragmentation, ping/pong, control frames, UTF-8, close', async (t) => {
	const { hub, base, port: pnum } = await startHub(t);
	try {
		const b = await port(t, base, 'rfc', 2);
		const x = await raw(t, pnum, '/ether/rfc');
		/* a frame in three fragments with a ping between them */
		const f = frame(BCAST, mac(7), 1, 9, 200);
		x.send(2, f.subarray(0, 50), { fin: false });
		x.send(9, Buffer.from('hi'));
		x.send(0, f.subarray(50, 120), { fin: false });
		x.send(0, f.subarray(120));
		const pong = await x.waitFrame((fr) => fr.op === 10);
		assert.equal(pong.payload.toString(), 'hi');
		await until(() => b.got.length === 1);
		assert.deepEqual(b.got[0], f);
		/* a 16-bit length text message (fragmented hello) */
		const hello = JSON.stringify({ t: 'hello', name: 'x'.repeat(40), device: { pad: 'y'.repeat(200) } });
		x.send(1, Buffer.from(hello.slice(0, 100)), { fin: false });
		x.send(0, Buffer.from(hello.slice(100)));
		await until(() => b.peers.some((p) => p.name === 'x'.repeat(40)));
		/* continuation without a start */
		const y = await raw(t, pnum, '/ether/rfc');
		y.send(0, Buffer.from('x'));
		assert.equal(closeCode(await y.waitFrame((fr) => fr.op === 8)), 1002);
		/* unmasked client frame */
		const z = await raw(t, pnum, '/ether/rfc');
		z.send(2, frame(BCAST, mac(8), 1), { mask: false });
		assert.equal(closeCode(await z.waitFrame((fr) => fr.op === 8)), 1002);
		/* fragmented control frame, and an oversized one */
		const w = await raw(t, pnum, '/ether/rfc');
		w.send(9, Buffer.from('p'), { fin: false });
		assert.equal(closeCode(await w.waitFrame((fr) => fr.op === 8)), 1002);
		const v = await raw(t, pnum, '/ether/rfc');
		v.send(9, Buffer.alloc(126));
		assert.equal(closeCode(await v.waitFrame((fr) => fr.op === 8)), 1002);
		/* invalid UTF-8 text */
		const u = await raw(t, pnum, '/ether/rfc');
		u.send(1, Buffer.from([0x7b, 0xff, 0x7d]));
		assert.equal(closeCode(await u.waitFrame((fr) => fr.op === 8)), 1007);
		/* reserved bits, unknown opcode */
		const rsv = await raw(t, pnum, '/ether/rfc');
		rsv.sock.write(Buffer.from([0xc2, 0x80, 0, 0, 0, 0]));
		assert.equal(closeCode(await rsv.waitFrame((fr) => fr.op === 8)), 1002);
		const s = await raw(t, pnum, '/ether/rfc');
		s.send(3, Buffer.alloc(1));
		assert.equal(closeCode(await s.waitFrame((fr) => fr.op === 8)), 1002);
		/* a clean close is echoed */
		x.send(8, Buffer.from([0x0f, 0xa0]));		/* 4000 */
		assert.equal(closeCode(await x.waitFrame((fr) => fr.op === 8)), 4000);
		await x.whenClosed;
		await until(() => b.peers.length === 1);
		assert.ok(hub.stats.protocolErrors >= 7);
		b.close();
	} finally {
		await hub.close();
	}
});

test('handshake rejections and connection limits', async (t) => {
	const { hub, base, port: pnum } = await startHub(t, { maxSocketsPerGrid: 2, maxSocketsPerAddr: 3 });
	try {
		await assert.rejects(rawConnect(pnum, '/ether/bad%20id'), /400/);
		await assert.rejects(rawConnect(pnum, '/ether/a/b'), /404/);
		await assert.rejects(rawConnect(pnum, '/elsewhere'), /404/);
		/* version 8 */
		const r = await new Promise((res) => {
			const s = net.connect(pnum, '127.0.0.1');
			let d = '';
			s.on('data', (c) => { d += c; });
			s.on('close', () => res(d));
			s.write('GET /ether/g HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: AAAAAAAAAAAAAAAAAAAAAA==\r\nSec-WebSocket-Version: 8\r\n\r\n');
		});
		assert.match(r, /^HTTP\/1.1 426/);
		assert.match(r, /Sec-WebSocket-Version: 13/);
		const a = await raw(t, pnum, '/ether/lim');
		const b = await raw(t, pnum, '/ether/lim');
		/* a refused connection is accepted and closed at once with a code and a reason the node can show */
		const refused = async (path) => {
			const x = await raw(t, pnum, path);
			const f = await x.waitFrame((fr) => fr.op === 8);
			await x.whenClosed;
			return { code: closeCode(f), reason: f.payload.subarray(2).toString() };
		};
		assert.deepEqual(await refused('/ether/lim'), { code: 4001, reason: 'this grid is full (2 nodes)' });
		const c = await raw(t, pnum, '/ether/other');
		assert.deepEqual(await refused('/ether/third'), { code: 4002, reason: 'too many connections from this address (3)' });
		assert.equal(hub.stats.rejected, 6, "four handshakes refused before the upgrade, two after");
		c.end();
		await c.whenClosed;
		await until(() => (hub.grids.get('other')?.conns.size ?? 0) === 0);
		const d = await raw(t, pnum, '/ether/third');
		/* a plain GET of the endpoint */
		assert.equal((await fetch(base + '/ether/lim')).status, 426);
		for (const x of [a, b, d]) x.end();
	} finally {
		await hub.close();
	}
});

test('pings at the interval', async (t) => {
	const { port: pnum } = await startHub(t, { pingInterval: 30 });
	const x = await raw(t, pnum, '/ether/ping0', { autoPong: false });
	assert.equal((await x.waitFrame((f) => f.op === 9)).payload.length, 0);
	assert.equal((await x.waitFrame((f) => f.op === 9)).payload.length, 0);
});

test('a silent socket is dropped, one answering pings stays; idle grids are collected (fake clock)', async (t) => {
	let now = 1e6;
	const { hub, base, port: pnum } = await startHub(t, { pingInterval: 1e9, pingTimeout: 15000, gridIdle: 60000, now: () => now });
	const live = await port(t, base, 'ping', 1);
	const mute = await raw(t, pnum, '/ether/ping', { autoPong: false });
	await until(() => hub.grids.get('ping')?.conns.size === 2);
	const findLive = () => [...hub.grids.get('ping').conns].find((c) => c.mac === macToString(live.mac));
	await until(() => findLive());			/* its hello has arrived */
	const liveConn = findLive();
	now += 10000;
	hub.tick();					/* both pinged, both still within 15 s */
	await mute.waitFrame((f) => f.op === 9);
	await until(() => liveConn.lastSeen === now);	/* the live port's pong arrived */
	now += 10000;					/* mute silent for 20 s, live for 10 s */
	hub.tick();
	await mute.whenClosed;
	await until(() => hub.grids.get('ping').conns.size === 1 && live.peers.length === 1);
	assert.equal(live.state, 'open', 'a client that answers pings stays');
	live.close();
	await until(() => hub.grids.get('ping').conns.size === 0);
	hub.tick();
	assert.ok(hub.grids.has('ping'), 'kept while idle for less than gridIdle');
	now += 60000;
	hub.tick();
	assert.ok(!hub.grids.has('ping'), 'collected');
});

test('a port reconnects with backoff after the hub restarts on the same port', async (t) => {
	let { hub, base, port: pnum } = await startHub(t);
	const states = [];
	const p = await port(t, base, 're', 1, { name: 'survivor' });
	p.onstate = (s) => states.push(s);
	await hub.close();
	await until(() => p.state === 'connecting');
	assert.deepEqual(p.peers, []);
	assert.equal(p.send(frame(BCAST, p.mac, 1)), false);
	assert.equal(p.stats.txNotConnected, 1);
	await new Promise((r) => setTimeout(r, 150));		/* a few failed attempts */
	({ hub } = await startHub(t, {}, pnum));
	try {
		await until(() => p.state === 'open');
		/*
		 * The hub publishes the list once when the socket joins (no hello
		 * yet, mac '') and again when the re-sent hello arrives: wait for
		 * the second one rather than for the first list to appear.
		 */
		await until(() => p.peers.length === 1 && p.peers[0].name === 'survivor');
		assert.equal(p.peers[0].mac, macToString(p.mac));
		assert.equal(states[0], 'connecting');
		assert.equal(states.at(-1), 'open');
		/* reconnect() while open is a no-op; close sends bye and ends in 'closed' */
		p.reconnect();
		const q = await port(t, base, 're', 2);
		await until(() => q.peers.length === 2);
		p.close();
		assert.equal(p.state, 'closed');
		await until(() => q.peers.length === 1);
		q.close();
	} finally {
		await hub.close();
	}
});

test('two grids are isolated', async (t) => {
	const { hub, base } = await startHub(t);
	try {
		const a1 = await port(t, base, 'one', 1), b1 = await port(t, base, 'one', 2);
		const a2 = await port(t, base, 'two', 1), b2 = await port(t, base, 'two', 3);	/* same MAC in another grid is fine */
		a1.send(frame(BCAST, a1.mac, 1));
		a2.send(frame(BCAST, a2.mac, 2));
		await until(() => b1.got.length === 1 && b2.got.length === 1);
		await new Promise((r) => setTimeout(r, 30));
		assert.equal(b1.got[0][14], 1);
		assert.equal(b2.got[0][14], 2);
		assert.equal(b1.got.length + b2.got.length, 2);
		assert.deepEqual(a1.peers.map((p) => p.mac), [macToString(a1.mac), macToString(b1.mac)]);
		assert.deepEqual(a2.peers.map((p) => p.mac), [macToString(a2.mac), macToString(b2.mac)]);
		for (const p of [a1, b1, a2, b2]) p.close();
	} finally {
		await hub.close();
	}
});

test('static files: MIME, Range, ETag, HEAD, traversal and dotfiles, /join', async (t) => {
	const { hub, base } = await startHub(t);
	try {
		let r = await fetch(base + '/');
		assert.equal(r.status, 200);
		assert.equal(r.headers.get('content-type'), 'text/html; charset=utf-8');
		assert.equal(r.headers.get('cache-control'), 'no-cache');
		assert.equal(r.headers.get('cross-origin-opener-policy'), 'same-origin');
		assert.equal(await r.text(), '<!doctype html>index');
		assert.equal(await (await fetch(base + '/sub/')).text(), 'sub index');
		r = await fetch(base + '/host/mod.mjs');
		assert.equal(r.headers.get('content-type'), 'text/javascript; charset=utf-8');
		r = await fetch(base + '/build/9tab.wasm');
		assert.equal(r.headers.get('content-type'), 'application/wasm');
		assert.equal(r.headers.get('accept-ranges'), 'bytes');
		const etag = r.headers.get('etag');
		assert.equal((await r.arrayBuffer()).byteLength, 10);
		assert.equal(MIME['.mjs'], 'text/javascript; charset=utf-8');

		/* ranges */
		r = await fetch(base + '/build/9tab.wasm', { headers: { Range: 'bytes=1-3' } });
		assert.equal(r.status, 206);
		assert.equal(r.headers.get('content-range'), 'bytes 1-3/10');
		assert.deepEqual([...new Uint8Array(await r.arrayBuffer())], [0x61, 0x73, 0x6d]);
		r = await fetch(base + '/build/9tab.wasm', { headers: { Range: 'bytes=-2' } });
		assert.deepEqual([...new Uint8Array(await r.arrayBuffer())], [9, 9]);
		r = await fetch(base + '/build/9tab.wasm', { headers: { Range: 'bytes=8-' } });
		assert.equal(r.headers.get('content-range'), 'bytes 8-9/10');
		r = await fetch(base + '/build/9tab.wasm', { headers: { Range: 'bytes=5-100' } });
		assert.equal(r.headers.get('content-range'), 'bytes 5-9/10');
		r = await fetch(base + '/build/9tab.wasm', { headers: { Range: 'bytes=10-' } });
		assert.equal(r.status, 416);
		assert.equal(r.headers.get('content-range'), 'bytes */10');
		r = await fetch(base + '/build/9tab.wasm', { headers: { Range: 'bytes=0-1,4-5' } });
		assert.equal(r.status, 200, 'multiple ranges: the whole file');
		r = await fetch(base + '/build/9tab.wasm', { headers: { Range: 'bytes=1-2', 'If-Range': '"stale"' } });
		assert.equal(r.status, 200, 'If-Range mismatch: the whole file');

		/* conditional */
		r = await fetch(base + '/build/9tab.wasm', { headers: { 'If-None-Match': etag } });
		assert.equal(r.status, 304);
		r = await fetch(base + '/build/9tab.wasm', { headers: { 'If-None-Match': '"other"' } });
		assert.equal(r.status, 200);
		r = await fetch(base + '/host/mod.mjs', { method: 'HEAD' });
		assert.equal(r.status, 200);
		assert.equal(r.headers.get('content-length'), '20');
		assert.equal((await fetch(base + '/host/mod.mjs', { method: 'POST' })).status, 405);

		/* nothing outside the mounts, no dotfiles (raw requests: fetch would normalise '..') */
		const raw = (path) => new Promise((res) => {
			const s = net.connect(Number(new URL(base).port), '127.0.0.1');
			let d = '';
			s.on('data', (c) => { d += c; });
			s.on('close', () => res(d.split('\r\n')[0]));
			s.write(`GET ${path} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`);
		});
		for (const p of ['/../secret.txt', '/host/../../secret.txt', '/%2e%2e/secret.txt', '/host/%2e%2e%2f%2e%2e%2fsecret.txt',
			'/host/..%5c..%5csecret.txt', '/.secret', '/%2esecret', '/sub/../.secret', '/host/C:%5cWindows%5cwin.ini',
			'/host/mod.mjs%00.txt', '/NUL', '/host/con.mjs', '/secret.txt', '/web/index.html'])
			assert.match(await raw(p), /^HTTP\/1.1 (404|400)/, p);
		assert.match(await raw('/host/%E0%A4%A'), /^HTTP\/1.1 400/);

		/* /join before and after the page exists */
		r = await fetch(base + '/join');
		assert.equal(r.status, 404);
		assert.match(await r.text(), /join page is not built yet/);
		writeFileSync(join(root, 'web', 'join.html'), 'join page');
		r = await fetch(base + '/join#grid=x&key=y');
		assert.equal(r.status, 200);
		assert.equal(await r.text(), 'join page');
		assert.equal((await fetch(base + '/nope.html')).status, 404);
	} finally {
		await hub.close();
	}
});

test('urls() lists loopback and LAN addresses when bound to all interfaces', async (t) => {
	const hub = createHub({ root });
	await hub.listen(0, '0.0.0.0');
	try {
		const u = hub.urls();
		assert.match(u[0], /^http:\/\/localhost:\d+\/$/);
		assert.ok(u.slice(1).every((x) => /^http:\/\/\d+\.\d+\.\d+\.\d+:\d+\/$/.test(x)));
	} finally {
		await hub.close();
	}
});

test('listen avoids ports browsers refuse, and warns when one is asked for', async (t) => {
	assert.ok(BAD_PORTS.has(6000) && BAD_PORTS.has(10080) && BAD_PORTS.has(6667) && !BAD_PORTS.has(8080));
	/* pretend the first three ports the OS hands out are blocked, on top of the real list */
	const handed = [];
	const hub = createHub({ root, badPorts: { has: (p) => { handed.push(p); return handed.length <= 3 || BAD_PORTS.has(p); } } });
	t.after(() => hub.close());
	const { port: p } = await hub.listen(0, '127.0.0.1');
	assert.ok(handed.length >= 4);
	assert.equal(p, handed.at(-1));
	assert.ok(!BAD_PORTS.has(p));
	assert.equal((await fetch(`http://127.0.0.1:${p}/`)).status, 200);
	/* an explicitly requested blocked port is used, with a warning */
	const warnings = [];
	const h2 = createHub({ root, warn: (m) => warnings.push(m) });
	t.after(() => h2.close());
	await h2.listen(6666, '127.0.0.1').catch(() => {});	/* may be taken on this machine; the warning comes first */
	assert.match(warnings[0], /6666.*blocked/);
});

test('/join/ redirects to /join (relative URLs of the join page)', async (t) => {
	const { base } = await startHub(t);
	const r = await fetch(`${base}/join/?x=1`, { redirect: 'manual' });
	assert.equal(r.status, 301);
	assert.equal(r.headers.get('location'), '/join?x=1');
	const j = await fetch(`${base}/join`);
	assert.ok(j.status === 200 || j.status === 404);
});
