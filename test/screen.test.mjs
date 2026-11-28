// SPDX-License-Identifier: MIT
// A terminal with a screen (node --test): boot({ screen }) with a fake
// screen that keeps the pixels the kernel flushes and injects input.
// The node boots the stock way onto the root image and comes up in rio
// (glenda's profile); each input path is proved on its own: drawing
// (kernel text before rio, rio's background after), keys (PS/2
// scancodes through #b/scancode and kbdfs), runes (text through
// #b/kbdtext into kbdfs's kbdin), the mouse (rio's button 3 menu), the
// cursor (rio's sweep cursor reaches the host). Then a grid terminal
// with a screen, and a kernel booted without one, which has no #i, #m
// or #b. Needs build/9back-jit.wasm (SCREEN_JIT=0: build/9back.wasm) and
// build/root.tar.gz.

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { boot } from "../host/kernel.mjs";
import { loadRootImage, bootConf, machineNvram } from "../host/rootimage.mjs";
import { typeScancodes, scancodes, cursorImage, fitScreen, SCANCODES } from "../host/screen.mjs";
import { Node, missing, IMAGE, WASM, WASMJIT } from "./helpers/console.mjs";
import { createLoopHub } from "../host/ether.mjs";
import { firstNode } from "../host/grid.mjs";
import { nodeConf } from "../host/gridconf.mjs";

const JIT = process.env.SCREEN_JIT !== "0";
const skip = missing(JIT);
if (skip) console.log(`# skipped: ${skip}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* colours, as the fake screen holds them (RGBA) */
const RIOGREY = 0x777777;	/* rio's background */
const CONSTEAL = 0x0d686b;	/* screen.c's console background */

/** devmouse's arrow, the cursor every node starts with */
const ARROW = { x: -1, y: -1 };

/**
 * A screen for boot(): it keeps the picture the flushes make, the cursors
 * it is given, and the picture as it was when rio's background first
 * arrived (the kernel text before rio).
 */
class FakeScreen {
	constructor(width, height) {
		this.width = width;
		this.height = height;
		this.rgba = new Uint8ClampedArray(width * height * 4);
		this.flushes = 0;
		/** @type {{x: number, y: number, clr: Uint8Array, set: Uint8Array}[]} */
		this.cursors = [];
		/** @type {Uint8ClampedArray|null} */
		this.beforeRio = null;
		/** @type {(() => void)[]} */
		this.waiters = [];
	}
	flush(x, y, w, h, rgba) {
		this.flushes++;
		if (!this.beforeRio && count(rgba, RIOGREY) > 0) this.beforeRio = this.rgba.slice();
		for (let r = 0; r < h; r++) this.rgba.set(rgba.subarray(r * w * 4, (r + 1) * w * 4), ((y + r) * this.width + x) * 4);
		for (const f of this.waiters.splice(0)) f();
	}
	cursor(c) {
		this.cursors.push(c);
		for (const f of this.waiters.splice(0)) f();
	}
	/** RGB at x, y */
	at(x, y) {
		const o = (y * this.width + x) * 4;
		return (this.rgba[o] << 16) | (this.rgba[o + 1] << 8) | this.rgba[o + 2];
	}
	/** the fraction of the screen in colour c */
	share(c, rgba = this.rgba) {
		return count(rgba, c) / (this.width * this.height);
	}
}

/** pixels of colour c (0xRRGGBB) in RGBA data */
function count(rgba, c) {
	let n = 0;
	const r = c >> 16, g = (c >> 8) & 255, b = c & 255;
	for (let i = 0; i < rgba.length; i += 4) if (rgba[i] === r && rgba[i + 1] === g && rgba[i + 2] === b) n++;
	return n;
}

/** A node with a screen: the uart is still its log. */
class ScreenNode {
	/**
	 * @param {{ width?: number, height?: number, conf?: string, image?: boolean, ether?: any, nvram?: Uint8Array, wait?: boolean }} o
	 *   wait false: start() returns once the kernel runs, not once rio is up
	 */
	constructor(o = {}) {
		this.o = o;
		this.screen = new FakeScreen(o.width ?? 800, o.height ?? 600);
		this.text = "";
		this.dec = new TextDecoder();
		/** @type {any} */
		this.k = null;
		this.exit = null;
	}

	async start() {
		const o = this.o;
		const img = o.image === false ? null : await loadRootImage(new Uint8Array(fs.readFileSync(IMAGE)));
		this.tree = img?.tree;
		this.t0 = performance.now();
		this.k = await boot({
			wasm: fs.readFileSync(JIT ? WASMJIT : WASM), jit: JIT,
			conf: o.conf ?? bootConf({ screen: true }).join("\n") + "\n",
			fs: img?.fs, ether: o.ether, nvram: o.nvram, screen: this.screen,
			onConsole: (b) => {
				this.text += this.dec.decode(b, { stream: true });
				for (const f of this.screen.waiters.splice(0)) f();
			},
		});
		this.k.exited.then((r) => {
			this.exit = r;
			for (const f of this.screen.waiters.splice(0)) f();
		});
		if (o.wait === false) return this;
		/* rio is up: its background covers most of the screen */
		await this.until(() => this.screen.share(RIOGREY) > 0.4, o.image === false ? 240000 : 120000, "rio's background");
		this.riems = performance.now() - this.t0;
		/* riostart's shell window (white), which has the focus, and its prompt */
		await this.until(() => this.screen.share(0xffffff) > 0.1, o.image === false ? 120000 : 60000, "riostart's window");
		await sleep(2000);
		return this;
	}

	/** wait until pred() holds, rechecked on every flush, cursor and console write */
	until(pred, ms = 30000, what = "a condition") {
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error(`timeout waiting for ${what}; log:\n${this.text.slice(-2000)}`)), ms);
			const check = () => {
				if (this.exit) {
					clearTimeout(timer);
					reject(new Error(`kernel exited: ${this.exit.reason} ${this.exit.message ?? ""}\n${this.text.slice(-2000)}`));
				} else if (pred()) {
					clearTimeout(timer);
					resolve(undefined);
				} else
					this.screen.waiters.push(check);
			};
			check();
		});
	}

	/** wait until a file of the tree holds text */
	async file(tree, path, ms = 30000) {
		const end = performance.now() + ms;
		for (;;) {
			const n = tree.walk(path);
			if (n && !n.isDir) {
				const t = new TextDecoder().decode(await tree.readFile(path));
				if (t.endsWith("\n")) return t;
			}
			if (performance.now() > end) throw new Error(`no ${path} after ${ms} ms; log:\n${this.text.slice(-2000)}`);
			await sleep(200);
		}
	}

	stop() {
		this.k?.stop();
	}
}

test("scancodes, cursor images and screen sizes (host/screen.mjs)", () => {
	assert.deepEqual([...scancodes("KeyA", true)], [0x1e]);
	assert.deepEqual([...scancodes("KeyA", false)], [0x9e]);
	assert.deepEqual([...scancodes("ArrowUp", false)], [0xe0, 0xc8]);
	assert.equal(scancodes("Unidentified", true), null);
	assert.ok(Object.values(SCANCODES).every((s) => s.length === 1 ? s[0] < 0x80 : s[0] === 0xe0 && s[1] < 0x80));
	assert.deepEqual([...typeScancodes("A;\n")], [0x2a, 0x1e, 0x9e, 0xaa, 0x27, 0xa7, 0x1c, 0x9c]);
	assert.throws(() => typeScancodes("é"), RangeError);
	const clr = new Uint8Array(32), set = new Uint8Array(32);
	clr[0] = 0x80;	/* (0,0) white */
	set[3] = 0x01;	/* (15,1) black */
	const c = cursorImage({ x: -7, y: -3, clr, set }, 2);
	assert.equal(c.width, 32);
	assert.deepEqual([c.hotx, c.hoty], [14, 6]);
	assert.deepEqual([...c.rgba.subarray(0, 4)], [255, 255, 255, 255]);
	const o = ((1 * 2) * 32 + 15 * 2) * 4;
	assert.deepEqual([...c.rgba.subarray(o, o + 4)], [0, 0, 0, 255]);
	assert.equal(c.rgba[4 * 3 + 3 + 4 * 4], 0);	/* elsewhere transparent */
	assert.deepEqual(fitScreen(800, 600, 1), { width: 800, height: 600, scale: 1, cssWidth: 800, cssHeight: 600 });
	const phone = fitScreen(412, 800, 2.625);
	assert.equal(phone.scale, 3);
	assert.equal(phone.width, Math.floor((412 * 2.625) / 3));
	assert.ok(phone.cssWidth <= 412);
	assert.equal(fitScreen(1e6, 10, 1).width, 4096);
	assert.equal(fitScreen(1e6, 10, 1).height, 64);
});

describe(`a terminal with a screen${JIT ? " (JIT)" : ""}`, { skip: !!skip }, () => {
	const n = new ScreenNode();
	before(async () => {
		await n.start();
		console.log(`# boot() to rio's background on ${n.screen.width}x${n.screen.height}: ${n.riems.toFixed(0)} ms; ${n.screen.flushes} flushes`);
	});
	after(() => n.stop());

	test("drawing: kernel text on the screen before rio, rio's background after", () => {
		const s = n.screen;
		assert.ok(s.share(RIOGREY) > 0.4, `rio's grey covers ${(100 * s.share(RIOGREY)).toFixed(1)}% of the screen`);
		const pre = /** @type {Uint8ClampedArray} */ (s.beforeRio);
		assert.ok(pre, "nothing was drawn before rio");
		/* screen.c's console: the teal border round a white window holding black text */
		assert.ok(s.share(CONSTEAL, pre) > 0.05, `the console's teal covers ${(100 * s.share(CONSTEAL, pre)).toFixed(1)}%`);
		assert.ok(count(pre, 0x000000) > 2000, `${count(pre, 0x000000)} black (text) pixels before rio`);
		/* the kernel's prints still go to the uart, the page's log */
		assert.match(n.text, /Plan 9\r?\n/);
		assert.match(n.text, /^bootfs: /m);
		/* no console=0 on a node with a screen: kbdfs reads the keyboard, riostart opens no console window */
		assert.doesNotMatch(n.text, /term% /);
		assert.equal(n.k.stats.screen.cursors >= 1, true);
	});

	test("keys: PS/2 scancodes through #b/scancode and kbdfs into rio's window", async () => {
		n.k.scancodes(typeScancodes("echo hello from the keys >/tmp/keys.txt\n"));
		assert.equal(await n.file(n.tree, "/usr/glenda/tmp/keys.txt"), "hello from the keys\n");
		/* key(): a KeyboardEvent.code, down and up */
		for (const [code, down] of [["ShiftLeft", true], ["Digit3", true], ["Digit3", false], ["ShiftLeft", false]])
			assert.equal(n.k.key(code, down), true);
		assert.equal(n.k.key("Unidentified", true), false);
		n.k.scancodes(typeScancodes(" >/tmp/hash.txt\n"));	/* the line is "# >/tmp/hash.txt": a comment, no file */
		n.k.scancodes(typeScancodes("echo ok >/tmp/hash.txt\n"));
		assert.equal(await n.file(n.tree, "/usr/glenda/tmp/hash.txt"), "ok\n");
	});

	test("runes: text through #b/kbdtext into kbdfs's kbdin", async () => {
		n.k.text("echo runes é ünï 日本 >/tmp/runes.txt\n");
		assert.equal(await n.file(n.tree, "/usr/glenda/tmp/runes.txt"), "runes é ünï 日本\n");
		/* a paste: paced, so kbdfs (which drops runes rio is far behind on) loses none */
		const long = Array.from({ length: 120 }, (_, i) => `w${i}é`).join(" ");
		n.k.text(`echo ${long} >/tmp/paste.txt\n`);
		assert.equal(await n.file(n.tree, "/usr/glenda/tmp/paste.txt"), long + "\n");
	});

	test("mouse: button 3 opens rio's menu; New sweeps a window", async () => {
		const s = n.screen;
		const x = s.width - 100, y = s.height - 80;
		const around = (c) => {
			let k = 0;
			for (let dy = -30; dy <= 30; dy++) for (let dx = -30; dx <= 30; dx++) if (s.at(x + dx, y + dy) === c) k++;
			return k;
		};
		assert.equal(around(RIOGREY), 61 * 61, "the background is under the mouse");
		n.k.mouse(x, y, 0);
		n.k.mouse(x, y, 4);
		await n.until(() => around(RIOGREY) < 61 * 61 / 2, 20000, "rio's menu");
		/* the cursor: releasing on New gives rio's sweep cursor to the host */
		const had = s.cursors.length;
		n.k.mouse(x, y, 0);
		await n.until(() => s.cursors.slice(had).some((c) => c.x !== ARROW.x || c.y !== ARROW.y), 20000, "the sweep cursor");
		const sweep = s.cursors.slice(had).find((c) => c.x !== ARROW.x || c.y !== ARROW.y);
		assert.ok(sweep && sweep.set.some((b) => b !== 0), "a cursor image with set bits");
		/* sweep a window over the bottom right corner: it is drawn, and white inside */
		const r = [s.width - 300, s.height - 200, s.width - 20, s.height - 20];
		/* a hand's pace: rio sees the press, the drag and the release */
		n.k.mouse(r[0], r[1], 4);
		await sleep(300);
		n.k.mouse(r[2], r[3], 4);
		await sleep(300);
		n.k.mouse(r[2], r[3], 0);
		await n.until(() => s.at(r[0] + 140, r[1] + 90) === 0xffffff, 20000, "the new window");
		/* and inside it the cursor is an arrow again (on its border it is a corner) */
		n.k.mouse(r[0] + 140, r[1] + 90, 0);
		await n.until(() => { const c = s.cursors[s.cursors.length - 1]; return c.x === ARROW.x && c.y === ARROW.y; }, 20000, "the arrow again");
	});
});

describe(`a grid terminal with a screen${JIT ? " (JIT)" : ""}`, { skip: !!skip }, () => {
	const G = "BBBBBBBBBBBBBBBBBBBBBB";
	const KEY = "screen-test-key-0123456789";
	const hub = createLoopHub();
	const pf = hub.open({ hello: { name: "fs", role: "first" } });
	const pt = hub.open({ hello: { name: "term-9", role: "term" } });
	const first = new Node({
		jit: JIT, service: "cpu", key: KEY, ether: pf,
		confText: nodeConf({ role: "first", name: "fs", grid: G, key: KEY }),
		tree: (t) => {
			const grid = firstNode(t, { name: "fs", mac: pf.mac, key: KEY });
			grid.update(pf.peers);
			pf.onpeers = (l) => grid.update(l);
		},
	});
	const term = new ScreenNode({
		image: false, ether: pt, nvram: machineNvram({ key: KEY }), width: 640, height: 480,
		conf: nodeConf({ role: "term", name: "term-9", grid: G, key: KEY, screen: true }),
	});
	before(async () => {
		await first.start();
		await term.start();
		console.log(`# grid terminal: boot() to rio's background ${term.riems.toFixed(0)} ms`);
	});
	after(() => {
		term.stop();
		first.stop();
		hub.close();
	});

	test("it boots diskless into rio and types into the shared root", async () => {
		assert.doesNotMatch(term.text, /bad key|boot failed|fs address is/);
		term.k.scancodes(typeScancodes("cat /dev/sysname >$home/term9.txt; echo >>$home/term9.txt\n"));
		assert.equal(await term.file(first.tree, "/usr/glenda/term9.txt", 60000), "term-9\n");
	});

	test("a wrong key: the failure is on the screen when it powers off", async () => {
		const pw = hub.open({ hello: { name: "term-bad", role: "term" } });
		const bad = new ScreenNode({
			image: false, ether: pw, nvram: machineNvram({ key: "not-the-grid-key-000000" }), width: 640, height: 480, wait: false,
			conf: nodeConf({ role: "term", name: "term-bad", grid: G, key: KEY, screen: true }),
		});
		await bad.start();
		const r = await bad.k.exited;
		pw.close();
		assert.equal(r.reason, "halt");
		assert.match(bad.text, /tlsclient: auth_proxy: .*bad key/);
		assert.match(bad.text, /bootrc: tls boot failed 3 times; powering off\r?\n*$/);
		/* no rio: the screen still shows the console window, with the messages in it */
		const s = bad.screen;
		assert.equal(s.share(RIOGREY), 0);
		assert.ok(s.share(CONSTEAL) > 0.05);
		assert.ok(count(s.rgba, 0x000000) > 5000, `${count(s.rgba, 0x000000)} black (text) pixels`);
		/* everything the kernel drew reached the screen before it stopped */
		assert.deepEqual(s.rgba, bad.k.framebuffer()?.rgba ?? null);
	});
});

describe(`no screen${JIT ? " (JIT)" : ""}`, { skip: !!skip }, () => {
	const n = new Node({ service: "terminal", jit: JIT });
	before(() => n.start());
	after(() => n.stop());

	test("a kernel booted without a screen has no #i, #m or #b and stays on the uart", async () => {
		assert.equal(await n.run("for(d in i m b) test -e '#'$d || echo no '#'$d"), "no #i\nno #m\nno #b\n");
		assert.equal(await n.run("ps | grep -c ' mouse$'"), "0\n");
		assert.match(await n.run("for(p in `{ps | grep kbdfs | sed 1q | awk '{print $2}'}) cat /proc/$p/fd"), /\/dev\/eia0\n/);
		assert.equal(await n.run("echo $console"), "0\n");
		assert.doesNotMatch(await n.run("cat /dev/kmesg"), /screen/);
		const s = n.k.stats.screen;
		assert.equal(s.flushes + s.cursors, 0);
		n.k.mouse(1, 1, 4);
		n.k.text("x");
		assert.equal(n.k.key("KeyA", true), true);
		assert.equal(n.k.stats.screen.mouse + n.k.stats.screen.keys + n.k.stats.screen.text, 0);
		assert.equal(n.k.framebuffer(), null);
	});
});
