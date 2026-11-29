// SPDX-License-Identifier: MIT
// chat (root/rc/bin/chat, node --test): a grid on a loop hub, a first
// node, a cpu node and a terminal without a screen, chat typed on each
// console. A line sent on one node shows on the other two as
// `name: text`, once, and not again on its own; three nodes sending at
// once lose and tear nothing in the shared, append-only log; a chat
// started later shows the history's tail first; an outage of the
// network loses and repeats nothing; ending chat (end of input or
// Delete) leaves none of its processes behind. Needs build/9back-jit.wasm
// (CHAT_JIT=0: build/9back.wasm) and build/root.tar.gz.

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { Node, missing } from "./helpers/console.mjs";
import { createLoopHub } from "../host/ether.mjs";
import { firstNode } from "../host/grid.mjs";
import { nodeConf } from "../host/gridconf.mjs";
import { DMAPPEND } from "../host/rootfs.mjs";

const JIT = process.env.CHAT_JIT !== "0";
const skip = missing(JIT);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const G = "ChatTestGridIdentifier01";
const KEY = "chat-test-key-0123456789abc";
const LOG = "/usr/glenda/lib/chat";
/** a line must reach the other nodes within this (the follower reads once a second) */
const BOUND = 5000;
/* the follower's programs, and the ramfs it runs them from */
const PROCS = ["awk", "tail", "cat", "sleep", "ramfs"];

describe(`chat over the grid's shared root${JIT ? " (JIT)" : ""}`, { skip: skip ?? false, timeout: 20 * 60 * 1000 }, () => {
	const hub = createLoopHub();
	const pf = hub.open({ hello: { name: "fs", role: "first" } });
	const pc = hub.open({ hello: { name: "cpu-c", role: "cpu" } });
	const pt = hub.open({ hello: { name: "term-c", role: "term" } });
	const first = new Node({
		jit: JIT, service: "cpu", key: KEY, ether: pf,
		confText: nodeConf({ role: "first", name: "fs", grid: G, key: KEY }),
		tree: (t) => {
			const grid = firstNode(t, { name: "fs", mac: pf.mac, key: KEY });
			grid.update(pf.peers);
			pf.onpeers = (l) => grid.update(l);
		},
	});
	const cpu = new Node({
		jit: JIT, image: false, service: "cpu", key: KEY, ether: pc, bootms: 180000,
		confText: nodeConf({ role: "cpu", name: "cpu-c", grid: G, key: KEY }),
	});
	const term = new Node({
		jit: JIT, image: false, service: "terminal", key: KEY, ether: pt, bootms: 180000,
		confText: nodeConf({ role: "term", name: "term-c", grid: G, key: KEY }),
	});
	/** @type {Record<string, Node>} */
	const nodes = { fs: first, "cpu-c": cpu, "term-c": term };
	const names = Object.keys(nodes);
	const log = () => new TextDecoder().decode(first.tree.readFile(LOG));
	/** console text since chat started on each node */
	const from = /** @type {Record<string, number>} */ ({});
	/** the follower's processes on a node, by program */
	const procs = async (n) => {
		const ps = await n.run("ps");
		return Object.fromEntries(PROCS.map((p) => [p, ps.split("\n").filter((l) => l.endsWith(" " + p)).length]));
	};
	/** @type {Record<string, Record<string, number>>} */
	const base = {};
	/** start chat on a node's console; it has shown the history once its console is quiet */
	const start = async (name, args = "") => {
		const n = nodes[name];
		from[name] = n.text.length;
		n.k.input(`chat${args}\n`);
		await n.until((t) => t.startsWith(`chat${args}\n`), from[name], 10000);
		await sleep(3000);
		await n.quiet(1000, 20000);
	};
	/** end chat with end of input (or a Delete) and wait for the shell's prompt */
	const end = async (name, key = "\x04") => {
		const n = nodes[name];
		const at = n.text.length;
		n.k.input(key);
		await n.until((t) => t.endsWith("9b% "), at, 20000);
		await n.quiet(1000, 10000);
	};

	before(async () => {
		await first.start();
		await Promise.all([cpu.start(), term.start()]);
		for (const k of names) base[k] = await procs(nodes[k]);
	});
	after(() => {
		for (const n of Object.values(nodes)) n.stop();
		hub.close();
	});

	test("a line from each node shows on the other two, once, as name: text", async () => {
		assert.equal(first.tree.walk(LOG), null, "no log before the first chat");
		for (const k of names) await start(k);
		const n = first.tree.walk(LOG);
		assert.ok(n && (n.mode & DMAPPEND), "chat made the log append-only");
		for (const k of names) {
			const msg = `hello from ${k}, with  two spaces and ü`;
			const t0 = performance.now();
			nodes[k].k.input(msg + "\n");
			const others = names.filter((j) => j !== k);
			const ms = await Promise.all(others.map(async (j) => {
				await nodes[j].until((t) => t.includes(`${k}: ${msg}\n`), from[j], BOUND);
				return Math.round(performance.now() - t0);
			}));
			console.log(`# ${k} -> ${others.map((j, i) => `${j} ${ms[i]} ms`).join(", ")}`);
		}
		/* an empty line sends nothing; a line too long for one write is refused in one line */
		nodes["cpu-c"].k.input("\n");
		nodes["cpu-c"].k.input("x".repeat(1200) + "\n");
		await nodes["cpu-c"].until((t) => t.includes("chat: not sent: longer than 1000 characters\n"), from["cpu-c"], BOUND);
		await sleep(2500);
		for (const j of names) {
			const t = nodes[j].text.slice(from[j]);
			for (const k of names) {
				const line = `${k}: hello from ${k}, with  two spaces and ü\n`;
				const count = t.split(line).length - 1;
				/* its own console shows only what was typed (kbdfs's echo) */
				assert.equal(count, j === k ? 0 : 1, `${j} shows "${line.trim()}" ${count} times:\n${t}`);
			}
		}
		const lines = log().split("\n").filter(Boolean);
		assert.deepEqual(lines, names.map((k) => `${k}: hello from ${k}, with  two spaces and ü`));
	});

	test("an outage of the network: lines come late, none lost or repeated", async () => {
		const sends = [pf, pc, pt].map((p) => p.send);
		const cut = (on) => [pf, pc, pt].forEach((p, i) => { p.send = on ? () => true : sends[i]; });
		const before = log();
		cut(true);
		try {
			nodes["cpu-c"].k.input("during the outage\n");
			nodes.fs.k.input("fs during the outage\n");
			await sleep(12000);
		} finally {
			cut(false);
		}
		await nodes["term-c"].until((t) => t.includes("cpu-c: during the outage\n") && t.includes("fs: fs during the outage\n"), from["term-c"], 60000);
		await nodes["cpu-c"].until((t) => t.includes("fs: fs during the outage\n"), from["cpu-c"], 60000);
		await sleep(3000);
		for (const j of names) {
			const t = nodes[j].text.slice(from[j]);
			for (const k of ["cpu-c", "fs"]) {
				const line = k === "fs" ? "fs: fs during the outage\n" : "cpu-c: during the outage\n";
				assert.equal(t.split(line).length - 1, j === k ? 0 : 1, `${j}: ${line.trim()}`);
			}
		}
		const added = log().slice(before.length).split("\n").filter(Boolean).sort();
		assert.deepEqual(added, ["cpu-c: during the outage", "fs: fs during the outage"]);
	});

	test("ending chat leaves no process of it behind", async () => {
		await end("fs");
		await end("cpu-c", "\x7f");	/* Delete: an interrupt */
		await end("term-c");
		for (const k of names) assert.deepEqual(await procs(nodes[k]), base[k], k);
	});

	test("three nodes sending at once: every line whole, none lost", async () => {
		const before = log().split("\n").filter(Boolean).length;
		/* each chat is running when its input waits for the same file; then 20 lines come as fast as they can */
		const runs = names.map((k) => nodes[k].run(
			"{ while(! test -f /usr/glenda/go) sleep 0.01; seq 20 | sed 's/^/burst '$sysname' /;s/$/ ...................................................../' } | chat >/dev/null",
			120000));
		await sleep(3000);
		first.tree.writeFile("/usr/glenda/go", new Uint8Array(0));
		await Promise.all(runs);
		const all = log();
		assert.ok(all.endsWith("\n"), "the log ends with a whole line");
		const lines = all.split("\n").slice(0, -1);
		const burst = lines.slice(before);
		assert.equal(burst.length, 60, `the log's new lines:\n${burst.join("\n")}`);
		for (const k of names) {
			const mine = burst.filter((l) => l.startsWith(`${k}: `));
			assert.deepEqual(mine, Array.from({ length: 20 }, (_, i) => `${k}: burst ${k} ${i + 1} .....................................................`), k);
		}
		let switches = 0;
		for (let i = 1; i < burst.length; i++) if (burst[i].split(":")[0] !== burst[i - 1].split(":")[0]) switches++;
		console.log(`# 60 lines, ${switches} changes of sender in the log`);
		for (const k of names) assert.deepEqual(await procs(nodes[k]), base[k], `${k} after the burst`);
	});

	test("a chat started later shows the history's tail first, under a name of its own", async () => {
		const tail = log().split("\n").filter(Boolean).slice(-20);
		await start("cpu-c", " bob");
		const shown = nodes["cpu-c"].text.slice(from["cpu-c"]).split("\n").slice(1, 21);
		assert.deepEqual(shown, tail);
		nodes["cpu-c"].k.input("hi, I am bob\n");
		await sleep(2500);
		assert.ok(log().endsWith("bob: hi, I am bob\n"));
		await end("cpu-c");
		assert.deepEqual(await procs(cpu), base["cpu-c"]);
	});
});
