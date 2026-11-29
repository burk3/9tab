// SPDX-License-Identifier: MIT
// host/ether.mjs's hybrid port (node --test, no network): the hub side is
// a fake WebSocket wired to a real server/switch.mjs Switch in this
// process, the browser side Node's BroadcastChannel (one per process, as
// a browser's is one per origin). Path choice for each kind of frame, the
// WebSocket copy of a local node's broadcast dropped, a local peer
// appearing and going (bye, and expiry with its hub link still up), the
// hub link dropping and coming back (followFirst and the console line the
// node picks), and a mixed grid where every pair exchanges frames once.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openEther, macToString, parseMac } from '../host/ether.mjs';
import { followFirst, LOST, LOSTHUB } from '../host/follow.mjs';
import { Switch } from '../server/switch.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** @param {() => boolean} cond */
async function until(cond, ms = 10000) {
	const end = Date.now() + ms;
	while (!cond()) {
		if (Date.now() > end) throw new Error('timed out');
		await sleep(2);
	}
}

let seq = 0;
const newGrid = () => `hybridtest${process.pid}x${Date.now()}x${seq++}`;

/**
 * The hub: one Switch per grid, and a WebSocket class whose sockets join
 * it. Messages take `delay` ms each way. `cut()` closes every socket and
 * refuses new ones until `restore()`.
 */
function fakeHub(delay = 3) {
	/** @type {Map<string, Switch>} */
	const grids = new Map();
	/** @type {Set<any>} */
	const socks = new Set();
	let down = false;
	const sw = (g) => {
		if (!grids.has(g)) grids.set(g, new Switch(g));
		return /** @type {Switch} */ (grids.get(g));
	};
	class FakeWebSocket {
		/** @param {string} href */
		constructor(href) {
			this.readyState = 0;
			this.bufferedAmount = 0;
			this.binaryType = 'blob';
			this.onopen = this.onmessage = this.onclose = this.onerror = null;
			const grid = new URL(href).pathname.replace(/^.*\/ether\//, '');
			this.sw = sw(grid);
			const s = this;
			/** the switch's side of the socket */
			this.port = {
				sendBinary(b) { s._later(() => s.onmessage?.({ data: b.slice().buffer })); return true; },
				sendText(t) { s._later(() => s.onmessage?.({ data: t })); },
				close() { s._drop(1000); },
			};
			setTimeout(() => {
				if (down || this.readyState !== 0) { this._drop(1006); return; }
				this.readyState = 1;
				socks.add(this);
				this.sw.join(this.port, 'fake');
				this.onopen?.();
			}, delay);
		}
		_later(fn) { setTimeout(() => { if (this.readyState === 1) fn(); }, delay); }
		/** @param {string | Uint8Array} d */
		send(d) {
			if (this.readyState !== 1) throw new Error('not open');
			const m = typeof d === 'string' ? d : new Uint8Array(d);
			setTimeout(() => { if (this.readyState === 1) this.sw.message(this.port, m); }, delay);
		}
		close() { this._drop(1000); }
		_drop(code) {
			if (this.readyState === 3) return;
			this.readyState = 3;
			socks.delete(this);
			this.sw.leave(this.port);
			setTimeout(() => this.onclose?.({ code, reason: '' }), 0);
		}
	}
	return {
		FakeWebSocket,
		sw,
		cut() {
			down = true;
			for (const s of [...socks]) s._drop(1006);
		},
		restore() { down = false; },
	};
}

/** Install the fake hub's WebSocket for one test. */
function withHub(t, delay) {
	const hub = fakeHub(delay);
	const saved = globalThis.WebSocket;
	globalThis.WebSocket = /** @type {any} */ (hub.FakeWebSocket);
	t.after(() => { globalThis.WebSocket = saved; });
	return hub;
}

const FAST = { backoff: { min: 20, max: 40 }, ping: /** @type {false} */ (false) };

/** A port that records what it receives, closed when the test ends. */
function node(t, opts) {
	const p = openEther({ url: 'http://hub.invalid', ...FAST, ...opts });
	/** @type {Uint8Array[]} */
	p.got = [];
	p.onframe = (f) => p.got.push(f);
	t.after(() => p.close());
	return p;
}

/** dst, src, a tag in byte 14 and 15. */
function frame(dst, src, tag, n = 0) {
	const f = new Uint8Array(64);
	f.set(dst, 0);
	f.set(src, 6);
	f[12] = 0x08;
	f[14] = tag;
	f[15] = n;
	return f;
}
const BCAST = new Uint8Array(6).fill(0xff);
const MCAST = new Uint8Array([0x01, 0x00, 0x5e, 0, 0, 1]);
/** frames a port got with this tag */
const tagged = (p, tag) => p.got.filter((f) => f[14] === tag);

/** Wait until every hybrid port knows the others of its browser and every port has the hub's full list. */
async function settle(all, hybrids, n) {
	await until(() => all.every((p) => p.state === 'open' && p.peers.length === n && p.peers.every((q) => q.mac))
		&& hybrids.every((p) => p.local.length === hybrids.length - 1));
}

test('hybrid: path choice for unicast to a local node, to a remote node, to an unknown MAC, broadcast and multicast', async (t) => {
	const hub = withHub(t);
	const grid = newGrid();
	const a = node(t, { transport: 'hybrid', grid, hello: { name: 'a' } });
	const b = node(t, { transport: 'hybrid', grid, hello: { name: 'b' } });
	const r = node(t, { transport: 'ws', grid, hello: { name: 'r' } });
	await settle([a, b, r], [a, b], 3);
	assert.deepEqual(a.local, [macToString(b.mac)]);
	assert.equal(a.id.length > 0, true, 'the presence id, for the page to say bye with');
	const sw = hub.sw(grid);
	/* the switch learns every port's MAC from a frame of its own */
	for (const p of [a, b, r]) p.send(frame(BCAST, p.mac, 9));
	await until(() => tagged(r, 9).length === 2 && tagged(a, 9).length === 2 && tagged(b, 9).length === 2);
	const hubFrames = sw.stats.frames;

	/* to a local node: BroadcastChannel only */
	for (let i = 0; i < 10; i++) assert.equal(a.send(frame(b.mac, a.mac, 1, i)), true);
	await until(() => tagged(b, 1).length === 10);
	await sleep(30);
	assert.equal(tagged(b, 1).length, 10);
	assert.deepEqual(tagged(b, 1).map((f) => f[15]), [...Array(10).keys()]);
	assert.equal(a.stats.txDirect, 10);
	assert.equal(sw.stats.frames, hubFrames, 'nothing went through the hub');
	assert.equal(tagged(r, 1).length, 0);

	/* to a remote node: the hub only */
	for (let i = 0; i < 5; i++) a.send(frame(r.mac, a.mac, 2, i));
	await until(() => tagged(r, 2).length === 5);
	assert.equal(a.stats.txHub, 5);
	assert.equal(sw.stats.frames, hubFrames + 5);
	await sleep(30);
	assert.equal(tagged(b, 2).length, 0, 'the switch knows r: nothing is flooded, nothing on the BroadcastChannel');

	/* a remote node to a local one: the hub, delivered (unicast from the hub is always delivered) */
	r.send(frame(b.mac, r.mac, 3));
	await until(() => tagged(b, 3).length === 1);
	assert.equal(b.stats.rxHub >= 1, true);

	/* broadcast and multicast: both ways; the local receiver drops the hub's copy */
	const dupBefore = b.stats.rxDuplicate;
	a.send(frame(BCAST, a.mac, 4));
	a.send(frame(MCAST, a.mac, 4, 1));
	await until(() => tagged(r, 4).length === 2 && b.stats.rxDuplicate === dupBefore + 2);
	await sleep(30);
	assert.equal(tagged(b, 4).length, 2, 'once each');
	assert.equal(tagged(r, 4).length, 2);

	/* a MAC nobody knows: both ways (the hub floods it, so a local node has both copies: unicast from the hub is delivered) */
	const both = a.stats.txBoth;
	a.send(frame(parseMac('02:00:00:00:00:99'), a.mac, 5));
	assert.equal(a.stats.txBoth, both + 1);
	await until(() => tagged(b, 5).length === 2 && tagged(r, 5).length === 1);
	assert.equal(a.stats.txFrames, 1 + 10 + 5 + 2 + 1);
	assert.equal(typeof a.stats.txNotConnected, 'number');
	assert.equal({ ...a.stats }.txNotConnected, a.stats.txNotConnected, 'the sums survive a copy (the worker posts one)');
});

test('hybrid: a mixed grid of two local nodes and one hub-only node; every pair exchanges frames exactly once', async (t) => {
	const hub = withHub(t);
	const grid = newGrid();
	const a = node(t, { transport: 'hybrid', grid, hello: { name: 'a', role: 'first' } });
	const b = node(t, { transport: 'hybrid', grid, hello: { name: 'b', role: 'cpu' } });
	const c = node(t, { transport: 'ws', grid, hello: { name: 'c', role: 'cpu' } });
	const all = [a, b, c];
	await settle(all, [a, b], 3);
	const sw = hub.sw(grid);
	/* round 1: each broadcasts (the switch learns the MACs; the others' caches would, as ARP does) */
	for (const [i, p] of all.entries()) p.send(frame(BCAST, p.mac, 10, i));
	/* round 2: each sends 20 unicast frames to each other */
	const N = 20;
	for (const [i, p] of all.entries()) for (const [j, q] of all.entries()) {
		if (p === q) continue;
		for (let k = 0; k < N; k++) p.send(frame(q.mac, p.mac, 11, i * 4 + j));
	}
	await until(() => all.every((q) => tagged(q, 11).length >= 2 * N));
	await sleep(50);
	const mine = (q, f) => macToString(f.subarray(0, 6)) === macToString(q.mac);	for (const [j, q] of all.entries()) {
		assert.equal(tagged(q, 10).length, 2, `${'abc'[j]} got each other's broadcast once`);
		for (const [i, p] of all.entries()) {
			if (p === q) continue;
			const n = tagged(q, 11).filter((f) => mine(q, f) && f[15] === i * 4 + j).length;
			assert.equal(n, N, `${'abc'[i]} -> ${'abc'[j]}: ${n} of ${N}`);
		}
	}
	/* through the hub: 2 hybrid broadcasts + c's + the four unicast streams with c */
	assert.equal(sw.stats.frames, 3 + 4 * N, 'a <-> b never crossed the hub');
	assert.equal(a.stats.txDirect, N);
	assert.equal(b.stats.txDirect, N);
	assert.equal(a.stats.txHub, N);
	assert.equal(b.stats.rxDuplicate, 1, "a's broadcast, the hub's copy");
	assert.equal(a.stats.rxDuplicate, 1);
	assert.equal(c.stats.rxFrames, 2 + 2 * N);
});

test('hybrid: a local peer appearing and leaving with a bye, then one that vanishes and expires while its hub link stays', async (t) => {
	withHub(t);
	const grid = newGrid();
	const presence = { interval: 50, expire: 300 };
	const a = node(t, { transport: 'hybrid', grid, presence, hello: { name: 'a' } });
	const seen = [];
	a.onlocal = (l) => seen.push(l.length);
	await until(() => a.state === 'open');
	assert.deepEqual(a.local, []);
	const b = node(t, { transport: 'hybrid', grid, presence, hello: { name: 'b' } });
	await until(() => a.local.length === 1 && a.peers.length === 2);
	a.send(frame(b.mac, a.mac, 1));
	assert.equal(a.stats.txDirect, 1);
	await until(() => tagged(b, 1).length === 1);
	b.close();
	await until(() => a.local.length === 0);
	assert.deepEqual(seen, [1, 0]);

	/*
	 * A same-browser node that vanished without a bye (its worker frozen or
	 * killed) while the hub still lists its MAC: frames to it go over the
	 * BroadcastChannel until its presence expires, then through the hub.
	 * Here the MAC's hub side is a live hub-only port, so the frames that
	 * reach it show the recovery.
	 */
	const r = node(t, { transport: 'ws', grid, hello: { name: 'r' } });
	await until(() => a.peers.length === 2);
	const ghost = new BroadcastChannel('9tab.grid.' + grid);
	t.after(() => ghost.close());
	ghost.postMessage({ t: 'hello', id: 'ghost1', mac: macToString(r.mac), name: 'r', role: 'cpu', device: {}, boot: '', since: 1 });
	await until(() => a.local.length === 1);
	const t0 = Date.now();
	a.send(frame(r.mac, a.mac, 2, 0));
	assert.equal(a.stats.txDirect, 2, 'taken for local');
	await sleep(30);
	assert.equal(tagged(r, 2).length, 0, 'lost while the knowledge is stale');
	await until(() => a.local.length === 0, 2000);
	const stale = Date.now() - t0;
	assert.ok(stale <= presence.expire + presence.interval + 100, `forgotten after ${stale} ms`);
	a.send(frame(r.mac, a.mac, 2, 1));
	assert.equal(a.stats.txHub, 1, 'through the hub once the presence expired');
	await until(() => tagged(r, 2).length === 1);
});

test('hybrid: the hub link drops and returns; local traffic keeps flowing, state and peers are the hub\'s', async (t) => {
	const hub = withHub(t);
	const grid = newGrid();
	const first = node(t, { transport: 'hybrid', grid, hello: { name: 'fs', role: 'first', boot: 'b1' } });
	const j = node(t, { transport: 'hybrid', grid, hello: { name: 'c1', role: 'cpu' } });
	const r = node(t, { transport: 'ws', grid, hello: { name: 'r', role: 'cpu' } });
	await settle([first, j, r], [first, j], 3);
	const ev = [];
	/* host/node.mjs's choice of line: GONEDIRECT while the first node is still reached directly */
	const fmac = macToString(first.mac);
	const f = followFirst(j, {
		onGone: () => ev.push(j.local.includes(fmac) ? 'gonedirect' : 'gone'), onBack: () => ev.push('back'), onReturned: () => ev.push('returned'),
		onLost: () => ev.push(j.local.length ? 'losthub' : 'lost'), onLinked: () => ev.push('linked'), onNewFirst: () => ev.push('new'),
	});
	t.after(() => f.stop());
	const states = [];
	const prev = j.onstate;
	j.onstate = (s) => { prev?.(s); states.push(s); };
	hub.cut();
	await until(() => j.state === 'connecting' && first.state === 'connecting');
	assert.deepEqual(ev, ['losthub'], 'host/node.mjs prints LOSTHUB, not LOST, while the first node is reached directly');
	assert.notEqual(LOSTHUB, LOST);
	assert.deepEqual(j.peers, [], 'the hub\'s list: empty while disconnected');
	assert.deepEqual(j.local, [macToString(first.mac)], 'the BroadcastChannel still works');
	/* local unicast and broadcast still arrive, once */
	for (let i = 0; i < 5; i++) j.send(frame(first.mac, j.mac, 1, i));
	j.send(frame(BCAST, j.mac, 2));
	await until(() => tagged(first, 1).length === 5 && tagged(first, 2).length === 1);
	/* a remote node is unreachable meanwhile: the hub side drops and counts */
	const nc = j.stats.txNotConnected;
	assert.equal(j.send(frame(r.mac, j.mac, 3)), false);
	assert.equal(j.stats.txNotConnected, nc + 1);
	await sleep(100);
	assert.deepEqual(ev, ['losthub'], 'no word about the first node while the link is down');
	hub.restore();
	await settle([first, j, r], [first, j], 3);
	/*
	 * Both tabs lost the hub; whichever reconnects first decides: the
	 * joiner first sees a list without the first node, which it still
	 * reaches directly (GONEDIRECT, not GONE), then the same boot again.
	 */
	assert.ok(['losthub,linked', 'losthub,linked,gonedirect,returned'].includes(ev.join()), ev.join());
	ev.length = 0;
	assert.ok(states.indexOf('connecting') < states.lastIndexOf('open'));
	r.send(frame(BCAST, r.mac, 4));
	await until(() => tagged(r, 4).length === 0 && tagged(j, 4).length === 1);
	j.send(frame(r.mac, j.mac, 5));
	await until(() => tagged(r, 5).length === 1);

	/* with no local node left, the line is the plain LOST */
	first.close();
	await until(() => j.local.length === 0 && j.peers.length === 2);
	assert.deepEqual(ev, ['gone'], 'gone from the hub and from this browser: GONE');
	hub.cut();
	await until(() => j.state === 'connecting');
	assert.deepEqual(ev, ['gone', 'lost']);
	hub.restore();
});

test('hybrid: close says bye on both sides; send refused afterwards', async (t) => {
	const hub = withHub(t);
	const grid = newGrid();
	const a = node(t, { transport: 'hybrid', grid });
	const b = node(t, { transport: 'hybrid', grid });
	await settle([a, b], [a, b], 2);
	const states = [];
	a.onstate = (s) => states.push(s);
	a.close();
	assert.equal(a.closed, true);
	assert.deepEqual(states, ['closed']);
	assert.equal(a.send(frame(b.mac, a.mac, 1)), false);
	await until(() => b.local.length === 0 && b.peers.length === 1);
	assert.equal(hub.sw(grid).conns.size, 1);
});
