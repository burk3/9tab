<!-- SPDX-License-Identifier: GPL-2.0-or-later -->
# emu/: kwemu from unkernel, and what 9tab changed

Upstream: unkernel, <https://github.com/pithings/unkernel>, at commit
bc6e5ba6a06f6fd729a240d8774ec84c8e8dca66 (2026-11-27; checked out here as
`reference/unkernel`). kwemu is GPL-2.0-or-later (`LICENSE`, unkernel's).

## Copied unchanged unless listed below

| Here | From unkernel |
| --- | --- |
| `src/` | `src/` (all of it) |
| `include/kw_emu.h` | `include/kw_emu.h` |
| `LICENSE` | `LICENSE` |
| `test/guest/a64/*.c`, `test/guest/kbench.c` | the same paths (the A64 test guests) |
| `test/a64-test.mjs`, `test/kwemu-jit-host.mjs`, `test/kwemu-unit-wasm.mjs` | the same paths (upstream's drivers) |

Rewritten, not copied: `build.zig` (trimmed, below), `build.zig.zon`.

## Changes to upstream files

All are ports to Zig 0.17.1 (upstream needs 0.16); none changes what
kwemu does. Re-sync: copy upstream's files again, then redo each row.

| File | What | Why |
| --- | --- | --- |
| `src/a64/crypto_tests.zig` (5 sites), `src/a64/jit/branch.zig` (2), `src/a64/tests.zig` (3), `src/a64/tests_excl.zig` (1), `src/a64/tier_tests.zig` (1) | `[_]T{v} ** N` and `.{v} ** N` -> `@as([N]T, @splat(v))` | 0.17 removed the `**` array-repetition operator (parse error "binary operator '*' has whitespace on one side"). All in test code. |
| `src/a64/common.zig` (2), `src/a64/lse.zig` (1), `src/a64/simd_int.zig` (2) | `std.meta.Int(sign, bits)` -> `@Int(sign, bits)` | `std.meta.Int` is gone in 0.17; `@Int` is the builtin that replaces it. |
| `src/a64/jit/emit.zig` (4), `src/a64/ops.zig` (1), `src/a64/run.zig` (1) | `@typeInfo(E).@"enum".fields.len` -> `.field_names.len`; the two loops over `.fields` use `.field_names` (name) and `.field_values` (value) | 0.17's `Type.Enum` has `field_names`/`field_values` instead of `fields`. |
| `src/test_runner_wasm.zig` | `std.testing.allocator_instance = .{}` -> `.init(std.heap.page_allocator, .{})`; `deinit() == .leak` -> `deinit() != 0` | 0.17's testing allocator is `std.heap.SafeAllocator` (needs a backing allocator; `deinit` returns the leak count). |
| `src/cpu/fpu.zig` `mul64` (wasm path) | `const b1 = b >> 32` -> the same value through an empty `asm` with a tied operand, with a comment | LLVM 22 (Zig 0.17) recognises the 32-bit-halves 64x64->128 multiply at two inlined sites and folds it back into an `i128` multiply, which is a `__multi3` call on wasm: `kwemu.o` would import a compiler-rt function (upstream's invariant, checked by `test/a64-test.mjs` and `test/emu.test.mjs`, is that it imports none). The asm costs nothing measurable. |
| `test/kwemu-unit-wasm.mjs` | adds a `wasi_snapshot_preview1.proc_exit` import that throws | the wasm64 unit-test module is now built for `wasm64-wasi` (below), whose start-up references `proc_exit`. |

## build.zig (9tab's, trimmed from upstream's)

Builds `lib/kwemu.o` (no JIT) and `lib/kwemu-jit.o` (JIT) for wasm64 (cpu
`mvp` + bulk memory, sign-ext, nontrapping-fptoint, mutable globals; no
atomics), upstream's harnesses (`bin/kwemu-harness{,-jit}.wasm`, native
`bin/kwemu-harness`), the A64 guests (`guest/a64/*.elf`) and the wasm64
unit-test module (`bin/a64-unit-jit.wasm`); `zig build test` runs the
native A64 unit tests and the wasm64 ones (with and without SIMD).
Differences from upstream's:

- Options dropped: `-Dkwemu-jit` (both objects are always built),
  `-Dkwemu-atomics` (9tab has one CPU and no shared memory),
  `-Dkwemu-a64-ref` (fixed false). Outputs dropped: `libkwemu.a`
  installs, `lib/native/libkwemu.a`, `kwemu-a64-classify`.
- `zig build test` no longer runs `test/a64-test.mjs` (0.17 removed
  `Build.getInstallPath`); `test/emu.test.mjs` runs it on the installed
  prefix instead.
- The wasm64 unit-test module targets `wasm64-wasi` instead of
  `wasm64-freestanding`: 0.17's `std.testing.allocator` (`SafeAllocator`)
  calls `std.Thread.getCpuCount`, a compile error on freestanding. Only
  the test module; the library objects stay freestanding.
- Optimize modes are written `.fast`/`.safe`/`.debug` (0.17 renamed the
  enum; `.ReleaseFast` is no longer an enum literal).

## Not run

The qemu-aarch64 comparison in `test/a64-test.mjs` (no qemu-user here: it
checks exit statuses only). Its wasm32+jit mode runs: `test/emu.test.mjs`
gives it the build's `wasm-opt` (`WASM_OPT`, `tools/getbinaryen.mjs`).
