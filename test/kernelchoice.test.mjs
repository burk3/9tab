// SPDX-License-Identifier: MIT
// Which kernel a node runs (host/node.mjs chooseKernel, host/jit.mjs
// jitUnusable): the JIT kernel by default, the interpreter kernel when the
// JIT is turned off or cannot run here, and only the kernel that runs is
// loaded. Needs build/9back.wasm and build/9back-jit.wasm.

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { WASM, WASMJIT } from "./helpers/console.mjs";
import { chooseKernel, isJitKernel } from "../host/node.mjs";
import { jitUnusable } from "../host/jit.mjs";

const skip = !fs.existsSync(WASM) || !fs.existsSync(WASMJIT) ? "build/9back.wasm or build/9back-jit.wasm is missing" : false;

/** a loader that counts what it was asked for */
function loader(fail = {}) {
	const asked = [];
	return {
		asked,
		load: async (jit) => {
			asked.push(jit ? "jit" : "interpreter");
			if (fail[jit ? "jit" : "interpreter"]) throw new Error("HTTP 404");
			return fs.readFileSync(jit ? WASMJIT : WASM);
		},
	};
}

test("Node can run the JIT", () => {
	assert.equal(jitUnusable(), null);
});

test("the JIT kernel by default; only it is loaded", { skip }, async () => {
	const l = loader(), log = [];
	const k = await chooseKernel({ load: l.load, log: (x) => log.push(x) });
	assert.equal(k.jit, true);
	assert.equal(isJitKernel(k.wasm), true);
	assert.deepEqual(l.asked, ["jit"]);
	assert.deepEqual(log, []);
});

test("jit false: the interpreter kernel, and only it", { skip }, async () => {
	const l = loader();
	const k = await chooseKernel({ jit: false, load: l.load });
	assert.equal(k.jit, false);
	assert.equal(isJitKernel(k.wasm), false);
	assert.deepEqual(l.asked, ["interpreter"]);
});

test("the JIT kernel does not load: the interpreter kernel, one line", { skip }, async () => {
	const l = loader({ jit: true }), log = [];
	const k = await chooseKernel({ load: l.load, log: (x) => log.push(x) });
	assert.equal(k.jit, false);
	assert.deepEqual(l.asked, ["jit", "interpreter"]);
	assert.equal(log.length, 1);
	assert.match(log[0], /^9back: the JIT kernel did not load \(HTTP 404\); running the interpreter kernel$/);
});

test("an environment that refuses synchronous compiles (a CSP without wasm-unsafe-eval): no JIT kernel is fetched", { skip }, async () => {
	const Module = WebAssembly.Module;
	/* what a browser does to new WebAssembly.Module under such a policy */
	WebAssembly.Module = /** @type {any} */ (function () { throw new WebAssembly.CompileError("Wasm code generation disallowed by embedder"); });
	WebAssembly.Module.imports = Module.imports;
	try {
		assert.match(jitUnusable() ?? "", /disallowed/);
		const l = loader(), log = [];
		const k = await chooseKernel({ load: l.load, log: (x) => log.push(x) });
		assert.equal(k.jit, false);
		assert.deepEqual(l.asked, ["interpreter"]);
		assert.equal(log.length, 1);
		assert.match(log[0], /^9back: the JIT cannot run here \(.*disallowed.*\); running the interpreter kernel$/);
	} finally {
		WebAssembly.Module = Module;
	}
});
