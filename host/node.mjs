// SPDX-License-Identifier: MIT
/**
 * One grid node, as a tab (web/node-worker.mjs) or the CLI (host/cli.mjs
 * --hub) runs it (AGENTS.md "Grid and join"):
 *
 * - every role: boot configuration from gridconf's nodeConf, the machine
 *   key in #Z/nvram from the join key (rootimage machineNvram, authkeys
 *   gridSecrets), the ether port, its address learnt from its frames and
 *   published in its hello (ipwatch);
 * - the first node: the root image behind #Z, with its manifest's files
 *   loaded on first use (`rootFiles`, host/rootimage.mjs), with the grid's files
 *   (grid.mjs: /adm/keys, /lib/ndb/grid kept current from the peers and
 *   dhcpd's lease records, /cfg/<name>/cpustart);
 * - a joiner whose hello name another node has already: its console says
 *   what the grid's ndb calls it instead (grid.mjs names);
 * - a joiner: no root of its own; when the first node leaves the grid its
 *   console says so; when the same first node (its kernel boot) is back
 *   it carries on, when a new one is it boots again; when its own link
 *   to the grid goes and comes back its console says that (a hybrid
 *   port's hub link: that it still reaches the nodes of its browser, when
 *   it does), and it carries on; when the root it booted from is gone (the first
 *   node's kernel is a new one, or the root connection was reset) it
 *   says so and boots again (follow.mjs);
 * - the first node's tree is persistent when a state store is given
 *   (host/rootstate.mjs: the changes against the image, flushed
 *   write-behind, and at once when the kernel halts, reboots or is
 *   stopped, before `done` resolves); the files grid.mjs writes at every
 *   boot are not saved;
 * - every kernel boot draws a new `boot` id for the node's hello;
 * - a kernel reboot boots again on the same tree, nvram and port;
 * - user code runs with kwemu's JIT when the kernel has it
 *   (build/9tab-jit.wasm); `chooseKernel` picks and loads the one kernel
 *   a node runs (the JIT one unless it is turned off or this environment
 *   cannot run the JIT), and a JIT kernel that fails to boot is replaced by
 *   the interpreter kernel, with one console line saying why.
 *
 * No Node-only APIs.
 *
 * @module node
 */

import { boot } from './kernel.mjs';
import { nodeConf } from './gridconf.mjs';
import { loadRootImage, machineNvram, checkBootConf } from './rootimage.mjs';
import { firstNode, names, macHex, hostFiles } from './grid.mjs';
import { openState, baseline, ownFiles } from './rootstate.mjs';
import { followFirst, watchRootReset, GONE, GONEDIRECT, BACK, RETURNED, LOST, LOSTHUB, LINKED, NEWFIRST, RESET } from './follow.mjs';
import { watchAddress } from './ipwatch.mjs';
import { jitUnusable, moduleIsMemory64 } from './jit.mjs';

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
 * @property {import('./rootimage.mjs').RootFiles | { missing: string }} [rootFiles]  the image's manifest
 *   and how its files are loaded on first use (rootimage.mjs); `missing`: there is none, and why (one
 *   console line says the rest of the system is not available)
 * @property {import('./rootstate.mjs').StateStore} [state]  where the first node's tree keeps its changes
 * @property {object} [device]  the hello's device object (the address is added to it)
 * @property {boolean} [jit]  run user code with the JIT (default: when `wasm` is a JIT kernel)
 * @property {() => Promise<WebAssembly.Module|Uint8Array|ArrayBuffer>} [interpreter]
 *   the interpreter kernel, loaded only if the JIT kernel fails to boot
 * @property {(b: Uint8Array) => void} [onConsole]
 * @property {(state: string, message?: string) => void} [onState]  booting, running, rebooting, then the end (halted, stopped, panicked, trapped);
 *   rebooting's message is 'kernel' (the kernel rebooted) or 'host' (the host booted it again, after a console line saying why)
 * @property {(ip: string) => void} [onAddress]
 * @property {import('./kernel.mjs').ScreenLike} [screen]  a terminal's screen (boot({ screen })): it runs rio
 * @property {import('./host9p.mjs').SnarfLike} [snarf]  the node's snarf text, #Z/snarf (boot({ snarf })),
 *   kept across kernel reboots
 */

const enc = new TextEncoder();

/** A random id for one kernel boot (the hello's `boot`, host/follow.mjs). */
function bootId() {
	const b = new Uint8Array(8);
	crypto.getRandomValues(b);
	return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}

/** @param {WebAssembly.Module} m  whether the kernel links kwemu's JIT (imports module "unkernel") */
export const isJitKernel = (m) => WebAssembly.Module.imports(m).some((i) => i.module === 'unkernel');

/** @param {WebAssembly.Module|Uint8Array|ArrayBuffer} w */
const compiled = async (w) => (w instanceof WebAssembly.Module ? w : WebAssembly.compile(w));

/**
 * Pick and load the kernel a node runs: the JIT kernel unless `jit` is
 * false or this environment cannot run the JIT (jit.mjs jitUnusable, for
 * the lowered kernels that are served, and again for the loaded one's
 * memory when it is a wasm64 module), else the interpreter kernel; a JIT
 * kernel that does not load or compile is replaced by the interpreter
 * kernel. Only the kernel that runs is loaded
 * (both only after a failure). `log` gets one line for each fallback.
 * @param {{ jit?: boolean, load: (jit: boolean) => Promise<WebAssembly.Module|Uint8Array|ArrayBuffer>, log?: (line: string) => void }} o
 * @returns {Promise<{ wasm: WebAssembly.Module, jit: boolean }>}
 */
export async function chooseKernel(o) {
	if (o.jit !== false) {
		const why = jitUnusable();
		if (why) o.log?.(`9tab: the JIT cannot run here (${why}); running the interpreter kernel`);
		else {
			try {
				const wasm = await compiled(await o.load(true));
				if (!isJitKernel(wasm)) throw new Error('it is not linked with the JIT');
				const why64 = moduleIsMemory64(wasm) ? jitUnusable(true) : null;
				if (why64) throw new Error(`its JIT cannot run on a 64-bit memory here: ${why64}`);
				return { wasm, jit: true };
			} catch (e) {
				o.log?.(`9tab: the JIT kernel did not load (${/** @type {Error} */ (e)?.message ?? e}); running the interpreter kernel`);
			}
		}
	}
	return { wasm: await compiled(await o.load(false)), jit: false };
}

/**
 * Run a node until it halts, panics or is stopped.
 * @param {NodeOptions} o
 */
export async function runNode(o) {
	const conf = o.confText ?? nodeConf({ role: o.role, name: o.name, grid: o.grid, key: o.key, conf: o.conf, screen: !!o.screen });
	const nvram = machineNvram({ key: o.key });
	const onConsole = o.onConsole ?? (() => {});
	const state = o.onState ?? (() => {});
	let fs, tree, grid;
	/** @type {import('./rootstate.mjs').PersistentTree | null} */
	let persist = null;
	/** @type {Map<string, import('./rootstate.mjs').BaseEntry> | null} the tree as loaded from the image */
	let base = null;
	if (o.role === 'first') {
		if (!o.root) throw new Error('the first node needs a root image');
		if (!o.port) throw new Error('the first node needs an ether port');
		const rf = o.rootFiles && 'manifest' in o.rootFiles ? o.rootFiles : undefined;
		const img = await loadRootImage(o.root, { files: rf });
		fs = img.fs;
		tree = img.tree;
		if (o.rootFiles && 'missing' in o.rootFiles)
			onConsole(enc.encode(`9tab: ${o.rootFiles.missing}; only the base system is here, the rest of the 9front system is not available\n`));
		if (o.state) persist = await openState(tree, o.state, {
			exclude: hostFiles(o.name),
			onLine: (l) => onConsole(enc.encode(`\n${l}\n`)),
		});
		base = persist?.base ?? baseline(tree);
		grid = firstNode(tree, { name: o.name, mac: o.port.mac, key: o.key });
		grid.update(o.port.peers);
	}
	checkBootConf(conf, nvram);
	/** what the grid's ndb calls this joiner, when not its own name (grid.mjs names) */
	let calledAs = o.name;
	/** the first node's MAC, as last listed */
	let firstMac = '';
	const nameNote = (l) => {
		const f = l.find((p) => p.role === 'first');
		if (f?.mac) firstMac = f.mac;
		if (o.role === 'first' || !f) return;
		const n = names(l, f).get(macHex(o.port.mac));
		if (!n || n === calledAs) return;
		onConsole(enc.encode(n === o.name
			? `\n9tab: the grid's ndb calls this node ${n} again\n`
			: `\n9tab: another node of the grid has the name ${o.name}; the grid's ndb calls this node ${n}\n`));
		calledAs = n;
	};
	if (o.port) {
		const prev = o.port.onpeers;
		o.port.onpeers = (l) => {
			prev?.(l);
			grid?.update(l);
			nameNote(l);
		};
		nameNote(o.port.peers ?? []);
		watchAddress(o.port, (ip) => {
			o.port.setHello?.({ device: { ...(o.device ?? {}), ip } });
			o.onAddress?.(ip);
		});
	}
	/** @type {any} */
	let k = null;
	let stopped = false;
	let again = false;
	/** the host boots the joiner again (its root is gone), saying why first */
	const bootAgain = (line) => {
		if (!k || again || stopped) return;
		onConsole(enc.encode(line));
		again = true;
		k.stop();
	};
	const joiner = o.role !== 'first' && o.port;
	const follow = joiner ? followFirst(o.port, {
		/* gone from the hub's list, but a hybrid port still reaches it over the BroadcastChannel */
		onGone() { onConsole(enc.encode(firstMac && o.port.local?.includes(firstMac) ? GONEDIRECT : GONE)); },
		onBack() { bootAgain(BACK); },
		onReturned() { onConsole(enc.encode(RETURNED)); },
		/* a hybrid port still reaches the nodes of this browser (host/ether.mjs `local`) */
		onLost() { onConsole(enc.encode(o.port.local?.length ? LOSTHUB : LOST)); },
		onLinked() { onConsole(enc.encode(LINKED)); },
		onNewFirst() { bootAgain(NEWFIRST); },
	}) : null;
	const rootWatch = joiner ? watchRootReset(o.port, () => bootAgain(RESET)) : null;
	/** @type {(r: any) => void} */
	let finish = () => {};
	const done = new Promise((r) => (finish = r));
	let wasm = await compiled(o.wasm);
	let jit = o.jit ?? isJitKernel(wasm);
	(async () => {
		let r;
		for (;;) {
			state('booting');
			rootWatch?.reset();
			o.port?.setHello?.({ boot: bootId() });
			try {
				k = await boot({ wasm, conf, fs, nvram, ether: o.port, screen: o.screen, snarf: o.snarf, jit, onConsole, onPanic: () => {} });
			} catch (e) {
				if (!jit || !o.interpreter) throw e;
				onConsole(enc.encode(`9tab: the JIT kernel did not start (${/** @type {Error} */ (e)?.message ?? e}); running the interpreter kernel\n`));
				wasm = await compiled(await o.interpreter());
				jit = false;
				k = await boot({ wasm, conf, fs, nvram, ether: o.port, screen: o.screen, snarf: o.snarf, jit, onConsole, onPanic: () => {} });
			}
			if (stopped) k.stop();
			state('running');
			r = await k.exited;
			await persist?.flush();
			if (stopped) break;
			if (r.reason === 'reboot' || (r.reason === 'stopped' && again)) {
				/* 'host': the host stopped the kernel, and the console has said why */
				state('rebooting', r.reason === 'reboot' ? 'kernel' : 'host');
				again = false;
				continue;
			}
			break;
		}
		follow?.stop();
		k = null;
		await persist?.close();
		finish(r);
	})().catch(async (e) => {
		await persist?.close().catch(() => {});
		finish({ reason: 'trap', code: 1, message: String(e?.message ?? e) });
	});
	return {
		/** @param {Uint8Array|string} b */
		input(b) { k?.input(b); },
		/** screen input (kernel.mjs): the mouse, a physical key, text as runes */
		mouse(x, y, b) { k?.mouse(x, y, b); },
		/** @param {string} code @param {boolean} down */
		key(code, down) { return k?.key(code, down) ?? false; },
		/** @param {string} t */
		text(t) { k?.text(t); },
		stop() {
			stopped = true;
			k?.stop();
		},
		/** save the first node's changes now (the page is hidden or closing) */
		flush() { return persist?.flush() ?? Promise.resolve(); },
		/** @type {Promise<import('./kernel.mjs').ExitResult>} */
		done,
		/** the first node's persistent tree, when it has a state store */
		state: persist,
		/** The first node's own files: everything that differs from the image (rootstate.mjs ownFiles). */
		ownFiles() {
			if (!tree || !base) throw new Error('this node has no tree of its own');
			return ownFiles(tree, base);
		},
		get kernel() { return k; },
		/** whether user code runs with the JIT */
		get jit() { return jit; },
		tree,
		fs,
		conf,
	};
}
