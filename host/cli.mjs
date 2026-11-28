#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Boot 9back under Node with the terminal as its console.
//
//	node host/cli.mjs [--jit] [-w kernel.wasm] [-c key=value]... [--conf file] [--root image.tar[.gz]]
//
// --root serves the image's tree over 9P behind #Z (host/fs9p.mjs).
//
// --jit runs user code with kwemu's JIT (build/9back-jit.wasm).
// Ctrl-] quits.  The exit status is the kernel's (0 halt, 2 reboot,
// 1 panic, trap or quit).

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { boot } from "./kernel.mjs";
import { Fs9p } from "./fs9p.mjs";
import { Tree, loadTar } from "./rootfs.mjs";
import { gunzipMaybe } from "./tar.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const QUIT = 0x1d; // Ctrl-]

function usage() {
	process.stderr.write("usage: node host/cli.mjs [--jit] [-w kernel.wasm] [-c key=value]... [--conf file] [--root image.tar[.gz]]\n");
	process.exit(1);
}

let wasmPath = null;
let jit = false;
const conf = [];
let rootPath = null;
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
	const a = args[i];
	if (a === "--jit") jit = true;
	else if (a === "-w" && i + 1 < args.length) wasmPath = args[++i];
	else if (a === "-c" && i + 1 < args.length) conf.push(args[++i]);
	else if (a === "--conf" && i + 1 < args.length) conf.push(fs.readFileSync(args[++i], "utf8").trimEnd());
	else if (a === "--root" && i + 1 < args.length) rootPath = args[++i];
	else usage();
}
if (!conf.some((l) => /^console=/m.test(l))) conf.unshift("console=0");
wasmPath ??= path.join(ROOT, "build", jit ? "9back-jit.wasm" : "9back.wasm");

let bytes;
try {
	bytes = fs.readFileSync(wasmPath);
} catch (e) {
	process.stderr.write(`cli: ${wasmPath}: ${e.message} (run node tools/build.mjs)\n`);
	process.exit(1);
}

let rootfs;
if (rootPath !== null) {
	try {
		const tree = new Tree({ uid: "sys" });
		loadTar(tree, await gunzipMaybe(new Uint8Array(fs.readFileSync(rootPath))));
		rootfs = new Fs9p(tree);
	} catch (e) {
		process.stderr.write(`cli: ${rootPath}: ${e.message}\n`);
		process.exit(1);
	}
}

const tty = process.stdin.isTTY;
/** in raw mode the terminal needs CR LF; the uart sends LF alone */
const tocrlf = (b) => Buffer.from(Buffer.from(b).toString("latin1").replace(/\r?\n/g, "\r\n"), "latin1");
let k;
try {
	k = await boot({
		wasm: bytes,
		fs: rootfs,
		conf: conf.join("\n") + "\n",
		jit,
		onConsole: (b) => process.stdout.write(tty ? tocrlf(b) : b),
	});
} catch (e) {
	process.stderr.write(`cli: ${e.message}\n`);
	process.exit(1);
}

if (tty) process.stdin.setRawMode(true);
process.stdin.on("data", (d) => {
	const i = d.indexOf(QUIT);
	if (i >= 0) {
		if (i > 0) k.input(d.subarray(0, i));
		k.stop();
		return;
	}
	k.input(d);
});
process.stdin.on("end", () => {});

const r = await k.exited;
if (tty) process.stdin.setRawMode(false);
process.stdin.pause();
if (r.reason === "stopped") process.stderr.write("\ncli: quit\n");
else if (r.reason === "trap") process.stderr.write(`\ncli: kernel trapped: ${r.message}\n`);
else if (r.reason === "panic") process.stderr.write(`\ncli: kernel panic: ${r.message}\n`);
else process.stderr.write(`\ncli: kernel ${r.reason}\n`);
process.exit(r.code);
