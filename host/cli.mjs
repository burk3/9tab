#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Boot 9back under Node with the terminal as its console.
//
//	node host/cli.mjs [--jit] [-w kernel.wasm] [-c key=value]... [--conf file]
//		[--root image.tar[.gz]] [--service cpu|terminal] [--key secret]
//
// --root serves the image's tree over 9P behind #Z (host/rootimage.mjs)
// and boots the stock way onto it: nobootprompt=host, user=glenda,
// service=terminal unless --service says cpu.  A cpu server gets an
// nvram (#Z/nvram, nvram=#Z/nvram) whose key derives from --key, or from
// a random secret.  -c lines come after these and win.
//
// --jit runs user code with kwemu's JIT (build/9back-jit.wasm).
// Ctrl-] quits.  When the kernel reboots (reboot, fshalt -r) the CLI
// boots it again with the same tree and nvram; the exit status is the
// kernel's (0 halt, 1 panic, trap or quit).

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { boot } from "./kernel.mjs";
import { loadRootImage, machineNvram, bootConf, checkBootConf } from "./rootimage.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const QUIT = 0x1d; // Ctrl-]

function usage() {
	process.stderr.write("usage: node host/cli.mjs [--jit] [-w kernel.wasm] [-c key=value]... [--conf file] [--root image.tar[.gz]] [--service cpu|terminal] [--key secret]\n");
	process.exit(1);
}

let wasmPath = null;
let jit = false;
const conf = [];
let rootPath = null;
let service = "terminal";
let key = null;
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
	const a = args[i];
	if (a === "--jit") jit = true;
	else if (a === "-w" && i + 1 < args.length) wasmPath = args[++i];
	else if (a === "-c" && i + 1 < args.length) conf.push(args[++i]);
	else if (a === "--conf" && i + 1 < args.length) conf.push(fs.readFileSync(args[++i], "utf8").trimEnd());
	else if (a === "--root" && i + 1 < args.length) rootPath = args[++i];
	else if (a === "--service" && i + 1 < args.length && /^(cpu|terminal)$/.test(args[i + 1])) service = args[++i];
	else if (a === "--key" && i + 1 < args.length) key = args[++i];
	else usage();
}
wasmPath ??= path.join(ROOT, "build", jit ? "9back-jit.wasm" : "9back.wasm");

let bytes;
try {
	bytes = fs.readFileSync(wasmPath);
} catch (e) {
	process.stderr.write(`cli: ${wasmPath}: ${e.message} (run node tools/build.mjs)\n`);
	process.exit(1);
}

let rootfs, nvram;
/** later lines win: our defaults first */
const lines = [];
if (rootPath !== null) {
	try {
		rootfs = (await loadRootImage(new Uint8Array(fs.readFileSync(rootPath)))).fs;
	} catch (e) {
		process.stderr.write(`cli: ${rootPath}: ${e.message}\n`);
		process.exit(1);
	}
	if (service === "cpu" || key !== null) nvram = machineNvram({ key: key ?? undefined });
	lines.push(...bootConf({ service, nvram: !!nvram }));
}
lines.push(...conf);
if (!lines.some((l) => /^console=/m.test(l))) lines.unshift("console=0");
/** the conf as the kernel reads it: one value per key, the last one given */
const confText = [...new Map(lines.join("\n").split("\n").filter(Boolean).map((l) => [l.split("=")[0], l])).values()].join("\n") + "\n";

try {
	checkBootConf(confText, nvram);
} catch (e) {
	process.stderr.write(`cli: ${e.message} (--service cpu --root image makes one)
`);
	process.exit(1);
}

const tty = process.stdin.isTTY;
/** in raw mode the terminal needs CR LF; the uart sends LF alone */
const tocrlf = (b) => Buffer.from(Buffer.from(b).toString("latin1").replace(/\r?\n/g, "\r\n"), "latin1");
/** @type {import("./kernel.mjs").Kernel} */
let k;
/** input that came before the kernel was booted (piped stdin arrives at once) */
const early = [];
const input = (b) => (k ? k.input(b) : early.push(Buffer.from(b)));
if (tty) process.stdin.setRawMode(true);
process.stdin.on("data", (d) => {
	const i = d.indexOf(QUIT);
	if (i >= 0) {
		if (i > 0) input(d.subarray(0, i));
		if (k) k.stop();
		else process.exit(1);
		return;
	}
	input(d);
});
/* end of piped input is not the end of the machine: it runs until it halts */
process.stdin.on("end", () => {});
/* the kernel idles on promises alone: keep Node's event loop alive meanwhile */
const alive = setInterval(() => {}, 1 << 30);

let r;
for (;;) {
	try {
		k = await boot({
			wasm: bytes,
			fs: rootfs,
			nvram,
			conf: confText,
			jit,
			onConsole: (b) => process.stdout.write(tty ? tocrlf(b) : b),
		});
	} catch (e) {
		process.stderr.write(`cli: ${e.message}\n`);
		process.exit(1);
	}
	for (const b of early.splice(0)) k.input(b);
	r = await k.exited;
	if (r.reason !== "reboot") break;
	process.stderr.write("\ncli: kernel reboot\n");
}
clearInterval(alive);
if (tty) process.stdin.setRawMode(false);
process.stdin.pause();
if (r.reason === "stopped") process.stderr.write("\ncli: quit\n");
else if (r.reason === "trap") process.stderr.write(`\ncli: kernel trapped: ${r.message}\n`);
else if (r.reason === "panic") process.stderr.write(`\ncli: kernel panic: ${r.message}\n`);
else process.stderr.write(`\ncli: kernel ${r.reason}\n`);
process.exit(r.code);
