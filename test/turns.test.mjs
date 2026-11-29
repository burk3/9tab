// SPDX-License-Identifier: MIT
// A busy kernel still answers (node --test): two terminals on one
// in-process loop hub (host/ether.mjs), static addresses; one runs a
// program that never sleeps. Its host still gets turns of the event
// loop (host_yield, every TURNMS of host/kernel.mjs: timers fire, the
// other kernel runs), also when the program is a loop of system calls,
// and ip/ping to it and from it takes a millisecond or two (a turn
// every 20 ms would make it 10 ms and more). Needs build/9back-jit.wasm
// (TURNS_JIT=0: build/9back.wasm) and build/root.tar.gz.

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { Node, missing } from "./helpers/console.mjs";
import { createLoopHub } from "../host/ether.mjs";

const JIT = process.env.TURNS_JIT !== "0";
const skip = missing(JIT);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** median, 90th percentile and largest of ip/ping's round trips, ms */
function rtts(out) {
	const r = [...out.matchAll(/: rtt (\d+) µs/g)].map((m) => +m[1] / 1000).sort((a, b) => a - b);
	assert.ok(r.length >= 15, `ip/ping answered:\n${out}`);
	return { n: r.length, median: r[r.length >> 1], p90: r[Math.floor(r.length * 0.9)], max: r[r.length - 1] };
}
const fmt = (s) => `median ${s.median.toFixed(2)} ms, p90 ${s.p90.toFixed(2)}, max ${s.max.toFixed(2)} (${s.n} replies)`;

/**
 * Host turns while a and the test's own timers run for ms: the turns a
 * took, and how late the latest of a series of 5 ms timers fired.
 */
async function turns(k, ms) {
	const y0 = k.stats.yields, t0 = performance.now();
	let late = 0;
	while (performance.now() - t0 < ms) {
		const t = performance.now();
		await sleep(5);
		late = Math.max(late, performance.now() - t - 5);
	}
	return { perSec: (k.stats.yields - y0) / ((performance.now() - t0) / 1000), late };
}

describe("a busy kernel", { skip: skip ?? false }, () => {
	const hub = createLoopHub();
	/** @type {Node[]} */
	const n = [];
	before(async () => {
		for (const i of [0, 1]) n.push(new Node({ jit: JIT, ether: hub.open() }));
		await Promise.all(n.map((x) => x.start()));
		for (const [i, x] of n.entries())
			await x.run(`bind -a '#l0' /net; bind -a '#I0' /net; ip/ipconfig ether /net/ether0 10.9.0.${i + 1} 255.255.255.0`);
		await n[1].run("ip/ping -n 3 -i 50 10.9.0.1 >/dev/null >[2=1]");	/* ARP */
	});
	after(() => {
		for (const x of n) x.stop();
		hub.close();
	});

	test("a loop of system calls gives the host turns", async () => {
		/* bounded (2 M system calls, seconds), so that a kernel that starves its host only fails the test */
		n[0].k.input("dd -if /dev/zero -of /dev/null -bs 1 -count 1000000 >[2]/dev/null &\n");
		await sleep(300);
		const t = await turns(n[0].k, 1500);
		await n[0].run("wait", 120000);
		console.log(`# dd -bs 1 running: ${t.perSec.toFixed(0)} host turns/s, timers at most ${t.late.toFixed(1)} ms late`);
		assert.ok(t.perSec > 100, `${t.perSec} host turns a second`);
		assert.ok(t.late < 100, `a 5 ms timer fired ${t.late} ms late`);
	});

	test("ip/ping to and from a kernel that spins", async () => {
		const idle = rtts(await n[1].run("ip/ping -n 20 -i 50 10.9.0.1 >[2=1]", 60000));
		await n[0].run("{while(){}} &");
		const pid = (await n[0].run("echo $apid")).trim();
		await sleep(300);
		const t = await turns(n[0].k, 1000);
		const to = rtts(await n[1].run("ip/ping -n 20 -i 50 10.9.0.1 >[2=1]", 60000));
		const from = rtts(await n[0].run("ip/ping -n 20 -i 50 10.9.0.2 >[2=1]", 60000));
		await n[0].run(`echo kill >/proc/${pid}/note`);
		console.log(`# ping, idle: ${fmt(idle)}`);
		console.log(`# ping to the spinning kernel: ${fmt(to)}`);
		console.log(`# ping from the spinning kernel: ${fmt(from)}`);
		console.log(`# spinning: ${t.perSec.toFixed(0)} host turns/s, timers at most ${t.late.toFixed(1)} ms late`);
		assert.ok(t.perSec > 100, `${t.perSec} host turns a second`);
		assert.ok(t.late < 100, `a 5 ms timer fired ${t.late} ms late`);
		/* a 20 ms turn period gives medians of 10 ms and more */
		assert.ok(to.median < 6, `ping to the spinning kernel: ${fmt(to)}`);
		assert.ok(from.median < 6, `ping from the spinning kernel: ${fmt(from)}`);
	});
});
