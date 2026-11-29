// SPDX-License-Identifier: MIT
// The Cloudflare hub's Durable Object (cf/hub/grid.mjs) under a fake
// DurableObjectState: hibernatable sockets with attachments, messages,
// closes, the auto-response clock and the alarm, and an eviction in the
// middle (a fresh instance over the same sockets) that must rebuild the
// switch: the peers list, MAC ownership and forwarding survive it.
// The hub's _headers (tools/mkcf.mjs) and its Worker routes.
// No wrangler, no network.

import test from 'node:test';
import assert from 'node:assert/strict';
import { GridHub, TIMEOUTMS, ALARMMS, LIMITS } from '../cf/hub/grid.mjs';
import worker, { originOk } from '../cf/hub/worker.mjs';
import { PING, PONG, CLOSE } from '../server/switch.mjs';
import { headersFile, CONTENT_TYPE } from '../tools/mkcf.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** A hibernatable server-side WebSocket as the object sees it; the client's view is `got`. */
class FakeWs {
	constructor() {
		/** @type {(string | Uint8Array)[]} */
		this.got = [];
		this.att = null;
		this.closed = null;
	}
	send(m) {
		if (this.closed) throw new Error('closed');
		this.got.push(typeof m === 'string' ? m : new Uint8Array(m));
	}
	close(code, reason) { this.closed ??= { code, reason }; }
	serializeAttachment(v) {
		const s = structuredClone(v);
		assert.ok(JSON.stringify(s).length < 16384, 'attachment within 16 KiB');
		this.att = s;
	}
	deserializeAttachment() { return this.att === null ? null : structuredClone(this.att); }
	/** the peers lists this socket was sent */
	peers() { return this.got.filter((m) => typeof m === 'string' && m.startsWith('{"t":"peers"')).map((m) => JSON.parse(m).peers); }
	frames() { return this.got.filter((m) => typeof m !== 'string'); }
}

/** A fake DurableObjectState: what the runtime keeps across evictions is the sockets, their attachments and the alarm. */
function fakeCtx() {
	const ctx = {
		sockets: /** @type {FakeWs[]} */ ([]),
		auto: /** @type {Map<FakeWs, Date>} */ (new Map()),
		alarm: /** @type {number | null} */ (null),
		alarmsSet: 0,
		acceptWebSocket(ws) { ctx.sockets.push(ws); },
		getWebSockets() { return ctx.sockets.filter((w) => !w.closed); },
		setWebSocketAutoResponse() {},
		getWebSocketAutoResponseTimestamp(ws) { return ctx.auto.get(ws) ?? null; },
		storage: {
			async getAlarm() { return ctx.alarm; },
			async setAlarm(t) { ctx.alarm = t; ctx.alarmsSet++; },
		},
		/** the runtime answers a ping itself, without the object */
		ping(ws, now) {
			ws.got.push(PONG);
			ctx.auto.set(ws, new Date(now));
		},
	};
	return ctx;
}

const mac = (n) => [2, 0, 0, 0, 0, n];
const macs = (n) => `02:00:00:00:00:${n.toString(16).padStart(2, '0')}`;
function frame(dst, src, tag) {
	const f = new Uint8Array(60);
	f.set(dst, 0);
	f.set(src, 6);
	f[14] = tag;
	return f;
}
const BCAST = [255, 255, 255, 255, 255, 255];
const hello = (n, role, extra = {}) => JSON.stringify({ t: 'hello', mac: macs(n), name: 'n' + n, role, device: { ip: '10.9.0.' + n }, boot: 'b' + n, ...extra });

test('the object switches, keeps the peers list, and survives an eviction', async () => {
	let now = 1e9;
	const ctx = fakeCtx();
	let hub = new GridHub(ctx, {}, { now: () => now });
	const [a, b, c] = [new FakeWs(), new FakeWs(), new FakeWs()];
	assert.equal(await hub.join(a, '192.0.2.1'), null);
	now += 10;
	await hub.join(b, '192.0.2.2');
	now += 10;
	await hub.join(c, '192.0.2.3');
	assert.equal(ctx.alarm, 1e9 + ALARMMS, 'an alarm while ports are connected');
	assert.equal(ctx.alarmsSet, 1);
	await hub.webSocketMessage(a, hello(1, 'first'));
	await hub.webSocketMessage(b, hello(2, 'cpu'));
	await hub.webSocketMessage(c, hello(3, 'term'));
	const list = a.peers().at(-1);
	assert.deepEqual(list.map((p) => [p.name, p.role, p.mac, p.device.ip, p.boot]),
		[['n1', 'first', macs(1), '10.9.0.1', 'b1'], ['n2', 'cpu', macs(2), '10.9.0.2', 'b2'], ['n3', 'term', macs(3), '10.9.0.3', 'b3']]);
	/* b learns c's MAC from a frame; a frame to c is then unicast */
	await hub.webSocketMessage(c, frame(BCAST, mac(3), 1));
	await hub.webSocketMessage(b, frame(mac(3), mac(2), 2));
	assert.deepEqual(c.frames().map((f) => f[14]), [2]);
	assert.deepEqual(a.frames().map((f) => f[14]), [1]);
	/* the attachments hold each port's record */
	assert.deepEqual(a.deserializeAttachment().macs, [macs(1)]);
	assert.equal(b.deserializeAttachment().role, 'cpu');

	/* eviction: a fresh instance over the same sockets, nothing in memory */
	const before = a.peers().length;
	hub = new GridHub(ctx, {}, { now: () => now });
	assert.equal(a.peers().length, before, 'a rebuilt switch tells nobody anything');
	assert.deepEqual(hub.sw.peers(), list, 'the peers list survives, in join order');
	/* MAC ownership survives: a's MAC from c's socket is dropped */
	await hub.webSocketMessage(c, frame(BCAST, mac(1), 3));
	assert.equal(hub.sw.stats.dropSpoof, 1);
	assert.ok(!b.frames().some((f) => f[14] === 3));
	/* forwarding survives: to c's MAC is unicast at once, to b only */
	await hub.webSocketMessage(a, frame(mac(2), mac(1), 4));
	assert.deepEqual(b.frames().map((f) => f[14]), [1, 4]);
	assert.ok(!c.frames().some((f) => f[14] === 4));
	/* a hello after the eviction changes the list for everybody */
	await hub.webSocketMessage(c, hello(3, 'term', { name: 'renamed' }));
	assert.equal(a.peers().at(-1)[2].name, 'renamed');
	/* the API answers from the rebuilt switch */
	const r = await hub.fetch(new Request('https://grid.example/api/grid/g'));
	assert.equal(r.headers.get('content-type'), 'application/json; charset=utf-8');
	assert.deepEqual((await r.json()).peers.map((p) => p.name), ['n1', 'n2', 'renamed']);
	/* a new port joins after the eviction later than everybody */
	const d = new FakeWs();
	now += 10;
	await hub.join(d, '192.0.2.4');
	assert.equal(ctx.alarmsSet, 1, 'the alarm is there already');
	assert.ok(d.peers().at(-1)[3].since > list[2].since);

	/* close: dropped at once, its MACs free */
	hub = new GridHub(ctx, {}, { now: () => now });
	c.closed = { code: 1001 };
	await hub.webSocketClose(c, 1001, '', true);
	assert.deepEqual(a.peers().at(-1).map((p) => p.name), ['n1', 'n2', '']);
	await hub.webSocketMessage(d, frame(BCAST, mac(3), 5));
	assert.equal(hub.sw.owner.get(hub.sw.fdb.keys().next().value) !== undefined, true);
	assert.equal(d.deserializeAttachment().macs[0], macs(3), 'the freed MAC is d\'s now');
	/* bye */
	await hub.webSocketMessage(d, '{"t":"bye"}');
	assert.equal(d.closed.code, 1000);
	assert.deepEqual(a.peers().at(-1).map((p) => p.name), ['n1', 'n2']);
});

test('liveness: pings answered by the runtime keep a port, a silent one goes at the next wake or alarm', async () => {
	let now = 5e9;
	const ctx = fakeCtx();
	let hub = new GridHub(ctx, {}, { now: () => now });
	const live = new FakeWs(), mute = new FakeWs();
	await hub.join(live, '');
	await hub.join(mute, '');
	await hub.webSocketMessage(live, hello(1, 'first'));
	await hub.webSocketMessage(mute, hello(2, 'cpu'));
	/* hibernated: only the runtime sees live's pings */
	for (let t = 0; t < TIMEOUTMS + ALARMMS; t += 10000) {
		now += 10000;
		ctx.ping(live, now);
	}
	hub = new GridHub(ctx, {}, { now: () => now });		/* the alarm wakes a fresh instance */
	await hub.alarm();
	assert.deepEqual(mute.closed, { code: CLOSE.TIMEOUT, reason: `nothing heard from this node for ${TIMEOUTMS / 1000} s` });
	assert.equal(live.closed, null);
	assert.deepEqual(live.peers().at(-1).map((p) => p.name), ['n1']);
	assert.equal(ctx.alarm, now + ALARMMS, 'set again while a port is connected');
	/* the last one leaves: no alarm is set again */
	live.closed = { code: 1000 };
	await hub.webSocketClose(live);
	ctx.alarm = null;
	await hub.alarm();
	assert.equal(ctx.alarm, null, 'an empty grid has no alarm');
});

test('limits: a full grid refuses with 4001, oversized messages close with 1009, control and hello capped', async () => {
	let now = 1;
	const ctx = fakeCtx();
	const hub = new GridHub(ctx, {}, { now: () => now });
	const ws = [];
	for (let i = 0; i < LIMITS.maxPorts; i++) {
		const w = new FakeWs();
		assert.equal(await hub.join(w, ''), null);
		ws.push(w);
	}
	const extra = new FakeWs();
	assert.deepEqual(await hub.join(extra, ''), { code: CLOSE.FULL, reason: `this grid is full (${LIMITS.maxPorts} nodes)` });
	assert.deepEqual(extra.closed, { code: 4001, reason: 'this grid is full (32 nodes)' });
	/* an eviction skips the refused socket (no attachment) */
	const again = new GridHub(ctx, {}, { now: () => now });
	assert.equal(again.sw.conns.size, LIMITS.maxPorts);
	/* a hello's fields are capped, so the attachment stays small */
	await again.webSocketMessage(ws[0], JSON.stringify({ t: 'hello', mac: macs(1), name: 'x'.repeat(500), role: 'r'.repeat(100), boot: 'b'.repeat(100), device: { pad: 'y'.repeat(900) } }));
	const rec = ws[0].deserializeAttachment();
	assert.equal(rec.name.length, 64);
	assert.equal(rec.role.length, 16);
	assert.equal(rec.boot.length, 32);
	assert.equal(rec.device.pad.length, 900);
	assert.ok(JSON.stringify(rec).length < 2048, `record ${JSON.stringify(rec).length} characters`);
	await again.webSocketMessage(ws[1], JSON.stringify({ t: 'hello', device: { pad: 'y'.repeat(2000) } }));
	assert.deepEqual(ws[1].deserializeAttachment().device, {});
	/* a control message over 4096 is ignored; a message over 64 KiB closes */
	await again.webSocketMessage(ws[2], JSON.stringify({ t: 'hello', name: 'big', pad: 'z'.repeat(5000) }));
	assert.equal(ws[2].deserializeAttachment().name, '');
	await again.webSocketMessage(ws[3], new Uint8Array(70000).buffer);
	assert.equal(ws[3].closed.code, 1009);
	assert.equal(again.sw.conns.size, LIMITS.maxPorts - 1);
	/* PING is the runtime's to answer; if it reaches the object it is answered too */
	await again.webSocketMessage(ws[4], PING);
	assert.equal(ws[4].got.at(-1), PONG);
});

test('the Worker: grid ids, the Origin check, plain GETs', async () => {
	const calls = [];
	const env = { GRIDS: { idFromName: (n) => 'id:' + n, get: (id) => ({ fetch: async (req) => { calls.push([id, new URL(req.url).pathname]); return new Response('ok'); } }) } };
	const ws = (url, origin) => new Request(url, { headers: { Upgrade: 'websocket', ...(origin ? { Origin: origin } : {}) } });
	assert.equal((await worker.fetch(new Request('https://grid.example/api/grid/bad%20id'), env)).status, 400);
	assert.equal((await worker.fetch(new Request('https://grid.example/ether/g1'), env)).status, 426);
	assert.equal((await worker.fetch(new Request('https://grid.example/api/other'), env)).status, 404);
	assert.equal(await (await worker.fetch(new Request('https://grid.example/api/grid/g1'), env)).text(), 'ok');
	assert.equal(await (await worker.fetch(ws('https://grid.example/ether/g1'), env)).text(), 'ok', 'no Origin: the Node CLI');
	assert.equal(await (await worker.fetch(ws('https://grid.example/ether/g1', 'https://grid.example'), env)).text(), 'ok');
	assert.deepEqual(calls, [['id:g1', '/api/grid/g1'], ['id:g1', '/ether/g1'], ['id:g1', '/ether/g1']]);
	assert.equal(originOk(ws('https://grid.example/ether/g1', 'https://evil.example'), new URL('https://grid.example/ether/g1')), false);
	assert.equal(originOk(ws('http://localhost:8890/ether/g1', 'http://localhost:8890'), new URL('http://localhost:8890/ether/g1')), true);
});

/**
 * Parse a _headers file as the asset server does: rules in order, each
 * a path pattern (`*` a splat) and its `Name: value` lines, `! Name` unsets.
 * @param {string} text
 */
function parseHeaders(text) {
	/** @type {{ path: string, set: [string, string][], unset: string[] }[]} */
	const rules = [];
	for (const line of text.split('\n')) {
		if (line.trim() === '' || line.trimStart().startsWith('#')) continue;
		if (!/^\s/.test(line)) { rules.push({ path: line.trim(), set: [], unset: [] }); continue; }
		const r = rules.at(-1);
		assert.ok(r, `header line before any rule: ${line}`);
		const t = line.trim();
		if (t.startsWith('!')) { r.unset.push(t.slice(1).trim()); continue; }
		const i = t.indexOf(':');
		assert.ok(i > 0, `not a header line: ${line}`);
		r.set.push([t.slice(0, i).trim(), t.slice(i + 1).trim()]);
	}
	return rules;
}

/**
 * The headers a response for `p` gets from the rules over the asset's own
 * (`base`), as the asset server (workers-shared asset-worker,
 * attachCustomHeaders) applies them: the first matching rule to set a name
 * replaces the asset's value, a later one appends to it.
 * @param {ReturnType<typeof parseHeaders>} rules @param {string} p @param {Record<string, string>} base
 */
function applyHeaders(rules, p, base) {
	const h = new Headers(base), seen = new Set();
	for (const r of rules) {
		const re = new RegExp('^' + r.path.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$');
		if (!re.test(p)) continue;
		for (const n of r.unset) h.delete(n);
		for (const [n, v] of r.set) {
			if (seen.has(n.toLowerCase())) h.append(n, v);
			else { h.set(n, v); seen.add(n.toLowerCase()); }
		}
	}
	return h;
}

test('mkcf _headers: root contents get a type Cloudflare compresses, once, with their caching and isolation headers', () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), '9tab-mkcf-'));
	try {
		const wasm = path.join(dir, '9tab.wasm');
		fs.writeFileSync(wasm, Buffer.alloc(1234));
		const text = headersFile(new Map([['build/9tab.wasm', wasm]]));
		const rules = parseHeaders(text);
		assert.ok(rules.length <= 100, 'at most 100 rules');
		for (const l of text.split('\n')) assert.ok(l.length <= 2000, 'at most 2,000 characters a line');
		/* an extensionless asset comes with no Content-Type and the assets' default caching */
		const base = { ETag: '"x"', 'Cache-Control': 'public, max-age=0, must-revalidate' };
		const h = applyHeaders(rules, '/build/rootfiles/ab/ab0123456789abcdef012345', base);
		assert.equal(CONTENT_TYPE, 'text/plain');
		assert.equal(h.get('content-type'), 'text/plain', 'one type, not joined with another rule\'s');
		assert.equal(h.get('cache-control'), 'public, max-age=31536000, immutable');
		assert.equal(h.get('cross-origin-embedder-policy'), 'require-corp');
		assert.equal(h.get('cross-origin-opener-policy'), 'same-origin');
		assert.equal(h.get('cross-origin-resource-policy'), 'same-origin');
		assert.equal(h.get('x-content-type-options'), 'nosniff');
		/* nothing else has its type or caching changed */
		for (const p of ['/index.html', '/host/node.mjs', '/build/root.files.txt', '/build/9tab.wasm', '/build/rootfiles.txt']) {
			const o = applyHeaders(rules, p, { 'Content-Type': 'application/wasm', 'Cache-Control': 'public, max-age=0, must-revalidate' });
			assert.equal(o.get('content-type'), 'application/wasm', p);
			assert.equal(o.get('cache-control'), 'public, max-age=0, must-revalidate', p);
		}
		assert.equal(applyHeaders(rules, '/build/9tab.wasm', {}).get('x-decoded-length'), '1234');
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('cf/hub/wrangler.jsonc: only /ether/* and /api/* run the Worker', () => {
	const src = fs.readFileSync(new URL('../cf/hub/wrangler.jsonc', import.meta.url), 'utf8');
	const conf = JSON.parse(src.replace(/^\s*\/\/.*$/gm, ''));
	assert.deepEqual(conf.assets.run_worker_first, ['/ether/*', '/api/*']);
	assert.equal(conf.assets.directory, '../../build/cf/hub');
});
