// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Host side of kwemu's JIT tier (emu/src/emu/jitcore.zig; contract in
// emu/include/kw_emu.h, emu/KERNEL.md and AGENTS.md "JIT host"). Ported
// from unkernel's js/core/jit.ts; plain ESM, no dependencies, Node and
// browsers.
//
// A kernel linked with build/kwemu-jit.o imports three functions from wasm
// module "unkernel":
//
//   kw_host_jit_caps() -> u32        bit 0 available, bit 1 32-bit memory
//                                    (a lowered kernel: the code imports a
//                                    32-bit env.memory and env.table and
//                                    wraps its addresses), bit 2 eager (tests only),
//                                    bit 3 shared memory, bit 4 the kernel's
//                                    table is offered as env.table (always),
//                                    bit 5 the engine compiles fixed-width
//                                    SIMD (v128)
//   kw_host_jit_compile(ptr: i64, len: i64, slot: i32, flags: i32) -> i32
//                                    compile the module at ptr (it imports
//                                    env.memory and maybe env.table, exports
//                                    "f") and install "f" in table slot
//                                    `slot`; 0 ok, -1 failed; flags bit 0:
//                                    f(x, 0, irqp, jl) returns 0 at once
//   kw_host_jit_free(slot: i32)      put the slot's original function back
//
// ptr and len are wasm64 pointers/sizes, so they arrive as BigInt, also
// from a lowered kernel (the lowering keeps i64 at the boundary).
//
// kwemu owns the slots: 1024 stub functions already in the kernel's
// exported __indirect_function_table, so the table never grows. Compiling
// is synchronous (new WebAssembly.Module / Instance); modules are a few
// KiB. V8 compiles a wasm function at its first call; with flags bit 0 the
// host calls f(0, 0, 0, 0) once inside the import so that this happens
// here too. A failure returns -1 (kwemu then interprets that block for
// good) and never throws into the kernel. The only reference to a compiled
// module is its table slot, so a free releases it.
//
// Released is not collected, though: a compiled module costs the engine more
// memory than its garbage collector sees, and JavaScriptCore schedules
// collections from a heap size that includes the kernel's memory. So the
// host counts collected modules (FinalizationRegistry) and, while
// RETAINED_NUDGE or more freed modules are uncollected, allocates and
// detaches an ArrayBuffer on every compile (doubling while that does not
// lead to a collection, up to NUDGE_MAX); at RETAINED_LIMIT it refuses
// compiles (kwemu interprets those blocks) until the engine catches up.

/**
 * @typedef {object} JitStats
 * @property {boolean} enabled the host offers the JIT
 * @property {boolean} requested kwemu asked (kw_host_jit_caps was called)
 * @property {number} compiled blocks compiled and installed
 * @property {number} live compiled blocks currently installed
 * @property {number} maxLive most installed at once (kwemu's pool has 1024 slots)
 * @property {number} freed slots kwemu released
 * @property {number} failed compiles that failed, plus rejected calls
 * @property {number} compileMs total time compiling, instantiating and warming, in ms
 * @property {number} maxCompileMs longest single compile, in ms
 * @property {number} bytes total size of the compiled modules
 * @property {number} collected compiled modules the engine collected (-1: unknown)
 * @property {number} retained freed modules not collected yet (-1: unknown)
 * @property {number} maxRetained most freed modules uncollected at once (-1: unknown)
 * @property {number} gcNudges ArrayBuffers allocated to prompt a collection
 * @property {number} refused compiles refused because `retained` reached the limit
 */

/**
 * @typedef {object} JitHostOptions
 * @property {() => WebAssembly.Memory} memory the kernel's memory, read at call time
 * @property {() => (WebAssembly.Table | undefined)} table the kernel's exported
 *   __indirect_function_table, read at call time (first needed by kw_cpu_init)
 * @property {() => boolean} [memory64] whether that memory is memory64 (moduleIsMemory64 of the
 *   kernel; default: true)
 * @property {boolean} [enabled] offer the JIT (default true; false: caps 0, kwemu interprets)
 * @property {boolean} [eager] caps bit 2, compile every block on its first entry (tests only)
 * @property {boolean} [simd] offer fixed-width SIMD (default: when the engine validates it)
 * @property {(msg: string) => void} [log]
 * @property {number} [retainedNudge] default RETAINED_NUDGE; Infinity: never
 * @property {number} [retainedLimit] default RETAINED_LIMIT; Infinity: never
 */

const CAP_AVAILABLE = 1;
const CAP_MEM32 = 2;
const CAP_EAGER = 4;
const CAP_SHARED = 8;
const CAP_TABLE = 16;
const CAP_SIMD = 32;
/** A module whose function returns i8x16.popcnt(i8x16.splat(0)): engines without SIMD reject it. */
const SIMD_PROBE = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11]);
/** kw_host_jit_compile flags bit 0: f(x, 0, irqp, jl) returns 0 at once. */
const WARM = 1;
/** kwemu's emit buffer is 32 KiB; anything much larger is not from kwemu. */
const MAX_MODULE = 1 << 20;
const MAX_LOGGED = 5;
const RETAINED_NUDGE = 256;
const RETAINED_LIMIT = 2048;
const NUDGE_BYTES = 64 << 20;
const NUDGE_MAX = 2 ** 32;
const NUDGE_PATIENCE_MS = 250;

/** @param {number} id @param {number[]} body a module section */
const section = (id, body) => [id, body.length, ...body];
const ENV = [3, 101, 110, 118];
/** limits with a minimum of 1: flag 0, or 4 for a 64-bit index */
const limits1 = (/** @type {boolean} */ i64) => [i64 ? 4 : 0, 1];

/**
 * The kernel's side of the probe: a module that defines a memory and a
 * funcref table of one kind, 32- or 64-bit, and exports them as the
 * kernel exports its own ("memory", "table").
 * @param {boolean} i64
 */
function probeKernel(i64) {
  return new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0,
    ...section(4, [1, 0x70, ...limits1(i64)]),
    ...section(5, [1, ...limits1(i64)]),
    ...section(7, [2, 6, 109, 101, 109, 111, 114, 121, 2, 0, 5, 116, 97, 98, 108, 101, 1, 0])]);
}

/**
 * A module like the JIT's in what it asks of the engine: it imports the
 * kernel's memory as env.memory and its table as env.table (both 32- or
 * both 64-bit, as kwemu emits them for that kernel) and exports f, which
 * loads from the memory and returns 42 plus the (zero) word it read.
 * @param {boolean} i64
 */
function probeJit(i64) {
  return new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0,
    ...section(1, [1, 0x60, 0, 1, 0x7f]),
    ...section(2, [2, ...ENV, 6, 109, 101, 109, 111, 114, 121, 2, ...limits1(i64), ...ENV, 5, 116, 97, 98, 108, 101, 1, 0x70, ...limits1(i64)]),
    ...section(3, [1, 0]),
    ...section(7, [1, 1, 102, 0, 0]),
    // f: (i32|i64).const 0; i32.load; i32.const 42; i32.add
    ...section(10, [1, 10, 0, i64 ? 0x42 : 0x41, 0, 0x28, 2, 0, 0x41, 42, 0x6a, 0x0b])]);
}

/**
 * Does this kernel module have a 64-bit (memory64) memory? The kernel
 * comes as the linker's wasm64 module (build/9tab64*.wasm) and the same
 * lowered to a 32-bit memory and table (build/9tab*.wasm), with i64
 * pointers in the code either way. The JS API shows no memory's type, so
 * this reads the linker's "target_features" section, from which the
 * lowering drops memory64; a module without the section counts as wasm64.
 * @param {WebAssembly.Module} module
 * @returns {boolean}
 */
export function moduleIsMemory64(module) {
  const secs = WebAssembly.Module.customSections(module, "target_features");
  if (!secs.length) return true;
  const b = new Uint8Array(secs[0]);
  let p = 0;
  const leb = () => {
    let v = 0, s = 0, c;
    do { c = b[p++]; v += (c & 0x7f) * 2 ** s; s += 7; } while (c & 0x80);
    return v;
  };
  for (let n = leb(); n > 0 && p < b.length; n--) {
    const prefix = String.fromCharCode(b[p++]);
    const len = leb();
    const name = new TextDecoder().decode(b.subarray(p, p + len));
    p += len;
    if (name === "memory64") return prefix !== "-";
  }
  return false;
}

/**
 * Why this environment cannot run kwemu's JIT, or null if it can: the JIT
 * compiles small modules synchronously (new WebAssembly.Module, refused
 * where a Content-Security-Policy lacks 'wasm-unsafe-eval', and on some
 * engines' main threads above a size limit; the node runs in a Worker),
 * instantiates them with the kernel's memory and table and stores their
 * function in the table. This does all of that once with a tiny module,
 * against a memory and table of the kernel's kind: 32-bit (the lowered
 * kernels, which are served) unless `memory64`.
 * @param {boolean} [memory64]
 * @returns {string|null}
 */
export function jitUnusable(memory64 = false) {
  try {
    if (typeof WebAssembly !== "object" || typeof WebAssembly.Module !== "function" || typeof WebAssembly.Instance !== "function")
      return "no synchronous WebAssembly.Module";
    const k = /** @type {any} */ (new WebAssembly.Instance(new WebAssembly.Module(probeKernel(memory64))).exports);
    const f = new WebAssembly.Instance(new WebAssembly.Module(probeJit(memory64)), { env: { memory: k.memory, table: k.table } }).exports.f;
    k.table.set(memory64 ? 0n : 0, f);
    if (k.table.get(memory64 ? 0n : 0)() !== 42) return "a compiled module returned the wrong value";
    return null;
  } catch (e) {
    return /** @type {Error} */ (e)?.message || String(e);
  }
}

/** Whether this engine compiles fixed-width SIMD (caps bit 5). */
export function jitSimd() {
  try {
    return WebAssembly.validate(SIMD_PROBE);
  } catch {
    return false;
  }
}

/**
 * The JIT host of one kernel instance. Pass `host.imports` as import module
 * "unkernel"; the accessors are read when kwemu calls, so they may refer to
 * the instance's exports, which exist only after instantiation.
 * @param {JitHostOptions} opts
 */
export function createJitHost(opts) {
  const enabled = opts.enabled !== false && typeof WebAssembly === "object" &&
    typeof WebAssembly.Module === "function" && typeof WebAssembly.Instance === "function";
  const tracked = typeof FinalizationRegistry === "function";
  /** @type {JitStats} */
  const stats = {
    enabled, requested: false, compiled: 0, live: 0, maxLive: 0, freed: 0, failed: 0, compileMs: 0, maxCompileMs: 0, bytes: 0,
    collected: tracked ? 0 : -1, retained: tracked ? 0 : -1, maxRetained: tracked ? 0 : -1, gcNudges: 0, refused: 0,
  };
  /** slot -> the function it held before its first compile (kwemu's stub). @type {Map<number, unknown>} */
  const saved = new Map();
  const fin = tracked ? new FinalizationRegistry(collected) : undefined;
  const nudgeAt = opts.retainedNudge ?? RETAINED_NUDGE;
  const limit = opts.retainedLimit ?? RETAINED_LIMIT;
  let nudgeBytes = NUDGE_BYTES, nudgeCheckAt = 0, nudgeCheckCollected = 0, logged = 0;
  /** @type {boolean | undefined} */
  let simd = opts.simd;

  /** @param {WebAssembly.Table} t @param {number} slot */
  const idx = (t, slot) => (typeof t.length === "bigint" ? BigInt(slot) : slot);

  /** @param {string} msg */
  function warn(msg) {
    if (logged >= MAX_LOGGED) return;
    logged++;
    opts.log?.(`[jit] ${msg}${logged === MAX_LOGGED ? " (further JIT messages suppressed)" : ""}`);
  }

  function freedOne() {
    stats.freed++;
    if (!fin) return;
    stats.retained = stats.freed - stats.collected;
    if (stats.retained > stats.maxRetained) stats.maxRetained = stats.retained;
  }

  function collected() {
    stats.collected++;
    stats.retained = Math.max(0, stats.freed - stats.collected);
  }

  /** Make the engine count a large allocation towards its next collection. */
  function nudge() {
    const now = performance.now();
    if (stats.collected !== nudgeCheckCollected) {
      nudgeCheckCollected = stats.collected;
      nudgeCheckAt = now;
    } else if (now - nudgeCheckAt >= NUDGE_PATIENCE_MS) {
      if (nudgeCheckAt > 0 && nudgeBytes < NUDGE_MAX) nudgeBytes *= 2;
      nudgeCheckAt = now;
    }
    try {
      const ab = /** @type {ArrayBuffer & { transfer?: (n: number) => ArrayBuffer }} */ (new ArrayBuffer(nudgeBytes));
      ab.transfer?.(0);
      stats.gcNudges++;
    } catch {
      if (nudgeBytes > 1 << 20) nudgeBytes >>= 1;
    }
  }

  /** An existing, non-null table entry that is not slot 0. @param {WebAssembly.Table} t @param {number} slot */
  function validSlot(t, slot) {
    if (!Number.isInteger(slot) || slot <= 0 || slot >= Number(t.length)) return false;
    return saved.has(slot) || typeof t.get(/** @type {any} */ (idx(t, slot))) === "function";
  }

  function caps() {
    stats.requested = true;
    if (!stats.enabled) return 0;
    if (!opts.table()) {
      warn("the kernel exports no __indirect_function_table; JIT off");
      return 0;
    }
    const mem = opts.memory();
    const shared = typeof SharedArrayBuffer !== "undefined" && mem.buffer instanceof SharedArrayBuffer;
    simd ??= jitSimd();
    return CAP_AVAILABLE | ((opts.memory64?.() ?? true) ? 0 : CAP_MEM32) | (opts.eager ? CAP_EAGER : 0) |
      (shared ? CAP_SHARED : 0) | CAP_TABLE | (simd ? CAP_SIMD : 0);
  }

  /** @param {bigint | number} ptr @param {bigint | number} len @param {number} slot @param {number} [flags] */
  function compile(ptr, len, slot, flags = 0) {
    if (stats.retained >= nudgeAt) nudge();
    if (stats.retained >= limit) {
      if (stats.refused++ === 0) opts.log?.(`[jit] ${stats.retained} freed modules not collected by the engine yet; refusing compiles until it catches up`);
      return -1;
    }
    const t0 = performance.now();
    try {
      const table = opts.table();
      if (!stats.enabled || !table) throw new Error("JIT not enabled");
      if (!validSlot(table, slot)) throw new Error(`bad slot ${slot}`);
      const p = Number(ptr), n = Number(len);
      const mem = opts.memory();
      if (!(n > 0 && n <= MAX_MODULE && p >= 0 && p + n <= mem.buffer.byteLength)) throw new Error(`bad module range ${p}+${n}`);
      // The Module constructor copies the bytes; the JS API takes no shared views.
      const view = new Uint8Array(mem.buffer, p, n);
      const module = new WebAssembly.Module(mem.buffer instanceof ArrayBuffer ? view : view.slice());
      const f = new WebAssembly.Instance(module, { env: { memory: mem, table } }).exports.f;
      if (typeof f !== "function") throw new Error("the module exports no function f");
      if (flags & WARM) f(0n, 0n, 0n, 0n);
      const i = /** @type {any} */ (idx(table, slot));
      const prev = table.get(i);
      table.set(i, f);
      fin?.register(module, 0);
      // A compile into an installed slot (after a second kw_cpu_init, which
      // forgets slots) replaces it and keeps the original stub.
      if (saved.has(slot)) freedOne();
      else saved.set(slot, prev);
      stats.compiled++;
      stats.bytes += n;
      return 0;
    } catch (e) {
      stats.failed++;
      warn(`compile into slot ${slot} failed: ${/** @type {Error} */ (e)?.message ?? e}`);
      return -1;
    } finally {
      const ms = performance.now() - t0;
      stats.compileMs += ms;
      if (ms > stats.maxCompileMs) stats.maxCompileMs = ms;
      stats.live = saved.size;
      if (stats.live > stats.maxLive) stats.maxLive = stats.live;
    }
  }

  /** @param {number} slot */
  function free(slot) {
    try {
      const table = opts.table();
      if (!saved.has(slot) || !table) throw new Error(`free of slot ${slot}, which holds no compiled block`);
      table.set(/** @type {any} */ (idx(table, slot)), saved.get(slot));
      saved.delete(slot);
      freedOne();
    } catch (e) {
      stats.failed++;
      warn(/** @type {Error} */ (e)?.message ?? String(e));
    } finally {
      stats.live = saved.size;
    }
  }

  return {
    stats,
    /** The three imports of module "unkernel". */
    imports: {
      kw_host_jit_caps: caps,
      kw_host_jit_compile: compile,
      kw_host_jit_free: free,
    },
    /** Compiled blocks currently installed. */
    installed: () => saved.size,
  };
}
