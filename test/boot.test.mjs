// SPDX-License-Identifier: MIT
// Boot the kernel under Node and check its console (node --test).
// Needs build/9back.wasm (node tools/build.mjs).

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { boot } from "../host/kernel.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WASM = path.join(ROOT, "build", "9back.wasm");
/*
 * proc 0 goes on to user mode: initcode, /boot/boot, paqfs, bootrc;
 * with no root (no host file server, no nobootprompt) bootrc asks for
 * the boot method, as 9front does
 */
const PROMPT = /bootargs is \(host, tcp, tls, il, local!device\)\[\] $/;

/**
 * Boot with conf; call onText(all output so far, kernel) on output;
 * resolve with the output once until(text) holds.
 */
async function run(conf, until, onText = () => {}, ms = 30000) {
	if (!fs.existsSync(WASM)) throw new Error(`${WASM} is missing: run node tools/build.mjs`);
	const dec = new TextDecoder();
	let text = "";
	let k;
	const done = new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(`timeout; console:\n${text}`)), ms);
		boot({
			wasm: fs.readFileSync(WASM),
			conf,
			onConsole(b) {
				text += dec.decode(b, { stream: true });
				onText(text, k);
				if (until(text)) {
					clearTimeout(timer);
					resolve(text);
				}
			},
		}).then((kk) => {
			k = kk;
			k.exited.then((r) => {
				clearTimeout(timer);
				reject(new Error(`kernel exited: ${r.reason} ${r.message ?? ""}\n${text}`));
			});
		}, reject);
	});
	const out = await done;
	const stats = k.stats;
	k.stop();
	return { out: out.replace(/\r\n/g, "\n"), stats };
}

test("boot reaches bootrc's question; !rc is a shell in the boot namespace", async () => {
	let sent = false;
	const { out } = await run("console=0\n", (t) => sent && /\n% $/.test(t), (t, k) => {
		if (!sent && k && PROMPT.test(t)) {
			sent = true;
			k.input("!rc\n");
		}
	});
	assert.match(out, /^bootfs: /m);
	assert.match(out, /\nPlan 9\n/);
	assert.match(out, /\d+M memory: \d+M kernel data, \d+M user/);
	assert.doesNotMatch(out, /panic/);
});

test("kernel self-test", async () => {
	let sent = false;
	const { out, stats } = await run("console=0\nselftest=1\n", (t) => PROMPT.test(t), (t, k) => {
		if (!sent && k && t.includes("selftest: cons: waiting for a line")) {
			sent = true;
			k.input("hello 9back\n");
		}
	});
	const line = (name) => {
		const m = out.match(new RegExp(`^selftest: ${name} .*$`, "m"));
		assert.ok(m, `no selftest line for ${name}:\n${out}`);
		return m[0];
	};

	// (a) banner and memory summary
	assert.match(out, /\nPlan 9\n/);
	assert.match(out, /\d+M memory: \d+M kernel data, \d+M user/);

	// print's verbs agree with the type model (long 32, vlong/pointers 64)
	assert.match(line("fmt"), /^selftest: fmt ok/);

	// (b) sleepers wake in order, each after at least its period
	const sl = line("sleep");
	assert.match(sl, /^selftest: sleep ok/);
	const took = [...sl.matchAll(/ (\d+):(\d+\.\d+)/g)].map((m) => [Number(m[1]), Number(m[2])]);
	assert.equal(took.length, 5);
	for (let i = 0; i < took.length; i++) {
		const [period, ms] = took[i];
		assert.ok(ms >= period && ms < period + 40, `sleep ${period} ms took ${ms} ms`);
		if (i > 0) assert.ok(took[i - 1][0] < period, `wake order ${sl}`);
	}

	// (c) waserror/error/nexterror
	assert.match(line("error"), /^selftest: error ok/);
	// locals set after waserror() and read in the handler (tools/sjlj.mjs)
	assert.match(line("stale"), /^selftest: stale ok/);

	// (d) ping-pong, with its rate
	const pp = line("pingpong");
	assert.match(pp, /^selftest: pingpong ok: 10000 handoffs in \d+ ms, \d+ handoffs\/s/);
	const rate = Number(pp.match(/(\d+) handoffs\/s/)[1]);
	console.log(`# ${pp.replace(/^selftest: /, "")}; ${stats.switches} host switches in all`);
	assert.ok(rate > 1000, pp);

	// (e) a kproc's stack id is freed by the host and reused
	const ex = line("exit").match(/^selftest: exit ok: stack (\d+) freed, then (\d+)$/);
	assert.ok(ex, line("exit"));
	const id = Number(ex[1]);
	const ev = stats.events.map(([what, n]) => `${what} ${n}`);
	const freed = ev.lastIndexOf(`free ${id}`);
	assert.ok(freed > 0 && ev.slice(0, freed).includes(`start ${id}`), `events: ${ev.join(", ")}`);
	assert.ok(ev.some((e, i) => e.startsWith("free ") && ev.indexOf(e.replace("free", "start"), i) > i),
		`no stack id reused: ${ev.join(", ")}`);
	assert.ok(stats.started >= 8, `only ${stats.started} stacks started`);

	// (f) console input through the uart
	assert.match(out, /^selftest: cons ok: read 'hello 9back'$/m);

	assert.match(out, /^selftest: done, 0 failures$/m);
	assert.doesNotMatch(out, /panic|FAIL/);
});
