// SPDX-License-Identifier: MIT
/**
 * A node with a screen, for tests: boot({ screen }) with a fake screen
 * that keeps the pixels the kernel flushes and the cursors it is given;
 * input is injected through the kernel handle (mouse, key, text).
 */

import fs from "node:fs";
import zlib from "node:zlib";
import { boot } from "../../host/kernel.mjs";
import { bootConf } from "../../host/rootimage.mjs";
import { loadRootImageFile } from "../../host/rootdisk.mjs";
import { IMAGE, WASM, WASMJIT } from "./console.mjs";

/* colours, as the fake screen holds them (RGB) */
export const RIOGREY = 0x777777;	/* rio's background */
export const CONSTEAL = 0x0d686b;	/* screen.c's console background */

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** pixels of colour c (0xRRGGBB) in RGBA data */
export function count(rgba, c) {
	let n = 0;
	const r = c >> 16, g = (c >> 8) & 255, b = c & 255;
	for (let i = 0; i < rgba.length; i += 4) if (rgba[i] === r && rgba[i + 1] === g && rgba[i + 2] === b) n++;
	return n;
}

/**
 * A screen for boot(): it keeps the picture the flushes make, the cursors
 * it is given, and the picture as it was when rio's background first
 * arrived (the kernel text before rio).
 */
export class FakeScreen {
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
	/** the picture as a PNG file (RGB, no dependencies) */
	png() {
		const crcs = new Uint32Array(256).map((_, n) => {
			let c = n;
			for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
			return c;
		});
		const crc = (b) => {
			let c = ~0;
			for (const x of b) c = crcs[(c ^ x) & 255] ^ (c >>> 8);
			return ~c >>> 0;
		};
		const chunk = (type, data) => {
			const b = Buffer.alloc(12 + data.length);
			b.writeUInt32BE(data.length, 0);
			b.write(type, 4, "latin1");
			data.copy(b, 8);
			b.writeUInt32BE(crc(b.subarray(4, 8 + data.length)), 8 + data.length);
			return b;
		};
		const raw = Buffer.alloc(this.height * (1 + 3 * this.width));
		for (let y = 0; y < this.height; y++)
			for (let x = 0; x < this.width; x++) {
				const o = (y * this.width + x) * 4, p = y * (1 + 3 * this.width) + 1 + 3 * x;
				raw[p] = this.rgba[o];
				raw[p + 1] = this.rgba[o + 1];
				raw[p + 2] = this.rgba[o + 2];
			}
		const ihdr = Buffer.alloc(13);
		ihdr.writeUInt32BE(this.width, 0);
		ihdr.writeUInt32BE(this.height, 4);
		ihdr[8] = 8;
		ihdr[9] = 2;
		return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
	}
}

/** A node with a screen: the uart is still its log. */
export class ScreenNode {
	/**
	 * @param {{ width?: number, height?: number, conf?: string, image?: boolean, ether?: any, nvram?: Uint8Array, wait?: boolean, jit?: boolean,
	 *   snarf?: import('../../host/host9p.mjs').SnarfLike }} o
	 *   wait false: start() returns once the kernel runs, not once rio is up;
	 *   jit: default SCREEN_JIT !== "0"
	 */
	constructor(o = {}) {
		this.o = o;
		this.jit = o.jit ?? process.env.SCREEN_JIT !== "0";
		this.screen = new FakeScreen(o.width ?? 800, o.height ?? 600);
		this.text = "";
		this.dec = new TextDecoder();
		/** @type {any} */
		this.k = null;
		this.exit = null;
	}

	async start() {
		const o = this.o;
		const img = o.image === false ? null : await loadRootImageFile(IMAGE);
		this.tree = img?.tree;
		this.t0 = performance.now();
		this.k = await boot({
			wasm: fs.readFileSync(this.jit ? WASMJIT : WASM), jit: this.jit,
			conf: o.conf ?? bootConf({ screen: true }).join("\n") + "\n",
			fs: img?.fs, ether: o.ether, nvram: o.nvram, snarf: o.snarf, screen: this.screen,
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
