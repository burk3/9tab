// SPDX-License-Identifier: MIT
// The stock 9front boot onto the host-served root (node --test):
// /boot/boot -> paqfs bootfs.paq -> bootrc -> host method (#Z/9p as
// /srv/boot) -> /arm64/init -> cpurc/termrc -> glenda's console shell,
// in both service modes.  Needs build/9back.wasm (node tools/build.mjs)
// and build/root.tar.gz (node tools/mkseedroot.mjs, from the seed).

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { gunzipSync } from "node:zlib";
import { Node, missing, IMAGE, PROMPT } from "./helpers/console.mjs";
import { untar } from "../host/tar.mjs";
import { diskFiles } from "../host/rootdisk.mjs";
import { parseManifest } from "../host/rootfiles.mjs";

/* ROOT_JIT=1: the same tests on the JIT kernel (build/9back-jit.wasm) */
const JIT = process.env.ROOT_JIT === "1";
const skip = missing(JIT);
if (skip) console.log(`# skipped: ${skip}`);

/** names directly in /arm64/bin of the image and its manifest (what ls /bin shows from there) */
function imageBinCount() {
	let n = 0;
	for (const e of untar(new Uint8Array(gunzipSync(fs.readFileSync(IMAGE)))))
		if (/^arm64\/bin\/[^/]+$/.test(e.name)) n++;
	const files = diskFiles(IMAGE);
	if (files) for (const e of parseManifest(files.manifest)) if (/^\/arm64\/bin\/[^/]+$/.test(e.path)) n++;
	return n;
}

for (const service of /** @type {const} */ (["terminal", "cpu"])) describe(`${service}${JIT ? " (JIT)" : ""}`, { skip: !!skip }, () => {
	const n = new Node({ service, jit: JIT });
	before(async () => {
		await n.start();
		console.log(`# ${service}: boot() to the glenda prompt: ${n.bootms.toFixed(0)} ms (image load ${n.loadms.toFixed(0)} ms); ` +
			`${n.bootreads.treads} Treads, ${n.bootreads.bytes} bytes read from the host`);
	});
	after(() => n.stop());

	test("the boot asked nothing and came up as glenda", async () => {
		assert.doesNotMatch(n.text, /bootargs is|user\[|authid:|authdom:|password:|secstore|panic/);
		assert.match(n.text, /^bootfs: /m);	/* paqfs mounted bootfs.paq */
		assert.equal(await n.run("cat /dev/user; echo; cat /dev/hostowner; echo"), "glenda\nglenda\n");
		assert.equal(await n.run("echo $service"), service + "\n");
	});

	test("ns: the stock layout", async () => {
		const ns = await n.run("ns");
		for (const l of [
			"bind  '#c' /dev", "bind  '#d' /fd", "bind -c '#e' /env", "bind  '#p' /proc", "bind -c '#s' /srv",
			"mount -C /srv/boot /root", "mount -a /srv/boot /", "mount -a /srv/slashn /n", "mount -a /srv/slashmnt /mnt",
			"bind  /arm64/bin /bin", "bind  /root/rc /rc", "bind -a /rc/bin /bin",
			"mount -b /srv/cons /dev", "mount  /srv/factotum /mnt/factotum factotum",
			"mount -a /srv/cs /net", "mount -a /srv/dns /net", "bind -a '#t' /dev", "bind -a '#Z' /dev",
		]) assert.ok(ns.split("\n").some((x) => x.trimEnd() === l), `no "${l}" in ns:\n${ns}`);
		assert.match(ns, /^bind -c \S*\/usr\/glenda\/tmp \/tmp\s*$/m);
		assert.match(ns, /^cd \/usr\/glenda$/m);
	});

	test("every binary comes from the image", async () => {
		assert.equal((await n.run("ls /arm64/bin | wc -l")).trim(), String(imageBinCount()));
		assert.match(await n.run("ls -l /bin/rc"), /^--rwxrwxr-x M \d+ sys\s+sys\s+\d+ .* \/bin\/rc$/m);
		assert.match(await n.run("cat /proc/$pid/fd | sed -n 2p"), /\/dev\/cons\n$/);
	});

	test("tools from the root", async () => {
		assert.equal(await n.run("echo 3 1 2 | tr ' ' '\\012' | sort -n | awk '{s=s $1} END {print s}'"), "123\n");
		assert.equal(await n.run("echo hello world | sed 's/world/9back/' | grep -c 9back"), "1\n");
		assert.equal(await n.run("cd /tmp; mkdir -p tg/d; echo payload >tg/d/f; tar cf - tg | gzip >tg.tgz; rm -rf tg; gunzip <tg.tgz | tar xf -; cat tg/d/f; rm -rf tg tg.tgz; cd"), "payload\n");
		assert.equal(await n.run("cd /tmp; echo one >edf; echo two >>edf; {echo 2s/two/TWO/; echo w; echo q} | ed edf; cat edf; rm edf; cd"), "8\n8\none\nTWO\n");
		assert.match(await n.run("date"), /^\w{3} \w{3} [ \d]\d \d\d:\d\d:\d\d \w+ 20\d\d\n$/);
		assert.match(await n.run("ps"), /^glenda\s+\d+\s.*\bfactotum$/m);
		assert.match(await n.run("cat /dev/kmesg"), /Plan 9/);
		assert.match(await n.run("lc /rc/bin | sed 1q"), /\S/);
		assert.match(await n.run("psu | grep -c kbdfs"), /^[1-9]\d*\n$/);
		const srv = (await n.run("ls -p /srv")).split("\n");
		for (const s of ["boot", "cons", "cs", "dns", "factotum", "slashn", "slashmnt", "mntexport"]) assert.ok(srv.includes(s), `no /srv/${s}`);
		// rc scripts: kill prints the kill commands, broke lists broken procs (none)
		assert.match(await n.run("kill kbdfs"), /^@\{echo kill>\/proc\/\d+\/note\} # kbdfs$/m);
		assert.equal(await n.run("broke"), "");
	});

	test("factotum and the nvram", async () => {
		const ctl = await n.run("cat /mnt/factotum/ctl");
		if (service === "cpu") {
			// the dp9ik key from #Z/nvram: check its shape, never print it
			const m = ctl.match(/^key proto=dp9ik user=glenda dom=9back !hex\? !password\?$/m);
			assert.ok(m, `no dp9ik key line of the expected shape (${ctl.split("\n").length - 1} lines)`);
			assert.equal(await n.run("ls -l '#Z/nvram' | awk '{print $1, $6}'"), "--rw-rw---- 128\n");
		} else {
			assert.equal(ctl, "");
			assert.equal(await n.run("test -e '#Z/nvram' || echo none"), "none\n");
		}
	});

	test("files: create, write, read back, remove under /usr/glenda and /tmp", async () => {
		for (const d of ["/usr/glenda", "/tmp"]) {
			assert.equal(await n.run(`echo data >${d}/f9; cat ${d}/f9; ls -l ${d}/f9 | awk '{print $1, $4, $5}'; rm ${d}/f9; test -e ${d}/f9 || echo gone`),
				"data\n--rw-rw-r-- glenda glenda\ngone\n");
		}
		assert.match(n.fs.tree.walk("/usr/glenda/tmp") ? "ok" : "", /ok/);
	});

	test("permissions: groups from /adm/users, as on 9front", async () => {
		// glenda is in sys (/adm/users), so /arm64/bin (775 sys sys) is writable, as on stock 9front
		assert.equal(await n.run("touch /arm64/bin/zz && echo wrote; rm -f /arm64/bin/zz"), "wrote\n");
		// none is in no group: the same write is refused by the file server
		const none = await n.run("auth/none rc -c 'cat /dev/user; echo; touch /arm64/bin/zz; touch /usr/glenda/zz; echo x >/tmp/zz' >[2=1]");
		assert.match(none, /^none\n/);
		assert.match(none, /touch: \/arm64\/bin\/zz: cannot create: permission denied/);
		assert.match(none, /touch: \/usr\/glenda\/zz: cannot create: permission denied/);
		// the image's own read-only directory refuses glenda too
		assert.match(await n.run("touch /root/tmp/zz >[2=1]"), /permission denied/);
	});

	test("the console: echo, editing, ^D, a 100-line paste, Delete", async () => {
		// backspace and ^U are kbdfs's line editing; the echo shows the edit
		let from = n.text.length;
		n.k.input("echo typo\bed\n");
		assert.match(await n.until((t) => t.endsWith(PROMPT), from), /\ntyped\n9b% $/);
		from = n.text.length;
		n.k.input("echo junk\x15echo clean\n");
		assert.match(await n.until((t) => t.endsWith(PROMPT), from), /\nclean\n9b% $/);
		// ^D at the start of a line is end of file
		from = n.text.length;
		n.k.input("cat\n");
		await n.until((t) => t === "cat\n", from);
		n.k.input("abc\n");
		await n.until((t) => t === "cat\nabc\nabc\n", from);
		n.k.input("\x04");
		await n.until((t) => t.endsWith(PROMPT), from);
		// a paste arrives in one console read: every line, every first character
		let paste = "";
		// (the output pN never occurs in the echo of "echo p^N"; echo and
		// output interleave, as on a real serial console)
		for (let i = 1; i <= 100; i++) paste += `echo p^${i}\n`;
		from = n.text.length;
		const t0 = performance.now();
		n.k.input(paste);
		const t = await n.until((t) => t.includes("p100\n") && t.endsWith(PROMPT), from, 60000);
		const ms = performance.now() - t0;
		for (let i = 1; i <= 100; i++) assert.ok(t.includes(`p${i}\n`), `output of line ${i} lost`);
		assert.doesNotMatch(t, /not found|does not exist|syntax error/);
		console.log(`# ${service}: a 100-line paste ran in ${ms.toFixed(0)} ms`);
		// Delete interrupts the foreground process group
		from = n.text.length;
		n.k.input("sleep 100\n");
		await n.until((t) => t === "sleep 100\n", from);
		await new Promise((r) => setTimeout(r, 500));
		const t1 = performance.now();
		n.k.input("\x7f");
		await n.until((t) => t.endsWith(PROMPT), from, 10000);
		assert.ok(performance.now() - t1 < 5000);
		assert.match(await n.run("echo $status"), /^sleep \d+: interrupt\n$/);
	});

	test("numbers", async () => {
		// guest memory in use: 4 KiB pages of linear memory that are not all zero
		const m = new Uint32Array(n.k.memory.buffer);
		let pages = 0;
		for (let p = 0; p < m.length; p += 1024)
			for (let i = p; i < p + 1024; i++) if (m[i] !== 0) { pages++; break; }
		const procs = (await n.run("ps | wc -l")).trim();
		console.log(`# ${service}: guest memory touched: ${(pages * 4096 / 1048576).toFixed(1)} of ${(m.length * 4 / 1048576).toFixed(0)} MiB; ${procs} processes; node rss ${(process.memoryUsage().rss / 1048576).toFixed(0)} MiB`);
		assert.ok(pages > 0);
	});
});

describe("halt and reboot", { skip: !!skip }, () => {
	test("fshalt halts: exited resolves with reason halt", async () => {
		const n = await new Node({ jit: JIT }).start();
		n.k.input("fshalt\n");
		const r = await n.k.exited;
		assert.equal(r.reason, "halt");
		assert.match(n.text, /done halting/);
	});

	test("reboot: exited resolves with reason reboot; the same tree boots again", async () => {
		const n = await new Node({ jit: JIT }).start();
		await n.run("echo kept >/usr/glenda/kept");
		n.k.input("reboot\n");
		const r = await n.k.exited;
		assert.equal(r.reason, "reboot");
		assert.equal(new TextDecoder().decode(await n.fs.tree.readFile("/usr/glenda/kept")), "kept\n");
	});

	test("service=cpu without an nvram is refused by the host", async () => {
		const { checkBootConf } = await import("../host/rootimage.mjs");
		assert.throws(() => checkBootConf("console=0\nservice=cpu\n", undefined), /needs an nvram/);
		checkBootConf("console=0\nservice=terminal\n", undefined);
	});

	test("a terminal with an nvram gets the key without a prompt", async () => {
		const n = await new Node({ service: "terminal", nvram: true, jit: JIT }).start();
		try {
			assert.match(await n.run("cat /mnt/factotum/ctl | grep -c 'proto=dp9ik'"), /^1\n$/);
			assert.equal(await n.run("cat /dev/hostowner; echo"), "glenda\n");
		} finally {
			n.stop();
		}
	});
});
