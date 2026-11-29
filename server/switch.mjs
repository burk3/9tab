// SPDX-License-Identifier: MIT
/**
 * One grid's ethernet switch, without sockets: what the Node hub
 * (server/hub.mjs) and the Cloudflare hub's Durable Object
 * (cf/hub/worker.mjs) share. Plain ESM, no Node or Workers APIs.
 *
 * A *port* is one connected node. The transport makes it, an object with
 *   sendBinary(bytes) -> boolean   false: dropped (the socket is congested)
 *   sendText(string)
 *   close(code, reason)            the switch forgets the port itself (leave)
 * and the switch keeps the port's record on the same object:
 *   id, since, addr, mac, name, role, device, boot  (the peers list's fields;
 *   addr the remote address, never published), macs (a Set of MAC keys the
 *   port owns), lastSeen (ms; the transport keeps it current).
 * `record(port)` is that record as a small plain object (at most about
 * 2 KiB: the hello's fields are capped) and `restore(port, rec)` puts a
 * port back from one without telling anybody, so a switch can be rebuilt
 * from scratch from the connected sockets and their saved records (a
 * Durable Object is evicted from memory between messages). Everything
 * else the switch holds derives from the records: MAC ownership is the
 * union of the ports' `macs`, and the forwarding table, which ages, is
 * rebuilt from it as if every owned MAC had just been seen.
 *
 * Switching: a binary message is one frame (ETHER_MIN..ETHER_MAX bytes;
 * anything else is dropped and counted). Its source MAC must be unicast
 * and belongs to the first port that uses it (as a source or in its
 * hello) until that port leaves, at most `maxMacsPerPort` MACs a port;
 * frames from a MAC another port owns are dropped. A frame goes to the
 * port that owns its destination when the forwarding table knows it (not
 * aged out), else to every other port (unknown, broadcast, multicast);
 * never back to its sender.
 *
 * Control (text, JSON, at most `maxControl` characters; longer ones are
 * ignored): `{"t":"hello",mac,name,role,device,boot}` sets the port's
 * fields (name 64 characters, role 16, boot 32, device a JSON object of at
 * most 1024 characters, else {}; a MAC already owned by another port is
 * not taken); `{"t":"bye"}` closes the port; PING (`{"t":"ping"}`, the
 * exact text) is answered with PONG (`{"t":"pong"}`), which the
 * Cloudflare hub's runtime does without waking the object. The switch
 * sends every port `{"t":"peers","peers":[{id,mac,name,role,device,boot,
 * since}]}` (in join order) when a port joins, leaves, or its hello
 * changes a field; a restored port changes nothing.
 *
 * Admission (`admit(addr)`): at most `maxPorts` ports, and at most
 * `maxPortsPerAddr` from one address; a refused connection is accepted
 * and closed at once with a close code of REFUSED and its reason, which a
 * node's console shows (host/ether.mjs `onrefused`).
 *
 * @module switch
 */

/** Grid ids: what `/ether/<grid>` and `/api/grid/<grid>` accept. */
export const GRID_RE = /^[A-Za-z0-9_-]{1,64}$/;
export const ETHER_MIN = 14;
export const ETHER_MAX = 1514;
/** The node's keepalive and the hub's answer (host/ether.mjs sends it every PINGMS). */
export const PING = '{"t":"ping"}';
export const PONG = '{"t":"pong"}';

/**
 * Close codes a hub uses for a connection it refuses or ends (4000-4999
 * is the application's range; 1009 is RFC 6455's "message too big").
 * host/ether.mjs reports the reason of any code from 4000 on.
 */
export const CLOSE = Object.freeze({
	/** the grid has maxPorts nodes */
	FULL: 4001,
	/** maxPortsPerAddr from this address */
	ADDR: 4002,
	/** the WebSocket upgrade came from a page of another site (Cloudflare hub) */
	ORIGIN: 4003,
	/** nothing heard from the node for the hub's timeout */
	TIMEOUT: 4004,
	/** a WebSocket message larger than maxMessage */
	TOOBIG: 1009,
});

/** Lengths of the hello's fields, in characters. */
export const HELLO = Object.freeze({ name: 64, role: 16, boot: 32, device: 1024 });

/**
 * @typedef {object} SwitchOptions
 * @property {number} [maxPorts]         ports in the grid, default 64
 * @property {number} [maxPortsPerAddr]  ports from one remote address, default unlimited
 * @property {number} [maxControl]       largest text control message, default 4096 (larger: ignored)
 * @property {number} [maxMessage]       largest WebSocket message, default 65536 (larger: close 1009)
 * @property {number} [maxMacsPerPort]   MACs one port may own, default 8
 * @property {number} [macAge]           ms before a learned MAC ages out of the forwarding table, default 300000
 * @property {() => number} [now]        clock in ms
 * @property {(port: Port) => void} [onrecord]  the port's record changed (its hello, a MAC it took)
 */

/**
 * @typedef {object} Port
 * @property {string} id
 * @property {number} since
 * @property {string} addr
 * @property {string} mac
 * @property {string} name
 * @property {string} role
 * @property {object} device
 * @property {string} boot
 * @property {Set<number>} macs
 * @property {number} lastSeen
 * @property {boolean} [closed]
 * @property {(b: Uint8Array) => boolean} sendBinary
 * @property {(s: string) => void} sendText
 * @property {(code?: number, reason?: string) => void} close
 */

/**
 * @typedef {object} PortRecord  what a port's record saves (serializable)
 * @property {string} id
 * @property {number} since
 * @property {string} addr
 * @property {string} mac
 * @property {string} name
 * @property {string} role
 * @property {object} device
 * @property {string} boot
 * @property {string[]} macs
 */

/** @param {Uint8Array} b @param {number} o */
export const macKey = (b, o) => (b[o] * 256 + b[o + 1]) * 4294967296 + (((b[o + 2] << 24) | (b[o + 3] << 16) | (b[o + 4] << 8) | b[o + 5]) >>> 0);
/** @param {number} k */
export const macStr = (k) => {
	const hi = Math.floor(k / 4294967296), lo = k >>> 0;
	return [hi >> 8, hi & 255, lo >>> 24, (lo >> 16) & 255, (lo >> 8) & 255, lo & 255].map((x) => x.toString(16).padStart(2, '0')).join(':');
};
/** A unicast MAC's key, or -1. @param {any} s */
export const parseMacKey = (s) => {
	if (typeof s !== 'string' || !/^[0-9a-fA-F]{2}(:[0-9a-fA-F]{2}){5}$/.test(s)) return -1;
	const b = s.split(':').map((x) => parseInt(x, 16));
	if (b[0] & 1) return -1;
	return macKey(b, 0);
};

/** @param {any} v @param {number} n */
const str = (v, n) => (typeof v === 'string' ? v.slice(0, n) : '');

/** A random port id: 12 hex digits. */
export function portId() {
	const b = new Uint8Array(6);
	crypto.getRandomValues(b);
	return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}

/** @param {any} d */
function cleanDevice(d) {
	if (!d || typeof d !== 'object' || Array.isArray(d)) return {};
	try {
		return JSON.stringify(d).length <= HELLO.device ? d : {};
	} catch {
		return {};
	}
}

/**
 * The switch of one grid.
 */
export class Switch {
	/** @param {string} id the grid's id @param {SwitchOptions} [opts] */
	constructor(id, opts = {}) {
		this.id = id;
		this.o = {
			maxPorts: 64, maxPortsPerAddr: Infinity, maxControl: 4096, maxMessage: 65536, maxMacsPerPort: 8, macAge: 300000,
			now: () => Date.now(), ...opts,
		};
		/** @type {Set<Port>} the ports, in join order */
		this.conns = new Set();
		/** @type {Map<number, Port>} MAC key -> the port that owns it */
		this.owner = new Map();
		/** @type {Map<number, { conn: Port, seen: number }>} the forwarding table */
		this.fdb = new Map();
		this.stats = { frames: 0, bytes: 0, unicast: 0, flooded: 0, dropSize: 0, dropSpoof: 0, dropCongested: 0, dropEcho: 0 };
		/** when the grid last became empty (ms), 0 while it has ports */
		this.idleSince = 0;
		/* join times are strictly increasing, so the peers list has one stable join order */
		this.lastSince = 0;
	}

	/** A join time later than every other. */
	nextSince() {
		return (this.lastSince = Math.max(this.o.now(), this.lastSince + 1));
	}

	/**
	 * May a connection from `addr` join? null, or the close code and
	 * reason to refuse it with.
	 * @param {string} [addr]
	 * @returns {{ code: number, reason: string } | null}
	 */
	admit(addr = '') {
		if (this.conns.size >= this.o.maxPorts) return { code: CLOSE.FULL, reason: `this grid is full (${this.o.maxPorts} nodes)` };
		if (addr && Number.isFinite(this.o.maxPortsPerAddr)) {
			let n = 0;
			for (const c of this.conns) if (c.addr === addr) n++;
			if (n >= this.o.maxPortsPerAddr) return { code: CLOSE.ADDR, reason: `too many nodes from this address (${this.o.maxPortsPerAddr})` };
		}
		return null;
	}

	/**
	 * A new port: give it an id, a join time and an empty hello, add it and
	 * tell everybody.
	 * @param {Port} c @param {string} [addr]
	 */
	join(c, addr = '') {
		Object.assign(c, { id: c.id || portId(), since: this.nextSince(), addr, mac: '', name: '', role: '', device: {}, boot: '', macs: new Set(), lastSeen: this.o.now(), closed: false });
		this.conns.add(c);
		this.idleSince = 0;
		this.publish();
		return c;
	}

	/**
	 * Put a port back from its saved record (a switch rebuilt after an
	 * eviction): its MACs are owned again and in the forwarding table; no
	 * peers list is sent, nothing has changed.
	 * @param {Port} c @param {PortRecord} r
	 */
	restore(c, r) {
		const now = this.o.now();
		Object.assign(c, {
			id: str(r?.id, 32) || portId(), since: Number(r?.since) || now, addr: str(r?.addr, 64), mac: str(r?.mac, 17),
			name: str(r?.name, HELLO.name), role: str(r?.role, HELLO.role), device: cleanDevice(r?.device), boot: str(r?.boot, HELLO.boot),
			macs: new Set(), lastSeen: c.lastSeen || Number(r?.since) || now, closed: false,
		});
		for (const m of Array.isArray(r?.macs) ? r.macs : []) {
			const k = parseMacKey(m);
			if (k < 0 || this.owner.has(k) || c.macs.size >= this.o.maxMacsPerPort) continue;
			this.owner.set(k, c);
			c.macs.add(k);
			this.fdb.set(k, { conn: c, seen: now });
		}
		this.lastSince = Math.max(this.lastSince, c.since);
		/* keep the join order of the records, whatever order the sockets come back in */
		const all = [...this.conns, c].sort((a, b) => a.since - b.since || (a.id < b.id ? -1 : 1));
		this.conns = new Set(all);
		this.idleSince = 0;
		return c;
	}

	/** The port's record, to save. @param {Port} c @returns {PortRecord} */
	record(c) {
		return { id: c.id, since: c.since, addr: c.addr, mac: c.mac, name: c.name, role: c.role, device: c.device, boot: c.boot, macs: [...c.macs].map(macStr) };
	}

	/** The peers list, in join order. */
	peers() {
		return [...this.conns].map((c) => ({ id: c.id, mac: c.mac, name: c.name, role: c.role, device: c.device, boot: c.boot, since: c.since }))
			.sort((a, b) => a.since - b.since || (a.id < b.id ? -1 : 1));
	}

	/** Send every port the peers list. */
	publish() {
		const msg = JSON.stringify({ t: 'peers', peers: this.peers() });
		for (const c of this.conns) c.sendText(msg);
	}

	/**
	 * One WebSocket message from a port: a frame (binary) or control
	 * (text). A message larger than maxMessage closes the port (1009).
	 * @param {Port} c @param {Uint8Array | string} m
	 */
	message(c, m) {
		c.lastSeen = this.o.now();
		const n = typeof m === 'string' ? m.length : m.byteLength;
		if (n > this.o.maxMessage) {
			c.close(CLOSE.TOOBIG, 'message too big');
			this.leave(c);
			return;
		}
		if (typeof m === 'string') this.text(c, m);
		else this.frame(c, m);
	}

	/** @param {Port} c @param {number} k  take MAC k for c when nobody has it; does c own it now? */
	claim(c, k) {
		const own = this.owner.get(k);
		if (own === c) return true;
		if (own !== undefined || c.macs.size >= this.o.maxMacsPerPort) return false;
		this.owner.set(k, c);
		c.macs.add(k);
		this.o.onrecord?.(c);
		return true;
	}

	/** Switch one frame from port c. @param {Port} c @param {Uint8Array} buf */
	frame(c, buf) {
		const st = this.stats;
		if (buf.length < ETHER_MIN || buf.length > ETHER_MAX) { st.dropSize++; return; }
		if (buf[6] & 1) { st.dropSpoof++; return; }	/* group address as source */
		const src = macKey(buf, 6);
		if (!this.claim(c, src)) { st.dropSpoof++; return; }
		const now = this.o.now();
		this.fdb.set(src, { conn: c, seen: now });
		st.frames++;
		st.bytes += buf.length;
		if (!(buf[0] & 1)) {
			const e = this.fdb.get(macKey(buf, 0));
			if (e && !e.conn.closed && now - e.seen <= this.o.macAge) {
				if (e.conn === c) { st.dropEcho++; return; }
				st.unicast++;
				if (!e.conn.sendBinary(buf)) st.dropCongested++;
				return;
			}
		}
		st.flooded++;
		for (const d of this.conns) if (d !== c && !d.sendBinary(buf)) st.dropCongested++;
	}

	/** One control message from port c. @param {Port} c @param {string} text */
	text(c, text) {
		if (text === PING) { c.sendText(PONG); return; }
		if (text.length > this.o.maxControl) return;
		let m;
		try { m = JSON.parse(text); } catch { return; }
		if (!m || typeof m !== 'object') return;
		if (m.t === 'hello') {
			const before = JSON.stringify([c.mac, c.name, c.role, c.device, c.boot]);
			const k = parseMacKey(m.mac);
			if (k >= 0 && this.claim(c, k)) c.mac = macStr(k);
			if ('name' in m) c.name = str(m.name, HELLO.name);
			if ('role' in m) c.role = str(m.role, HELLO.role);
			if ('boot' in m) c.boot = str(m.boot, HELLO.boot);
			if ('device' in m) c.device = cleanDevice(m.device);
			if (JSON.stringify([c.mac, c.name, c.role, c.device, c.boot]) !== before) {
				this.o.onrecord?.(c);
				this.publish();
			}
		} else if (m.t === 'bye') {
			c.close(1000, 'bye');
			this.leave(c);
		} else if (m.t === 'ping') {
			c.sendText(PONG);
		}
	}

	/**
	 * Port c is gone: drop it and its MACs, tell the others. Idempotent.
	 * @param {Port} c @returns {boolean} whether it was here
	 */
	leave(c) {
		if (c.closed && !this.conns.has(c)) return false;
		c.closed = true;
		if (!this.conns.delete(c)) return false;
		for (const k of c.macs) {
			if (this.owner.get(k) === c) this.owner.delete(k);
			if (this.fdb.get(k)?.conn === c) this.fdb.delete(k);
		}
		if (this.conns.size === 0) this.idleSince = this.o.now();
		else this.publish();
		return true;
	}

	/** The ports nothing has been heard from for more than `timeout` ms. @param {number} timeout */
	silent(timeout) {
		const now = this.o.now();
		return [...this.conns].filter((c) => now - c.lastSeen > timeout);
	}

	/** Forget learned MACs not seen for macAge. */
	age() {
		const now = this.o.now();
		for (const [k, e] of this.fdb) if (now - e.seen > this.o.macAge) this.fdb.delete(k);
	}
}
