// SPDX-License-Identifier: MIT
// The host 9P channel device #Z, driven by the kernel's own mount
// machinery (sys/src/9/wasm/selftest9p.c, boot key selftest9p) against
// a host tree populated here (node --test). Needs build/9back.wasm.

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { boot } from "../host/kernel.mjs";
import { host9pImports } from "../host/host9p.mjs";
import { Fs9p } from "../host/fs9p.mjs";
import { Tree, loadTar } from "../host/rootfs.mjs";
import { gunzipMaybe } from "../host/tar.mjs";
import { mkseedroot, seedPath } from "../tools/mkseedroot.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WASM = path.join(ROOT, "build", "9back.wasm");
const enc = new TextEncoder();
const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");

/** Deterministic bytes (xorshift32). */
function pattern(n, seed) {
	const b = new Uint8Array(n);
	let x = seed >>> 0 || 1;
	for (let i = 0; i < n; i++) {
		x ^= x << 13; x >>>= 0;
		x ^= x >>> 17;
		x ^= x << 5; x >>>= 0;
		b[i] = x & 0xff;
	}
	return b;
}

/**
 * An fs for boot() that records each connection's traffic: message
 * types, Tversion msize, Rread bytes, close.
 */
function recording(srv) {
	const conns = [];
	return {
		conns,
		connection() {
			const c = srv.connection();
			const rec = { types: new Map(), msize: 0, rread: 0, async: 0, closed: false, conn: c };
			conns.push(rec);
			const note = (r) => {
				if (r && r[4] === 117) rec.rread += r.length - 11;
				return r;
			};
			return {
				request(t) {
					rec.types.set(t[4], (rec.types.get(t[4]) ?? 0) + 1);
					if (t[4] === 100) rec.msize = t[7] | (t[8] << 8) | (t[9] << 16) | (t[10] << 24);
					const r = c.request(t);
					if (r instanceof Uint8Array) return note(r);
					rec.async++;
					return r.then(note);
				},
				close() { rec.closed = true; },
			};
		},
	};
}

async function run(conf, until, fsrv, ms = 120000) {
	if (!fs.existsSync(WASM)) throw new Error(`${WASM} is missing: run node tools/build.mjs`);
	const dec = new TextDecoder();
	let text = "";
	let k;
	const done = new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(`timeout; console:\n${text}`)), ms);
		boot({
			wasm: fs.readFileSync(WASM),
			conf,
			fs: fsrv,
			onConsole(b) {
				text += dec.decode(b, { stream: true });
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
	k.stop();
	return out.replace(/\r\n/g, "\n");
}

const line = (out, name) => {
	const m = out.match(new RegExp(`^selftest9p: ${name}\\b.*$`, "m"));
	assert.ok(m, `no selftest9p line for ${name}:\n${out}`);
	return m[0];
};
const DONE = /^selftest9p: done, \d+ failures$/m;

test("host9p imports: sync, promised, null and thrown replies; pieces; close", async () => {
	const mem = new Uint8Array(4096);
	let raised = 0;
	/** @type {Array<(r: Uint8Array|null) => void>} */
	const later = [];
	const msg = (type, tag, extra = 0) => {
		const b = new Uint8Array(7 + extra);
		b[0] = b.length; b[4] = type; b[5] = tag;
		return b;
	};
	const server = {
		connection: () => ({
			request(t) {
				const tag = t[5];
				if (tag === 1) return msg(t[4] + 1, tag, 10);	/* at once */
				if (tag === 2) return new Promise((r) => later.push(r));	/* later */
				if (tag === 3) return null;	/* never */
				throw new Error("server broke");
			},
		}),
	};
	const im = host9pImports(server, { mem: () => mem, raise: () => raised++ });
	const put = (b) => { mem.set(b, 100); return b.length; };
	const c = im.host_9p_open();
	assert.equal(c, 0);
	assert.equal(im.host_9p_read(c, 0, 64), 0);
	assert.equal(im.host_9p_write(c, 100, put(msg(116, 1))), 0);
	assert.equal(im.host_9p_read(c, 0, 10), 10);	/* a 17-byte reply in two pieces */
	assert.equal(im.host_9p_read(c, 10, 64), 7);
	assert.equal(mem[4], 117);
	assert.equal(im.host_9p_write(c, 100, put(msg(116, 2))), 0);
	assert.equal(im.host_9p_write(c, 100, put(msg(116, 3))), 0);
	assert.equal(im.host_9p_write(c, 100, put(msg(116, 4))), 0);
	assert.equal(im.host_9p_read(c, 0, 64) > 9, true);	/* tag 4: an Rerror for the throw */
	assert.equal(mem[4], 107);
	assert.match(new TextDecoder().decode(mem.subarray(9, mem[7] + 9)), /server broke/);
	assert.equal(im.host_9p_read(c, 0, 64), 0);
	assert.equal(raised, 0);
	later.shift()(msg(117, 2, 3));
	await new Promise((r) => setTimeout(r, 0));
	assert.equal(raised, 1);
	assert.equal(im.host_9p_read(c, 0, 64), 10);
	assert.equal(mem[5], 2);
	assert.equal(im.host_9p_read(c, 0, 64), 0);	/* tag 3 never answers */
	/* a reply that settles after close is dropped */
	assert.equal(im.host_9p_write(c, 100, put(msg(116, 2))), 0);
	im.host_9p_close(c);
	later.shift()(msg(117, 2));
	await new Promise((r) => setTimeout(r, 0));
	assert.equal(raised, 1);
	assert.equal(im.host_9p_read(c, 0, 64), -1);
	assert.equal(im.host_9p_write(c, 100, 7), -1);
	assert.equal(host9pImports(undefined, { mem: () => mem, raise() {} }).host_9p_open(), -1);
});

test("#Z without a host file server", async () => {
	const out = await run("console=0\nselftest9p=nofs\n", (t) => DONE.test(t), undefined);
	assert.ok(line(out, "nofs").endsWith("open 'no host 9P file server (boot without fs): '#Z/9p''"), line(out, "nofs"));
	assert.match(out, /^selftest9p: done, 0 failures$/m);
});

test("#Z through devmnt: files, directories, wstat, errors, lazy replies, flush, concurrency, two mounts", async () => {
	const tree = new Tree({ uid: "glenda" });
	const BIG = 6 << 20, CONC = 1 << 20;
	const big = pattern(BIG, 1);
	tree.writeFile("/small", "hello from the host 9P server\n");
	tree.writeFile("/big", big);
	for (const n of ["a", "b", "c"]) tree.writeFile(`/dir/${n}`, `file ${n}\n`);
	tree.mkdir("/dir/sub");
	tree.writeFile("/ro", "read only\n", { mode: 0o444, uid: "sys", gid: "sys" });
	tree.writeFile("/wstat", "0123456789");
	const LAZYMS = 100;
	tree.writeFile("/lazy", () => new Promise((r) => setTimeout(() => r(enc.encode("lazy contents\n")), LAZYMS)), { length: 14 });
	tree.writeFile("/never", () => new Promise(() => {}), { length: 10 });
	const conc = [];
	for (let i = 0; i < 4; i++) {
		conc.push(pattern(CONC, 100 + i));
		tree.writeFile(`/c${i}`, conc[i]);
	}
	const srv = new Fs9p(tree, { user: "glenda" });
	const rec = recording(srv);

	const out = await run("console=0\nselftest9p=1\n", (t) => DONE.test(t), rec);
	const say = (s) => console.log(`# ${s.replace(/^selftest9p: /, "")}`);

	assert.match(line(out, "raw"), /^selftest9p: raw ok: #Z lists '9p pmctl ', 3 malformed writes rejected/);
	assert.match(line(out, "mount /n"), /ok: flags MREPL\|MCREATE\|MCACHE$/);
	assert.match(line(out, "mount /mnt"), /ok: flags MREPL\|MCREATE$/);
	assert.match(line(out, "small"), /^selftest9p: small ok/);

	const b = line(out, "big");
	say(b);
	const bm = b.match(/^selftest9p: big ok: (\d+) bytes sha256 ([0-9a-f]{64}), first read \d+ ms (\d+) MB\/s, cached reread \d+ ms (\d+) MB\/s$/);
	assert.ok(bm, b);
	assert.equal(Number(bm[1]), BIG);
	assert.equal(bm[2], sha(big));

	const d = line(out, "dir").match(/^selftest9p: dir ok: (\d+) entries: (.*)$/);
	assert.ok(d);
	assert.deepEqual(d[2].split(" ").sort(), ["a", "b", "c", "sub"]);

	assert.match(line(out, "create"), /^selftest9p: create ok: wrote 102400 bytes in 8K writes, stat length 102400/);
	assert.match(line(out, "wstat"), /^selftest9p: wstat ok: truncated to 0, mode 600, renamed to renamed \(uid glenda\)$/);
	assert.ok(tree.walk("/renamed") && !tree.walk("/wstat") && !tree.walk("/dir/new"));

	const er = line(out, "errors");
	say(er);
	assert.ok(er.includes("nonexistent 'file does not exist: '/n/nope''"), er);
	assert.ok(er.includes("readonly 'permission denied: '/n/ro''"), er);
	assert.match(er, /chown 'wstat -- attempt to change uid'/);

	const lz = line(out, "lazy").match(/^selftest9p: lazy ok: read after (\d+) ms$/);
	assert.ok(lz, line(out, "lazy"));
	assert.ok(Number(lz[1]) >= LAZYMS - 5, `lazy read took ${lz[1]} ms`);

	const fl = line(out, "flush");
	say(fl);
	assert.match(fl, /^selftest9p: flush ok: reader interrupted after \d+ ms with 'interrupted: '\/n\/never''$/);

	for (let i = 0; i < 4; i++)
		assert.match(out, new RegExp(`^selftest9p: conc c${i}: ${CONC} bytes sha256 ${sha(conc[i])}$`, "m"));
	const cc = line(out, "conc ok");
	say(cc);

	const mn = line(out, "mnt");
	say(mn);
	assert.match(mn, /^selftest9p: mnt ok: .* same sha256; xfile seen through \/n: 'second version'$/);
	assert.match(line(out, "unmount"), /^selftest9p: unmount ok/);
	assert.match(out, /^selftest9p: done, 0 failures$/m);
	assert.doesNotMatch(out, /FAIL|panic/);

	// the host's view: raw + two mounts = three connections, all closed
	assert.equal(rec.conns.length, 3);
	const [raw, n, m] = rec.conns;
	assert.equal(raw.msize, 8192 + 24);
	assert.deepEqual(rec.conns.map((c) => c.closed), [true, true, true], "a connection was not closed");
	assert.ok(n.types.get(108) >= 1, "no Tflush on the /n connection");
	assert.equal(n.conn.npending, 0, "a flushed request is still pending in the server");
	assert.ok(n.async >= 2, "lazy replies were not asynchronous");
	const T = (r, t) => r.types.get(t) ?? 0;
	console.log(`# msize ${n.msize}; /n (MCACHE): ${T(n, 116)} Tread, ${(n.rread / 1048576).toFixed(1)} MiB read from the host` +
		` (files read: ${((2 * BIG + 4 * CONC) / 1048576).toFixed(1)} MiB); /mnt: ${T(m, 116)} Tread, ${(m.rread / 1048576).toFixed(1)} MiB`);
	// the cached reread of /big did not go to the host
	assert.ok(n.rread < BIG + 4 * CONC + (1 << 20), `cache: /n read ${n.rread} bytes from the host`);
	assert.ok(m.rread >= BIG, "/mnt read less than /big");
});

test("shell node root image: /arm64/bin/rc through the mount", async (t) => {
	const seed = seedPath();
	if (!fs.existsSync(seed)) {
		t.skip(`no seed at ${seed}`);
		return;
	}
	const img = path.join(ROOT, "build", "root.tar.gz");
	if (!fs.existsSync(img)) {
		const r = mkseedroot({ seed });
		const { gzip9 } = await import("../tools/mkseedroot.mjs");
		fs.mkdirSync(path.dirname(img), { recursive: true });
		fs.writeFileSync(img, gzip9(r.tar));
	}
	const bytes = await gunzipMaybe(new Uint8Array(fs.readFileSync(img)));
	const tree = new Tree({ uid: "sys" });
	const st = loadTar(tree, bytes);
	const rc = tree.walk("/arm64/bin/rc");
	assert.ok(rc, "no /arm64/bin/rc in the image");
	const rcbytes = /** @type {Uint8Array} */ (tree.readFile("/arm64/bin/rc"));
	const out = await run("console=0\nselftest9p=rc\n", (s) => DONE.test(s), new Fs9p(tree, { user: "glenda" }));
	const l = line(out, "rc ok");
	console.log(`# image ${st.files} files, ${st.dirs} dirs; ${l.replace(/^selftest9p: /, "")}`);
	const m = l.match(/stat length (\d+) mode (\d+), read (\d+) bytes in \d+ ms, magic (0x[0-9a-f]{8}), sha256 ([0-9a-f]{64})$/);
	assert.ok(m, l);
	assert.equal(Number(m[1]), rcbytes.length);
	assert.equal(Number(m[3]), rcbytes.length);
	assert.equal(m[2], "775");
	assert.equal(Number(m[4]), 0x8000 | ((4 * 28) * 28 + 7), "not an arm64 a.out (R_MAGIC)");
	assert.equal(m[5], sha(rcbytes));
	const root = line(out, "root").match(/^selftest9p: root: \d+ entries: (.*)$/);
	assert.ok(root);
	for (const d of ["adm", "arm64", "bin", "dev", "env", "lib", "mnt", "n", "proc", "rc", "root", "srv", "sys", "tmp", "usr"])
		assert.ok(root[1].split(" ").includes(d), `/${d} missing from the root: ${root[1]}`);
	assert.match(out, /^selftest9p: done, 0 failures$/m);
});
