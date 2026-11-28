// SPDX-License-Identifier: MIT
/**
 * Grid nodes as phones and tabs run them, for tests: each node its own
 * Node process (node host/cli.mjs --hub ..., host/node.mjs as a tab's
 * worker runs it), its console on stdin/stdout; and a TCP proxy that can
 * cut one node's link to the hub server and give it back.
 */

import path from "node:path";
import net from "node:net";
import { spawn } from "node:child_process";
import { Node, ROOT, TERMPROMPT } from "./console.mjs";

/** a node in its own process: the console is its stdin/stdout */
export class ProcNode extends Node {
	/**
	 * @param {{ url: string, grid: string, key: string, role: 'first'|'cpu'|'term', name: string }} g
	 */
	constructor(g) {
		super({ service: g.role === "term" ? "terminal" : "cpu" });
		/* the key goes on the command line of a child process only (never printed) */
		this.args = [path.join(ROOT, "host", "cli.mjs"), "--hub", g.url, "--grid", g.grid, "--key", g.key, "--role", g.role, "--name", g.name,
			...(process.env.GRID_JIT === "0" ? ["--no-jit"] : [])];
		this.err = "";
	}

	get shell() { return this.o.service === "cpu" ? /# $/ : TERMPROMPT; }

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
			const m = /cli: \S+ is (\S+)/.exec(this.err);
			if (m) this.ip = m[1];
			for (const w of this.waiters.splice(0)) w();
		});
		const exited = new Promise((r) => child.on("exit", (code) => r({ reason: "stopped", code })));
		exited.then((r) => {
			this.exit = r;
			for (const w of this.waiters.splice(0)) w();
		});
		this.k = { input: (s) => child.stdin.write(s), stop: () => child.kill(), exited };
		await this.reprompt(0, 240000);
		this.bootms = performance.now() - this.t0;
		return this;
	}

	/** wait for the shell's prompt in the console since from (a boot), then take over the prompt */
	async reprompt(from, ms = 240000) {
		await this.until((t) => this.shell.test(t), from, ms);
		await this.quiet(800, 15000);
		await this.type(`prompt=('9b'^'% ' '	')`);
	}

	stop() {
		this.child?.kill();
	}
}

/**
 * A TCP proxy in front of the hub server: a node given its URL has a link
 * that cut() breaks (open connections are destroyed, new ones refused)
 * until restore().
 * @param {number} target  the hub server's port on 127.0.0.1
 */
export async function cutProxy(target) {
	/** @type {Set<net.Socket>} */
	const socks = new Set();
	let cut = false;
	const server = net.createServer((a) => {
		if (cut) { a.destroy(); return; }
		const b = net.connect(target, "127.0.0.1");
		for (const s of [a, b]) {
			socks.add(s);
			s.on("close", () => socks.delete(s));
			s.on("error", () => {});
		}
		a.pipe(b);
		b.pipe(a);
		a.on("close", () => b.destroy());
		b.on("close", () => a.destroy());
	});
	await new Promise((r) => server.listen(0, "127.0.0.1", r));
	const port = /** @type {net.AddressInfo} */ (server.address()).port;
	return {
		url: `http://127.0.0.1:${port}`,
		cut() {
			cut = true;
			for (const s of socks) s.destroy();
		},
		restore() { cut = false; },
		close() {
			cut = true;
			for (const s of socks) s.destroy();
			return new Promise((r) => server.close(() => r()));
		},
	};
}
