// SPDX-License-Identifier: MIT
/**
 * Ether ports: the host side of a node's virtual ethernet.
 *
 * Every transport gives the same port:
 *   { mac, send(frame) -> boolean, onframe, close(), closed, stats,
 *     state, onstate, peers, onpeers, setHello(hello), reconnect(), unref() }
 * Frames are 14..1514 bytes (header + MTU, no FCS); anything else is
 * dropped and counted. `send` copies the frame (a view into wasm memory or
 * a SharedArrayBuffer is fine) and returns false when the frame was
 * dropped; `onframe` gets a Uint8Array it owns. Ethernet is lossy: no
 * transport retransmits, IP above recovers.
 *
 * `peers` is the grid view, an array of
 *   { id, mac: 'xx:xx:xx:xx:xx:xx', name, role, device, boot, since }
 * including this port's own entry (find it by `mac`); `onpeers(peers)`
 * fires when it changes. `hello` ({ name, role, device, boot }) is what
 * this node tells the others about itself (`boot`: a random id for the
 * node's current kernel boot, '' before its first; host/node.mjs).
 * A port that loses its link is 'connecting' before its peers list says
 * so, and once it is 'open' again the next `onpeers` is the grid as it is
 * now (host/follow.mjs relies on both).
 *
 * Transports and their guarantees:
 *
 * - **BroadcastChannel** (`openEther({ hub: 'name' })`, the default):
 *   frames go over `BroadcastChannel('9tab.ether.' + hub)` to every other
 *   port of that name in the same origin (tabs, workers; in Node every
 *   thread of the process). A hub, not a switch: no MAC filtering, no
 *   self-delivery. Delivery is asynchronous, at most once, FIFO per sender,
 *   unordered between senders, without flow control, and only to ports
 *   that were open when the frame was sent. Presence runs on a second
 *   channel, `'9tab.grid.' + hub`: each port announces its hello every
 *   `presence.interval` (5 s) and when it changes, answers a newcomer's
 *   announce at once, says bye on close, and forgets a peer not heard
 *   from for `presence.expire` (15 s). A port whose own presence timer
 *   runs more than `expire` late (its tab or thread was frozen) has not
 *   heard the others either, so it forgets nobody for that: it is
 *   'connecting', announces, and after `interval` + 1 s forgets the peers
 *   it has not heard from since, publishes the list and is 'open' again.
 *   Otherwise `state` is 'open' until close().
 *
 * - **WebSocket** (`openEther({ transport: 'ws', url, grid })`): one
 *   connection to the hub server's learning switch at
 *   `<url>/ether/<grid>` (http/https URLs map to ws/wss). Frames are
 *   switched by destination MAC (flooded when unknown, broadcast or
 *   multicast; never echoed). Delivery is at most once and FIFO per
 *   sender-receiver pair while the connection lasts; frames sent while
 *   not connected, or while more than 1 MiB is queued on the socket, are
 *   dropped and counted (txNotConnected, txCongested). `state` is
 *   'connecting' (also while waiting to reconnect), 'open' or 'closed';
 *   a lost connection is retried after 2 s, doubling to 30 s, reset by
 *   a successful open; the hello is re-sent on every open. `peers` comes
 *   from the hub (and is empty while disconnected). `reconnect()` retries
 *   at once (call it when a page becomes visible again). close() sends
 *   `{"t":"bye"}` first. Keepalive: the port sends PING every PINGMS
 *   (10 s) and the hub answers PONG (the Cloudflare hub without waking
 *   its object; a hub drops a port it has not heard from for its
 *   timeout); a socket that hears nothing at all for DEADMS (30 s) is
 *   taken for dead (a network that went away closes no socket) and
 *   replaced, as a closed one is. A connection the hub refuses or ends
 *   with a close code from 4000 on (server/switch.mjs CLOSE: the grid is
 *   full, another site's page, silent too long) calls
 *   `onrefused(reason, code)`, once per reason until a connection
 *   opens; the port retries as after any close.
 *
 * - **Hybrid** (`openEther({ transport: 'hybrid', url, grid })`, a browser
 *   page with a hub behind it): one WebSocket port and one BroadcastChannel
 *   port of the grid's name (`'9tab.ether.' + grid`, with presence), with
 *   one MAC, composed into one port. The WebSocket side is the authority
 *   on the grid: `state`, `peers`, `onrefused` and `reconnect()` are its,
 *   and both sides get every hello. A MAC is *local* while the
 *   BroadcastChannel presence lists a port with it (other than this one):
 *   from its first announce (a newcomer's is answered at once) until its
 *   bye or its expiry (`presence.expire`, 15 s; a port that finds it was
 *   frozen forgets nobody for that, as above). `local` is the list of local
 *   MACs, `onlocal(list)` fires when it changes. Sending: a unicast frame
 *   to a local MAC goes to the BroadcastChannel only; to a MAC in the hub's
 *   peers list (the last one heard while connected), to the WebSocket
 *   only; to any other MAC, and every broadcast and multicast frame, to
 *   both. Receiving: everything from the BroadcastChannel is delivered;
 *   from the WebSocket, a broadcast or multicast frame whose source is
 *   local is dropped (its sender, a hybrid port, sent it to the
 *   BroadcastChannel too: rxDuplicate), and everything else is delivered,
 *   unicast always: a unicast frame from a local node comes over the hub
 *   only when its sender did not take this node for local, so it is the
 *   only copy. Stale knowledge loses frames only to a port that is gone
 *   or frozen (it is local until it expires), and never for longer than
 *   `presence.expire`; a unicast frame to a destination neither side knows
 *   yet is delivered twice to a local receiver (both copies), which IP
 *   tolerates. Stats add txDirect, txHub, txBoth (frames sent on each
 *   path), rxDirect, rxHub, rxDuplicate; txNotConnected, txCongested and
 *   rxDropped are the two sides' sums.
 *
 * - **Loop hub** (`createLoopHub()`, or `openEther({ hub: loopHub })`):
 *   in-process ports for tests and several kernels in one thread;
 *   delivery is queued to a microtask (never re-entrant from send), in one
 *   total order for all ports of the hub; peers are kept exactly.
 *
 * @module ether
 */

/** The WebSocket port's keepalive (server/switch.mjs PING, PONG): sent every PINGMS; a link that hears nothing for DEADMS is dead. */
export const PING = '{"t":"ping"}';
export const PONG = '{"t":"pong"}';
export const PINGMS = 10000;
export const DEADMS = 30000;
export const ETHER_MIN = 14;
export const ETHER_MAX = 1514;
/** Grid ids accepted by the hub server. */
export const GRID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * @typedef {object} EtherStats
 * @property {number} txFrames
 * @property {number} txBytes
 * @property {number} rxFrames
 * @property {number} rxBytes
 * @property {number} txUndersize    frames shorter than 14 bytes not sent
 * @property {number} txOversize     frames longer than 1514 bytes not sent
 * @property {number} txNotConnected frames not sent because the transport was down
 * @property {number} txCongested    frames not sent because too much was queued
 * @property {number} rxDropped      malformed or mis-sized messages received and dropped
 *
 * @typedef {{ name?: string, role?: string, device?: object, boot?: string }} Hello
 * @typedef {{ id: string, mac: string, name: string, role: string, device: object, boot: string, since: number }} Peer
 * @typedef {'connecting'|'open'|'closed'} PortState
 *
 * @typedef {object} EtherPort
 * @property {Uint8Array} mac
 * @property {((frame: Uint8Array) => void) | null} onframe
 * @property {(frame: Uint8Array) => boolean} send
 * @property {() => void} close
 * @property {boolean} closed
 * @property {EtherStats} stats
 * @property {PortState} state
 * @property {((state: PortState) => void) | null} onstate
 * @property {Peer[]} peers
 * @property {((peers: Peer[]) => void) | null} onpeers
 * @property {(hello: Hello) => void} setHello  merge into this node's hello and publish it
 * @property {() => void} reconnect  WebSocket: retry now; others: no-op
 * @property {() => void} unref  let Node exit while the port is open (no-op in browsers)
 * @property {((reason: string, code: number) => void) | null} [onrefused]  WebSocket: the hub refused or ended the connection
 * @property {string[]} [local]  hybrid: the MACs reached over the BroadcastChannel (other nodes of this browser)
 * @property {((local: string[]) => void) | null} [onlocal]  hybrid: `local` changed
 *
 * @typedef {object} LoopHub
 * @property {(opts?: { mac?: Uint8Array, hello?: Hello }) => EtherPort} open
 * @property {() => void} close  close every port
 * @property {number} size  open ports
 */

/** A random locally administered unicast MAC address. */
export function randomMac() {
	const m = new Uint8Array(6);
	crypto.getRandomValues(m);
	m[0] = (m[0] & 0xfc) | 0x02;
	return m;
}

/** @param {Uint8Array} m */
export function macToString(m) {
	return Array.from(m, (b) => b.toString(16).padStart(2, '0')).join(':');
}

/** @param {string} s @returns {Uint8Array | null} */
export function parseMac(s) {
	if (typeof s !== 'string' || !/^[0-9a-fA-F]{2}(:[0-9a-fA-F]{2}){5}$/.test(s)) return null;
	return new Uint8Array(s.split(':').map((x) => parseInt(x, 16)));
}

/** @param {Uint8Array | undefined} mac */
function checkMac(mac) {
	if (mac === undefined) return randomMac();
	if (!(mac instanceof Uint8Array) || mac.length !== 6) throw new TypeError('mac must be a Uint8Array(6)');
	return mac.slice();
}

function randomId() {
	const b = new Uint8Array(6);
	crypto.getRandomValues(b);
	return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}

/** @returns {EtherStats} */
function newStats() {
	return { txFrames: 0, txBytes: 0, rxFrames: 0, rxBytes: 0, txUndersize: 0, txOversize: 0, txNotConnected: 0, txCongested: 0, rxDropped: 0 };
}

/** @param {Uint8Array} frame @param {EtherStats} st */
function txOk(frame, st) {
	if (!(frame instanceof Uint8Array)) throw new TypeError('frame must be a Uint8Array');
	if (frame.length < ETHER_MIN) { st.txUndersize++; return false; }
	if (frame.length > ETHER_MAX) { st.txOversize++; return false; }
	return true;
}

/** @param {any} d */
const frameOk = (d) => d instanceof Uint8Array && d.length >= ETHER_MIN && d.length <= ETHER_MAX;

/** Copy of a frame in an ArrayBuffer of its own, unless it already is one. @param {Uint8Array} f */
function own(f) {
	if (f.byteOffset === 0 && f.byteLength === f.buffer.byteLength && f.buffer instanceof ArrayBuffer) return f;
	return f.slice();
}

/**
 * Sanitised hello fields.
 * @param {any} h
 * @returns {{ name: string, role: string, device: object }}
 */
function cleanHello(h) {
	const str = (v, n) => (typeof v === 'string' ? v.slice(0, n) : '');
	let device = h && typeof h.device === 'object' && h.device !== null && !Array.isArray(h.device) ? h.device : {};
	try {
		if (JSON.stringify(device).length > 1024) device = {};
	} catch {
		device = {};
	}
	return { name: str(h?.name, 64), role: str(h?.role, 16), device, boot: str(h?.boot, 32) };
}

/* open times are strictly increasing within one JS realm (ties across tabs fall back to the id) */
let lastSince = 0;
const nextSince = () => (lastSince = Math.max(Date.now(), lastSince + 1));

/** @param {Peer[]} a */
const sortPeers = (a) => a.sort((x, y) => x.since - y.since || (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));

/**
 * The parts every port shares.
 * @param {Uint8Array} mac
 * @param {PortState} state
 */
function basePort(mac, state) {
	/** @type {any} */
	const p = {
		mac,
		onframe: null,
		stats: newStats(),
		state,
		onstate: null,
		/** @type {Peer[]} */
		peers: [],
		onpeers: null,
		_peersKey: '[]',
		/** @param {PortState} s */
		_setState(s) {
			if (p.state === s) return;
			p.state = s;
			p.onstate?.(s);
		},
		/** @param {Peer[]} list */
		_setPeers(list) {
			const key = JSON.stringify(list);
			if (key === p._peersKey) return;
			p._peersKey = key;
			p.peers = list;
			p.onpeers?.(list);
		},
		/** @param {Uint8Array} d */
		_deliver(d) {
			p.stats.rxFrames++;
			p.stats.rxBytes += d.length;
			p.onframe?.(d);
		},
		reconnect() {},
		unref() {},
	};
	return p;
}

/**
 * Open a port.
 * @param {{ transport?: 'bc'|'ws'|'hybrid', hub?: string | LoopHub, url?: string, grid?: string, mac?: Uint8Array,
 *   hello?: Hello, presence?: false | { interval?: number, expire?: number },
 *   backoff?: { min?: number, max?: number } }} [opts]
 * @returns {EtherPort}
 */
export function openEther(opts = {}) {
	if (opts.transport === 'ws') return openWs(opts);
	if (opts.transport === 'hybrid') return openHybrid(opts);
	if (opts.transport !== undefined && opts.transport !== 'bc') throw new TypeError(`unknown transport ${opts.transport}`);
	const hub = opts.hub ?? 'default';
	if (typeof hub === 'object' && hub && typeof hub.open === 'function') return hub.open({ mac: opts.mac, hello: opts.hello });
	return openBc(String(hub), opts);
}

/**
 * @param {string} hub
 * @param {{ mac?: Uint8Array, hello?: Hello, presence?: false | { interval?: number, expire?: number } }} opts
 * @returns {EtherPort}
 */
function openBc(hub, opts) {
	const mac = checkMac(opts.mac);
	const bc = new BroadcastChannel('9tab.ether.' + hub);
	const p = basePort(mac, 'open');
	const stats = p.stats;
	let closed = false;
	let hello = cleanHello(opts.hello ?? {});
	const id = randomId(), since = nextSince();
	/** @type {Map<string, { peer: Peer, seen: number }>} */
	const table = new Map();
	const self = () => /** @type {Peer} */ ({ id, mac: macToString(mac), ...hello, since });
	/* the page announces {t:'bye', id} on '9tab.grid.' + hub itself at pagehide, when this worker may already be gone */
	p.id = id;
	table.set(id, { peer: self(), seen: Infinity });
	p.peers = [self()];
	p._peersKey = JSON.stringify(p.peers);
	const publish = () => p._setPeers(sortPeers([...table.values()].map((e) => e.peer)));

	/** @type {BroadcastChannel | null} */
	let pres = null;
	/** @type {any} */
	let timer = null;
	if (opts.presence !== false) {
		const interval = opts.presence?.interval ?? 5000, expire = opts.presence?.expire ?? 15000;
		pres = new BroadcastChannel('9tab.grid.' + hub);
		const announce = () => pres?.postMessage({ t: 'hello', ...self() });
		p._announce = announce;
		pres.onmessage = (ev) => {
			const m = ev.data;
			if (closed || !m || typeof m !== 'object' || typeof m.id !== 'string' || m.id === id || m.id.length > 32) return;
			if (m.t === 'bye') {
				if (table.delete(m.id)) publish();
			} else if (m.t === 'hello' && parseMac(m.mac)) {
				const known = table.has(m.id);
				const peer = { id: m.id, mac: m.mac.toLowerCase(), ...cleanHello(m), since: Number(m.since) || Date.now() };
				table.set(m.id, { peer, seen: Date.now() });
				if (!known) announce();
				publish();
			}
		};
		let last = Date.now();
		/** while resyncing after a freeze: when it began */
		let resync = 0;
		/** @type {any} */
		let rtimer = null;
		p._stopResync = () => { if (rtimer) clearTimeout(rtimer); rtimer = null; };
		timer = setInterval(() => {
			const now = Date.now();
			const late = now - last > expire;
			last = now;
			if (late && !resync) {
				/* this port was frozen, not the others: hear them again before forgetting anyone */
				resync = now;
				p._setState('connecting');
				announce();
				rtimer = setTimeout(() => {
					rtimer = null;
					if (closed) return;
					for (const [k, e] of table) if (e.seen < resync) table.delete(k);
					resync = 0;
					last = Date.now();
					p._setState('open');
					p._peersKey = '';
					publish();
				}, interval + 1000);
				if (p._unrefd) rtimer.unref?.();
				return;
			}
			if (resync) { announce(); return; }
			let changed = false;
			for (const [k, e] of table) if (now - e.seen > expire) { table.delete(k); changed = true; }
			if (changed) publish();
			announce();
		}, interval);
		announce();
	}

	p.send = (frame) => {
		if (!txOk(frame, stats) || closed) return false;
		bc.postMessage(own(frame));	/* structured clone copies synchronously */
		stats.txFrames++;
		stats.txBytes += frame.length;
		return true;
	};
	p.setHello = (h) => {
		hello = cleanHello({ ...hello, ...h });
		table.set(id, { peer: self(), seen: Infinity });
		publish();
		p._announce?.();
	};
	p.close = () => {
		if (closed) return;
		closed = true;
		bc.close();
		if (pres) {
			pres.postMessage({ t: 'bye', id });
			pres.close();
		}
		if (timer) clearInterval(timer);
		p._stopResync?.();
		p._setState('closed');
	};
	p.unref = () => {
		p._unrefd = true;
		for (const c of [bc, pres]) {
			const u = /** @type {any} */ (c)?.unref;
			if (typeof u === 'function') u.call(c);
		}
		timer?.unref?.();
	};
	Object.defineProperty(p, 'closed', { get: () => closed, enumerable: true });
	bc.onmessage = (ev) => {
		if (closed) return;
		if (!frameOk(ev.data)) { stats.rxDropped++; return; }
		p._deliver(ev.data);
	};
	bc.onmessageerror = () => { stats.rxDropped++; };
	return p;
}

/**
 * @param {{ url?: string, grid?: string, mac?: Uint8Array, hello?: Hello, backoff?: { min?: number, max?: number },
 *   maxBuffered?: number, ping?: false | { interval?: number, timeout?: number } }} opts
 * @returns {EtherPort}
 */
function openWs(opts) {
	const pingMs = opts.ping === false ? 0 : opts.ping?.interval ?? PINGMS, deadMs = opts.ping === false ? 0 : opts.ping?.timeout ?? DEADMS;
	const grid = opts.grid;
	if (typeof grid !== 'string' || !GRID_RE.test(grid)) throw new TypeError('grid must match ' + GRID_RE);
	const base = opts.url ?? /** @type {any} */ (globalThis).location?.origin;
	if (!base) throw new TypeError('url of the hub server required');
	const u = new URL(base);
	if (u.protocol === 'http:') u.protocol = 'ws:';
	else if (u.protocol === 'https:') u.protocol = 'wss:';
	u.pathname = u.pathname.replace(/\/+$/, '') + '/ether/' + grid;
	u.search = '';
	u.hash = '';
	const href = u.href;
	const mac = checkMac(opts.mac);
	const minDelay = opts.backoff?.min ?? 2000, maxDelay = opts.backoff?.max ?? 30000;
	const maxBuffered = opts.maxBuffered ?? (1 << 20);
	const p = basePort(mac, 'connecting');
	const stats = p.stats;
	let hello = cleanHello(opts.hello ?? {});
	let closed = false, delay = minDelay, unrefd = false;
	/** @type {WebSocket | null} */
	let ws = null;
	/** @type {any} */
	let timer = null;
	/** @type {any} */
	let pinger = null;
	/** when something last came from the hub on the current socket */
	let heard = 0;
	/** the last refusal reported (onrefused), so a retry that is refused again says nothing new */
	let refusedWhy = '';
	p.onrefused = null;

	/** the current socket is gone (closed, or silent for deadMs): forget it and try again */
	const lost = () => {
		ws = null;
		if (pinger) clearInterval(pinger);
		pinger = null;
		if (closed) return;
		p._setState('connecting');	/* before the empty list: that is not the grid (host/follow.mjs) */
		p._setPeers([]);
		schedule();
	};

	const sendHello = () => {
		if (ws && ws.readyState === 1) ws.send(JSON.stringify({ t: 'hello', mac: macToString(mac), ...hello }));
	};
	const connect = () => {
		timer = null;
		if (closed) return;
		p._setState('connecting');
		let s;
		try {
			s = new WebSocket(href);
		} catch {
			schedule();
			return;
		}
		ws = s;
		s.binaryType = 'arraybuffer';
		s.onopen = () => {
			if (ws !== s) return;
			delay = minDelay;
			refusedWhy = '';
			heard = Date.now();
			p._setState('open');
			sendHello();
			if (pingMs) {
				pinger = setInterval(() => {
					if (ws !== s) return;
					/* the hub answers every ping: a link silent this long is dead, whatever the socket says */
					if (deadMs && Date.now() - heard > deadMs) {
						try { s.close(4000, 'no answer from the hub'); } catch { /* closing anyway */ }
						lost();
						return;
					}
					try { s.send(PING); } catch { /* onclose follows */ }
				}, pingMs);
				if (unrefd) pinger.unref?.();
			}
		};
		s.onmessage = (ev) => {
			if (ws !== s || closed) return;
			heard = Date.now();
			const d = ev.data;
			if (typeof d === 'string') {
				if (d === PONG) return;
				let m;
				try { m = JSON.parse(d); } catch { stats.rxDropped++; return; }
				if (m && m.t === 'peers' && Array.isArray(m.peers)) p._setPeers(m.peers);
				return;
			}
			if (!(d instanceof ArrayBuffer)) { stats.rxDropped++; return; }
			const f = new Uint8Array(d);
			if (!frameOk(f)) { stats.rxDropped++; return; }
			p._deliver(f);
		};
		s.onerror = () => {};
		s.onclose = (ev) => {
			if (ws !== s) return;
			/* the hub refused this node or ended its connection, and says why (server/switch.mjs CLOSE) */
			const why = ev && ev.code >= 4000 && ev.code < 5000 ? String(ev.reason || `closed by the hub (${ev.code})`) : '';
			if (why && why !== refusedWhy && !closed) {
				refusedWhy = why;
				p.onrefused?.(why, ev.code);
			}
			lost();
		};
	};
	const schedule = () => {
		p._setState('connecting');
		timer = setTimeout(connect, delay);
		if (unrefd) timer?.unref?.();
		delay = Math.min(delay * 2, maxDelay);
	};

	p.send = (frame) => {
		if (!txOk(frame, stats) || closed) return false;
		if (!ws || ws.readyState !== 1) { stats.txNotConnected++; return false; }
		if (ws.bufferedAmount > maxBuffered) { stats.txCongested++; return false; }
		ws.send(frame.slice());
		stats.txFrames++;
		stats.txBytes += frame.length;
		return true;
	};
	p.setHello = (h) => {
		hello = cleanHello({ ...hello, ...h });
		sendHello();
	};
	p.reconnect = () => {
		if (closed || ws) return;
		if (timer) clearTimeout(timer);
		delay = minDelay;
		connect();
	};
	p.close = () => {
		if (closed) return;
		closed = true;
		if (timer) clearTimeout(timer);
		timer = null;
		if (pinger) clearInterval(pinger);
		pinger = null;
		const s = ws;
		ws = null;
		if (s) {
			if (s.readyState === 1) {
				try { s.send('{"t":"bye"}'); } catch { /* closing anyway */ }
			}
			try { s.close(1000); } catch { /* already closing */ }
		}
		p._setState('closed');
	};
	p.unref = () => {
		unrefd = true;
		timer?.unref?.();
		pinger?.unref?.();
	};
	Object.defineProperty(p, 'closed', { get: () => closed, enumerable: true });
	connect();
	return p;
}

/** A MAC as a number (server/switch.mjs macKey). @param {Uint8Array} b @param {number} o */
const macKey = (b, o) => (b[o] * 256 + b[o + 1]) * 4294967296 + (((b[o + 2] << 24) | (b[o + 3] << 16) | (b[o + 4] << 8) | b[o + 5]) >>> 0);
/** @param {string} s */
const strKey = (s) => {
	const m = parseMac(s);
	return m ? macKey(m, 0) : -1;
};

/**
 * The hybrid port: a WebSocket port for the grid, a BroadcastChannel port
 * for the nodes of this browser (see the module comment).
 * @param {{ url?: string, grid?: string, mac?: Uint8Array, hello?: Hello, backoff?: { min?: number, max?: number },
 *   maxBuffered?: number, ping?: false | { interval?: number, timeout?: number },
 *   presence?: { interval?: number, expire?: number } }} opts
 * @returns {EtherPort}
 */
function openHybrid(opts) {
	const mac = checkMac(opts.mac);
	const ws = openWs({ ...opts, mac });
	const bc = openBc(String(opts.grid), { mac, hello: opts.hello, presence: opts.presence ?? {} });
	const p = basePort(mac, ws.state);
	const own = macKey(mac, 0);
	const sum = (k) => ws.stats[k] + bc.stats[k];
	const st = Object.assign(newStats(), { txDirect: 0, txHub: 0, txBoth: 0, rxDirect: 0, rxHub: 0, rxDuplicate: 0 });
	for (const k of ['txNotConnected', 'txCongested', 'rxDropped']) {
		delete st[k];
		Object.defineProperty(st, k, { get: () => sum(k), enumerable: true });
	}
	p.stats = st;
	p.id = bc.id;
	p.onrefused = null;
	p.onlocal = null;
	let closed = false;
	/** @type {Set<number>} MACs on the BroadcastChannel now */
	let local = new Set();
	/** @type {Set<number>} MACs in the hub's peers list, the last one heard while connected */
	let remote = new Set();
	p.local = [];
	const learnLocal = (list) => {
		const next = new Set();
		const names = [];
		for (const q of list) {
			const k = strKey(q.mac);
			if (k < 0 || k === own || next.has(k)) continue;
			next.add(k);
			names.push(q.mac);
		}
		local = next;
		names.sort();
		if (names.join() === p.local.join()) return;
		p.local = names;
		p.onlocal?.(names);
	};
	learnLocal(bc.peers);
	bc.onpeers = learnLocal;
	ws.onstate = (s) => { if (!closed) p._setState(s); };
	ws.onpeers = (list) => {
		if (closed) return;
		if (ws.state === 'open') remote = new Set(list.map((q) => strKey(q.mac)).filter((k) => k >= 0 && k !== own));
		p._setPeers(list);
	};
	ws.onrefused = (why, code) => p.onrefused?.(why, code);
	bc.onframe = (f) => {
		st.rxDirect++;
		p._deliver(f);
	};
	ws.onframe = (f) => {
		if ((f[0] & 1) && local.has(macKey(f, 6))) { st.rxDuplicate++; return; }
		st.rxHub++;
		p._deliver(f);
	};
	p.send = (frame) => {
		if (!txOk(frame, st) || closed) return false;
		let ok;
		if (frame[0] & 1) {
			st.txBoth++;
			ok = bc.send(frame) | ws.send(frame);
		} else {
			const d = macKey(frame, 0);
			if (local.has(d)) { st.txDirect++; ok = bc.send(frame); }
			else if (remote.has(d)) { st.txHub++; ok = ws.send(frame); }
			else { st.txBoth++; ok = bc.send(frame) | ws.send(frame); }
		}
		if (!ok) return false;
		st.txFrames++;
		st.txBytes += frame.length;
		return true;
	};
	p.setHello = (h) => {
		ws.setHello(h);
		bc.setHello(h);
	};
	p.reconnect = () => ws.reconnect();
	p.close = () => {
		if (closed) return;
		closed = true;
		ws.close();
		bc.close();
		p._setState('closed');
	};
	p.unref = () => {
		ws.unref();
		bc.unref();
	};
	Object.defineProperty(p, 'closed', { get: () => closed, enumerable: true });
	return p;
}

/**
 * An in-process hub for tests and for several kernels in one thread.
 * @returns {LoopHub}
 */
export function createLoopHub() {
	/** @type {Set<any>} */
	const ports = new Set();
	let nextId = 0, notify = false;
	const peers = () => sortPeers([...ports].map((q) => q._peer()));
	const publish = () => {
		if (notify) return;
		notify = true;
		queueMicrotask(() => {
			notify = false;
			const list = peers();
			for (const q of ports) q._setPeers(list.map((x) => ({ ...x })));
		});
	};
	return {
		get size() { return ports.size; },
		close() { for (const q of [...ports]) q.close(); },
		open(o = {}) {
			const mac = checkMac(o.mac);
			const p = basePort(mac, 'open');
			const stats = p.stats;
			let closed = false;
			let hello = cleanHello(o.hello ?? {});
			const id = 'loop' + nextId++, since = nextSince();
			p._peer = () => ({ id, mac: macToString(mac), ...hello, since });
			p.send = (frame) => {
				if (!txOk(frame, stats) || closed) return false;
				stats.txFrames++;
				stats.txBytes += frame.length;
				for (const q of ports) {
					if (q === p) continue;
					const copy = frame.slice();
					queueMicrotask(() => { if (!q.closed) q._deliver(copy); });
				}
				return true;
			};
			p.setHello = (h) => {
				hello = cleanHello({ ...hello, ...h });
				publish();
			};
			p.close = () => {
				if (closed) return;
				closed = true;
				ports.delete(p);
				p._setState('closed');
				publish();
			};
			Object.defineProperty(p, 'closed', { get: () => closed, enumerable: true });
			ports.add(p);
			p.peers = peers();
			p._peersKey = JSON.stringify(p.peers);
			publish();
			return p;
		},
	};
}
