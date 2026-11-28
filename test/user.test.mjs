// SPDX-License-Identifier: MIT
// User mode: boot the kernel, drive rc on its console, run 9front arm64
// binaries from the release seed and the test programs of test/guest
// (node --test).  Needs build/9back.wasm (node tools/build.mjs).
//
// The console is the raw uart (kbdfs=0), so the output is exactly what
// the commands print; one test types to kbdfs instead.

import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { boot } from "../host/kernel.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WASM = path.join(ROOT, "build", "9back.wasm");
const WASMJIT = path.join(ROOT, "build", "9back-jit.wasm");
const PROMPT = "% ";

/**
 * The kernel's console as an expect-style session: run() types a
 * command line and returns what was printed before the next prompt.
 */
export class Session {
	/** @param {boolean} [jit] the kernel with kwemu's JIT tier, enabled */
	constructor(jit = false) {
		this.jit = jit;
		this.text = "";
		this.dec = new TextDecoder();
		/** @type {Array<() => void>} */
		this.waiters = [];
		this.k = null;
		this.exit = null;
	}

	async start(conf, opts = {}) {
		const wasm = this.jit ? WASMJIT : WASM;
		if (!fs.existsSync(wasm)) throw new Error(`${wasm} is missing: run node tools/build.mjs`);
		const t0 = performance.now();
		this.k = await boot({
			wasm: fs.readFileSync(wasm),
			conf,
			jit: this.jit,
			...opts,
			onConsole: (b) => {
				this.text += this.dec.decode(b, { stream: true }).replace(/\r\n/g, "\n");
				for (const w of this.waiters.splice(0)) w();
			},
		});
		this.k.exited.then((r) => {
			this.exit = r;
			for (const w of this.waiters.splice(0)) w();
		});
		await this.until((t) => t.endsWith(PROMPT), 0, 60000);
		this.bootms = performance.now() - t0;
		return this;
	}

	/** wait until pred(console text since from) holds */
	until(pred, from = 0, ms = 30000) {
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error(`timeout; console since the command:\n${this.text.slice(from)}`)), ms);
			const check = () => {
				if (this.exit) {
					clearTimeout(timer);
					reject(new Error(`kernel exited: ${this.exit.reason} ${this.exit.message ?? ""}\n${this.text.slice(from)}`));
					return;
				}
				const t = this.text.slice(from);
				if (pred(t)) {
					clearTimeout(timer);
					resolve(t);
				} else
					this.waiters.push(check);
			};
			check();
		});
	}

	/** type a command; the output up to the next prompt */
	async run(line, ms = 30000) {
		const from = this.text.length;
		this.k.input(line + "\n");
		const t = await this.until((t) => t.endsWith(PROMPT), from, ms);
		return t.slice(0, -PROMPT.length);
	}

	stop() {
		this.k?.stop();
	}
}

/* the whole suite twice: kwemu interpreting, then with its JIT */
for (const jit of [false, true]) describe(jit ? "jit" : "interpreter", () => {

const sh = new Session(jit);


before(async () => {
	await sh.start("console=0\nkbdfs=0\n");
	console.log(`# ${jit ? "jit" : "interpreter"}: boot to the rc prompt: ${sh.bootms.toFixed(0)} ms`);
});
after(() => sh.stop());

test("rc builtins and externals", async () => {
	assert.equal(await sh.run("echo hello, world"), "hello, world\n");
	assert.equal(await sh.run("/bin/echo -n a; echo b"), "ab\n");
	// as on 9front: ls cleans '#/' to '#'
	assert.equal(await sh.run("ls '#/'"), "ls: #: unknown device in # filename\n");
	const ls = await sh.run("cd '#/'; ls; cd /");
	for (const d of ["boot", "dev", "env", "proc", "srv"]) assert.match(ls, new RegExp("^" + d + "$", "m"));
	assert.match(await sh.run("ls '#c'"), /^'#c\/cons'$/m);
	assert.match(await sh.run("ls /bin"), /^\/bin\/rc$/m);
	assert.equal(await sh.run("cat /dev/user; echo"), "glenda\n");
	assert.match(await sh.run("cat /dev/time"), /^\s*\d{10}\s+\d+\s+\d+\s+\d+/);
	assert.equal(await sh.run("echo -n $sysname | wc -c"), await sh.run("cat /dev/sysname | wc -c"));
});

test("pipelines, redirections into /env, here documents", async () => {
	assert.match(await sh.run("echo a b c | wc"), /^\s+1\s+3\s+6\n$/);
	assert.equal(await sh.run("echo one two | sed 's/one/1/' | wc -w"), "      2\n");
	assert.equal(await sh.run("echo -n stored >/env/xyz; cat /env/xyz; echo"), "stored\n");
	assert.equal(await sh.run("rc -c 'echo $xyz'"), "stored\n");	// a new rc imports it
	assert.equal(await sh.run("echo -n more >>/env/xyz; cat /env/xyz; echo"), "storedmore\n");
	assert.equal(await sh.run("x=here; cat <<EOF\nline 1\nline $x\nEOF"), "\t\t\tline 1\nline here\n");	// a continuation prompt (tab) per line typed
	assert.equal(await sh.run("{echo out; echo err >[1=2]} >[2=1] | wc -l"), "      2\n");
});

test("for, fn, backquote, ~, $status, background jobs", async () => {
	assert.equal(await sh.run("for(i in 1 2 3) echo -n $i; echo"), "123\n");
	assert.equal(await sh.run("fn double { echo $1 $1 }; double x"), "x x\n");
	assert.equal(await sh.run("n=`{seq 1 5}; echo $#n $n(3)"), "5 3\n");
	assert.equal(await sh.run("if(~ abc a*) echo match"), "match\n");
	assert.match(await sh.run("ls /nonexistent; echo status $status"), /^ls: \/nonexistent: file does not exist: '\/nonexistent'\nstatus ls \d+: errors\n$/);
	assert.equal(await sh.run("test -d /dev; echo $status"), "\n");
	assert.match(await sh.run("test -f /dev; echo $status"), /^test \d+: false\n$/);
	assert.equal(await sh.run("sleep 1 & sleep 1 & wait; echo both done"), "both done\n");
	assert.match(await sh.run("sleep 2 & echo $apid; wait"), /^\d+\n$/);
});

test("ps and /proc", async () => {
	const ps = await sh.run("ps");
	assert.match(ps, /^glenda\s+1\s+\d+:\d\d\s+\d+:\d\d\s+\d+K\s+\w+\s+rc$/m);
	assert.match(ps, /^glenda\s+\d+\s+\d+:\d\d\s+\d+:\d\d\s+\d+K\s+Pread\s+ps$/m);
	const pid = (await sh.run("echo $pid")).trim();
	assert.match(await sh.run(`cat /proc/${pid}/status`), /^rc\s+glenda\s+\w+(\s+\d+){9}/);
	const seg = await sh.run(`cat /proc/${pid}/segment`);
	for (const s of ["Stack", "Text", "Data", "Bss"]) assert.match(seg, new RegExp("^" + s + "\\b", "m"));
	assert.match(seg, /^Text\s+R\s+10000\s/m);
	assert.match(await sh.run(`cat /proc/${pid}/ns`), /^bind -a '#c' \/dev$/m);
	assert.match(await sh.run(`cat /proc/${pid}/fd`), /^\s+0 r\s+t\s+0 .*\/dev\/cons$/m);
	assert.match(await sh.run(`cat /proc/${pid}/args; echo`), /rc/);
});

/* each test program prints NAME: ok on success (test/guest) */
const guests = ["forkwait", "shmem", "threads", "notes", "fmt", "seg", "mem", "recurse", "fileops", "timeops", "sleeptime", "pipetest"];
/* these print the same on real 9front (test/guest/bin/NAME.9front) */
const same = new Set(["forkwait", "fmt", "recurse", "seg", "mem", "threads", "shmem"]);
for (const g of guests) {
	test(`guest ${g}`, async () => {
		const out = await sh.run(`/bin/${g}`, 60000);
		assert.match(out, new RegExp("^" + g + ": ok", "m"), out);
		assert.doesNotMatch(out, /FAIL/);
		const ref = path.join(ROOT, "test", "guest", "bin", `${g}.9front`);
		if (same.has(g) && fs.existsSync(ref))
			assert.equal(out, fs.readFileSync(ref, "utf8"), "differs from real 9front");
	});
}

test("guest execargs: long argv and a large environment", async () => {
	assert.match(await sh.run("/bin/execargs", 60000), /^execargs: ok argc 2002 sum 8760132 env 100000$/m);
});

test("a nil dereference: suicide message, Broken, killable", async () => {
	const out = await sh.run("nilderef; echo status $status");
	assert.match(out, /^nilderef (\d+): suicide: sys: trap: fault read addr=0x0 pc=0x[0-9a-f]+$/m);
	const pid = out.match(/^nilderef (\d+):/m)[1];
	assert.match(out, new RegExp(`^status nilderef ${pid}: sys: trap: fault read addr=0x0 pc=0x[0-9a-f]+$`, "m"));
	assert.match(await sh.run("ps"), new RegExp(`^glenda\\s+${pid}\\s.*Broken\\s+nilderef$`, "m"));
	await sh.run(`echo kill >/proc/${pid}/ctl`);
	await sh.run("sleep 0");
	assert.doesNotMatch(await sh.run("ps"), /Broken/);
});

test("a CPU-bound program does not stop the console", async () => {
	const t0 = performance.now();
	await sh.run("spin 3 &");
	assert.equal(await sh.run("echo alive"), "alive\n");
	const dt = performance.now() - t0;
	assert.ok(dt < 1500, `console answered after ${dt.toFixed(0)} ms`);
	assert.match(await sh.run("ps"), /\s(Ready|Running)\s+spin$/m);
	assert.match(await sh.run("wait", 10000), /^spin: done/m);
});

test("numbers", async () => {
	const lines = [];
	lines.push(...(await sh.run("sysbench 200000", 60000)).trim().split("\n"));
	const t0 = performance.now();
	await sh.run("for(i in `{seq 1 200}) /bin/echo -n", 60000);
	const forkexec = 200 / ((performance.now() - t0) / 1000);
	lines.push(`rc fork+exec+wait of /bin/echo: ${forkexec.toFixed(0)}/s`);
	lines.push((await sh.run("pipetest", 60000)).trim().split("\n")[0]);
	lines.push((await sh.run("cpubench 100000000", 120000)).trim());
	for (const l of lines) console.log(`# ${jit ? "jit" : "interpreter"}: ${l}`);
	if (jit)
		console.log(`# jit: ${sh.k.jit.compiled} blocks compiled in ${sh.k.jit.compileMs.toFixed(0)} ms`);
});

test("kbdfs: echo and line editing on the console", async () => {
	const s = await new Session(jit).start("console=0\n");
	try {
		const from = s.text.length;
		for (const c of "echo typo\bed\n") {
			s.k.input(c);
			await new Promise((r) => setTimeout(r, 5));
		}
		const t = await s.until((t) => t.endsWith(PROMPT), from);
		assert.match(t, /typed\n% $/);
	} finally {
		s.stop();
	}
});

});
