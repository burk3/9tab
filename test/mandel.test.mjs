// SPDX-License-Identifier: MIT
// mandel, the grid's Mandelbrot farm (sys/src/cmd/mandel, node --test).
// The worker alone (mandel -w on a node's console: requests in, counts
// out, checked against the same arithmetic in JS); then a grid on a
// loop hub (a first node, two cpu nodes and a terminal with a screen):
// mandel in rio's window farms its tiles out over rcpu, the picture is
// the Mandelbrot set (the counts mandel -o writes compared with JS, and
// the window's pixels with mandel's palette), more than one node
// computed tiles, and a cpu node killed in the middle of a render does
// not stop it. Saves the screen mid-render and finished as
// build/mandel-mid.png and build/mandel-done.png. Needs
// build/9back-jit.wasm (MANDEL_JIT=0: build/9back.wasm) and
// build/root.tar.gz.

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { boot } from "../host/kernel.mjs";
import { machineNvram } from "../host/rootimage.mjs";
import { Node, missing, ROOT, WASM, WASMJIT } from "./helpers/console.mjs";
import { createLoopHub } from "../host/ether.mjs";
import { firstNode } from "../host/grid.mjs";
import { nodeConf } from "../host/gridconf.mjs";

const JIT = process.env.MANDEL_JIT !== "0";
const skip = missing(JIT);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const HOME = "/usr/glenda";

/* the worker's arithmetic, as sys/src/cmd/mandel/mandel.c does it */
function iterate(cr, ci, max) {
	let zr = 0, zi = 0, n;
	for (n = 0; n < max; n++) {
		const r2 = zr * zr, i2 = zi * zi;
		if (r2 + i2 > 4) break;
		zi = 2 * zr * zi + ci;
		zr = r2 - i2 + cr;
	}
	return n;
}

/** a tile's counts from mandel's packed form: runs of (zigzag delta, length) varints */
function unpack(b, n) {
	const out = [];
	let i = 0, v = 0;
	const get = () => { let x = 0, s = 0; for (;;) { const c = b[i++]; x += (c & 0x7f) * 2 ** s; s += 7; if (!(c & 0x80)) return x; } };
	while (out.length < n) {
		const zz = get(), run = get();
		v += zz & 1 ? -(zz + 1) / 2 : zz / 2;
		for (let k = 0; k < run; k++) out.push(v);
	}
	assert.equal(i, b.length);
	return out;
}

/** a double as mandel's protocol writes it: the hex of its bits */
const hex = (d) => { const b = new DataView(new ArrayBuffer(8)); b.setFloat64(0, d); return b.getBigUint64(0).toString(16); };
const unhex = (s) => { const b = new DataView(new ArrayBuffer(8)); b.setBigUint64(0, BigInt("0x" + s)); return b.getFloat64(0); };

/** counts for the pixels of r in the view */
function reference(v, r) {
	const out = [];
	for (let y = r.y0; y < r.y1; y++)
		for (let x = r.x0; x < r.x1; x++) out.push(iterate(v.xmin + x * v.step, v.ymax - y * v.step, v.iter));
	return out;
}

/* mandel's palette: RGB of a count */
const PAL = (() => {
	const pt = [0, 41, 108, 164, 219, 256];
	const c = [[0, 7, 100], [32, 107, 203], [237, 255, 255], [255, 170, 0], [0, 2, 0], [0, 7, 100]];
	const pal = [];
	let k = 0;
	for (let i = 0; i < 256; i++) {
		while (i >= pt[k + 1]) k++;
		pal.push(c[k].map((v, j) => v + Math.trunc((c[k + 1][j] - v) * (i - pt[k]) / (pt[k + 1] - pt[k]))));
	}
	return pal;
})();
const colour = (n, iter) => { if (n >= iter) return 0; const p = PAL[(n * 4) & 255]; return (p[0] << 16) | (p[1] << 8) | p[2]; };

/** a mandel -o dump: header, counts, and the .nodes file */
function parseDump(bytes, nodes) {
	const nl = bytes.indexOf(10);
	const f = new TextDecoder().decode(bytes.subarray(0, nl)).split(" ");
	assert.equal(f[0], "mandel");
	const v = { W: +f[1], H: +f[2], iter: +f[3], xmin: unhex(f[4]), ymax: unhex(f[5]), step: unhex(f[6]) };
	const raw = bytes.subarray(nl + 1);
	assert.equal(raw.length, 2 * v.W * v.H);
	v.counts = new Uint16Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.length));
	v.nodes = {};
	for (const m of nodes.matchAll(/^node (\S+) (\d+) (\d+) (\d+)$/gm)) v.nodes[m[1]] = { tiles: +m[2], comp: +m[3], rtt: +m[4] };
	const r = /^render (\d+) (\d+) ms (\d+) tiles$/m.exec(nodes);
	v.render = r && { n: +r[1], ms: +r[2], tiles: +r[3] };
	return v;
}

/** the pixels whose counts differ from JS's */
function wrong(v) {
	const ref = reference(v, { x0: 0, y0: 0, x1: v.W, y1: v.H });
	let n = 0;
	for (let i = 0; i < ref.length; i++) if (ref[i] !== v.counts[i]) n++;
	return n;
}

/** a PNG of RGBA pixels */
function png(width, height, rgba) {
	const crcT = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
	const crc = (b) => { let c = 0xffffffff; for (const x of b) c = crcT[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
	const chunk = (type, data) => {
		const b = Buffer.alloc(12 + data.length);
		b.writeUInt32BE(data.length, 0);
		b.write(type, 4, "latin1");
		data.copy(b, 8);
		b.writeUInt32BE(crc(b.subarray(4, 8 + data.length)), 8 + data.length);
		return b;
	};
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(width, 0);
	ihdr.writeUInt32BE(height, 4);
	ihdr.set([8, 2, 0, 0, 0], 8);
	const raw = Buffer.alloc(height * (1 + 3 * width));
	for (let y = 0; y < height; y++)
		for (let x = 0; x < width; x++) {
			const o = (y * width + x) * 4, d = y * (1 + 3 * width) + 1 + 3 * x;
			raw[d] = rgba[o]; raw[d + 1] = rgba[o + 1]; raw[d + 2] = rgba[o + 2];
		}
	return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

describe(`mandel -w on a node's console${JIT ? " (JIT)" : ""}`, { skip: skip ?? false }, () => {
	const n = new Node({ jit: JIT, service: "cpu", key: "mandel-test-key-0123456789" });
	before(() => n.start());
	after(() => n.stop());

	test("tile requests in, iteration counts out", async () => {
		const v = { xmin: -2.25, ymax: 1.125, step: 3 / 64, iter: 250 };
		const tiles = [{ x0: 0, y0: 0, x1: 64, y1: 48 }, { x0: 10, y0: 20, x1: 13, y1: 21 }];
		const req = tiles.map((r, i) => `T 7 ${i} ${r.x0} ${r.y0} ${r.x1} ${r.y1} ${v.iter} ${hex(v.xmin)} ${hex(v.ymax)} ${hex(v.step)}\n`).join("");
		n.tree.writeFile(`${HOME}/mreq`, req, { uid: "glenda", gid: "glenda" });
		/* rc waits for mandel's main proc only; its writer proc may still be writing the last replies */
		const done = "; while(ps | grep -s ' mandel$') sleep 1";
		assert.equal(await n.run("mandel -w <$home/mreq >$home/mrep; echo $status" + done), "\n");
		const b = n.tree.readFile(`${HOME}/mrep`);
		const td = new TextDecoder();
		let o = b.indexOf(10) + 1;
		assert.equal(td.decode(b.subarray(0, o)), `M ${await n.run("cat /dev/sysname")}\n`);
		for (const [i, r] of tiles.entries()) {
			const e = b.indexOf(10, o);
			const m = new RegExp(`^R 7 ${i} ${r.x0} ${r.y0} ${r.x1} ${r.y1} \\d+ (\\d+)$`).exec(td.decode(b.subarray(o, e)));
			assert.ok(m, td.decode(b.subarray(o, e)));
			o = e + 1;
			const k = (r.x1 - r.x0) * (r.y1 - r.y0);
			assert.deepEqual(unpack(b.subarray(o, o + +m[1]), k), reference(v, r));
			/* packed: under half the two bytes a count */
			if (k > 100) assert.ok(+m[1] < k, `${m[1]} bytes for ${k} counts`);
			o += +m[1];
		}
		assert.equal(o, b.length);
		/* inside the set (the main cardioid) is the limit, outside a few iterations */
		assert.deepEqual(reference(v, { x0: 37, y0: 24, x1: 38, y1: 25 }), [250]);
		/* C drops the requests of earlier renders still waiting; later ones are answered */
		const many = Array.from({ length: 30 }, (_, i) => `T 1 ${i} 0 0 64 64 250 ${hex(v.xmin)} ${hex(v.ymax)} ${hex(v.step)}\n`).join("");
		n.tree.writeFile(`${HOME}/mreq2`, many + "C 2\n" + `T 2 0 0 0 2 2 250 ${hex(v.xmin)} ${hex(v.ymax)} ${hex(v.step)}\n`, { uid: "glenda", gid: "glenda" });
		assert.equal(await n.run("mandel -w <$home/mreq2 >$home/mrep2; echo $status" + done), "\n");
		const per = {};
		const b2 = n.tree.readFile(`${HOME}/mrep2`);
		for (let p = b2.indexOf(10) + 1; p < b2.length;) {
			const e = b2.indexOf(10, p);
			const f = td.decode(b2.subarray(p, e)).split(" ");
			assert.equal(f[0], "R");
			per[f[1]] = (per[f[1]] ?? 0) + 1;
			p = e + 1 + +f[8];
		}
		assert.equal(per[2], 1);
		assert.ok((per[1] ?? 0) < 30, `${per[1]} of the 30 cancelled tiles computed`);
		/* a bad request: an error, no reply */
		const bad = await n.run("echo T 1 1 0 0 999 1 10 0 0 0 | mandel -w; echo $status" + done);
		assert.equal(bad.split("\n").sort().join("\n"), "\n\nM " + (await n.run("cat /dev/sysname")) + "\nmandel: bad request");
	});
});

/** a screen for boot() that keeps the picture */
class Screen {
	constructor(width, height) {
		this.width = width;
		this.height = height;
		this.rgba = new Uint8ClampedArray(width * height * 4);
		/** @type {(() => void)[]} */
		this.waiters = [];
	}
	flush(x, y, w, h, rgba) {
		for (let r = 0; r < h; r++) this.rgba.set(rgba.subarray(r * w * 4, (r + 1) * w * 4), ((y + r) * this.width + x) * 4);
		for (const f of this.waiters.splice(0)) f();
	}
	at(x, y) {
		const o = (y * this.width + x) * 4;
		return (this.rgba[o] << 16) | (this.rgba[o + 1] << 8) | this.rgba[o + 2];
	}
	share(c) {
		let n = 0;
		for (let i = 0; i < this.rgba.length; i += 4) if (((this.rgba[i] << 16) | (this.rgba[i + 1] << 8) | this.rgba[i + 2]) === c) n++;
		return n / (this.width * this.height);
	}
	save(file) {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, png(this.width, this.height, this.rgba));
	}
}

describe(`mandel on a grid${JIT ? " (JIT)" : ""}`, { skip: skip ?? false, timeout: 30 * 60 * 1000 }, () => {
	const G = "MMMMMMMMMMMMMMMMMMMMMM";
	const KEY = "mandel-grid-key-0123456789";
	const hub = createLoopHub();
	const pf = hub.open({ hello: { name: "fs", role: "first" } });
	const pc = [1, 2].map((i) => hub.open({ hello: { name: `cpu-${i}`, role: "cpu" } }));
	const pt = hub.open({ hello: { name: "term-m", role: "term" } });
	const first = new Node({
		jit: JIT, service: "cpu", key: KEY, ether: pf,
		confText: nodeConf({ role: "first", name: "fs", grid: G, key: KEY }),
		tree: (t) => {
			const grid = firstNode(t, { name: "fs", mac: pf.mac, key: KEY });
			grid.update(pf.peers);
			pf.onpeers = (l) => grid.update(l);
		},
	});
	const cpus = pc.map((p, i) => new Node({
		jit: JIT, image: false, service: "cpu", key: KEY, ether: p, bootms: 240000,
		confText: nodeConf({ role: "cpu", name: `cpu-${i + 1}`, grid: G, key: KEY }),
	}));
	const screen = new Screen(800, 600);
	let k, log = "";
	const dec = new TextDecoder();

	/** wait until pred() holds, rechecked on every flush */
	const until = (pred, ms, what) => new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(`timeout waiting for ${what}; log:\n${log.slice(-2000)}`)), ms);
		const check = () => {
			if (pred()) { clearTimeout(timer); resolve(undefined); } else screen.waiters.push(check);
		};
		check();
	});
	/** a file in the shared root once it holds a line matching re */
	async function fileWith(p, re, ms) {
		const end = performance.now() + ms;
		for (;;) {
			const n = first.tree.walk(p);
			if (n && !n.isDir) {
				const t = dec.decode(await first.tree.readFile(p));
				if (re.test(t)) return t;
			}
			if (performance.now() > end) throw new Error(`no ${p} matching ${re} after ${ms} ms; log:\n${log.slice(-2000)}`);
			await sleep(250);
		}
	}
	const dump = async (name, n) => {
		const nodes = await fileWith(`${HOME}/${name}.nodes`, new RegExp(`^render ${n} `, "m"), 600000);
		return parseDump(await first.tree.readFile(`${HOME}/${name}`), nodes);
	};

	before(async () => {
		await first.start();
		await Promise.all(cpus.map((c) => c.start()));
		k = await boot({
			wasm: fs.readFileSync(JIT ? WASMJIT : WASM), jit: JIT, ether: pt, screen,
			nvram: machineNvram({ key: KEY }),
			conf: nodeConf({ role: "term", name: "term-m", grid: G, key: KEY, screen: true }),
			onConsole: (b) => { log += dec.decode(b, { stream: true }); },
		});
		/* rio, and riostart's shell window */
		await until(() => screen.share(0x777777) > 0.4, 300000, "rio");
		await until(() => screen.share(0xffffff) > 0.1, 120000, "riostart's window");
		await sleep(3000);
		const grid = await first.run("cat /lib/ndb/grid");
		for (const n of ["fs", "cpu-1", "cpu-2", "term-m"]) assert.match(grid, new RegExp(`^sys=${n} `, "m"));
	});
	after(() => {
		k?.stop();
		for (const n of [first, ...cpus]) n.stop();
		hub.close();
	});

	let renders = 0;
	/** press a key in mandel's window and wait for the render it starts */
	async function render(key) {
		k.text(key);
		return dump("m1", ++renders);
	}
	/** mandel's log of its workers (-d) */
	const mlog = async () => first.tree.walk(`${HOME}/m1.log`) ? dec.decode(await first.tree.readFile(`${HOME}/m1.log`)) : "";

	test("the picture is the Mandelbrot set, computed by every node", async () => {
		/* a larger window than riostart's */
		k.text("echo resize -r 0 0 800 600 >/dev/wctl\n");
		await sleep(3000);
		const t0 = performance.now();
		k.text("mandel -d -o $home/m1 -i 600 >[2]$home/m1.log\n");
		const v1 = await dump("m1", ++renders);
		console.log(`# first render ${v1.W}x${v1.H}, ${v1.iter} iterations: ${v1.render.ms} ms in mandel (${((performance.now() - t0) / 1000).toFixed(1)} s from typing it); ${JSON.stringify(v1.nodes)}`);
		assert.equal(wrong(v1), 0, "pixels whose counts differ from JS");
		/* the whole set: inside it the limit */
		assert.ok(v1.counts.includes(v1.iter));
		assert.equal(Object.values(v1.nodes).reduce((a, n) => a + n.tiles, 0), v1.render.tiles);
		/* the remote workers start with rcpu (TLS, dp9ik): render again once they are all there */
		const end = performance.now() + 240000;
		let log2 = "";
		while (!["fs", "cpu-1", "cpu-2"].every((n) => new RegExp(`^mandel: \\d+ ${n}: ready`, "m").test(log2)) && performance.now() < end) {
			await sleep(1000);
			log2 = await mlog();
		}
		console.log(`# the workers:\n${(await mlog()).replace(/^/gm, "#\t")}`);
		const v2 = await render("a");
		console.log(`# again: ${v2.render.ms} ms; ${JSON.stringify(v2.nodes)}`);
		assert.equal(wrong(v2), 0);
		for (const n of ["term-m", "fs", "cpu-1", "cpu-2"]) assert.ok(v2.nodes[n]?.tiles > 0, `${n} computed tiles: ${JSON.stringify(v2.nodes)}`);
		/* the window shows it in mandel's palette once the frames have faded */
		await sleep(6000);
		screen.save(path.join(ROOT, "build", "mandel-done.png"));
		assert.ok(locate(v2), "the picture is on the screen, in mandel's palette");
	});

	test("mandel -b -l starts no worker on another node; mandel -b uses them", async () => {
		const c = cpus[0];
		/* -d logs every worker it starts ("<node>: starting") */
		const local = await c.run("mandel -b -l -d -R 1 >[2=1]", 300000);
		console.log(`# mandel -b -l on cpu-1:\n${local.replace(/^/gm, "#\t")}`);
		assert.match(local, /^mandel: \d+ cpu-1: starting$/m);
		assert.doesNotMatch(local, /^mandel: \d+ (fs|cpu-2|term-m): /m, "a worker on another node");
		assert.match(local, /^\tcpu-1\t300 tiles\t/m);
		const grid = await c.run("mandel -b -d -R 1 >[2=1]", 300000);
		console.log(`# mandel -b on cpu-1:\n${grid.replace(/^/gm, "#\t")}`);
		for (const n of ["fs", "cpu-2"]) {
			assert.match(grid, new RegExp(`^mandel: \\d+ ${n}: ready`, "m"));
			assert.match(grid, new RegExp(`^\\t${n}\\t[1-9]\\d* tiles\\t`, "m"), `${n} computed tiles`);
		}
	});

	/** where the picture's pixels are on the screen: its origin, or null */
	function locate(v) {
		const samples = [];
		for (let i = 0; i < 60; i++) {
			const x = Math.floor((i * 7919) % v.W), y = Math.floor((i * 104729) % v.H);
			samples.push([x, y, colour(v.counts[y * v.W + x], v.iter)]);
		}
		for (let oy = 0; oy + v.H <= screen.height; oy++)
			for (let ox = 0; ox + v.W <= screen.width; ox++)
				if (samples.every(([x, y, c]) => screen.at(ox + x, oy + y) === c)) return { ox, oy };
		return null;
	}

	test("a cpu node killed in the middle of a render does not stop it", async () => {
		/* eight times the iterations: a render long enough to kill a node in */
		const t0 = performance.now();
		const done = render("+++");
		/* half the picture drawn: save the screen, kill cpu-2 */
		await until(() => screen.share(0x303030) > 0.2, 60000, "the render to begin");
		let most = 0;
		await until(() => { const s = screen.share(0x303030); most = Math.max(most, s); return s < most / 2; }, 600000, "half the picture");
		screen.save(path.join(ROOT, "build", "mandel-mid.png"));
		const killed = performance.now();
		cpus[1].stop();
		pc[1].close();
		const v = await done;
		console.log(`# ${v.iter} iterations: cpu-2 killed ${((killed - t0) / 1000).toFixed(1)} s into the render; it finished ${((performance.now() - killed) / 1000).toFixed(1)} s later, ${v.render.ms} ms in all; ${JSON.stringify(v.nodes)}`);
		assert.equal(v.iter, 4800);
		assert.equal(wrong(v), 0);
		assert.ok(v.nodes["cpu-1"]?.tiles > 0 && v.nodes["fs"]?.tiles > 0);
		assert.match(await mlog(), /^mandel: \d+ cpu-2: dropped: /m);
		k.text("q");
	});

	test("a window as narrow as a phone's: the legend takes the lines it needs", async () => {
		await sleep(2000);
		k.text("echo resize -r 0 0 375 600 >/dev/wctl\n");
		await sleep(3000);
		k.text("mandel -d -o $home/m3 -i 300 >[2]$home/m3.log\n");
		await dump("m3", 1);
		const log3 = async () => first.tree.walk(`${HOME}/m3.log`) ? dec.decode(await first.tree.readFile(`${HOME}/m3.log`)) : "";
		const end = performance.now() + 240000;
		for (let l = ""; !["fs", "cpu-1"].every((n) => new RegExp(`^mandel: \\d+ ${n}: ready`, "m").test(l)) && performance.now() < end; l = await log3()) await sleep(1000);
		const mark = (await log3()).length;
		k.text("a");
		const v = await dump("m3", 2);
		await sleep(1500);
		screen.save(path.join(ROOT, "build", "mandel-narrow.png"));
		const log = await log3();
		console.log(`# ${v.W}x${v.H} picture; ${JSON.stringify(v.nodes)}; ${(log.match(/status: \d+ lines/g) ?? []).join(", ")}`);
		assert.ok(v.W <= 375);
		for (const n of ["term-m", "fs", "cpu-1"]) assert.ok(v.nodes[n]?.tiles > 0, `${n}: ${JSON.stringify(v.nodes)}`);
		/* three nodes do not fit one line of a 375-pixel window: the status grew, and every node is shown */
		assert.match(log, /^mandel: \d+ status: [3-9] lines$/m);
		assert.doesNotMatch(log.slice(mark), /legend: \d+ of \d+ nodes shown/);
		assert.equal(wrong(v), 0);
		k.text("q");
	});
});
