// SPDX-License-Identifier: MIT
// The sources of 9back's own programs in the grid's root (node --test).
// Without a kernel: every source sys/src/9/boot/BINARIES lists for a
// binary of the overlay is in the built root (build/root.tar.gz with its
// manifest) at its Plan 9 path with that hash, and is a manifest file
// (fetched on first use, not in the base image); everything
// tools/rootsrc.mjs SOURCES names is a source BINARIES lists. With the
// kernel, on a node booted the stock way onto that root: `mk` in
// /sys/src/cmd/mandel, /sys/src/cmd/grid and /sys/src/cmd/aux/kbdfs
// builds the checked-in binary byte for byte; `mk install` installs it;
// an edited source builds and installs a program that runs with the
// edit. Needs build/9back-jit.wasm (ROOTSRC_JIT=0: build/9back.wasm) and
// build/root.tar.gz with its manifest (node tools/mkseedroot.mjs).

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { Node, missing, IMAGE, ROOT } from "./helpers/console.mjs";
import { loadRootImageFile } from "../host/rootdisk.mjs";
import { parseManifest, MANIFEST } from "../host/rootfiles.mjs";
import { decodePath } from "../tools/hostpath.mjs";
import { SOURCES } from "../tools/rootsrc.mjs";

const JIT = process.env.ROOTSRC_JIT !== "0";
const MAN = path.join(ROOT, "build", MANIFEST);
const noroot = fs.existsSync(IMAGE) && fs.existsSync(MAN) ? null : `no build/root.tar.gz and build/${MANIFEST} (node tools/mkseedroot.mjs)`;
const skip = missing(JIT) ?? noroot;
const sha = (b) => createHash("sha256").update(b).digest("hex");

/** BINARIES: the outputs and the sources, by repository path */
function binaries() {
	const out = new Map(), src = new Map();
	let part = null;
	for (const l of fs.readFileSync(path.join(ROOT, "sys/src/9/boot/BINARIES"), "utf8").split("\n")) {
		if (l.startsWith("# output")) { part = out; continue; }
		if (l.startsWith("# source")) { part = src; continue; }
		if (l === "" || l.startsWith("#") || !part) continue;
		const f = l.split("\t");
		if (part === out) out.set(f[0], { size: +f[1], sha: f[2] });
		else src.set(f[0], f[1]);
	}
	return { out, src };
}

/** the sources of the overlay's binaries: all but the kernel image's (#/boot's boot, sys/src/9) */
const overlaySources = (src) => [...src].filter(([p]) => !p.startsWith("sys/src/9/"));

describe("the sources in the root", { skip: noroot ?? false }, () => {
	test("every source of an overlay binary is a manifest file at its Plan 9 path with its hash", async () => {
		const { out, src } = binaries();
		assert.ok([...out.keys()].some((p) => p.startsWith("root/")), "BINARIES lists overlay binaries");
		const lazy = new Set(parseManifest(fs.readFileSync(MAN, "utf8")).map((e) => e.path));
		const { tree } = await loadRootImageFile(IMAGE);
		const list = overlaySources(src);
		assert.ok(list.length >= 9, `${list.length} sources`);
		for (const [repo, hash] of list) {
			const p = "/" + decodePath(repo);
			assert.ok(lazy.has(p), `${p} is in the manifest`);
			assert.equal(sha(await tree.readFile(p)), hash, `${p} has the hash BINARIES gives`);
		}
	});

	test("SOURCES names only what BINARIES lists", () => {
		const { src } = binaries();
		const listed = overlaySources(src).map(([p]) => p);
		for (const s of SOURCES)
			assert.ok(listed.some((p) => p === s || p.startsWith(s + "/")), `${s} is a source BINARIES lists`);
	});
});

describe("building in the root", { skip: skip ?? false }, () => {
	/** @type {Node} */
	let n;
	const { out } = binaries();
	before(async () => { n = await new Node({ jit: JIT }).start(); });
	after(() => n?.stop());

	for (const [dir, bin, inst] of [
		["mandel", "root/arm64/bin/mandel", "/arm64/bin/mandel"],
		["grid", "root/arm64/bin/grid", "/arm64/bin/grid"],
		["aux/kbdfs", "root/arm64/bin/_aux/kbdfs", "/arm64/bin/aux/kbdfs"],
	]) {
		test(`cd /sys/src/cmd/${dir}; mk install: the checked-in binary`, async () => {
			const t0 = performance.now();
			const o = await n.run(`cd /sys/src/cmd/${dir}; mk; echo mk $status`, 300000);
			const ms = performance.now() - t0;
			assert.match(o, /7l +-o 7\.out/);
			assert.match(o, /^mk $/m, o);
			const b = await n.tree.readFile(`/sys/src/cmd/${dir}/7.out`);
			assert.equal(sha(b), out.get(bin).sha, `${dir}: 7.out is ${bin}`);
			const i = await n.run(`mk install; echo install $status`);
			assert.match(i, /^install $/m, i);
			assert.equal(sha(await n.tree.readFile(inst)), out.get(bin).sha, `${inst} installed`);
			console.log(`# ${dir}: mk ${Math.round(ms)} ms (${JIT ? "JIT" : "interpreter"})`);
		});
	}

	test("an edited source: mk install, and the program runs with the edit", async () => {
		const o = await n.run(`cd /sys/src/cmd/mandel; sed 's/usage: mandel /usage: mandel-edited /' mandel.c >mandel.new && mv mandel.new mandel.c; mk install; echo install $status`, 300000);
		assert.match(o, /7c -FTVw mandel\.c/);
		assert.match(o, /^install $/m, o);
		assert.notEqual(sha(await n.tree.readFile("/arm64/bin/mandel")), out.get("root/arm64/bin/mandel").sha);
		const u = await n.run("mandel -Z");
		assert.match(u, /usage: mandel-edited \[-d\]/);
	});
});
