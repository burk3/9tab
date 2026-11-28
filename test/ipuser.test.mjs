// SPDX-License-Identifier: MIT
// The IP stack from user space: two kernels on one createLoopHub(), each
// with rc on its console, run unmodified 9front arm64 network programs
// (ip/ipconfig, ip/ping, aux/listen1) and a TCP call dialled from rc
// through /net/tcp/clone (node --test).  The programs come from the seed
// tar (vendor/seed) and are served behind #Z, so the kernel's #/boot
// stays as it is.  Needs build/9back.wasm (node tools/build.mjs).

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { boot } from "../host/kernel.mjs";
import { createLoopHub } from "../host/ether.mjs";
import { Fs9p } from "../host/fs9p.mjs";
import { Tree } from "../host/rootfs.mjs";
import { seedget, SEEDTAR } from "../tools/seedget.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WASM = path.join(ROOT, "build", "9back.wasm");
const PROMPT = "% ";
/** served at /bin/... behind #Z */
const BINS = ["ip/ipconfig", "ip/ping", "aux/listen1", "read", "wc", "cmp", "ramfs"];
/** with no nobootprompt, bootrc asks for the boot method; "!rc" answers with a shell */
const ASKED = /bootargs is \([^)]*\)\[\] $/;

/** @param {Uint8Array} mac */
const hex = (mac) => [...mac].map((b) => b.toString(16).padStart(2, "0")).join("");

/** rc in the boot namespace (bootrc's "!rc"), on the console through kbdfs, which echoes */
class Shell {
	/** @param {number} n */
	constructor(n) {
		this.n = n;
		this.text = "";
		this.dec = new TextDecoder();
		/** @type {Array<() => void>} */
		this.waiters = [];
		this.k = null;
		this.exit = null;
	}

	async start(opts) {
		this.k = await boot({
			wasm: fs.readFileSync(WASM),
			conf: "console=0\n",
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
		await this.until(0, 60000, (t) => ASKED.test(t));
		await this.run("!rc");
	}

	/** the console text from `from` once it ends with the prompt */
	until(from, ms = 30000, done = (t) => t.endsWith(PROMPT)) {
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error(`node ${this.n}: timeout; console:\n${this.text.slice(from)}`)), ms);
			const check = () => {
				if (this.exit) {
					clearTimeout(timer);
					reject(new Error(`node ${this.n}: kernel exited: ${this.exit.reason} ${this.exit.message ?? ""}\n${this.text.slice(from)}`));
				} else if (done(this.text.slice(from))) {
					clearTimeout(timer);
					resolve(this.text.slice(from, -PROMPT.length));
				} else
					this.waiters.push(check);
			};
			check();
		});
	}

	/** type a command line; what it printed (after kbdfs's echo of the line) */
	async run(line, ms) {
		const from = this.text.length;
		this.k.input(line + "\n");
		const echo = line + "\n";
		const t = await this.until(from, ms, (t) => t.startsWith(echo) && t.endsWith(PROMPT));
		return t.slice(echo.length);
	}

	stop() {
		this.k?.stop();
	}
}

test("rc on two nodes: ip/ipconfig, ip/ping, a TCP call", async (t) => {
	if (!fs.existsSync(WASM)) throw new Error(`${WASM} is missing: run node tools/build.mjs`);
	if (!fs.existsSync(SEEDTAR)) {
		t.skip(`no seed at ${SEEDTAR}`);
		return;
	}
	const files = seedget(BINS.map((b) => "/arm64/bin/" + b));
	const tree = new Tree({ uid: "sys" });
	BINS.forEach((b, i) => tree.writeFile("/" + b, new Uint8Array(fs.readFileSync(files[i])), { mode: 0o775 }));

	const hub = createLoopHub();
	const ports = [hub.open(), hub.open()];
	const sh = [new Shell(1), new Shell(2)];
	t.after(() => {
		for (const s of sh) s.stop();
		hub.close();
	});
	for (const [i, s] of sh.entries())
		await s.start({ ether: ports[i], fs: new Fs9p(tree, { user: "glenda" }) });

	for (const [i, s] of sh.entries()) {
		const ip = `10.9.0.${i + 1}`;
		assert.equal(await s.run("mount -b '#Z/9p' /bin; ramfs"), "");
		const ls = await s.run("bind -a '#l0' /net; bind -a '#I0' /net; ls /net");
		for (const f of ["arp", "ether0", "icmp", "ipifc", "ipselftab", "ndb", "tcp", "udp"])
			assert.match(ls, new RegExp(`^/net/${f}$`, "m"));
		assert.equal(await s.run(`ip/ipconfig ether /net/ether0 ${ip} 255.255.255.0; echo status $status`), "status \n");
		assert.match(await s.run("cat /net/ipifc/0/status"), new RegExp(`^device /net/ether0 maxtu 1514 .*\\n\\t${ip.replace(/\./g, "\\.")}\\s+/120\\s+10\\.9\\.0\\.0\\s`));
		assert.match(await s.run("cat /net/ndb"), new RegExp(`^ip=${ip.replace(/\./g, "\\.")} ipmask=/120`));
		assert.match(await s.run("cat /net/ipselftab"), new RegExp(`^${ip.replace(/\./g, "\\.")}\\s+01\\s+4u$`, "m"));
		assert.equal((await s.run("cat /net/ether0/addr")).trim(), hex(ports[i].mac));
	}

	// the first ping resolves the peer's address; then none may be lost
	const p0 = await sh[1].run("ip/ping -n 3 -i 200 10.9.0.1", 30000);
	assert.match(p0, /^sending 3 64 byte messages 200 ms apart to icmp!10\.9\.0\.1!1$/m);
	assert.match(p0, /^2: rtt \d+ µs, avg rtt \d+ µs, ttl = 255$/m);
	console.log(`# first ping, ARP cold: ${p0.trim().split("\n").slice(1).join("; ")}`);
	for (const [i, s] of sh.entries()) {
		const peer = `10.9.0.${2 - i}`;
		const p = await s.run(`ip/ping -n 3 -i 200 ${peer}`, 30000);
		for (const n of [0, 1, 2]) assert.match(p, new RegExp(`^${n}: rtt \\d+ µs, avg rtt \\d+ µs, ttl = 255$`, "m"), p);
		assert.doesNotMatch(p, /lost/);
		console.log(`# node ${i + 1}: ${p.trim().split("\n").at(-1)}`);
		assert.match(await s.run("cat /net/arp"), new RegExp(`^ether\\s+OK\\s+${peer.replace(/\./g, "\\.")}\\s+${hex(ports[1 - i].mac)}\\s`, "m"));
	}

	// TCP calls: aux/listen1 on node 1 runs a command per call (5000: echo
	// a line with read; 5001: read a line, then send /boot/paqfs); node 2
	// dials from rc as dial(2) does: clone, ctl "connect", data
	const started = (p) => sh[0].until(0, 10000, (t) => t.includes(`listen tcp!*!${p} started`));
	await sh[0].run("aux/listen1 -t 'tcp!*!5000' /bin/read &");
	await started(5000);
	await sh[0].run("aux/listen1 -t 'tcp!*!5001' /bin/rc -c 'read >/dev/null; cat /boot/paqfs' &");
	await started(5001);
	const dial = (port, then) => `<>/net/tcp/clone { n=\`{read}; echo connect 10.9.0.1!${port} >[1=0]; ${then} }`;
	assert.equal(await sh[1].run(dial(5000, "echo hello from 2 >/net/tcp/$n/data; cat /net/tcp/$n/data")), "hello from 2\n");
	const size = Number((await sh[1].run("wc -c </boot/paqfs")).trim());
	const t0 = performance.now();
	const got = await sh[1].run(dial(5001, "echo go >/net/tcp/$n/data; cat /net/tcp/$n/data >/tmp/got") + "; wc -c </tmp/got; cmp /tmp/got /boot/paqfs && echo same", 60000);
	const ms = performance.now() - t0;
	assert.equal(got, `${String(size).padStart(7)}\nsame\n`);
	console.log(`# tcp: ${size} bytes from listen1 in ${ms.toFixed(0)} ms (rc dial)`);
	const st = await sh[0].run("cat /net/tcp/*/status");
	assert.equal((st.match(/^Listen /gm) ?? []).length, 2, st);
});
