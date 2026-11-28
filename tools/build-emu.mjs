// SPDX-License-Identifier: MIT
// Builds kwemu (emu/, Zig) and the emulator's test pieces into build/:
//
//   build/kwemu.o, build/kwemu-jit.o   wasm64 relocatable objects for the kernel
//                                      link (interpreter + decoded-op tier; and
//                                      with the JIT tier)
//   build/kwemu-harness.wasm, build/kwemu-harness-jit.wasm
//                                      upstream's test harness (static aarch64
//                                      Linux ELF guests; emu/test/a64-test.mjs)
//   build/emu-out/                     everything `zig build` installs (guests,
//                                      native harness, wasm unit-test module)
//   build/emu/kernel.wasm, kernel-jit.wasm
//                                      the C test kernel (test/emu/kernel.c),
//                                      linked against kwemu.o / kwemu-jit.o the
//                                      way 9back.wasm is
//   build/emu/guest.elf, guest.bin     the AArch64 test guest at 0x10000
//
// usage: node tools/build-emu.mjs [test]
//   test: also run `zig build test` (upstream's A64 unit tests, native and
//   wasm64 with the JIT).
// ZIG names the zig binary (default: vendor/zig/zig if it exists, else zig).
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const build = join(root, "build");
const out = join(build, "emu");

/** The zig binary, by the AGENTS.md rule. */
export function findZig() {
  if (process.env.ZIG) return process.env.ZIG;
  for (const p of [join(root, "vendor", "zig", "zig"), join(root, "vendor", "zig", "zig.exe")])
    if (existsSync(p)) return p;
  return "zig";
}
const zig = findZig();

/** Flags of the kernel's C objects that kwemu must link with. */
export const CFLAGS = [
  "-target", "wasm64-freestanding", "-O2",
  "-mbulk-memory", "-msign-ext", "-mnontrapping-fptoint", "-mmutable-globals", "-mexception-handling",
  "-ffreestanding", "-fno-builtin", "-Wall", "-Werror",
];

/**
 * Run zig; Windows sometimes fails a read of a lib file with "unable to
 * load ...: Unexpected" while other zig processes run, so retry that.
 * @param {string[]} args
 * @param {string} [cwd]
 */
function run(args, cwd = root) {
  for (let attempt = 1; ; attempt++) {
    const p = spawnSync(zig, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    if (p.error) throw new Error(`cannot run ${zig}: ${p.error.message}`);
    if (p.status === 0) {
      if (p.stdout) process.stdout.write(p.stdout);
      if (p.stderr) process.stderr.write(p.stderr);
      return;
    }
    const msg = (p.stdout ?? "") + (p.stderr ?? "");
    if (attempt < 4 && /unable to (load|open) .*: Unexpected/.test(msg)) continue;
    process.stderr.write(msg);
    throw new Error(`zig ${args.join(" ")} failed (status ${p.status})`);
  }
}

function step(what) {
  console.log(`[build-emu] ${what}`);
}

mkdirSync(out, { recursive: true });
const prefix = join(build, "emu-out");
const zigBuild = ["build", "--prefix", prefix, "--cache-dir", join(build, "emu-cache")];

step(`zig build (${zig}) -> build/emu-out`);
run(zigBuild, join(root, "emu"));
for (const [from, to] of [
  ["lib/kwemu.o", "kwemu.o"],
  ["lib/kwemu-jit.o", "kwemu-jit.o"],
  ["bin/kwemu-harness.wasm", "kwemu-harness.wasm"],
  ["bin/kwemu-harness-jit.wasm", "kwemu-harness-jit.wasm"],
]) copyFileSync(join(prefix, from), join(build, to));

step("test kernel: test/emu/kernel.c + sjlj.c (setjmp/longjmp on wasm EH) + kwemu.o");
const inc = ["-I", join(root, "emu", "include")];
run(["cc", ...CFLAGS, ...inc, "-mllvm", "-wasm-enable-sjlj", "-c", "test/emu/kernel.c", "-o", join(out, "kernel.o")]);
run(["cc", ...CFLAGS, "-c", "test/emu/sjlj.c", "-o", join(out, "sjlj.o")]);
const ld = ["wasm-ld", "-m", "wasm64", "--no-entry", "--stack-first", "-z", "stack-size=1048576"];
const objs = [join(out, "kernel.o"), join(out, "sjlj.o")];
run([...ld, ...objs, join(build, "kwemu.o"), "-o", join(out, "kernel.wasm")]);
run([...ld, "--export-table", ...objs, join(build, "kwemu-jit.o"), "-o", join(out, "kernel-jit.wasm")]);

step("guest: test/emu/guest.S -> build/emu/guest.{elf,bin} at 0x10000");
run(["cc", "-target", "aarch64-freestanding", "-nostdlib", "-static", "-Wl,-T,test/emu/guest.ld", "-Wl,--build-id=none",
  "-o", join(out, "guest.elf"), "test/emu/guest.S"]);
run(["objcopy", "-O", "binary", join(out, "guest.elf"), join(out, "guest.bin")]);

// The linked modules must instantiate (the JIT one with stub host imports).
for (const name of ["kernel.wasm", "kernel-jit.wasm"]) {
  const mod = new WebAssembly.Module(readFileSync(join(out, name)));
  const stub = { kw_host_jit_caps: () => 0, kw_host_jit_compile: () => -1, kw_host_jit_free: () => {} };
  const inst = new WebAssembly.Instance(mod, { unkernel: stub });
  /** @type {any} */ (inst.exports).k_init();
}
step("ok: build/kwemu.o build/kwemu-jit.o build/kwemu-harness{,-jit}.wasm build/emu/");

if (process.argv.includes("test")) {
  step("zig build test (upstream A64 unit tests)");
  run([...zigBuild, "test", "--summary", "all"], join(root, "emu"));
}
