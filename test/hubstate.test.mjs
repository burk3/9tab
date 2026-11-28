// SPDX-License-Identifier: MIT
// A grid whose first node keeps its files (node --test): over a real
// server/hub.mjs, a first node with --state (node host/cli.mjs --hub ...
// --role first --state dir) and a terminal that joins it; the first node
// goes and comes back on the same state; the terminal boots again, gets
// the address it had (dhcpd's leases are in the saved tree) and finds the
// file it wrote before. Needs build/9back-jit.wasm (GRID_JIT=0:
// build/9back.wasm) and build/root.tar.gz.

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { Node, missing, ROOT, PROMPT, TERMPROMPT } from "./helpers/console.mjs";
import { createHub } from "../server/hub.mjs";

const JIT = process.env.GRID_JIT !== "0";
const skip = missing(JIT);
const G = "hubstatetest00000000000A";
const KEY = "hub-state-test-key-012345";

/** a node in its own process: the console is its stdin/stdout */
class ProcNode extends Node {
	/** @param {string} url @param {'first'|'cpu'|'term'} role @param {string} name @param {string[]} [extra] */
	constructor(url, role, name, extra = []) {
		super({ service: role === "term" ? "terminal" : "cpu" });
		this.args = [path.join(ROOT, "host", "cli.mjs"), "--hub", url, "--grid", G, "--key", KEY, "--role", role, "--name", name,
			...(JIT ? [] : ["--no-jit"]), ...extra];
		this.err = "";
	}

	async start() {
		this.t0 = performance.now();
		const child = spawn(process.execPath, this.args, { stdio: ["pipe", "pipe", "pipe"] });
		this.child = child;
		child.stdout.on("data", (b) => {
			this.text += this.dec.decode(b, { stream: true }).replaceAll("\r\n", "\n");
			for (const w of this.waiters.splice(0)) w();
		});
		child.stderr.on("data", (b) => {
			this.err += b;
			const m = /cli: \S+ is (\S+)\s*$/.exec(this.err);
			if (m) this.ip = m[1];
		});
		const exited = new Promise((r) => child.on("exit", (code) => r({ reason: "stopped", code })));
		exited.then((r) => {
			this.exit = r;
			for (const w of this.waiters.splice(0)) w();
		});
		this.k = { input: (s) => child.stdin.write(s), stop: () => child.kill(), exited };
		await this.prompt(0);
		this.bootms = performance.now() - this.t0;
		return this;
	}

	/** wait for the shell's prompt after `from`, then take it over */
	async prompt(from) {
		await this.until((t) => (this.o.service === "cpu" ? /# $/ : TERMPROMPT).test(t), from, 240000);
		await this.quiet(800, 15000);
		await this.type(`prompt=('9b'^'% ' '	')`);
	}

	/** Ctrl-]: the CLI stops the kernel, saves the tree and exits */
	async quit() {
		this.k.input("\x1d");
		return this.k.exited;
	}
}

describe("a grid's files survive its first node", { skip: skip ?? false }, () => {
	let hub, url;
	const nodes = [];
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "9back-hubstate-"));
	before(async () => {
		hub = createHub({ root: ROOT });
		const { port } = await hub.listen(0, "127.0.0.1");
		url = `http://127.0.0.1:${port}`;
	});
	after(async () => {
		for (const n of nodes) n.child?.kill();
		await hub?.close?.();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	test("the first node goes and comes back on its state; the joiner boots again onto the same files and address", async () => {
		const first = new ProcNode(url, "first", "fs", ["--state", dir]);
		nodes.push(first);
		await first.start();
		const term = new ProcNode(url, "term", "term-a");
		nodes.push(term);
		await term.start();
		const ip = (await term.run("cat /net/ndb | sed -n 's/^ip=([^ ]*) .*/\\1/p'")).trim();
		assert.match(ip, /^10\.9\.0\.1\d\d$/);
		const ether1 = (await first.run("grep '^sys=fs ' /lib/ndb/grid")).trim();
		assert.equal(await term.run("echo written by the joiner >/usr/glenda/joiner.txt"), "");
		assert.equal(await first.run("cat /usr/glenda/joiner.txt"), "written by the joiner\n");
		const t0 = performance.now();
		const r = await first.quit();
		console.log(`# the first node quit (stop, save, exit) in ${(performance.now() - t0).toFixed(0)} ms, exit ${r.code}`);
		const meta = JSON.parse(fs.readFileSync(path.join(dir, "meta.json"), "utf8"));
		assert.deepEqual(Object.keys(meta).sort(), ["grid", "mac", "name"]);
		await term.until((t) => t.includes("the first node has left the grid"), 0, 30000);

		const from = term.text.length;
		const again = new ProcNode(url, "first", "fs", ["--state", dir]);
		nodes.push(again);
		await again.start();
		assert.equal((await again.run("grep '^sys=fs ' /lib/ndb/grid")).trim(), ether1, "the same MAC");
		await term.until((t) => t.includes("the first node is back"), from, 60000);
		await term.prompt(term.text.indexOf("the first node is back", from));
		assert.equal((await term.run("cat /net/ndb | sed -n 's/^ip=([^ ]*) .*/\\1/p'")).trim(), ip, "the same address");
		assert.equal(await term.run("cat /usr/glenda/joiner.txt"), "written by the joiner\n");
		assert.match(await again.run("cat /lib/ndb/grid"), new RegExp(`^sys=term-a dom=term-a\\.9back ip=${ip.replace(/\./g, "\\.")} role=term$`, "m"));
	});
});
