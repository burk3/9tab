// SPDX-License-Identifier: MIT
/**
 * The Web Worker that owns one node: it fetches and compiles the kernel,
 * opens the node's ether port, fetches the root image on the first node,
 * runs the node (host/node.mjs: its grid role, nvram, reboots, address) and talks to its page over postMessage. The protocol
 * is in web/README.md ("Worker messages"). A saved grid's first node keeps
 * its tree in IndexedDB (web/stateidb.mjs) and its MAC from the grid's
 * record, so a resumed grid is the same machine to its joiners.
 *
 * Console output is batched: at most one `cons` message is in flight;
 * the page acks it once rendered, and until then output accumulates here
 * (the oldest bytes are dropped beyond MAXPENDING and counted), so a chatty
 * kernel cannot flood the page.
 *
 * A terminal with a screen draws into the OffscreenCanvas its page
 * transferred: the kernel's changed rectangles go straight to the canvas
 * from here, with no copy to the page and no page work per rectangle, so
 * the page's thread stays free for input. Without OffscreenCanvas the
 * rectangles are posted to the page instead (`blit`).
 */

import { openEther, macToString, parseMac } from '../host/ether.mjs';
import { IdbStore, getGrid } from './stateidb.mjs';
import { jitUnusable } from '../host/jit.mjs';
import { fetchRootImage, decodedLength, fetchManifest, siteFiles } from '../host/rootfetch.mjs';

const MAXPENDING = 1 << 20;	/* console bytes kept while the page is busy */
const MAXMSG = 32 << 10;	/* console bytes per message */
const BATCHMS = 16;
const STATSMS = 1000;

/** @type {any} */
let node = null;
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

/**
 * A note goes after the console output before it, so the page shows them
 * in the order they happened.
 * @param {string} text
 */
const note = (text) => {
	drain();
	post({ t: 'note', text });
};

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
	post({ t: 'net', state: port.state, mac: macToString(port.mac), id: port.id, direct: port.local ? port.local.length : null });
}

function postStats() {
	const k = node?.kernel?.stats;
	post({
		t: 'stats',
		uptime: t0 ? performance.now() - t0 : 0,
		kernel: k ? { switches: k.switches, started: k.started, freed: k.freed, idles: k.idles, yields: k.yields } : null,
		ether: port ? { ...port.stats } : null,
	});
}

// ---- loading ----

/**
 * Fetch and compile the kernel, reporting download progress. The fetch's
 * own Response goes to compileStreaming (a constructed one would lose the
 * browser's code cache for it); progress is counted on a clone. The total
 * is the decoded size: the hub's X-Decoded-Length, else Content-Length
 * when the body is not encoded.
 * @param {string} url
 */
async function loadKernel(url) {
	const res = await fetch(url);
	if (!res.ok) throw new Error(`${new URL(url).pathname}: HTTP ${res.status} (is the kernel built? node tools/build.mjs)`);
	const hd = res.headers;
	const total = decodedLength(res);
	if (res.body && total) {
		const reader = res.clone().body.getReader();
		let got = 0, last = 0;
		(async () => {
			for (;;) {
				const r = await reader.read();
				if (r.done) return;
				got += r.value.length;
				const now = performance.now();
				if (now - last > 100 || got === total) {
					last = now;
					post({ t: 'progress', what: 'kernel', got, total });
				}
			}
		})().catch(() => {});
	}
	if (WebAssembly.compileStreaming && /^application\/wasm\s*(;|$)/i.test(hd.get('content-type') ?? ''))
		return WebAssembly.compileStreaming(res);
	return WebAssembly.compile(await res.arrayBuffer());
}

/**
 * The first node's root image, as a byte stream (host/rootimage.mjs
 * loads it, gzip or not), reporting download progress. Without an
 * explicit url, the cheaper of build/root.tar and build/root.tar.gz
 * (host/rootfetch.mjs).
 * @param {string | undefined} url
 */
async function fetchRoot(url) {
	const r = url
		? await fetch(url).then((res) => ({ res, url, total: decodedLength(res) }))
		: await fetchRootImage(new URL('../build/', import.meta.url).href, { secure: self.isSecureContext !== false });
	const { res, total } = r;
	if (res.status === 404) throw new Error('the first node needs the root image: build/root.tar.gz is not built (node tools/mkseedroot.mjs)');
	if (!res.ok || !res.body) throw new Error(`${new URL(r.url).pathname}: HTTP ${res.status}`);
	note(`loading the root image (${new URL(r.url).pathname.replace(/^.*\//, '')}${res.headers.get('content-encoding') ? ', ' + res.headers.get('content-encoding') : ''})`);
	if (!total) return res.body;
	let got = 0, last = 0;
	return res.body.pipeThrough(new TransformStream({
		transform(chunk, c) {
			got += chunk.length;
			const now = performance.now();
			if (now - last > 100 || got === total) {
				last = now;
				post({ t: 'progress', what: 'root', got, total });
			}
			c.enqueue(chunk);
		},
	}));
}

/**
 * The node's screen (host/kernel.mjs ScreenLike) on the page's canvas.
 * @param {{ width: number, height: number, canvas?: OffscreenCanvas }} s
 */
function makeScreen(s) {
	const ctx = s.canvas ? s.canvas.getContext('2d', { alpha: false }) : null;
	return {
		width: s.width,
		height: s.height,
		/** @param {number} x @param {number} y @param {number} w @param {number} h @param {Uint8ClampedArray} rgba */
		flush(x, y, w, h, rgba) {
			if (ctx) ctx.putImageData(new ImageData(rgba, w, h), x, y);
			else post({ t: 'blit', x, y, w, h, rgba: rgba.buffer }, [rgba.buffer]);
		},
		/** @param {{ x: number, y: number, clr: Uint8Array, set: Uint8Array }} c */
		cursor(c) {
			post({ t: 'cursor', x: c.x, y: c.y, clr: c.clr, set: c.set });
		},
	};
}

/**
 * The node's snarf text (#Z/snarf, host/host9p.mjs SnarfLike): the
 * kernel's writes go to the page (`snarf`), the page's text comes in
 * (`snarf`). It lives here and in the page only, and outlives reboots.
 */
const snarf = {
	text: '',
	get() { return this.text; },
	/** @param {string} t */
	set(t) {
		this.text = t;
		post({ t: 'snarf', text: t });
	},
};

/** this node's address, learnt from its frames (host/ipwatch.mjs), kept in its hello */
let address = null;
/** @type {any} */
let device = {};

/**
 * @param {{ role: string, name: string, grid: string, conf: string, transport: 'ws'|'bc'|'hybrid',
 *   origin: string, hello: any, jit?: boolean, wasmUrl?: string, jitUrl?: string, rootUrl?: string, persist?: boolean,
 *   screen?: { width: number, height: number, canvas?: OffscreenCanvas } }} m
 */
async function start(m) {
	const wasmUrl = m.wasmUrl ?? new URL('../build/9tab.wasm', import.meta.url).href;
	const jitUrl = m.jitUrl ?? new URL('../build/9tab-jit.wasm', import.meta.url).href;
	const rootUrl = m.rootUrl;
	device = m.hello?.device ?? {};
	/* a saved grid's first node: its tree in IndexedDB, its MAC from the grid's record */
	const persist = m.role === 'first' && m.persist !== false;
	/** @type {Uint8Array | undefined} */
	let mac;
	if (persist) {
		try {
			mac = parseMac((await getGrid(m.grid))?.mac ?? '') ?? undefined;
		} catch { /* no storage: openState says so on the console */ }
	}
	try {
		/* hybrid: the hub for the grid, BroadcastChannel for the nodes of this browser (host/ether.mjs) */
		port = m.transport === 'ws' || m.transport === 'hybrid'
			? openEther({ transport: m.transport, url: m.origin, grid: m.grid, mac, hello: m.hello })
			: openEther({ hub: m.grid, mac, hello: m.hello });
		port.onpeers = postPeers;
		port.onstate = () => { postNet(); postPeers(); };
		if (m.transport === 'hybrid') port.onlocal = postNet;
		port.onrefused = (why) => note(`the hub server refused this node: ${why}`);
		postNet();
		postPeers();
	} catch (e) {
		note('network: ' + (/** @type {Error} */ (e).message || e));
		port = null;
	}
	setInterval(postStats, STATSMS);
	try {
		setState('loading');
		/*
		 * The downloads start before host/node.mjs and its imports load: the
		 * root image, and the kernel chooseKernel is going to ask for (the JIT
		 * one unless it is off or cannot run here).
		 */
		const rootP = m.role === 'first' ? fetchRoot(rootUrl) : Promise.resolve(undefined);
		rootP.catch(() => {});
		/* the manifest of the root's other files, beside the image; their contents come on first use */
		const filesBase = new URL('.', rootUrl ?? new URL('../build/', import.meta.url).href).href;
		const manifestP = m.role === 'first' ? fetchManifest(filesBase) : Promise.resolve(undefined);
		const early = m.jit !== false && !jitUnusable();
		const earlyP = loadKernel(early ? jitUrl : wasmUrl);
		earlyP.catch(() => {});
		const { runNode, chooseKernel } = await import('../host/node.mjs');
		const [kernel, root, man] = await Promise.all([
			chooseKernel({ jit: m.jit !== false, load: (jit) => (jit === early ? earlyP : loadKernel(jit ? jitUrl : wasmUrl)), log: note }),
			rootP,
			manifestP,
		]);
		/** @type {any} */
		let rootFiles;
		if (man && 'manifest' in man) {
			const site = siteFiles(filesBase, { onLine: (l) => onConsole(new TextEncoder().encode(`\n${l}\n`)) });
			rootFiles = { manifest: man.manifest, load: site.load };
		} else rootFiles = man;
		post({ t: 'kernel', jit: kernel.jit });
		const key = /^gridkey=(\S+)$/m.exec(m.conf)?.[1];
		if (!key) throw new Error('no join key in the boot configuration');
		node = await runNode({
			wasm: kernel.wasm, jit: kernel.jit, interpreter: () => loadKernel(wasmUrl),
			role: /** @type {any} */ (m.role), name: m.name, grid: m.grid, key,
			confText: m.conf, port: port ?? undefined, root, rootFiles, device,
			state: persist ? new IdbStore(m.grid) : undefined,
			screen: m.screen ? makeScreen(m.screen) : undefined,
			snarf,
			onConsole,
			onState(s, why) {
				if (s === 'booting') {
					t0 = performance.now();
					setState('booting');
				} else if (s === 'running') {
					setState('running');
					postStats();
				} else if (s === 'rebooting' && why !== 'host')	/* the host's own reboots: its console line said why */
					note('the kernel rebooted; booting again');
			},
			onAddress(ip) {
				address = ip;
				post({ t: 'address', ip });
			},
		});
		if (m.role === 'first') note(`root image loaded; the grid's files written (${node.tree ? 'keys, ndb, dhcpd' : ''})`);
		if (node.state && !node.state.failing) {
			const s = node.state.stats;
			note(s.records ? `the grid's files are saved in this browser: ${s.records} saved changes applied (${s.loadms} ms)`
				: "the grid's files are saved in this browser");
		}
		const r = await node.done;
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

/**
 * The grid's own files (everything in the first node's tree that differs
 * from the root image: host/rootstate.mjs ownFiles) as a .tar.gz, to the
 * page (`export`). The image's files are not in it, so nothing is fetched
 * from the site for it but a changed file of the manifest's that is not
 * loaded.
 */
async function exportTree() {
	if (!node?.tree) throw new Error('this node has no tree of its own');
	const { tar } = await import('../host/tar.mjs');
	const own = await node.ownFiles();
	const gz = await new Response(new Blob([tar(own.entries)]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer();
	post({ t: 'export', data: new Uint8Array(gz), files: own.files, bytes: own.bytes, gone: own.gone.length }, [gz]);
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
		if (node && (typeof m.data === 'string' || m.data instanceof Uint8Array)) node.input(m.data);
		break;
	case 'mouse':
		node?.mouse(m.x, m.y, m.b);
		break;
	case 'key':
		node?.key(m.code, !!m.down);
		break;
	case 'text':
		if (typeof m.text === 'string') node?.text(m.text);
		break;
	case 'snarf':
		if (typeof m.text === 'string') snarf.text = m.text;
		break;
	case 'ack':
		inflight = false;
		schedule();
		break;
	case 'hello':
		device = m.hello?.device ?? device;
		port?.setHello({ ...(m.hello ?? {}), device: { ...device, ...(address ? { ip: address } : {}) } });
		break;
	case 'visible':
		port?.reconnect();
		break;
	case 'export':
		exportTree().catch((e) => post({ t: 'export', error: String(/** @type {Error} */ (e).message || e) }));
		break;
	case 'flush':
		/* the page is hidden: save the first node's changes now */
		node?.flush();
		break;
	case 'close':
		node?.flush();
		port?.close();
		node?.stop();
		break;
	}
};
post({ t: 'ready' });
