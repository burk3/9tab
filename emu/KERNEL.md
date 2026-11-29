<!-- SPDX-License-Identifier: GPL-2.0-or-later -->
# kwemu in the 9back kernel

How `sys/src/9/wasm` (mainly `mmu.c`, `trap.c`) links and drives kwemu.
The contract is `emu/include/kw_emu.h` (ABI 4); this file adds what the
header leaves to the kernel and what `test/emu.test.mjs` measured. The
test kernel `test/emu/kernel.c` is a working example of every call.

## Build and link

`node tools/build-emu.mjs` leaves `build/kwemu.o` (interpreter +
decoded-op tier) and `build/kwemu-jit.o` (plus the JIT tier). Link one of
them, not both.

- **kwemu's features**: wasm64 (memory64), cpu `mvp` + bulk-memory,
  bulk-memory-opt, sign-ext, nontrapping-fptoint, mutable-globals. No
  atomics: `kwemu-jit.o` is marked `-shared-mem`, so the module cannot be
  linked `--shared-memory`.
- **C objects**: verified with
  `zig cc -target wasm64-freestanding -O2 -mbulk-memory -msign-ext
  -mnontrapping-fptoint -mmutable-globals -mexception-handling
  -mllvm -wasm-enable-sjlj -ffreestanding -fno-builtin` (zig's default
  wasm cpu adds multivalue, extended-const, call-indirect-overlong; all
  link with kwemu).
- **Link** (verified; LLD 22.1.8; `zig cc` as link driver refuses some
  wasm-ld flags, e.g. `--stack-first`, so call wasm-ld directly):

  ```
  zig wasm-ld -m wasm64 --no-entry --export-table [--stack-first -z stack-size=N] \
      <kernel objects> build/kwemu-jit.o -o build/9back.wasm
  ```

  `--export-table` is required with `kwemu-jit.o` (the JIT installs code
  in the exported `__indirect_function_table`; it is a table64, BigInt
  indices) and harmless without it.
- **setjmp/longjmp on wasm EH**: LLVM's lowering calls `__wasm_setjmp`,
  `__wasm_setjmp_test`, `__wasm_longjmp` and throws/catches tag
  `__c_longjmp`. The kernel's libc must define them in a translation unit
  compiled *without* `-wasm-enable-sjlj` (in the same TU LLVM renames
  them and the link fails), with the tag declared
  `.tagtype __c_longjmp i64` on wasm64. `test/emu/sjlj.c` is a working
  30-line version.
- **Plan 9 types**: `kw_emu.h` includes `<stdint.h>`, which breaks after
  9back's `u.h` (`#define long int`: "cannot combine with previous 'int'
  declaration specifier"). Verified fix without touching the header:
  compile the files that include it with `-D__KERNEL__` and provide
  `linux/types.h` in the include path with
  `typedef u32int uint32_t; typedef u64int uint64_t; typedef int int32_t;
  typedef unsigned char uint8_t;` (sizes then check out:
  `sizeof(struct kw_regs) == 800`, `sizeof(struct kw_cpu) == 72`).

### Symbols

| | |
| --- | --- |
| kwemu imports | only `__linear_memory`, `__stack_pointer`, `__indirect_function_table`, all synthesized by wasm-ld. No `memcpy`/`memset` (bulk memory inline), no compiler-rt (`__multi3` and friends; checked by the tests). `kwemu-jit.o` also imports `unkernel.kw_host_jit_{caps,compile,free}`, provided by `host/jit.mjs` (AGENTS.md, "JIT host"). |
| kwemu defines (global) | `kw_cpu_init kw_run kw_set_pgd kw_flush_tlb_all kw_flush_tlb_range kw_clear_reservation kw_abi_version kw_isa_supported kw_set_isa kw_host_reset kw_debug_run_ref kw_debug_last_stop`. Nothing else: no libc names to clash with. |
| Stack | kwemu uses the linear-memory shadow stack (`__stack_pointer`) of whatever kernel stack calls `kw_run`: measured 0.5-1.0 KiB including the caller's loop frame, 1.8 KiB while the JIT compiles. Budget 4 KiB of shadow stack per Proc for it. |

## struct kw_cpu, struct kw_regs

- One `struct kw_cpu` for the CPU: `KW_CPU_SIZE` = 9 MiB, 8-byte aligned
  (use 4096), in kernel BSS. Boot: `kw_cpu_init(cpu)` (zeroes all 9 MiB,
  about 170 µs; with the JIT it calls `kw_host_jit_caps`, so the instance
  must exist), then `cpu->phys_base = 0` (9back: physical = linear
  address), `cpu->irq_pending = &irqword` (the `hostirq` word), and
  `kw_set_pgd` before the first `kw_run`. `kw_set_isa` is optional
  (`kw_cpu_init` enables everything implemented, 0xff); `kw_host_reset`
  only for snapshots.
- Public offsets: `phys_base` 0, `pgd` 8, `irq_pending` 16, `budget` 24,
  `icount` 32, `ev` 40 (`kind` 40, `access` 44, `addr` 48, `insn` 56),
  `jit_busy` 64, `flush_all` 68.
- One `struct kw_regs` per Proc (800 bytes, 16-byte aligned: the V
  registers are 128-bit), the Proc's whole user CPU state while it is in
  user mode. kwemu holds nothing else per task: after `kw_run` returns,
  every register is in `kw_regs`.

## Page tables (Sv48 layout, kw_emu.h)

4 KiB pages, 4 levels of 512 8-byte entries, each table a 4 KiB-aligned
page of linear memory; PPN (bits 10..53) = linear address >> 12. User VAs
below 2^48 (9front arm64 uses below 2^35: `USTKTOP` 0x7FFFF0000, so the
root index is always 0). Non-leaf: V=1, R=W=X=0. Leaves only at the last
level: a leaf higher up faults (no huge pages). Bits 8-9 are free for
software (G is ignored).

What an access needs, from `src/emu/kwemu.zig` `translate`:

| access | needs | otherwise |
| --- | --- | --- |
| load (`KW_ACCESS_READ`) | V R U A | `KW_EV_FAULT` |
| store (`KW_ACCESS_WRITE`) | V R W U A D (W without R is reserved and faults any access) | `KW_EV_FAULT` |
| fetch (`KW_ACCESS_EXEC`) | V X U A | `KW_EV_FAULT`, pc = the target (the branch to it retired) |

So: text `V|R|X|U|A` (R because literal loads read text), data, bss and
stack `V|R|W|U|A|D`, copy-on-write or read-only `V|R|U|A`. **kwemu never
writes PTEs**: an access to a leaf with A=0, or a store with D=0, faults
like an invalid page. 9front never looks at A or D, so set A on every
leaf and D on every writable one; then there are no extra faults
(measured: 0, against 3 for a load+store program with A and D clear).

On `KW_EV_FAULT`: `ev.addr` is the faulting virtual address (use only its
page: the contract promises "any byte of the faulting page"), `ev.access`
the kind, pc the faulting instruction, which did not retire (the ones
before it in the same `kw_run` did). For 9front's `fault(addr, pc, read)`:
`read = ev.access != KW_ACCESS_WRITE` (a fetch counts as a read, as in
`faultarm64`). After fixing the page, return to user mode: kwemu re-runs
the instruction.

## When to call what

| Call | When | Cost (measured) |
| --- | --- | --- |
| `kw_set_pgd(cpu, root)` | `mmuswitch`: switching to a Proc whose page tables differ from the last one run (and after `kw_cpu_init`). Drops all TLBs and the exclusive monitor. Decoded code survives: every block is re-checked (same physical page, same words) before it runs, so text shared between Procs stays decoded. | 390 ns |
| `kw_flush_tlb_range(cpu, va, end)` | after changing or removing a *valid* leaf of the current page tables: unmap, remap to another frame, removing W (fork's copy-on-write), changing permissions; and after the kernel writes into a frame mapped executable in the current tables (below). `end` is exclusive; 256 pages or more become a full flush. Not needed after upgrades (invalid -> valid, setting A, D, R, W, X): kwemu caches only translations that were fully permitted, so a faulting one was never cached (tested without a flush). For tables that are not current, nothing: `kw_set_pgd` flushes when they become current. | 3 ns (one page) |
| `kw_flush_tlb_all(cpu)` | `flushmmu`, exec, anything that changes many mappings. | 390 ns |
| `kw_clear_reservation(cpu)` | every return to user mode after a syscall, fault or other trap, and every context switch (`kw_set_pgd` also does it). Without it an LDXR before a syscall and an STXR after it succeed (tested); 9front's `tas`, `cas`, `ainc`/`adec` loops retry, so clearing is always safe. | trivial |
| `kw_run(cpu, regs)` | the Proc's user-mode loop (AGENTS.md decision 6). Never blocks, never calls the kernel (with the JIT it may call the non-suspending `kw_host_jit_*` imports). A trip in and out (SVC, nothing done) costs 17-21 ns. | |

Without a flush the old translation stays: a remapped data page keeps
returning the old frame's contents (tested).

### Code the kernel writes

Decoded blocks are keyed by virtual pc and trusted while the exec-TLB fill
they were checked against lives. Stores by guest code into code are
tracked exactly (self-modifying code needs nothing). Code the kernel
writes is seen only after a flush of a page that maps it in the current
tables, or `kw_set_pgd`: tested, a word rewritten in place keeps running
the old instruction until `kw_flush_tlb_range` of its page. Cases:

- exec loading text, demand-loading a text page from the image, a frame
  reused for other code: the mapping changes (`putmmu` of a page that was
  valid flushes) or exec flushes everything; a VA that was unmapped is
  flushed at the unmap, so code mapped there later is re-checked anyway.
- copy-on-write of text (debugger writes through `procctlmemio`, which
  makes a private copy): new frame, PTE changes, flush.
- a kernel write into a frame that is mapped and executable right now
  (any other debugger poke): flush that VA (or all) before returning to
  user mode.

## budget, icount, irq_pending

- `cpu->budget`: instructions `kw_run` may retire; decremented per retired
  instruction (SVC retires; a faulting, illegal or misaligned one does
  not), `KW_EV_BUDGET` exactly at 0 (tested over 200 random budgets),
  at once if 0 on entry. Exact with the JIT as well.
- `cpu->icount`: total retired on this `kw_cpu`, never reset. Charge user
  time per Proc by its delta. `CNTVCT_EL0` reads it (plus the current
  run's count): a per-CPU instruction counter, nominally 1 GHz
  (`CNTFRQ_EL0` = 10^9), not time. Set `Tos.cyclefreq` to 10^9; libc's
  `cycles()` then counts instructions. `nsec()` uses `/dev/bintime`.
- `*cpu->irq_pending`: checked on entry (non-zero: `KW_EV_INTERRUPT` before
  any instruction, so clear or mask the word before calling `kw_run`
  again or it returns at once) and at every decoded-block end, at most 64
  instructions apart (tested with the guest itself storing to the word).
  In 9back nothing else can write the word *during* `kw_run`: the memory
  is not shared and the host's JavaScript runs only while the kernel is
  suspended. So the budget is the preemption: run user code in slices
  (1 M instructions is about 8 ms interpreted, 1-2 ms compiled; 9back
  scales the budget to 0.5 ms and carries it across system calls), check
  the clock and devices at each `KW_EV_BUDGET`, and yield to the host
  regularly (`host_yield`, every 1 ms) so that its event loop, timers,
  network and the JIT's garbage collection run.

## Measured costs

2026-11-28, AMD Ryzen 9 9950X3D, Windows 11, Node 26.12.1, `node --test
test/emu.test.mjs` three times (ranges), and upstream's `kbench` guest
under the harness (`emu/test/a64-test.mjs`).

| What | Interpreter | JIT |
| --- | ---: | ---: |
| `hot` (xorshift loop, 21 M instructions) | 500-530 MIPS | 1520-1650 MIPS |
| `hotmem` (FP + loads/stores over 2 KiB, 6.2 M) | 118-150 MIPS | 408-421 MIPS |
| upstream `kbench` (44 M) | 359 MIPS | 1450 MIPS |
| `kw_run` SVC round trip | 17-21 ns | |
| `kw_set_pgd` / `kw_flush_tlb_all` | 390-410 ns | |
| `kw_flush_tlb_range`, one page | 3 ns | |
| `kw_cpu_init` | 164-180 µs | |
| JIT compile of a hot block | | 0.2-0.4 ms |

The JIT compiles a block after it has retired 2^17 interpreted
instructions; short programs run interpreted.

## 9front arm64 from the emulator's side

### Ureg and FPsave

`Ureg` (`/arm64/include/ureg.h`, 280 bytes) against `struct kw_regs`:

| Ureg | kw_regs | Note |
| --- | --- | --- |
| `r0`..`r30` (0..240), `link` = `r30` | `x[0]`..`x[30]` (0..240) | same offsets |
| `sp` (248) | `sp` (248) | SP_EL0 |
| `pc` (256) | `pc` (256) | on `KW_EV_SYSCALL` already past the SVC, as ELR is |
| `psr` (264, u64) | `nzcv` (264, u32) | N Z C V in bits 31..28 in both; mode bits 0 (EL0t), so `userureg()` holds. Write back `psr & USPSRMASK` (0xF<<28), the only bits kwemu keeps. |
| `type` (272) | none | the kernel's own; suggested values below |

The first 264 bytes are identical, but `kw_regs` has `fpcr`/`fpsr` where
`Ureg` has the top of `psr` and `type`, so a `Ureg` is built by copying
264 bytes plus `psr`, and copied back the same way; it cannot alias
`kw_regs`.

`FPsave` (`sys/src/9/arm64/dat.h`): `regs[32][2]` = `kw_regs.v[32][2]`
(same layout: low 64 bits first, the image `fpsaveregs`' ST1 stores
produce), `control` = `fpcr`, `status` = `fpsr` (both `ulong`, 32 bits).
The guest's FP state never has to move: it stays in the Proc's `kw_regs`,
the kernel's C never touches it, and `fpu.c` reduces to copying between
`kw_regs` and `FPsave` where 9front wants an `FPsave` (fork copies the
whole `kw_regs`; `/proc/n/fpregs`).

A fresh process: 9front starts from `fpsave0`, all zero: FPCR = 0 (round
to nearest, no FZ, DN or AHP), FPSR = 0. That is a zeroed `kw_regs`.
kwemu keeps only AHP, DN, FZ and RMode of FPCR: the trap enables
(`FPINVAL`..`FPINEX`, bits 8-12, set by `setfcr`) read back as 0 and FP
exceptions never trap, as on Cortex-A cores without trapped FP; kwemu has
no FP-exception event, so `mathtrap` never happens. FPSR's cumulative
flags work.

`TPIDR_EL0` is `kw_regs.tpidr_el0` (MSR/MRS tested). 9front keeps it per
Proc (`Proc.tpidr`: 0 in `procsetup`, copied in `procfork`); with
`kw_regs` per Proc both are zeroing and copying `kw_regs`. 9front's libc
does not use it.

### System registers EL0 may use (tested)

| Register | Reads |
| --- | --- |
| `NZCV`, `FPCR`, `FPSR`, `TPIDR_EL0` | the `kw_regs` fields (MSR too) |
| `CNTVCT_EL0` | retired instructions (above); libc `cycles()` |
| `CNTFRQ_EL0` | 1000000000 |
| `CTR_EL0` | 0x8444c004 (64-byte lines, IDC = DIC = 0) |
| `DCZID_EL0` | 4 (DC ZVA allowed, 64 bytes) |
| `MIDR_EL1`, `MPIDR_EL1`, `REVIDR_EL1`, ID registers | Linux's EL0 emulation values (MIDR 0xf0000) |
| `TPIDRRO_EL0` | 0 |
| anything else (e.g. `SCTLR_EL1`), HVC, SMC, HLT, UDF | `KW_EV_ILLEGAL`, `ev.insn` = the word, pc at it |

9front user code uses only FPCR/FPSR (`libc/arm64/getfcr.s`) and
CNTVCT_EL0 (`cycles.s`). 9front's own kernel traps EL0 CTR_EL0, DC ZVA,
cache maintenance and WFI/WFE (SCTLR UCT, DZE, UCI, nTWI, nTWE clear);
kwemu allows them, which 7l output never uses.

### Alignment

Data accesses may be unaligned (9front clears SCTLR.A too). Exclusive and
acquire/release accesses must be naturally aligned: `KW_EV_MISALIGNED`,
`ev.addr` = the address, pc at the instruction. A branch to a misaligned
pc retires; the event follows with pc = `ev.addr` = the bad address. SP
alignment is not checked (9front clears SA0 as well).

### Events and Ureg.type

`kw_run` returns the event; `trap.c` dispatches on it directly. For
`Ureg.type` (seen by debuggers through `/proc/n/regs`), ESR-style values
that make 9front's own decoding (`trap`, `faultarm64`) come out right:

| Event | Ureg.type | 9front |
| --- | --- | --- |
| `KW_EV_SYSCALL` | 0x15<<26 | `syscall`: number in `r0`, arguments at `sp+8` (copied in), result to `x[0]`; kwemu ignores the SVC immediate and x8 |
| `KW_EV_FAULT`, fetch | 0x20<<26 \| FSC | `fault(addr, pc, 1)`; FSC 0x07 translation (V=0), 0x0B access flag (A=0), 0x0F permission |
| `KW_EV_FAULT`, load/store | 0x24<<26 \| (store? 1<<6) \| FSC | same; `read` = not a store |
| `KW_EV_MISALIGNED`, pc | 0x22<<26 | note "misaligned pc" |
| `KW_EV_MISALIGNED`, data | 0x24<<26 \| 0x21 | alignment fault: `faultnote` |
| `KW_EV_BREAKPOINT` | 0x3C<<26 \| imm16 (`ev.insn >> 5 & 0xffff`) | BRK note; pc at the BRK |
| `KW_EV_ILLEGAL` | 0 | unknown-instruction note |
| `KW_EV_BUDGET`, `KW_EV_INTERRUPT` | `type >> 32` = 1 | clock / interrupt; `sched()` maybe |

### ISA

ARMv8.0-A EL0 with FP and AdvSIMD, plus (enabled by default) AES, PMULL,
SHA1, SHA2, SHA512, SHA3, CRC32 and LSE; 7l emits ARMv8.0 only. Little
endian. 4 KiB pages only (9front arm64 uses 4 KiB too).
