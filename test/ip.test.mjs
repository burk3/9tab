// SPDX-License-Identifier: MIT
// The IP stack between two kernels (node --test): both boot with
// selftestip=N on one createLoopHub(), configure 10.9.0.N/24 on #l0 the
// way ip/ipconfig does, and run sys/src/9/wasm/selftestip.c (ARP, ICMP
// and ICMPv6 echo, UDP, TCP clean and lossy, short TCP calls, IL, no
// leaked conversations).  Then both must idle.
// Needs build/9back.wasm (node tools/build.mjs).

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { boot } from "../host/kernel.mjs";
import { createLoopHub } from "../host/ether.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WASM = path.join(ROOT, "build", "9back.wasm");
/** with no root and no nobootprompt, bootrc asks for the boot method (and waits there) */
const ASKED = (s) => /bootargs is \([^)]*\)\[\] $/.test(s);
const IDLEMS = 2000;

/** @param {number} ms */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function wasm() {
	if (!fs.existsSync(WASM)) throw new Error(`${WASM} is missing: run node tools/build.mjs`);
	return fs.readFileSync(WASM);
}

/** @param {Uint8Array} mac */
const hex = (mac) => [...mac].map((b) => b.toString(16).padStart(2, "0")).join("");

/**
 * Frame mangling shared by the ports of one hub, applied to every frame
 * sent while `on`: frame number i (counted over both ports) is dropped
 * when i % 50 == 17 (2%), and held back behind the port's next frame
 * when i % 23 == 5 (about 4% reordered).
 */
function mangler() {
	return { on: false, n: 0, dropped: 0, reordered: 0 };
}

/**
 * An ether port that passes frames through `m`.
 * @param {import("../host/ether.mjs").EtherPort} port
 * @param {ReturnType<typeof mangler>} m
 */
function mangled(port, m) {
	/** @type {Uint8Array|null} */
	let held = null;
	const flush = () => {
		if (held) port.send(held);
		held = null;
	};
	const w = {
		mac: port.mac,
		/** @type {((f: Uint8Array) => void)|null} */
		onframe: null,
		/** @param {Uint8Array} f */
		send(f) {
			if (!m.on) {
				flush();
				return port.send(f);
			}
			const i = m.n++;
			if (i % 50 === 17) {
				m.dropped++;
				return true;
			}
			if (i % 23 === 5 && !held) {
				held = f.slice();
				m.reordered++;
				setTimeout(flush, 1);
				return true;
			}
			const ok = port.send(f);
			flush();
			return ok;
		},
	};
	port.onframe = (f) => w.onframe?.(f);
	return w;
}

/**
 * Boot a kernel; resolves when until(text) holds.
 * @param {{conf: string, ether?: any, until: (t: string) => boolean, onLine?: (l: string) => void, ms?: number}} o
 */
async function start(o) {
	const dec = new TextDecoder();
	let text = "";
	let line = "";
	const k = await boot({
		wasm: wasm(),
		conf: o.conf,
		ether: o.ether,
		onConsole(b) {
			const s = dec.decode(b, { stream: true });
			text += s;
			line += s;
			let i;
			while ((i = line.indexOf("\n")) >= 0) {
				o.onLine?.(line.slice(0, i).replace(/\r$/, ""));
				line = line.slice(i + 1);
			}
		},
	});
	const ms = o.ms ?? 90000;
	const reached = new Promise((resolve, reject) => {
		const t0 = Date.now();
		const poll = setInterval(() => {
			if (o.until(text)) {
				clearInterval(poll);
				resolve(undefined);
			} else if (Date.now() - t0 > ms) {
				clearInterval(poll);
				reject(new Error(`timeout; console:\n${text}`));
			}
		}, 20);
		k.exited.then((r) => {
			clearInterval(poll);
			reject(new Error(`kernel exited: ${r.reason} ${r.message ?? ""}\n${text}`));
		});
	});
	reached.catch(() => {});	/* stopping a kernel that never got there is no error */
	return { k, reached, text: () => text.replace(/\r\n/g, "\n") };
}

/** host_idle parks per second over ms (each is one host wakeup) */
async function idleRate(k, ms) {
	const i0 = k.stats.idles, s0 = k.stats.switches, t0 = performance.now();
	await sleep(ms);
	const dt = (performance.now() - t0) / 1000;
	return { idles: (k.stats.idles - i0) / dt, switches: (k.stats.switches - s0) / dt };
}

let baseline = { idles: 0, switches: 0 };

test("no ether port: no #l0, one line", async (t) => {
	const n = await start({ conf: "console=0\n", until: ASKED });
	t.after(() => n.k.stop());
	await n.reached;
	const out = n.text();
	const lines = out.split("\n").filter((l) => /#l0|ether/.test(l));
	assert.deepEqual(lines, ["#l0: wasm: the host has no ether port; no interface"]);
	baseline = await idleRate(n.k, IDLEMS);
	console.log(`# idle without the stack: ${baseline.idles.toFixed(0)} host wakeups/s, ${baseline.switches.toFixed(0)} switches/s`);
});

test("two kernels: arp, icmp, udp, tcp, il over #l0", async (t) => {
	const hub = createLoopHub();
	const nodes = [];
	t.after(() => {
		for (const n of nodes) n.k.stop();
		hub.close();
	});
	const m = mangler();
	const ports = [hub.open(), hub.open()];
	const ethers = ports.map((p) => mangled(p, m));
	const done = (t) => t.includes("selftestip: done,");
	/** @type {Record<string, number>} host queue drops when lossy mode started/stopped */
	const marks = {};
	for (const i of [0, 1]) {
		nodes.push(await start({
			conf: `console=0\nselftestip=${i + 1}\n`,
			ether: ethers[i],
			until: done,
			onLine(l) {
				if (/stuck|FAIL|^selftestip:   /.test(l)) console.log(`# node ${i + 1}: ${l}`);
				if (l === "selftestip: lossy on") {
					m.on = true;
					marks.on = nodes.reduce((a, n) => a + n.k.stats.ether.rxDropped, 0);
				}
				if (l === "selftestip: lossy off") {
					m.on = false;
					marks.off = nodes.reduce((a, n) => a + n.k.stats.ether.rxDropped, 0);
				}
			},
		}));
	}
	const settled = await Promise.allSettled(nodes.map((n) => n.reached));
	if (settled.some((s) => s.status === "rejected")) {
		assert.fail(settled.map((s, i) => `node ${i + 1}: ${s.status === "rejected" ? s.reason.message : "ok\n" + nodes[i].text()}`).join("\n"));
	}
	const [o1, o2] = nodes.map((n) => n.text());
	const line = (out, name) => {
		const r = out.match(new RegExp(`^selftestip: ${name} .*$`, "m"));
		assert.ok(r, `no selftestip line for ${name}:\n${out}`);
		return r[0];
	};
	for (const [i, out] of [o1, o2].entries()) {
		const ip = `10.9.0.${i + 1}`;
		const peer = i === 0 ? ports[1] : ports[0];
		assert.match(line(out, "ifc"), new RegExp(`^selftestip: ifc ok: #I/ipifc/0 ${ip.replace(/\./g, "\\.")}/24 fe80::\\S+/64 ea ${hex(ports[i].mac)}`));
		assert.match(line(out, "ping"), /^selftestip: ping ok/);
		// the peer's MAC, resolved by ARP, in #I/arp
		assert.match(line(out, "arp"), new RegExp(`^selftestip: arp ok: ether OK 10\\.9\\.0\\.${2 - i} ${hex(peer.mac)}$`));
		assert.match(line(out, "udp"), /^selftestip: udp ok: .* 64 1472 4000$/);
		assert.match(line(out, "tcp convs"), /^selftestip: tcp convs ok: \d+ allocated, 0 not Closed/);
		assert.match(line(out, "il convs"), /^selftestip: il convs ok/);
		assert.match(out, /^selftestip: done, 0 failures$/m);
		assert.doesNotMatch(out, /FAIL|panic|stuck|double sleep|locks held/);
	}
	assert.match(line(o2, "ping6"), /^selftestip: ping6 ok: \d+ sent, 3 replies/);
	for (const what of ["tcp", "tcp lossy", "il"]) {
		assert.match(line(o2, what), new RegExp(`^selftestip: ${what} ok: sent \\d+ bytes sum (\\w+); recv \\d+ bytes .* sum (\\w+)$`));
		assert.match(line(o1, `${what.split(" ")[0]} server`), /ok/);
	}
	// each direction's data arrived intact: sums agree across the nodes
	const sums = (l) => l.match(/sum (\w+);.* sum (\w+)$/).slice(1);
	const [csent, crecv] = sums(line(o2, "tcp"));
	const [ssent, srecv] = sums(line(o1, "tcp server"));
	assert.equal(csent, srecv);
	assert.equal(ssent, crecv);
	assert.match(line(o2, "tcp short"), /^selftestip: tcp short ok: 50 of 50 calls/);
	assert.match(line(o1, "tcp listener"), /^selftestip: tcp listener ok: 53 calls/);
	assert.ok(m.dropped > 0 && m.reordered > 0, `mangler: ${JSON.stringify(m)}`);

	for (const what of ["tcp", "tcp lossy", "il"])
		console.log(`# ${line(o2, `${what} duplex:`).replace(/^selftestip: /, "")}`);
	console.log(`# lossy run: hub dropped ${m.dropped} and reordered ${m.reordered} of ${m.n} frames; ` +
		`host queue drops ${marks.on ?? 0} before, ${(marks.off ?? 0) - (marks.on ?? 0)} during`);
	console.log(`# ${line(o2, "tcp short").replace(/^selftestip: /, "")}`);
	console.log(`# ${line(o2, "ping").replace(/^selftestip: /, "")}`);
	for (const [i, n] of nodes.entries())
		console.log(`# node ${i + 1} ether: ${JSON.stringify(n.k.stats.ether)}`);

	// an idle kernel with the stack up idles (once user mode has booted to bootrc's question)
	for (let i = 0; i < 300 && !nodes.every((n) => ASKED(n.text())); i++) await sleep(100);
	await sleep(500);
	const rates = await Promise.all(nodes.map((n) => idleRate(n.k, IDLEMS)));
	for (const [i, r] of rates.entries()) {
		console.log(`# node ${i + 1} idle with the stack up: ${r.idles.toFixed(0)} host wakeups/s, ${r.switches.toFixed(0)} switches/s (without the stack: ${baseline.idles.toFixed(0)}, ${baseline.switches.toFixed(0)})`);
		assert.ok(r.idles < 400 && r.switches < 400, `node ${i + 1} does not idle: ${JSON.stringify(r)}`);
	}
});
