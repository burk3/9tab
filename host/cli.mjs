#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Boot 9back under Node with the terminal as its console.
//
//	node host/cli.mjs [--jit] [-w kernel.wasm] [-c key=value]... [--conf file]
//		[--root image.tar[.gz]] [--service cpu|terminal] [--key secret]
//	node host/cli.mjs --hub http://host:port --grid id --key joinkey --role first|cpu|term [--name sysname] [--root image] [--no-jit]
//
// --root serves the image's tree over 9P behind #Z (host/rootimage.mjs)
// and boots the stock way onto it: nobootprompt=host, user=glenda,
// service=terminal unless --service says cpu.  A cpu server gets an
// nvram (#Z/nvram, nvram=#Z/nvram) whose key derives from --key, or from
// a random secret.  -c lines come after these and win.
//
// --hub runs one node of a grid (host/node.mjs, AGENTS.md "Grid and join")
// over the hub server: the first node (with --root, default
// build/root.tar.gz) serves the grid; cpu and term nodes boot from it.
//
// --jit runs user code with kwemu's JIT (build/9back-jit.wasm). A --hub
// node does by default (host/node.mjs chooseKernel: the interpreter kernel
// when the JIT cannot run here, with a line on stderr); --no-jit turns it
// off.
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
	process.stderr.write("usage: node host/cli.mjs [--jit] [-w kernel.wasm] [-c key=value]... [--conf file] [--root image.tar[.gz]] [--service cpu|terminal] [--key secret]\n       node host/cli.mjs --hub url --grid id --key joinkey --role first|cpu|term [--name sysname] [--root image] [--no-jit]\n");
	process.exit(1);
}

let wasmPath = null;
/** --jit / --no-jit, when given */
let jitArg = null;
const conf = [];
let rootPath = null;
let service = "terminal";
let key = null;
/** @type {{ hub?: string, grid?: string, role?: string, name?: string }} */
const gridOpts = {};
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
	const a = args[i];
	if (a === "--jit") jitArg = true;
	else if (a === "--no-jit") jitArg = false;
	else if (a === "-w" && i + 1 < args.length) wasmPath = args[++i];
	else if (a === "-c" && i + 1 < args.length) conf.push(args[++i]);
	else if (a === "--conf" && i + 1 < args.length) conf.push(fs.readFileSync(args[++i], "utf8").trimEnd());
	else if (a === "--root" && i + 1 < args.length) rootPath = args[++i];
	else if (a === "--service" && i + 1 < args.length && /^(cpu|terminal)$/.test(args[i + 1])) service = args[++i];
	else if (a === "--key" && i + 1 < args.length) key = args[++i];
	else if (a === "--hub" && i + 1 < args.length) gridOpts.hub = args[++i];
	else if (a === "--grid" && i + 1 < args.length) gridOpts.grid = args[++i];
	else if (a === "--role" && i + 1 < args.length && /^(first|cpu|term)$/.test(args[i + 1])) gridOpts.role = args[++i];
	else if (a === "--name" && i + 1 < args.length) gridOpts.name = args[++i];
	else usage();
}
/** @param {boolean} jit */
const kernelPath = (jit) => path.join(ROOT, "build", jit ? "9back-jit.wasm" : "9back.wasm");
/** @param {string} p */
function readKernel(p) {
	try {
		return fs.readFileSync(p);
	} catch (e) {
		process.stderr.write(`cli: ${p}: ${e.message} (run node tools/build.mjs)\n`);
		process.exit(1);
	}
}

if (gridOpts.hub !== undefined) await gridNode();

const jit = jitArg === true;
wasmPath ??= kernelPath(jit);
const bytes = readKernel(wasmPath);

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

/**
 * --hub: one node of a grid over the hub server's WebSocket switch
 * (host/node.mjs, as a tab runs it).  The first node needs --root.
 */
async function gridNode() {
	const { runNode } = await import("./node.mjs");
	const { openEther } = await import("./ether.mjs");
	const { defaultName } = await import("./gridconf.mjs");
	const role = gridOpts.role ?? "term";
	const name = gridOpts.name ?? defaultName(role);
	if (!gridOpts.grid || !key) {
		process.stderr.write("cli: --hub needs --grid and --key\n");
		process.exit(1);
	}
	const port = openEther({ transport: "ws", url: gridOpts.hub, grid: gridOpts.grid, hello: { name, role, device: { platform: "Node" } } });
	const tty = process.stdin.isTTY;
	const tocrlf = (b) => Buffer.from(Buffer.from(b).toString("latin1").replace(/\r?\n/g, "\r\n"), "latin1");
	/** @type {any} */
	let node = null;
	const early = [];
	if (tty) process.stdin.setRawMode(true);
	process.stdin.on("data", (d) => {
		const i = d.indexOf(QUIT);
		if (i >= 0) {
			node?.stop();
			if (!node) process.exit(1);
			return;
		}
		if (node?.kernel) node.input(d);
		else early.push(Buffer.from(d));
	});
	process.stdin.on("end", () => {});
	const alive = setInterval(() => {
		if (node?.kernel) for (const b of early.splice(0)) node.input(b);
	}, 200);
	try {
		const { chooseKernel } = await import("./node.mjs");
		const kernel = wasmPath !== null ? { wasm: readKernel(wasmPath), jit: jitArg ?? undefined }
			: await chooseKernel({
				jit: jitArg !== false,
				load: async (j) => readKernel(kernelPath(j)),
				log: (l) => process.stderr.write(`cli: ${l}\n`),
			});
		process.stderr.write(`cli: ${kernel.jit === false ? "interpreter" : "JIT"} kernel\n`);
		node = await runNode({
			wasm: kernel.wasm, jit: kernel.jit, interpreter: async () => readKernel(kernelPath(false)),
			role, name, grid: gridOpts.grid, key, port,
			root: role === "first" ? new Uint8Array(fs.readFileSync(rootPath ?? path.join(ROOT, "build", "root.tar.gz"))) : undefined,
			device: { platform: "Node" },
			onConsole: (b) => process.stdout.write(tty ? tocrlf(b) : b),
			onState: (s, why) => { if (s === "rebooting") process.stderr.write(why === "host" ? "\ncli: booting again\n" : "\ncli: kernel reboot\n"); },
			onAddress: (ip) => process.stderr.write(`\ncli: ${name} is ${ip}\n`),
		});
	} catch (e) {
		process.stderr.write(`cli: ${e.message}\n`);
		process.exit(1);
	}
	const r = await node.done;
	clearInterval(alive);
	port.close();
	if (tty) process.stdin.setRawMode(false);
	process.stderr.write(`\ncli: kernel ${r.reason}${r.message ? ": " + r.message : ""}\n`);
	process.exit(r.code);
}
