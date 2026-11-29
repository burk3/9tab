// SPDX-License-Identifier: MIT
// kwemu as 9tab links and drives it: the C test kernel (test/emu/kernel.c,
// linked against build/kwemu.o and build/kwemu-jit.o by tools/build-emu.mjs)
// builds Sv48 page tables per kw_emu.h and runs the AArch64 cases of
// test/emu/guest.S with kw_run, servicing events from JavaScript. Also runs
// upstream's guest tests (emu/test/a64-test.mjs) and, with EMU_UPSTREAM=1,
// upstream's unit tests (`zig build test`). EMU_NOBUILD=1 skips the build.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createJitHost } from "../host/jit.mjs";
import { readWasm } from "./emu/wasmobj.mjs";
import { findWasmOpt } from "../tools/getbinaryen.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const build = join(root, "build");

// kw_emu.h
const EV = { BUDGET: 0, SYSCALL: 1, FAULT: 2, ILLEGAL: 3, BREAKPOINT: 4, MISALIGNED: 5, INTERRUPT: 6 };
const ACC = { READ: 0, WRITE: 1, EXEC: 2 };
const V = 1, R = 2, W = 4, X = 8, U = 16, A = 64, D = 128, SW = 256;
const RX = V | R | X | U | A, RW = V | R | W | U | A | D, RO = V | R | U | A;
const PG = 4096n;
const TEXT = 0x10000n, DATA = 0x20000n;
const USTKTOP = 0x7fffff0000n; // 9front arm64: (2^35 - 1) - 0xffff

before(() => {
  if (process.env.EMU_NOBUILD) return;
  const p = spawnSync(process.execPath, [join(root, "tools", "build-emu.mjs")], { cwd: root, encoding: "utf8" });
  assert.equal(p.status, 0, `tools/build-emu.mjs failed:\n${p.stdout}${p.stderr}`);
});

/** Symbols of an ELF64 little-endian file (name -> value). @param {Buffer} b */
function elfSymbols(b) {
  const shoff = Number(b.readBigUInt64LE(0x28)), shentsize = b.readUInt16LE(0x3a), shnum = b.readUInt16LE(0x3c);
  const sh = (i) => ({ type: b.readUInt32LE(shoff + i * shentsize + 4), off: Number(b.readBigUInt64LE(shoff + i * shentsize + 0x18)),
    size: Number(b.readBigUInt64LE(shoff + i * shentsize + 0x20)), link: b.readUInt32LE(shoff + i * shentsize + 0x28) });
  const syms = new Map();
  for (let i = 0; i < shnum; i++) {
    const s = sh(i);
    if (s.type !== 2) continue; // SHT_SYMTAB
    const str = sh(s.link);
    for (let o = s.off; o < s.off + s.size; o += 24) {
      const n = b.readUInt32LE(o);
      if (!n) continue;
      const end = b.indexOf(0, str.off + n);
      syms.set(b.toString("latin1", str.off + n, end), b.readBigUInt64LE(o + 8));
    }
  }
  return syms;
}

let guestBin, sym;
function guest() {
  guestBin ??= readFileSync(join(build, "emu", "guest.bin"));
  sym ??= elfSymbols(readFileSync(join(build, "emu", "guest.elf")));
  return { bin: guestBin, sym };
}
/** Address of a guest label. @param {string} name */
const at = (name) => {
  const v = guest().sym.get(name);
  assert.ok(v !== undefined, `no symbol ${name} in guest.elf`);
  return v;
};

/**
 * A fresh test kernel with the guest image mapped at TEXT, a data page at
 * DATA and a stack page below USTKTOP, in address space 0.
 * @param {{ jit?: object | false, data?: number }} [o]
 */
function boot({ jit = false, data = RW } = {}) {
  const mod = new WebAssembly.Module(readFileSync(join(build, "emu", jit ? "kernel-jit.wasm" : "kernel.wasm")));
  let ex;
  const host = jit ? createJitHost({ memory: () => ex.memory, table: () => ex.__indirect_function_table, ...jit }) : null;
  ex = /** @type {any} */ (new WebAssembly.Instance(mod, host ? { unkernel: host.imports } : {})).exports;
  ex.k_init();
  const dv = () => new DataView(ex.memory.buffer);
  const bytes = () => new Uint8Array(ex.memory.buffer);
  const k = {
    ex, host, dv, bytes,
    frame: () => ex.k_frame(),
    map: (va, pa, flags, as = 0) => ex.k_map(as, va, pa, flags),
    /** Map a new frame at va holding `content` (bytes or u64 words). */
    page(va, flags, content, as = 0) {
      const f = ex.k_frame();
      if (content instanceof Uint8Array) bytes().set(content, Number(f));
      else if (content) content.forEach((w, i) => dv().setBigUint64(Number(f) + 8 * i, BigInt.asUintN(64, BigInt(w)), true));
      ex.k_map(as, va, f, flags);
      return f;
    },
    u64: (pa) => dv().getBigUint64(Number(pa), true),
    f64: (pa) => dv().getFloat64(Number(pa), true),
    u32: (pa) => dv().getUint32(Number(pa), true),
    pa: (va, as = 0) => ex.k_pa(as, va),
    reg(r = 0) {
      const base = Number(ex.k_regs(r));
      return {
        x: (i) => dv().getBigUint64(base + 8 * i, true),
        setX: (i, v) => dv().setBigUint64(base + 8 * i, BigInt.asUintN(64, BigInt(v)), true),
        get pc() { return dv().getBigUint64(base + 256, true); },
        set pc(v) { dv().setBigUint64(base + 256, BigInt(v), true); },
        get sp() { return dv().getBigUint64(base + 248, true); },
        set sp(v) { dv().setBigUint64(base + 248, BigInt(v), true); },
        get nzcv() { return dv().getUint32(base + 264, true); },
        set nzcv(v) { dv().setUint32(base + 264, v, true); },
        get fpcr() { return dv().getUint32(base + 268, true); },
        get fpsr() { return dv().getUint32(base + 272, true); },
        get tpidr() { return dv().getBigUint64(base + 280, true); },
        set tpidr(v) { dv().setBigUint64(base + 280, BigInt(v), true); },
        q: (i) => dv().getBigUint64(base + 288 + 16 * i, true) | dv().getBigUint64(base + 296 + 16 * i, true) << 64n,
      };
    },
    run: (budget = 1_000_000n, r = 0) => ex.k_run(r, BigInt(budget)),
    ev: () => ({ access: ex.k_evaccess(), addr: ex.k_evaddr(), insn: ex.k_evinsn() }),
    icount: () => ex.k_icount(),
    /** k_loop: run to exit with demand paging; returns x1 of the exit, or -(100 + event). */
    loop: (r = 0, as = 0, slice = 10_000_000n) => ex.k_loop(r, as, BigInt(slice)),
  };
  const { bin } = guest();
  for (let off = 0; off < bin.length; off += 4096) k.page(TEXT + BigInt(off), RX, bin.subarray(off, off + 4096));
  if (data) k.page(DATA, data);
  k.page(USTKTOP - PG, RW);
  const r0 = k.reg(0), r1 = k.reg(1);
  r0.sp = USTKTOP;
  r1.sp = USTKTOP;
  return k;
}

/** Run until an event other than SYSCALL putc/report; collect reports. */
function runReports(k, n, r = 0) {
  const out = [];
  for (let i = 0; i < n; i++) {
    assert.equal(k.run(1_000_000n, r), EV.SYSCALL);
    out.push(k.reg(r).x(1));
  }
  return out;
}

const u64 = (v) => BigInt.asUintN(64, BigInt(v));
const ror = (x, n) => u64((x >> BigInt(n)) | (x << BigInt(64 - n)));
const rbit = (x) => { let r = 0n; for (let i = 0n; i < 64n; i++) if ((x >> i) & 1n) r |= 1n << (63n - i); return r; };
const popcnt8 = (b) => { let c = 0; for (; b; b &= b - 1) c++; return c; };

// ---- linking ------------------------------------------------------------------

test("kwemu.o and kwemu-jit.o import nothing but linker symbols and define only kw_*", () => {
  for (const name of ["kwemu.o", "kwemu-jit.o"]) {
    const o = readWasm(readFileSync(join(build, name)));
    const imports = o.imports.map((i) => `${i.module}.${i.name}`).sort();
    const want = ["env.__indirect_function_table", "env.__linear_memory", "env.__stack_pointer"];
    if (name === "kwemu-jit.o") want.push("unkernel.kw_host_jit_caps", "unkernel.kw_host_jit_compile", "unkernel.kw_host_jit_free");
    assert.deepEqual(imports, want.sort(), name);
    const defined = o.symbols.filter((s) => !s.undefined && !s.local).map((s) => s.name);
    assert.ok(defined.length > 0 && defined.every((n) => n.startsWith("kw_")), `${name} defines ${defined}`);
    assert.ok(o.features.includes("+memory64") && !o.features.includes("+atomics"), `${name}: ${o.features}`);
  }
  const kernel = readWasm(readFileSync(join(build, "emu", "kernel.wasm")));
  assert.ok(kernel.features.includes("+exception-handling"), `kernel.wasm features: ${kernel.features}`);
  const k = boot();
  assert.equal(k.ex.k_abi(), 4);
  assert.equal(k.ex.k_cpusize(), 9n * 1024n * 1024n);
});

// ---- execution ------------------------------------------------------------------

test("integer, FP and AdvSIMD smoke", () => {
  const k = boot();
  const r = k.reg();
  r.pc = at("smoke");
  assert.equal(k.run(), EV.SYSCALL);
  assert.equal(r.x(0), 0n);
  assert.equal(r.x(1), 7n);
  const d = k.pa(DATA);
  const x6 = 0xdead00000000beefn;
  assert.equal(k.u64(d + 0n), u64(-7000));
  assert.equal(k.u64(d + 8n), u64(-6));
  assert.equal(k.u64(d + 16n), ror(x6, 8));
  assert.equal(k.u64(d + 24n), (x6 * x6) >> 64n);
  assert.equal(k.u64(d + 32n), u64(54n + rbit(1000n)));
  assert.equal(k.u64(d + 40n), 1001n); // carry from x6 + x6, and N set: 1 + 1000
  assert.equal(k.f64(d + 48n), Math.sqrt(1000));
  assert.ok(Math.abs(k.f64(d + 56n) - 1001.5) < 1e-9);
  assert.equal(k.u64(d + 64n), 1001n);
  assert.equal(k.f64(d + 72n), 1500.25);
  assert.equal(k.u64(d + 80n), 1054n);
  const lanes = [18, 18, 1000, 18];
  lanes.forEach((v, i) => assert.equal(k.u32(d + 96n + BigInt(4 * i)), v));
  const lb = new Uint8Array(new Uint32Array(lanes).buffer);
  for (let i = 0; i < 16; i++) assert.equal(k.bytes()[Number(d) + 112 + i], popcnt8(lb[i]) + 1, `cnt lane ${i}`);
  assert.equal(k.f64(d + 128n), 8.0);
  // Straight-line code: every instruction up to and including the SVC retired once.
  assert.equal(k.icount(), (r.pc - at("smoke")) / 4n);
  assert.equal(r.pc, at("svcs"));
});

test("SVC: the kernel sees each syscall, pc is past the SVC, and the result comes back", () => {
  const k = boot();
  const r = k.reg();
  r.pc = at("svcs");
  let out = "", calls = 0;
  for (;;) {
    assert.equal(k.run(), EV.SYSCALL);
    calls++;
    assert.equal(k.dv().getUint32(Number(k.pa(r.pc - 4n)), true), 0xd4000001, "pc - 4 is the SVC #0");
    const nr = r.x(0);
    if (nr === 0n) break;
    if (nr === 1n) out += String.fromCharCode(Number(r.x(1)));
    if (nr === 2n) r.setX(0, r.x(1) + r.x(2));
  }
  assert.equal(out, "hi\n");
  assert.equal(calls, 5);
  assert.equal(r.x(1), 31n);
});

test("demand faults: unmapped load, store and fetch, and a write to a read-only page", () => {
  const k = boot();
  const r = k.reg();
  const ro = k.page(0x32000n, RO, [1, 2, 3, 4]);
  r.setX(2, 0x30000n);
  r.setX(3, 0x31000n);
  r.setX(4, 0x40000n);
  r.setX(5, 0x32000n);
  r.pc = at("faults");
  const fault = (access, page, pc, retired) => {
    const icount = k.icount();
    assert.equal(k.run(), EV.FAULT);
    const ev = k.ev();
    assert.equal(ev.access, access);
    assert.equal(ev.addr >> 12n, page >> 12n, `fault address ${ev.addr.toString(16)}`);
    assert.equal(r.pc, pc, "pc at the faulting instruction");
    assert.equal(k.icount() - icount, retired, "instructions before the fault retired, the faulting one did not");
  };
  fault(ACC.READ, 0x30000n, at("fault_load"), 0n);
  k.page(0x30000n, RW, [0, 0x1122334455667788n]);
  k.ex.k_flush(0x30000n, 0x31000n);
  fault(ACC.WRITE, 0x31000n, at("fault_store"), 1n);
  const st = k.page(0x31000n, RW);
  k.ex.k_flush(0x31000n, 0x32000n);
  // Read-only page: a protection fault. Resolve it like copy-on-write.
  fault(ACC.WRITE, 0x32000n, at("fault_ro"), 1n);
  const pte = k.ex.k_pte(0, 0x32000n);
  assert.equal(pte & BigInt(V | R | W), BigInt(V | R), "the PTE is valid and readable, not writable");
  const cow = k.page(0x32000n, RW, k.bytes().slice(Number(ro), Number(ro) + 4096));
  k.ex.k_flush(0x32000n, 0x33000n);
  fault(ACC.EXEC, 0x40000n, 0x40000n, 2n); // STR and BLR retired
  k.page(0x40000n, RX, new Uint8Array(new Uint32Array([0xd65f03c0]).buffer)); // RET
  k.ex.k_flush(0x40000n, 0x41000n);
  assert.equal(k.run(), EV.SYSCALL);
  assert.equal(r.x(1), 0x1122334455667788n);
  assert.equal(k.u64(st + 16n), 0x1122334455667788n);
  assert.equal(k.u64(cow + 24n), 0x1122334455667788n);
  assert.equal(k.u64(cow + 8n), 2n, "the copy kept the old contents");
  assert.equal(k.u64(ro + 24n), 4n, "the read-only frame is untouched");
});

test("A/D bits: kwemu never sets them; A=0 faults any access, D=0 faults stores", () => {
  const k = boot({ data: V | R | W | U });
  const r = k.reg();
  const pa = k.pa(DATA) & ~4095n;
  k.dv().setBigUint64(Number(pa), 41n, true);
  r.setX(20, DATA);
  r.pc = at("ad");
  assert.equal(k.run(), EV.FAULT);
  assert.deepEqual([k.ev().access, r.pc], [ACC.READ, at("ad")]);
  // Upgrades need no flush: kwemu caches only fully permitted translations.
  k.ex.k_setpte(0, DATA, k.ex.k_pte(0, DATA) | BigInt(A));
  assert.equal(k.run(), EV.FAULT);
  assert.deepEqual([k.ev().access, r.pc], [ACC.WRITE, at("ad_store") + 4n]);
  k.ex.k_setpte(0, DATA, k.ex.k_pte(0, DATA) | BigInt(D));
  assert.equal(k.run(), EV.SYSCALL);
  assert.equal(r.x(1), 42n);
  assert.equal(k.ex.k_pte(0, DATA) & BigInt(A | D), BigInt(A | D), "PTE unchanged by kwemu");

  // Through the service loop: count A/D faults with and without A and D preset.
  const count = (text, data) => {
    const k = boot({ data });
    k.ex.k_setpte(0, TEXT, (k.ex.k_pte(0, TEXT) & ~0x3ffn) | BigInt(text));
    k.reg().setX(20, DATA);
    k.reg().pc = at("ad");
    assert.equal(k.loop(), 1n);
    return Number(k.ex.k_stat(2));
  };
  assert.equal(count(RX, RW), 0, "A on every leaf and D on writable ones: no extra faults");
  assert.equal(count(RX & ~A, V | R | W | U), 3, "text A, data A, data D");
  assert.equal(count(RX, V | R | W | U | A), 1, "data D only");
});

test("kw_flush_tlb_range / kw_flush_tlb_all after remapping a data page", () => {
  const k = boot();
  const r = k.reg();
  r.setX(20, DATA);
  r.pc = at("remap");
  k.page(DATA, RW, [111]);
  k.ex.k_flush(DATA, DATA + PG);
  assert.deepEqual(runReports(k, 1), [111n]);
  k.page(DATA, RW, [222]);
  assert.deepEqual(runReports(k, 1), [111n], "without a flush the old translation stays in the TLB");
  k.ex.k_flush(DATA, DATA + PG);
  assert.deepEqual(runReports(k, 1), [222n]);
  k.page(DATA, RW, [333]);
  k.ex.k_flushall();
  assert.deepEqual(runReports(k, 1), [333n]);
  k.ex.k_setpte(0, DATA, 0n);
  k.ex.k_flush(DATA, DATA + PG);
  assert.equal(k.run(), EV.FAULT, "an unmapped page faults after the flush");
});

test("code the kernel writes: seen only after a flush of its page (in place or remapped)", () => {
  const k = boot();
  const r = k.reg();
  r.pc = at("poke");
  assert.deepEqual(runReports(k, 2), [1n, 1n]);
  const off = Number(at("poke") - TEXT);
  const text = k.pa(TEXT);
  k.dv().setUint32(Number(text) + off, 0xd2800041, true); // mov x1, #2, in place
  assert.deepEqual(runReports(k, 2), [1n, 1n], "decoded block still runs the old instruction");
  k.ex.k_flush(TEXT, TEXT + PG);
  assert.deepEqual(runReports(k, 2), [2n, 2n]);
  // A copy on another frame (copy-on-write of text, a debugger poke into a
  // private copy): the mapping changes, so the flush is there anyway.
  const copy = k.bytes().slice(Number(text), Number(text) + 4096);
  new DataView(copy.buffer).setUint32(off, 0xd2800061, true); // mov x1, #3
  k.page(TEXT, RX, copy);
  k.ex.k_flush(TEXT, TEXT + PG);
  assert.deepEqual(runReports(k, 2), [3n, 3n]);
});

test("kw_set_pgd switches between two address spaces; each process keeps its registers", () => {
  const k = boot();
  const text = k.pa(TEXT);
  k.map(TEXT, text, RX, 1);
  k.page(DATA, RW, [111], 0);
  k.page(DATA, RW, [222], 1);
  k.ex.k_flushall();
  for (const i of [0, 1]) {
    k.reg(i).setX(20, DATA);
    k.reg(i).pc = at("remap");
  }
  assert.deepEqual(runReports(k, 1, 0), [111n]);
  k.ex.k_as(1);
  assert.deepEqual(runReports(k, 1, 1), [222n]);
  k.ex.k_as(0);
  assert.deepEqual(runReports(k, 1, 0), [111n]);
  // Two "processes" spinning, switched on every budget expiry.
  for (const i of [0, 1]) {
    k.reg(i).pc = at("spin");
    k.reg(i).setX(1, 0);
  }
  const ic0 = k.icount();
  for (let n = 0; n < 20; n++) {
    k.ex.k_as(n & 1);
    assert.equal(k.run(1000n, n & 1), EV.BUDGET);
    k.ex.k_clrex();
  }
  assert.equal(k.reg(0).x(1), 5000n);
  assert.equal(k.reg(1).x(1), 5000n);
  assert.equal(k.icount() - ic0, 20000n);
});

test("budget expiry is exact; irq_pending stops kw_run within a block", () => {
  const k = boot();
  const r = k.reg();
  r.pc = at("spin");
  assert.equal(k.run(0n), EV.BUDGET, "budget 0 returns at once");
  assert.equal(k.icount(), 0n);
  assert.equal(k.run(1000n), EV.BUDGET);
  assert.equal(k.icount(), 1000n);
  assert.equal(k.ex.k_budget(), 0n);
  assert.equal(r.x(1), 500n);
  let total = 1000n, seed = 7;
  for (let i = 0; i < 200; i++) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    const b = BigInt(1 + (seed % 300));
    assert.equal(k.run(b), EV.BUDGET);
    total += b;
    assert.equal(k.icount(), total);
  }
  // IRQ word already set: kw_run returns before the first instruction.
  const irq = Number(k.ex.k_irq());
  k.dv().setUint32(irq, 1, true);
  assert.equal(k.run(), EV.INTERRUPT);
  assert.equal(k.icount(), total);
  k.dv().setUint32(irq, 0, true);
  // Set by "another agent" while the guest runs: here the guest itself stores
  // to the IRQ word, mapped into it; kwemu sees it at the end of the block.
  k.map(0x50000n, BigInt(irq) & ~4095n, RW);
  r.setX(6, 0x50000n + BigInt(irq & 4095));
  r.setX(1, 0);
  r.pc = at("irq");
  const ic = k.icount();
  assert.equal(k.run(), EV.INTERRUPT);
  const past = r.x(1) - 1000n;
  assert.ok(past >= 0n && past <= 64n, `stopped ${past} iterations after the store`);
  assert.ok(k.icount() - ic <= 3n * 1000n + 2n + 2n * 64n);
  k.dv().setUint32(irq, 0, true);
  assert.equal(k.run(100n), EV.BUDGET, "resumes after the kernel clears the word");
});

test("illegal instruction, EL1 system register, BRK, misaligned exclusive and pc", () => {
  const k = boot();
  const r = k.reg();
  const one = (label, kind, setup, retired = 0n) => {
    r.pc = at(label);
    setup?.();
    const ic = k.icount();
    assert.equal(k.run(), kind, label);
    assert.equal(k.icount() - ic, retired, `${label}: retired`);
    return k.ev();
  };
  let ev = one("ill_udf", EV.ILLEGAL);
  assert.deepEqual([ev.insn, ev.addr, r.pc], [0x1234n, at("ill_udf"), at("ill_udf")]);
  ev = one("ill_sysreg", EV.ILLEGAL);
  assert.equal(ev.insn, 0xd5381001n); // mrs x1, sctlr_el1
  ev = one("ill_brk", EV.BREAKPOINT);
  assert.deepEqual([ev.insn, r.pc], [0xd4200840n, at("ill_brk")]);
  ev = one("misaligned_excl", EV.MISALIGNED, () => r.setX(2, DATA + 1n));
  assert.equal(ev.addr, DATA + 1n);
  // BR to a misaligned address retires; the fetch there is the event.
  ev = one("misaligned_pc", EV.MISALIGNED, () => r.setX(2, TEXT + 2n), 1n);
  assert.deepEqual([ev.addr, r.pc], [TEXT + 2n, TEXT + 2n]);
  // The service loop sees ILLEGAL and longjmps out through a wasm exception.
  r.pc = at("ill_udf");
  assert.equal(k.loop(), -(100n + BigInt(EV.ILLEGAL)));
});

test("EL0 system registers: what MRS reads, MSR TPIDR_EL0", () => {
  const k = boot();
  const r = k.reg();
  r.tpidr = 0x1234n;
  r.nzcv = 0x60000000;
  r.setX(9, 0xabcn);
  r.pc = at("sysregs");
  const names = ["tpidr_el0", "fpcr", "fpsr", "nzcv", "cntvct_el0", "cntfrq_el0", "ctr_el0", "dczid_el0", "midr_el1", "tpidrro_el0"];
  const got = Object.fromEntries(names.map((n) => {
    assert.equal(k.run(), EV.SYSCALL, n);
    return [n, r.x(1)];
  }));
  assert.equal(k.run(), EV.SYSCALL);
  assert.equal(r.x(0), 0n);
  assert.equal(got.tpidr_el0, 0x1234n);
  assert.equal(got.fpcr, 0n);
  assert.equal(got.fpsr, 0n);
  assert.equal(got.nzcv, 0x60000000n);
  assert.equal(got.cntvct_el0, 12n, "CNTVCT_EL0 counts retired instructions");
  assert.equal(got.cntfrq_el0, 1_000_000_000n);
  assert.equal(got.ctr_el0, 0x8444c004n);
  assert.equal(got.dczid_el0, 4n);
  assert.equal(got.midr_el1, 0xf0000n);
  assert.equal(got.tpidrro_el0, 0n);
  assert.equal(r.tpidr, 0xabcn, "MSR TPIDR_EL0 lands in kw_regs.tpidr_el0");
});

test("LDXR/STXR across a syscall: kw_clear_reservation and kw_set_pgd fail the STXR", () => {
  for (const [what, act, want] of [["nothing", () => {}, 0n], ["kw_clear_reservation", (k) => k.ex.k_clrex(), 1n], ["kw_set_pgd", (k) => k.ex.k_as(0), 1n]]) {
    const k = boot();
    const r = k.reg();
    k.page(DATA, RW, [5]);
    k.ex.k_flushall();
    r.setX(20, DATA);
    r.pc = at("excl");
    assert.equal(k.run(), EV.SYSCALL);
    assert.equal(r.x(0), 3n);
    act(k);
    assert.equal(k.run(), EV.SYSCALL);
    assert.equal(r.x(1), want, `kernel did ${what}`);
    assert.equal(k.u64(k.pa(DATA)), want === 0n ? 77n : 5n);
  }
});

// ---- JIT --------------------------------------------------------------------------

/** xorshift64 + rotate-add, as guest.S `hot`. */
function hotRef(n, seed) {
  let x2 = seed, x3 = 0n;
  for (let i = 0; i < n; i++) {
    x2 = u64(x2 ^ (x2 << 13n));
    x2 ^= x2 >> 7n;
    x2 = u64(x2 ^ (x2 << 17n));
    x3 = ror(u64(x3 + x2), 3);
  }
  return x3;
}

function runHot(k, label, n) {
  const r = k.reg();
  r.setX(1, n);
  r.setX(2, 0x9e3779b97f4a7c15n);
  r.setX(3, 0);
  r.setX(20, DATA);
  r.pc = at(label);
  const t0 = performance.now();
  const res = k.loop(0, 0, 50_000_000n);
  const ms = performance.now() - t0;
  return { res, icount: k.icount(), ms, mips: Number(k.icount()) / ms / 1000 };
}

test("JIT: hot loops give the interpreter's results and instruction counts", (t) => {
  assert.equal(runHot(boot(), "hot", 100_000).res, hotRef(100_000, 0x9e3779b97f4a7c15n));
  for (const [label, n] of [["hot", 3_000_000], ["hotmem", 3_000]]) {
    const interp = runHot(boot(), label, n);
    const k = boot({ jit: {} });
    const jit = runHot(k, label, n);
    assert.equal(jit.res, interp.res, label);
    assert.equal(jit.icount, interp.icount, label);
    assert.ok(k.host.stats.compiled > 0, "something was compiled");
    assert.equal(k.host.stats.failed, 0);
    t.diagnostic(`${label}: ${Number(interp.icount) / 1e6}M insns, interpreter ${interp.mips.toFixed(0)} MIPS, JIT ${jit.mips.toFixed(0)} MIPS ` +
      `(${k.host.stats.compiled} compiled, ${k.host.stats.compileMs.toFixed(1)} ms compiling)`);
  }
});

test("JIT, eager: every case compiles on first entry and behaves the same", () => {
  const k = boot({ jit: { eager: true } });
  const r = k.reg();
  r.pc = at("smoke");
  assert.equal(k.run(), EV.SYSCALL);
  const ref = boot();
  ref.reg().pc = at("smoke");
  assert.equal(ref.run(), EV.SYSCALL);
  const a = k.bytes().slice(Number(k.pa(DATA)), Number(k.pa(DATA)) + 256);
  const b = ref.bytes().slice(Number(ref.pa(DATA)), Number(ref.pa(DATA)) + 256);
  assert.deepEqual(a, b);
  assert.equal(k.icount(), ref.icount());
  for (let i = 0; i < 32; i++) assert.equal(r.q(i), ref.reg().q(i), `v${i}`);
  // Faults and stale code under compiled blocks.
  r.pc = at("poke");
  assert.deepEqual(runReports(k, 2), [1n, 1n]);
  k.dv().setUint32(Number(k.pa(at("poke"))), 0xd2800041, true);
  k.ex.k_flush(TEXT, TEXT + PG);
  assert.deepEqual(runReports(k, 2), [2n, 2n]);
  assert.ok(k.host.stats.compiled > 0);
  assert.equal(k.host.stats.failed, 0);
});

// ---- costs (diagnostics; the numbers in emu/KERNEL.md) ------------------------------

test("costs: kw_run round trip, kw_set_pgd, flushes, kw_cpu_init, stack depth", (t) => {
  const k = boot();
  const time = (f, n) => { f(Math.max(1, n / 100)); const t0 = performance.now(); f(n); return (performance.now() - t0) * 1e6 / n; };
  k.reg().pc = at("svcloop");
  t.diagnostic(`kw_run SVC round trip: ${time((n) => k.ex.k_svcloop(0, BigInt(n)), 1_000_000).toFixed(0)} ns`);
  t.diagnostic(`kw_set_pgd: ${time((n) => k.ex.k_pgdloop(BigInt(n)), 100_000).toFixed(0)} ns`);
  t.diagnostic(`kw_flush_tlb_range (1 page): ${time((n) => k.ex.k_flushloop(BigInt(n), 0), 1_000_000).toFixed(0)} ns`);
  t.diagnostic(`kw_flush_tlb_all: ${time((n) => k.ex.k_flushloop(BigInt(n), 1), 100_000).toFixed(0)} ns`);
  t.diagnostic(`kw_cpu_init: ${(time((n) => k.ex.k_initloop(BigInt(n)), 100) / 1e3).toFixed(0)} us`);
  for (const [label, n, jit] of [["smoke", 0], ["hotmem", 10], ["faults", 0], ["hot", 3_000_000, {}], ["smoke", 0, { eager: true }]]) {
    const k = boot({ jit });
    const r = k.reg();
    if (label === "faults") {
      // reserved pages (software bit): demand-populated by k_loop
      for (const va of [0x30000n, 0x31000n, 0x32000n]) k.ex.k_setpte(0, va, BigInt(SW | R | W));
      k.ex.k_setpte(0, 0x40000n, BigInt(SW | R | X));
      r.setX(2, 0x30000n); r.setX(3, 0x31000n); r.setX(4, 0x40000n); r.setX(5, 0x32000n);
    }
    r.setX(1, n);
    r.setX(20, DATA);
    r.pc = at(label);
    const depth = k.ex.k_stackprobe(0, 0, 10_000_000n, k.frame(), 900n * 1024n);
    t.diagnostic(`shadow stack used by k_loop + kw_run (${label}${jit ? ", JIT" : ""}): ${depth} bytes`);
    if (jit) assert.ok(k.host.stats.compiled > 0);
    assert.ok(depth < 64n * 1024n);
  }
});

// ---- upstream ------------------------------------------------------------------------

// with the build's wasm-opt (tools/getbinaryen.mjs), so that its wasm32+jit
// mode runs too: the JIT on a memory32 harness, lowered as the kernel is
test("upstream A64 guests under the harness (emu/test/a64-test.mjs)", () => {
  const wasmOpt = findWasmOpt(root);
  const env = wasmOpt ? { ...process.env, WASM_OPT: wasmOpt } : process.env;
  const p = spawnSync(process.execPath, [join(root, "emu", "test", "a64-test.mjs"), join(build, "emu-out")], { cwd: join(root, "emu"), encoding: "utf8", env });
  assert.equal(p.status, 0, p.stdout + p.stderr);
  assert.match(p.stdout, /ok {3}a64 wasm64\+jit\/thr\s+kbench/);
  if (wasmOpt) assert.match(p.stdout, /ok {3}a64 wasm32\+jit\s+kbench/, p.stdout);
});

test("upstream unit tests (zig build test)", { skip: !process.env.EMU_UPSTREAM && "set EMU_UPSTREAM=1 (about 2 minutes)" }, () => {
  const p = spawnSync(process.execPath, [join(root, "tools", "build-emu.mjs"), "test"], { cwd: root, encoding: "utf8" });
  assert.equal(p.status, 0, p.stdout + p.stderr);
});
