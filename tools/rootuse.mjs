#!/usr/bin/env node
// SPDX-License-Identifier: MIT
/**
 * Which files of the root a boot opens: the measurement behind the base
 * set of tools/root.proto.
 *
 *   node tools/rootuse.mjs [--no-jit] [--seed seed.tar] [--proto file]
 *
 * The whole system root (tools/rootsrc.mjs) is loaded the way a first node
 * loads it, but with every file a manifest file (only the directories and
 * the overlay are in the image; with --proto, the files that proto chooses
 * too), each loaded on first use from memory, and the loader records what
 * is loaded. Then, on a loop hub (host/ether.mjs), as a tab's
 * worker runs them (host/node.mjs runNode): a first node to its prompt; a
 * cpu joiner to its prompt; a term joiner with a screen to rio's shell
 * window. Every file the first node's tree loaded is printed with its size
 * and the boot that loaded it first, then the totals. With --proto (the
 * real base set) the list must be empty: no file is fetched in a boot.
 */

import { pathToFileURL, fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { mkseedroot, parseProto } from './mkseedroot.mjs';
import { createLoopHub } from '../host/ether.mjs';
import { runNode } from '../host/node.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const G = 'RRRRRRRRRRRRRRRRRRRRRR';
/* a throwaway join key: this grid lives in this process only */
const KEY = 'rootuse-measure-key-0123456789';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A screen that only keeps the pixels (to see rio's background and its window). */
class Screen {
	constructor(w, h) {
		this.width = w;
		this.height = h;
		this.rgba = new Uint8ClampedArray(w * h * 4);
	}
	flush(x, y, w, h, rgba) {
		for (let r = 0; r < h; r++) this.rgba.set(rgba.subarray(r * w * 4, (r + 1) * w * 4), ((y + r) * this.width + x) * 4);
	}
	cursor() {}
	/** @param {number} c 0xRRGGBB */
	share(c) {
		let n = 0;
		for (let i = 0; i < this.rgba.length; i += 4)
			if (this.rgba[i] === c >> 16 && this.rgba[i + 1] === ((c >> 8) & 255) && this.rgba[i + 2] === (c & 255)) n++;
		return n / (this.width * this.height);
	}
}

/**
 * @param {{ jit?: boolean, seed?: string, proto?: string, log?: (s: string) => void }} [o]
 * @returns {Promise<{ loaded: Map<string, { phase: string, length: number }>, boots: Record<string, number> }>}
 */
export async function measure(o = {}) {
	const log = o.log ?? (() => {});
	const r = mkseedroot({ seed: o.seed, rules: o.proto ? parseProto(readFileSync(o.proto, 'utf8')) : [] });
	/** @type {Map<string, Uint8Array>} */
	const data = new Map(r.lazy.map((f) => [f.path, f.data]));
	let phase = 'first';
	/** @type {Map<string, { phase: string, length: number }>} */
	const loaded = new Map();
	const wasm = await WebAssembly.compile(readFileSync(join(ROOT, 'build', o.jit === false ? '9back.wasm' : '9back-jit.wasm')));
	const hub = createLoopHub();
	/** @type {any[]} */
	const nodes = [];
	/** @type {Record<string, number>} */
	const boots = {};
	/** @param {'first'|'cpu'|'term'} role @param {string} name @param {RegExp | null} prompt @param {Screen} [screen] */
	async function start(role, name, prompt, screen) {
		const port = hub.open({ hello: { name, role } });
		let text = '';
		const dec = new TextDecoder();
		const t0 = performance.now();
		const node = await runNode({
			wasm, jit: o.jit !== false, role, name, grid: G, key: KEY, port, screen,
			root: role === 'first' ? r.tar : undefined,
			rootFiles: role === 'first' ? {
				manifest: /** @type {string} */ (r.manifest),
				load: (e) => {
					if (!loaded.has(e.path)) loaded.set(e.path, { phase, length: e.length });
					return /** @type {Uint8Array} */ (data.get(e.path));
				},
			} : undefined,
			onConsole: (b) => { text += dec.decode(b, { stream: true }); },
		});
		nodes.push(node);
		const end = performance.now() + 300000;
		for (;;) {
			if (performance.now() > end) throw new Error(`${name}: no prompt in 300 s; console:\n${text.slice(-2000)}`);
			if (prompt ? prompt.test(text) : screen && screen.share(0x777777) > 0.4 && screen.share(0xffffff) > 0.1) break;
			await sleep(100);
		}
		/* the boot's daemons settle */
		for (let n = -1; n !== text.length;) {
			n = text.length;
			await sleep(3000);
		}
		boots[name] = Math.round(performance.now() - t0);
		log(`rootuse: ${name} (${role}) up in ${boots[name]} ms; ${loaded.size} files loaded so far`);
	}
	try {
		phase = 'first';
		await start('first', 'fs', /# $/);
		phase = 'cpu';
		await start('cpu', 'cpu-u', /# $/);
		phase = 'term';
		await start('term', 'term-u', null, new Screen(800, 600));
	} finally {
		for (const n of nodes) n.stop();
		hub.close();
	}
	return { loaded, boots };
}

/** @param {string[]} argv */
async function main(argv) {
	/** @type {{ jit?: boolean, seed?: string, proto?: string }} */
	const o = {};
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === '--no-jit') o.jit = false;
		else if (a === '--seed' && i + 1 < argv.length) o.seed = argv[++i];
		else if (a === '--proto' && i + 1 < argv.length) o.proto = argv[++i];
		else {
			process.stderr.write('usage: node tools/rootuse.mjs [--no-jit] [--seed seed.tar] [--proto file]\n');
			process.exit(2);
		}
	}
	const { loaded } = await measure({ ...o, log: (s) => process.stderr.write(s + '\n') });
	let total = 0;
	/** @type {Record<string, number>} */
	const by = {};
	for (const [p, e] of [...loaded].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
		process.stdout.write(`${e.phase}\t${e.length}\t${p}\n`);
		total += e.length;
		by[e.phase] = (by[e.phase] ?? 0) + e.length;
	}
	process.stdout.write(`# ${loaded.size} files, ${total} bytes (${Object.entries(by).map(([k, v]) => `${k} ${v}`).join(', ')})\n`);
	process.exit(0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	main(process.argv.slice(2)).catch((e) => {
		process.stderr.write(`rootuse: ${e.stack ?? e}\n`);
		process.exit(1);
	});
}
