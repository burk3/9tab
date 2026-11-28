// SPDX-License-Identifier: MIT
// host/follow.mjs: a joiner's host follows the first node in the grid view (node --test).

import { test } from "node:test";
import assert from "node:assert/strict";
import { createLoopHub } from "../host/ether.mjs";
import { followFirst } from "../host/follow.mjs";

const tick = () => new Promise((r) => setTimeout(r, 10));

test("gone when the first node leaves, back when one returns; a late first sighting is neither", async () => {
	const hub = createLoopHub();
	const j = hub.open({ hello: { name: "cpu-1", role: "cpu" } });
	const ev = [];
	let peersSeen = 0;
	j.onpeers = () => peersSeen++;
	const f = followFirst(j, { onGone: () => ev.push("gone"), onBack: () => ev.push("back") });
	const first = hub.open({ hello: { name: "fs", role: "first" } });
	await tick();
	assert.deepEqual(ev, []);
	assert.ok(f.present);
	first.close();
	await tick();
	assert.deepEqual(ev, ["gone"]);
	const again = hub.open({ hello: { name: "fs", role: "first" } });
	await tick();
	assert.deepEqual(ev, ["gone", "back"]);
	assert.ok(peersSeen >= 3, "the port's own onpeers still runs");
	f.stop();
	again.close();
	await tick();
	assert.deepEqual(ev, ["gone", "back"]);
	hub.close();
});
