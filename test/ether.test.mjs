// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import net from 'node:net';

import { openEther, createLoopHub, randomMac, macToString, parseMac, ETHER_MIN, ETHER_MAX } from '../host/ether.mjs';

let hubseq = 0;
const uniqueHub = () => `test-${process.pid}-${Date.now()}-${hubseq++}`;

/** An ethernet frame: dst, src, type 0x0800, payload byte 14 = kind, 15 = seq. */
function frame(dst, src, kind, seq, len = 64) {
	const f = new Uint8Array(len);
	f.set(dst, 0);
	f.set(src, 6);
	f[12] = 0x08;
	f[14] = kind;
	f[15] = seq;
	return f;
}
const BCAST = new Uint8Array([0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);

/** Resolve when cond() is true (checked on every frame and on a timer). */
/** Open a port that is closed when the test ends, also on failure. */
function openE(t, opts) {
	const p = openEther(opts);
	t.after(() => p.close());
	return p;
}

/** A raw BroadcastChannel closed when the test ends. */
function rawBc(t, name) {
	const c = new BroadcastChannel(name);
	t.after(() => c.close());
	return c;
}

/** Poll for a condition; generous deadline because test machines are often loaded. */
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

test('MAC generation', (t) => {
	const seen = new Set();
	for (let i = 0; i < 200; i++) {
		const m = randomMac();
		assert.equal(m.length, 6);
		assert.equal(m[0] & 0x02, 0x02, 'locally administered');
		assert.equal(m[0] & 0x01, 0, 'unicast');
		seen.add([...m].join(','));
	}
	assert.ok(seen.size > 190);
	const mac = new Uint8Array([2, 0, 0, 0, 0, 1]);
	const hub = createLoopHub();
	const p = hub.open({ mac });
	assert.deepEqual(p.mac, mac);
	mac[5] = 9;
	assert.equal(p.mac[5], 1, 'the given MAC is copied');
	assert.throws(() => hub.open({ mac: new Uint8Array(5) }), TypeError);
	assert.throws(() => openEther({ hub: uniqueHub(), mac: [1, 2, 3, 4, 5, 6] }), TypeError);
	const q = openE(t, { hub: uniqueHub() });
	assert.equal(q.mac[0] & 3, 2);
	q.close();
});

test('BroadcastChannel hub: two and three ports in one thread', async (t) => {
	const hub = uniqueHub();
	const a = openE(t, { hub }), b = openE(t, { hub }), c = openE(t, { hub });
	const got = { a: [], b: [], c: [] };
	a.onframe = (f) => got.a.push(f);
	b.onframe = (f) => got.b.push(f);
	c.onframe = (f) => got.c.push(f);
	/* a frame sent from a view into a bigger buffer, mutated right after send */
	const big = new Uint8Array(4000);
	const f = big.subarray(100, 100 + 60);
	f.set(frame(BCAST, a.mac, 1, 7, 60));
	assert.equal(a.send(f), true);
	f[15] = 99;
	for (let i = 0; i < 20; i++) b.send(frame(a.mac, b.mac, 2, i));
	await until(() => got.a.length === 20 && got.b.length === 1 && got.c.length === 21);
	assert.equal(got.b[0].length, 60);
	assert.equal(got.b[0][15], 7, 'frames are copied at send');
	assert.equal(got.b[0].buffer.byteLength, 60);
	/* no self-delivery, per-sender order */
	assert.ok(got.a.every((x) => x[14] === 2));
	assert.deepEqual(got.a.map((x) => x[15]), [...Array(20).keys()]);
	assert.deepEqual(got.c.filter((x) => x[14] === 2).map((x) => x[15]), [...Array(20).keys()]);
	/* a receiver owns its frame: mutating it does not affect another receiver */
	got.c[0][20] = 1;
	assert.equal(got.b[0][20], 0);
	assert.equal(a.stats.txFrames, 1);
	assert.equal(a.stats.txBytes, 60);
	assert.equal(a.stats.rxFrames, 20);
	assert.equal(c.stats.rxFrames, 21);

	/* other hub names are separate */
	const other = openE(t, { hub: hub + '-other' });
	let leaked = 0;
	other.onframe = () => leaked++;
	a.send(frame(BCAST, a.mac, 1, 1));
	await until(() => got.b.length === 2);
	await new Promise((r) => setTimeout(r, 20));
	assert.equal(leaked, 0);

	/* close: no more delivery, send refused */
	c.close();
	assert.equal(c.closed, true);
	assert.equal(c.send(frame(BCAST, c.mac, 1, 1)), false);
	const before = got.c.length;
	b.send(frame(BCAST, b.mac, 3, 0));
	await until(() => got.a.length === 21);
	await new Promise((r) => setTimeout(r, 20));
	assert.equal(got.c.length, before);
	c.close();
	a.close(); b.close(); other.close();
});

test('size limits: 14..1514 bytes', async (t) => {
	for (const mk of [() => { const h = uniqueHub(); return [openE(t, { hub: h }), openE(t, { hub: h })]; },
		() => { const h = createLoopHub(); return [h.open(), h.open()]; }]) {
		const [a, b] = mk();
		const got = [];
		b.onframe = (f) => got.push(f.length);
		assert.equal(a.send(new Uint8Array(ETHER_MIN - 1)), false);
		assert.equal(a.send(new Uint8Array(ETHER_MAX + 1)), false);
		assert.equal(a.send(new Uint8Array(9000)), false);
		assert.equal(a.send(new Uint8Array(ETHER_MIN)), true);
		assert.equal(a.send(new Uint8Array(ETHER_MAX)), true);
		assert.throws(() => a.send('frame'), TypeError);
		await until(() => got.length === 2);
		assert.deepEqual(got, [14, 1514]);
		assert.equal(a.stats.txUndersize, 1);
		assert.equal(a.stats.txOversize, 2);
		assert.equal(a.stats.txFrames, 2);
		assert.equal(b.stats.rxBytes, 14 + 1514);
		a.close(); b.close();
	}
});

test('a mis-sized or foreign message on the channel is dropped and counted', async (t) => {
	const hub = uniqueHub();
	const a = openE(t, { hub });
	const raw = rawBc(t, '9back.ether.' + hub);
	let n = 0;
	a.onframe = () => n++;
	raw.postMessage(new Uint8Array(2000));
	raw.postMessage('hello');
	raw.postMessage(new Uint8Array(64));
	await until(() => n === 1 && a.stats.rxDropped === 2);
	raw.close();
	a.close();
});

test('across worker_threads workers', async (t) => {
	const hub = uniqueHub();
	const url = new URL('./helpers/etherworker.mjs', import.meta.url);
	const workers = [new Worker(url, { workerData: { hub } }), new Worker(url, { workerData: { hub } })];
	try {
		const macs = await Promise.all(workers.map((w) => new Promise((resolve, reject) => {
			w.once('message', (m) => resolve(m.mac));
			w.once('error', reject);
		})));
		const a = openE(t, { hub });
		const pongs = [];
		a.onframe = (f) => pongs.push([[...f.subarray(6, 12)].join(','), f[15]]);
		const N = 50;
		for (let i = 0; i < N; i++) a.send(frame(BCAST, a.mac, 1, i, 60 + i));
		await until(() => pongs.length === 2 * N);
		for (const mac of macs) {
			const from = pongs.filter(([m]) => m === [...mac].join(',')).map(([, s]) => s);
			assert.deepEqual(from, [...Array(N).keys()], 'each worker answered every ping, in order');
		}
		const reports = await Promise.all(workers.map((w) => new Promise((resolve) => {
			w.once('message', resolve);
			w.postMessage('report');
		})));
		for (const [i, r] of reports.entries()) {
			const pings = r.got.filter((g) => g[6] === 1);
			assert.deepEqual(pings.map((g) => g[7]), [...Array(N).keys()]);
			assert.deepEqual(pings.map((g) => g[8]), Array.from({ length: N }, (_, k) => 60 + k));
			assert.deepEqual(pings[0].slice(0, 6), [...a.mac]);
			/* the hub carries the other worker's pongs too, but not its own */
			const pongsSeen = r.got.filter((g) => g[6] === 2);
			assert.equal(pongsSeen.length, N);
			assert.ok(pongsSeen.every((g) => g.slice(0, 6).join(',') === [...macs[1 - i]].join(',')));
			assert.equal(r.stats.txFrames, N);
		}
		a.close();
	} finally {
		for (const w of workers) w.postMessage('close');
		await Promise.all(workers.map((w) => w.terminate()));
	}
});

test('loop hub: microtask delivery, total order, no re-entrancy, close', async (t) => {
	const hub = createLoopHub();
	const a = hub.open(), b = hub.open(), c = hub.open();
	assert.equal(hub.size, 3);
	const log = [];
	a.onframe = (f) => log.push(['a', f[14], f[15]]);
	b.onframe = (f) => {
		log.push(['b', f[14], f[15]]);
		if (f[14] === 1) b.send(frame(a.mac, b.mac, 2, f[15]));	/* reply from inside onframe */
	};
	c.onframe = (f) => log.push(['c', f[14], f[15]]);
	const f = frame(BCAST, a.mac, 1, 5);
	a.send(f);
	f[15] = 6;
	a.send(f);
	assert.deepEqual(log, [], 'nothing is delivered synchronously');
	await null;
	await new Promise((r) => setTimeout(r, 0));
	assert.deepEqual(log, [
		['b', 1, 5], ['c', 1, 5], ['b', 1, 6], ['c', 1, 6],
		['a', 2, 5], ['c', 2, 5], ['a', 2, 6], ['c', 2, 6],
	]);
	b.close();
	assert.equal(hub.size, 2);
	a.send(frame(BCAST, a.mac, 3, 0));
	await new Promise((r) => setTimeout(r, 0));
	assert.equal(log.filter((x) => x[1] === 3).map((x) => x[0]).join(), 'c');
	/* a frame queued for a port that closes before delivery is dropped */
	a.send(frame(BCAST, a.mac, 4, 0));
	c.close();
	await new Promise((r) => setTimeout(r, 0));
	assert.equal(log.filter((x) => x[1] === 4).length, 0);
	/* openEther accepts a loop hub */
	const d = openE(t, { hub });
	const e = openE(t, { hub });
	let got = 0;
	e.onframe = () => got++;
	d.send(frame(BCAST, d.mac, 1, 1));
	await null;
	assert.equal(got, 1);
	hub.close();
	assert.equal(hub.size, 0);
	assert.equal(d.closed, true);
});

test('BroadcastChannel presence: peers, hello, newcomer answered at once, bye', async (t) => {
	const hub = uniqueHub();
	/* periodic announces far away: only the immediate answers can fill the view */
	const presence = { interval: 60000, expire: 120000 };
	const a = openE(t, { hub, hello: { name: 'alpha', role: 'cpu', device: { kind: 'laptop' } }, presence });
	assert.equal(a.state, 'open');
	assert.equal(a.peers.length, 1);
	assert.equal(a.peers[0].mac, macToString(a.mac));
	assert.equal(a.peers[0].name, 'alpha');
	const b = openE(t, { hub, hello: { name: 'beta', role: 'term' }, presence });
	const seen = [];
	b.onpeers = (p) => seen.push(p.map((x) => x.name));
	await until(() => a.peers.length === 2 && b.peers.length === 2);
	/* sorted by since, ties (same millisecond) by id: compare as a set */
	assert.deepEqual(b.peers.map((x) => x.name).sort(), ['alpha', 'beta']);
	const alpha = b.peers.find((x) => x.name === 'alpha');
	assert.deepEqual(alpha.device, { kind: 'laptop' });
	assert.equal(alpha.role, 'cpu');
	assert.equal(alpha.mac, macToString(a.mac));
	b.setHello({ name: 'beta2', device: { kind: 'phone' } });
	assert.equal(b.peers.find((x) => x.mac === macToString(b.mac)).name, 'beta2', 'own entry updates at once');
	await until(() => a.peers.some((x) => x.name === 'beta2' && x.device.kind === 'phone'));
	/* bye on close */
	const states = [];
	b.onstate = (s) => states.push(s);
	b.close();
	assert.deepEqual(states, ['closed']);
	await until(() => a.peers.length === 1);
	assert.ok(seen.length >= 2);
});

test('BroadcastChannel presence: a peer that vanishes without a bye expires', async (t) => {
	const hub = uniqueHub();
	const e = openE(t, { hub, presence: { interval: 50, expire: 300 } });
	const raw = rawBc(t, '9back.grid.' + hub);
	raw.postMessage({ t: 'hello', id: 'ghost', mac: '02:aa:bb:cc:dd:ee', name: 'ghost', role: 'term', device: {}, since: 1 });
	raw.postMessage({ t: 'hello', id: 'bad', mac: 'not a mac' });
	await until(() => e.peers.length === 2);
	assert.equal(e.peers[0].name, 'ghost', 'sorted by since');
	await until(() => e.peers.length === 1);
	assert.equal(e.peers[0].mac, macToString(e.mac));
});

test('BroadcastChannel presence can be turned off', async (t) => {
	const hub = uniqueHub();
	const a = openE(t, { hub, presence: false }), b = openE(t, { hub, presence: false });
	await new Promise((r) => setTimeout(r, 30));
	assert.equal(a.peers.length, 1);
	a.close();
	b.close();
});

test('loop hub: state, peers and setHello', async (t) => {
	const hub = createLoopHub();
	const a = hub.open({ hello: { name: 'a' } });
	const b = openE(t, { hub, hello: { name: 'b', role: 'cpu' } });
	await null;
	assert.deepEqual(a.peers.map((p) => p.name), ['a', 'b']);
	assert.deepEqual(b.peers.map((p) => p.role), ['', 'cpu']);
	let fired = 0;
	a.onpeers = () => fired++;
	b.setHello({ name: 'bee' });
	await null;
	assert.equal(fired, 1);
	assert.equal(a.peers[1].name, 'bee');
	b.close();
	assert.equal(b.state, 'closed');
	await null;
	assert.equal(a.peers.length, 1);
	a.reconnect();
	a.unref();
	hub.close();
});

test('WebSocket transport: argument checks and dropping while not connected', async (t) => {
	assert.throws(() => openEther({ transport: 'ws', url: 'http://127.0.0.1:1', grid: 'bad id' }), TypeError);
	assert.throws(() => openEther({ transport: 'ws', grid: 'g' }), /url/);
	assert.throws(() => openEther({ transport: 'carrier-pigeon' }), TypeError);
	/* nothing listens on a port that was just free: the port keeps trying and drops frames meanwhile */
	const free = await new Promise((res) => {
		const srv = net.createServer().listen(0, '127.0.0.1', () => { const n = srv.address().port; srv.close(() => res(n)); });
	});
	const p = openE(t, { transport: 'ws', url: `http://127.0.0.1:${free}/`, grid: 'g', backoff: { min: 20, max: 40 } });
	assert.equal(p.state, 'connecting');
	assert.equal(p.send(new Uint8Array(60)), false);
	assert.equal(p.stats.txNotConnected, 1);
	assert.equal(p.send(new Uint8Array(4)), false);
	assert.equal(p.stats.txUndersize, 1);
	await new Promise((r) => setTimeout(r, 120));
	assert.equal(p.state, 'connecting');
	p.close();
	assert.equal(p.state, 'closed');
	assert.equal(p.closed, true);
});

test('MAC string helpers', (t) => {
	assert.equal(macToString(new Uint8Array([2, 0xab, 0, 1, 0x10, 0xff])), '02:ab:00:01:10:ff');
	assert.deepEqual(parseMac('02:AB:00:01:10:ff'), new Uint8Array([2, 0xab, 0, 1, 0x10, 0xff]));
	assert.equal(parseMac('02:ab:00:01:10'), null);
	assert.equal(parseMac(7), null);
});

test('BroadcastChannel: a bye for a port id (what the page posts at pagehide) drops it from the others at once', async () => {
	const hub = 'byetest' + Math.random().toString(36).slice(2);
	const a = openEther({ hub, hello: { name: 'a' } });
	const b = openEther({ hub, hello: { name: 'b' } });
	try {
		for (let i = 0; i < 100 && b.peers.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
		assert.equal(b.peers.length, 2);
		assert.equal(typeof a.id, 'string');
		const page = new BroadcastChannel('9back.grid.' + hub);
		page.postMessage({ t: 'bye', id: a.id });
		page.close();
		for (let i = 0; i < 100 && b.peers.length > 1; i++) await new Promise((r) => setTimeout(r, 10));
		assert.deepEqual(b.peers.map((p) => p.name), ['b']);
	} finally {
		a.close();
		b.close();
	}
});
