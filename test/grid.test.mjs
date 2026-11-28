// SPDX-License-Identifier: MIT
// A grid of 9back nodes in one Node process on a createLoopHub() (node
// --test): the first node (root, auth, DHCP, cpu; host/grid.mjs files), a
// cpu node and a terminal booting diskless from it (nodeConf: DHCP, then
// the root over TLS with the join key's dp9ik key), and the grid in use:
// rcpu, rimport, a shared root, ndb/cs names; a joiner with the wrong
// key; the first node going away and coming back; a joiner's reboot.
// Needs build/9back-jit.wasm (GRID_JIT=0: build/9back.wasm) and build/root.tar.gz.

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { Node, missing, PROMPT } from "./helpers/console.mjs";
import { createLoopHub } from "../host/ether.mjs";
import { firstNode, macHex } from "../host/grid.mjs";
import { nodeConf } from "../host/gridconf.mjs";
import { followFirst } from "../host/follow.mjs";
import { watchAddress } from "../host/ipwatch.mjs";

const G = "AAAAAAAAAAAAAAAAAAAAAA";
const KEY = "grid-test-key-0123456789";
const BIG = 4 << 20;
/*
 * kwemu's JIT: dp9ik (the PAK on Ed448 in factotum and authsrv) costs about
 * 10 s per authentication with three interpreted kernels on one thread,
 * 4 s with the JIT
 */
const JIT = process.env.GRID_JIT !== "0";
const skip = missing(JIT);
/** an address as a regular expression */
const re = (s) => s.replace(/\./g, "\\.");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** deterministic bytes */
function pattern(n) {
	const b = new Uint8Array(n);
	let x = 2463534242;
	for (let i = 0; i < n; i++) { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; b[i] = x; }
	return b;
}

describe("grid on a loop hub", { skip: skip ?? false }, () => {
	const hub = createLoopHub();
	const pf = hub.open({ hello: { name: "fs", role: "first" } });
	const pc = hub.open({ hello: { name: "cpu-1", role: "cpu" } });
	const pt = hub.open({ hello: { name: "term-1", role: "term" } });
	let grid;
	/** what the hosts learn of their nodes' addresses from the frames (host/ipwatch.mjs) */
	const learnt = {};
	watchAddress(pc, (a) => (learnt.cpu = a));
	watchAddress(pt, (a) => (learnt.term = a));
	watchAddress(pf, (a) => (learnt.first = a));
	/** the first node, with its tree's grid files kept up to date from the peers */
	const firstOf = (port, tree) => new Node({
		jit: JIT, service: "cpu", key: KEY, ether: port,
		confText: nodeConf({ role: "first", name: "fs", grid: G, key: KEY }),
		tree: (t) => {
			grid = firstNode(t, { name: "fs", mac: port.mac, key: KEY });
			grid.update(port.peers);
			port.onpeers = (l) => grid.update(l);
			t.writeFile("/usr/glenda/big", pattern(BIG), { mode: 0o664, uid: "glenda", gid: "glenda" });
		},
	});
	let first = firstOf(pf);
	const joiner = (role, name, port, key = KEY) => new Node({
		jit: JIT, image: false, service: role === "term" ? "terminal" : "cpu", key, ether: port, bootms: 180000,
		confText: nodeConf({ role, name, grid: G, key: KEY }),
	});
	let cpu = joiner("cpu", "cpu-1", pc);
	let term = joiner("term", "term-1", pt);
	const t = {};

	before(async () => {
		await first.start();
		t.first = first.bootms;
		const s0 = { ...pc.stats };
		const t0 = performance.now();
		await Promise.all([cpu.start(), term.start()]);
		t.joiners = performance.now() - t0;
		t.cpu = cpu.bootms;
		t.term = term.bootms;
		t.frames = pc.stats.rxFrames + pc.stats.txFrames - s0.rxFrames - s0.txFrames;
		t.bytes = pc.stats.rxBytes + pc.stats.txBytes - s0.rxBytes - s0.txBytes;
		console.log(`# first node to its prompt: ${t.first.toFixed(0)} ms; cpu joiner ${t.cpu.toFixed(0)} ms, term joiner ${t.term.toFixed(0)} ms (both at once, ${t.joiners.toFixed(0)} ms)`);
		console.log(`# cpu joiner's boot over the hub: ${t.frames} frames, ${t.bytes} bytes`);
	});
	after(() => {
		for (const n of [first, cpu, term]) n.stop();
		hub.close();
	});

	test("the joiners booted unattended, addresses from DHCP", async () => {
		for (const n of [cpu, term]) assert.doesNotMatch(n.text, /bootargs is|authid:|password:|user\[|fs address is/);
		// addresses from dhcpd's pool (10.9.0.100 up), as the hosts saw them in the frames
		assert.match(learnt.cpu ?? "", /^10\.9\.0\.1\d\d$/);
		assert.match(learnt.term ?? "", /^10\.9\.0\.1\d\d$/);
		assert.notEqual(learnt.cpu, learnt.term);
		assert.match(await cpu.run("cat /net/ndb"), new RegExp(`^ip=${re(learnt.cpu)} ipmask=255\\.255\\.255\\.0 [^\\n]*\\n\\tsys=cpu-1\\n[\\s\\S]*\\tfs=10\\.9\\.0\\.1\\n\\tauth=10\\.9\\.0\\.1\\n`));
		assert.match(await term.run("cat /net/ndb"), new RegExp(`^ip=${re(learnt.term)} ipmask=255\\.255\\.255\\.0 [^\\n]*\\n\\tsys=term-1\\n`));
		assert.match(await first.run("cat /net/ipifc/0/status"), /^\t10\.9\.0\.1\s+\/120\s+10\.9\.0\.0\s/m);
		assert.match(await cpu.run("cat /net/ipifc/0/status"), new RegExp(`^\\t${re(learnt.cpu)}\\s+/120\\s+10\\.9\\.0\\.0\\s`, "m"));
		assert.match(await cpu.run("cat /dev/sysname; echo; cat /dev/hostowner; echo"), /^cpu-1\nglenda\n$/);
		assert.match(await term.run("cat /dev/sysname; echo; echo $service"), /^term-1\nterminal\n$/);
		// each has the grid's dp9ik key from its nvram, and no other
		for (const n of [first, cpu, term])
			assert.equal(await n.run("grep -c 'key proto=dp9ik user=glenda dom=9back !hex?' /mnt/factotum/ctl"), "1\n");
		// the first node is the auth server, the DHCP server and the file server
		const ps = await first.run("ps");
		for (const p of ["keyfs", "dhcpd", "listen", "cs"]) assert.match(ps, new RegExp(`^\\S+\\s+\\d+\\s.*\\b${p}$`, "m"), p);
		assert.match(await first.run("cat /lib/ndb/grid"), new RegExp(`^sys=fs dom=fs\\.9back ether=${macHex(pf.mac)} ip=10\\.9\\.0\\.1 role=first\\n`, "m"));
		assert.equal(learnt.first, "10.9.0.1");
		// the first node's host names them with the addresses dhcpd gave them
		const ndb = await first.run("cat /lib/ndb/grid");
		assert.match(ndb, new RegExp(`^sys=cpu-1 dom=cpu-1\\.9back ip=${re(learnt.cpu)} role=cpu\\n`, "m"));
		assert.match(ndb, new RegExp(`^sys=term-1 dom=term-1\\.9back ip=${re(learnt.term)} role=term\\n`, "m"));
		assert.match(await cpu.run("ns | grep ' /root'"), /^mount -C \/srv\/boot \/root\s*$/m);
	});

	test("names: ndb/cs resolves every node on every node", async () => {
		for (const n of [first, cpu, term]) {
			assert.equal(await n.run("ndb/query sys term-1 ip"), learnt.term + "\n");
			assert.match(await n.run("echo 'tcp!cpu-1!rcpu' | ndb/csquery"), new RegExp(`^> /net/tcp/clone ${re(learnt.cpu)}!17019$`, "m"));
			assert.match(await n.run("echo 'tcp!fs!rcpu' | ndb/csquery"), /^> \/net\/tcp\/clone 10\.9\.0\.1!17019$/m);
		}
	});

	test("rcpu: cpu -> first, first -> cpu, terminal -> cpu", async () => {
		assert.equal(await cpu.run("rcpu -h fs -c 'cat /dev/sysname; echo; cat /dev/user'"), "fs\nglenda");
		assert.equal(await first.run("rcpu -h cpu-1 -c 'cat /dev/sysname'"), "cpu-1");
		assert.equal(await term.run("rcpu -h cpu-1 -c 'cat /dev/sysname; echo; echo $service'"), "cpu-1\ncpu\n");
		// the terminal's own name space is imported at /mnt/term
		assert.equal(await term.run("rcpu -h cpu-1 -c 'cat /mnt/term/dev/sysname'"), "term-1");
		// round trips
		const t0 = performance.now();
		for (let i = 0; i < 3; i++) await term.run("rcpu -h cpu-1 -c 'echo -n'");
		console.log(`# rcpu -h cpu-1 -c 'echo -n' from the terminal: ${((performance.now() - t0) / 3).toFixed(0)} ms per call`);
		// a remote user's processes are on the cpu node
		const from = term.text.length;
		term.k.input("rcpu -h cpu-1 -c 'sleep 30'\n");
		await term.until((t) => t.includes("sleep 30'\n"), from);
		let ps = "";
		for (let i = 0; i < 30 && !/^glenda\s+\d+\s.*\bsleep$/m.test(ps); i++) {
			await sleep(1000);
			ps = await cpu.run("ps");
		}
		assert.match(ps, /^glenda\s+\d+\s.*\bsleep$/m);
		term.k.input("\x7f");
		await term.until((t) => t.endsWith(PROMPT), from, 20000);
	});

	test("rimport: another node's name space", async () => {
		assert.equal(await term.run("rimport cpu-1 /dev /n/cpudev; cat /n/cpudev/sysname; echo; unmount /n/cpudev"), "cpu-1\n");
		assert.equal(await cpu.run("rimport fs /proc /n/fsproc; test -d /n/fsproc/1 && echo yes; unmount /n/fsproc"), "yes\n");
	});

	test("one root for the grid: a file written on one node is read on the others", async () => {
		assert.equal(await cpu.run("echo written on cpu-1 >/usr/glenda/shared.txt"), "");
		assert.equal(await term.run("cat /usr/glenda/shared.txt"), "written on cpu-1\n");
		assert.equal(await first.run("cat /usr/glenda/shared.txt; rm /usr/glenda/shared.txt"), "written on cpu-1\n");
		assert.equal(await term.run("test -e /usr/glenda/shared.txt || echo gone"), "gone\n");
		// as glenda, the authenticated user
		assert.match(await term.run("echo x >/usr/glenda/own; ls -l /usr/glenda/own; rm /usr/glenda/own"), /^--rw-rw-r-- M \d+ glenda glenda 2 /);
		// /tmp is each node's own
		assert.equal(await cpu.run("echo mine >/tmp/t9; cat /tmp/t9"), "mine\n");
		assert.equal(await term.run("cat /tmp/t9 >[2]/dev/null || echo none"), "none\n");
		// throughput: the first node's #Z tree, through exportfs, TLS and the hub
		const t0 = performance.now();
		assert.equal((await term.run("cat /usr/glenda/big | wc -c", 120000)).trim(), String(BIG));
		const s = (performance.now() - t0) / 1000;
		console.log(`# read ${BIG >> 20} MiB from the first node's root on the terminal: ${(BIG / 1024 / s).toFixed(0)} KiB/s`);
	});

	test("the first node survives a joiner disappearing mid-session", async () => {
		const from = cpu.text.length;
		cpu.k.input("rcpu -h fs -c 'sleep 100'\n");
		await cpu.until((t) => t.includes("sleep 100'\n"), from);
		await sleep(2000);
		cpu.stop();
		pc.close();
		await sleep(1000);
		assert.equal(await first.run("echo alive; cat /dev/sysname"), "alive\nfs");
		assert.equal(await term.run("rcpu -h fs -c 'echo -n still'"), "still");
	});

	test("the first node goes and comes back: the terminal reboots onto it", async () => {
		let gone = 0, back = 0;
		const f = followFirst(pt, { onGone: () => gone++, onBack: () => back++ });
		const root = { tree: first.tree, fs: first.fs };
		first.stop();
		pf.close();
		await sleep(500);
		assert.equal(gone, 1);
		// the root is gone: commands hang, as on 9front with a dead file server (the host says why)
		// a first node with the same tree, the same MAC
		const pf2 = hub.open({ mac: pf.mac, hello: { name: "fs", role: "first" } });
		first = firstOfTree(pf2, root);
		await first.start();
		assert.equal(back, 1);
		f.stop();
		term.stop();
		term = joiner("term", "term-1", pt);
		await term.start();
		assert.equal(await term.run("cat /dev/sysname; echo; ls /usr/glenda/big"), "term-1\n/usr/glenda/big\n");
	});

	test("a joiner's reboot rejoins", async () => {
		term.k.input("reboot\n");
		const r = await term.k.exited;
		assert.equal(r.reason, "reboot");
		term = joiner("term", "term-1", pt);
		await term.start();
		// dhcpd binds the address to the client id (the MAC): the same one again
		assert.match(await term.run("cat /net/ndb | sed 1q"), new RegExp(`^ip=${re(learnt.term)} `));
	});

	test("a joiner with the wrong key fails clearly and powers off", async () => {
		const pw = hub.open({ hello: { name: "cpu-bad", role: "cpu" } });
		const bad = joiner("cpu", "cpu-bad", pw, "not-the-grid-key-000000");
		await assert.rejects(bad.start(), (e) => e.exit?.reason === "halt");
		assert.match(bad.text, /tlsclient: auth_proxy: .*bad key/);
		assert.match(bad.text, /bootrc: tls boot failed 3 times; powering off\n*$/);
		pw.close();
	});

	/** a first node on an existing tree (its tab's machine booted again) */
	function firstOfTree(port, root) {
		return new Node({
			jit: JIT, service: "cpu", key: KEY, ether: port, root,
			confText: nodeConf({ role: "first", name: "fs", grid: G, key: KEY }),
		});
	}
});
