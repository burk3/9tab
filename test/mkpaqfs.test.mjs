// SPDX-License-Identifier: MIT
// tools/mkpaqfs.mjs: paqfs(4) images written on the host (node --test).
// Round trip through our reader, the stock bootfs.paq of the arm64
// qemu kernel read back, and (optional, needs QEMU and the 9front VM
// image) real 9front's paqfs serving build/bootfs.paq, its listing
// compared with the input tree.

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { mkpaqfs, readPaq, listTree, adler32 } from "../tools/mkpaqfs.mjs";
import { untar } from "../host/tar.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DMDIR = 0x80000000;
const BOOTFS = path.join(ROOT, "build", "bootfs.paq");

function pattern(n, seed) {
	const b = new Uint8Array(n);
	let x = seed >>> 0 || 1;
	for (let i = 0; i < n; i++) { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; b[i] = x & 0xff; }
	return b;
}

test("adler32 is libflate's (start 0)", () => {
	assert.equal(adler32(new Uint8Array(0)), 0);
	assert.equal(adler32(new TextEncoder().encode("a")), (97 << 16 | 97) >>> 0);
});

test("round trip: files of every size around the block size, empty dirs, many entries", () => {
	const kids = [];
	for (const n of [0, 1, 511, 512, 513, 4095, 4096, 4097, 3 * 4096 + 7]) kids.push({ name: `f${n}`, mode: 0o664, uid: "glenda", gid: "sys", mtime: 1000 + n, data: pattern(n, n + 1) });
	const many = { name: "many", mode: (DMDIR | 0o775) >>> 0, uid: "sys", gid: "sys", mtime: 5, children: [] };
	for (let i = 0; i < 300; i++) many.children.push({ name: `entry-with-a-longish-name-${i}`, mode: 0o444, uid: "sys", gid: "sys", mtime: i, data: new Uint8Array([i & 255]) });
	kids.push(many, { name: "empty", mode: (DMDIR | 0o555) >>> 0, uid: "adm", gid: "adm", mtime: 7, children: [] });
	const root = { name: "t", mode: (DMDIR | 0o755) >>> 0, uid: "sys", gid: "sys", mtime: 9, children: kids };
	for (const blocksize of [4096, 65536]) {
		const img = mkpaqfs(root, { blocksize, level: 9, time: 1234 });
		assert.deepEqual(mkpaqfs(root, { blocksize, level: 9, time: 1234 }), img, "deterministic");
		const p = readPaq(img);
		assert.equal(p.blocksize, blocksize);
		assert.equal(p.time, 1234);
		assert.equal(p.label, "t");
		assert.deepEqual(listTree(p.root), listTree(root));
		/* qids number entries in post order from 1: the root is last */
		const count = (n) => 1 + (n.children ?? []).reduce((a, k) => a + count(k), 0);
		assert.equal(p.root.qid, count(root));
	}
});

test("the arm64 qemu kernel's stock bootfs.paq reads back", { skip: !fs.existsSync(path.join(ROOT, "build/seed/qemu.bootfs.paq")) && "no build/seed/qemu.bootfs.paq" }, () => {
	const p = readPaq(new Uint8Array(fs.readFileSync(path.join(ROOT, "build/seed/qemu.bootfs.paq"))));
	assert.equal(p.blocksize, 65536);
	assert.ok(listTree(p.root).some((l) => / \/rc\/bin\/bootrc /.test(l)));
});

test("build/bootfs.paq: the stock bootfs layout, plus host.rc", { skip: !fs.existsSync(BOOTFS) && "run node tools/build.mjs" }, () => {
	const l = listTree(readPaq(new Uint8Array(fs.readFileSync(BOOTFS))).root).map((x) => x.split(" ")[5]);
	for (const f of ["/rc/bin/bootrc", "/rc/lib/net.rc", "/rc/lib/local.rc", "/rc/lib/host.rc", "/rc/lib/reboot.rc", "/rc/lib/rcmain",
		"/arm64/bin/rc", "/arm64/bin/aux/kbdfs", "/arm64/bin/ip/ipconfig", "/arm64/bin/srv", "/rc/bin/srvtls", "/arm64/bin/tlsclient", "/arm64/bin/ndb/dnsgetip", "/arm64/bin/auth/secstore", "/arm64/bin/mntgen"])
		assert.ok(l.includes(f), `no ${f}`);
});

/* real 9front's paqfs serves our image; its listing must equal the input */
let vm = null;
try { vm = await import("../tools/p9vm.mjs"); } catch {}
const haveVm = vm && vm.available && vm.available() && fs.existsSync(BOOTFS);
test("9front's paqfs mounts build/bootfs.paq: same tree, modes, owners, sizes, mtimes, sha1s (VM)", { skip: !haveVm && "needs QEMU, the 9front VM image and build/bootfs.paq", timeout: 600000 }, async () => {
	const tmp = fs.mkdtempSync(path.join(ROOT, "build", "paqvm-"));
	try {
		const inTar = path.join(tmp, "in.tar"), outTar = path.join(tmp, "out.tar");
		fs.writeFileSync(inTar, vm.makeTar([{ name: "bootfs.paq", data: fs.readFileSync(BOOTFS), mode: 0o644 }]));
		const script = `mkdir -p /n/paq
paqfs -m /n/paq bootfs.paq || exit paqfs
cd /n/paq
{for(f in \`{du -a . | awk '{print $2}' | sort}){
	m=\`{ls -ld $f}
	t=\`{mtime $f}
	if(test -d $f) s=-
	if not s=\`{sha1sum $f}
	echo $m(1) $m(4) $m(5) $m(6) $t(1) $f $s(1)
}} >$p9outdir/list
exit ''
`;
		const r = await vm.runVm({ script, input: inTar, outputPath: outTar, outSizeMiB: 16, timeoutMs: 500000, logPath: path.join(ROOT, "build", "paqvm.log") });
		assert.ok(r.ok, `VM: ${r.status}`);
		let list = null;
		for (const e of untar(new Uint8Array(fs.readFileSync(outTar)))) if (e.name.endsWith("list")) list = new TextDecoder().decode(e.data);
		assert.ok(list, "no listing from the VM");
		fs.writeFileSync(path.join(ROOT, "build", "paqvm.list"), list);
		/* "--rwxrwxr-x" -> -0775, "d-rwxr-xr-x" -> d0755; ./x -> /x */
		const perm = (s) => {
			let m = 0;
			for (let i = 0; i < 9; i++) if (s[2 + i] !== "-") m |= 1 << (8 - i);
			return (s[0] === "d" ? "d" : "-") + m.toString(8).padStart(4, "0");
		};
		const got = list.trim().split("\n").map((l) => {
			const [mode, uid, gid, len, mtime, p, sum] = l.split(" ");
			const isdir = mode[0] === "d";
			return `${perm(mode)} ${uid} ${gid} ${isdir ? 0 : len} ${mtime} ${p === "." ? "/" : p.replace(/^\.\//, "/")} ${isdir ? "-" : sum}`;
		}).sort((a, b) => (a.split(" ")[5] < b.split(" ")[5] ? -1 : 1));
		const want = listTree(readPaq(new Uint8Array(fs.readFileSync(BOOTFS))).root);
		/* the root's mtime and mode are paqfs's own (it shows the image file's) */
		assert.deepEqual(got.slice(1), want.slice(1));
		console.log(`# 9front paqfs served ${got.length} entries identical to build/bootfs.paq's input`);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});
