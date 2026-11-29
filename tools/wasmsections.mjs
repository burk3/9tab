#!/usr/bin/env node
// SPDX-License-Identifier: MIT
/**
 * List the sections of a wasm module with their sizes, raw and compressed
 * (gzip -9, brotli -11), and what the data section holds: the files of
 * #/boot linked in by build/gen/bootfs.S (bootfs.paq among them), found by
 * their contents.
 *
 *	node tools/wasmsections.mjs [build/9tab.wasm ...] [--no-boot]
 *
 * With no module named: the four kernels, lowered and wasm64, that exist.
 *
 * @module wasmsections
 */

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const NAMES = ["custom", "type", "import", "function", "table", "memory", "global", "export",
	"start", "element", "code", "data", "datacount", "tag"];

/**
 * @param {Uint8Array} b @param {number} o
 * @returns {[number, number]} value and the offset after it
 */
function leb(b, o) {
	let v = 0, mul = 1, x;
	do {
		x = b[o++];
		v += (x & 0x7f) * mul;
		mul *= 128;
	} while (x & 0x80);
	return [v, o];
}

/**
 * @typedef {object} Section
 * @property {number} id
 * @property {string} name   section name, "custom:<name>" for custom sections
 * @property {number} start  offset of the section header
 * @property {number} body   offset of the contents
 * @property {number} size   bytes of contents
 * @property {number} [count] entries (vector sections)
 */

/**
 * The sections of a module, in order.
 * @param {Uint8Array} b
 * @returns {Section[]}
 */
export function sections(b) {
	if (b.length < 8 || b[0] !== 0 || b[1] !== 0x61 || b[2] !== 0x73 || b[3] !== 0x6d)
		throw new Error("not a wasm module");
	/** @type {Section[]} */
	const out = [];
	let o = 8;
	while (o < b.length) {
		const start = o;
		const id = b[o++];
		let size;
		[size, o] = leb(b, o);
		const body = o;
		let name = NAMES[id] ?? `unknown${id}`;
		/** @type {number|undefined} */
		let count;
		if (id === 0) {
			const [n, p] = leb(b, o);
			name = "custom:" + new TextDecoder().decode(b.subarray(p, p + n));
		} else if (id !== 8 && id !== 12) {
			[count] = leb(b, o);
		}
		out.push({ id, name, start, body, size, count });
		o = body + size;
	}
	return out;
}

/**
 * The data segments: offset in the file and length of each one's bytes, and
 * an active one's address in memory (addr; -1 for a passive one).
 * @param {Uint8Array} b @param {Section} s
 */
export function dataSegments(b, s) {
	let [n, o] = leb(b, s.body);
	const segs = [];
	for (let i = 0; i < n; i++) {
		let flags;
		[flags, o] = leb(b, o);
		if (flags === 2) [, o] = leb(b, o);	/* memory index */
		let addr = -1;
		if (flags !== 1) {
			/* constant expression up to `end` (0x0b): i32.const/i64.const with a LEB */
			o++;
			[addr, o] = leb(b, o);
			if (b[o++] !== 0x0b) throw new Error("data segment: unexpected offset expression");
		}
		let len;
		[len, o] = leb(b, o);
		segs.push({ off: o, len, addr });
		o += len;
	}
	return segs;
}

/** The host files of #/boot that build/gen/bootfs.S links in, with their names. */
function bootFiles() {
	const S = path.join(ROOT, "build", "gen", "bootfs.S");
	if (!fs.existsSync(S)) return [];
	const text = fs.readFileSync(S, "utf8");
	const names = [...text.matchAll(/^\/\* (\S+) (\d+) \d+ \*\/$/gm)].map((m) => m[1]);
	const hosts = [...text.matchAll(/\.incbin "([^"]+)"/g)].map((m) => m[1]);
	return hosts.map((h, i) => ({ name: names[i] ?? path.basename(h), host: h }));
}

const gz = (/** @type {Uint8Array} */ x) => zlib.gzipSync(x, { level: 9 }).length;
const br = (/** @type {Uint8Array} */ x) => zlib.brotliCompressSync(x, {
	params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11, [zlib.constants.BROTLI_PARAM_LGWIN]: 24, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: x.length },
}).length;

/** @param {number} n */
const kb = (n) => (n / 1024).toFixed(1).padStart(9);

/** @param {string} file @param {{ boot: boolean }} opt */
function report(file, opt) {
	const b = new Uint8Array(fs.readFileSync(file));
	const secs = sections(b);
	console.log(`${path.relative(process.cwd(), file)}: ${b.length} bytes; raw ${kb(b.length).trim()} KiB, gzip -9 ${kb(gz(b)).trim()} KiB, brotli -11 ${kb(br(b)).trim()} KiB`);
	console.log("  section                       count      raw KiB   gzip KiB brotli KiB");
	for (const s of secs) {
		const body = b.subarray(s.body, s.body + s.size);
		console.log(`  ${s.name.padEnd(28)}${String(s.count ?? "").padStart(7)}  ${kb(s.size)}  ${kb(gz(body))}  ${kb(br(body))}`);
	}
	const data = secs.find((s) => s.id === 11);
	if (!data || !opt.boot) return;
	const segs = dataSegments(b, data);
	let boot = 0, zeros = 0;
	for (const sg of segs) for (let i = sg.off; i < sg.off + sg.len; i++) if (b[i] === 0) zeros++;
	console.log(`  data: ${segs.length} segments, ${segs.reduce((a, s) => a + s.len, 0)} bytes (${zeros} zero bytes)`);
	/* the memory the active segments make: wasm-opt splits segments at runs of zeros */
	const active = segs.filter((sg) => sg.addr >= 0);
	const lo = Math.min(...active.map((sg) => sg.addr)), hi = Math.max(...active.map((sg) => sg.addr + sg.len));
	const mem = Buffer.alloc(active.length ? hi - lo : 0);
	for (const sg of active) mem.set(b.subarray(sg.off, sg.off + sg.len), sg.addr - lo);
	for (const f of bootFiles()) {
		let c;
		try { c = fs.readFileSync(f.host); } catch { continue; }
		const inData = mem.indexOf(c) >= 0;
		if (inData) boot += c.length;
		console.log(`    #/boot/${f.name.padEnd(14)} ${kb(c.length)} KiB raw ${kb(gz(c))} gzip ${kb(br(c))} brotli${inData ? "" : "  (not found in the data section)"}`);
	}
	console.log(`    #/boot total ${kb(boot).trim()} KiB of ${kb(data.size).trim()} KiB data`);
}

function main() {
	const args = process.argv.slice(2);
	const boot = !args.includes("--no-boot");
	let files = args.filter((a) => !a.startsWith("--"));
	if (!files.length) files = ["build/9tab.wasm", "build/9tab-jit.wasm", "build/9tab64.wasm", "build/9tab64-jit.wasm"].map((f) => path.join(ROOT, f)).filter((f) => fs.existsSync(f));
	for (const f of files) report(f, { boot });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
