// SPDX-License-Identifier: MIT
// The first node's tree survives its node (node --test): a first node
// (host/node.mjs runNode, as a tab or the CLI runs it) with a state store
// (host/rootstate.mjs, host/statedir.mjs); every kind of change made from
// rc, a halt, a boot on a fresh copy of the image and the same store; a
// node killed two seconds after a write (cli.mjs --root --state); a store
// that fails. Needs build/9back.wasm and build/root.tar.gz.

import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { Node, missing, ROOT, WASM, IMAGE, TERMPROMPT } from "./helpers/console.mjs";
import { createLoopHub } from "../host/ether.mjs";
import { runNode } from "../host/node.mjs";
import { diskFiles } from "../host/rootdisk.mjs";
import { MemoryStore } from "../host/rootstate.mjs";
import { DirStore } from "../host/statedir.mjs";

const skip = missing();
const G = "statetest0000000000000A";
const KEY = "state-test-key-0123456789";
const dec = new TextDecoder();
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "9back-state-"));
const dirs = [];
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

/** a first node run by runNode on a loop hub, its console driven as a person would */
class FirstNode extends Node {
	/** @param {import('../host/rootstate.mjs').StateStore} store */
	constructor(store) {
		super({ service: "cpu" });
		this.store = store;
	}

	async start() {
		this.hub = createLoopHub();
		const port = this.hub.open({ hello: { name: "fs", role: "first" } });
		this.t0 = performance.now();
		this.node = await runNode({
			wasm: fs.readFileSync(WASM), jit: false, role: "first", name: "fs", grid: G, key: KEY, port,
			root: new Uint8Array(fs.readFileSync(IMAGE)), rootFiles: diskFiles(IMAGE) ?? undefined, state: this.store,
			onConsole: (b) => {
				this.text += this.dec.decode(b, { stream: true }).replaceAll("\r\n", "\n");
				for (const w of this.waiters.splice(0)) w();
			},
		});
		this.node.done.then((r) => {
			this.exit = r;
			for (const w of this.waiters.splice(0)) w();
		});
		this.k = { input: (s) => this.node.input(s), stop: () => this.node.stop(), exited: this.node.done };
		await this.until((t) => /# $/.test(t), 0, 180000);
		this.bootms = performance.now() - this.t0;
		await this.quiet(800, 15000);
		await this.type(`prompt=('9b'^'% ' '	')`);
		return this;
	}

	stop() {
		super.stop();
		this.hub?.close();
	}
}

/** the CLI in its own process: `node host/cli.mjs ...args` */
class CliNode extends Node {
	constructor(args, service = "terminal") {
		super({ service });
		this.args = [path.join(ROOT, "host", "cli.mjs"), ...args];
		this.err = "";
	}

	async start() {
		const child = spawn(process.execPath, this.args, { stdio: ["pipe", "pipe", "pipe"] });
		this.child = child;
		child.stdout.on("data", (b) => {
			this.text += this.dec.decode(b, { stream: true }).replaceAll("\r\n", "\n");
			for (const w of this.waiters.splice(0)) w();
		});
		child.stderr.on("data", (b) => { this.err += b; });
		const exited = new Promise((r) => child.on("exit", (code, signal) => r({ reason: "stopped", code, signal })));
		exited.then((r) => {
			this.exit = r;
			for (const w of this.waiters.splice(0)) w();
		});
		this.k = { input: (s) => child.stdin.write(s), stop: () => child.kill("SIGKILL"), exited };
		await this.until((t) => (this.o.service === "cpu" ? /# $/ : TERMPROMPT).test(t), 0, 180000);
		await this.quiet(800, 15000);
		await this.type(`prompt=('9b'^'% ' '	')`);
		return this;
	}
}

describe("the first node's tree persists", { skip: skip ?? false }, () => {
	test("every kind of change from rc survives a halt and a boot on a fresh image", async () => {
		const dir = tmp();
		dirs.push(dir);
		const n1 = await new FirstNode(new DirStore(dir)).start();
		let vga;
		try {
			vga = Number((await n1.run("ls /lib/font/bit/vga | wc -l")).trim());
			const lines = [
				"echo created >/usr/glenda/created",				// create
				"echo appended >>/lib/namespace.ftp",				// append to an image file
				">/lib/namespace.httpd",					// truncate an image file
				"mkdir -p /usr/glenda/t1/t2/t3 && echo deep >/usr/glenda/t1/t2/t3/deep",	// a directory tree
				"rm /lib/font/bit/vga/vga.0300-0301 /lib/keyboard",		// remove image files
				"mv /usr/glenda/created /usr/glenda/moved",			// rename a file
				"mv /usr/glenda/t1 /usr/glenda/t1moved",			// rename a new directory
				"mv /lib/font/bit/vga /lib/font/bit/vgamoved",			// rename an image directory
				"chmod 600 /usr/glenda/moved /usr/glenda/lib/plumbing",		// chmod a new and an image file
			];
			for (const l of lines) assert.equal(await n1.run(l + " >[2=1]"), "", l);
			n1.k.input("fshalt\n");
			const r = await n1.node.done;
			assert.equal(r.reason, "halt");
		} finally {
			n1.stop();
		}
		const recs = await new DirStore(dir).load();
		console.log(`# ${recs.length} records saved, ${recs.reduce((s, r) => s + (r.data?.length ?? 0), 0)} bytes of data`);
		if (process.env.STATE_LIST) console.log(recs.map((r) => `# ${r.kind} ${r.path}`).sort().join("\n"));
		// the files the host writes at every boot are not saved
		for (const p of ["/adm/keys", "/lib/ndb/grid", "/cfg/fs/cpustart"]) assert.ok(!recs.some((r) => r.path === p), p);

		const n2 = await new FirstNode(new DirStore(dir)).start();
		try {
			assert.equal(await n2.run("cat /usr/glenda/moved; test -e /usr/glenda/created || echo no created"), "created\nno created\n");
			const ls = await n2.run("ls -l /usr/glenda/moved /usr/glenda/lib/plumbing");
			assert.match(ls, /^--rw------- M \d+ glenda glenda +105 .* \/usr\/glenda\/lib\/plumbing$/m);
			assert.match(ls, /^--rw------- M \d+ glenda glenda +8 .* \/usr\/glenda\/moved$/m);
			assert.equal(await n2.run("tail -1 /lib/namespace.ftp"), "appended\n");
			assert.equal((await n2.run("wc -c </lib/namespace.httpd")).trim(), "0");
			assert.equal(await n2.run("cat /usr/glenda/t1moved/t2/t3/deep; test -e /usr/glenda/t1 || echo no t1"), "deep\nno t1\n");
			assert.equal(await n2.run("test -e /lib/keyboard || echo no keyboard"), "no keyboard\n");
			assert.equal(await n2.run("test -e /lib/font/bit/vga || echo no vga"), "no vga\n");
			assert.equal((await n2.run("ls /lib/font/bit/vgamoved | wc -l")).trim(), String(vga - 1));
			assert.equal(await n2.run("test -e /lib/font/bit/vgamoved/vga.0300-0301 || echo still gone"), "still gone\n");
			assert.equal((await n2.run("wc -c </lib/font/bit/vgamoved/vga.0000-0000")).trim(), "175");
			// the host's files are this boot's
			assert.match(await n2.run("cat /lib/ndb/grid | grep -c '^sys=fs '"), /^1\n$/);
		} finally {
			n2.stop();
		}
	});

	test("a node killed two seconds after a write: the store loads and has it", async () => {
		const dir = tmp();
		dirs.push(dir);
		const n = await new CliNode(["--root", IMAGE, "--state", dir]).start();
		try {
			assert.equal(await n.run("echo before the kill >/usr/glenda/killed"), "");
			await new Promise((r) => setTimeout(r, 2000));
			n.k.stop();
			const r = await n.k.exited;
			assert.ok(r.signal === "SIGKILL" || r.code !== 0, JSON.stringify(r));
		} finally {
			n.child.kill("SIGKILL");
		}
		const recs = await new DirStore(dir).load();
		const f = recs.find((r) => r.path === "/usr/glenda/killed");
		assert.ok(f, `no record of the write among ${recs.length}`);
		assert.equal(dec.decode(f.data), "before the kill\n");
		// and a node boots on it
		const n2 = await new CliNode(["--root", IMAGE, "--state", dir]).start();
		try {
			assert.equal(await n2.run("cat /usr/glenda/killed"), "before the kill\n");
		} finally {
			n2.child.kill("SIGKILL");
		}
	});

	test("a store that fails every write: one console line, a node that works", async () => {
		const n = await new FirstNode(new MemoryStore({ failCommit: true })).start();
		try {
			assert.equal(await n.run("echo one >/usr/glenda/f1; cat /usr/glenda/f1"), "one\n");
			await new Promise((r) => setTimeout(r, 1500));
			assert.equal(await n.run("echo two >/usr/glenda/f2; cat /usr/glenda/f1 /usr/glenda/f2"), "one\ntwo\n");
			await new Promise((r) => setTimeout(r, 1500));
			const said = n.text.match(/^9back: the grid's files are not being saved \(storage failing\); they live in this node's memory only$/gm) ?? [];
			assert.equal(said.length, 1, n.text.slice(-2000));
			assert.equal(await n.run("ls /usr/glenda/f1 /usr/glenda/f2"), "/usr/glenda/f1\n/usr/glenda/f2\n");
		} finally {
			n.stop();
		}
	});
});
