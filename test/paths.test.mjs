// SPDX-License-Identifier: MIT
// Repository paths that Windows can use (AGENTS.md, "Building and
// running"): no component is a reserved device name; Plan 9 names that are
// escaped (tools/hostpath.mjs) come back as themselves (node --test).

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { isReserved, encodeName, decodeName, encodePath, decodePath } from "../tools/hostpath.mjs";
import { untar } from "../host/tar.mjs";
import { readPaq, listTree } from "../tools/mkpaqfs.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("the escape is reversible and never yields a reserved name", () => {
	const names = ["aux", "AUX", "Con", "nul", "com1", "lpt9", "aux.c", "con.h", "_aux", "__aux", "_aux.c", "_", "_x", "auxx", "com0", "com10", "a_aux", "kbdfs", "x.aux"];
	for (const n of names) {
		const s = encodeName(n);
		assert.ok(!isReserved(s), `${n} -> ${s} is reserved`);
		assert.equal(decodeName(s), n, `${n} -> ${s} -> ${decodeName(s)}`);
	}
	assert.equal(encodeName("aux"), "_aux");
	assert.equal(encodeName("_aux"), "__aux");
	assert.equal(encodeName("auxx"), "auxx");
	assert.equal(decodePath(encodePath("/arm64/bin/aux/kbdfs")), "/arm64/bin/aux/kbdfs");
	assert.equal(encodePath("arm64/bin/aux/kbdfs"), "arm64/bin/_aux/kbdfs");
});

test("no tracked or untracked-unignored path has a reserved component", () => {
	let out;
	try {
		out = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: ROOT, maxBuffer: 1 << 28 }).toString();
	} catch (e) {
		return void console.log(`# skipped: git ls-files failed: ${e.message}`);
	}
	const bad = out.split("\0").filter(Boolean).filter((p) => p.split("/").some(isReserved));
	assert.deepEqual(bad, []);
});

test("the overlay's _aux/kbdfs lands at /arm64/bin/aux/kbdfs in the image and the bootfs", () => {
	const want = fs.readFileSync(path.join(ROOT, "root", "arm64", "bin", "_aux", "kbdfs"));
	const img = path.join(ROOT, "build", "root.tar.gz");
	if (fs.existsSync(img)) {
		let got = null;
		for (const e of untar(new Uint8Array(gunzipSync(fs.readFileSync(img))))) {
			assert.ok(!e.name.split("/").includes("_aux"), `escaped name in the image: ${e.name}`);
			if (e.name === "arm64/bin/aux/kbdfs") got = e;
		}
		assert.ok(got, "no /arm64/bin/aux/kbdfs in build/root.tar.gz");
		assert.ok(Buffer.from(got.data).equals(want), "image kbdfs is not the overlay's");
		assert.equal(got.mode & 0o777, 0o775);
	} else console.log("# no build/root.tar.gz (node tools/mkseedroot.mjs)");
	const paq = path.join(ROOT, "build", "bootfs.paq");
	if (fs.existsSync(paq)) {
		const lines = listTree(readPaq(new Uint8Array(fs.readFileSync(paq))).root);
		assert.ok(!lines.some((l) => l.includes("/_aux")), "escaped name in bootfs.paq");
		const sum = crypto.createHash("sha1").update(want).digest("hex");
		assert.ok(lines.some((l) => l.endsWith(` /arm64/bin/aux/kbdfs ${sum}`)), "bootfs.paq's kbdfs is not the overlay's");
	} else console.log("# no build/bootfs.paq (node tools/build.mjs)");
});

