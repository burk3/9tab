// SPDX-License-Identifier: MIT
/**
 * The Cloudflare hub's Durable Object: one grid's switch
 * (server/switch.mjs) over the WebSocket Hibernation API. One object per
 * grid id (`idFromName`); cf/hub/worker.mjs routes `/ether/<grid>` and
 * `/api/grid/<grid>` to it.
 *
 * The object keeps nothing but the sockets. Each accepted socket's
 * attachment (`serializeAttachment`) is its port's record
 * (Switch#record: id, join time, remote address, the hello's fields, the
 * MACs it owns; about 1.5 KiB at most, the limit is 16 KiB), written when
 * the port joins and whenever its record changes. The runtime may evict
 * the object between any two events; the constructor rebuilds the switch
 * from `getWebSockets()` and their attachments, which is all the switch's
 * state (Switch#restore), and tells nobody, since nothing changed.
 *
 * Liveness, without keeping the object awake: a node sends PING every
 * 10 s (host/ether.mjs) and the runtime answers PONG itself
 * (`setWebSocketAutoResponse`), without waking the object and recording
 * the time (`getWebSocketAutoResponseTimestamp`). A tab that closes, or
 * a process that ends, closes its socket and `webSocketClose` drops it at
 * once. A node that vanishes without closing (its network went away, its
 * machine slept) stops pinging: every wake of the object (a message, a
 * close, an API request, its alarm; at most once per SWEEPMS for
 * messages) drops the ports silent for more than TIMEOUTMS (40 s) with
 * close code 4004, and while any port is connected an alarm wakes the
 * object every ALARMMS (20 s) to do so in a grid that is otherwise
 * quiet. So a vanished node leaves the peers list within TIMEOUTMS +
 * ALARMMS (60 s), at the cost of three alarm invocations a minute while
 * the grid has nodes (each a few milliseconds of work; an object idle
 * and able to hibernate is not billed for duration). An empty grid has
 * no alarm and costs nothing.
 *
 * No timers, intervals or pending promises: an idle grid hibernates.
 *
 * Plain ESM with no `cloudflare:` imports, so the tests drive the class
 * with a fake `ctx` under Node (test/cfhub.test.mjs).
 *
 * @module cf/hub/grid
 */

import { Switch, CLOSE, PING, PONG } from '../../server/switch.mjs';

/** The switch's limits on the public hub. */
export const LIMITS = Object.freeze({ maxPorts: 32, maxControl: 4096, maxMessage: 65536, maxMacsPerPort: 8 });
/** A port silent this long (no ping answered, no message) is dropped. */
export const TIMEOUTMS = 40000;
/** While ports are connected, the alarm wakes the object this often to drop silent ones. */
export const ALARMMS = 20000;
/** Messages sweep for silent ports at most this often. */
export const SWEEPMS = 5000;

/**
 * @typedef {object} HubSocket  what the object needs of a hibernatable WebSocket
 * @property {(m: string | ArrayBuffer | Uint8Array) => void} send
 * @property {(code?: number, reason?: string) => void} close
 * @property {(v: any) => void} serializeAttachment
 * @property {() => any} deserializeAttachment
 */

export class GridHub {
	/**
	 * @param {any} ctx  DurableObjectState
	 * @param {any} [env]
	 * @param {{ now?: () => number }} [o]  tests: a clock
	 */
	constructor(ctx, env, o = {}) {
		this.ctx = ctx;
		this.env = env;
		this.now = o.now ?? (() => Date.now());
		/** @type {Map<HubSocket, any>} socket -> its port */
		this.ports = new Map();
		this.sw = new Switch('', { ...LIMITS, now: this.now, onrecord: (c) => this.save(c) });
		this.lastSweep = 0;
		/** the alarm's time as this instance knows it (undefined: ask storage) */
		this.alarmAt = undefined;
		const Pair = /** @type {any} */ (globalThis).WebSocketRequestResponsePair;
		if (Pair) ctx.setWebSocketAutoResponse(new Pair(PING, PONG));
		for (const ws of ctx.getWebSockets()) {
			const rec = ws.deserializeAttachment();
			if (!rec || typeof rec !== 'object') {
				/* accepted but never joined (refused): nothing to restore */
				continue;
			}
			this.sw.restore(this.port(ws), rec);
		}
	}

	/** A port for a socket. @param {HubSocket} ws */
	port(ws) {
		const c = /** @type {any} */ ({
			ws,
			sendBinary(/** @type {Uint8Array} */ b) {
				try { ws.send(b); } catch { /* closing: its close event follows */ }
				return true;
			},
			sendText(/** @type {string} */ s) {
				try { ws.send(s); } catch { /* closing */ }
			},
			close(/** @type {number} */ code = 1000, reason = '') {
				try { ws.close(code, reason); } catch { /* closed already */ }
			},
		});
		this.ports.set(ws, c);
		return c;
	}

	/** Save a port's record in its socket's attachment. @param {any} c */
	save(c) {
		try { c.ws.serializeAttachment(this.sw.record(c)); } catch { /* the socket is gone */ }
	}

	/** The port of a socket the runtime hands an event for. @param {HubSocket} ws */
	find(ws) {
		const c = this.ports.get(ws);
		if (c) return c;
		/* not the object this instance restored: find the port by its record's id */
		const rec = ws.deserializeAttachment?.();
		if (!rec) return null;
		for (const [w, p] of this.ports) {
			if (p.id === rec.id) {
				this.ports.delete(w);
				p.ws = ws;
				this.ports.set(ws, p);
				return p;
			}
		}
		return this.sw.restore(this.port(ws), rec);
	}

	/** Drop the ports nothing has been heard from for TIMEOUTMS. */
	sweep() {
		const now = this.now();
		this.lastSweep = now;
		for (const c of this.sw.conns) {
			let t = null;
			try { t = this.ctx.getWebSocketAutoResponseTimestamp(c.ws); } catch { /* not ours any more */ }
			if (t) c.lastSeen = Math.max(c.lastSeen, +t);
		}
		for (const c of this.sw.silent(TIMEOUTMS)) {
			c.close(CLOSE.TIMEOUT, `nothing heard from this node for ${TIMEOUTMS / 1000} s`);
			this.drop(c);
		}
	}

	/** @param {any} c */
	drop(c) {
		this.ports.delete(c.ws);
		this.sw.leave(c);
	}

	/** Keep an alarm set while ports are connected. */
	async keepAlarm() {
		if (this.sw.conns.size === 0) return;
		if (this.alarmAt === undefined) this.alarmAt = await this.ctx.storage.getAlarm();
		if (this.alarmAt == null) {
			this.alarmAt = this.now() + ALARMMS;
			await this.ctx.storage.setAlarm(this.alarmAt);
		}
	}

	async alarm() {
		this.alarmAt = null;
		this.sweep();
		await this.keepAlarm();
	}

	/**
	 * A new socket for this grid: accept it (hibernatable), then refuse it
	 * with a close code and reason, or join it.
	 * @param {HubSocket} ws @param {string} addr
	 */
	async join(ws, addr) {
		this.sweep();
		const refused = this.sw.admit(addr);
		this.ctx.acceptWebSocket(ws);
		if (refused) {
			try { ws.close(refused.code, refused.reason); } catch { /* gone */ }
			return refused;
		}
		const c = this.port(ws);
		this.sw.join(c, addr);
		this.save(c);
		await this.keepAlarm();
		return null;
	}

	/** @param {Request} req */
	async fetch(req) {
		const url = new URL(req.url);
		const api = /^\/api\/grid\/([^/]+)$/.exec(url.pathname);
		if (api) {
			this.sweep();
			const body = JSON.stringify({ grid: decodeURIComponent(api[1]), peers: this.sw.peers() });
			return new Response(req.method === 'HEAD' ? null : body, { headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
		}
		if (req.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return new Response('WebSocket endpoint\n', { status: 426 });
		const pair = new /** @type {any} */ (globalThis).WebSocketPair();
		const [client, server] = Object.values(pair);
		await this.join(server, req.headers.get('CF-Connecting-IP') ?? '');
		return new Response(null, { status: 101, webSocket: client });
	}

	/** @param {HubSocket} ws @param {string | ArrayBuffer} m */
	async webSocketMessage(ws, m) {
		const c = this.find(ws);
		if (!c) return;
		this.sw.message(c, typeof m === 'string' ? m : new Uint8Array(m));
		if (c.closed) this.ports.delete(ws);
		if (this.now() - this.lastSweep >= SWEEPMS) this.sweep();
	}

	/** @param {HubSocket} ws */
	async webSocketClose(ws) {
		const c = this.find(ws);
		if (c) this.drop(c);
	}

	/** @param {HubSocket} ws */
	async webSocketError(ws) {
		const c = this.find(ws);
		if (c) this.drop(c);
	}
}
