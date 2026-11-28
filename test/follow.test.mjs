// SPDX-License-Identifier: MIT
// host/follow.mjs: a joiner's host follows the first node in the grid view
// and its own link, and sees the first node reset its root connection
// (node --test).

import { test } from "node:test";
import assert from "node:assert/strict";
import { Worker } from "node:worker_threads";
import { createLoopHub, openEther } from "../host/ether.mjs";
import { followFirst, watchRootReset, tcpIn } from "../host/follow.mjs";
import { createHub } from "../server/hub.mjs";
import { cutProxy } from "./helpers/procnode.mjs";

const tick = () => new Promise((r) => setTimeout(r, 10));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** @param {() => boolean} p */
async function until(p, ms = 10000) {
	const end = Date.now() + ms;
	while (!p()) {
		if (Date.now() > end) throw new Error("timeout");
		await sleep(10);
	}
}
const handlers = (ev) => ({
	onGone: () => ev.push("gone"), onBack: () => ev.push("back"), onLost: () => ev.push("lost"),
	onLinked: () => ev.push("linked"), onNewFirst: () => ev.push("new"),
});

test("gone when the first node leaves, back when one returns; a late first sighting is neither", async () => {
	const hub = createLoopHub();
	const j = hub.open({ hello: { name: "cpu-1", role: "cpu" } });
	const ev = [];
	let peersSeen = 0;
	j.onpeers = () => peersSeen++;
	const f = followFirst(j, { onGone: () => ev.push("gone"), onBack: () => ev.push("back") });
	const first = hub.open({ hello: { name: "fs", role: "first" } });
	await tick();
	assert.deepEqual(ev, []);
	assert.ok(f.present);
	first.close();
	await tick();
	assert.deepEqual(ev, ["gone"]);
	const again = hub.open({ hello: { name: "fs", role: "first" } });
	await tick();
	assert.deepEqual(ev, ["gone", "back"]);
	assert.ok(peersSeen >= 3, "the port's own onpeers still runs");
	f.stop();
	again.close();
	await tick();
	assert.deepEqual(ev, ["gone", "back"]);
	hub.close();
});

/** a port that loses its link the way a WebSocket port does: state first, then an empty list */
function fakePort(peers) {
	const p = {
		state: "open", onstate: null, peers, onpeers: null,
		set(s, list) {
			if (s !== p.state) { p.state = s; p.onstate?.(s); }
			if (list) { p.peers = list; p.onpeers?.(list); }
		},
	};
	return p;
}
const me = { id: "j", role: "term", boot: "j1" };
const fs1 = { id: "f", role: "first", boot: "b1" };

test("this node's own link: lost and linked, nothing about the first node; its new kernel boots this one again", () => {
	const p = fakePort([fs1, me]);
	const ev = [];
	let states = 0;
	p.onstate = () => states++;
	const f = followFirst(p, handlers(ev));
	p.set("connecting", []);
	assert.deepEqual(ev, ["lost"]);
	assert.ok(f.away && f.present === true, "an empty list while away says nothing");
	p.set("connecting", []);
	p.set("open");
	assert.deepEqual(ev, ["lost"], "open alone is not the grid yet");
	p.set("open", [{ ...fs1, id: "f2" }, { ...me, id: "j2" }]);	/* the first node's socket reconnected too: same kernel */
	assert.deepEqual(ev, ["lost", "linked"]);
	assert.equal(states, 2, "the port's own onstate still runs");
	// away again; the first node's kernel booted again meanwhile
	p.set("connecting", []);
	p.set("open", [{ ...fs1, boot: "b2" }, me]);
	assert.deepEqual(ev, ["lost", "linked", "lost", "linked", "new"]);
	// while connected: its kernel boots again
	p.set("open", [{ ...fs1, boot: "b3" }, me]);
	assert.deepEqual(ev.slice(5), ["new"]);
	// away, and the first node left meanwhile: gone, then back as before
	p.set("connecting", []);
	p.set("open", [me]);
	assert.deepEqual(ev.slice(6), ["lost", "linked", "gone"]);
	p.set("open", [{ ...fs1, boot: "" }, me]);
	assert.deepEqual(ev.slice(9), ["back"]);
	p.set("open", [{ ...fs1, boot: "b4" }, me]);
	assert.deepEqual(ev.slice(9), ["back"], "the returned first node's first boot is not a new one");
	// a first node with no boot yet (its host has not started its kernel) decides nothing until it has one
	p.set("connecting", []);
	p.set("open", [{ ...fs1, boot: "" }, me]);
	assert.deepEqual(ev.slice(10), ["lost", "linked"]);
	p.set("open", [{ ...fs1, boot: "b5" }, me]);
	assert.deepEqual(ev.slice(10), ["lost", "linked", "new"]);
	f.stop();
	p.set("connecting", []);
	assert.equal(ev.length, 13);
});

test("the first node gone and back: the same kernel boot carries on, a new one or none boots again", () => {
	const p = fakePort([fs1, me]);
	const ev = [];
	const f = followFirst(p, { ...handlers(ev), onReturned: () => ev.push("returned") });
	// its own link dropped (its socket reconnects: a new hub id, the same boot)
	p.set("open", [me]);
	p.set("open", [{ ...fs1, id: "f2" }, me]);
	assert.deepEqual(ev, ["gone", "returned"]);
	p.set("open", [{ ...fs1, id: "f2" }, me]);
	assert.deepEqual(ev, ["gone", "returned"], "nothing more while it stays");
	// a first node with another boot
	p.set("open", [me]);
	p.set("open", [{ ...fs1, id: "f3", boot: "b9" }, me]);
	assert.deepEqual(ev.slice(2), ["gone", "back"]);
	// a first node that has not announced a boot (a new tab still loading)
	p.set("open", [me]);
	p.set("open", [{ ...fs1, id: "f4", boot: "" }, me]);
	assert.deepEqual(ev.slice(4), ["gone", "back"]);
	// ... and when it then announces one, that is its first, not a new kernel
	p.set("open", [{ ...fs1, id: "f4", boot: "b10" }, me]);
	assert.equal(ev.length, 6);
	// while this node is away too: gone when its link is back, then the same boot returning carries on
	p.set("connecting", []);
	p.set("open", [me]);
	p.set("open", [{ ...fs1, id: "f5", boot: "b10" }, me]);
	assert.deepEqual(ev.slice(6), ["lost", "linked", "gone", "returned"]);
	f.stop();
});

test("a WebSocket port through a hub server whose link is cut: lost, linked, never gone", async (t) => {
	const hub = createHub({ root: ".", log: () => {} });
	const { port } = await hub.listen(0, "127.0.0.1");
	const proxy = await cutProxy(port);
	const grid = "followtest000000000000";
	const backoff = { min: 50, max: 200 };
	const first = openEther({ transport: "ws", url: `http://127.0.0.1:${port}`, grid, backoff, hello: { name: "fs", role: "first", boot: "b1" } });
	const j = openEther({ transport: "ws", url: proxy.url, grid, backoff, hello: { name: "term", role: "term" } });
	t.after(async () => {
		first.close();
		j.close();
		await proxy.close();
		await hub.close();
	});
	await until(() => j.peers.length === 2 && j.peers.some((p) => p.role === "first" && p.boot === "b1"));
	const ev = [];
	const f = followFirst(j, handlers(ev));
	proxy.cut();
	await until(() => ev.length === 1);
	await sleep(500);
	assert.deepEqual(ev, ["lost"]);
	assert.deepEqual(j.peers, []);
	proxy.restore();
	await until(() => ev.length === 2);
	assert.deepEqual(ev, ["lost", "linked"]);
	await until(() => j.peers.length === 2);
	assert.deepEqual(ev, ["lost", "linked"]);
	// the first node's kernel boots again while this node is away
	proxy.cut();
	await until(() => ev.length === 3);
	first.setHello({ boot: "b2" });
	await sleep(200);
	proxy.restore();
	await until(() => ev.length === 5);
	assert.deepEqual(ev, ["lost", "linked", "lost", "linked", "new"]);
	f.stop();
});

test("a BroadcastChannel port whose thread was frozen: lost and linked, not gone; a first node that left meanwhile is gone", async (t) => {
	const hubName = "followfreeze" + Math.random().toString(16).slice(2);
	const presence = { interval: 100, expire: 400 };
	const first = openEther({ hub: hubName, presence, hello: { name: "fs", role: "first", boot: "b1" } });
	const w = new Worker(`
		const { parentPort, workerData } = require("node:worker_threads");
		(async () => {
			const { openEther } = await import(workerData.ether);
			const { followFirst } = await import(workerData.follow);
			const p = openEther({ hub: workerData.hub, presence: workerData.presence, hello: { name: "term", role: "term" } });
			const ev = (e) => parentPort.postMessage(e);
			const wait = () => new Promise((r) => { const i = setInterval(() => { if (p.peers.some((q) => q.role === "first")) { clearInterval(i); r(); } }, 10); });
			await wait();
			followFirst(p, { onGone: () => ev("gone"), onBack: () => ev("back"), onLost: () => ev("lost"), onLinked: () => ev("linked"), onNewFirst: () => ev("new") });
			ev("ready");
			parentPort.on("message", (m) => {
				if (m === "freeze") Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);
				if (m === "close") { p.close(); parentPort.close(); }
			});
		})();
	`, { eval: true, workerData: { hub: hubName, presence, ether: new URL("../host/ether.mjs", import.meta.url).href, follow: new URL("../host/follow.mjs", import.meta.url).href } });
	const ev = [];
	w.on("message", (m) => ev.push(m));
	t.after(async () => {
		first.close();
		w.postMessage("close");
		await w.terminate();
	});
	await until(() => ev.includes("ready"));
	w.postMessage("freeze");
	await until(() => ev.length === 3, 5000);
	await sleep(1000);
	assert.deepEqual(ev, ["ready", "lost", "linked"]);
	// frozen again, and the first node leaves meanwhile (its bye is lost on the frozen thread too, or not: either way it is gone)
	w.postMessage("freeze");
	await sleep(100);
	first.close();
	await until(() => ev.length === 6, 5000);
	assert.deepEqual(ev, ["ready", "lost", "linked", "lost", "linked", "gone"]);
});

/** an ethernet frame with an IPv4 TCP header */
function seg(srcMac, src, dst, sport, dport, flags) {
	const f = new Uint8Array(14 + 20 + 20);
	f.set([2, 0, 0, 0, 0, 9], 0);
	f.set(srcMac, 6);
	f[12] = 8; f[13] = 0;
	f[14] = 0x45; f[16] = 0; f[17] = 40; f[22] = 64; f[23] = 6;
	f.set(src.split(".").map(Number), 26);
	f.set(dst.split(".").map(Number), 30);
	f[34] = sport >> 8; f[35] = sport & 255; f[36] = dport >> 8; f[37] = dport & 255;
	f[46] = 0x50; f[47] = flags;
	return f;
}

test("a reset of the root connection, and nothing else, is a dead root", async () => {
	const hub = createLoopHub();
	const j = hub.open({ hello: { role: "term" } });
	const fp = hub.open({ hello: { role: "first" } });
	let resets = 0;
	const w = watchRootReset(j, () => resets++);
	const me = "10.9.0.100", FS = "10.9.0.1";
	const SYN = 2, ACK = 16, RST = 4, FIN = 1;
	const fromFirst = (sport, dport, fl) => { fp.send(seg(fp.mac, FS, me, sport, dport, fl)); return tick(); };
	assert.deepEqual(tcpIn(seg(j.mac, me, FS, 1234, 17020, SYN)), { src: me, dst: FS, sport: 1234, dport: 17020, flags: SYN });
	// a reset of an attempt the first node never accepted is not one (no SYN-ACK yet)
	j.send(seg(j.mac, me, FS, 5000, 17020, SYN));
	await fromFirst(17020, 5000, RST | ACK);
	assert.equal(resets, 0);
	// a boot attempt the first node closed (a FIN): its later reset is not one either
	j.send(seg(j.mac, me, FS, 5001, 17020, SYN));
	await fromFirst(17020, 5001, SYN | ACK);
	assert.ok(w.established);
	await fromFirst(17020, 5001, FIN | ACK);
	await fromFirst(17020, 5001, RST);
	assert.equal(resets, 0);
	// the root connection: resets from other ports or for other connections are not it
	j.send(seg(j.mac, me, FS, 5002, 17020, SYN));
	await fromFirst(17020, 5002, SYN | ACK);
	await fromFirst(17019, 5002, RST);
	await fromFirst(17020, 5003, RST);
	fp.send(seg(fp.mac, "10.9.0.7", me, 17020, 5002, RST));
	await tick();
	assert.equal(resets, 0);
	await fromFirst(17020, 5002, RST | ACK);
	assert.equal(resets, 1);
	await fromFirst(17020, 5002, RST | ACK);
	assert.equal(resets, 1, "once");
	// a new kernel boot forgets the connection
	j.send(seg(j.mac, me, FS, 5004, 17020, SYN));
	await fromFirst(17020, 5004, SYN | ACK);
	w.reset();
	await fromFirst(17020, 5004, RST);
	assert.equal(resets, 1);
	// this node's own TCP resetting the root connection (it timed out here): a dead root too
	j.send(seg(j.mac, me, FS, 5005, 17020, SYN));
	await fromFirst(17020, 5005, SYN | ACK);
	j.send(seg(j.mac, me, FS, 5006, 17020, RST));	/* another connection */
	assert.equal(resets, 1);
	j.send(seg(j.mac, me, FS, 5005, 17020, RST));
	assert.equal(resets, 2);
	// ... but not one that ended with its FIN
	j.send(seg(j.mac, me, FS, 5007, 17020, SYN));
	await fromFirst(17020, 5007, SYN | ACK);
	j.send(seg(j.mac, me, FS, 5007, 17020, FIN | ACK));
	j.send(seg(j.mac, me, FS, 5007, 17020, RST));
	assert.equal(resets, 2);
	hub.close();
});
