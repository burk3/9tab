// SPDX-License-Identifier: MIT
// The grid program (sys/src/cmd/grid.c, started by riostart) on a grid
// terminal's screen (node --test): a first node, a cpu node and a terminal
// with a 640x480 screen on a createLoopHub(). The rows come from
// /lib/ndb/grid with its role= attribute (first and cpu clickable,
// term grey); a press that leaves the row does nothing; a click on the cpu
// row opens a rio window with rcpu on that node, proved by what the shell
// in it writes into the shared root; the node leaving takes its row away;
// a narrower window redraws. The screen is saved as build/grid-screen.png
// (and grid-screen-narrow.png). Needs build/9back-jit.wasm (SCREEN_JIT=0:
// build/9back.wasm) and build/root.tar.gz.

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { machineNvram } from "../host/rootimage.mjs";
import { Node, missing, ROOT } from "./helpers/console.mjs";
import { ScreenNode, RIOGREY, sleep } from "./helpers/screennode.mjs";
import { createLoopHub } from "../host/ether.mjs";
import { firstNode } from "../host/grid.mjs";
import { nodeConf } from "../host/gridconf.mjs";

const JIT = process.env.SCREEN_JIT !== "0";
const skip = missing(JIT);
const G = "CCCCCCCCCCCCCCCCCCCCCC";
const KEY = "grid-app-test-key-0123456";

/* grid.c's colours */
const EDGE = 0x7fb2b2;	/* a row that opens a shell */
const DOWN = 0x2d6e6e;	/* that row pressed */
const DEAD = 0xdddddd;	/* a terminal's row */

/* riostart's grid window: -r 161 0 481 200; rio's border 4, grid's margin 6 */
const GRID = { x0: 165, y0: 4, x1: 477, y1: 196 };
const SCANX = GRID.x0 + 6 + 3;	/* inside a row, left of its mark */

/**
 * The rows in the grid window, top to bottom, read from one column of
 * pixels: a shell row is framed by EDGE, a terminal's by DEAD, a
 * pressed row is DOWN all through.
 * @param {import('./helpers/screennode.mjs').FakeScreen} s
 * @returns {{ kind: 'shell'|'term'|'down', y0: number, y1: number }[]}
 */
function rows(s, x = SCANX) {
	const runs = [];
	let prev = -1;
	for (let y = GRID.y0; y < GRID.y1; y++) {
		const c = s.at(x, y);
		if (c !== prev) runs.push({ c, y, end: y });
		else runs[runs.length - 1].end = y;
		prev = c;
	}
	/** @type {{ kind: 'shell'|'term'|'down', y0: number, y1: number }[]} */
	const out = [];
	let open = null;
	for (const r of runs) {
		if (r.c === DOWN && r.end - r.y > 10) out.push({ kind: "down", y0: r.y, y1: r.end });
		else if (r.c === EDGE || r.c === DEAD) {
			if (open && open.c === r.c) {
				out.push({ kind: r.c === EDGE ? "shell" : "term", y0: open.y, y1: r.end });
				open = null;
			} else
				open = r;
		}
	}
	return out;
}
const kinds = (s) => rows(s).map((r) => r.kind).join(" ");
const mid = (r) => (r.y0 + r.y1) >> 1;

describe(`the grid program on a terminal's screen${JIT ? " (JIT)" : ""}`, { skip: !!skip }, () => {
	const hub = createLoopHub();
	const pf = hub.open({ hello: { name: "fs", role: "first" } });
	const pc = hub.open({ hello: { name: "cpu-g", role: "cpu" } });
	const pt = hub.open({ hello: { name: "term-g", role: "term" } });
	const first = new Node({
		jit: JIT, service: "cpu", key: KEY, ether: pf,
		confText: nodeConf({ role: "first", name: "fs", grid: G, key: KEY }),
		tree: (t) => {
			const grid = firstNode(t, { name: "fs", mac: pf.mac, key: KEY });
			grid.update(pf.peers);
			pf.onpeers = (l) => grid.update(l);
		},
	});
	const cpu = new Node({
		jit: JIT, image: false, service: "cpu", key: KEY, ether: pc, bootms: 180000,
		confText: nodeConf({ role: "cpu", name: "cpu-g", grid: G, key: KEY }),
	});
	const term = new ScreenNode({
		image: false, ether: pt, nvram: machineNvram({ key: KEY }), width: 640, height: 480,
		conf: nodeConf({ role: "term", name: "term-g", grid: G, key: KEY, screen: true }),
	});
	const s = term.screen;
	const png = (name) => fs.writeFileSync(path.join(ROOT, "build", name), s.png());
	before(async () => {
		await first.start();
		await Promise.all([cpu.start(), term.start()]);
	});
	after(() => {
		term.stop();
		cpu.stop();
		first.stop();
		hub.close();
	});

	test("one row per node: first and cpu open a shell, the terminal's is grey", async () => {
		/* the terminal's own address reaches the file after its DHCP: three rows, in the file's order */
		await term.until(() => kinds(s) === "shell shell term" || kinds(s) === "shell term shell", 60000, `the grid's rows (${kinds(s)})`);
		const ndb = await first.run("cat /lib/ndb/grid");
		const order = ndb.split("\n").filter((l) => l.startsWith("sys=")).map((l) => / role=(\S+)$/.exec(l)?.[1]);
		assert.deepEqual(rows(s).map((r) => r.kind), order.map((r) => r === "term" ? "term" : "shell"), ndb);
		/* the mark on the terminal's own row, grey, left of the name */
		const own = rows(s).find((r) => r.kind === "term");
		let marked = 0;
		for (let x = SCANX; x < SCANX + 12; x++) if (s.at(x, mid(/** @type {any} */ (own))) === 0x8c8c8c) marked++;
		assert.ok(marked > 0, "the terminal's row has the mark");
		png("grid-screen.png");
	});

	test("a press that leaves the row before the release does nothing", async () => {
		const r = rows(s).filter((r) => r.kind === "shell")[1];
		const y = mid(r);
		/* rio gives the first click in a window that is not current to the window's selection */
		for (const b of [0, 1, 0]) {
			term.k.mouse(300, 15, b);
			await sleep(200);
		}
		term.k.mouse(300, y, 0);
		await sleep(200);
		term.k.mouse(300, y, 1);
		await term.until(() => rows(s).some((q) => q.kind === "down"), 20000, "the pressed look");
		term.k.mouse(300, 300, 1);
		await term.until(() => !rows(s).some((q) => q.kind === "down"), 20000, "the row let go");
		term.k.mouse(300, 300, 0);
		await sleep(3000);
		assert.equal(rows(s).filter((r) => r.kind === "shell").length, 2, "no window over the grid");
	});

	test("a click on the cpu row: a rio window with a shell on that node", async () => {
		const r = rows(s).filter((r) => r.kind === "shell")[1];
		const y = mid(r);
		term.k.mouse(300, y, 0);
		await sleep(200);
		term.k.mouse(300, y, 1);
		await sleep(200);
		term.k.mouse(300, y, 0);
		/* the new window covers the grid's */
		await term.until(() => rows(s).length === 0, 20000, "the new window");
		/* typed into it (it has the focus); rc runs it on the cpu node, whose profile labels the window */
		term.k.text("echo `{cat /dev/sysname} `{cat /dev/label} >/usr/glenda/whereami\n");
		assert.equal(await term.file(first.tree, "/usr/glenda/whereami", 120000), "cpu-g cpu-g\n");
		/* its prompt names the node: a pasted prompt line runs */
		term.k.text("cpu-g% echo pasted >/usr/glenda/pasted\n");
		assert.equal(await term.file(first.tree, "/usr/glenda/pasted", 30000), "pasted\n");
		term.k.text("exit\n");
		await term.until(() => rows(s).length === 3, 30000, `the grid again (${kinds(s)})`);
	});

	test("button 3 on a row: its menu's stats graphs that node (rimport)", async () => {
		const exportfs = async () => Number((await first.run("ps | grep -c ' exportfs$'")).trim());
		const before = await exportfs();
		const y = mid(rows(s)[0]);
		term.k.mouse(300, y, 0);
		await sleep(200);
		term.k.mouse(300, y, 4);
		await term.until(() => rows(s).some((q) => q.kind === "down"), 20000, "the row held");
		await sleep(500);
		/* the menu opens on its last choice (shell); stats is the next line, font height + 2 below */
		term.k.mouse(300, y + 18, 4);
		await sleep(300);
		term.k.mouse(300, y + 18, 0);
		/* stats on the terminal imports the first node's / over rcpu: one more exportfs there */
		const end = performance.now() + 60000;
		let n = before;
		while ((n = await exportfs()) <= before && performance.now() < end) await sleep(1000);
		assert.ok(n > before, `exportfs on the first node: ${before} before, ${n} after`);
		await sleep(3000);
		png("grid-screen-stats.png");
		/* q quits stats (its window has the focus); the grid shows again */
		term.k.text("q");
		await term.until(() => rows(s).length === 3, 30000, `the grid again (${kinds(s)})`);
	});

	test("a node that leaves the grid loses its row", async () => {
		await term.until(() => rows(s).filter((r) => r.kind === "shell").length === 2, 20000, `the cpu's row (${kinds(s)})`);
		console.log(`# before the cpu node leaves: ${kinds(s)}`);
		cpu.stop();
		pc.close();
		await term.until(() => kinds(s) === "shell term", 20000, `two rows (${kinds(s)})`);
	});

	test("a narrower window: the rows are redrawn to its width", async () => {
		/* the shell window (riostart's last) takes the typing; it makes the grid's window current and resizes it */
		term.k.mouse(300, 420, 0);
		await sleep(200);
		term.k.mouse(300, 420, 1);
		await sleep(200);
		term.k.mouse(300, 420, 0);
		await sleep(500);
		term.k.text("for(w in /dev/wsys/*) if(~ `{cat $w/label} grid){ echo current >$w/wctl; echo resize -r 161 0 321 200 >$w/wctl }\n");
		await term.until(() => s.at(400, 100) === RIOGREY, 20000, "the grid's window narrower");
		await term.until(() => kinds(s) === "shell term", 20000, `the rows redrawn (${kinds(s)})`);
		/* each row ends at the window's new right edge: 321 - border 4 - margin 6 (the screen
		   gets the redraw in pieces, so the rows of the old width may show for a moment) */
		const edge = () => s.at(321 - 4 - 6 - 1, mid(rows(s)[0]));
		await term.until(() => kinds(s) === "shell term" && edge() === EDGE, 20000, `the rows' new edge (${edge()})`);
		assert.equal(edge(), EDGE);
		png("grid-screen-narrow.png");
	});

	test("a phone's screen: the grid's window is cut to its width", async () => {
		const pp = hub.open({ hello: { name: "phone", role: "term" } });
		const phone = new ScreenNode({
			image: false, ether: pp, nvram: machineNvram({ key: KEY }), width: 360, height: 640,
			conf: nodeConf({ role: "term", name: "phone", grid: G, key: KEY, screen: true }),
		});
		try {
			await phone.start();
			const p = phone.screen;
			await phone.until(() => kinds(p) === "shell term term", 60000, `the phone's rows (${kinds(p)})`);
			/* the window ends at the screen's edge, and so do its rows */
			assert.equal(p.at(360 - 4 - 6 - 1, mid(rows(p)[0])), EDGE);
			fs.writeFileSync(path.join(ROOT, "build", "grid-screen-phone.png"), p.png());
		} finally {
			phone.stop();
			pp.close();
		}
	});
});
