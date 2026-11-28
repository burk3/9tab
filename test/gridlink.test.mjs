// SPDX-License-Identifier: MIT
// A joiner whose own link to the grid goes and comes back (node --test):
// a first node and a terminal, each its own process (host/cli.mjs --hub),
// on an in-process server/hub.mjs; the terminal reaches the hub through a
// proxy that cuts its link. A short outage: the terminal says it lost
// its connection and is connected again, says nothing about the first
// node, does not reboot, and its root still works. The first node's
// kernel booted again while the terminal was away, or while it was
// connected: the terminal says so and boots again onto the root. Only the
// first node's link cut (it is behind a proxy too): the terminal says it
// left, then that it is back, and carries on with its root. The
// first node really leaving and coming back: as before (gone, then back
// and booting again). GRIDLINK_CUTS=20,120,600 measures outages of those
// many seconds instead of the default 20 (past the first node's TCP
// keepalive, 6 to 8 minutes, the root connection is gone: the terminal
// says so and boots again onto the root); GRIDLINK_INFLIGHT=500 an
// outage that long during a transfer from the first node.
// Needs build/9back-jit.wasm (GRID_JIT=0: build/9back.wasm) and
// build/root.tar.gz.

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { missing, ROOT } from "./helpers/console.mjs";
import { ProcNode, cutProxy } from "./helpers/procnode.mjs";
import { createHub } from "../server/hub.mjs";
import { GONE, BACK, RETURNED, LOST, LINKED, NEWFIRST, RESET } from "../host/follow.mjs";

const skip = missing(process.env.GRID_JIT !== "0");
const G = "gridlinktest0000000000A";
const KEY = "grid-link-test-key-0123";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CUTS = (process.env.GRIDLINK_CUTS ?? "20").split(",").map(Number).filter((n) => n > 0);
const line = (s) => s.trim();
const LOCAL = /^ipnet=grid ip=10.9.0.0 ipmask=255.255.255.0$/m;

describe("a joiner's own link to the grid", { skip: skip ?? false, timeout: 60 * 60 * 1000 }, () => {
	let hub, url, proxy, fproxy, first, term;
	const nodes = [];
	before(async () => {
		hub = createHub({ root: ROOT });
		const { port } = await hub.listen(0, "127.0.0.1");
		url = `http://127.0.0.1:${port}`;
		proxy = await cutProxy(port);
		fproxy = await cutProxy(port);
		first = new ProcNode({ url: fproxy.url, grid: G, key: KEY, role: "first", name: "fs" });
		nodes.push(first);
		await first.start();
		term = new ProcNode({ url: proxy.url, grid: G, key: KEY, role: "term", name: "term-a" });
		nodes.push(term);
		await term.start();
		assert.match(await term.run("cat /lib/ndb/local"), LOCAL);
	});
	after(async () => {
		for (const n of nodes) n.stop();
		await proxy?.close();
		await fproxy?.close();
		await hub?.close?.();
	});

	/** the terminal's console and stderr since a mark */
	const since = (m) => ({ text: term.text.slice(m.text), err: term.err.slice(m.err) });
	const mark = () => ({ text: term.text.length, err: term.err.length });

	for (const s of CUTS) {
		test(`a ${s} s outage of the terminal's link: the root works afterwards, with no reboot while TCP keeps the connection`, async (t) => {
			t.after(() => proxy.restore());
			const m = mark();
			const t0 = performance.now();
			proxy.cut();
			await term.until((t) => t.includes(line(LOST)), m.text, 10000);
			await sleep(s * 1000);
			proxy.restore();
			await term.until((t) => t.includes(line(LINKED)), m.text, 60000);
			console.log(`# ${s} s cut: connected again ${((performance.now() - t0) / 1000 - s).toFixed(1)} s after the cut ended`);
			if (s > 120) {
				/* past TCP's longest backoff the root connection may be gone: then it must be said and booted again */
				const run = term.run("cat /lib/ndb/local", 180000).then((o) => ({ o }), (e) => ({ e }));
				const reset = term.until((t) => t.includes(line(RESET)), m.text, 180000).then(() => "reset", () => null);
				const r = await Promise.race([run, reset]);
				if (r === "reset") {
					console.log(`# ${s} s cut: ${line(RESET)}`);
					await term.reprompt(term.text.indexOf(line(RESET), m.text));
					assert.match(await term.run("cat /lib/ndb/local", 180000), LOCAL);
					assert.ok(!since(m).text.includes(line(GONE)));
					return;
				}
				assert.match(r.o ?? "", LOCAL, String(r.e));
			}
			const r0 = performance.now();
			assert.match(await term.run("cat /lib/ndb/local", 180000), LOCAL);
			assert.equal(await term.run("rcpu -h fs -c 'cat /dev/sysname'", 180000), "fs");
			console.log(`# ${s} s cut: the root and rcpu answered ${((performance.now() - r0) / 1000).toFixed(1)} s after`);
			const d = since(m);
			assert.ok(!d.text.includes(line(GONE)), d.text);
			assert.ok(!d.text.includes(line(NEWFIRST)) && !d.text.includes(line(RESET)), d.text);
			assert.ok(d.text.indexOf(line(LOST)) < d.text.indexOf(line(LINKED)));
			assert.doesNotMatch(d.err, /kernel reboot|booting again/);
		});
	}

	test("a command started during the outage finishes once the link is back", async (t) => {
		t.after(() => proxy.restore());
		const m = mark();
		proxy.cut();
		await term.until((t) => t.includes(line(LOST)), m.text, 10000);
		await sleep(2000);
		const p = term.run("cat /lib/ndb/local", 180000);
		await sleep(15000);
		proxy.restore();
		assert.match(await p, LOCAL);
		assert.doesNotMatch(since(m).err, /kernel reboot|booting again/);
	});

	/*
	 * An outage while the first node is sending. Within TCP's limits the
	 * transfer finishes once the link is back. Past them (MAXBACKMS, 9 min,
	 * or the keepalive) the first node's TCP has given the root connection
	 * up: a read still waiting is interrupted here, its Tflush gets the
	 * first node's reset, and the host boots the terminal again.
	 */
	const INFLIGHT = Number(process.env.GRIDLINK_INFLIGHT ?? 0);
	test(`a ${INFLIGHT} s outage during a transfer from the first node`, { skip: INFLIGHT > 0 ? false : "GRIDLINK_INFLIGHT=seconds runs it" }, async (t) => {
		t.after(() => proxy.restore());
		assert.equal(await first.run("dd -if /dev/zero -of /usr/glenda/big -bs 65536 -count 512 >[2]/dev/null; echo -n ok"), "ok");
		console.log(`# ${(await term.run("ls -l /usr/glenda/big")).trim()}`);
		const m = mark();
		term.k.input("for(i in `{seq 40}) cat /usr/glenda/big >/dev/null; echo xfer^done\n");
		await sleep(3000);
		proxy.cut();
		await term.until((t) => t.includes(line(LOST)), m.text, 10000);
		assert.ok(!since(m).text.includes("xferdone\n"), "the transfer was still running when the link went");
		await sleep(INFLIGHT * 1000);
		proxy.restore();
		await term.until((t) => t.includes(line(LINKED)), m.text, 60000);
		await sleep(70000);	/* a retransmission backed off to 64 s gets through, if anyone still has the connection */
		if (since(m).text.includes(line(RESET))) {
			console.log(`# ${INFLIGHT} s cut during a transfer: ${line(RESET)} (by itself, within 70 s of the link's return)`);
			await term.reprompt(term.text.lastIndexOf(line(RESET)));
		} else if (since(m).text.includes("xferdone\n")) {
			console.log(`# ${INFLIGHT} s cut during a transfer: the transfer finished afterwards, no reboot`);
		} else {
			console.log(`# ${INFLIGHT} s cut during a transfer: still waiting 70 s after the link is back; interrupting`);
			term.k.input("\x7f");
			await term.until((t) => t.includes(line(RESET)), m.text, 60000);
			console.log(`# ${INFLIGHT} s cut during a transfer: ${line(RESET)}`);
			await term.reprompt(term.text.lastIndexOf(line(RESET)));
		}
		console.log(`# console since the cut:\n${since(m).text.replace(/^/gm, "# ")}`);
		assert.match(await term.run("cat /lib/ndb/local"), LOCAL);
		assert.equal(await term.run("rcpu -h fs -c 'cat /dev/sysname'"), "fs");
	});

	test("only the first node's link is cut, for longer than the hub's timeout: the terminal waits, then carries on", async (t) => {
		t.after(() => fproxy.restore());
		const m = mark();
		fproxy.cut();
		await term.until((t) => t.includes(line(GONE)), m.text, 30000);
		await sleep(25000);
		fproxy.restore();
		await term.until((t) => t.includes(line(RETURNED)), m.text, 90000);
		assert.match(await term.run("cat /lib/ndb/local", 180000), LOCAL);
		assert.equal(await term.run("rcpu -h fs -c 'cat /dev/sysname'", 180000), "fs");
		const d = since(m);
		assert.ok(!d.text.includes(line(BACK)) && !d.text.includes(line(RESET)) && !d.text.includes(line(LOST)), d.text);
		assert.doesNotMatch(d.err, /kernel reboot|booting again/);
	});

	test("the first node's kernel boots again while the terminal is away: the terminal boots again onto the root", async (t) => {
		t.after(() => proxy.restore());
		const m = mark();
		proxy.cut();
		await term.until((t) => t.includes(line(LOST)), m.text, 10000);
		const f0 = first.text.length;
		first.k.input("reboot\n");
		await first.reprompt(f0 + 1);
		proxy.restore();
		await term.until((t) => t.includes(line(NEWFIRST)), m.text, 60000);
		const at = term.text.lastIndexOf(line(NEWFIRST));
		await term.reprompt(at);
		const d = since(m);
		assert.ok(d.text.indexOf(line(LINKED)) < d.text.indexOf(line(NEWFIRST)), d.text);
		assert.ok(!d.text.includes(line(GONE)), d.text);
		assert.match(d.err, /cli: booting again/);
		assert.match(await term.run("cat /lib/ndb/local"), LOCAL);
		assert.equal(await term.run("rcpu -h fs -c 'cat /dev/sysname'"), "fs");
	});

	test("the first node's kernel boots again while the terminal is connected: the terminal boots again onto the root", async () => {
		const m = mark();
		const f0 = first.text.length;
		first.k.input("reboot\n");
		await term.until((t) => t.includes(line(NEWFIRST)), m.text, 60000);
		await first.reprompt(f0 + 1);
		await term.reprompt(term.text.lastIndexOf(line(NEWFIRST)));
		const d = since(m);
		assert.ok(!d.text.includes(line(GONE)) && !d.text.includes(line(LOST)), d.text);
		assert.match(await term.run("cat /lib/ndb/local"), LOCAL);
		assert.equal(await term.run("rcpu -h fs -c 'cat /dev/sysname'"), "fs");
	});

	test("the first node really leaves and comes back: gone, then back and booting again", async () => {
		const m = mark();
		first.stop();
		await first.k.exited;
		await term.until((t) => t.includes(line(GONE)), m.text, 30000);
		first = new ProcNode({ url: fproxy.url, grid: G, key: KEY, role: "first", name: "fs" });
		nodes.push(first);
		await first.start();
		await term.until((t) => t.includes(line(BACK)), m.text, 60000);
		await term.reprompt(term.text.lastIndexOf(line(BACK)));
		const d = since(m);
		assert.ok(d.text.indexOf(line(GONE)) < d.text.indexOf(line(BACK)));
		assert.ok(!d.text.includes(line(LOST)), "the terminal's own link stayed up");
		assert.match(await term.run("cat /lib/ndb/local"), LOCAL);
	});
});
