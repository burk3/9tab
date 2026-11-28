// SPDX-License-Identifier: MIT
// The grid as phones and tabs make it: each node its own Node process
// (node host/cli.mjs --hub ..., host/node.mjs, as a tab's worker runs it),
// joined through a real server/hub.mjs WebSocket switch (node --test).
// Needs build/9back.wasm and build/root.tar.gz.

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { missing, ROOT } from "./helpers/console.mjs";
import { ProcNode } from "./helpers/procnode.mjs";
import { createHub } from "../server/hub.mjs";

const skip = missing();
const G = "hubgridtest0000000000A";
const KEY = "hub-grid-test-key-012345";

/** @param {string} url @param {"first"|"cpu"|"term"} role @param {string} name */
const procNode = (url, role, name) => new ProcNode({ url, grid: G, key: KEY, role, name });

describe("grid over the hub server, a process per node", { skip: skip ?? false }, () => {
	let hub, url;
	const nodes = [];
	before(async () => {
		hub = createHub({ root: ROOT });
		const { port } = await hub.listen(0, "127.0.0.1");
		url = `http://127.0.0.1:${port}`;
	});
	after(async () => {
		for (const n of nodes) n.stop();
		await hub?.close?.();
	});

	test("first node, a cpu node and a terminal; rcpu and the shared root across processes", async () => {
		const first = procNode(url, "first", "fs");
		nodes.push(first);
		await first.start();
		const cpu = procNode(url, "cpu", "cpu-a");
		const term = procNode(url, "term", "term-a");
		nodes.push(cpu, term);
		await Promise.all([cpu.start(), term.start()]);
		console.log(`# processes: first node ${first.bootms.toFixed(0)} ms, cpu ${cpu.bootms.toFixed(0)} ms, terminal ${term.bootms.toFixed(0)} ms to their prompts`);
		assert.equal(first.ip, "10.9.0.1");
		assert.match(cpu.ip ?? "", /^10\.9\.0\.\d+$/);
		assert.match(await term.run("cat /net/ndb | sed 1q"), new RegExp(`^ip=${term.ip.replace(/\./g, "\\.")} `));
		assert.equal(await term.run("rcpu -h cpu-a -c 'cat /dev/sysname'"), "cpu-a");
		assert.equal(await cpu.run("rcpu -h fs -c 'cat /dev/sysname'"), "fs");
		assert.equal(await cpu.run("echo across processes >/usr/glenda/x.txt"), "");
		assert.equal(await term.run("cat /usr/glenda/x.txt; rm /usr/glenda/x.txt"), "across processes\n");
		// the hub's peers list carries each node's address (the worker's ipwatch, here the CLI's)
		const r = await fetch(`${url}/api/grid/${G}`);
		const peers = (await r.json()).peers;
		assert.deepEqual(peers.map((p) => p.name).sort(), ["cpu-a", "fs", "term-a"]);
		for (const p of peers) assert.match(p.device?.ip ?? "", /^10\.9\.0\.\d+$/, JSON.stringify(p));
	});
});
