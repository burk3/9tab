// SPDX-License-Identifier: MIT
// User mode: boot the kernel the stock way onto the shell-node root image
// (test/helpers/console.mjs), drive rc on its console through kbdfs, run
// 9front arm64 binaries from the image and the test programs of
// test/guest, which the test puts in glenda's $home/bin/arm64 (bound on
// /bin by her profile) in the host's tree before the boot (node --test).
// Needs build/9back.wasm (node tools/build.mjs) and build/root.tar.gz
// (node tools/mkseedroot.mjs).

import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { Node, missing, ROOT, PROMPT } from "./helpers/console.mjs";

const GUESTS = path.join(ROOT, "test", "guest", "bin");

/** the guest programs, in /usr/glenda/bin/arm64 of the tree */
function addGuests(tree) {
	for (const f of fs.readdirSync(GUESTS)) {
		if (f.includes(".")) continue;
		tree.writeFile(`/usr/glenda/bin/arm64/${f}`, new Uint8Array(fs.readFileSync(path.join(GUESTS, f))), { mode: 0o775, uid: "glenda", gid: "glenda" });
	}
}

/* the whole suite twice: kwemu interpreting, then with its JIT */
for (const jit of [false, true]) describe(jit ? "jit" : "interpreter", { skip: missing(jit) ?? false }, () => {

const sh = new Node({ jit, tree: addGuests });

before(async () => {
	await sh.start();
	console.log(`# ${jit ? "jit" : "interpreter"}: boot() to the glenda prompt: ${sh.bootms.toFixed(0)} ms`);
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
	// typed line by line, each after rc's continuation prompt (a tab)
	const from = sh.text.length;
	for (const l of ["x=here; cat <<EOF", "line 1", "line $x"]) {
		sh.k.input(l + "\n");
		await sh.until((t) => t.endsWith(l + "\n\t"), from);
	}
	assert.equal(await sh.type("EOF"), "line 1\nline here\n");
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
	assert.match(ps, /^glenda\s+1\s+\d+:\d\d\s+\d+:\d\d\s+\d+K\s+\w+\s+bootrc$/m);
	assert.match(ps, /^glenda\s+\d+\s+\d+:\d\d\s+\d+:\d\d\s+\d+K\s+\w+\s+rc$/m);
	assert.match(ps, /^glenda\s+\d+\s+\d+:\d\d\s+\d+:\d\d\s+\d+K\s+Pread\s+ps$/m);
	const pid = (await sh.run("echo $pid")).trim();
	assert.match(await sh.run(`cat /proc/${pid}/status`), /^rc\s+glenda\s+\w+(\s+\d+){9}/);
	const seg = await sh.run(`cat /proc/${pid}/segment`);
	for (const s of ["Stack", "Text", "Data", "Bss"]) assert.match(seg, new RegExp("^" + s + "\\b", "m"));
	assert.match(seg, /^Text\s+R\s+10000\s/m);
	assert.match(await sh.run(`cat /proc/${pid}/ns`), /^bind  '#c' \/dev$/m);
	assert.match(await sh.run(`cat /proc/${pid}/fd`), /^\s+0 r\s+M\s+\d+ .*\/dev\/cons$/m);
	assert.match(await sh.run(`cat /proc/${pid}/args; echo`), /rc/);
});

/* each test program prints NAME: ok on success (test/guest); run by path: /bin/fmt is 9front's */
const guests = ["forkwait", "shmem", "threads", "notes", "fmt", "seg", "mem", "recurse", "fileops", "timeops", "sleeptime", "pipetest"];
/* these print the same on real 9front (test/guest/bin/NAME.9front) */
const same = new Set(["forkwait", "fmt", "recurse", "seg", "mem", "threads", "shmem"]);
for (const g of guests) {
	test(`guest ${g}`, async () => {
		const out = await sh.run(`$home/bin/arm64/${g}`, 60000);
		assert.match(out, new RegExp("^" + g + ": ok", "m"), out);
		assert.doesNotMatch(out, /FAIL/);
		const ref = path.join(ROOT, "test", "guest", "bin", `${g}.9front`);
		if (same.has(g) && fs.existsSync(ref))
			assert.equal(out, fs.readFileSync(ref, "utf8"), "differs from real 9front");
	});
}

test("guest execargs: long argv and a large environment", async () => {
	assert.match(await sh.run("$home/bin/arm64/execargs", 60000), /^execargs: ok argc 2002 sum 8760132 env 100000$/m);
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
	/* the guest program, not 9front's spin (the model checker, /bin/spin) */
	await sh.run("$home/bin/arm64/spin 3 &");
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

test("kbdfs: echo and line editing, typed a key at a time", async () => {
	const from = sh.text.length;
	for (const c of "echo typo\bed\n") {
		sh.k.input(c);
		await new Promise((r) => setTimeout(r, 5));
	}
	const t = await sh.until((t) => t.endsWith(PROMPT), from);
	assert.equal(t, "echo typo\bed\ntyped\n" + PROMPT);
});

});
