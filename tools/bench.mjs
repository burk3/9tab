// SPDX-License-Identifier: MIT
// Kernel benchmarks: compare kernel builds on the same machine.
//
//	node tools/bench.mjs [--runs N] [--kernel interp|jit|both] [--only sys,tcp,tls] [name=prefix]...
//
// A variant name=prefix boots prefix.wasm (interpreter) or prefix-jit.wasm
// (kwemu's JIT); the default is current=build/9tab (the lowered, memory32
// modules; build/9tab64 is the linker's wasm64 build of them).  Every
// measurement runs in a fresh Node process; the variants take turns within each round,
// so drift in the machine hits them alike.  Medians are printed at the end.
//
//	ktcp two kernels' self-test (selftestip=1, 2) on an in-process loop hub
//	     (host/ether.mjs): its TCP transfer between kprocs, both ways at
//	     once, no user space (KiB/s each way)
//	sys  one node, rc: dd -bs 1 from /dev/zero to /dev/null, two system
//	     calls per byte (the result is in system calls per second)
//	tcp  two nodes on an in-process loop hub (host/ether.mjs), static
//	     addresses: aux/listen1 serves dd from /dev/zero, the other node
//	     reads it with wc -c (MiB/s)
//	tls  a grid on a loop hub (host/grid.mjs): the first node and a
//	     terminal joiner; the terminal reads a file from the root it
//	     mounted over TLS (exportfs on the first node; KiB/s)
//
// Needs the build, the seed and build/root.tar.gz (tls).  It is not part of
// node --test.  Example (AGENTS.md "Building and running"):
//	node tools/bench.mjs --runs 5 old=build/modes/optnone new=build/modes/escape

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SELF = fileURLToPath(import.meta.url);

const SYSN = 1000000;
const TCPBYTES = 16 << 20;
const TLSBYTES = 16 << 20;
const UNITS = { ktcp: "KiB/s", sys: "syscalls/s", tcp: "MiB/s", tls: "KiB/s" };

async function main() {
	const argv = process.argv.slice(2);
	if (argv[0] === "--child") {
		const [, bench, wasm, jit] = argv;
		const v = await CHILD[bench](wasm, jit === "1");
		process.stdout.write(JSON.stringify({ value: v }) + "\n");
		process.exit(0);
	}
	let runs = 3, kernels = ["jit"], only = ["ktcp", "sys", "tcp", "tls"];
	const variants = [];
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === "--runs") runs = Number(argv[++i]);
		else if (a === "--kernel") { const k = argv[++i]; kernels = k === "both" ? ["interp", "jit"] : [k]; }
		else if (a === "--only") only = argv[++i].split(",");
		else if (/^[\w.-]+=/.test(a)) { const [n, p] = a.split("="); variants.push({ name: n, prefix: p }); }
		else throw new Error(`bench: unknown argument ${a}`);
	}
	if (!variants.length) variants.push({ name: "current", prefix: "build/9tab" });
	const results = {};
	for (const kernel of kernels)
		for (const bench of only) {
			if (bench === "tls" && kernel === "interp") continue;	/* dp9ik takes minutes interpreted */
			if (bench === "ktcp" && kernel === "jit" && kernels.includes("interp")) continue;	/* no user code */
			for (let r = 0; r < runs; r++)
				for (const v of variants) {
					const wasm = path.resolve(ROOT, v.prefix + (kernel === "jit" ? "-jit.wasm" : ".wasm"));
					const val = await child(bench, wasm, kernel === "jit");
					const key = `${bench} ${kernel} ${v.name}`;
					(results[key] ??= []).push(val);
					console.log(`# ${key} run ${r + 1}: ${val === null ? "failed" : val.toFixed(1)} ${UNITS[bench]}`);
				}
		}
	console.log("\nbenchmark\tkernel\tvariant\tmedian\tunit\truns");
	for (const [key, vals] of Object.entries(results)) {
		const ok = vals.filter((v) => v !== null).sort((a, b) => a - b);
		const med = ok.length ? (ok.length & 1 ? ok[ok.length >> 1] : (ok[ok.length / 2 - 1] + ok[ok.length / 2]) / 2) : NaN;
		const [bench, kernel, name] = key.split(" ");
		console.log(`${bench}\t${kernel}\t${name}\t${med.toFixed(1)}\t${UNITS[bench]}\t${vals.map((v) => v === null ? "x" : v.toFixed(1)).join(" ")}`);
	}
}

/** one measurement in its own process: the value, or null */
function child(bench, wasm, jit) {
	return new Promise((resolve) => {
		const p = spawn(process.execPath, [SELF, "--child", bench, wasm, jit ? "1" : "0"], { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] });
		let out = "", err = "";
		const timer = setTimeout(() => p.kill(), 600000);
		p.stdout.on("data", (d) => (out += d));
		p.stderr.on("data", (d) => (err += d));
		p.on("close", () => {
			clearTimeout(timer);
			const m = out.match(/^\{"value":.*\}$/m);
			if (!m) { process.stderr.write(`bench ${bench} ${wasm}: no result\n${out.slice(-2000)}${err.slice(-2000)}\n`); resolve(null); return; }
			resolve(JSON.parse(m[0]).value);
		});
	});
}

/** rc in the boot namespace (bootrc's "!rc") with seed binaries behind #Z, as test/ipuser.test.mjs */
async function shell(wasm, jit, ether) {
	const { boot } = await import("../host/kernel.mjs");
	const { Fs9p } = await import("../host/fs9p.mjs");
	const { Tree } = await import("../host/rootfs.mjs");
	const { seedget } = await import("./seedget.mjs");
	const bins = ["ip/ipconfig", "aux/listen1", "dd", "wc", "read"];
	const files = seedget(bins.map((b) => "/arm64/bin/" + b));
	const tree = new Tree({ uid: "sys" });
	bins.forEach((b, i) => tree.writeFile("/" + b, new Uint8Array(fs.readFileSync(files[i])), { mode: 0o775 }));
	const s = { text: "", waiters: [], k: null };
	const dec = new TextDecoder();
	s.until = (from, done, ms = 120000) => new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(`timeout:\n${s.text.slice(from)}`)), ms);
		const check = () => {
			if (done(s.text.slice(from))) { clearTimeout(timer); resolve(s.text.slice(from)); }
			else s.waiters.push(check);
		};
		check();
	});
	s.run = async (line, ms) => {
		const from = s.text.length;
		s.k.input(line + "\n");
		const t = await s.until(from, (t) => t.startsWith(line + "\n") && t.endsWith("% "), ms);
		return t.slice(line.length + 1, -2);
	};
	s.k = await boot({
		wasm: fs.readFileSync(wasm), jit, conf: "console=0\n", ether, fs: new Fs9p(tree, { user: "glenda" }),
		onConsole: (b) => {
			s.text += dec.decode(b, { stream: true }).replace(/\r\n/g, "\n");
			for (const w of s.waiters.splice(0)) w();
		},
	});
	await s.until(0, (t) => /bootargs is \([^)]*\)\[\] $/.test(t));
	await s.run("!rc");
	await s.run("mount -b '#Z/9p' /bin");
	return s;
}

const CHILD = {
	async ktcp(wasm, jit) {
		const { boot } = await import("../host/kernel.mjs");
		const { createLoopHub } = await import("../host/ether.mjs");
		const hub = createLoopHub();
		const text = ["", ""];
		const ks = [];
		const dec = [new TextDecoder(), new TextDecoder()];
		for (const i of [0, 1])
			ks.push(await boot({
				wasm: fs.readFileSync(wasm), jit, conf: `console=0\nselftestip=${i + 1}\n`, ether: hub.open(),
				onConsole: (b) => { text[i] += dec[i].decode(b, { stream: true }); },
			}));
		const t0 = Date.now();
		while (!text[1].includes("selftestip: done,")) {
			if (Date.now() - t0 > 300000) throw new Error(`timeout:\n${text[1]}`);
			await new Promise((r) => setTimeout(r, 50));
		}
		for (const k of ks) k.stop();
		hub.close();
		const m = text[1].match(/^selftestip: tcp duplex: \d+ bytes each way in \d+ ms = (\d+) KB\/s each way/m);
		if (!m) throw new Error(`no tcp duplex line:\n${text[1]}`);
		return Number(m[1]);
	},
	async sys(wasm, jit) {
		const s = await shell(wasm, jit);
		await s.run("dd -if /dev/zero -of /dev/null -bs 1 -count 1000");
		const t0 = performance.now();
		const out = await s.run(`dd -if /dev/zero -of /dev/null -bs 1 -count ${SYSN}`, 600000);
		const sec = (performance.now() - t0) / 1000;
		if (!out.includes(`${SYSN}+0 records out`)) throw new Error(`dd: ${out}`);
		s.k.stop();
		return 2 * SYSN / sec;
	},
	async tcp(wasm, jit) {
		const { createLoopHub } = await import("../host/ether.mjs");
		const hub = createLoopHub();
		const sh = [await shell(wasm, jit, hub.open()), await shell(wasm, jit, hub.open())];
		for (const [i, s] of sh.entries())
			await s.run(`bind -a '#l0' /net; bind -a '#I0' /net; ip/ipconfig ether /net/ether0 10.9.0.${i + 1} 255.255.255.0`);
		await sh[0].run(`aux/listen1 -t 'tcp!*!5001' /bin/rc -c 'dd -if /dev/zero -bs 65536 -count ${TCPBYTES >> 16} >[2]/dev/null' &`);
		await sh[0].until(0, (t) => t.includes("listen tcp!*!5001 started"));
		const dial = `<>/net/tcp/clone { n=\`{read}; echo connect 10.9.0.1!5001 >[1=0]; wc -c </net/tcp/$n/data }`;
		await sh[1].run(dial, 120000);	/* warm: ARP, the first call */
		const t0 = performance.now();
		const out = await sh[1].run(dial, 600000);
		const sec = (performance.now() - t0) / 1000;
		if (Number(out.trim()) !== TCPBYTES) throw new Error(`wc: ${out}`);
		for (const s of sh) s.k.stop();
		hub.close();
		return TCPBYTES / 1048576 / sec;
	},
	async tls(wasm, jit) {
		const { Node } = await import("../test/helpers/console.mjs");
		const { createLoopHub } = await import("../host/ether.mjs");
		const { firstNode } = await import("../host/grid.mjs");
		const { nodeConf } = await import("../host/gridconf.mjs");
		const G = "AAAAAAAAAAAAAAAAAAAAAA", KEY = "bench-key-0123456789abcd";
		const hub = createLoopHub();
		const pf = hub.open({ hello: { name: "fs", role: "first" } });
		const pt = hub.open({ hello: { name: "term-1", role: "term" } });
		const big = new Uint8Array(TLSBYTES);
		let x = 2463534242;
		for (let i = 0; i < big.length; i++) { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; big[i] = x; }
		const first = new Node({
			jit, wasm, service: "cpu", key: KEY, ether: pf,
			confText: nodeConf({ role: "first", name: "fs", grid: G, key: KEY }),
			tree: (t) => {
				const grid = firstNode(t, { name: "fs", mac: pf.mac, key: KEY });
				grid.update(pf.peers);
				pf.onpeers = (l) => grid.update(l);
				t.writeFile("/usr/glenda/big", big, { mode: 0o664, uid: "glenda", gid: "glenda" });
			},
		});
		await first.start();
		const term = new Node({
			jit, wasm, image: false, service: "terminal", key: KEY, ether: pt, bootms: 300000,
			confText: nodeConf({ role: "term", name: "term-1", grid: G, key: KEY }),
		});
		await term.start();
		const t0 = performance.now();
		const n = (await term.run("cat /usr/glenda/big | wc -c", 600000)).trim();
		const sec = (performance.now() - t0) / 1000;
		if (Number(n) !== TLSBYTES) throw new Error(`wc: ${n}`);
		first.stop();
		term.stop();
		hub.close();
		return TLSBYTES / 1024 / sec;
	},
};

main().catch((e) => { console.error(e.stack || String(e)); process.exit(1); });
