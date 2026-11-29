// SPDX-License-Identifier: MIT
// Names in a grid whatever the order things happen in (node --test): every
// node runs as a tab's worker runs it (host/node.mjs runNode) on a
// createLoopHub(), and each case is checked from inside the grid, with
// ndb/query and rcpu on other nodes: a joiner whose hello comes only after
// its kernel has booted (and so after its DHCP), two joiners racing, a
// joiner's reboot, a joiner leaving and a new one coming, two nodes with
// one name. Needs build/9back.wasm (or -jit) and build/root.tar.gz.

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { Node, missing, PROMPT, TERMPROMPT, IMAGE, WASM, WASMJIT } from "./helpers/console.mjs";
import { createLoopHub } from "../host/ether.mjs";
import { runNode } from "../host/node.mjs";
import { diskFiles } from "../host/rootdisk.mjs";

const JIT = process.env.GRID_JIT !== "0";
const skip = missing(JIT);
const G = "BBBBBBBBBBBBBBBBBBBBBB";
const KEY = "grid-names-test-key-01234";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** a node run by runNode; its console driven like the helper's Node */
class GridNode extends Node {
	/** @param {{ role: 'first'|'cpu'|'term', name: string, port: any, wasm: WebAssembly.Module }} r */
	constructor(r) {
		super({ service: r.role === "term" ? "terminal" : "cpu" });
		this.r = r;
	}

	get shell() { return this.r.role === "term" ? TERMPROMPT : /# $/; }

	async start() {
		const t0 = performance.now();
		const r = this.r;
		this.node = await runNode({
			wasm: r.wasm, jit: JIT, role: r.role, name: r.name, grid: G, key: KEY, port: r.port,
			root: r.role === "first" ? new Uint8Array(fs.readFileSync(IMAGE)) : undefined, rootFiles: r.role === "first" ? diskFiles(IMAGE) ?? undefined : undefined,
			onConsole: (b) => {
				this.text += this.dec.decode(b, { stream: true }).replaceAll("\r\n", "\n");
				for (const w of this.waiters.splice(0)) w();
			},
		});
		this.node.done.then((x) => {
			this.exit = x;
			for (const w of this.waiters.splice(0)) w();
		});
		this.k = { input: (s) => this.node.input(s), stop: () => this.node.stop(), exited: this.node.done };
		await this.until((t) => this.shell.test(t), 0, 240000);
		this.bootms = performance.now() - t0;
		await this.settle();
		return this;
	}

	async settle() {
		await this.quiet(800, 15000);
		await this.type(`prompt=('9b'^'% ' '	')`);
	}

	/** reboot the kernel (runNode boots it again on the same port) and wait for its shell */
	async reboot() {
		const from = this.text.length;
		this.k.input("reboot\n");
		await this.until((t) => /reboot\n/.test(t) && this.shell.test(t), from, 240000);
		await this.settle();
	}

	/** its address, as its own /net/ndb says */
	async ip() {
		return /^ip=(\S+) /.exec(await this.run("sed 1q /net/ndb"))?.[1];
	}
}

describe("grid names on a loop hub", { skip: skip ?? false }, () => {
	const hub = createLoopHub();
	/** @type {GridNode[]} */
	const all = [];
	let wasm;
	/** @param {'first'|'cpu'|'term'} role @param {string} name @param {any} [hello] the port's hello (default: name and role) */
	const node = (role, name, hello) => {
		const port = hub.open({ hello: hello ?? { name, role } });
		const n = new GridNode({ role, name, port, wasm });
		all.push(n);
		return n;
	};
	let fsn;
	/** what node `from` makes of a name: ndb's address, and the address of the machine rcpu reaches */
	async function resolve(from, name) {
		const ip = (await from.run(`ndb/query sys ${name} ip`)).trim();
		const out = await from.run(`rcpu -h ${name} -c 'cat /dev/sysname; echo; sed 1q /net/ndb'`, 120000);
		return { ip, sysname: out.split("\n")[0], at: /^ip=(\S+) /m.exec(out)?.[1] ?? "" };
	}

	before(async () => {
		wasm = await WebAssembly.compile(fs.readFileSync(JIT ? WASMJIT : WASM));
		fsn = node("first", "fs");
		await fsn.start();
		console.log(`# first node to its prompt: ${fsn.bootms.toFixed(0)} ms (${JIT ? "JIT" : "interpreter"})`);
	});
	after(() => {
		for (const n of all) n.stop();
		hub.close();
	});

	let a, b, c;
	test("a joiner whose hello comes after its kernel booted gets a name", async () => {
		// the port says nothing but its role until the kernel is at its prompt (DHCP long done)
		a = node("cpu", "cpu-a", { role: "cpu" });
		await a.start();
		const ip = await a.ip();
		assert.match(ip, /^10\.9\.0\.\d+$/);
		assert.equal((await fsn.run("ndb/query sys cpu-a ip")).trim(), "");
		a.r.port.setHello({ name: "cpu-a" });
		await sleep(200);
		assert.match(await fsn.run("cat /lib/ndb/grid"), new RegExp(`^sys=cpu-a ip=${ip.replace(/\./g, "\\.")} role=cpu$`, "m"));
		assert.deepEqual(await resolve(fsn, "cpu-a"), { ip, sysname: "cpu-a", at: ip });
	});

	test("two joiners racing: each has its own address and name", async () => {
		b = node("cpu", "cpu-b");
		c = node("term", "term-c");
		await Promise.all([b.start(), c.start()]);
		const ib = await b.ip(), ic = await c.ip();
		assert.notEqual(ib, ic);
		assert.notEqual(ib, await a.ip());
		assert.deepEqual(await resolve(a, "cpu-b"), { ip: ib, sysname: "cpu-b", at: ib });
		assert.deepEqual(await resolve(c, "cpu-b"), { ip: ib, sysname: "cpu-b", at: ib });
		assert.deepEqual(await resolve(b, "cpu-a"), { ip: await a.ip(), sysname: "cpu-a", at: await a.ip() });
		assert.equal((await b.run("ndb/query sys term-c ip")).trim(), ic);
		// ndb/cs on a node that resolved names before the file changed sees the change (no refresh)
		assert.match(await a.run("echo 'tcp!term-c!rcpu' | ndb/csquery"), new RegExp(`^> /net/tcp/clone ${ic.replace(/\./g, "\\.")}!17019$`, "m"));
	});

	test("a joiner's reboot keeps its address and its name", async () => {
		const ib = await b.ip();
		await b.reboot();
		assert.equal(await b.ip(), ib);
		assert.deepEqual(await resolve(a, "cpu-b"), { ip: ib, sysname: "cpu-b", at: ib });
	});

	test("a joiner leaves, a new one (another MAC) comes: the old name goes, the new one resolves", async () => {
		const ic = await c.ip();
		c.stop();
		c.r.port.close();
		await sleep(200);
		assert.equal((await a.run("ndb/query sys term-c ip")).trim(), "");
		assert.doesNotMatch(await fsn.run("cat /lib/ndb/grid"), /term-c/);
		const d = node("cpu", "cpu-d");
		await d.start();
		const id = await d.ip();
		assert.notEqual(id, ic, "term-c's lease has not run out");
		assert.deepEqual(await resolve(b, "cpu-d"), { ip: id, sysname: "cpu-d", at: id });
		// one entry per address
		const ips = (await fsn.run("cat /lib/ndb/grid")).split("\n").map((l) => / ip=(\S+) role=\S+$/.exec(l)?.[1]).filter(Boolean);
		assert.equal(new Set(ips).size, ips.length, ips.join(" "));
	});

	test("two nodes with one name: the first keeps it, the second gets an alias and is told", async () => {
		const ia = await a.ip();
		const e = node("cpu", "cpu-a");
		await e.start();
		const ie = await e.ip();
		const alias = `cpu-a-${e.r.port.mac[4].toString(16).padStart(2, "0")}${e.r.port.mac[5].toString(16).padStart(2, "0")}`;
		assert.match(e.text, new RegExp(`9back: another node of the grid has the name cpu-a; the grid's ndb calls this node ${alias}\\n`));
		assert.doesNotMatch(a.text, /another node of the grid/);
		// everyone else: cpu-a is still the first holder; the second answers to its alias
		for (const from of [fsn, b]) {
			assert.deepEqual(await resolve(from, "cpu-a"), { ip: ia, sysname: "cpu-a", at: ia });
			assert.deepEqual(await resolve(from, alias), { ip: ie, sysname: "cpu-a", at: ie });
		}
		// on the second node itself, its own name is itself (/net/ndb comes first in cs's database)
		assert.equal((await e.run("ndb/query sys cpu-a ip")).trim(), ie);
		// and after a reboot, whose DHCP certainly sees its alias entry in the grid's ndb: dhcpd names
		// nobody, so the node keeps its own name (sysname=) in /net/ndb
		await e.reboot();
		assert.equal(await e.ip(), ie);
		assert.match(await e.run("cat /net/ndb"), /^\tsys=cpu-a$/m);
		assert.doesNotMatch(await e.run("cat /net/ndb"), new RegExp(alias));
		assert.equal((await e.run("ndb/query sys cpu-a ip")).trim(), ie);
		assert.deepEqual(await resolve(b, alias), { ip: ie, sysname: "cpu-a", at: ie });
		// the holder leaves: the name passes to the second, which is told
		a.stop();
		a.r.port.close();
		await e.until((t) => t.includes("the grid's ndb calls this node cpu-a again"), 0, 5000);
		assert.deepEqual(await resolve(b, "cpu-a"), { ip: ie, sysname: "cpu-a", at: ie });
		assert.equal((await b.run(`ndb/query sys ${alias} ip`)).trim(), "");
		assert.equal((await e.run("ndb/query sys cpu-a ip")).trim(), ie);
	});
});
