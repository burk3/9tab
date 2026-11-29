// SPDX-License-Identifier: MIT
// server/switch.mjs on its own: ports are plain objects, no sockets.

import test from 'node:test';
import assert from 'node:assert/strict';
import { Switch, CLOSE, PING, PONG, GRID_RE, ETHER_MIN, ETHER_MAX, macKey, macStr, parseMacKey } from '../server/switch.mjs';

/** A port that records what it is sent. */
function port() {
	const p = /** @type {any} */ ({
		got: [], text: [], closedWith: null, congested: false,
		sendBinary(b) { if (p.congested) return false; p.got.push(b); return true; },
		sendText(s) { p.text.push(s); },
		close(code, reason) { p.closedWith = { code, reason }; },
	});
	p.peers = () => p.text.filter((s) => s.startsWith('{"t":"peers"')).map((s) => JSON.parse(s).peers);
	p.tags = () => p.got.map((f) => f[14]);
	return p;
}
const mac = (n) => [2, 0, 0, 0, 0, n];
const BCAST = [255, 255, 255, 255, 255, 255];
function frame(dst, src, tag, len = 60) {
	const f = new Uint8Array(len);
	f.set(dst, 0);
	f.set(src, 6);
	f[14] = tag;
	return f;
}

test('MAC keys, grid ids', () => {
	const k = macKey(new Uint8Array([2, 0xab, 0, 0x10, 0xff, 1]), 0);
	assert.equal(macStr(k), '02:ab:00:10:ff:01');
	assert.equal(parseMacKey('02:AB:00:10:ff:01'), k);
	assert.equal(parseMacKey('03:00:00:00:00:01'), -1, 'group addresses are no port\'s');
	assert.equal(parseMacKey('nonsense'), -1);
	assert.ok(GRID_RE.test('aZ09_-') && !GRID_RE.test('a b') && !GRID_RE.test('x'.repeat(65)));
	assert.deepEqual([ETHER_MIN, ETHER_MAX], [14, 1514]);
});

test('join, hello, leave: the peers list and when it is sent', () => {
	let now = 1000;
	const sw = new Switch('g', { now: () => now });
	const a = sw.join(port(), '1.2.3.4');
	assert.match(a.id, /^[0-9a-f]{12}$/);
	assert.equal(a.peers().length, 1);
	const b = sw.join(port());
	assert.ok(b.since > a.since, 'join times strictly increase, even within one millisecond');
	assert.equal(a.peers().length, 2);
	sw.text(b, JSON.stringify({ t: 'hello', mac: '02:00:00:00:00:02', name: 'b', role: 'cpu', device: { ip: '10.9.0.2' }, boot: 'x' }));
	assert.deepEqual(a.peers().at(-1)[1], { id: b.id, mac: '02:00:00:00:00:02', name: 'b', role: 'cpu', device: { ip: '10.9.0.2' }, boot: 'x', since: b.since });
	const n = a.text.length;
	sw.text(b, JSON.stringify({ t: 'hello', name: 'b' }));
	assert.equal(a.text.length, n, 'an unchanged hello sends nothing');
	/* a hello cannot take a MAC another port owns */
	sw.text(a, JSON.stringify({ t: 'hello', mac: '02:00:00:00:00:02', name: 'a' }));
	assert.equal(a.peers().at(-1)[0].mac, '');
	/* ping, junk, oversized control */
	sw.text(a, PING);
	assert.equal(a.text.at(-1), PONG);
	sw.text(a, '{"t":"ping"}');
	sw.text(a, 'not json');
	sw.text(a, JSON.stringify({ t: 'hello', name: 'z'.repeat(5000) }));
	assert.equal(sw.peers()[0].name, 'a');
	/* bye closes and leaves; leave is idempotent */
	sw.text(b, '{"t":"bye"}');
	assert.deepEqual(b.closedWith, { code: 1000, reason: 'bye' });
	assert.equal(sw.leave(b), false);
	assert.deepEqual(a.peers().at(-1).map((p) => p.name), ['a']);
	now = 5000;
	sw.leave(a);
	assert.equal(sw.idleSince, 5000);
});

test('switching: flood, learn, unicast, no echo, spoofing, sizes, congestion, ageing', () => {
	let now = 0;
	const sw = new Switch('g', { now: () => now, maxMacsPerPort: 2, macAge: 1000 });
	const [a, b, c] = [sw.join(port()), sw.join(port()), sw.join(port())];
	sw.frame(a, frame(mac(2), mac(1), 1));
	assert.deepEqual([b.tags(), c.tags(), a.tags()], [[1], [1], []], 'unknown: flooded');
	sw.frame(b, frame(BCAST, mac(2), 2));
	sw.frame(a, frame(mac(2), mac(1), 3));
	assert.deepEqual([b.tags(), c.tags()], [[1, 3], [1, 2]], 'learned: to b only');
	sw.frame(a, frame(mac(1), mac(1), 4));
	assert.equal(sw.stats.dropEcho, 1);
	sw.frame(c, frame(BCAST, mac(1), 5));
	sw.frame(c, frame(BCAST, [3, 0, 0, 0, 0, 9], 6));
	assert.equal(sw.stats.dropSpoof, 2, 'another\'s MAC, a group source');
	sw.frame(c, frame(BCAST, mac(7), 7));
	sw.frame(c, frame(BCAST, mac(8), 8));
	sw.frame(c, frame(BCAST, mac(9), 9));
	assert.equal(sw.stats.dropSpoof, 3, 'a third MAC for one port');
	sw.frame(a, new Uint8Array(13));
	sw.frame(a, frame(BCAST, mac(1), 10, 1515));
	assert.equal(sw.stats.dropSize, 2);
	b.congested = true;
	sw.frame(a, frame(mac(2), mac(1), 11));
	assert.equal(sw.stats.dropCongested, 1);
	b.congested = false;
	now = 5000;
	sw.age();
	assert.equal(sw.fdb.size, 0, 'aged out');
	sw.frame(a, frame(mac(2), mac(1), 12));
	assert.ok(c.tags().includes(12), 'flooded again');
	/* ownership ends with the port */
	sw.leave(a);
	sw.frame(b, frame(BCAST, mac(1), 13));
	assert.equal(sw.stats.dropSpoof, 3);
	assert.ok(c.tags().includes(13), "mac 1 is b's now");
});

test('admission and message size', () => {
	const sw = new Switch('g', { maxPorts: 2, maxPortsPerAddr: 1, maxMessage: 100 });
	assert.equal(sw.admit('x'), null);
	const a = sw.join(port(), 'x');
	assert.deepEqual(sw.admit('x'), { code: CLOSE.ADDR, reason: 'too many nodes from this address (1)' });
	sw.join(port(), 'y');
	assert.deepEqual(sw.admit('z'), { code: CLOSE.FULL, reason: 'this grid is full (2 nodes)' });
	sw.message(a, new Uint8Array(101));
	assert.equal(a.closedWith.code, 1009);
	assert.equal(sw.conns.size, 1);
});

test('rebuilt from records: same peers, owners, forwarding; restored in any order', () => {
	let now = 100;
	const sw = new Switch('g', { now: () => now });
	const ps = [1, 2, 3].map((n) => {
		const p = sw.join(port(), 'addr' + n);
		sw.text(p, JSON.stringify({ t: 'hello', mac: `02:00:00:00:00:0${n}`, name: 'n' + n, role: n === 1 ? 'first' : 'cpu', boot: 'b' + n }));
		return p;
	});
	sw.frame(ps[2], frame(BCAST, mac(7), 1));		/* a second MAC of port 3 */
	const recs = ps.map((p) => sw.record(p));
	assert.deepEqual(recs[2].macs, ['02:00:00:00:00:03', '02:00:00:00:00:07']);
	const saved = recs.map((r) => JSON.parse(JSON.stringify(r)));

	now = 200;
	const sw2 = new Switch('g', { now: () => now });
	const qs = [port(), port(), port()];
	for (const i of [2, 0, 1]) sw2.restore(qs[i], saved[i]);
	assert.deepEqual(sw2.peers(), sw.peers());
	assert.equal(qs[0].text.length, 0, 'restoring sends nothing');
	sw2.frame(qs[0], frame(mac(7), mac(1), 2));
	assert.deepEqual([qs[2].tags(), qs[1].tags()], [[2], []], 'forwarding from the records');
	sw2.frame(qs[1], frame(BCAST, mac(3), 3));
	assert.equal(sw2.stats.dropSpoof, 1, 'ownership from the records');
	const late = sw2.join(port());
	assert.ok(late.since > saved[2].since, 'later joins come after the restored ones');
	/* silent: lastSeen from the record's join time until the transport says otherwise */
	now = saved[0].since + 50000;
	qs[1].lastSeen = late.lastSeen = now;
	assert.deepEqual(sw2.silent(40000).map((p) => p.name), ['n1', 'n3']);
});
