// SPDX-License-Identifier: MIT
// The two kinds of kernel module (AGENTS.md decision 1): the linker's
// wasm64 modules (build/9tab64.wasm, build/9tab64-jit.wasm) and the same
// lowered to a 32-bit memory and table (build/9tab.wasm,
// build/9tab-jit.wasm), which are served and booted. The lowered ones have
// no 64-bit memory or table, and nor has any module their JIT compiles;
// both kinds boot onto the root, with and without the JIT, and the host
// tells them apart by the module alone (host/jit.mjs moduleIsMemory64).
// Needs the four modules and build/root.tar.gz.

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { Node, missing, ROOT } from "./helpers/console.mjs";
import { moduleIsMemory64 } from "../host/jit.mjs";

const B = (f) => path.join(ROOT, "build", f);
const KINDS = [
	{ file: "9tab.wasm", i64: false, jit: false },
	{ file: "9tab-jit.wasm", i64: false, jit: true },
	{ file: "9tab64.wasm", i64: true, jit: false },
	{ file: "9tab64-jit.wasm", i64: true, jit: true },
];
const skip = KINDS.map((k) => k.file).find((f) => !fs.existsSync(B(f))) ?? missing(true) ?? false;

/**
 * The index type ("i32" or "i64") of each memory and table a module
 * defines or imports.
 * @param {Uint8Array} b
 * @returns {{ memories: string[], tables: string[] }}
 */
function addressTypes(b) {
	let p = 8;
	const leb = () => { let v = 0, s = 0, c; do { c = b[p++]; v += (c & 0x7f) * 2 ** s; s += 7; } while (c & 0x80); return v; };
	const limits = () => { const f = b[p++]; leb(); if (f & 1) leb(); return f & 4 ? "i64" : "i32"; };
	const name = () => { const n = leb(); p += n; };
	const r = { memories: [], tables: [] };
	while (p < b.length) {
		const id = b[p++], len = leb(), end = p + len;
		if (id === 2) {
			for (let n = leb(); n > 0; n--) {
				name(); name();
				const kind = b[p++];
				if (kind === 0) leb();
				else if (kind === 1) { p++; r.tables.push(limits()); }
				else if (kind === 2) r.memories.push(limits());
				else if (kind === 3) p += 2;
				else if (kind === 4) { p++; leb(); }
				else throw new Error(`import kind ${kind}`);
			}
		} else if (id === 4) {
			for (let n = leb(); n > 0; n--) {
				if (b[p] === 0x40) p += 2;
				p++;
				r.tables.push(limits());
			}
		} else if (id === 5) {
			for (let n = leb(); n > 0; n--) r.memories.push(limits());
		}
		p = end;
	}
	return r;
}

test("the served kernels have a 32-bit memory and table, the linker's a 64-bit one", { skip }, async () => {
	for (const k of KINDS) {
		const bytes = fs.readFileSync(B(k.file));
		const want = k.i64 ? "i64" : "i32";
		assert.deepEqual(addressTypes(bytes), { memories: [want], tables: [want] }, k.file);
		assert.equal(moduleIsMemory64(await WebAssembly.compile(bytes)), k.i64, k.file);
	}
});

for (const k of KINDS) {
	test(`${k.file} boots onto the root${k.jit ? " and compiles user code into modules of its memory's kind" : ""}`, { skip }, async () => {
		/* every module compiled while this kernel runs that is not the kernel: the JIT's */
		const seen = [];
		const Module = WebAssembly.Module;
		WebAssembly.Module = /** @type {any} */ (function (bytes) {
			seen.push(new Uint8Array(bytes.buffer ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) : bytes).slice());
			return new Module(bytes);
		});
		WebAssembly.Module.prototype = Module.prototype;
		Object.assign(WebAssembly.Module, { imports: Module.imports, exports: Module.exports, customSections: Module.customSections });
		const n = new Node({ wasm: B(k.file), jit: k.jit });
		try {
			await n.start();
			assert.equal(n.k.memory64, k.i64);
			assert.equal(await n.run("echo 3 1 2 | tr ' ' '\\012' | sort -n | awk '{s=s $1} END {print s}'"), "123\n");
			if (!k.jit) {
				assert.equal(n.k.jit, null);
				return;
			}
			assert.ok(n.k.jit.compiled > 0, `${k.file}: no blocks compiled`);
			assert.equal(n.k.jit.failed, 0, `${k.file}: failed compiles`);
			const want = k.i64 ? "i64" : "i32";
			const kinds = new Set(seen.map((b) => { const t = addressTypes(b); return `${t.memories} ${t.tables}`; }));
			assert.deepEqual([...kinds], [`${want} ${want}`], `${k.file}: the JIT's modules' memories and tables`);
			console.log(`# ${k.file}: ${n.k.jit.compiled} blocks compiled, ${seen.length} modules checked, every memory and table ${want}`);
		} finally {
			n.stop();
			WebAssembly.Module = Module;
		}
	});
}
