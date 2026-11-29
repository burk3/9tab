// SPDX-License-Identifier: MIT
// #Z/snarf, the host's clipboard as /dev/snarf (node --test; AGENTS.md
// "Host device #Z"): the kernel alone with a memory snarf (writes reach
// the host as one text at the close, reads give the host's text, UTF-8,
// empty, larger than one read, the 1 MiB bound, an open for writing with
// no write; no snarf, no #Z/snarf), then rio on a screen (its button-2
// snarf reaches the host, its paste and a window's read of /dev/snarf
// give the host's text, a window's write reaches the host: rio serves no
// /dev/snarf of its own when it found one), then the page's logic
// (host/clip.mjs: the permission gate, the refusal fallback). Needs
// build/9back-jit.wasm (SNARF_JIT=0: build/9back.wasm) and build/root.tar.gz.

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { Node, missing } from "./helpers/console.mjs";
import { ScreenNode, sleep } from "./helpers/screennode.mjs";
import { ClipSync, readPermission, refusal } from "../host/clip.mjs";

const JIT = process.env.SNARF_JIT !== "0";
const skip = missing(JIT);
if (skip) console.log(`# skipped: ${skip}`);

/** A host snarf in memory: what the kernel set, and how often it was read. */
class MemSnarf {
	constructor(text = "") {
		this.text = text;
		/** @type {string[]} */
		this.sets = [];
		this.gets = 0;
	}
	get() {
		this.gets++;
		return this.text;
	}
	/** @param {string} t */
	set(t) {
		this.sets.push(t);
		this.text = t;
	}
}

const enc = new TextEncoder();

describe(`#Z/snarf with a host snarf${JIT ? " (JIT)" : ""}`, { skip: !!skip }, () => {
	const snarf = new MemSnarf();
	const n = new Node({ service: "terminal", jit: JIT, snarf });
	before(() => n.start());
	after(() => n.stop());

	test("it is in #Z and, bound after /dev, is /dev/snarf, mode 0666", async () => {
		assert.match(await n.run("ls -l '#Z/snarf'"), /^--rw-rw-rw- Z \d+ \S+ \S+ 0 /);
		assert.equal(await n.run("test -e /dev/snarf && echo yes"), "yes\n");
	});

	test("a write reaches the host as one text at the close", async () => {
		await n.run("echo -n hello snarf >/dev/snarf");
		assert.deepEqual(snarf.sets, ["hello snarf"]);
		/* several writes, one text: each echo is one write to the same open file */
		await n.run("{echo one; echo two; echo -n three} >/dev/snarf");
		assert.deepEqual(snarf.sets.slice(1), ["one\ntwo\nthree"]);
	});

	test("a read gives the host's text, UTF-8", async () => {
		snarf.text = "héllo wörld 日本 ✓";
		assert.equal(await n.run("cat /dev/snarf"), snarf.text);
		assert.match(await n.run("ls -l /dev/snarf"), new RegExp(` ${enc.encode(snarf.text).length} `));
		await n.run("echo -n 'é日本 ü' >/dev/snarf");
		assert.equal(snarf.sets.at(-1), "é日本 ü");
	});

	test("an empty host text reads as nothing", async () => {
		snarf.text = "";
		assert.equal((await n.run("cat /dev/snarf | wc -c")).trim(), "0");
	});

	test("a text larger than one read, both ways", async () => {
		/* about 100 KiB, multi-byte runes across every read's edge */
		let big = "";
		for (let i = 0; enc.encode(big).length < 100 << 10; i++) big += `line ${i}: ünïcödé 日本語 ✓\n`;
		snarf.text = big;
		await n.run("cat /dev/snarf >/tmp/snarfbig.txt");
		assert.deepEqual(await n.tree.readFile("/usr/glenda/tmp/snarfbig.txt"), enc.encode(big));
		const had = snarf.sets.length;
		snarf.text = "";
		await n.run("cat /tmp/snarfbig.txt >/dev/snarf");
		assert.equal(snarf.sets.length, had + 1);
		assert.equal(snarf.sets.at(-1), big);
	});

	test("past 1 MiB a write fails and that open changes nothing", async () => {
		const had = snarf.sets.length;
		const out = await n.run("dd -if /dev/zero -bs 65536 -count 17 >[2=1] >/dev/snarf");
		assert.match(out, /too large/);
		assert.equal(snarf.sets.length, had);
		/* exactly 1 MiB is fine */
		await n.run("dd -if /dev/zero -bs 65536 -count 16 >/dev/snarf >[2]/dev/null");
		assert.equal(snarf.sets.length, had + 1);
		assert.equal(snarf.sets.at(-1).length, 1 << 20);
	});

	test("an open for writing with no write changes nothing", async () => {
		snarf.text = "kept";
		const had = snarf.sets.length;
		await n.run("cat /dev/null >/dev/snarf");
		assert.equal(snarf.sets.length, had);
		assert.equal(await n.run("cat /dev/snarf"), "kept");
	});
});

describe(`no host snarf${JIT ? " (JIT)" : ""}`, { skip: !!skip }, () => {
	const n = new Node({ service: "terminal", jit: JIT });
	before(() => n.start());
	after(() => n.stop());

	test("there is no #Z/snarf, so no /dev/snarf", async () => {
		assert.equal(await n.run("test -e '#Z/snarf' || echo none"), "none\n");
		assert.equal(await n.run("test -e /dev/snarf || echo none"), "none\n");
		assert.doesNotMatch(await n.run("ls '#Z'"), /snarf/);
		assert.match(await n.run("ls '#Z'"), /pmctl/);
	});
});

describe(`rio's snarf and paste use the host's${JIT ? " (JIT)" : ""}`, { skip: !!skip }, () => {
	const snarf = new MemSnarf();
	const n = new ScreenNode({ snarf, jit: JIT });
	before(() => n.start());
	after(() => n.stop());

	/** where the first test left the mouse (on the menu's snarf) and the window's first text row */
	let at = { x: 0, y: 0, top: 0 };

	/** the black (text) pixels of the screen's rows y0..y1-1: their x extent */
	function ink(y0, y1) {
		const s = n.screen;
		let x0 = Infinity, x1 = -1;
		for (let y = y0; y < y1; y++)
			for (let x = 0; x < s.width; x++)
				if (s.at(x, y) === 0) {
					x0 = Math.min(x0, x);
					x1 = Math.max(x1, x);
				}
		return x1 < 0 ? null : { x0, x1 };
	}

	test("button 1 sweeps a line, button 2's snarf gives it to the host", async () => {
		const s = n.screen;
		/* riostart's shell window is the lowest; it is fresh: a prompt only */
		n.k.text("echo snarfme\n");
		await sleep(2500);
		/* its first text row (the command line); the output line is the next, 16 pixels down (vga font) */
		let top = -1;
		for (let y = Math.floor(s.height / 3); y < s.height && top < 0; y++) if (ink(y, y + 1)) top = y;
		assert.ok(top > 0, "no text in the shell window");
		const line = ink(top + 16, top + 28);
		assert.ok(line, "no output line");
		const y = top + 16 + 5;
		n.k.mouse(line.x0, y, 0);
		await sleep(200);
		n.k.mouse(line.x0, y, 1);
		await sleep(200);
		n.k.mouse(line.x1 + 8, y, 1);
		await sleep(200);
		n.k.mouse(line.x1 + 8, y, 0);
		await sleep(500);
		/* button 2: the menu opens with its last item (cut, at first) under the mouse; snarf is two down, 18 pixels each */
		n.k.mouse(line.x0 + 10, y, 2);
		await sleep(500);
		n.k.mouse(line.x0 + 10, y + 36, 2);
		await sleep(300);
		n.k.mouse(line.x0 + 10, y + 36, 0);
		await n.until(() => snarf.sets.length > 0, 20000, "rio's snarf on the host");
		assert.deepEqual(snarf.sets, ["snarfme"]);
		at = { x: line.x0 + 10, y: y + 36, top };
	});

	test("button 2's paste and a read of rio's /dev/snarf give the host's text", async () => {
		const { x, y, top } = at;
		snarf.text = "pasted-from-the-host";
		let gets = snarf.gets;
		/* button 2 again: snarf (the last hit) is under the mouse, paste one above; it replaces the selection */
		n.k.mouse(x, y, 2);
		await sleep(500);
		n.k.mouse(x, y - 18, 2);
		await sleep(300);
		n.k.mouse(x, y - 18, 0);
		await n.until(() => snarf.gets > gets, 20000, "rio's paste reading #Z/snarf");
		await sleep(500);
		/* a click below the text puts the typing point at its end */
		n.k.mouse(x, top + 160, 0);
		await sleep(200);
		n.k.mouse(x, top + 160, 1);
		await sleep(200);
		n.k.mouse(x, top + 160, 0);
		await sleep(300);
		n.k.text("cat /dev/text >/tmp/riotext.txt; echo >>/tmp/riotext.txt\n");
		assert.match(await n.file(n.tree, "/usr/glenda/tmp/riotext.txt"), /\npasted-from-the-host\n/);
		/* a program's read of rio's /dev/snarf, the same getsnarf */
		snarf.text = "from the host: ünï 日本";
		gets = snarf.gets;
		n.k.text("cat /dev/snarf >/tmp/riosnarf.txt; echo >>/tmp/riosnarf.txt\n");
		assert.equal(await n.file(n.tree, "/usr/glenda/tmp/riosnarf.txt"), snarf.text + "\n");
		assert.ok(snarf.gets > gets, "rio did not read #Z/snarf");
	});

	test("a program's write to /dev/snarf in a rio window reaches the host", async () => {
		const had = snarf.sets.length;
		n.k.text("echo -n written-in-rio >/dev/snarf\n");
		await n.until(() => snarf.sets.length > had, 20000, "the window's write on the host");
		assert.equal(snarf.sets.at(-1), "written-in-rio");
	});
});

/* ---- the page's logic (host/clip.mjs), with fake clipboards ---- */

/** A fake navigator.clipboard and navigator.permissions. */
function fakes({ state = "granted", query = true, write = true, read = true } = {}) {
	const f = {
		host: "",
		writes: 0,
		reads: 0,
		state,
		clipboard: {
			async readText() {
				f.reads++;
				if (!read) throw Object.assign(new Error("no"), { name: "NotAllowedError" });
				return f.host;
			},
			async writeText(t) {
				f.writes++;
				if (!write) throw Object.assign(new Error("no"), { name: "NotAllowedError" });
				f.host = t;
			},
		},
		permissions: query ? { async query(d) { assert.equal(d.name, "clipboard-read"); return { state: f.state }; } } : {},
	};
	return f;
}

test("clip: the node's text goes to the host clipboard at once", async () => {
	const f = fakes();
	const sent = [];
	const c = new ClipSync({ clipboard: f.clipboard, permissions: f.permissions, send: (t) => sent.push(t) });
	assert.equal(await c.fromNode("from rio"), true);
	assert.equal(f.host, "from rio");
	assert.equal(c.state.waiting, false);
	assert.deepEqual(sent, []);
});

test("clip: a refused write leaves the text waiting, for the panel; Copy clears it", async () => {
	for (const o of [{ write: false }, { secure: false }, { none: true }]) {
		const f = fakes({ write: o.write !== false });
		const states = [];
		const c = new ClipSync({
			clipboard: o.none ? undefined : f.clipboard, permissions: f.permissions, secure: o.secure,
			send: () => {}, onChange: (s) => states.push(s),
		});
		assert.equal(await c.fromNode("snarfed"), false, JSON.stringify(o));
		assert.equal(c.state.waiting, true);
		assert.equal(c.state.text, "snarfed");
		assert.ok(c.state.why.length > 0);
		assert.ok(!c.state.why.includes("snarfed"), "the reason never holds the text");
		if (o.secure === false) assert.equal(f.writes, 0, "no clipboard call outside a secure context");
		c.copied();
		assert.equal(c.state.waiting, false);
	}
	assert.match(refusal({ name: "NotAllowedError" }, true), /refused/);
	assert.match(refusal(null, false), /not a secure context/);
});

test("clip: the host clipboard is never read before the user turned it on", async () => {
	const f = fakes({ state: "granted" });
	f.host = "secret on the host";
	const sent = [];
	const c = new ClipSync({ clipboard: f.clipboard, permissions: f.permissions, send: (t) => sent.push(t) });
	assert.equal(await c.sync(), false);
	assert.equal(f.reads, 0);
	assert.deepEqual(sent, []);
});

test("clip: turned on, it reads silently only while the permission is granted", async () => {
	const f = fakes({ state: "prompt" });
	f.host = "first";
	const sent = [];
	let kept = null;
	const c = new ClipSync({ clipboard: f.clipboard, permissions: f.permissions, send: (t) => sent.push(t), remember: (on) => { kept = on; } });
	/* the control: reads now (the browser's prompt comes here) */
	assert.equal(await c.enable(), true);
	assert.equal(kept, true);
	assert.deepEqual(sent, ["first"]);
	/* still 'prompt' (the user dismissed it, or a browser that asks each time): no silent reads */
	f.host = "second";
	const reads = f.reads;
	assert.equal(await c.sync(), false);
	assert.equal(f.reads, reads);
	/* granted: a focus or a click reads, and sends only what is new */
	f.state = "granted";
	assert.equal(await c.sync(), true);
	assert.deepEqual(sent, ["first", "second"]);
	assert.equal(await c.sync(), false);
	assert.deepEqual(sent, ["first", "second"]);
	/* the node's own text, written to the host clipboard, does not come back */
	await c.fromNode("from the node");
	assert.equal(await c.sync(), false);
	assert.deepEqual(sent, ["first", "second"]);
	/* denied: nothing */
	f.state = "denied";
	f.host = "third";
	assert.equal(await c.sync(), false);
	/* turned off: nothing, and the choice is forgotten */
	f.state = "granted";
	c.disable();
	assert.equal(kept, false);
	assert.equal(await c.sync(), false);
	assert.deepEqual(sent, ["first", "second"]);
});

test("clip: where the permission cannot be queried, nothing is read automatically", async () => {
	const f = fakes({ query: false });
	f.host = "x";
	const sent = [];
	const c = new ClipSync({ clipboard: f.clipboard, permissions: f.permissions, auto: true, send: (t) => sent.push(t) });
	assert.equal(await readPermission(undefined), "unsupported");
	assert.equal(await readPermission({ query: async () => { throw new TypeError("clipboard-read"); } }), "unsupported");
	assert.equal(await c.sync(), false);
	assert.equal(f.reads, 0);
	/* the control still reads, from the click */
	assert.equal(await c.enable(), true);
	assert.deepEqual(sent, ["x"]);
});

test("clip: a refused read, an insecure page, and the panel's text", async () => {
	const f = fakes({ read: false });
	const sent = [];
	const c = new ClipSync({ clipboard: f.clipboard, permissions: f.permissions, send: (t) => sent.push(t) });
	assert.equal(await c.enable(), false);
	assert.equal(c.state.auto, false);
	assert.match(c.state.why, /refused/);
	const insecure = new ClipSync({ clipboard: f.clipboard, permissions: f.permissions, secure: false, send: (t) => sent.push(t) });
	assert.equal(await insecure.enable(), false);
	assert.match(insecure.state.why, /not a secure context/);
	/* the panel: always there */
	insecure.fromPanel("typed in the box");
	insecure.fromPanel("typed in the box");
	assert.deepEqual(sent, ["typed in the box"]);
});
