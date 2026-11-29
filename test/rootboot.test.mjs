// SPDX-License-Identifier: MIT
// The root's files fetched on first use, in a grid (node --test): a first
// node, a cpu joiner and a term joiner with a screen, run as a tab's
// worker runs them (host/node.mjs runNode) on a loop hub, the first node
// loading its manifest files as the page does (host/rootfetch.mjs
// siteFiles) from a site that serves build/rootfiles/ from disk. The
// three boots fetch nothing; a manifest file read from the first node's
// shell and from the joiner (through the first node's exportfs) has the
// right bytes, and a manifest program runs; when the site goes away, the
// shell, the ordinary tools and rcpu go on, a manifest file is an error
// with one console line, and it works again when the site is back. A site
// without a manifest boots on the base image with one console line.
// Needs build/9back-jit.wasm (ROOT_JIT=0: build/9back.wasm),
// build/root.tar.gz and its manifest (node tools/mkseedroot.mjs).

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { Node, missing, IMAGE, WASM, WASMJIT, ROOT } from "./helpers/console.mjs";
import { createLoopHub } from "../host/ether.mjs";
import { runNode } from "../host/node.mjs";
import { siteFiles, fetchManifest } from "../host/rootfetch.mjs";
import { parseManifest, MANIFEST } from "../host/rootfiles.mjs";

const JIT = process.env.ROOT_JIT !== "0";
const MAN = path.join(ROOT, "build", MANIFEST);
const skip = missing(JIT) ?? (fs.existsSync(MAN) ? null : `no build/${MANIFEST} (node tools/mkseedroot.mjs)`);
if (skip) console.log(`# skipped: ${skip}`);
const G = "FFFFFFFFFFFFFFFFFFFFFF";
const KEY = "root-files-test-key-0123456789";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** the site: build/ on disk, and a switch that makes it unreachable */
const site = {
	down: false,
	fetches: 0,
	/** @param {string} url */
	async fetch(url) {
		if (site.down) throw new TypeError("fetch failed");
		site.fetches++;
		const u = new URL(url);
		const p = path.join(ROOT, "build", ...u.pathname.replace(/^\/build\//, "").split("/"));
		try {
			return new Response(fs.readFileSync(p));
		} catch {
			return new Response("not found", { status: 404 });
		}
	},
};

/** A screen that keeps the pixels: rio's background and its window show it is up. */
class Screen {
	constructor(w, h) {
		this.width = w;
		this.height = h;
		this.rgba = new Uint8ClampedArray(w * h * 4);
	}
	flush(x, y, w, h, rgba) {
		for (let r = 0; r < h; r++) this.rgba.set(rgba.subarray(r * w * 4, (r + 1) * w * 4), ((y + r) * this.width + x) * 4);
	}
	cursor() {}
	share(c) {
		let n = 0;
		for (let i = 0; i < this.rgba.length; i += 4)
			if (this.rgba[i] === c >> 16 && this.rgba[i + 1] === ((c >> 8) & 255) && this.rgba[i + 2] === (c & 255)) n++;
		return n / (this.width * this.height);
	}
}

/** a node run by runNode, its console driven like the helper's Node */
class GridNode extends Node {
	/** @param {{ role: 'first'|'cpu'|'term', name: string, port: any, wasm: WebAssembly.Module, rootFiles?: any, screen?: Screen }} r */
	constructor(r) {
		super({ service: r.role === "term" ? "terminal" : "cpu" });
		this.r = r;
	}

	async start() {
		const r = this.r;
		const t0 = performance.now();
		this.node = await runNode({
			wasm: r.wasm, jit: JIT, role: r.role, name: r.name, grid: G, key: KEY, port: r.port, screen: r.screen,
			root: r.role === "first" ? new Uint8Array(fs.readFileSync(IMAGE)) : undefined,
			rootFiles: r.rootFiles,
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
		if (r.screen) {
			const s = r.screen;
			const end = performance.now() + 240000;
			while (!(s.share(0x777777) > 0.4 && s.share(0xffffff) > 0.1)) {
				if (this.exit || performance.now() > end) throw new Error(`no rio on ${r.name} (grey ${s.share(0x777777).toFixed(2)}, white ${s.share(0xffffff).toFixed(2)}):\n${this.text.slice(-2000)}`);
				await sleep(200);
			}
			await this.quiet(3000, 30000);
		} else {
			await this.until((t) => /# $/.test(t), 0, 240000);
			await this.quiet(1500, 30000);
			await this.type(`prompt=('9b'^'% ' '	')`);
		}
		this.bootms = performance.now() - t0;
		return this;
	}
}

describe(`the root's files on first use${JIT ? " (JIT)" : ""}`, { skip: skip ?? false }, () => {
	const hub = createLoopHub();
	/** @type {GridNode[]} */
	const all = [];
	let wasm, fsn, cpu;
	const lines = [];
	/** every manifest file the first node's tree loads, by the boot that loaded it */
	const loads = [];
	let phase = "first";
	const entries = new Map(parseManifest(fs.readFileSync(MAN, "utf8")).map((e) => [e.path, e]));
	/** a manifest file's bytes, from the build */
	const bytesOf = (p) => fs.readFileSync(path.join(ROOT, "build", "rootfiles", entries.get(p).hash.slice(0, 2), entries.get(p).hash));

	before(async () => {
		wasm = await WebAssembly.compile(fs.readFileSync(JIT ? WASMJIT : WASM));
		const sf = siteFiles("http://site.test/build/", { fetch: site.fetch, onLine: (l) => lines.push(l) });
		const man = await fetchManifest("http://site.test/build/", { fetch: site.fetch });
		assert.ok("manifest" in man);
		const rootFiles = { manifest: man.manifest, load: (e) => { loads.push(`${phase} ${e.path}`); return sf.load(e); } };
		fsn = new GridNode({ role: "first", name: "fs", port: hub.open({ hello: { name: "fs", role: "first" } }), wasm, rootFiles });
		all.push(fsn);
		await fsn.start();
		phase = "cpu";
		cpu = new GridNode({ role: "cpu", name: "cpu-r", port: hub.open({ hello: { name: "cpu-r", role: "cpu" } }), wasm });
		all.push(cpu);
		await cpu.start();
		phase = "term";
		const term = new GridNode({ role: "term", name: "term-r", port: hub.open({ hello: { name: "term-r", role: "term" } }), wasm, screen: new Screen(800, 600) });
		all.push(term);
		await term.start();
		phase = "after";
		console.log(`# boots: first ${fsn.bootms.toFixed(0)} ms, cpu ${cpu.bootms.toFixed(0)} ms, term to rio ${term.bootms.toFixed(0)} ms`);
	});
	after(() => {
		for (const n of all) n.stop();
		hub.close();
	});

	test("the three boots fetch nothing", () => {
		assert.deepEqual(loads, []);
		assert.equal(fsn.node.tree.lazyStats.loads, 0);
		assert.deepEqual(lines, []);
	});

	test("a manifest file from the first node's shell and from a joiner has its bytes; a manifest program runs", async () => {
		const man = "/sys/man/1/cat";
		assert.ok(entries.has(man) && fsn.node.tree.walk(man).lazy);
		assert.equal(await fsn.run(`cat ${man}`), bytesOf(man).toString("latin1"));
		/* a binary through the joiner: its md5 is the build's */
		const bin = "/arm64/bin/primes";
		assert.ok(entries.has(bin));
		const md5 = createHash("md5").update(bytesOf(bin)).digest("hex");
		assert.equal((await cpu.run(`md5sum ${bin}`)).split(/\s/)[0], md5);
		assert.equal(await cpu.run("primes 1 20"), "2\n3\n5\n7\n11\n13\n17\n19\n");
		assert.deepEqual(loads.map((l) => l.split(" ")[1]), [man, bin]);
		assert.deepEqual(lines, []);
	});

	test("the site goes away: the base system works, a manifest file is an error with one line, then works again", async (t) => {
		site.down = true;
		t.after(() => { site.down = false; });
		/* the shell, the ordinary tools, ndb, rcpu between the nodes */
		assert.equal(await fsn.run("echo a b c | wc -w"), "3\n".padStart(8));
		assert.match(await fsn.run("ls /arm64/bin/rc /arm64/bin/primes"), /\/arm64\/bin\/primes\n\/arm64\/bin\/rc\n/);
		assert.match(await fsn.run("grep -c glenda /adm/users"), /^[1-9]/);
		assert.equal(await fsn.run("rcpu -h cpu-r -c 'cat /dev/sysname; echo'", 120000), "cpu-r\n");
		assert.equal(await cpu.run("rcpu -h fs -c 'cat /dev/sysname; echo'", 120000), "fs\n");
		const loaded = loads.length;
		/* a manifest file not fetched before */
		const man = "/sys/man/1/sort";
		assert.match(await fsn.run(`cat ${man}; echo status $status`), /cannot fetch it from the site: fetch failed/);
		assert.match(await cpu.run(`cat ${man}; echo status $status`), /cannot fetch it from the site: fetch failed/);
		assert.deepEqual(lines, [`9back: cannot fetch ${man} from the site (fetch failed)`]);
		assert.ok(loads.length > loaded);
		/* the files already fetched are still here */
		assert.equal(await cpu.run("primes 1 10"), "2\n3\n5\n7\n");
		site.down = false;
		assert.equal(await cpu.run(`cat ${man}`), bytesOf(man).toString("latin1"));
		assert.deepEqual(lines.slice(1), ["9back: files are fetched from the site again"]);
	});

	test("du of the whole tree loads nothing; cat of every file under /arm64/bin stays within the budget", async () => {
		const tree = fsn.node.tree;
		const before = tree.lazyStats.loads;
		let t0 = performance.now();
		await fsn.run("du -a / >/dev/null", 300000);
		const du = performance.now() - t0;
		assert.equal(tree.lazyStats.loads, before, "du loads nothing");
		const rss0 = process.memoryUsage().rss;
		t0 = performance.now();
		assert.equal(await fsn.run("cat `{walk -f /arm64/bin} >/dev/null", 600000), "");
		const cat = performance.now() - t0;
		const st = tree.lazyStats;
		const bytes = [...entries.values()].filter((e) => e.path.startsWith("/arm64/bin/")).reduce((s, e) => s + e.length, 0);
		console.log(`# the manifest files under /arm64/bin: ${(bytes / 1048576).toFixed(1)} MiB`);
		assert.ok(st.evictions > 0, "some were dropped");
		console.log(`# du -a /: ${du.toFixed(0)} ms; cat of every file under /arm64/bin: ${cat.toFixed(0)} ms, ${st.loads - before} loads, ` +
			`${(st.bytes / 1048576).toFixed(1)} MiB kept (budget ${(tree.budget / 1048576).toFixed(0)} MiB), ${st.evictions} dropped, ` +
			`rss ${(rss0 / 1048576).toFixed(0)} -> ${(process.memoryUsage().rss / 1048576).toFixed(0)} MiB`);
		assert.ok(st.bytes <= tree.budget, `${st.bytes} bytes kept`);
	});

	test("a site without a manifest: the base image boots, and one console line says the rest is not available", async () => {
		const nosite = { fetch: async () => new Response("not found", { status: 404 }) };
		const man = await fetchManifest("http://nosite.test/build/", nosite);
		const hub2 = createLoopHub();
		const n = new GridNode({ role: "first", name: "fs2", port: hub2.open({ hello: { name: "fs2", role: "first" } }), wasm, rootFiles: man });
		try {
			await n.start();
			assert.equal(n.text.match(/the rest of the 9front system is not available/g)?.length, 1);
			assert.match(n.text, /9back: the site has no list of the root's other files \(build\/root\.files\.txt\); only the base system is here/);
			assert.match(await n.run("primes 1 5; echo $status"), /primes: .*not found|does not exist/);
			assert.equal(await n.run("echo ok"), "ok\n");
		} finally {
			n.stop();
			hub2.close();
		}
	});
});
