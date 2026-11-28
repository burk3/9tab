// SPDX-License-Identifier: MIT
// The persistent root tree (host/rootstate.mjs): the difference between a
// live tree and its image, saved and applied again on a fresh load; the
// directory store (host/statedir.mjs). Tree level, no kernel (node --test).

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Tree, loadTar, DMAPPEND } from "../host/rootfs.mjs";
import { tar } from "../host/tar.mjs";
import { openState, MemoryStore, recordOf, baseline } from "../host/rootstate.mjs";
import { DirStore } from "../host/statedir.mjs";

const enc = new TextEncoder();
const dec = new TextDecoder();

/** an image: path -> content (string) or null for a directory */
function image(files) {
	return tar(Object.entries(files).map(([name, data]) => data === null
		? { name, type: "dir", mode: 0o775, uid: "sys", gid: "sys", mtime: 100 }
		: { name, data, mode: 0o664, uid: "sys", gid: "sys", mtime: 100 }));
}

const IMG = {
	"lib/": null, "lib/a": "image a\n", "lib/b": "image b\n", "lib/c": "image c\n",
	"lib/sub/": null, "lib/sub/x": "x\n", "lib/sub/y": "y\n",
	"usr/": null, "usr/glenda/": null, "usr/glenda/profile": "profile\n",
	"keep/": null, "keep/k": "k\n",
};

/** a tree loaded from an image, with a clock the test moves */
function load(img, clock) {
	const tree = new Tree({ uid: "sys", gid: "sys", now: () => clock.t });
	loadTar(tree, img);
	return tree;
}

/** fs9p's primitives, as a 9P client's requests reach them */
const ops = {
	/** @param {Tree} t */
	create(t, p, data, user = "glenda") {
		const n = t.writeFile(p, "", { uid: user, gid: user });
		if (data) t._write(n, 0, enc.encode(data), user);
		return n;
	},
	mkdir(t, p, user = "glenda") { return t.mkdir(p, { uid: user, gid: user }); },
	append(t, p, data, user = "glenda") { const n = t.walk(p); t._write(n, n.length, enc.encode(data), user); },
	truncate(t, p, len, user = "glenda") { t._truncate(t.walk(p), len, user); },
	remove(t, p) { t._remove(t.walk(p)); },
	rename(t, p, name) {
		const n = t.walk(p);
		const old = t.pathOf(n);
		t._rename(n, name);
		n.vers++;
		t._emit("wstat", n, old);
	},
	chmod(t, p, mode) { const n = t.walk(p); n.mode = ((n.mode & 0x80000000) | mode) >>> 0; n.vers++; t._emit("wstat", n); },
};

/** everything a stat shows but qid and atime, and contents */
function dump(tree) {
	const out = {};
	const walk = (n, p) => {
		out[p] = { dir: n.isDir, mode: n.mode, uid: n.uid, gid: n.gid, muid: n.muid, mtime: n.mtime,
			data: n.isDir ? null : dec.decode(n.data.subarray(0, n.length)) };
		if (n.children) for (const c of n.children.values()) walk(c, (p === "/" ? "" : p) + "/" + c.name);
	};
	walk(tree.root, "/");
	/* the root has no entry in an image: its time is the load's */
	delete out["/"].mtime;
	return out;
}

const read = (t, p) => dec.decode(t.readFile(p));

describe("difference logic", () => {
	test("every kind of change survives a reload onto a fresh copy of the image", async () => {
		const clock = { t: 1000 };
		const img = image(IMG);
		const store = new MemoryStore();
		const t1 = load(img, clock);
		const st = await openState(t1, store, { delay: 1e9 });
		clock.t++; ops.create(t1, "/usr/glenda/new", "new file\n");
		clock.t++; ops.append(t1, "/lib/a", "appended\n");
		clock.t++; ops.truncate(t1, "/lib/b", 3);
		clock.t++; ops.mkdir(t1, "/usr/glenda/d1"); ops.mkdir(t1, "/usr/glenda/d1/d2"); ops.create(t1, "/usr/glenda/d1/d2/deep", "deep\n");
		clock.t++; ops.remove(t1, "/lib/c");
		clock.t++; ops.rename(t1, "/usr/glenda/new", "renamed");
		clock.t++; ops.rename(t1, "/lib/sub", "moved");
		clock.t++; ops.chmod(t1, "/usr/glenda/renamed", 0o600);
		clock.t++; ops.chmod(t1, "/lib/a", DMAPPEND | 0o664);
		await st.flush();
		assert.equal(st.pending, 0);
		const want = dump(t1);

		clock.t = 5000;
		const t2 = load(img, clock);
		const st2 = await openState(t2, store, { delay: 1e9 });
		assert.deepEqual(dump(t2), want);
		assert.equal(read(t2, "/lib/a"), "image a\nappended\n");
		assert.equal(read(t2, "/lib/b"), "ima");
		assert.equal(t2.walk("/lib/c"), null);
		assert.equal(t2.walk("/lib/sub"), null);
		assert.equal(read(t2, "/lib/moved/x"), "x\n");
		assert.equal(read(t2, "/usr/glenda/d1/d2/deep"), "deep\n");
		assert.equal(t2.walk("/usr/glenda/renamed").mode, 0o600);
		// untouched paths have no record
		const paths = [...store.records.keys()];
		assert.ok(!paths.includes("/keep") && !paths.includes("/keep/k") && !paths.includes("/usr/glenda/profile"), paths.join(" "));
		// nothing to save after a load
		await st2.flush();
		assert.equal(st2.stats.flushes, 0);
	});

	test("a new image shows through untouched paths only", async () => {
		const clock = { t: 1000 };
		const store = new MemoryStore();
		const t1 = load(image(IMG), clock);
		const st = await openState(t1, store, { delay: 1e9 });
		clock.t++;
		ops.append(t1, "/lib/a", "mine\n");
		ops.remove(t1, "/lib/b");
		ops.remove(t1, "/lib/sub/x");
		ops.remove(t1, "/lib/sub/y");
		ops.remove(t1, "/lib/sub");
		await st.flush();

		const img2 = image({ ...IMG, "lib/a": "image a v2\n", "lib/b": "image b v2\n", "keep/k": "k v2\n",
			"lib/sub/z": "z, new in v2\n", "keep/new": "new in v2\n" });
		const t2 = load(img2, clock);
		await openState(t2, store, { delay: 1e9 });
		assert.equal(read(t2, "/keep/k"), "k v2\n", "untouched path: the new image's version");
		assert.equal(read(t2, "/keep/new"), "new in v2\n");
		assert.equal(read(t2, "/lib/a"), "image a\nmine\n", "changed path: the saved version wins");
		assert.equal(t2.walk("/lib/b"), null, "removed path stays removed");
		assert.equal(t2.walk("/lib/sub"), null, "a removed directory stays removed, new entries under it too");
	});

	test("a directory removed and created again holds only what was put in it", async () => {
		const clock = { t: 1000 };
		const store = new MemoryStore();
		const t1 = load(image(IMG), clock);
		const st = await openState(t1, store, { delay: 1e9 });
		clock.t++;
		ops.remove(t1, "/lib/sub/x");
		ops.remove(t1, "/lib/sub/y");
		ops.remove(t1, "/lib/sub");
		clock.t++;
		ops.mkdir(t1, "/lib/sub");
		ops.create(t1, "/lib/sub/x", "my x\n");
		await st.flush();
		assert.equal(store.records.get("/lib/sub").fresh, true);
		const want = dump(t1);
		const t2 = load(image({ ...IMG, "lib/sub/w": "new in v2\n" }), clock);
		await openState(t2, store, { delay: 1e9 });
		assert.deepEqual(t2.list("/lib/sub"), ["x"]);
		assert.equal(read(t2, "/lib/sub/x"), "my x\n");
		assert.deepEqual(dump(t2), want);
	});

	test("a rename over an existing name", async () => {
		const clock = { t: 1000 };
		const store = new MemoryStore();
		const img = image(IMG);
		const t1 = load(img, clock);
		const st = await openState(t1, store, { delay: 1e9 });
		clock.t++;
		// mv /lib/a /lib/b: the target goes, then the rename
		ops.remove(t1, "/lib/b");
		ops.rename(t1, "/lib/a", "b");
		// a directory onto an emptied image directory's name
		ops.remove(t1, "/keep/k");
		ops.remove(t1, "/keep");
		ops.rename(t1, "/lib/sub", "keep");
		ops.rename(t1, "/lib/keep", "sub2");
		await st.flush();
		const want = dump(t1);
		const t2 = load(img, clock);
		await openState(t2, store, { delay: 1e9 });
		assert.deepEqual(dump(t2), want);
		assert.equal(read(t2, "/lib/b"), "image a\n");
		assert.equal(t2.walk("/lib/a"), null);
		assert.equal(t2.walk("/keep"), null);
		assert.deepEqual(t2.list("/lib/sub2").sort(), ["x", "y"]);
	});

	test("a path changed back to the image's has no record", async () => {
		const clock = { t: 1000 };
		const store = new MemoryStore();
		const t1 = load(image(IMG), clock);
		const st = await openState(t1, store, { delay: 1e9 });
		ops.rename(t1, "/lib/a", "aa");
		await st.flush();
		assert.ok(store.records.has("/lib/aa") && store.records.get("/lib/a").kind === "gone");
		ops.rename(t1, "/lib/aa", "a");
		await st.flush();
		assert.ok(!store.records.has("/lib/aa") && !store.records.has("/lib/a"), [...store.records.keys()].join(" "));
	});

	test("excluded paths are never saved nor applied", async () => {
		const clock = { t: 1000 };
		const store = new MemoryStore();
		const exclude = (p) => p === "/lib/hostfile";
		const t1 = load(image(IMG), clock);
		const st = await openState(t1, store, { delay: 1e9, exclude });
		t1.writeFile("/lib/hostfile", "written by the host\n");
		await st.flush();
		assert.ok(!store.records.has("/lib/hostfile"));
		assert.equal(store.records.size, 0, [...store.records.keys()].join(" "));
		store.records.set("/lib/hostfile", { path: "/lib/hostfile", kind: "file", mode: 0o664, uid: "x", gid: "x", muid: "x", mtime: 1, data: enc.encode("stale") });
		const t2 = load(image(IMG), clock);
		await openState(t2, store, { delay: 1e9, exclude });
		assert.equal(t2.walk("/lib/hostfile"), null);
	});

	test("write-behind: flushed about a second after a change", async () => {
		const clock = { t: 1000 };
		const store = new MemoryStore();
		const t1 = load(image(IMG), clock);
		await openState(t1, store);
		ops.create(t1, "/usr/glenda/soon", "soon\n");
		assert.equal(store.commits, 0);
		await new Promise((r) => setTimeout(r, 1500));
		assert.equal(store.commits, 1);
		assert.equal(dec.decode(store.records.get("/usr/glenda/soon").data), "soon\n");
	});

	test("a failing store: one line, the tree goes on, saved again once it works", async () => {
		const clock = { t: 1000 };
		let broken = true;
		const store = new MemoryStore({ failCommit: () => broken });
		const lines = [];
		const t1 = load(image(IMG), clock);
		const st = await openState(t1, store, { delay: 1e9, onLine: (l) => lines.push(l) });
		ops.create(t1, "/usr/glenda/f1", "1\n");
		await st.flush();
		ops.create(t1, "/usr/glenda/f2", "2\n");
		await st.flush();
		assert.equal(lines.length, 1);
		assert.match(lines[0], /^9back: the grid's files are not being saved \(storage failing\); they live in this node's memory only$/);
		assert.equal(read(t1, "/usr/glenda/f2"), "2\n");
		assert.ok(st.failing);
		broken = false;
		await st.flush();
		assert.equal(lines.length, 2);
		assert.match(lines[1], /being saved again/);
		assert.ok(store.records.has("/usr/glenda/f1") && store.records.has("/usr/glenda/f2"));
		await st.close();
		const lines2 = [];
		await openState(load(image(IMG), clock), new MemoryStore({ failLoad: true }), { onLine: (l) => lines2.push(l) });
		assert.equal(lines2.length, 1);
		assert.match(lines2[0], /not being saved \(storage unavailable\)/);
	});

	test("recordOf: shapes", () => {
		const clock = { t: 1000 };
		const t = load(image(IMG), clock);
		const base = baseline(t);
		assert.equal(recordOf(t, base, "/lib/a"), null);
		ops.append(t, "/lib/a", "z");
		const r = recordOf(t, base, "/lib/a");
		assert.deepEqual(Object.keys(r).sort(), ["data", "gid", "kind", "mode", "mtime", "muid", "path", "uid"]);
		ops.remove(t, "/lib/b");
		assert.deepEqual(recordOf(t, base, "/lib/b"), { path: "/lib/b", kind: "gone" });
	});
});

describe("directory store", () => {
	const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "9back-state-"));

	test("round trip through a directory, a leftover .tmp and a broken batch", async () => {
		const dir = tmp();
		try {
			const clock = { t: 1000 };
			const img = image(IMG);
			const t1 = load(img, clock);
			const st = await openState(t1, new DirStore(dir), { delay: 1e9 });
			ops.create(t1, "/usr/glenda/a", "one\n");
			await st.flush();
			ops.append(t1, "/usr/glenda/a", "two\n");
			ops.remove(t1, "/lib/c");
			await st.flush();
			const want = dump(t1);
			// a kill in the middle of a commit leaves a .tmp; a torn batch (not ours) does not parse
			fs.writeFileSync(path.join(dir, "0000000099.b.tmp"), "partial");
			fs.writeFileSync(path.join(dir, "0000000050.b"), "9BST garbage");
			const s2 = new DirStore(dir);
			const t2 = load(img, clock);
			await openState(t2, s2, { delay: 1e9 });
			assert.deepEqual(dump(t2), want);
			assert.equal(s2.warnings.length, 1);
			assert.ok(!fs.existsSync(path.join(dir, "0000000099.b.tmp")));
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("compaction keeps the state and bounds the directory", async () => {
		const dir = tmp();
		try {
			const s = new DirStore(dir);
			await s.load();
			const big = new Uint8Array(1 << 20).fill(7);
			for (let i = 0; i < 12; i++)
				await s.commit({ put: [{ path: "/f", kind: "file", mode: 0o664, uid: "u", gid: "g", muid: "u", mtime: i, data: big },
					{ path: `/n${i}`, kind: "file", mode: 0o664, uid: "u", gid: "g", muid: "u", mtime: i, data: enc.encode(String(i)) }] });
			await s.commit({ del: ["/n0"] });
			assert.ok(s.compactions >= 1);
			assert.ok(s.diskBytes < 3 * (1 << 20) + (4 << 20), String(s.diskBytes));
			const recs = await new DirStore(dir).load();
			assert.equal(recs.length, 12);
			assert.equal(recs.find((r) => r.path === "/f").mtime, 11);
			assert.equal(recs.find((r) => r.path === "/f").data.length, 1 << 20);
			assert.ok(!recs.some((r) => r.path === "/n0"));
			assert.equal(dec.decode(recs.find((r) => r.path === "/n11").data), "11");
			await s.clear();
			assert.equal((await new DirStore(dir).load()).length, 0);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});
