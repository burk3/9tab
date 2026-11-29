// SPDX-License-Identifier: MIT
// The 9tab core runtime: instantiate build/9tab.wasm (or any build of the
// kernel, lowered or wasm64: jit.mjs moduleIsMemory64), run its kernel
// stacks with JSPI, and provide the clock, console and IRQ word (the
// "Host interface" table of AGENTS.md).  No Node-only APIs: this file
// runs unchanged in Node and in a browser Web Worker.

import { host9pImports } from "./host9p.mjs";

/**
 * @typedef {object} BootOptions
 * @property {ArrayBuffer|Uint8Array|Response|WebAssembly.Module} wasm  the kernel module
 * @property {string} [conf]  boot configuration, plan9.ini style (`key=value` lines)
 * @property {(bytes: Uint8Array) => void} [onConsole]  console output
 * @property {(message: string) => void} [onPanic]  the kernel's panic message
 * @property {boolean} [jit]  run user code with kwemu's JIT tier; needs the
 *   kernel built with it (build/9tab-jit.wasm); off by default
 * @property {import("./host9p.mjs").FsServer} [fs]  the 9P file server behind #Z (an Fs9p)
 * @property {Uint8Array} [nvram]  the machine's nvram, #Z/nvram (absent if not given);
 *   kernel writes change it in place, so a reboot with the same array keeps them
 * @property {EtherPortLike} [ether]  the node's ether port (#l0); none: no interface
 * @property {ScreenLike} [screen]  the node's screen (#i, #m, #b); none: no screen
 * @property {import("./host9p.mjs").SnarfLike} [snarf]  the host's clipboard text, #Z/snarf
 *   (rio's /dev/snarf); none: no #Z/snarf
 */

/**
 * A screen for the kernel (AGENTS.md "Screen"): its size, fixed at boot,
 * and what to do with changed pixels and the cursor.
 * @typedef {object} ScreenLike
 * @property {number} width  pixels
 * @property {number} height
 * @property {(x: number, y: number, w: number, h: number, rgba: Uint8ClampedArray) => void} flush
 *   changed pixels: a w by h rectangle at x, y, RGBA rows (alpha 255), a new array each time
 * @property {(c: {x: number, y: number, clr: Uint8Array, set: Uint8Array}) => void} [cursor]
 *   the Plan 9 cursor now (/dev/cursor: offset x, y; clr and set, 32 bytes each)
 */

/**
 * The part of an ether port (host/ether.mjs) the kernel uses.
 * @typedef {object} EtherPortLike
 * @property {Uint8Array} mac
 * @property {((frame: Uint8Array) => void) | null} onframe
 * @property {(frame: Uint8Array) => boolean} send
 */

/**
 * @typedef {object} EtherCounters
 * @property {number} txFrames  frames the kernel sent
 * @property {number} txBytes
 * @property {number} rxFrames  frames the kernel took
 * @property {number} rxBytes
 * @property {number} rxDropped  frames dropped because the host queue was full
 * @property {number} rxQueueMax  longest the host queue has been
 */

/**
 * @typedef {object} ExitResult
 * @property {"halt"|"reboot"|"panic"|"trap"|"stopped"} reason
 * @property {number} code  0 halt, 2 reboot, 1 panic/trap/stopped
 * @property {string} [message]  panic text or trap description
 */

/**
 * @typedef {object} Kernel
 * @property {(bytes: Uint8Array|string) => void} input  console input
 * @property {Promise<ExitResult>} exited
 * @property {() => void} stop  stop the instance at its next suspension
 * @property {{switches: number, started: number, freed: number, idles: number, yields: number, slices: number, events: Array<[string, number]>, ether: EtherCounters}} stats
 * @property {WebAssembly.Memory} memory
 * @property {boolean} memory64  the module has a 64-bit memory (build/9tab64*.wasm), not a lowered one
 * @property {(x: number, y: number, buttons: number) => void} mouse  absolute mouse state (buttons: 1, 2, 4; 8, 16 scroll)
 * @property {(code: string, down: boolean) => boolean} key  a physical key (KeyboardEvent.code); false if it has no scancode
 * @property {(bytes: Uint8Array) => void} scancodes  raw PS/2 set 1 scancodes
 * @property {(text: string) => void} text  text typed as runes (a soft keyboard, a paste)
 * @property {() => ({width: number, height: number, rgba: Uint8ClampedArray}|null)} framebuffer  a copy of the screen now
 */

import { createJitHost, moduleIsMemory64 } from "./jit.mjs";
import { scancodes as keyScancodes } from "./screen.mjs";

const IRQ_CONS = 1 << 0;
const IRQ_HOST9P = 1 << 1;
const IRQ_ETHER = 1 << 2;
const IRQ_INPUT = 1 << 3;
/** Queued input the host holds for the kernel; more is dropped. */
const INPUTQ = 4096;
/** Scancode or text bytes the kernel takes at a time, and how often. */
const KEYBATCH = 24;
/** Text costs kbdfs three messages a rune (press, release, the rune): less of it at a time. */
const TEXTBATCH = 8;
const KEYPACEMS = 10;
/** Dirty rectangles kept separate before they are merged into one. */
const MAXDIRTY = 16;
/** Least time between two flushes of changed pixels to the screen, ms. */
const FLUSHMS = 4;
/** Received frames the host holds for the kernel; more are dropped. */
const ETHERQ = 8192;
const MAXEVENTS = 4096;
/**
 * Longest the host's event loop goes without a turn while the kernel
 * runs, ms: a frame, a 9P reply or a key that comes in meanwhile waits
 * at most this long (and a slice, trap.c's Slicens) for the kernel.
 */
const TURNMS = 1;

/**
 * Run fn as a task of its own once the tasks already queued have run:
 * a host turn. It must cost little, since a busy kernel takes one every
 * TURNMS (a JSPI suspension and resumption with the task: about 1 us
 * under Node, 2 to 3 us in Chromium's workers). Under Node setImmediate
 * (after the event loop's I/O poll). In a browser a background-priority
 * scheduler.postTask task, which runs once the tasks already waiting
 * (received frames, the page's input) have run; else a MessageChannel
 * message. Never setTimeout(0): its least delay is 1 ms, 4 ms nested in
 * browsers, and a timer tick (15.6 ms) on Windows.
 * @type {(fn: () => void) => void}
 */
const task = (() => {
	if (typeof setImmediate === "function") return (fn) => { setImmediate(fn); };
	if (globalThis.scheduler?.postTask)
		return (fn) => { globalThis.scheduler.postTask(fn, { priority: "background" }); };
	if (typeof MessageChannel === "function") {
		const mc = new MessageChannel();
		/** @type {Array<() => void>} */
		const q = [];
		mc.port1.onmessage = () => { q.shift()?.(); };
		return (fn) => { q.push(fn); mc.port2.postMessage(0); };
	}
	return (fn) => { setTimeout(fn, 0); };
})();

/** @returns {Promise<never>} */
function never() {
	return new Promise(() => {});
}

function haveJSPI() {
	return typeof WebAssembly.Suspending === "function" && typeof WebAssembly.promising === "function";
}

/**
 * @param {BootOptions["wasm"]} wasm
 * @returns {Promise<WebAssembly.Module>}
 */
async function compile(wasm) {
	if (wasm instanceof WebAssembly.Module) return wasm;
	if (typeof Response !== "undefined" && wasm instanceof Response) {
		if (WebAssembly.compileStreaming) {
			try {
				return await WebAssembly.compileStreaming(wasm.clone());
			} catch {
				// wrong MIME type or similar: fall back to the bytes
			}
		}
		return WebAssembly.compile(await wasm.arrayBuffer());
	}
	return WebAssembly.compile(wasm);
}

/**
 * Boot a kernel.
 * @param {BootOptions} opts
 * @returns {Promise<Kernel>}
 */
export async function boot(opts) {
	if (!haveJSPI())
		throw new Error("9tab needs WebAssembly JSPI (WebAssembly.Suspending and WebAssembly.promising); this engine does not have it");
	const module = await compile(opts.wasm);
	const enc = new TextEncoder();
	const dec = new TextDecoder();
	const confBytes = enc.encode(opts.conf ?? "");
	const onConsole = opts.onConsole ?? (() => {});

	/** @type {WebAssembly.Memory} */
	let memory;
	let irqAddr = 0;
	const t0 = performance.now();
	/** @type {ExitResult|null} */
	let result = null;
	/** @type {(r: ExitResult) => void} */
	let resolveExit = () => {};
	const exited = new Promise((r) => (resolveExit = r));
	/** @type {Uint8Array[]} */
	const inq = [];
	let inoff = 0;
	/** @type {(() => void)|null} */
	let idleWake = null;
	/** @type {ReturnType<typeof setTimeout>|null} */
	let idleTimer = null;
	/** Suspended stacks: id -> resolve */
	const resumers = new Map();
	let lastYield = performance.now();
	const ether = opts.ether ?? null;
	/** @type {Uint8Array[]} received frames, oldest first */
	const etherq = [];
	let etherqHead = 0;
	const etherStats = { txFrames: 0, txBytes: 0, rxFrames: 0, rxBytes: 0, rxDropped: 0, rxQueueMax: 0 };
	const stats = { switches: 0, started: 0, freed: 0, idles: 0, yields: 0, slices: 0, events: /** @type {Array<[string, number]>} */ ([]), ether: etherStats };
	/** @type {(id: number) => Promise<void>} */
	let procEntry;
	const screen = opts.screen ?? null;
	/** @type {{ptr: number, width: number, height: number, stride: number}|null} the kernel's framebuffer */
	let fb = null;
	/** @type {number[][]} dirty rectangles [x0, y0, x1, y1] not yet given to the screen */
	let dirty = [];
	/** @type {ReturnType<typeof setTimeout>|null} */
	let flushTimer = null;
	/** a flush is due (a task or flushTimer) */
	let flushPending = false;
	let lastFlush = -Infinity;
	/** @type {number[][]} [x, y, buttons], oldest first */
	const mouseq = [];
	/** the buttons of the last mouse event the kernel took */
	let mouseTaken = 0;
	/**
	 * Scancodes and text, one stream in the order they came; adjacent
	 * runs of one kind are merged.
	 * @type {{ sc: boolean, b: Uint8Array }[]}
	 */
	const keyq = [];
	let keyqBytes = 0;
	const screenStats = { flushes: 0, rects: 0, pixels: 0, cursors: 0, mouse: 0, keys: 0, text: 0 };
	/** @type {any} */ (stats).screen = screenStats;

	const u8 = () => new Uint8Array(memory.buffer);
	const bytes = (p, n) => u8().slice(p >>> 0, (p >>> 0) + (n >>> 0));
	const event = (what, id) => {
		if (stats.events.length < MAXEVENTS) stats.events.push([what, id]);
	};

	/** @param {ExitResult} r */
	function finish(r) {
		if (result) return;
		result = r;
		if (idleTimer !== null) clearTimeout(idleTimer);
		idleTimer = null;
		idleWake = null;
		resumers.clear();
		if (ether && ether.onframe === onEtherFrame) ether.onframe = null;
		etherq.length = 0;
		// what the kernel drew last (a boot failure, powering off) stays on the screen
		if (paceTimer !== null) clearTimeout(paceTimer);
		flushScreen();
		resolveExit(r);
	}

	function trap(e) {
		const msg = e instanceof Error ? (e.stack || e.message) : String(e);
		finish({ reason: "trap", code: 1, message: msg });
	}

	function irqword() {
		return new Uint32Array(memory.buffer, irqAddr, 1);
	}

	/** A frame from the port: queue it (bounded) and raise IRQ_ETHER. @param {Uint8Array} f */
	function onEtherFrame(f) {
		if (result) return;
		const n = etherq.length - etherqHead;
		if (n >= ETHERQ) {
			etherStats.rxDropped++;
			return;
		}
		etherq.push(f);
		if (n + 1 > etherStats.rxQueueMax) etherStats.rxQueueMax = n + 1;
		irqword()[0] |= IRQ_ETHER;
		wakeIdle();
	}

	/** Give the screen the pixels of the dirty rectangles. */
	function flushScreen() {
		if (flushTimer !== null) clearTimeout(flushTimer);
		flushTimer = null;
		flushPending = false;
		if (!fb || !screen || dirty.length === 0) return;
		lastFlush = performance.now();
		const m = u8();
		for (const [x0, y0, x1, y1] of dirty) {
			const w = x1 - x0, h = y1 - y0;
			const rgba = new Uint8ClampedArray(w * h * 4);
			for (let y = 0; y < h; y++) {
				const o = fb.ptr + (y0 + y) * fb.stride + x0 * 4;
				rgba.set(m.subarray(o, o + w * 4), y * w * 4);
			}
			for (let i = 3; i < rgba.length; i += 4) rgba[i] = 255;
			screenStats.rects++;
			screenStats.pixels += w * h;
			screen.flush(x0, y0, w, h, rgba);
		}
		screenStats.flushes++;
		dirty = [];
	}

	/** A rectangle the kernel changed: merged with the others, given to the screen from a macrotask. */
	function addDirty(x0, y0, x1, y1) {
		if (!fb) return;
		x0 = Math.max(0, x0); y0 = Math.max(0, y0);
		x1 = Math.min(fb.width, x1); y1 = Math.min(fb.height, y1);
		if (x0 >= x1 || y0 >= y1) return;
		let r = [x0, y0, x1, y1];
		// absorb every rectangle that overlaps or touches the new one
		for (let i = 0; i < dirty.length;) {
			const d = dirty[i];
			if (d[0] <= r[2] && r[0] <= d[2] && d[1] <= r[3] && r[1] <= d[3]) {
				r = [Math.min(d[0], r[0]), Math.min(d[1], r[1]), Math.max(d[2], r[2]), Math.max(d[3], r[3])];
				dirty.splice(i, 1);
				i = 0;
			} else
				i++;
		}
		dirty.push(r);
		if (dirty.length > MAXDIRTY) {
			const b = dirty.reduce((a, d) => [Math.min(a[0], d[0]), Math.min(a[1], d[1]), Math.max(a[2], d[2]), Math.max(a[3], d[3])]);
			dirty = [b];
		}
		if (!flushPending) {
			// at the next host turn, or FLUSHMS after the last flush
			flushPending = true;
			const wait = lastFlush + FLUSHMS - performance.now();
			if (wait <= 0) task(flushScreen);
			else flushTimer = setTimeout(flushScreen, wait);
		}
	}

	function raiseInput() {
		if (result) return;
		irqword()[0] |= IRQ_INPUT;
		wakeIdle();
	}

	/*
	 * Keys and text go to the kernel a little at a time: kbdfs drops a
	 * rune its reader (rio) is more than 128 messages behind on, so a
	 * paste or a burst is paced, KEYBATCH bytes every KEYPACEMS.
	 */
	/** @type {ReturnType<typeof setTimeout>|null} */
	let paceTimer = null;
	let keyHeld = false;
	function paceInput() {
		if (paceTimer !== null || result) return;
		paceTimer = setTimeout(() => {
			paceTimer = null;
			keyHeld = false;
			if (keyq.length) raiseInput();
		}, KEYPACEMS);
	}

	/** Queue scancodes (sc) or text, after what is queued already. @param {boolean} sc @param {Uint8Array} b */
	function queueKeys(sc, b) {
		if (result || !screen || b.length === 0 || keyqBytes + b.length > 64 * INPUTQ) return;
		const last = keyq[keyq.length - 1];
		if (last && last.sc === sc) {
			const m = new Uint8Array(last.b.length + b.length);
			m.set(last.b);
			m.set(b, last.b.length);
			last.b = m;
		} else
			keyq.push({ sc, b });
		keyqBytes += b.length;
		raiseInput();
	}

	/**
	 * The kernel takes from the head of the stream, the kind it asks for
	 * only: at most KEYBATCH bytes a pacing step, text in whole runes.
	 * @param {boolean} sc @param {number} p @param {number} n
	 */
	function takeKeys(sc, p, n) {
		const h = keyq[0];
		if (keyHeld || !h || h.sc !== sc) return 0;
		let k = Math.min(n >>> 0, h.b.length, sc ? KEYBATCH : TEXTBATCH);
		if (!sc && k < h.b.length)
			while (k > 0 && (h.b[k] & 0xc0) === 0x80) k--;
		if (k === 0) return 0;
		u8().set(h.b.subarray(0, k), p >>> 0);
		if (k === h.b.length) keyq.shift();
		else h.b = h.b.subarray(k);
		keyqBytes -= k;
		keyHeld = true;
		paceInput();
		return k;
	}

	function wakeIdle() {
		if (idleTimer !== null) clearTimeout(idleTimer);
		idleTimer = null;
		const w = idleWake;
		idleWake = null;
		lastYield = performance.now();
		if (w) w();
	}

	const imports = {
		"9tab": {
			host_log(p, n) {
				if (n > 0) onConsole(bytes(p, n));
			},
			host_panic(p, n) {
				const message = dec.decode(bytes(p, n));
				if (opts.onPanic) opts.onPanic(message);
				finish({ reason: "panic", code: 1, message });
			},
			host_exit(code) {
				finish(code === 2 ? { reason: "reboot", code: 2 } : { reason: "halt", code: 0 });
			},
			host_now() {
				return Math.round((performance.now() - t0) * 1e6);
			},
			host_wallclock() {
				return Date.now() * 1e6;
			},
			host_random(p, n) {
				const m = u8();
				for (let o = 0; o < n; o += 65536)
					crypto.getRandomValues(m.subarray((p >>> 0) + o, (p >>> 0) + Math.min(n, o + 65536)));
			},
			host_cons_read(p, n) {
				let got = 0;
				const m = u8();
				while (got < n && inq.length) {
					const b = inq[0];
					const k = Math.min(n - got, b.length - inoff);
					m.set(b.subarray(inoff, inoff + k), (p >>> 0) + got);
					got += k;
					inoff += k;
					if (inoff === b.length) {
						inq.shift();
						inoff = 0;
					}
				}
				return got;
			},
			host_idle: new WebAssembly.Suspending((ms) => {
				if (result) return never();
				if (irqword()[0] !== 0) return undefined;
				stats.idles++;
				return new Promise((resolve) => {
					idleWake = resolve;
					if (ms === 0) task(wakeIdle);
					else if (ms >= 0) idleTimer = setTimeout(wakeIdle, ms);
				});
			}),
			host_yield: new WebAssembly.Suspending(() => {
				if (result) return never();
				stats.slices++;
				const now = performance.now();
				if (now - lastYield < TURNMS) return 0;
				lastYield = now;
				stats.yields++;
				return new Promise((resolve) => task(() => {
					lastYield = performance.now();
					if (!result) resolve(1);
				}));
			}),
			host_switch: new WebAssembly.Suspending((from, to) => {
				if (result) return never();
				stats.switches++;
				if (from === to) return undefined;
				const parked = new Promise((resolve) => resumers.set(from, resolve));
				const resume = resumers.get(to);
				let run;
				if (resume) {
					resumers.delete(to);
					run = resume;
				} else {
					stats.started++;
					event("start", to);
					run = () => procEntry(to).then(() => trap(new Error(`stack ${to} returned from proc_entry`)), trap);
				}
				// Switches resolve promises (microtasks); a kernel that never
				// idles would starve the host's timers and input, so every
				// TURNMS the next stack runs from a host turn instead.
				const now = performance.now();
				if (now - lastYield >= TURNMS) {
					lastYield = now;
					stats.yields++;
					task(() => {
						lastYield = performance.now();
						if (!result) run();
					});
				} else
					queueMicrotask(run);
				return parked;
			}),
			host_stack_free(id) {
				stats.freed++;
				event("free", id);
				resumers.delete(id);
			},
			host_ether_mac(p) {
				if (!ether) return 0;
				u8().set(ether.mac.subarray(0, 6), p >>> 0);
				return 1;
			},
			host_ether_send(p, n) {
				if (!ether || result) return;
				etherStats.txFrames++;
				etherStats.txBytes += n >>> 0;
				ether.send(bytes(p, n));
			},
			host_ether_recv(p, n) {
				if (etherqHead >= etherq.length) return 0;
				const f = etherq[etherqHead];
				etherq[etherqHead++] = undefined;
				if (etherqHead >= etherq.length) {
					etherq.length = 0;
					etherqHead = 0;
				}
				const k = Math.min(f.length, n >>> 0);
				u8().set(f.subarray(0, k), p >>> 0);
				etherStats.rxFrames++;
				etherStats.rxBytes += k;
				return k;
			},
			host_screen_size(p) {
				if (!screen) return 0;
				const v = new DataView(memory.buffer, p >>> 0, 8);
				v.setUint32(0, screen.width >>> 0, true);
				v.setUint32(4, screen.height >>> 0, true);
				return 1;
			},
			host_screen_init(p, w, h, stride) {
				if (!screen) return;
				fb = { ptr: p >>> 0, width: w, height: h, stride };
			},
			host_screen_flush(x0, y0, x1, y1) {
				addDirty(x0, y0, x1, y1);
			},
			host_cursor(p) {
				if (!screen) return;
				const b = bytes(p, 72);
				const v = new DataView(b.buffer);
				screenStats.cursors++;
				screen.cursor?.({ x: v.getInt32(0, true), y: v.getInt32(4, true), clr: b.slice(8, 40), set: b.slice(40, 72) });
			},
			host_mouse_read(p) {
				const e = mouseq.shift();
				if (!e) return 0;
				mouseTaken = e[2];
				const v = new DataView(memory.buffer, p >>> 0, 12);
				v.setInt32(0, e[0], true);
				v.setInt32(4, e[1], true);
				v.setInt32(8, e[2], true);
				return 1;
			},
			host_kbd_read(p, n) {
				return takeKeys(true, p, n);
			},
			host_kbd_text(p, n) {
				return takeKeys(false, p, n);
			},
			host_conf(p, n) {
				u8().set(confBytes.subarray(0, Math.min(n, confBytes.length)), p >>> 0);
				return confBytes.length;
			},
			...host9pImports(opts.fs, {
				mem: u8,
				nvram: opts.nvram,
				snarf: opts.snarf,
				raise() {
					if (result) return;
					irqword()[0] |= IRQ_HOST9P;
					wakeIdle();
				},
			}),
		},
	};

	// a kernel linked with kwemu-jit.o imports its JIT host (AGENTS.md, "JIT host")
	let ex = /** @type {any} */ (null);
	let jit = null;
	// the linker's wasm64 module or the same lowered to a 32-bit memory and table
	const memory64 = moduleIsMemory64(module);
	if (WebAssembly.Module.imports(module).some((i) => i.module === "unkernel")) {
		jit = createJitHost({
			memory: () => memory,
			table: () => ex?.__indirect_function_table,
			memory64: () => memory64,
			enabled: !!opts.jit,
		});
		/** @type {any} */ (imports).unkernel = jit.imports;
	} else if (opts.jit)
		throw new Error("boot({ jit: true }) needs the kernel built with kwemu's JIT (build/9tab-jit.wasm)");
	const instance = await WebAssembly.instantiate(module, imports);
	ex = /** @type {any} */ (instance.exports);
	memory = ex.memory;
	irqAddr = ex.hostirq() >>> 0;
	procEntry = WebAssembly.promising(ex.proc_entry);
	const kmain = WebAssembly.promising(ex.kmain);
	if (ether) ether.onframe = onEtherFrame;
	queueMicrotask(() => {
		kmain().then(() => trap(new Error("kmain returned")), trap);
	});

	return {
		input(data) {
			if (result) return;
			const b = typeof data === "string" ? enc.encode(data) : new Uint8Array(data);
			if (b.length === 0) return;
			inq.push(b);
			irqword()[0] |= IRQ_CONS;
			wakeIdle();
		},
		exited,
		stop() {
			finish({ reason: "stopped", code: 1 });
		},
		stats,
		memory,
		mouse(x, y, buttons) {
			if (result || !screen) return;
			screenStats.mouse++;
			x = Math.round(x) | 0;
			y = Math.round(y) | 0;
			buttons &= 31;
			// a move replaces a queued move with the same buttons: only
			// positions are lost, never where a button went down or up
			const last = mouseq[mouseq.length - 1];
			const before = mouseq.length > 1 ? mouseq[mouseq.length - 2][2] : mouseTaken;
			if (last && last[2] === buttons && before === buttons) {
				last[0] = x;
				last[1] = y;
			} else if (mouseq.length < INPUTQ)
				mouseq.push([x, y, buttons]);
			raiseInput();
		},
		key(code, down) {
			const b = keyScancodes(code, down);
			if (!b) return false;
			this.scancodes(b);
			return true;
		},
		scancodes(b) {
			if (result || !screen || b.length === 0) return;
			screenStats.keys += b.length;
			queueKeys(true, Uint8Array.from(b));
		},
		text(t) {
			if (result || !screen || !t) return;
			const b = enc.encode(t);
			screenStats.text += b.length;
			queueKeys(false, b);
		},
		framebuffer() {
			if (!fb) return null;
			const m = u8();
			const rgba = new Uint8ClampedArray(fb.width * fb.height * 4);
			for (let y = 0; y < fb.height; y++) {
				const o = fb.ptr + y * fb.stride;
				rgba.set(m.subarray(o, o + fb.width * 4), y * fb.width * 4);
			}
			for (let i = 3; i < rgba.length; i += 4) rgba[i] = 255;
			return { width: fb.width, height: fb.height, rgba };
		},
		jit: jit ? jit.stats : null,
		memory64,
	};
}
