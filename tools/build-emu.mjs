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
// Safe to run concurrently (several `node --test` at once): one build at a
// time under the lock build/.emu.lock (atomic mkdir; taken over when its
// owner is dead or it is older than 10 minutes); a stamp (hash of emu/**,
// test/emu/*, this script and `zig version`) makes a run with nothing new
// do no work; outputs are written beside their final names and renamed
// into place, and no output directory is ever deleted.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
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

const lockDir = join(build, ".emu.lock");
const stampFile = join(build, ".emu-stamp");
const LOCK_STALE_MS = 10 * 60 * 1000;
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return /** @type {any} */ (e).code === "EPERM";
  }
}

/** Take build/.emu.lock (waits for a live owner, takes over a stale lock). */
function lock() {
  mkdirSync(build, { recursive: true });
  let said = false;
  for (;;) {
    try {
      mkdirSync(lockDir);
      writeFileSync(join(lockDir, "owner"), JSON.stringify({ pid: process.pid, time: Date.now() }));
      process.on("exit", unlock);
      for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(sig, () => process.exit(130));
      return;
    } catch (e) {
      if (/** @type {any} */ (e).code !== "EEXIST") throw e;
    }
    let owner = null;
    try { owner = JSON.parse(readFileSync(join(lockDir, "owner"), "utf8")); } catch {}
    let age = 0;
    try { age = Date.now() - (owner?.time ?? statSync(lockDir).mtimeMs); } catch { continue; }
    // No owner file yet: the owner is between mkdir and write; give it a second.
    if ((owner && !alive(owner.pid)) || age > LOCK_STALE_MS || (!owner && age > 1000)) {
      try { rmSync(lockDir, { recursive: true, force: true }); } catch {}
      continue;
    }
    if (!said) step(`waiting for build/.emu.lock (pid ${owner?.pid ?? "?"})`);
    said = true;
    sleep(200);
  }
}

let locked = true;
function unlock() {
  if (!locked) return;
  locked = false;
  try { rmSync(lockDir, { recursive: true, force: true }); } catch {}
}

/** Hash of everything the outputs depend on. */
function inputsHash() {
  const h = createHash("sha256");
  const files = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((d) =>
    d.isDirectory() ? files(join(dir, d.name)) : [join(dir, d.name)]).sort();
  for (const p of [...files(join(root, "emu")), ...files(join(root, "test", "emu")), fileURLToPath(import.meta.url)]) {
    h.update(p.slice(root.length)).update("\0").update(readFileSync(p)).update("\0");
  }
  const v = spawnSync(zig, ["version"], { encoding: "utf8" });
  h.update(`zig ${zig} ${v.stdout ?? v.error}`);
  return h.digest("hex");
}

const finals = ["kwemu.o", "kwemu-jit.o", "kwemu-harness.wasm", "kwemu-harness-jit.wasm",
  "emu/kernel.wasm", "emu/kernel-jit.wasm", "emu/guest.elf", "emu/guest.bin"].map((p) => join(build, p));

/** Move a finished file into place (Windows refuses while a reader has it open: retry). */
function install(from, to) {
  for (let attempt = 1; ; attempt++) {
    try {
      renameSync(from, to);
      return;
    } catch (e) {
      if (attempt >= 50 || !["EPERM", "EBUSY", "EACCES"].includes(/** @type {any} */ (e).code)) throw e;
      sleep(100);
    }
  }
}

lock();
const hash = inputsHash();
const wantTest = process.argv.includes("test");
let fresh = false;
try { fresh = readFileSync(stampFile, "utf8") === hash && finals.every((p) => existsSync(p)); } catch {}

const prefix = join(build, "emu-out");
const zigBuild = ["build", "--prefix", prefix, "--cache-dir", join(build, "emu-cache")];

if (fresh) step("up to date");
else {
  try { rmSync(stampFile, { force: true }); } catch {}
  mkdirSync(out, { recursive: true });
  // Private staging directory: only this process ever sees it.
  const stage = join(build, `emu-stage-${process.pid}`);
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(stage, { recursive: true });
  const tmp = (name) => join(stage, name);

  step(`zig build (${zig}) -> build/emu-out`);
  run(zigBuild, join(root, "emu"));
  for (const [from, to] of [
    ["lib/kwemu.o", "kwemu.o"],
    ["lib/kwemu-jit.o", "kwemu-jit.o"],
    ["bin/kwemu-harness.wasm", "kwemu-harness.wasm"],
    ["bin/kwemu-harness-jit.wasm", "kwemu-harness-jit.wasm"],
  ]) copyFileSync(join(prefix, from), tmp(to));

  step("test kernel: test/emu/kernel.c + sjlj.c (setjmp/longjmp on wasm EH) + kwemu.o");
  const inc = ["-I", join(root, "emu", "include")];
  run(["cc", ...CFLAGS, ...inc, "-mllvm", "-wasm-enable-sjlj", "-c", "test/emu/kernel.c", "-o", tmp("kernel.o")]);
  run(["cc", ...CFLAGS, "-c", "test/emu/sjlj.c", "-o", tmp("sjlj.o")]);
  const ld = ["wasm-ld", "-m", "wasm64", "--no-entry", "--stack-first", "-z", "stack-size=1048576"];
  const objs = [tmp("kernel.o"), tmp("sjlj.o")];
  run([...ld, ...objs, tmp("kwemu.o"), "-o", tmp("kernel.wasm")]);
  run([...ld, "--export-table", ...objs, tmp("kwemu-jit.o"), "-o", tmp("kernel-jit.wasm")]);

  step("guest: test/emu/guest.S -> build/emu/guest.{elf,bin} at 0x10000");
  run(["cc", "-target", "aarch64-freestanding", "-nostdlib", "-static", "-Wl,-T,test/emu/guest.ld", "-Wl,--build-id=none",
    "-o", tmp("guest.elf"), "test/emu/guest.S"]);
  run(["objcopy", "-O", "binary", tmp("guest.elf"), tmp("guest.bin")]);

  // The linked modules must instantiate (the JIT one with stub host imports).
  for (const name of ["kernel.wasm", "kernel-jit.wasm"]) {
    const mod = new WebAssembly.Module(readFileSync(tmp(name)));
    const stub = { kw_host_jit_caps: () => 0, kw_host_jit_compile: () => -1, kw_host_jit_free: () => {} };
    const inst = new WebAssembly.Instance(mod, { unkernel: stub });
    /** @type {any} */ (inst.exports).k_init();
  }
  for (const p of finals) install(tmp(basename(p)), p);
  rmSync(stage, { recursive: true, force: true });
  writeFileSync(stampFile, hash);
  step("ok: build/kwemu.o build/kwemu-jit.o build/kwemu-harness{,-jit}.wasm build/emu/");
}

if (wantTest) {
  step("zig build test (upstream A64 unit tests)");
  run([...zigBuild, "test", "--summary", "all"], join(root, "emu"));
}
unlock();
