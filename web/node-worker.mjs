// SPDX-License-Identifier: MIT
/**
 * The Web Worker that owns one node: it fetches and compiles the kernel,
 * opens the node's ether port, loads the root image on the first node,
 * boots the kernel and talks to its page over postMessage. The protocol
 * is in web/README.md ("Worker messages").
 *
 * Console output is batched: at most one `cons` message is in flight;
 * the page acks it once rendered, and until then output accumulates here
 * (the oldest bytes are dropped beyond MAXPENDING and counted), so a chatty
 * kernel cannot flood the page.
 */

import { boot } from '../host/kernel.mjs';
import { openEther, macToString } from '../host/ether.mjs';

const MAXPENDING = 1 << 20;	/* console bytes kept while the page is busy */
const MAXMSG = 32 << 10;	/* console bytes per message */
const BATCHMS = 16;
const STATSMS = 1000;

/** @type {any} */
let kernel = null;
/** @type {import('../host/ether.mjs').EtherPort | null} */
let port = null;
let t0 = 0;
let state = 'loading';

const post = (m, transfer) => postMessage(m, transfer ?? []);

/** @param {string} s @param {string} [message] */
function setState(s, message) {
	state = s;
	post({ t: 'state', state: s, message });
}

/** @param {string} text */
const note = (text) => post({ t: 'note', text });

// ---- console batching ----

/** @type {Uint8Array[]} */
const pending = [];
let pendingLen = 0, dropped = 0, inflight = false;
/** @type {any} */
let timer = null;

/** @param {Uint8Array} b */
function onConsole(b) {
	if (!b.length) return;
	pending.push(b);
	pendingLen += b.length;
	while (pendingLen > MAXPENDING) {
		const head = pending[0];
		const over = pendingLen - MAXPENDING;
		if (head.length <= over) {
			pending.shift();
			pendingLen -= head.length;
			dropped += head.length;
		} else {
			pending[0] = head.subarray(over);
			pendingLen -= over;
			dropped += over;
		}
	}
	schedule();
}

function schedule() {
	if (timer === null && !inflight && pendingLen) timer = setTimeout(flush, BATCHMS);
}

function flush() {
	timer = null;
	if (inflight || !pendingLen) return;
	const n = Math.min(pendingLen, MAXMSG);
	const out = new Uint8Array(n);
	let o = 0;
	while (o < n) {
		const h = pending[0];
		const k = Math.min(h.length, n - o);
		out.set(h.subarray(0, k), o);
		o += k;
		if (k === h.length) pending.shift();
		else pending[0] = h.subarray(k);
	}
	pendingLen -= n;
	inflight = true;
	post({ t: 'cons', data: out, dropped }, [out.buffer]);
	dropped = 0;
}

/** Send everything pending now, in order (the kernel has exited: nothing more will come). */
function drain() {
	if (timer !== null) clearTimeout(timer);
	timer = null;
	while (pendingLen) {
		inflight = false;
		flush();
	}
}

// ---- peers and stats ----

function postPeers() {
	if (!port) return;
	post({ t: 'peers', peers: port.peers, me: macToString(port.mac) });
}

function postNet() {
	if (!port) return;
	post({ t: 'net', state: port.state, mac: macToString(port.mac) });
}

function postStats() {
	const k = kernel?.stats;
	post({
		t: 'stats',
		uptime: t0 ? performance.now() - t0 : 0,
		kernel: k ? { switches: k.switches, started: k.started, freed: k.freed, idles: k.idles, yields: k.yields } : null,
		ether: port ? { ...port.stats } : null,
	});
}

// ---- loading ----

/**
 * Fetch and compile the kernel, reporting download progress.
 * @param {string} url
 */
async function loadKernel(url) {
	const res = await fetch(url);
	if (!res.ok) throw new Error(`${new URL(url).pathname}: HTTP ${res.status} (is the kernel built? node tools/build.mjs)`);
	const total = Number(res.headers.get('content-length')) || 0;
	let body = res;
	if (res.body && total) {
		let got = 0, last = 0;
		const reader = res.body.getReader();
		const counted = new ReadableStream({
			async pull(c) {
				const r = await reader.read();
				if (r.done) { c.close(); return; }
				got += r.value.length;
				const now = performance.now();
				if (now - last > 100 || got === total) {
					last = now;
					post({ t: 'progress', what: 'kernel', got, total });
				}
				c.enqueue(r.value);
			},
			cancel(why) { return reader.cancel(why); },
		});
		body = new Response(counted, { headers: { 'Content-Type': 'application/wasm' } });
	}
	if (WebAssembly.compileStreaming) {
		try {
			return await WebAssembly.compileStreaming(body === res ? res.clone() : body);
		} catch (e) {
			if (body !== res) throw e;	/* the stream is consumed: a real compile error */
		}
	}
	return WebAssembly.compile(await body.arrayBuffer());
}

/**
 * The first node's root file system, or undefined when there is no image.
 * @param {string} url
 */
async function loadRoot(url) {
	const res = await fetch(url);
	if (res.status === 404) {
		note('no root image (build/root.tar.gz is not built); booting without a root file system');
		return undefined;
	}
	if (!res.ok || !res.body) throw new Error(`${new URL(url).pathname}: HTTP ${res.status}`);
	const { loadRootImage } = await import('../host/rootimage.mjs');
	note('loading the root image');
	const r = await loadRootImage(res.body);
	note(`root image: ${r.files} files, ${r.dirs} directories`);
	return r.fs;
}

/**
 * @param {{ role: string, name: string, grid: string, conf: string, transport: 'ws'|'bc',
 *   origin: string, hello: object, wasmUrl?: string, rootUrl?: string }} m
 */
async function start(m) {
	const wasmUrl = m.wasmUrl ?? new URL('../build/9back.wasm', import.meta.url).href;
	const rootUrl = m.rootUrl ?? new URL('../build/root.tar.gz', import.meta.url).href;
	try {
		port = m.transport === 'ws'
			? openEther({ transport: 'ws', url: m.origin, grid: m.grid, hello: m.hello })
			: openEther({ hub: m.grid, hello: m.hello });
		port.onpeers = postPeers;
		port.onstate = () => { postNet(); postPeers(); };
		postNet();
		postPeers();
	} catch (e) {
		note('network: ' + (/** @type {Error} */ (e).message || e));
		port = null;
	}
	setInterval(postStats, STATSMS);
	try {
		setState('loading');
		const [module, fs] = await Promise.all([
			loadKernel(wasmUrl),
			m.role === 'first' ? loadRoot(rootUrl) : Promise.resolve(undefined),
		]);
		// the machine key: the first node's nvram (#Z/nvram) from the grid's join key
		const { machineNvram, checkBootConf } = await import('../host/rootimage.mjs');
		const key = /^gridkey=(\S+)$/m.exec(m.conf)?.[1];
		const nvram = fs && key && /^nvram=/m.test(m.conf) ? machineNvram({ key }) : undefined;
		checkBootConf(m.conf, nvram);
		let r;
		for (;;) {
			setState('booting');
			t0 = performance.now();
			kernel = await boot({
				wasm: module,
				conf: m.conf,
				onConsole,
				onPanic: () => {},
				fs,
				nvram,
				ether: port ?? undefined,
			});
			if (state === 'booting') setState('running');
			postStats();
			r = await kernel.exited;
			// reboot: boot again on the same tree and nvram (the tab's machine)
			if (r.reason !== 'reboot') break;
			note('the kernel rebooted; booting again');
		}
		drain();
		if (r.reason === 'panic') setState('panicked', r.message);
		else if (r.reason === 'trap') setState('trapped', r.message);
		else if (r.reason === 'stopped') setState('stopped');
		else setState('halted');
		postStats();
	} catch (e) {
		setState('failed', String(/** @type {Error} */ (e).message || e));
	}
}

let started = false;
onmessage = (ev) => {
	const m = ev.data;
	if (!m || typeof m !== 'object') return;
	switch (m.t) {
	case 'start':
		if (started) return;
		started = true;
		start(m);
		break;
	case 'input':
		if (kernel && (typeof m.data === 'string' || m.data instanceof Uint8Array)) kernel.input(m.data);
		break;
	case 'ack':
		inflight = false;
		schedule();
		break;
	case 'hello':
		port?.setHello(m.hello ?? {});
		break;
	case 'visible':
		port?.reconnect();
		break;
	case 'close':
		port?.close();
		kernel?.stop();
		break;
	}
};
post({ t: 'ready' });
