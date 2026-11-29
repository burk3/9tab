// SPDX-License-Identifier: MIT
// gridps and gridstats (root/rc/bin, node --test): a first node, two cpu
// nodes and a terminal with an 800x600 screen on a createLoopHub(). In
// the terminal's rio shell window a background loop runs the command
// files the test drops into the shared root, so the test can look at the
// terminal while gridstats holds the window. gridps lists every node but
// the other terminals, each with its own processes, and reuses its
// connections; a node that stops answering is reported in one line
// within its bound; gridstats runs stats on the grid's nodes, follows a
// cpu node that joins and one that leaves, and an interrupt or Delete
// leaves no stats, no script and no mount behind. The screen is saved as
// build/gridstats-screen.png. Needs build/9back-jit.wasm (SCREEN_JIT=0:
// build/9back.wasm) and build/root.tar.gz.

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { machineNvram } from "../host/rootimage.mjs";
import { Node, missing, ROOT } from "./helpers/console.mjs";
import { ScreenNode, sleep } from "./helpers/screennode.mjs";
import { createLoopHub } from "../host/ether.mjs";
import { firstNode } from "../host/grid.mjs";
import { nodeConf } from "../host/gridconf.mjs";

const JIT = process.env.SCREEN_JIT !== "0";
const skip = missing(JIT);
const G = "SSSSSSSSSSSSSSSSSSSSSS";
/* a fresh key, which no output may show */
const KEY = crypto.randomBytes(18).toString("base64url");
const HOME = "/usr/glenda";
const dec = new TextDecoder();

/** gridps's lines: node -> commands (with -a, their arguments), in the order the nodes came */
function parse(out) {
	/** @type {Map<string, string[]>} */
	const m = new Map();
	const order = [];
	for (const l of out.split("\n")) {
		/* node user pid time time size state command... */
		const f = l.trim().split(/\s+/);
		if (f.length < 8 || !/^\d+$/.test(f[2])) continue;
		if (!m.has(f[0])) { m.set(f[0], []); order.push(f[0]); }
		m.get(f[0]).push(f.slice(7).join(" "));
	}
	return { m, order };
}

describe(`gridps and gridstats on a grid${JIT ? " (JIT)" : ""}`, { skip: skip ?? false, timeout: 30 * 60 * 1000 }, () => {
	const hub = createLoopHub();
	const pf = hub.open({ hello: { name: "fs", role: "first" } });
	const ports = {};
	const nodes = {};
	const first = new Node({
		jit: JIT, service: "cpu", key: KEY, ether: pf,
		confText: nodeConf({ role: "first", name: "fs", grid: G, key: KEY }),
		tree: (t) => {
			const grid = firstNode(t, { name: "fs", mac: pf.mac, key: KEY });
			grid.update(pf.peers);
			pf.onpeers = (l) => grid.update(l);
		},
	});
	const cpu = (name) => {
		ports[name] = hub.open({ hello: { name, role: "cpu" } });
		nodes[name] = new Node({
			jit: JIT, image: false, service: "cpu", key: KEY, ether: ports[name], bootms: 240000,
			confText: nodeConf({ role: "cpu", name, grid: G, key: KEY }),
		});
		return nodes[name];
	};
	cpu("cpu-1");
	cpu("cpu-2");
	const pt = hub.open({ hello: { name: "term-gs", role: "term" } });
	const term = new ScreenNode({
		jit: JIT, image: false, ether: pt, nvram: machineNvram({ key: KEY }), width: 800, height: 600,
		conf: nodeConf({ role: "term", name: "term-gs", grid: G, key: KEY, screen: true }),
	});

	const read = async (p) => first.tree.walk(p) ? dec.decode(await first.tree.readFile(p)) : null;
	/** the grid's ndb entries' names */
	const ndb = async () => [...((await read("/lib/ndb/grid")) ?? "").matchAll(/^sys=(\S+) /gm)].map((m) => m[1]);
	async function waitFor(pred, ms, what) {
		const end = performance.now() + ms;
		for (;;) {
			const v = await pred();
			if (v) return v;
			if (performance.now() > end) throw new Error(`timeout waiting for ${what}; terminal log:\n${term.text.slice(-2000)}`);
			await sleep(250);
		}
	}

	let seq = 0;
	/**
	 * Run rc commands on the terminal through the loop in its shell window
	 * (the shared root carries the command and its output).
	 * @returns {Promise<{ out: string, ms: number }>}
	 */
	async function onTerm(cmd, ms = 120000) {
		const n = ++seq;
		const t0 = performance.now();
		first.tree.writeFile(`${HOME}/gs.cmd.${n}`, cmd + "\n", { uid: "glenda", gid: "glenda" });
		const out = await waitFor(() => read(`${HOME}/gs.done.${n}`).then((d) => d !== null && read(`${HOME}/gs.out.${n}`)), ms, `the terminal to run ${JSON.stringify(cmd)}`);
		assert.ok(!(out || "").includes(KEY), "the key in the output");
		return { out: out || "", ms: performance.now() - t0 };
	}
	/** the terminal's processes, as ps -a gives them: [pid, args] */
	const procs = async () => (await onTerm("ps -a")).out.split("\n").map((l) => /^\s*\S+\s+(\d+)\s+\S+\s+\S+\s+\S+\s+\S+\s+(.*)$/.exec(l)).filter(Boolean).map((m) => [m[1], m[2].trim()]);
	/** the machines of the running gridstats' stats, or null */
	const statsArgs = async () => {
		const p = (await procs()).find(([, a]) => /^stats -l /.test(a));
		return p ? p[1].split(/\s+/).slice(2) : null;
	};

	before(async () => {
		await first.start();
		await Promise.all([nodes["cpu-1"].start(), nodes["cpu-2"].start(), term.start()]);
		await waitFor(async () => ["fs", "cpu-1", "cpu-2", "term-gs"].every((n) => ndb().then((l) => l.includes(n))) && (await ndb()).length === 4, 60000, "the four nodes in /lib/ndb/grid");
		/* the loop: a command file in, its output and a done mark out */
		term.k.text("@{rfork s; n=0; while(){ n=`{echo $n + 1 | hoc}; while(! test -e $home/gs.cmd.$n) sleep 0.3; rc $home/gs.cmd.$n >/tmp/gs.out >[2=1]; cp /tmp/gs.out $home/gs.out.$n; >$home/gs.done.$n }} &\n");
		assert.equal((await onTerm("echo $sysname")).out, "term-gs\n");
	});
	after(() => {
		term.stop();
		for (const n of Object.values(nodes)) n.stop();
		first.stop();
		hub.close();
	});

	test("gridps: every node but the other terminals, each with its own processes", async () => {
		const r1 = await onTerm("gridps; echo status $status");
		const r2 = await onTerm("gridps -a; echo status $status");
		console.log(`# gridps: ${(r1.ms / 1000).toFixed(1)} s with new connections, ${(r2.ms / 1000).toFixed(1)} s on the kept ones`);
		for (const r of [r1, r2]) {
			assert.match(r.out, /^status $/m, r.out);
			const { m, order } = parse(r.out);
			assert.deepEqual([...m.keys()].sort(), ["cpu-1", "cpu-2", "fs", "term-gs"], r.out);
			assert.equal(order[0], "fs", "the first node's first");
			/* grouped: each node's lines together */
			const firsts = r.out.split("\n").map((l) => l.trim().split(/\s+/)).filter((f) => f.length >= 8 && /^\d+$/.test(f[2])).map((f) => f[0]);
			assert.deepEqual(firsts.filter((n, i) => n !== firsts[i - 1]), order, "one block per node");
			/* the first node's own daemons, only there */
			for (const p of ["dhcpd", "keyfs", "authsrv"].filter((p) => m.get("fs").some((x) => x.includes(p))))
				for (const n of ["cpu-1", "cpu-2", "term-gs"]) assert.ok(!m.get(n).some((x) => x.includes(p)), `${p} on ${n}`);
			assert.ok(m.get("fs").some((x) => /dhcpd|keyfs/.test(x)), `fs: ${m.get("fs").join(" ")}`);
			/* the terminal's own: rio and gridps itself */
			assert.ok(m.get("term-gs").some((x) => /\brio\b/.test(x)), `term-gs: ${m.get("term-gs").join(" ")}`);
			for (const n of ["fs", "cpu-1", "cpu-2"]) assert.ok(!m.get(n).some((x) => /\brio\b/.test(x)), `rio on ${n}`);
		}
		/* -a gives the arguments */
		assert.match(r2.out, /^term-gs\s.*\bgridps -a$/m);
		/* the kept connections are reused: no new rcpu connection the second time */
		assert.ok(r2.ms < r1.ms, `${r2.ms} ms after ${r1.ms} ms`);
		/* bad arguments: one line of usage */
		assert.match((await onTerm("gridps -x; gridps x; echo $status")).out, /^usage: gridps \[-anpr\]\nusage: gridps \[-anpr\]\ngridps \d+: usage\n$/);
	});

	test("gridstats: stats on every node; it follows a node that joins and one that leaves", async () => {
		const prior = (await procs()).filter(([, a]) => /^stats\b/.test(a)).map(([p]) => p);
		term.k.text("gridstats\n");
		const a1 = await waitFor(statsArgs, 60000, "gridstats' stats");
		assert.equal(a1[0], "fs");
		assert.deepEqual([...a1].sort(), ["cpu-1", "cpu-2", "fs", "term-gs"]);
		/* its machine procs import the cpu nodes: their stats get data (no hourglass) within a while */
		await sleep(15000);
		const mine = (await procs()).map(([, a]) => a);
		for (const n of ["fs", "cpu-1", "cpu-2"]) assert.ok(mine.includes(`stats [${n}]`), `stats' proc for ${n}`);
		assert.equal((await onTerm("cat /proc/*/ns >[2]/dev/null | grep -c '^mount  /srv/grid\.'")).out, "3\n", "a mount of each kept connection, in stats' machine procs");
		fs.writeFileSync(path.join(ROOT, "build", "gridstats-screen.png"), term.screen.png());

		/* a cpu node joins */
		const c3 = cpu("cpu-3");
		await c3.start();
		await waitFor(() => ndb().then((l) => l.includes("cpu-3")), 60000, "cpu-3 in /lib/ndb/grid");
		const t3 = performance.now();
		const a2 = await waitFor(async () => { const a = await statsArgs(); return a?.includes("cpu-3") && a; }, 15000, "stats on cpu-3");
		console.log(`# cpu-3 joined: stats on ${a2.join(" ")} ${((performance.now() - t3) / 1000).toFixed(1)} s after its ndb entry`);
		assert.deepEqual([...a2].sort(), ["cpu-1", "cpu-2", "cpu-3", "fs", "term-gs"]);

		/* a cpu node leaves */
		nodes["cpu-1"].stop();
		ports["cpu-1"].close();
		delete nodes["cpu-1"];
		await waitFor(() => ndb().then((l) => !l.includes("cpu-1")), 60000, "cpu-1 out of /lib/ndb/grid");
		const t1 = performance.now();
		const a3 = await waitFor(async () => { const a = await statsArgs(); return a && !a.includes("cpu-1") && a; }, 15000, "stats without cpu-1");
		console.log(`# cpu-1 left: stats on ${a3.join(" ")} ${((performance.now() - t1) / 1000).toFixed(1)} s after its ndb entry went`);
		assert.deepEqual([...a3].sort(), ["cpu-2", "cpu-3", "fs", "term-gs"]);
		/* nothing of the stats before is left: one supervisor beside riostart's, no machine proc for cpu-1 */
		await sleep(3000);
		const ps = await procs();
		assert.ok(!ps.some(([, a]) => a === "stats [cpu-1]"), ps.map(([p, a]) => `${p} ${a}`).join("\n"));
		assert.equal(ps.filter(([, a]) => a === "stats [supervisor]").length, 2);

		/* an interrupt ends it: no stats of its own, no script, no mount */
		const r = await onTerm("p=`{ps -a | awk '$NF == \"/bin/gridstats\" { print $2 }'}; echo $#p; echo interrupt >/proc/$p/notepg");
		assert.equal(r.out, "1\n");
		await sleep(3000);
		const left = await procs();
		assert.deepEqual(left.filter(([p, a]) => /^stats\b/.test(a) && !prior.includes(p)), [], "stats procs left");
		assert.deepEqual(left.filter(([, a]) => /gridstats|rimport/.test(a)), [], "scripts left");
		assert.equal((await onTerm("cat /proc/*/ns >[2]/dev/null | grep -c /srv/grid\\.")).out, "0\n");
		/* the kept connections stay, for the next gridps or gridstats */
		assert.match((await onTerm("ls /srv")).out, /^\/srv\/grid\.fs$/m);
	});

	test("gridstats: Delete ends it; without a screen it says so", async () => {
		term.k.text("gridstats\n");
		await waitFor(statsArgs, 60000, "gridstats' stats");
		await sleep(2000);
		term.k.key("Delete", true);
		term.k.key("Delete", false);
		await waitFor(async () => !(await procs()).some(([, a]) => /^stats -l |gridstats/.test(a)), 15000, "gridstats gone after Delete");
		assert.equal((await onTerm("cat /proc/*/ns >[2]/dev/null | grep -c /srv/grid\\.")).out, "0\n");
		assert.match(await first.run("gridstats; echo $status"), /^gridstats: no screen here: run it in a rio window\ngridstats \d+: no screen\n$/, "the first node's console");
		assert.equal(await first.run("gridstats -q x"), "usage: gridstats [-8bcdeEfiIklmnprstwzLY]\n");
	});

	test("gridps: a node that stops answering is reported within its bound; one that left is not listed", async () => {
		/* cpu-2's kernel stops, its port stays: it is still in the grid's ndb */
		nodes["cpu-2"].stop();
		const r1 = await onTerm("gridps; echo status $status");
		console.log(`# cpu-2 not answering: gridps took ${(r1.ms / 1000).toFixed(1)} s`);
		assert.ok(r1.ms < 15000, `${r1.ms} ms`);
		assert.match(r1.out, /^gridps: cpu-2: not answering$/m);
		assert.match(r1.out, /^status gridps \d+: cpu-2$/m);
		assert.deepEqual([...parse(r1.out).m.keys()].sort(), ["cpu-3", "fs", "term-gs"]);
		/* again, on a new connection to it: refused within the bound too */
		const r2 = await onTerm("gridps; echo status $status");
		console.log(`# again: ${(r2.ms / 1000).toFixed(1)} s`);
		assert.ok(r2.ms < 15000, `${r2.ms} ms`);
		assert.match(r2.out, /^gridps: cpu-2: not answering$/m);
		/* it leaves the grid: not listed, no line */
		ports["cpu-2"].close();
		delete nodes["cpu-2"];
		await waitFor(() => ndb().then((l) => !l.includes("cpu-2")), 60000, "cpu-2 out of /lib/ndb/grid");
		const r3 = await onTerm("gridps; echo status $status");
		assert.match(r3.out, /^status $/m, r3.out);
		assert.doesNotMatch(r3.out, /cpu-2/);
		assert.deepEqual([...parse(r3.out).m.keys()].sort(), ["cpu-3", "fs", "term-gs"]);
		assert.doesNotMatch((await onTerm("ls /srv")).out, /\/srv\/grid\.cpu-2/);
		/* on the first node's console too */
		const f = parse(await first.run("gridps"));
		assert.deepEqual([...f.m.keys()].sort(), ["cpu-3", "fs"]);
		assert.equal(f.order[0], "fs");
	});

	test("no console shows the key", () => {
		for (const n of [first, term, ...Object.values(nodes)]) assert.ok(!n.text.includes(KEY), "the key on a console");
	});
});
