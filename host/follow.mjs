// SPDX-License-Identifier: MIT
/**
 * A joining node's host follows the first node: a joiner's root is the
 * first node's, served over one TCP connection to its tcp17020 (bootrc's
 * tls method), so the joiner needs to know when that root is gone.
 *
 * followFirst watches the grid view (the port's peers) and the port's own
 * link (its state):
 *
 * - **this node's link** goes down (`state` leaves 'open', as a WebSocket
 *   port does while it reconnects, a hybrid port while its WebSocket
 *   does, or a BroadcastChannel port that finds it was frozen): `onLost`
 *   (a hybrid port meanwhile still carries frames to the nodes of its
 *   browser; host/node.mjs says so); while it is down the peers list says
 *   nothing about the first node (a WebSocket port's is empty) and is
 *   ignored. The first list after the link is back is the grid as it is
 *   now: `onLinked`, then whatever changed about the first node while this
 *   node was away (below). A short outage leaves the root connection
 *   alive, as TCP retransmits; a long one is caught by watchRootReset.
 * - **the first node leaves** the list while this node is connected (or
 *   is missing from it when the link is back): `onGone`. It may only be
 *   unreachable for a while (its own link dropped, its tab was frozen),
 *   so nothing is decided yet. A first node in the list again after that
 *   with the `boot` this node knew is the same kernel, with its TCP
 *   connections: `onReturned` (a root connection that died meanwhile is
 *   watchRootReset's to find). Any other first node, a new boot or one
 *   that has not announced one: `onBack`.
 * - **the first node's kernel is a new one**: every node's hello carries
 *   `boot`, a random id its host draws for each kernel boot. A first node
 *   whose `boot` differs from the one seen before (while connected, or
 *   when the link is back) has a kernel with no TCP connections from
 *   before, so this node's root connection is dead: `onNewFirst`. A first
 *   node with no `boot` yet (its host has not started its kernel) decides
 *   nothing until it has one.
 *
 * watchRootReset watches this node's own frames for the other way a root
 * connection dies: one end's TCP has forgotten it (it timed out there
 * during a long outage: the first node's keepalive, which aux/listen
 * turns on, gives up after 6 to 8 minutes of silence) and answers the
 * other end's next segment with a reset. Frames are in the clear up to the TCP header
 * (the payload is TLS).
 *
 * No Node-only APIs.
 *
 * @module follow
 */

import { FIRST } from './grid.mjs';

/**
 * @typedef {object} FollowHandlers
 * @property {() => void} [onGone]      the first node left the grid
 * @property {() => void} [onBack]      a first node is back after onGone, a new kernel (or one that never said)
 * @property {() => void} [onReturned]  the same first node (same kernel boot) is back after onGone
 * @property {() => void} [onLost]      this node's own link to the grid is down
 * @property {() => void} [onLinked]    this node's link is back (the grid view is current again)
 * @property {() => void} [onNewFirst]  the first node runs a kernel other than the one this node's root came from
 */

/**
 * @param {{ peers: Array<{ id?: string, role?: string, boot?: string }>, onpeers: ((p: any[]) => void) | null,
 *   state?: string, onstate?: ((s: string) => void) | null }} port
 * @param {FollowHandlers} h
 * @returns {{ stop: () => void, readonly present: boolean, readonly away: boolean }}
 */
export function followFirst(port, h) {
	const prevPeers = port.onpeers, prevState = port.onstate;
	const firstOf = (l) => l.find((p) => p.role === 'first');
	let f = firstOf(port.peers);
	let present = !!f;
	/** the first node's kernel boot this node knows ('' none yet) */
	let boot = f?.boot || '';
	/* back means back after gone: a first node first seen late (the peers list arriving) is not a return */
	let lost = false;
	let wasOpen = (port.state ?? 'open') === 'open';
	let away = false;
	let stopped = false;
	/** @param {any[]} list */
	const check = (list) => {
		if (stopped || (port.state ?? 'open') !== 'open') return;
		if (away) {
			away = false;
			h.onLinked?.();
		}
		const g = firstOf(list);
		if (present && !g) {
			lost = true;
			h.onGone?.();
		} else if (!present && g && lost) {
			lost = false;
			const same = !!boot && g.boot === boot;
			boot = g.boot || '';
			if (same) h.onReturned?.();
			else h.onBack?.();
		} else if (g && g.boot) {
			if (boot && g.boot !== boot && !lost) {
				boot = g.boot;
				h.onNewFirst?.();
			}
			boot = g.boot;
		}
		present = !!g;
	};
	port.onpeers = (list) => {
		prevPeers?.(list);
		check(list);
	};
	port.onstate = (s) => {
		prevState?.(s);
		if (stopped) return;
		if (s === 'open') wasOpen = true;
		else if (s === 'connecting' && wasOpen && !away) {
			away = true;
			h.onLost?.();
		}
	};
	return {
		stop() {
			stopped = true;
			port.onpeers = prevPeers;
			port.onstate = prevState;
		},
		get present() { return present; },
		get away() { return away; },
	};
}

/** The tcp port the first node serves the root on (rc/bin/service/tcp17020). */
export const ROOTPORT = 17020;
const IPV4 = 0x0800, TCP = 6, FIN = 1, SYN = 2, RST = 4, ACK = 16;

/**
 * The TCP segment in an ethernet frame, or null.
 * @param {Uint8Array} f
 * @returns {{ src: string, dst: string, sport: number, dport: number, flags: number } | null}
 */
export function tcpIn(f) {
	if (f.length < 14 + 20 + 20 || ((f[12] << 8) | f[13]) !== IPV4 || (f[14] >> 4) !== 4) return null;
	const ihl = (f[14] & 15) * 4;
	if (ihl < 20 || f[14 + 9] !== TCP || (((f[20] & 0x1f) << 8) | f[21]) !== 0) return null;	/* a later fragment */
	const t = 14 + ihl;
	if (f.length < t + 20) return null;
	const ip = (o) => `${f[o]}.${f[o + 1]}.${f[o + 2]}.${f[o + 3]}`;
	return { src: ip(26), dst: ip(30), sport: (f[t] << 8) | f[t + 1], dport: (f[t + 2] << 8) | f[t + 3], flags: f[t + 13] };
}

/**
 * Watch a port's traffic for the root connection (this node to the first
 * node's tcp17020) being reset. The connection is the latest one this
 * node opened (its SYN) that the first node accepted (its SYN-ACK); a FIN
 * from either side ends it quietly (a boot attempt that failed, a
 * shutdown). An RST on it, from either end, means that end's TCP has no
 * conversation for it any more (9front's TCP resets only segments for a
 * conversation it does not have, or one it has closed, which a FIN would
 * have announced; an established one ends with a FIN, or silently when it
 * times out), so
 * the root is gone: onReset() is called once. reset() forgets the
 * connection (call it for each kernel boot). Wrap the port before the
 * kernel takes it.
 * @param {{ mac: Uint8Array, send: (f: Uint8Array) => boolean }} port
 * @param {() => void} onReset
 * @param {{ server?: string, service?: number }} [o]
 * @returns {{ reset: () => void, readonly established: boolean }}
 */
export function watchRootReset(port, onReset, o = {}) {
	const server = o.server ?? FIRST, service = o.service ?? ROOTPORT;
	/** @type {{ lport: number, est: boolean } | null} */
	let conn = null;
	const mine = (f) => f.length >= 12 && f[6] === port.mac[0] && f[7] === port.mac[1] && f[8] === port.mac[2]
		&& f[9] === port.mac[3] && f[10] === port.mac[4] && f[11] === port.mac[5];
	const send = port.send.bind(port);
	port.send = (f) => {
		const s = mine(f) ? tcpIn(f) : null;
		if (s && s.dst === server && s.dport === service) {
			if ((s.flags & (SYN | ACK)) === SYN) conn = { lport: s.sport, est: false };
			else if (conn && s.sport === conn.lport && (s.flags & RST)) {
				/* this node's own TCP has no conversation for it any more (it timed out here) */
				const was = conn.est;
				conn = null;
				if (was) onReset();
			} else if (conn && s.sport === conn.lport && (s.flags & FIN)) conn = null;
		}
		return send(f);
	};
	const p = /** @type {any} */ (port);
	if (typeof p._deliver === 'function') {
		const deliver = p._deliver.bind(p);
		p._deliver = (f) => {
			const s = conn ? tcpIn(f) : null;
			if (s && conn && s.src === server && s.sport === service && s.dport === conn.lport) {
				if ((s.flags & (SYN | ACK)) === (SYN | ACK)) conn.est = true;
				else if (s.flags & RST) {
					const was = conn.est;
					conn = null;
					if (was) onReset();
				} else if (s.flags & FIN) conn = null;
			}
			deliver(f);
		};
	}
	return {
		reset() { conn = null; },
		get established() { return !!conn?.est; },
	};
}

/** What the host prints on a joiner's console when the first node goes. */
export const GONE = '\n9tab: the first node has left the grid: programs that use the root will wait. If the same first node comes back, this node carries on; if a new one does, it boots again.\n';
/** ... when it goes from the hub's list while a hybrid port still reaches it directly (host/ether.mjs `local`) */
export const GONEDIRECT = '\n9tab: the hub server no longer lists the first node, but this node still reaches it directly in this browser: carrying on. If a new first node comes, this node boots again.\n';
/** ... when the same first node (the same kernel boot) is back */
export const RETURNED = '\n9tab: the first node is back: carrying on\n';
export const BACK = '\n9tab: the first node is back: booting again\n';
/** ... when this node's own link to the grid goes and comes back */
export const LOST = '\n9tab: this node has lost its connection to the grid: reconnecting\n';
/** ... when a hybrid port's hub link goes while it still reaches nodes of its browser directly (host/ether.mjs) */
export const LOSTHUB = '\n9tab: this node has lost its connection to the hub server: reconnecting; the nodes in this browser are still reached directly\n';
export const LINKED = '\n9tab: this node is connected to the grid again\n';
/** ... when the first node's kernel is not the one this node's root came from */
export const NEWFIRST = '\n9tab: the first node has booted again: this node\'s root is gone; booting again\n';
/** ... when the first node reset this node's root connection */
export const RESET = '\n9tab: the first node has dropped this node\'s connection to the root: booting again\n';
