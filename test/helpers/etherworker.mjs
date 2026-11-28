// SPDX-License-Identifier: MIT
/**
 * Worker for test/ether.test.mjs: joins a hub, answers every "ping"
 * frame (byte 14 == 1) with a "pong" (byte 14 == 2, its own source MAC),
 * and records what it received.
 */
import { parentPort, workerData } from 'node:worker_threads';
import { openEther } from '../../host/ether.mjs';

const port = openEther({ hub: workerData.hub });
/** @type {number[][]} */
const got = [];
port.onframe = (f) => {
	got.push([...f.subarray(6, 12), f[14], f[15], f.length]);
	if (f[14] === 1) {
		const r = f.slice();
		r.set(f.subarray(6, 12), 0);
		r.set(port.mac, 6);
		r[14] = 2;
		port.send(r);
	}
};
parentPort.on('message', (m) => {
	if (m === 'report') parentPort.postMessage({ got, stats: port.stats });
	else if (m === 'close') {
		port.close();
		parentPort.close();
	}
});
parentPort.postMessage({ ready: true, mac: port.mac });
