// SPDX-License-Identifier: MIT
/**
 * Virtual ethernet hub.
 *
 * `openEther({ hub })` joins the hub named `hub` over
 * `BroadcastChannel('9back.ether.' + hub)`: every port on that name in the
 * same origin (any tab or worker; in Node any thread of the process)
 * receives every frame any other port sends. It is a hub, not a switch:
 * no MAC filtering, no self-delivery. Frames are copied; frames outside
 * 14..1514 bytes (header .. header+MTU, no FCS) are dropped and counted.
 *
 * Delivery guarantees over BroadcastChannel: asynchronous (a later task in
 * each receiver), at most once, FIFO per sender (frames one port sends
 * reach each other port in the order sent), no ordering between different
 * senders, no flow control (a slow receiver's queue grows), and a port
 * only receives frames sent after it opened. A frame is lost if the
 * receiver closes, or its agent is busy past its own teardown.
 *
 * `createLoopHub()` gives in-process ports with the same interface:
 * delivery is queued to a microtask (never re-entrant from send), in one
 * total order for all ports of that hub.
 *
 * @module ether
 */

export const ETHER_MIN = 14;
export const ETHER_MAX = 1514;

/**
 * @typedef {object} EtherStats
 * @property {number} txFrames
 * @property {number} txBytes
 * @property {number} rxFrames
 * @property {number} rxBytes
 * @property {number} txUndersize  frames shorter than 14 bytes not sent
 * @property {number} txOversize   frames longer than 1514 bytes not sent
 * @property {number} rxDropped    malformed or mis-sized frames received and dropped
 *
 * @typedef {object} EtherPort
 * @property {Uint8Array} mac
 * @property {((frame: Uint8Array) => void) | null} onframe  receives a frame the port owns
 * @property {(frame: Uint8Array) => boolean} send  false if dropped (size) or closed
 * @property {() => void} close
 * @property {boolean} closed
 * @property {EtherStats} stats
 * @property {() => void} unref  let Node exit while the port is open (no-op elsewhere)
 *
 * @typedef {object} LoopHub
 * @property {(opts?: { mac?: Uint8Array }) => EtherPort} open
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

/** @param {Uint8Array | undefined} mac */
function checkMac(mac) {
	if (mac === undefined) return randomMac();
	if (!(mac instanceof Uint8Array) || mac.length !== 6) throw new TypeError('mac must be a Uint8Array(6)');
	return mac.slice();
}

/** @returns {EtherStats} */
function newStats() {
	return { txFrames: 0, txBytes: 0, rxFrames: 0, rxBytes: 0, txUndersize: 0, txOversize: 0, rxDropped: 0 };
}

/**
 * Size check for send; counts drops.
 * @param {Uint8Array} frame @param {EtherStats} st
 */
function txOk(frame, st) {
	if (!(frame instanceof Uint8Array)) throw new TypeError('frame must be a Uint8Array');
	if (frame.length < ETHER_MIN) { st.txUndersize++; return false; }
	if (frame.length > ETHER_MAX) { st.txOversize++; return false; }
	return true;
}

/**
 * Copy of a frame in an ArrayBuffer of its own (also detaches it from a
 * wasm memory or SharedArrayBuffer).
 * @param {Uint8Array} f
 */
function own(f) {
	if (f.byteOffset === 0 && f.byteLength === f.buffer.byteLength && f.buffer instanceof ArrayBuffer) return f;
	return f.slice();
}

/**
 * Join a hub. `hub` is a name (BroadcastChannel transport) or a LoopHub.
 * @param {{ hub?: string | LoopHub, mac?: Uint8Array }} [opts]
 * @returns {EtherPort}
 */
export function openEther(opts = {}) {
	const hub = opts.hub ?? 'default';
	if (typeof hub === 'object' && hub && typeof hub.open === 'function') return hub.open({ mac: opts.mac });
	const mac = checkMac(opts.mac);
	const bc = new BroadcastChannel('9back.ether.' + String(hub));
	const stats = newStats();
	let closed = false;
	/** @type {EtherPort} */
	const port = {
		mac,
		onframe: null,
		stats,
		get closed() { return closed; },
		send(frame) {
			if (!txOk(frame, stats) || closed) return false;
			bc.postMessage(own(frame));	/* structured clone copies synchronously */
			stats.txFrames++;
			stats.txBytes += frame.length;
			return true;
		},
		close() {
			if (closed) return;
			closed = true;
			bc.close();
		},
		unref() {
			const u = /** @type {any} */ (bc).unref;
			if (typeof u === 'function') u.call(bc);
		},
	};
	bc.onmessage = (ev) => {
		const d = ev.data;
		if (closed) return;
		if (!(d instanceof Uint8Array) || d.length < ETHER_MIN || d.length > ETHER_MAX) {
			stats.rxDropped++;
			return;
		}
		stats.rxFrames++;
		stats.rxBytes += d.length;
		port.onframe?.(d);
	};
	bc.onmessageerror = () => { stats.rxDropped++; };
	return port;
}

/**
 * An in-process hub for tests and for several kernels in one thread.
 * @returns {LoopHub}
 */
export function createLoopHub() {
	/** @type {Set<EtherPort>} */
	const ports = new Set();
	return {
		get size() { return ports.size; },
		close() { for (const p of [...ports]) p.close(); },
		open(o = {}) {
			const mac = checkMac(o.mac);
			const stats = newStats();
			let closed = false;
			/** @type {EtherPort} */
			const port = {
				mac,
				onframe: null,
				stats,
				get closed() { return closed; },
				send(frame) {
					if (!txOk(frame, stats) || closed) return false;
					stats.txFrames++;
					stats.txBytes += frame.length;
					for (const p of ports) {
						if (p === port) continue;
						const copy = frame.slice();
						queueMicrotask(() => {
							if (p.closed) return;
							p.stats.rxFrames++;
							p.stats.rxBytes += copy.length;
							p.onframe?.(copy);
						});
					}
					return true;
				},
				close() {
					if (closed) return;
					closed = true;
					ports.delete(port);
				},
				unref() {},
			};
			ports.add(port);
			return port;
		},
	};
}
