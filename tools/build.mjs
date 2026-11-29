// SPDX-License-Identifier: MIT
// Build build/9tab.wasm: the 9front kernel (sys/), its libc/libsec
// subset and the wasm architecture, compiled with `zig cc` for
// wasm64-freestanding and linked with zig's wasm-ld (build/9tab64.wasm,
// build/9tab64-jit.wasm), then lowered to a 32-bit memory and table with
// Binaryen's wasm-opt (build/9tab.wasm, build/9tab-jit.wasm; WASM_OPT,
// tools/getbinaryen.mjs findWasmOpt).
//
//	node tools/build.mjs [-v] [-j N] [clean]
//
// CFLAGS in the environment adds compiler flags.  SJLJFIX (escape, all,
// optnone, none; NOSJLJFIX=1 is none) picks the treatment of functions
// that call setjmp (tools/sjlj.mjs).
//
// Objects are rebuilt when the source, a header it included (from the
// compiler's dependency file) or the command line changed.

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { seedget } from "./seedget.mjs";
import { buildPaq } from "./mkpaqfs.mjs";
import { loadRootSource, OVERLAY } from "./rootsrc.mjs";
import { seedPath } from "./mkseedroot.mjs";
import crypto from "node:crypto";
import { MEMSIZE, BOOTSTACK, cflags, findZig, irSteps } from "./cflags.mjs";
import { findWasmOpt, HOWTO } from "./getbinaryen.mjs";
import { sjljMode, sjljTransform, checkWaserror } from "./sjlj.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BUILD = path.join(ROOT, "build");
const OBJ = path.join(BUILD, "obj");
const GEN = path.join(BUILD, "gen");
/** What wasm-ld links (wasm64: memory64, table64): build inputs. */
const LINK = path.join(BUILD, "9tab64.wasm");
const LINKJIT = path.join(BUILD, "9tab64-jit.wasm");
/** The same lowered to a 32-bit memory and table (lower()): what is served and booted. */
const OUT = path.join(BUILD, "9tab.wasm");
const OUTJIT = path.join(BUILD, "9tab-jit.wasm");

/** The kernel configuration (9front conf syntax). */
const CONF = "9tab";
const ARCH = "sys/src/9/wasm";
const PORT = "sys/src/9/port";
const IP = "sys/src/9/ip";

const args = process.argv.slice(2);
const verbose = args.includes("-v");
let jobs = os.availableParallelism ? os.availableParallelism() : os.cpus().length;
if (args.includes("-j")) jobs = Number(args[args.indexOf("-j") + 1]) || jobs;

const ZIG = findZig(ROOT);
// the flags of every C compile, then the environment's CFLAGS
const CFLAGS = cflags();
/** the treatment of functions that call setjmp (tools/sjlj.mjs) */
const SJLJ = sjljMode();
const SJLJKEY = `sjlj=${SJLJ} ${crypto.createHash("sha256").update(fs.readFileSync(path.join(ROOT, "tools", "sjlj.mjs"))).digest("hex").slice(0, 16)}`;

const KINC = ["-I", ARCH, "-I", "wasm/include", "-I", "sys/include", "-I", path.relative(ROOT, GEN), "-I", "emu/include"];
const LINC = ["-I", "wasm/include", "-I", "sys/include"];

const LIBC = {
	port: "abs atol charstod cistrcmp cistrncmp cleanname ctype encodefmt frexp getfields lnrand lrand memccpy memchr memcmp memmove memset nan nrand pool pow10 qsort quote rand rune runestrlen strcat strchr strcmp strcpy strecpy strlen strncat strncmp strncpy strrchr strstr strtod strtol strtoll strtoul strtoull needsrcquote tokenize u16 u32 u64 utfecpy utflen utfnlen utfrune utfrrune",
	fmt: "dofmt errfmt fltfmt fmt fmtprint fmtquote fmtrune fmtstr fmtvprint seprint smprint snprint sprint vseprint vsmprint vsnprint",
	"9sys": "convD2M convM2D convM2S convS2M fcallfmt",
};
const LIBIP = "classmask eipfmt ipaux parseether parseip ptclbsum";
const LIBSEC = "chacha chachablock sha2_128 sha2_64 sha2block128 sha2block64" +
	" aes aesCBC aes_gcm des des3CBC rc4 md5 md5block sha1 sha1block hmac poly1305 ccpoly tsmemcmp prng desmodes aesni";
// the libsec closure of devtls and devcap also needs these libc members
LIBC.port += " toupper";
LIBC["9sys"] += " abort";
// graphics (devdraw, wasm/screen.c): the kernel's libmemlayer, libmemdraw and libdraw subset
const LIBMEMLAYER = "draw lalloc layerop ldelete lhide line load lorigin lsetrefresh ltofront ltorear unload warp";
const LIBMEMDRAW = "alloc arc cload cmap cread defont draw ellipse fillpoly line load poly string subfont unload warp";
const LIBDRAW = "arith badrect bytesperline chan defont icossin icossin2 rectclip rgb fmt drawrepl";
LIBC.port += " strdup";

/** Parse the conf file: sections dev, link, ip, misc, port (9front mkdevc syntax). */
function readconf() {
	const text = fs.readFileSync(path.join(ROOT, ARCH, CONF), "utf8");
	const conf = { dev: [], link: [], ip: [], misc: [], port: [], bootdir: [] };
	let sect = null;
	for (const line of text.split("\n")) {
		if (/^\s*$/.test(line) || /^#/.test(line)) continue;
		if (/^\S/.test(line)) { sect = line.trim() in conf ? line.trim() : null; continue; }
		if (!sect) continue;
		if (sect === "port") { conf.port.push(line.trim()); continue; }
		conf[sect].push(line.trim().split(/\s+/));
	}
	return conf;
}

function srcfor(name) {
	for (const d of [ARCH, PORT, IP]) {
		const f = `${d}/${name}.c`;
		if (fs.existsSync(path.join(ROOT, f))) return f;
	}
	throw new Error(`conf: no source for ${name}`);
}

/** Generate build/gen/conf.c (the tables mkdevc writes) and the kernel source list. */
function genconf() {
	const conf = readconf();
	const files = new Set();
	let c = `/* generated by tools/build.mjs from ${ARCH}/${CONF} */\n` +
		`#include "u.h"\n#include "../port/lib.h"\n#include "mem.h"\n#include "dat.h"\n#include "fns.h"\n#include "io.h"\n#include "../port/error.h"\n\n`;
	for (const [d, ...extra] of conf.dev) {
		files.add(srcfor("dev" + d));
		for (const e of extra) files.add(srcfor(e));
	}
	for (const [d] of conf.dev) c += `extern Dev ${d}devtab;\n`;
	c += "Dev* devtab[]={\n" + conf.dev.map(([d]) => `\t&${d}devtab,\n`).join("") + "\tnil,\n};\n\n";
	for (const [l, ...extra] of conf.link) {
		files.add(srcfor(l));
		for (const e of extra) files.add(srcfor(e));
		c += `extern void ${l}link(void);\n`;
	}
	c += genbootdir(conf.bootdir);
	c += "void links(void){\n\tbootlinks();\n" + conf.link.map(([l]) => `\t${l}link();\n`).join("") + "}\n\n";
	const physuart = [];
	const sdifc = [];
	for (const [m, ...extra] of conf.misc) {
		files.add(srcfor(m));
		for (const e of extra) files.add(srcfor(e));
		if (m.startsWith("uart")) physuart.push(m.slice(4) + "physuart");
		if (m.startsWith("sd") && m !== "sdscsi") sdifc.push(m.slice(2) + "ifc");
	}
	c += "void ramdiskinit(void)\n{\n}\n\n";
	if (conf.ip.length) {
		c += `#include "../ip/ip.h"\n`;
		for (const [p, ...extra] of conf.ip) {
			files.add(srcfor(p));
			for (const e of extra) files.add(srcfor(e));
			c += `extern void ${p}init(Fs*);\n`;
		}
		c += "void (*ipprotoinit[])(Fs*) = {\n" + conf.ip.map(([p]) => `\t${p}init,\n`).join("") + "\tnil,\n};\n\n";
	}
	if (conf.dev.some(([d]) => d === "uart")) {
		for (const p of physuart) c += `extern PhysUart ${p};\n`;
		c += "PhysUart* physuart[] = {\n" + physuart.map((p) => `\t&${p},\n`).join("") + "\tnil,\n};\n\n";
	}
	// mkdevc: the sd interfaces of misc (sdX -> sdXifc); none means #S with no disks
	if (conf.dev.some(([d]) => d === "sd")) {
		c += `#include "../port/sd.h"\n`;
		for (const p of sdifc) c += `extern SDifc ${p};\n`;
		c += "SDifc* sdifc[] = {\n" + sdifc.map((p) => `\t&${p},\n`).join("") + "\tnil,\n};\n\n";
	}
	c += conf.port.join("\n") + "\n\n";
	c += "void dtracytick(Ureg*)\n{\n}\n\n";
	const cf = fs.readFileSync(path.join(ROOT, ARCH, CONF));
	c += "uchar configfile[]={\n" + [...cf].map((b) => `0x${b.toString(16).padStart(2, "0")},`).join("").replace(/(.{80})/g, "$1\n") + "\n0,\n};\n\n";
	// kerndate is the conf file's date, so that conf.c only changes when it does
	c += `char* conffile = "${CONF}";\nulong kerndate = ${Math.floor(fs.statSync(path.join(ROOT, ARCH, CONF)).mtimeMs / 1000)};\n`;
	writeIfChanged(path.join(GEN, "conf.c"), c);
	return [...files];
}

/**
 * #/boot: the conf file's bootdir section (host file, then its name in
 * #/boot), as 9front's $CONF.rootc.  The contents are linked into the
 * kernel image with .incbin (build/gen/bootfs.S); bootlinks() adds
 * them to devroot.  A "seed:/path" is a path in the userland seed tar;
 * "dir/*" is every file in dir without a dot in its name.
 * @param {string[][]} lines
 * @returns {string} C for conf.c
 */
function genbootdir(lines) {
	// "dir/*": every file in dir whose name has no dot
	lines = lines.flatMap(([src, name]) => {
		if (!src.endsWith("/*")) return [[src, name]];
		const dir = src.slice(0, -2);
		return fs.readdirSync(path.join(ROOT, dir)).filter((n) => !n.includes(".")).sort().map((n) => [`${dir}/${n}`]);
	});
	// one pass over the seed tar for all of its files
	const seeds = lines.filter(([src]) => src.startsWith("seed:")).map(([src]) => src.slice(5));
	if (seeds.length) seedget(seeds);
	const files = lines.map(([src, name]) => {
		let host;
		if (src.startsWith("seed:")) [host] = seedget([src.slice(5)]);
		else host = path.join(ROOT, src);
		if (!fs.existsSync(host)) throw new Error(`conf bootdir: no file ${src}`);
		name ??= path.basename(src.replace(/^seed:/, ""));
		host = strip(host, name);
		return { host, name, size: fs.statSync(host).size };
	});
	let S = "/* generated by tools/build.mjs: the files of #/boot */\n";
	let c = "";
	files.forEach((f, i) => {
		// sizes and dates in the comment make a changed file a changed .S
		const st = fs.statSync(f.host);
		S += `/* ${f.name} ${f.size} ${Math.floor(st.mtimeMs)} */\n`;
		S += `\t.section .rodata.bootfile${i},"",@\n\t.globl bootfile${i}\n\t.p2align 3\nbootfile${i}:\n\t.incbin "${f.host.replace(/\\/g, "/")}"\n\t.size bootfile${i}, ${f.size}\n\n`;
		c += `extern uchar bootfile${i}[];\n`;
	});
	writeIfChanged(path.join(GEN, "bootfs.S"), S);
	c += "void bootlinks(void){\n" + files.map((f, i) => `\taddbootfile("${f.name}", bootfile${i}, ${f.size});\n`).join("") + "}\n\n";
	return c;
}

/**
 * A Plan 9 a.out without its symbol table and pc/sp tables, as 9front's
 * mkrootall strips the executables of #/boot: build/gen/boot/NAME, or
 * the file itself when it is not an a.out.
 * @param {string} host @param {string} name @returns {string}
 */
function strip(host, name) {
	const b = fs.readFileSync(host);
	if (b.length < 40) return host;
	const magic = b.readUInt32BE(0);
	const HDR = 0x8000;
	const x = magic & ~(0x80000000 | HDR);
	let aout = false;
	for (let k = 8; k <= 28; k++) if (x === 4 * k * k + 7) aout = true;
	if (!aout) return host;
	const hdr = magic & HDR ? 40 : 32;
	const keep = hdr + b.readUInt32BE(4) + b.readUInt32BE(8);
	if (keep > b.length) return host;
	const out = Buffer.from(b.subarray(0, keep));
	out.writeUInt32BE(0, 16);	/* syms */
	out.writeUInt32BE(0, 24);	/* spsz */
	out.writeUInt32BE(0, 28);	/* pcsz */
	const dst = path.join(GEN, "boot", name);
	fs.mkdirSync(path.dirname(dst), { recursive: true });
	if (!fs.existsSync(dst) || !fs.readFileSync(dst).equals(out)) fs.writeFileSync(dst, out);
	return dst;
}

/**
 * build/bootfs.paq, as 9front's bootmkfile makes $CONF.bootfs.paq
 * (disk/mkfs -s / then mkpaqfs -9 -b 65536): sys/src/9/boot's protos over
 * the system root (the seed with root/ applied, tools/rootsrc.mjs), by
 * tools/mkpaqfs.mjs.  Rebuilt when a proto, a file in sys/src/9/boot,
 * the overlay, the seed or the tools change.  bootfs.proto is the
 * generic one; disk.proto too, so the local method (local.rc,
 * diskparts, the disk file servers) is there as on 9front's arm64 qemu
 * kernel; devusb.proto is left out, as bootmkfile does without devusb.
 */
const BOOTFS = path.join(BUILD, "bootfs.paq");
const BOOTPROTOS = ["sys/src/9/boot/bootfs.proto", "sys/src/9/boot/disk.proto"];
function buildbootfs() {
	const seed = seedPath();
	const inputs = [seed, "tools/mkpaqfs.mjs", "tools/rootsrc.mjs"].map((f) => path.resolve(ROOT, f));
	const walk = (d) => fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]) : [];
	inputs.push(...walk(path.join(ROOT, "sys/src/9/boot")), ...walk(OVERLAY));
	const key = inputs.sort().map((f) => { const st = fs.statSync(f); return `${path.relative(ROOT, f)} ${st.size} ${st.mtimeMs}`; }).join("\n");
	const keyfile = BOOTFS + ".key";
	if (fs.existsSync(BOOTFS) && fs.existsSync(keyfile) && fs.readFileSync(keyfile, "utf8") === key) return false;
	const { src } = loadRootSource({ seed });
	const img = buildPaq(BOOTPROTOS.map((p) => path.join(ROOT, p)), { src, dir: path.join(ROOT, ARCH), level: 9, blocksize: 65536, name: "bootfs" });
	fs.writeFileSync(BOOTFS, img);
	fs.writeFileSync(keyfile, key);
	console.log(`build: ${path.relative(ROOT, BOOTFS)} ${img.length} bytes`);
	return true;
}

/** errstr.h from port/error.h (mkerrstr). */
function generrstr() {
	const src = fs.readFileSync(path.join(ROOT, PORT, "error.h"), "utf8");
	const out = src.split("\n").map((l) => l.replace(/extern /, "").replace(/;.*\/\* (.*) \*\//, ' = "$1";')).join("\n");
	writeIfChanged(path.join(GEN, "errstr.h"), out);
}

/** systab.h from libc/9syscall/sys.h (mksystab). */
function gensystab() {
	const src = fs.readFileSync(path.join(ROOT, "sys/src/libc/9syscall/sys.h"), "utf8");
	const defs = [...src.matchAll(/#define[ \t]*([A-Z0-9_]+)[ \t]+(\d+)/g)].map((m) => m[1]);
	const fn = (n) => n === "SYSR1" ? "sysr1" : /^_X[0-9]*$/.test(n) || n.startsWith("SYS_X") ? "sysdeath" : "sys" + n.toLowerCase();
	let o = `#include "../../libc/9syscall/sys.h"\n\ntypedef uintptr Syscall(Uarg*);\n\n`;
	for (const n of defs) o += `Syscall ${fn(n)};\n`;
	o += "Syscall\tsysdeath;\n\nSyscall *systab[]={\n";
	for (const n of defs) o += `\t[${n}]\t${fn(n)},\n`;
	o += "};\n\nchar *sysctab[]={\n";
	for (const n of defs) {
		let s = n === "SYSR1" ? "Running" : n.replace(/^_/, "");
		s = s[0] + s.slice(1).toLowerCase();
		if (s === "Rendezvous") s = "Rendez";
		o += `\t[${n}]\t"${s}",\n`;
	}
	o += "};\n\nint nsyscall = (sizeof systab/sizeof systab[0]);\n";
	writeIfChanged(path.join(GEN, "systab.h"), o);
}

function writeIfChanged(file, text) {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	if (fs.existsSync(file) && fs.readFileSync(file, "utf8") === text) return;
	fs.writeFileSync(file, text);
}

function mtime(f) {
	try { return fs.statSync(f).mtimeMs; } catch { return -1; }
}

/** Parse a make-style dependency file into a list of paths. */
function deps(dfile) {
	let t;
	try { t = fs.readFileSync(dfile, "utf8"); } catch { return null; }
	t = t.replace(/\\\r?\n/g, " ");
	const i = t.indexOf(": ");
	if (i < 0) return null;
	const out = [];
	for (const m of t.slice(i + 2).matchAll(/((?:\\ |[^\s])+)/g)) out.push(m[1].replace(/\\ /g, " "));
	return out;
}

/** @typedef {{src: string, obj: string, argv: string[]}} Job */

function stale(job) {
	const cmd = job.obj + ".cmd";
	const line = job.key ?? job.argv.join("\0");
	let old = "";
	try { old = fs.readFileSync(cmd, "utf8"); } catch {}
	if (old !== line) return true;
	const t = mtime(job.obj);
	if (t < 0) return true;
	const d = deps(job.obj + ".d");
	if (!d) return true;
	for (const f of d) {
		const m = mtime(path.resolve(ROOT, f));
		if (m < 0 || m > t) return true;
	}
	return false;
}

function run(argv) {
	return new Promise((resolve) => {
		const p = spawn(ZIG, argv, { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] });
		let out = "";
		p.stdout.on("data", (d) => (out += d));
		p.stderr.on("data", (d) => (out += d));
		p.on("error", (e) => resolve({ code: -1, out: `cannot run ${ZIG}: ${e.message}\n` }));
		p.on("close", (code) => resolve({ code, out }));
	});
}

function objname(src, group) {
	const base = src.replace(/^sys\/src\//, "").replace(/[\\/]/g, "_").replace(/\.[cS]$/, "");
	return path.join(OBJ, group, base + ".o");
}

/**
 * waserror() is setjmp (decision 4).  A kernel C file is compiled in two
 * steps, its unoptimised IR and then the IR, with tools/sjlj.mjs in
 * between (SJLJFIX, NOSJLJFIX); it keeps every local or parameter that a
 * handler could otherwise see stale in memory, or compiles the function
 * unoptimised.  Its per-function report is OBJ.sjlj.json.  The source
 * rule that waserror( is only inside function bodies is checked first.
 */
function cjob(src, group, inc, extra = []) {
	const obj = objname(src, group);
	const dep = ["-MD", "-MF", obj + ".d"];
	if (group === "kernel" && src.endsWith(".c") && SJLJ !== "none") {
		checkWaserror(fs.readFileSync(path.join(ROOT, src), "utf8"), src);
		const ll = obj.replace(/\.o$/, ".ll");
		const { front, back } = irSteps([...CFLAGS, ...inc, ...extra], src, ll, obj, dep);
		const steps = async () => {
			let r = await run(front);
			if (r.code !== 0) return r;
			const { ir, funcs } = sjljTransform(fs.readFileSync(ll, "utf8"), SJLJ);
			fs.writeFileSync(ll, ir);
			const r2 = await run(back);
			if (r2.code === 0) fs.writeFileSync(obj + ".sjlj.json", JSON.stringify(funcs));
			return { code: r2.code, out: r.out + r2.out };
		};
		return { src, obj, argv: front, key: [...front, SJLJKEY].join("\0"), steps };
	}
	const argv = ["cc", ...CFLAGS, ...inc, ...extra, ...dep, "-c", src, "-o", obj];
	return { src, obj, argv };
}

/** The tools/sjlj.mjs reports of the kernel objects, summed. */
function sjljsummary(kjobs) {
	if (SJLJ === "none") return "build: SJLJFIX=none: setjmp functions untreated (unsafe)";
	const s = { files: 0, escape: 0, plain: 0, objects: 0, escaped: 0, byaddr: 0, optnone: new Map() };
	for (const j of kjobs) {
		let funcs;
		try { funcs = JSON.parse(fs.readFileSync(j.obj + ".sjlj.json", "utf8")); } catch { continue; }
		if (funcs.length) s.files++;
		for (const f of funcs) {
			if (f.how === "optnone") { s.optnone.set(f.why, (s.optnone.get(f.why) || 0) + 1); continue; }
			if (f.escaped.length) s.escape++; else s.plain++;
			s.objects += f.objects;
			s.escaped += f.escaped.length;
			s.byaddr += f.byaddr ?? 0;
		}
	}
	const off = [...s.optnone].map(([why, n]) => `${n} ${why}`).join(", ");
	return `build: SJLJFIX=${SJLJ}: setjmp functions in ${s.files} files: ${s.escape} optimised with ${s.escaped} of ${s.objects} locals escaped (${s.byaddr} for an address use), ${s.plain} optimised with none escaped, ${[...s.optnone.values()].reduce((a, b) => a + b, 0)} unoptimised${off ? ` (${off})` : ""}`;
}

async function compile(list) {
	const todo = list.filter(stale);
	let failed = 0, done = 0;
	const queue = todo.slice();
	async function worker() {
		while (queue.length) {
			const j = queue.shift();
			fs.mkdirSync(path.dirname(j.obj), { recursive: true });
			if (verbose) console.log(ZIG, j.argv.join(" "));
			const r = j.steps ? await j.steps() : await run(j.argv);
			done++;
			if (r.out) process.stdout.write(`--- ${j.src}\n${r.out}`);
			if (r.code !== 0) {
				failed++;
				try { fs.unlinkSync(j.obj); } catch {}
			} else {
				fs.writeFileSync(j.obj + ".cmd", j.key ?? j.argv.join("\0"));
			}
		}
	}
	await Promise.all(Array.from({ length: Math.min(jobs, todo.length) }, worker));
	return { n: todo.length, failed };
}

async function archive(name, objs) {
	const a = path.join(OBJ, name);
	const t = mtime(a);
	if (t >= 0 && objs.every((o) => mtime(o) <= t)) return a;
	try { fs.unlinkSync(a); } catch {}
	const r = await run(["ar", "rcs", a, ...objs]);
	if (r.code !== 0) throw new Error(`ar ${name}:\n${r.out}`);
	return a;
}

/**
 * kwemu (emu/, Zig): tools/build-emu.mjs owns it (its own stamp and
 * lock make an up-to-date run cheap); we only link build/kwemu.o.
 * @returns {Promise<string>}
 */
function buildemu() {
	return new Promise((resolve, reject) => {
		const p = spawn(process.execPath, [path.join(ROOT, "tools", "build-emu.mjs")], { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] });
		let out = "";
		p.stdout.on("data", (d) => (out += d));
		p.stderr.on("data", (d) => (out += d));
		p.on("close", (code) => {
			const o = path.join(BUILD, "kwemu.o");
			if (code !== 0 || !fs.existsSync(o)) reject(new Error(`tools/build-emu.mjs failed:\n${out}`));
			else resolve(o);
		});
	});
}

async function main() {
	if (args.includes("clean")) {
		// only our outputs: other tools keep theirs in build/ too
		for (const p of [OBJ, GEN, LINK, LINKJIT, OUT, OUTJIT].flatMap((f) => [f, f + ".cmd"])) fs.rmSync(p, { recursive: true, force: true });
		return;
	}
	const t0 = Date.now();
	fs.mkdirSync(GEN, { recursive: true });
	buildbootfs();
	const devfiles = genconf();
	generrstr();
	gensystab();

	const portlist = "alarm alloc allocb auth cache chan dev edf fault mul64fract page parse pgrp portclock print proc qio qlock rdb rebootcmd segment syscallfmt sysfile sysproc taslock tod xalloc userinit random uaccess"
		.split(" ").map((f) => `${PORT}/${f}.c`);
	const archlist = fs.readdirSync(path.join(ROOT, ARCH))
		.filter((f) => /^(main|bootargs|clock|lock|stack|stubs|host|selftest|trap|mmu)\.c$/.test(f))
		.map((f) => `${ARCH}/${f}`);
	const ksrc = [...new Set([...portlist, ...archlist, ...devfiles])];
	const kjobs = ksrc.map((s) => cjob(s, "kernel", KINC));
	kjobs.push(cjob(path.relative(ROOT, path.join(GEN, "conf.c")).replace(/\\/g, "/"), "kernel", KINC));
	kjobs.push(cjob(path.relative(ROOT, path.join(GEN, "bootfs.S")).replace(/\\/g, "/"), "kernel", KINC));
	const rtjobs = fs.readdirSync(path.join(ROOT, "wasm/rt")).filter((f) => /\.[cS]$/.test(f))
		.map((f) => cjob(`wasm/rt/${f}`, "rt", LINC));
	const libcjobs = Object.entries(LIBC).flatMap(([d, l]) => l.split(" ").map((f) =>
		cjob(`sys/src/libc/${d}/${f}.c`, "libc", d === "fmt" ? [...LINC, "-I", "sys/src/libc/fmt"] : LINC)));
	const libipjobs = LIBIP.split(" ").map((f) => cjob(`sys/src/libip/${f}.c`, "libip", LINC));
	const libsecjobs = LIBSEC.split(" ").map((f) => cjob(`sys/src/libsec/port/${f}.c`, "libsec", [...LINC, "-I", "sys/src/libmp/port"]));

	const gfxjobs = (dir, list) => list.split(" ").map((f) => cjob(`sys/src/${dir}/${f}.c`, dir, LINC));
	const libmemlayerjobs = gfxjobs("libmemlayer", LIBMEMLAYER);
	const libmemdrawjobs = gfxjobs("libmemdraw", LIBMEMDRAW);
	const libdrawjobs = gfxjobs("libdraw", LIBDRAW);
	const all = [...kjobs, ...rtjobs, ...libcjobs, ...libsecjobs, ...libipjobs, ...libmemlayerjobs, ...libmemdrawjobs, ...libdrawjobs];
	const r = await compile(all);
	if (r.failed) {
		console.error(`build: ${r.failed} of ${r.n} compiles failed`);
		process.exit(1);
	}
	const libc = await archive("libc.a", libcjobs.map((j) => j.obj));
	const libsec = await archive("libsec.a", libsecjobs.map((j) => j.obj));
	const kwemu = await buildemu();
	const libip = await archive("libip.a", libipjobs.map((j) => j.obj));
	const objs = [...kjobs, ...rtjobs].map((j) => j.obj);
	const libmemlayer = await archive("libmemlayer.a", libmemlayerjobs.map((j) => j.obj));
	const libmemdraw = await archive("libmemdraw.a", libmemdrawjobs.map((j) => j.obj));
	const libdraw = await archive("libdraw.a", libdrawjobs.map((j) => j.obj));
	const libs = [libmemlayer, libmemdraw, libdraw, libip, libsec, libc];
	const wasmOpt = findWasmOpt(ROOT);
	if (!wasmOpt) {
		// never leave a lowered module older than its input under the served names
		for (const [i, o] of [[LINK, OUT], [LINKJIT, OUTJIT]]) if (mtime(o) >= 0 && mtime(i) > mtime(o)) fs.rmSync(o, { force: true });
		console.error(`build: no wasm-opt for the 32-bit lowering of the kernel: ${HOWTO}`);
		process.exit(1);
	}
	const l1 = await link(LINK, [...objs, path.join(BUILD, "kwemu.o"), ...libs], [], r.n > 0);
	// the same kernel with kwemu's JIT tier (boot({ jit: true }), host/jit.mjs)
	const l2 = await link(LINKJIT, [...objs, path.join(BUILD, "kwemu-jit.o"), ...libs], ["--export-table"], r.n > 0);
	const t1 = Date.now();
	const [w1, w2] = await Promise.all([lower(wasmOpt, LINK, OUT), lower(wasmOpt, LINKJIT, OUTJIT)]);
	const lowered = w1 || w2 ? `, lowered in ${((Date.now() - t1) / 1000).toFixed(1)} s` : "";
	if (verbose) console.log(sjljsummary(kjobs));
	const size = (f) => `${path.relative(ROOT, f)} ${fs.statSync(f).size}`;
	console.log(`build: ${r.n} of ${all.length} objects compiled, ${l1 || l2 ? "linked" : "up to date"}${lowered}: ${size(OUT)} bytes (wasm64 ${fs.statSync(LINK).size}), ${size(OUTJIT)} bytes (wasm64 ${fs.statSync(LINKJIT).size}), ${((Date.now() - t0) / 1000).toFixed(1)} s`);
}

/**
 * The wasm-opt flags for each feature the linker lists in a module's
 * target_features section: exactly those are enabled for the lowering.
 */
const FEATUREFLAGS = {
	"atomics": "--enable-threads",
	"bulk-memory": "--enable-bulk-memory",
	"bulk-memory-opt": "--enable-bulk-memory-opt",
	"call-indirect-overlong": "--enable-call-indirect-overlong",
	"exception-handling": "--enable-exception-handling",
	"extended-const": "--enable-extended-const",
	"memory64": "--enable-memory64",
	"multimemory": "--enable-multimemory",
	"multivalue": "--enable-multivalue",
	"mutable-globals": "--enable-mutable-globals",
	"nontrapping-fptoint": "--enable-nontrapping-float-to-int",
	"reference-types": "--enable-reference-types",
	"sign-ext": "--enable-sign-ext",
	"simd128": "--enable-simd",
	"tail-call": "--enable-tail-call",
};

/**
 * The optimisation the lowering runs after it (measured with
 * tools/bench.mjs: see AGENTS.md "Building and running"). WASMDEBUG
 * lowers without optimising, so that the DWARF still matches; LOWEROPT
 * in the environment (wasm-opt flags, "" for none) replaces it.
 */
const lowerOpt = () => (process.env.LOWEROPT !== undefined ? process.env.LOWEROPT.split(/\s+/).filter(Boolean) : WASMDEBUG ? [] : ["-O2"]);

/**
 * out: the module `input` with its memory and table lowered to 32 bits
 * (Binaryen's --memory64-lowering, --table64-lowering), then optimised;
 * -g keeps the name section, so traps still name their functions.
 * Pointers stay i64 in the code and at the imports and exports, so the
 * host interface is unchanged; every address is wrapped to i32, which is
 * exact since the memory is below 4 GiB. Done again only when the input,
 * the flags or wasm-opt changed.
 * @param {string} wasmOpt @param {string} input @param {string} out
 * @returns {Promise<boolean>} whether it lowered
 */
async function lower(wasmOpt, input, out) {
	const features = targetFeatures(fs.readFileSync(input));
	const flags = ["--mvp-features", ...features.map((f) => {
		const fl = FEATUREFLAGS[/** @type {keyof typeof FEATUREFLAGS} */ (f)];
		if (!fl) throw new Error(`build: ${path.relative(ROOT, input)} uses the feature ${f}, which the lowering does not know`);
		return fl;
	})];
	const argv = [input, "-g", ...flags, "--memory64-lowering", "--table64-lowering", ...lowerOpt(), "-o", out + ".tmp"];
	const ver = await runTool(wasmOpt, ["--version"]);
	const key = [ver.out.trim(), ...argv.map((a) => path.relative(ROOT, a) || a)].join("\0");
	let old = "";
	try { old = fs.readFileSync(out + ".cmd", "utf8"); } catch {}
	if (old === key && mtime(out) >= mtime(input)) return false;
	if (verbose) console.log(wasmOpt, argv.join(" "));
	const r = await runTool(wasmOpt, argv);
	if (r.code !== 0 || !fs.existsSync(out + ".tmp")) {
		process.stdout.write(r.out);
		for (const f of [out, out + ".tmp", out + ".cmd"]) fs.rmSync(f, { force: true });
		console.error(`build: lowering ${path.relative(ROOT, input)} with ${wasmOpt} failed`);
		process.exit(1);
	}
	if (r.out.trim()) process.stdout.write(r.out);
	fs.renameSync(out + ".tmp", out);
	fs.writeFileSync(out + ".cmd", key);
	return true;
}

/**
 * The features named in a module's target_features section ("+" or "="
 * prefixes; "-" ones are left out).
 * @param {Uint8Array} b @returns {string[]}
 */
function targetFeatures(b) {
	let p = 8;
	const leb = () => { let v = 0, s = 0, c; do { c = b[p++]; v += (c & 0x7f) * 2 ** s; s += 7; } while (c & 0x80); return v; };
	while (p < b.length) {
		const id = b[p++];
		const len = leb();
		const end = p + len;
		if (id === 0) {
			const nlen = leb();
			const name = Buffer.from(b.subarray(p, p + nlen)).toString("utf8");
			p += nlen;
			if (name === "target_features") {
				const out = [];
				for (let n = leb(); n > 0; n--) {
					const prefix = String.fromCharCode(b[p++]);
					const l = leb();
					const f = Buffer.from(b.subarray(p, p + l)).toString("utf8");
					p += l;
					if (prefix !== "-") out.push(f);
				}
				return out;
			}
		}
		p = end;
	}
	throw new Error("build: the linked module has no target_features section");
}

/** @param {string} cmd @param {string[]} argv @returns {Promise<{code: number, out: string}>} */
function runTool(cmd, argv) {
	return new Promise((resolve) => {
		const p = spawn(cmd, argv, { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] });
		let out = "";
		p.stdout.on("data", (d) => (out += d));
		p.stderr.on("data", (d) => (out += d));
		p.on("error", (e) => resolve({ code: -1, out: `cannot run ${cmd}: ${e.message}\n` }));
		p.on("close", (code) => resolve({ code: code ?? -1, out }));
	});
}

/**
 * DWARF in the linked modules: off (--strip-debug: a third of the module's
 * bytes) unless WASMDEBUG=1 in the environment. The name section stays
 * either way, so traps name their functions.
 */
const WASMDEBUG = !!process.env.WASMDEBUG && process.env.WASMDEBUG !== "0";

/**
 * Link out from objs if anything changed; layout: [0, 64 KiB) unused,
 * data, the boot stack, then __heap_base.
 * @returns {Promise<boolean>} whether it linked
 */
async function link(out, objs, extra, changed) {
	const ld = ["wasm-ld", "-m", "wasm64", "--no-entry", "--no-stack-first",
		...(WASMDEBUG ? [] : ["--strip-debug"]),
		"--global-base=65536", "-z", `stack-size=${BOOTSTACK}`,
		`--initial-memory=${MEMSIZE}`, `--max-memory=${MEMSIZE}`,
		"--export=kmain", "--export=proc_entry", "--export=hostirq",
		"--error-limit=0", ...extra,
		"-o", out, ...objs];
	const lt = mtime(out);
	let oldld = "";
	try { oldld = fs.readFileSync(out + ".cmd", "utf8"); } catch {}
	if (!(changed || lt < 0 || oldld !== ld.join("\0") || objs.some((o) => mtime(o) > lt)))
		return false;
	if (verbose) console.log(ZIG, ld.join(" "));
	const l = await run(ld);
	if (l.out) process.stdout.write(l.out);
	if (l.code !== 0) {
		try { fs.unlinkSync(out); } catch {}
		console.error(`build: link of ${path.relative(ROOT, out)} failed`);
		process.exit(1);
	}
	fs.writeFileSync(out + ".cmd", ld.join("\0"));
	return true;
}

main().catch((e) => { console.error(e.stack || String(e)); process.exit(1); });
