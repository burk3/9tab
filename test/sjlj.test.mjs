// SPDX-License-Identifier: MIT
// Locals across waserror() (tools/sjlj.mjs) and the CFLAGS split
// (tools/cflags.mjs).  The runtime cases compile test/sjlj/cases.c the
// way tools/build.mjs compiles a kernel file, link it with the SjLj
// runtime (wasm/rt) and run it; they need zig (as the build does).

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BASECFLAGS, splitFlags, findZig, irSteps } from "../tools/cflags.mjs";
import { sjljTransform, sjljMode, checkWaserror } from "../tools/sjlj.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ZIG = findZig(ROOT);
const haveZig = spawnSync(ZIG, ["version"], { encoding: "utf8" }).status === 0;

test("splitFlags: CFLAGS words", () => {
	assert.deepEqual(splitFlags(undefined), []);
	assert.deepEqual(splitFlags(""), []);
	assert.deepEqual(splitFlags("   "), []);
	assert.deepEqual(splitFlags("-g"), ["-g"]);
	assert.deepEqual(splitFlags("-DSELFTEST -fsanitize=x"), ["-DSELFTEST", "-fsanitize=x"]);
	assert.deepEqual(splitFlags("  -g\t-Os \n -DXS=1  "), ["-g", "-Os", "-DXS=1"]);
});

test("sjljMode: SJLJFIX and NOSJLJFIX", () => {
	assert.equal(sjljMode({}), "escape");
	assert.equal(sjljMode({ SJLJFIX: "optnone" }), "optnone");
	assert.equal(sjljMode({ SJLJFIX: "all" }), "all");
	assert.equal(sjljMode({ NOSJLJFIX: "1", SJLJFIX: "optnone" }), "none");
	assert.throws(() => sjljMode({ SJLJFIX: "fast" }), /SJLJFIX=fast/);
});

test("checkWaserror: waserror( only inside a function body", () => {
	checkWaserror("int\nf(void)\n{\n\tif(waserror())\n\t\treturn 1;\n\treturn 0;\n}\n", "ok.c");
	checkWaserror("/* waserror( in a comment */\n", "comment.c");
	assert.throws(() => checkWaserror("#define TRY if(waserror())\n", "macro.c"), /outside a function body/);
});

/** clang's unoptimised IR of a C text, compiled as the kernel is */
function frontIR(dir, name, text) {
	const c = path.join(dir, name + ".c");
	fs.writeFileSync(c, text);
	const { front } = irSteps(BASECFLAGS, c, path.join(dir, name + ".ll"), "");
	const r = spawnSync(ZIG, front, { encoding: "utf8" });
	assert.equal(r.status, 0, r.stdout + r.stderr);
	return fs.readFileSync(path.join(dir, name + ".ll"), "utf8");
}

test("sjljTransform: what is escaped, what falls back", { skip: !haveZig && "no zig" }, () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sjlj-"));
	try {
		const ir = frontIR(dir, "t", `
typedef long long jmp_buf[4];
extern int setjmp(jmp_buf) __attribute__((returns_twice));
extern jmp_buf jb;
extern void call(int);
extern void use(int*);
int
f(int x)
{
	int before, after, addr, last;
	struct { int a, b; } s, u;
	int spare;

	before = x;
	s.a = x;
	u.a = x;
	if(setjmp(jb))
		return before + after + addr + last + s.a + u.b;
	after = x;
	use(&addr);
	u.b = x;
	spare = x;
	call(spare);
	last = 1;
	return 0;
}
int
g(int x)
{
	void *p = &&l;
	if(setjmp(jb))
		return 1;
	goto *p;
l:
	return x;
}
int
h(int x)
{
	return x + 1;
}
`);
		const { funcs } = sjljTransform(ir, "escape");
		assert.deepEqual(funcs.map((f) => [f.name, f.how]), [["f", "escape"], ["g", "optnone"]]);
		// f's allocas: the return value, x, before, after, addr, last, s, u, spare, the cleanup slot
		const f = funcs[0];
		assert.equal(f.allocas, 10);
		assert.deepEqual(f.escaped, ["%5", "%6", "%9"], "after and u (stored, then a call, read in the handler) and addr (address taken)");
		assert.match(funcs[1].why, /indirectbr|blockaddress/);
		const all = sjljTransform(ir, "all").funcs[0];
		assert.equal(all.escaped.length, 10);
		assert.deepEqual(sjljTransform(ir, "optnone").funcs.map((f) => f.how), ["optnone", "optnone"]);
		assert.match(sjljTransform(ir, "optnone").ir, /define [^\n]*@f\(i32 noundef %0\) noinline optnone/);
		assert.equal(sjljTransform(ir, "none").ir, ir);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

/**
 * Build test/sjlj/cases.c with the given mode and run check(1).
 * @returns {Promise<number>} the bits of the cases that read a wrong value
 */
async function runCases(dir, mode) {
	const run = (argv) => {
		const r = spawnSync(ZIG, argv, { cwd: ROOT, encoding: "utf8" });
		assert.equal(r.status, 0, `${argv.join(" ")}\n${r.stdout}${r.stderr}`);
	};
	const o = (n) => path.join(dir, `${mode}-${n}.o`);
	const ll = path.join(dir, `${mode}-cases.ll`);
	const { front, back } = irSteps(BASECFLAGS, "test/sjlj/cases.c", ll, o("cases"));
	run(front);
	fs.writeFileSync(ll, sjljTransform(fs.readFileSync(ll, "utf8"), mode).ir);
	run(back);
	run(["cc", ...BASECFLAGS, "-c", "test/sjlj/helpers.c", "-o", o("helpers")]);
	run(["cc", ...BASECFLAGS, "-I", "wasm/include", "-c", "wasm/rt/sjlj.c", "-o", o("sjlj")]);
	run(["cc", ...BASECFLAGS, "-c", "wasm/rt/tag.S", "-o", o("tag")]);
	const wasm = path.join(dir, `${mode}.wasm`);
	run(["wasm-ld", "-m", "wasm64", "--no-entry", "--export=check", "-o", wasm, o("cases"), o("helpers"), o("sjlj"), o("tag")]);
	const { instance } = await WebAssembly.instantiate(fs.readFileSync(wasm), {});
	return instance.exports.check(1);
}

test("locals across setjmp: the kernel's treatments keep Plan 9 C's values", { skip: !haveZig && "no zig" }, async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sjlj-"));
	try {
		for (const mode of ["escape", "all", "optnone"])
			assert.equal(await runCases(dir, mode), 0, `SJLJFIX=${mode}: cases with a stale value (bits, test/sjlj/cases.c check)`);
		// the cases are worth something only if plain -O2 gets them wrong
		const bad = await runCases(dir, "none");
		console.log(`# untreated -O2: stale cases 0x${bad.toString(16)}`);
		assert.notEqual(bad & 1, 0, "untreated -O2 no longer gives stalelocal's handler a stale local: check clang");
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
