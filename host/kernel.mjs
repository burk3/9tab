// SPDX-License-Identifier: MIT
// The 9back core runtime: instantiate build/9back.wasm, run its kernel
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
 *   kernel built with it (build/9back-jit.wasm); off by default
 * @property {import("./host9p.mjs").FsServer} [fs]  the 9P file server behind #Z (an Fs9p)
 * @property {Uint8Array} [nvram]  the machine's nvram, #Z/nvram (absent if not given);
 *   kernel writes change it in place, so a reboot with the same array keeps them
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
 * @property {{switches: number, started: number, freed: number, idles: number, yields: number, events: Array<[string, number]>}} stats
 * @property {WebAssembly.Memory} memory
 */

import { createJitHost } from "./jit.mjs";

const IRQ_CONS = 1 << 0;
const IRQ_HOST9P = 1 << 1;
const MAXEVENTS = 4096;
/** Longest run of stack switches without returning to the host event loop, ms. */
const YIELDMS = 20;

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
		throw new Error("9back needs WebAssembly JSPI (WebAssembly.Suspending and WebAssembly.promising); this engine does not have it");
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
	const stats = { switches: 0, started: 0, freed: 0, idles: 0, yields: 0, events: /** @type {Array<[string, number]>} */ ([]) };
	/** @type {(id: number) => Promise<void>} */
	let procEntry;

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
		resolveExit(r);
	}

	function trap(e) {
		const msg = e instanceof Error ? (e.stack || e.message) : String(e);
		finish({ reason: "trap", code: 1, message: msg });
	}

	function irqword() {
		return new Uint32Array(memory.buffer, irqAddr, 1);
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
		"9back": {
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
					if (ms >= 0) idleTimer = setTimeout(wakeIdle, ms);
				});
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
				// YIELDMS the next stack runs from a macrotask instead.
				const now = performance.now();
				if (now - lastYield >= YIELDMS) {
					lastYield = now;
					stats.yields++;
					setTimeout(() => {
						lastYield = performance.now();
						if (!result) run();
					}, 0);
				} else
					queueMicrotask(run);
				return parked;
			}),
			host_stack_free(id) {
				stats.freed++;
				event("free", id);
				resumers.delete(id);
			},
			host_conf(p, n) {
				u8().set(confBytes.subarray(0, Math.min(n, confBytes.length)), p >>> 0);
				return confBytes.length;
			},
			...host9pImports(opts.fs, {
				mem: u8,
				nvram: opts.nvram,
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
	if (WebAssembly.Module.imports(module).some((i) => i.module === "unkernel")) {
		jit = createJitHost({
			memory: () => memory,
			table: () => ex?.__indirect_function_table,
			enabled: !!opts.jit,
		});
		/** @type {any} */ (imports).unkernel = jit.imports;
	} else if (opts.jit)
		throw new Error("boot({ jit: true }) needs the kernel built with kwemu's JIT (build/9back-jit.wasm)");
	const instance = await WebAssembly.instantiate(module, imports);
	ex = /** @type {any} */ (instance.exports);
	memory = ex.memory;
	irqAddr = ex.hostirq() >>> 0;
	procEntry = WebAssembly.promising(ex.proc_entry);
	const kmain = WebAssembly.promising(ex.kmain);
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
		jit: jit ? jit.stats : null,
	};
}
