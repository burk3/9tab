#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Boot 9tab under Node with the terminal as its console.
//
//	node host/cli.mjs [--jit] [-w kernel.wasm] [-c key=value]... [--conf file]
//		[--root image.tar[.gz]] [--state dir] [--service cpu|terminal] [--key secret]
//	node host/cli.mjs --hub http://host:port --grid id --key joinkey --role first|cpu|term [--name sysname] [--root image] [--state dir] [--no-jit]
//
// --root serves the image's tree over 9P behind #Z (host/rootimage.mjs)
// with the files of its manifest (root.files.txt beside root.tar.gz),
// read from rootfiles/ beside it on first use (host/rootdisk.mjs),
// and boots the stock way onto it: nobootprompt=host, user=glenda,
// service=terminal unless --service says cpu.  A cpu server gets an
// nvram (#Z/nvram, nvram=#Z/nvram) whose key derives from --key, or from
// a random secret.  -c lines come after these and win.
//
// --state dir keeps the root tree's changes in a directory
// (host/statedir.mjs; host/rootstate.mjs: what differs from the image),
// for --root and for a --hub first node: the next start on the same
// directory, with the same or a rebuilt image, has every file written
// before.  Changes are saved about a second after they are made and when
// the kernel halts, reboots or is quit; a kill loses at most that second.
// A --hub first node keeps its MAC there too (meta.json), so its grid's
// joiners find it again.
//
// --hub runs one node of a grid (host/node.mjs, AGENTS.md "Grid and join")
// over the hub server: the first node (with --root, default
// build/root.tar.gz) serves the grid; cpu and term nodes boot from it.
//
// -w boots another kernel module, of either kind (the lowered
// build/9tab*.wasm or the linker's wasm64 build/9tab64*.wasm; the host
// tells them apart by the module, host/jit.mjs moduleIsMemory64), also
// with --hub.
//
// --jit runs user code with kwemu's JIT (build/9tab-jit.wasm). A --hub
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
import { diskFiles } from "./rootdisk.mjs";
import { manifestName } from "./rootfiles.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const QUIT = 0x1d; // Ctrl-]

function usage() {
	process.stderr.write("usage: node host/cli.mjs [--jit] [-w kernel.wasm] [-c key=value]... [--conf file] [--root image.tar[.gz]] [--state dir] [--service cpu|terminal] [--key secret]\n       node host/cli.mjs --hub url --grid id --key joinkey --role first|cpu|term [--name sysname] [--root image] [--state dir] [--no-jit]\n");
	process.exit(1);
}

let wasmPath = null;
/** --jit / --no-jit, when given */
let jitArg = null;
const conf = [];
let rootPath = null;
let statePath = null;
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
	else if (a === "--state" && i + 1 < args.length) statePath = args[++i];
	else if (a === "--service" && i + 1 < args.length && /^(cpu|terminal)$/.test(args[i + 1])) service = args[++i];
	else if (a === "--key" && i + 1 < args.length) key = args[++i];
	else if (a === "--hub" && i + 1 < args.length) gridOpts.hub = args[++i];
	else if (a === "--grid" && i + 1 < args.length) gridOpts.grid = args[++i];
	else if (a === "--role" && i + 1 < args.length && /^(first|cpu|term)$/.test(args[i + 1])) gridOpts.role = args[++i];
	else if (a === "--name" && i + 1 < args.length) gridOpts.name = args[++i];
	else usage();
}
/** @param {boolean} jit */
const kernelPath = (jit) => path.join(ROOT, "build", jit ? "9tab-jit.wasm" : "9tab.wasm");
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
if (statePath !== null && rootPath === null) {
	process.stderr.write("cli: --state needs --root (or --hub ... --role first)\n");
	process.exit(1);
}

const jit = jitArg === true;
wasmPath ??= kernelPath(jit);
const bytes = readKernel(wasmPath);

let rootfs, nvram;
/** @type {import("./rootstate.mjs").PersistentTree | null} */
let persist = null;
const tty = process.stdin.isTTY;
/** in raw mode the terminal needs CR LF; the uart sends LF alone */
const tocrlf = (b) => Buffer.from(Buffer.from(b).toString("latin1").replace(/\r?\n/g, "\r\n"), "latin1");
/** @param {Uint8Array} b */
const toConsole = (b) => process.stdout.write(tty ? tocrlf(b) : b);
/** later lines win: our defaults first */
const lines = [];
if (rootPath !== null) {
	try {
		const files = diskFiles(rootPath);
		if (!files) process.stderr.write(`cli: no ${manifestName(path.basename(rootPath))} beside ${rootPath}: only the image's files are here\n`);
		const img = await loadRootImage(new Uint8Array(fs.readFileSync(rootPath)), { files: files ?? undefined });
		rootfs = img.fs;
		if (statePath !== null) {
			const { openState } = await import("./rootstate.mjs");
			const { DirStore } = await import("./statedir.mjs");
			persist = await openState(img.tree, new DirStore(statePath), {
				onLine: (l) => toConsole(Buffer.from(`\n${l}\n`)),
			});
			flushOnSignals(() => persist?.flush());
		}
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
			onConsole: toConsole,
		});
	} catch (e) {
		process.stderr.write(`cli: ${e.message}\n`);
		process.exit(1);
	}
	for (const b of early.splice(0)) k.input(b);
	r = await k.exited;
	await persist?.flush();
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
 * SIGINT, SIGTERM, SIGHUP: save what is not saved yet, then go.
 * @param {() => Promise<void> | undefined} flush
 */
function flushOnSignals(flush) {
	for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) {
		try {
			process.on(sig, async () => {
				await flush();
				process.exit(1);
			});
		} catch { /* not on this platform */ }
	}
}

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
	/** --state: the first node's tree keeps its changes there, and the node its MAC */
	let store, mac;
	if (statePath !== null) {
		if (role !== "first") {
			process.stderr.write("cli: --state is for the first node (--role first)\n");
			process.exit(1);
		}
		const { DirStore } = await import("./statedir.mjs");
		const { randomMac, macToString, parseMac } = await import("./ether.mjs");
		store = new DirStore(statePath);
		const meta = store.readMeta();
		if (meta && meta.grid !== gridOpts.grid) {
			process.stderr.write(`cli: ${statePath} holds the files of another grid (${String(meta.grid).slice(0, 8)}...)\n`);
			process.exit(1);
		}
		mac = parseMac(meta?.mac) ?? randomMac();
		if (!meta || meta.mac !== macToString(mac) || meta.name !== name)
			await store.writeMeta({ grid: gridOpts.grid, name, mac: macToString(mac) });
	}
	const port = openEther({ transport: "ws", url: gridOpts.hub, grid: gridOpts.grid, mac, hello: { name, role, device: { platform: "Node" } } });
	port.onrefused = (why) => process.stderr.write(`\ncli: the hub server refused this node: ${why}\n`);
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
		const image = rootPath ?? path.join(ROOT, "build", "root.tar.gz");
		node = await runNode({
			wasm: kernel.wasm, jit: kernel.jit, interpreter: async () => readKernel(kernelPath(false)),
			role, name, grid: gridOpts.grid, key, port, state: store,
			root: role === "first" ? new Uint8Array(fs.readFileSync(image)) : undefined,
			rootFiles: role === "first" ? diskFiles(image) ?? { missing: `there is no ${manifestName(path.basename(image))} beside ${image}` } : undefined,
			device: { platform: "Node" },
			onConsole: (b) => process.stdout.write(tty ? tocrlf(b) : b),
			onState: (s, why) => { if (s === "rebooting") process.stderr.write(why === "host" ? "\ncli: booting again\n" : "\ncli: kernel reboot\n"); },
			onAddress: (ip) => process.stderr.write(`\ncli: ${name} is ${ip}\n`),
		});
	} catch (e) {
		process.stderr.write(`cli: ${e.message}\n`);
		process.exit(1);
	}
	flushOnSignals(() => node.flush());
	const r = await node.done;
	clearInterval(alive);
	port.close();
	if (tty) process.stdin.setRawMode(false);
	process.stderr.write(`\ncli: kernel ${r.reason}${r.message ? ": " + r.message : ""}\n`);
	process.exit(r.code);
}
