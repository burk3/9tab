// SPDX-License-Identifier: MIT
/**
 * One grid node, as a tab (web/node-worker.mjs) or the CLI (host/cli.mjs
 * --hub) runs it (AGENTS.md "Grid and join"):
 *
 * - every role: boot configuration from gridconf's nodeConf, the machine
 *   key in #Z/nvram from the join key (rootimage machineNvram, authkeys
 *   gridSecrets), the ether port, its address learnt from its frames and
 *   published in its hello (ipwatch);
 * - the first node: the root image behind #Z, with the grid's files
 *   (grid.mjs: /adm/keys, /lib/ndb/grid kept current from the peers,
 *   /cfg/<name>/cpustart);
 * - a joiner: no root of its own; when the first node leaves the grid its
 *   console says so, and when a first node is back it boots again
 *   (follow.mjs);
 * - a kernel reboot boots again on the same tree, nvram and port.
 *
 * No Node-only APIs.
 *
 * @module node
 */

import { boot } from './kernel.mjs';
import { nodeConf } from './gridconf.mjs';
import { loadRootImage, machineNvram, checkBootConf } from './rootimage.mjs';
import { firstNode } from './grid.mjs';
import { followFirst, GONE, BACK } from './follow.mjs';
import { watchAddress } from './ipwatch.mjs';

/**
 * @typedef {object} NodeOptions
 * @property {WebAssembly.Module|Uint8Array|ArrayBuffer} wasm
 * @property {'first'|'cpu'|'term'} role
 * @property {string} name   sysname
 * @property {string} grid
 * @property {string} key    the join key
 * @property {string} [conf] extra boot configuration lines
 * @property {string} [confText] the whole boot configuration (a page's nodeConf), instead
 * @property {any} [port]    the ether port (host/ether.mjs)
 * @property {Uint8Array|ReadableStream<Uint8Array>} [root]  the root image (first node)
 * @property {object} [device]  the hello's device object (the address is added to it)
 * @property {boolean} [jit]
 * @property {(b: Uint8Array) => void} [onConsole]
 * @property {(state: string, message?: string) => void} [onState]  booting, running, rebooting, then the end (halted, stopped, panicked, trapped)
 * @property {(ip: string) => void} [onAddress]
 */

const enc = new TextEncoder();

/**
 * Run a node until it halts, panics or is stopped.
 * @param {NodeOptions} o
 */
export async function runNode(o) {
	const conf = o.confText ?? nodeConf({ role: o.role, name: o.name, grid: o.grid, key: o.key, conf: o.conf });
	const nvram = machineNvram({ key: o.key });
	const onConsole = o.onConsole ?? (() => {});
	const state = o.onState ?? (() => {});
	let fs, tree, grid;
	if (o.role === 'first') {
		if (!o.root) throw new Error('the first node needs a root image');
		if (!o.port) throw new Error('the first node needs an ether port');
		const img = await loadRootImage(o.root);
		fs = img.fs;
		tree = img.tree;
		grid = firstNode(tree, { name: o.name, mac: o.port.mac, key: o.key });
		grid.update(o.port.peers);
	}
	checkBootConf(conf, nvram);
	if (o.port) {
		const prev = o.port.onpeers;
		o.port.onpeers = (l) => {
			prev?.(l);
			grid?.update(l);
		};
		watchAddress(o.port, (ip) => {
			o.port.setHello?.({ device: { ...(o.device ?? {}), ip } });
			o.onAddress?.(ip);
		});
	}
	/** @type {any} */
	let k = null;
	let stopped = false;
	let again = false;
	const follow = o.role !== 'first' && o.port ? followFirst(o.port, {
		onGone() { onConsole(enc.encode(GONE)); },
		onBack() {
			if (!k) return;
			onConsole(enc.encode(BACK));
			again = true;
			k.stop();
		},
	}) : null;
	/** @type {(r: any) => void} */
	let finish = () => {};
	const done = new Promise((r) => (finish = r));
	(async () => {
		let r;
		for (;;) {
			state('booting');
			k = await boot({ wasm: o.wasm, conf, fs, nvram, ether: o.port, jit: o.jit, onConsole, onPanic: () => {} });
			if (stopped) k.stop();
			state('running');
			r = await k.exited;
			if (stopped) break;
			if (r.reason === 'reboot' || (r.reason === 'stopped' && again)) {
				again = false;
				state('rebooting');
				continue;
			}
			break;
		}
		follow?.stop();
		k = null;
		finish(r);
	})().catch((e) => finish({ reason: 'trap', code: 1, message: String(e?.message ?? e) }));
	return {
		/** @param {Uint8Array|string} b */
		input(b) { k?.input(b); },
		stop() {
			stopped = true;
			k?.stop();
		},
		/** @type {Promise<import('./kernel.mjs').ExitResult>} */
		done,
		get kernel() { return k; },
		tree,
		fs,
		conf,
	};
}
