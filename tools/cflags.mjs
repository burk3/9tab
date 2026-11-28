// SPDX-License-Identifier: MIT
// Compiler flags of the kernel build (tools/build.mjs), shared with the
// tests that compile code the way the kernel is compiled.

import fs from "node:fs";
import path from "node:path";

/** Linear memory size in bytes: fixed, declared by the module. */
export const MEMSIZE = 256 * 1024 * 1024;
/** Boot (scheduler) stack size; wasm-ld puts it after the data, which starts at 64 KiB. */
export const BOOTSTACK = 64 * 1024;

export const TARGET = ["-target", "wasm64-freestanding"];
export const FEATURES = [
	"-mexception-handling", "-mllvm", "-wasm-enable-sjlj",
	"-mbulk-memory", "-msign-ext", "-mnontrapping-fptoint", "-mmutable-globals",
];
/** Every C compile; the environment's CFLAGS (splitFlags) come after these. */
export const BASECFLAGS = [
	...TARGET, ...FEATURES,
	"-std=gnu17", "-O2", "-ffreestanding", "-fno-builtin", "-fms-extensions",
	"-fno-strict-aliasing", "-fwrapv", "-fno-delete-null-pointer-checks",
	"-fno-stack-protector", "-fno-common",
	`-DMEMSIZE=${MEMSIZE}ULL`, `-DBOOTSTACK=${BOOTSTACK}`,
	// Plan 9 C as written
	"-Wno-unknown-pragmas", "-Wno-microsoft-anon-tag", "-Wno-c23-extensions",
	"-Wno-incompatible-library-redeclaration", "-Wno-parentheses",
	"-Wno-pointer-sign", "-Wno-dangling-else", "-Wno-gnu-designator",
	"-Wno-unused-value", "-Wno-switch", "-Wno-gnu-folding-constant",
	"-Wno-tautological-compare", "-Wno-string-plus-int", "-Wno-comment",
	"-Wno-microsoft-enum-forward-reference", "-Wno-unused-command-line-argument",
	"-Wno-invalid-noreturn", "-Wno-main-return-type", "-Wno-empty-body",
	"-Wno-shift-op-parentheses", "-Wno-bitwise-op-parentheses", "-Wno-logical-op-parentheses",
	"-Wno-format", "-Wno-char-subscripts", "-Wno-unused-but-set-variable",
	"-Wno-microsoft-include",
	// Wasm traps on any indirect-call signature mismatch (AGENTS.md decision 3)
	"-Werror=incompatible-function-pointer-types", "-Werror=cast-function-type-strict",
	"-Werror=incompatible-pointer-types", "-Werror=implicit-function-declaration",
	"-Werror=int-conversion", "-Werror=return-type", "-Werror=implicit-int",
	"-Werror=int-to-pointer-cast", "-Werror=pointer-to-int-cast",
	"-Werror=array-bounds", "-Werror=uninitialized",
	"-Wno-incompatible-pointer-types-discards-qualifiers",
];

/**
 * Split a flags string (the CFLAGS environment variable) into words at
 * runs of whitespace; leading and trailing whitespace and an empty or
 * missing value give no words.  No shell quoting.
 * @param {string | undefined} s
 * @returns {string[]}
 */
export function splitFlags(s) {
	return (s ?? "").split(/\s+/).filter(Boolean);
}

/** The zig binary (AGENTS.md): ZIG, else vendor/zig/zig if it exists, else zig on PATH. */
export function findZig(root, env = process.env) {
	if (env.ZIG) return env.ZIG;
	for (const z of ["vendor/zig/zig", "vendor/zig/zig.exe"]) {
		const p = path.join(root, z);
		if (fs.existsSync(p)) return p;
	}
	return "zig";
}

/**
 * The two compiles of a kernel C file around tools/sjlj.mjs: clang's
 * unoptimised IR (with the -O2 attributes and lifetime markers), and
 * the IR compiled as any C file is.
 * @param {string[]} flags @param {string} src @param {string} ll @param {string} obj
 * @param {string[]} [dep] dependency-file flags for the first compile
 */
export function irSteps(flags, src, ll, obj, dep = []) {
	return {
		front: ["cc", ...flags, ...dep, "-Xclang", "-disable-llvm-passes", "-S", "-emit-llvm", src, "-o", ll],
		back: ["cc", ...flags, "-c", ll, "-o", obj],
	};
}

/** BASECFLAGS and then the environment's CFLAGS. */
export function cflags(env = process.env) {
	return [...BASECFLAGS, ...splitFlags(env.CFLAGS)];
}
