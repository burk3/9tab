# 9back

9back is 9front built the unkernel way: the real 9front kernel compiled to
one WebAssembly module, with user space emulated. Unmodified 9front arm64
binaries run on kwemu (unkernel's aarch64 CPU, Zig), linked into the kernel.
Each browser tab (or Node process/worker) is one Plan 9 node; nodes share a
virtual ethernet and form a grid (auth/fs server, cpu servers, terminals)
using 9front's own IP stack, 9P, factotum and rcpu.

`reference/` (gitignored, read-only, never edit) holds the two upstreams:
`reference/9front` (source tree, no binaries) and `reference/unkernel`
(read its `AGENTS.md`, `.agents/kernel.md`, `.agents/kwemu.md`,
`include/kw_emu.h` before touching the emulator boundary).

This file is the contract between everyone working here. If you change
something it states, change the statement in the same piece of work.

## Layout

| Path | What |
| --- | --- |
| `sys/` | Forked 9front sources that we build, at their 9front paths (`sys/src/9/port`, `sys/src/9/ip`, `sys/src/libc`, `sys/include`, ...). Copy a file from `reference/9front` only when the build needs it, then edit in place. |
| `sys/src/9/wasm/` | The new architecture (the analogue of `sys/src/9/arm64`): `main.c`, `mmu.c`, `trap.c`, `clock.c`, device glue, `mem.h`, `dat.h`, `fns.h`, kernel config. |
| `wasm/include/` | `u.h`, `ureg.h` for building the kernel with clang (objtype `wasm`). |
| `emu/` | kwemu, copied from `reference/unkernel` (`src/`, `include/kw_emu.h`, a trimmed `build.zig`). Keep changes minimal and listed in `emu/CHANGES.md`. |
| `host/` | The JavaScript runtime: plain ESM `.mjs`, no build step, no dependencies, runs unchanged in Node and browsers. |
| `web/` | The browser page(s). Static files, no bundler. |
| `tools/` | Build and image tools, Node `.mjs` scripts. |
| `test/` | Tests, `node --test`. |
| `vendor/` | Gitignored: downloaded toolchains, the 9front arm64 userland seed, anything fetched. |
| `build/` | Gitignored: all build outputs (`build/9back.wasm`, root images). |

## Architecture decisions (fixed; do not relitigate, raise problems instead)

1. **Target**: `wasm64-freestanding` (memory64), one module `build/9back.wasm`
   = 9front kernel C (compiled with `zig cc`) + `libkwemu` (Zig). RAM stays
   below 4 GiB. Host imports and exports use only `i32`/`f64` values
   (pointers cross the boundary as `u32`), never `i64`, so JS needs no BigInt.
2. **Type model**: Plan 9's, not clang's LP64: `long`/`ulong` are 32 bits,
   `vlong` 64, `uintptr` and pointers 64 (the same as 9front arm64, so
   kernel/user shared layouts such as `Tos`, `Ureg`, `Dir` encodings match).
   `wasm/include/u.h` arranges this (drawterm-style `#define long int` after
   the `vlong` typedefs, or equivalent).
3. **Dialect**: fix Plan 9 C for clang in the forked source, not with a
   patched compiler. `-fms-extensions` gives anonymous typedef'd struct
   members; implicit outer-to-embedded pointer conversions get explicit
   member access. **Indirect calls must match signatures exactly** (a
   mismatch traps in wasm at run time): build with
   `-Werror=incompatible-function-pointer-types -Werror=cast-function-type-strict`
   (or stronger) and fix every site rather than casting.
4. **Errors**: `waserror()/nexterror()/error()` are setjmp/longjmp on wasm
   exception handling (LLVM wasm SjLj). They never cross a kernel stack.
5. **Kernel stacks**: every Proc (and the boot/scheduler context) runs on
   its own JSPI stack. All switching goes through one suspending import;
   new stacks start through one promising export. The linear-memory shadow
   stack pointer is saved/restored per Proc. One CPU, no kernel preemption;
   `splhi/spllo` only track a flag.
6. **User mode**: a Proc in user mode sits in a loop on its own kernel
   stack calling `kw_run()`; `KW_EV_SYSCALL` -> `dosyscall`, `KW_EV_FAULT`
   -> `fault()`, budget/interrupt -> clock and device polling, maybe
   `sched()`. User ABI is 9front arm64's, bit for bit (syscall number in
   R0, arguments on the stack, `Ureg`, notes, `Tos`, a.out header, `UTZERO`,
   `USTKTOP`).
7. **MMU**: `mmu.c` keeps per-Proc page tables in kwemu's format (Sv48
   layout, see `kw_emu.h`); `putmmu`/`flushmmu`/`mmuswitch` drive
   `kw_set_pgd`/`kw_flush_tlb_*`. Kernel virtual = physical = linear address
   (`KZERO` 0). The first 64 KiB of linear memory are never used.
8. **User memory from the kernel**: the kernel can never dereference a user
   address. All access goes through software copy routines that walk the
   Proc's segments and fault pages in (`copyin`/`copyout`-style, built on
   the `fixfault`+`kmap` pattern of `procctlmemio`). System calls bounce:
   strings and buffers are copied into kernel memory before the portable
   code sees them, and results copied out after. No kernel code may keep a
   translated user pointer across a sleep.
9. **Time and interrupts**: the host owns the clock. Devices raise
   interrupts by setting bits in one `u32` word in linear memory (kwemu
   polls it); the kernel dispatches them at slice ends and in idle. Idle is
   a suspending import with a timeout.
10. **Root file system**: served by the host over 9P2000 through a kernel
    channel device, from an in-memory tree loaded from a root image. The
    kernel's own `#/` carries only what is needed to mount it.
11. **Network**: a virtual ethernet device per node; the host forwards
    frames over a hub (`BroadcastChannel` between tabs and workers). The
    grid runs 9front's real IP stack and protocols on top.
12. **Userland**: unmodified 9front arm64 binaries, taken from an official
    9front release (the seed in `vendor/`), later rebuildable inside 9back.

## Host interface

Wasm import module name: `9back`. Owned by `host/kernel.mjs` (the core
runtime: instantiate, JSPI, clock, console, IRQ word). Each import and
export is listed here with its exact signature once it exists.

Imports (module `9back`; all pointers `u32`, `ptr,len` name bytes in kernel memory):

| Import | Suspending | Signature | Does |
| --- | --- | --- | --- |
| `host_log` | no | `(ptr, len)` | Console/kernel-print bytes (the uart TX path and early `print`). |
| `host_panic` | no | `(ptr, len)` | Fatal message; host records it and the instance stops at its next suspension. |
| `host_exit` | no | `(code)` | Halt/reboot request (0 halt, 2 reboot). After it the kernel parks in `host_idle`. |
| `host_now` | no | `() -> f64` | Monotonic time in nanoseconds since boot (integer-valued f64). |
| `host_wallclock` | no | `() -> f64` | Unix time in nanoseconds (boot wall clock only). |
| `host_random` | no | `(ptr, len)` | Cryptographically random bytes. |
| `host_cons_read` | no | `(ptr, len) -> i32` | Take up to `len` pending console input bytes; 0 if none. |
| `host_idle` | **yes** | `(timeout_ms: f64)` | Park until the IRQ word is non-zero or the timeout passes (`<0`: no timeout). |
| `host_switch` | **yes** | `(from: i32, to: i32)` | Suspend stack `from`, resume stack `to`; an unstarted `to` is entered through `proc_entry`. |
| `host_stack_free` | no | `(id: i32)` | Stack `id` will never run again; the host forgets it. |
| `host_conf` | no | `(ptr, len) -> i32` | Copy the boot configuration (plan9.ini-style `key=value\n` text) into the buffer; returns its full length. |

Exports:

| Export | Promising | Signature | Does |
| --- | --- | --- | --- |
| `memory` | | | Linear memory (declared by the module, fixed size chosen at link time unless stated otherwise). |
| `kmain` | yes | `()` | Boot. Runs on stack id 0. Never returns in normal operation. |
| `proc_entry` | yes | `(id: i32)` | First entry of a new kernel stack. |
| `hostirq` | | `() -> u32` | Address of the IRQ word (constant). |

IRQ bits: 0 console input. Later devices take the next free bit and add a row here.

Later tables (9P channel device, ethernet, framebuffer/input) are added by
the work that introduces them, in this section, before the code is written.

## Building and running

```sh
node tools/build.mjs            # everything that is stale -> build/9back.wasm
node host/cli.mjs               # boot it under Node (Ctrl-] quits)
node --test test/               # tests
```

`ZIG` (environment variable) names the zig binary; default: `vendor/zig/zig`
if it exists, else `zig` on PATH. The build must work on Windows (Git Bash
or PowerShell), Linux and macOS: no `make`, no shell-only scripts, no
symlinks, LF line endings everywhere.

## Rules for workers

- Stay inside the directories your task names. Never edit `reference/`.
- Do not commit, push, or create branches; the conductor commits verified work.
- Do not download or install anything unless your brief says the user approved it.
- Never claim something works without running it; paste the command and
  its output in your report. Report failures and unknowns plainly.
- If a fixed decision above looks wrong once you are in the code, stop and
  report the evidence instead of working around it.
- Keep 9front code in 9front style (tabs, its naming). New JS is plain ESM
  with JSDoc types. New files carry an SPDX line: MIT for `host/`, `web/`,
  `tools/`, `test/` and code derived from 9front; GPL-2.0-or-later for
  `emu/` and anything derived from unkernel's kernel side.
- Documentation states the present design only: no history, no status logs.

## Licenses

9front is MIT (see `reference/9front/lib/legal`). kwemu is
GPL-2.0-or-later, so the linked `9back.wasm` is GPL-2.0-or-later. `host/`
and `web/` are MIT.
