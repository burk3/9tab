// SPDX-License-Identifier: MIT
// host/grid.mjs without kernels: the names in /lib/ndb/grid follow the
// peers list and dhcpd's lease records (/lib/ndb/dhcp/<ip>), in any order.

import { test } from "node:test";
import assert from "node:assert/strict";
import { Tree } from "../host/rootfs.mjs";
import { firstNode, names, leases, macHex } from "../host/grid.mjs";

const KEY = "grid-ndb-test-key-0123456";
const FM = "02:00:00:00:00:01";
const A = "02:00:00:00:aa:aa", B = "02:00:00:00:bb:bb", C = "02:00:00:00:cc:cc";
const tick = () => new Promise((r) => setTimeout(r, 0));

function tree() {
	const t = new Tree({ uid: "sys" });
	t.mkdir("/lib/ndb/dhcp");
	return t;
}
/** what dhcpd's commitbinding writes: the lease's end, then the client id */
const bind = (t, ip, mac, lease = 2000000000) => t.writeFile(`/lib/ndb/dhcp/${ip}`, `${lease}\nid01${macHex(mac)}\n`);
const ndb = (t) => new TextDecoder().decode(t.readFile("/lib/ndb/grid"));
const entries = (t) => ndb(t).split("\n").filter((l) => l.startsWith("sys="));
const peer = (mac, name, since, extra = {}) => ({ id: name + since, mac, name, role: "cpu", since, ...extra });
const firstPeer = { id: "f", mac: FM, name: "fs", role: "first", since: 1 };

test("the first node alone: its static entry", () => {
	const t = tree();
	firstNode(t, { name: "fs", mac: FM, key: KEY });
	assert.deepEqual(entries(t), [`sys=fs dom=fs.9back ether=${macHex(FM)} ip=10.9.0.1 role=first`]);
	assert.match(new TextDecoder().decode(t.readFile("/cfg/fs/cpustart")), /^ip\/dhcpd 10\.9\.0\.100 100$/m);
});

test("lease before hello, hello before lease: the same entry", async () => {
	for (const order of ["lease-first", "hello-first"]) {
		const t = tree();
		const g = firstNode(t, { name: "fs", mac: FM, key: KEY });
		const peers = [firstPeer, peer(A, "cpu-a", 2)];
		if (order === "lease-first") {
			bind(t, "10.9.0.199", A);
			await tick();
			assert.equal(entries(t).length, 1, "no name yet: no entry");
			g.update(peers);
		} else {
			g.update(peers);
			assert.equal(entries(t).length, 1, "no address yet: no entry");
			bind(t, "10.9.0.199", A);
			await tick();
		}
		assert.deepEqual(entries(t).slice(1), ["sys=cpu-a ip=10.9.0.199 role=cpu"], order);
		assert.equal(g.nodes.get("cpu-a"), "10.9.0.199");
	}
});

test("the file changes in place (cs re-opens a database file whose qid changed)", async () => {
	const t = tree();
	const g = firstNode(t, { name: "fs", mac: FM, key: KEY });
	const q0 = t.stat("/lib/ndb/grid").qid;
	g.update([firstPeer, peer(A, "cpu-a", 2)]);
	bind(t, "10.9.0.199", A);
	await tick();
	const q1 = t.stat("/lib/ndb/grid").qid;
	assert.equal(q1.path, q0.path);
	assert.ok(q1.vers > q0.vers);
});

test("a node that leaves is dropped; one that comes back with its MAC gets its entry again", async () => {
	const t = tree();
	const g = firstNode(t, { name: "fs", mac: FM, key: KEY });
	bind(t, "10.9.0.199", A);
	bind(t, "10.9.0.198", B);
	g.update([firstPeer, peer(A, "cpu-a", 2), peer(B, "term-b", 3, { role: "term" })]);
	assert.equal(entries(t).length, 3);
	g.update([firstPeer, peer(A, "cpu-a", 2)]);
	assert.deepEqual(entries(t).slice(1), ["sys=cpu-a ip=10.9.0.199 role=cpu"]);
	// a different node takes term-b's old address (its lease ran out): no stale entry
	bind(t, "10.9.0.198", C);
	g.update([firstPeer, peer(A, "cpu-a", 2), peer(C, "term-c", 4, { role: "term" })]);
	await tick();
	assert.deepEqual(entries(t).slice(1), ["sys=term-c ip=10.9.0.198 role=term", "sys=cpu-a ip=10.9.0.199 role=cpu"]);
});

test("role=: first, cpu or term from the peers list; anything else is a term", async () => {
	const t = tree();
	const g = firstNode(t, { name: "fs", mac: FM, key: KEY });
	bind(t, "10.9.0.100", A);
	bind(t, "10.9.0.101", B);
	bind(t, "10.9.0.102", C);
	g.update([firstPeer, peer(A, "cpu-a", 2), peer(B, "term-b", 3, { role: "term" }), peer(C, "odd-c", 4, { role: "first" })]);
	assert.deepEqual(entries(t), [
		`sys=fs dom=fs.9back ether=${macHex(FM)} ip=10.9.0.1 role=first`,
		"sys=cpu-a ip=10.9.0.100 role=cpu",
		"sys=term-b ip=10.9.0.101 role=term",
		"sys=odd-c ip=10.9.0.102 role=term",
	]);
	/* the terminal leaves: its row goes, the others stay as they were */
	assert.equal(g.update([firstPeer, peer(A, "cpu-a", 2), peer(C, "odd-c", 4, { role: "first" })]), true);
	assert.deepEqual(entries(t).map((l) => l.split(" ")[0]), ["sys=fs", "sys=cpu-a", "sys=odd-c"]);
});

test("never two nodes with one address, never one node with two", async () => {
	const t = tree();
	const g = firstNode(t, { name: "fs", mac: FM, key: KEY });
	// A has an old binding and a newer one (dhcpd keeps one per client; the latest wins)
	bind(t, "10.9.0.150", A, 1000);
	bind(t, "10.9.0.151", A, 2000);
	// B says it has A's address (device.ip); dhcpd's record says otherwise
	g.update([firstPeer, peer(A, "cpu-a", 2), peer(B, "cpu-b", 3, { device: { ip: "10.9.0.151" } })]);
	assert.deepEqual(entries(t).slice(1), ["sys=cpu-a ip=10.9.0.151 role=cpu"]);
	// without any record, what a node says of itself is taken
	g.update([firstPeer, peer(A, "cpu-a", 2), peer(B, "cpu-b", 3, { device: { ip: "10.9.0.160" } })]);
	assert.deepEqual(entries(t).slice(1), ["sys=cpu-a ip=10.9.0.151 role=cpu", "sys=cpu-b ip=10.9.0.160 role=cpu"]);
	// records that are not ether clients' are ignored
	t.writeFile("/lib/ndb/dhcp/10.9.0.170", "2147483647\ndeclined by id01020000000000aa\n");
	t.writeFile("/lib/ndb/dhcp/10.9.0.171", "");
	assert.deepEqual([...leases(t)].map(([m, l]) => [m, l.ip]), [[macHex(A), "10.9.0.151"]]);
});

test("names: the first holder keeps a name, a later one gets an alias", () => {
	const l = [firstPeer, peer(A, "cpu-x", 2), peer(B, "cpu-x", 3), peer(C, "fs", 4)];
	const n = names(l, { mac: FM, name: "fs" });
	assert.equal(n.get(macHex(FM)), "fs");
	assert.equal(n.get(macHex(A)), "cpu-x");
	assert.equal(n.get(macHex(B)), "cpu-x-bbbb");
	assert.equal(n.get(macHex(C)), "fs-cccc");
	// the holder leaves: the next one has the name
	assert.equal(names([firstPeer, peer(B, "cpu-x", 3)], { mac: FM, name: "fs" }).get(macHex(B)), "cpu-x");
	// an alias never takes a name a node has
	const m = names([firstPeer, peer(A, "cpu-x", 2), peer(B, "cpu-x", 3), peer(C, "cpu-x-bbbb", 4)], { mac: FM, name: "fs" });
	assert.equal(m.get(macHex(C)), "cpu-x-bbbb");
	assert.equal(m.get(macHex(B)), "cpu-x-00bbbb");
	// bad names are not listed
	assert.equal(names([firstPeer, peer(A, "a b", 2)], { mac: FM, name: "fs" }).has(macHex(A)), false);
});

test("a joiner's entry has no dom= (dhcpd would hand it out as the node's own name): alias and name alike", async () => {
	const t = tree();
	const g = firstNode(t, { name: "fs", mac: FM, key: KEY });
	g.update([firstPeer, peer(A, "cpu-x", 2), peer(B, "cpu-x", 3)]);
	bind(t, "10.9.0.198", A);
	bind(t, "10.9.0.199", B);
	await tick();
	assert.deepEqual(entries(t).slice(1), ["sys=cpu-x ip=10.9.0.198 role=cpu", "sys=cpu-x-bbbb ip=10.9.0.199 role=cpu"]);
	// the holder leaves: the other's entry takes the name, still without dom=
	g.update([firstPeer, peer(B, "cpu-x", 3)]);
	assert.deepEqual(entries(t).slice(1), ["sys=cpu-x ip=10.9.0.199 role=cpu"]);
});
