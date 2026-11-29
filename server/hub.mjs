#!/usr/bin/env node
// SPDX-License-Identifier: MIT
/**
 * The 9back hub server: the static site plus one learning ethernet switch
 * per grid, over WebSocket. Node only, no dependencies (RFC 6455 is
 * implemented here on node:http's `upgrade`).
 *
 *   node server/hub.mjs [--port 8080] [--host 0.0.0.0] [--root .] [--qr]
 *
 * Routes:
 *   GET /ether/<grid>      WebSocket. Binary message = one ethernet frame
 *                          (14..1514 bytes), switched by destination MAC:
 *                          to the learned port, flooded when unknown,
 *                          broadcast or multicast, never echoed to its
 *                          sender. Text message = JSON control: the node
 *                          sends {"t":"hello",mac,name,role,device,boot} (and
 *                          {"t":"bye"} before leaving); the hub sends every
 *                          node {"t":"peers","peers":[{id,mac,name,role,boot,
 *                          device,since}]} whenever the list changes. The
 *                          hub pings every 5 s and drops a socket silent
 *                          for 15 s.
 *   GET /api/grid/<grid>   {"grid":<id>,"peers":[...]} (the same list).
 *   GET /join              web/join.html (404 until that page exists).
 *   GET /host/..., /build/..., /...   files of host/, build/, web/.
 *
 * Files: `Cache-Control: no-cache` (every use revalidates, so a rebuilt
 * kernel is picked up at once), `ETag` from size and mtime and
 * `Last-Modified`, giving 304 for If-None-Match / If-Modified-Since.
 * Compressible types (COMPRESSIBLE: wasm, JS, HTML, CSS, SVG, JSON, text,
 * plain tar) are sent brotli or gzip as Accept-Encoding allows (`Vary:
 * Accept-Encoding`; each encoding its own ETag), compressed once per file
 * version and kept in memory: a big file gets a fast brotli pass at once
 * and the best one in the background, one at a time (the CLI prepares them
 * all at start, every file's quick encodings before any best pass). The
 * passes run on zlib's thread pool, never blocking the event loop (and the
 * switch on it); a file's bytes are held only while a pass uses them.
 * The encodings kept are bounded (maxCache): beyond it the least recently
 * used files' are dropped. Range requests get ranges of the unencoded file.
 * The root's content-addressed files (CONTENT_PREFIX, build/rootfiles/)
 * are compressible whatever their names, all but small ones fast pass
 * first, never prepared at start, and `Cache-Control: public,
 * max-age=31536000, immutable` (a name is its content's hash).
 *
 * The switch learns MACs from frame sources with ageing; a MAC belongs to
 * the first socket of the grid that uses it (as a frame source or in its
 * hello) until that socket closes, and frames from a MAC another socket
 * owns are dropped, so a peer cannot trivially hijack another's address.
 * The hub keeps no state beyond the connected sockets; an empty grid is
 * forgotten after a minute.
 *
 * No TLS here: put a reverse proxy or tunnel in front for HTTPS. Plain
 * `http://<lan-ip>:<port>` is enough for the kernel itself (wasm,
 * WebSocket, BroadcastChannel, crypto.getRandomValues all work in an
 * insecure context). Features that need a secure context (https, or
 * http://localhost): the screen wake lock (navigator.wakeLock),
 * crypto.subtle and crypto.randomUUID, service workers, and cross-origin
 * isolation (SharedArrayBuffer), although the COOP/COEP headers are sent.
 *
 * @module hub
 */

import http from 'node:http';
import { createHash } from 'node:crypto';
import { statSync, realpathSync, createReadStream, existsSync } from 'node:fs';
import { readFile, stat, readdir } from 'node:fs/promises';
import zlib from 'node:zlib';
import { join, resolve, relative, isAbsolute, sep } from 'node:path';
import { networkInterfaces } from 'node:os';
import { pathToFileURL } from 'node:url';
import { encodeQR, qrToTerminal } from '../host/qr.mjs';

export const GRID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** WHATWG Fetch "bad ports": browsers (and Node's fetch/WebSocket) refuse them. */
export const BAD_PORTS = new Set([1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95,
	101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465, 512, 513,
	514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049,
	3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080]);
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

export const MIME = {
	'.html': 'text/html; charset=utf-8',
	'.htm': 'text/html; charset=utf-8',
	'.js': 'text/javascript; charset=utf-8',
	'.mjs': 'text/javascript; charset=utf-8',
	'.css': 'text/css; charset=utf-8',
	'.json': 'application/json; charset=utf-8',
	'.map': 'application/json; charset=utf-8',
	'.webmanifest': 'application/manifest+json; charset=utf-8',
	'.txt': 'text/plain; charset=utf-8',
	'.md': 'text/plain; charset=utf-8',
	'.wasm': 'application/wasm',
	'.svg': 'image/svg+xml',
	'.png': 'image/png',
	'.jpg': 'image/jpeg',
	'.jpeg': 'image/jpeg',
	'.gif': 'image/gif',
	'.webp': 'image/webp',
	'.ico': 'image/x-icon',
	'.woff2': 'font/woff2',
	'.tar': 'application/x-tar',
	'.gz': 'application/gzip',
	'.tgz': 'application/gzip',
	'.zip': 'application/zip',
};

/** Extensions the hub compresses (text, JSON, wasm, SVG, plain tar); everything else goes as it is. */
export const COMPRESSIBLE = new Set(['.html', '.htm', '.js', '.mjs', '.css', '.json', '.map', '.webmanifest', '.txt', '.md', '.wasm', '.svg', '.tar']);

/** Files at least this big get a fast brotli pass first and the best one in the background. */
const BIGFILE = 256 << 10;
/**
 * The same for the root's contents (build/rootfiles/): a program's binary
 * is read when it runs, so all but small ones get the fast pass first.
 */
const SMALLCONTENT = 16 << 10;
/**
 * The content-addressed files of the root (tools/mkseedroot.mjs,
 * host/rootfiles.mjs): served compressed whatever their names, cached by
 * clients for good, never prepared at start.
 */
export const CONTENT_PREFIX = '/build/rootfiles/';
/** Cache-Control of a content-addressed file: its name is its content's hash, so it never changes. */
export const IMMUTABLE = 'public, max-age=31536000, immutable';
/**
 * Brotli quality of the fast pass and of the best one. A 5 MB kernel:
 * about 50 ms and 7 s; the 22.5 MiB root tar: 0.2 s (3.06 MB) and 25 s
 * (2.26 MB), on a desktop.
 */
const BR_FAST = 5, BR_BEST = 11;

/**
 * The content coding to send for an Accept-Encoding header: 'br' when
 * accepted (and not ranked below gzip), else 'gzip', else 'identity'.
 * @param {string | undefined} header
 * @returns {'br' | 'gzip' | 'identity'}
 */
export function negotiate(header) {
	if (!header) return 'identity';
	/** @type {Map<string, number>} */
	const q = new Map();
	for (const part of header.split(',')) {
		const [name, ...params] = part.split(';');
		const n = name.trim().toLowerCase();
		if (!n) continue;
		let v = 1;
		for (const p of params) {
			const m = /^\s*q\s*=\s*([0-9.]+)\s*$/i.exec(p);
			if (m) v = Number(m[1]);
		}
		q.set(n, Number.isFinite(v) ? v : 0);
	}
	/** @param {string} c */
	const get = (c) => q.get(c) ?? q.get('*') ?? 0;
	const br = get('br'), gz = Math.max(get('gzip'), q.get('x-gzip') ?? 0);
	if (br > 0 && br >= gz) return 'br';
	if (gz > 0) return 'gzip';
	return 'identity';
}

/**
 * The brotli window (log2 bytes) for an input of n bytes: brotli's
 * default 22 (4 MiB) up to 4 MiB, then the input's size rounded up to a
 * power of two, at most 24 (16 MiB), the largest that standard brotli
 * decoders (every browser) take. A 22.5 MiB root tar: 2.26 MB at quality
 * 11 with 24, 2.48 MB with 22.
 * @param {number} n
 */
export const brWindow = (n) => Math.min(24, Math.max(22, Math.ceil(Math.log2(Math.max(n, 1)))));

/** A file version: its size and modification time (to the microsecond), as an ETag body. @param {{ size: number, mtimeMs: number }} st */
const versionOf = (st) => `${st.size.toString(16)}-${Math.round(st.mtimeMs * 1000).toString(16)}`;

/**
 * @typedef {object} HubOptions
 * @property {string} [root]            repository root (web/, host/, build/ under it); default cwd
 * @property {number} [port]            default 8080
 * @property {string} [host]            default '0.0.0.0'
 * @property {number} [pingInterval]    ms, default 5000
 * @property {number} [pingTimeout]     ms without any data before a socket is dropped, default 15000
 * @property {number} [maxSocketsPerGrid]  default 64
 * @property {number} [maxSocketsPerAddr]  per remote address, default 32
 * @property {number} [maxMessage]      largest WebSocket message accepted, default 65536 (larger: close 1009)
 * @property {number} [maxControl]      largest text control message, default 4096 (larger: ignored)
 * @property {number} [maxMacsPerSocket] MACs one socket may own, default 8
 * @property {number} [macAge]          ms before a learned MAC ages out, default 300000
 * @property {number} [gridIdle]        ms an empty grid is kept, default 60000
 * @property {number} [maxBuffered]     bytes queued to a slow socket before frames to it are dropped, default 1 MiB
 * @property {boolean} [crossOriginIsolation] send COOP/COEP/CORP headers, default true
 * @property {boolean} [compress]       brotli/gzip for compressible files (COMPRESSIBLE), default true
 * @property {boolean} [precompress]    at listen, prepare the encodings of the kernels (build/*.wasm) and
 *                                      the site's files in the background, default false (the CLI: true)
 * @property {number} [maxCompress]     larger files go uncompressed, default 64 MiB
 * @property {number} [maxCache]        bytes of encoded bodies kept in memory; beyond it the least
 *                                      recently used files' encodings are dropped (made again when
 *                                      asked for), default 256 MiB
 * @property {() => number} [now]       clock in ms (tests)
 * @property {(msg: string) => void} [log]
 * @property {(msg: string) => void} [warn]  default console.warn
 * @property {{ has(port: number): boolean }} [badPorts] ports browsers refuse (default BAD_PORTS)
 */

/**
 * @typedef {object} Conn
 * @property {string} id
 * @property {any} grid
 * @property {string} addr
 * @property {string} mac
 * @property {string} name
 * @property {string} role
 * @property {object} device
 * @property {string} boot  the node's current kernel boot (host/node.mjs), '' unknown
 * @property {number} since
 * @property {Set<number>} macs
 * @property {number} lastSeen
 * @property {boolean} closed
 * @property {(b: Uint8Array) => boolean} sendBinary
 * @property {(s: string) => void} sendText
 * @property {(code?: number) => void} close
 * @property {() => void} ping
 * @property {() => void} destroy
 */

/** @param {Uint8Array} b @param {number} o */
const macKey = (b, o) => (b[o] * 256 + b[o + 1]) * 4294967296 + (((b[o + 2] << 24) | (b[o + 3] << 16) | (b[o + 4] << 8) | b[o + 5]) >>> 0);
/** @param {number} k */
const macStr = (k) => {
	const hi = Math.floor(k / 4294967296), lo = k >>> 0;
	return [hi >> 8, hi & 255, lo >>> 24, (lo >> 16) & 255, (lo >> 8) & 255, lo & 255].map((x) => x.toString(16).padStart(2, '0')).join(':');
};
/** @param {string} s */
const parseMacKey = (s) => {
	if (typeof s !== 'string' || !/^[0-9a-fA-F]{2}(:[0-9a-fA-F]{2}){5}$/.test(s)) return -1;
	const b = s.split(':').map((x) => parseInt(x, 16));
	if (b[0] & 1) return -1;
	return macKey(b, 0);
};

/** @param {any} v @param {number} n */
const str = (v, n) => (typeof v === 'string' ? v.slice(0, n) : '');

/**
 * Create a hub (not yet listening).
 * @param {HubOptions} [opts]
 */
export function createHub(opts = {}) {
	const o = {
		root: process.cwd(), port: 8080, host: '0.0.0.0', pingInterval: 5000, pingTimeout: 15000,
		maxSocketsPerGrid: 64, maxSocketsPerAddr: 32, maxMessage: 65536, maxControl: 4096, maxMacsPerSocket: 8,
		macAge: 300000, gridIdle: 60000, maxBuffered: 1 << 20, crossOriginIsolation: true,
		compress: true, precompress: false, maxCompress: 64 << 20, maxCache: 256 << 20,
		now: () => Date.now(), log: () => {}, ...opts,
	};
	const root = resolve(o.root);
	/** @type {Map<string, any>} */
	const grids = new Map();
	/** @type {Map<string, number>} */
	const perAddr = new Map();
	/** @type {Set<Conn>} */
	const allConns = new Set();
	const stats = { upgrades: 0, rejected: 0, protocolErrors: 0, compressions: { gzip: 0, br: 0, brBest: 0 }, encodedBytes: 0 };
	/* join times are strictly increasing, so the peers list has one stable join order */
	let lastSince = 0;
	const nextSince = () => (lastSince = Math.max(o.now(), lastSince + 1));

	/** @param {string} id */
	function getGrid(id) {
		let g = grids.get(id);
		if (!g) {
			g = {
				id, conns: /** @type {Set<Conn>} */ (new Set()), owner: new Map(), fdb: new Map(), idleSince: 0,
				stats: { frames: 0, bytes: 0, unicast: 0, flooded: 0, dropSize: 0, dropSpoof: 0, dropCongested: 0, dropEcho: 0 },
			};
			grids.set(id, g);
		}
		return g;
	}

	/** @param {any} g */
	function peersOf(g) {
		return [...g.conns].map((c) => ({ id: c.id, mac: c.mac, name: c.name, role: c.role, device: c.device, boot: c.boot, since: c.since }))
			.sort((a, b) => a.since - b.since || (a.id < b.id ? -1 : 1));
	}

	/** @param {any} g */
	function publishPeers(g) {
		const msg = JSON.stringify({ t: 'peers', peers: peersOf(g) });
		for (const c of g.conns) c.sendText(msg);
	}

	/** @param {Conn} c @param {Buffer} buf */
	function onFrame(c, buf) {
		const g = c.grid, st = g.stats;
		if (buf.length < 14 || buf.length > 1514) { st.dropSize++; return; }
		if (buf[6] & 1) { st.dropSpoof++; return; }	/* group address as source */
		const src = macKey(buf, 6);
		const own = g.owner.get(src);
		if (own === undefined) {
			if (c.macs.size >= o.maxMacsPerSocket) { st.dropSpoof++; return; }
			g.owner.set(src, c);
			c.macs.add(src);
		} else if (own !== c) {
			st.dropSpoof++;
			return;
		}
		const now = o.now();
		g.fdb.set(src, { conn: c, seen: now });
		st.frames++;
		st.bytes += buf.length;
		if (!(buf[0] & 1)) {
			const e = g.fdb.get(macKey(buf, 0));
			if (e && !e.conn.closed && now - e.seen <= o.macAge) {
				if (e.conn === c) { st.dropEcho++; return; }
				st.unicast++;
				if (!e.conn.sendBinary(buf)) st.dropCongested++;
				return;
			}
		}
		st.flooded++;
		for (const d of g.conns) if (d !== c && !d.sendBinary(buf)) st.dropCongested++;
	}

	/** @param {Conn} c @param {string} text */
	function onText(c, text) {
		if (text.length > o.maxControl) return;
		let m;
		try { m = JSON.parse(text); } catch { return; }
		if (!m || typeof m !== 'object') return;
		const g = c.grid;
		if (m.t === 'hello') {
			const before = JSON.stringify([c.mac, c.name, c.role, c.device, c.boot]);
			const k = parseMacKey(m.mac);
			if (k >= 0) {
				const own = g.owner.get(k);
				if (own === undefined && c.macs.size < o.maxMacsPerSocket) { g.owner.set(k, c); c.macs.add(k); }
				if (g.owner.get(k) === c) c.mac = macStr(k);
			}
			if ('name' in m) c.name = str(m.name, 64);
			if ('role' in m) c.role = str(m.role, 16);
			if ('boot' in m) c.boot = str(m.boot, 32);
			if ('device' in m) {
				const d = m.device;
				c.device = d && typeof d === 'object' && !Array.isArray(d) && JSON.stringify(d).length <= 1024 ? d : {};
			}
			if (JSON.stringify([c.mac, c.name, c.role, c.device, c.boot]) !== before) publishPeers(g);
		} else if (m.t === 'bye') {
			c.close(1000);
		}
	}

	/** @param {Conn} c */
	function onClose(c) {
		if (c.closed) return;
		c.closed = true;
		allConns.delete(c);
		const g = c.grid;
		g.conns.delete(c);
		for (const k of c.macs) {
			if (g.owner.get(k) === c) g.owner.delete(k);
			if (g.fdb.get(k)?.conn === c) g.fdb.delete(k);
		}
		const n = (perAddr.get(c.addr) ?? 1) - 1;
		if (n > 0) perAddr.set(c.addr, n);
		else perAddr.delete(c.addr);
		if (g.conns.size === 0) g.idleSince = o.now();
		else publishPeers(g);
		o.log(`grid ${g.id}: ${c.id} left (${g.conns.size} left)`);
	}

	// ---- RFC 6455 ----

	/**
	 * @param {import('node:stream').Duplex & { setNoDelay?: (v: boolean) => void }} socket
	 * @param {Buffer} head
	 * @param {any} g
	 * @param {string} addr
	 * @returns {Conn}
	 */
	function accept(socket, head, g, addr) {
		const td = new TextDecoder('utf-8', { fatal: true });
		/** @type {Conn} */
		const c = /** @type {any} */ ({
			id: randomHex(), grid: g, addr, mac: '', name: '', role: '', device: {}, boot: '', since: nextSince(),
			macs: new Set(), lastSeen: o.now(), closed: false,
		});
		let buf = head && head.length ? Buffer.from(head) : Buffer.alloc(0);
		/** @type {Buffer[]} */
		let frags = [];
		let fragOp = 0, fragLen = 0, closing = false;

		/** @param {number} op @param {Uint8Array} payload */
		const frame = (op, payload) => {
			const n = payload.length;
			let h;
			if (n < 126) h = Buffer.from([0x80 | op, n]);
			else if (n < 65536) h = Buffer.from([0x80 | op, 126, n >> 8, n & 255]);
			else { h = Buffer.alloc(10); h[0] = 0x80 | op; h[1] = 127; h.writeUInt32BE(n, 6); }
			socket.write(n ? Buffer.concat([h, payload]) : h);
		};
		const destroy = () => { socket.destroy(); onClose(c); };
		/** @param {number} [code] */
		const close = (code = 1000) => {
			if (closing || c.closed) return;
			closing = true;
			try {
				frame(8, Buffer.from([code >> 8, code & 255]));
				socket.end();
			} catch { /* gone */ }
			setTimeout(() => socket.destroy(), 1000).unref();
			onClose(c);
		};
		/** @param {number} code */
		const fail = (code) => { stats.protocolErrors++; close(code); };
		c.close = close;
		c.destroy = destroy;
		c.ping = () => { if (!closing) frame(9, Buffer.alloc(0)); };
		c.sendText = (s) => { if (!closing) frame(1, Buffer.from(s)); };
		c.sendBinary = (b) => {
			if (closing) return true;
			if (socket.writableLength > o.maxBuffered) return false;
			frame(2, b);
			return true;
		};

		socket.on('data', (chunk) => {
			c.lastSeen = o.now();
			buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
			while (buf.length >= 2 && !closing) {
				const b0 = buf[0], b1 = buf[1];
				const fin = (b0 & 0x80) !== 0, op = b0 & 0x0f;
				if (b0 & 0x70) return fail(1002);		/* no extensions negotiated */
				if (!(b1 & 0x80)) return fail(1002);		/* clients must mask */
				let len = b1 & 0x7f, off = 2;
				if (len === 126) {
					if (buf.length < 4) return;
					len = buf.readUInt16BE(2);
					off = 4;
				} else if (len === 127) {
					if (buf.length < 10) return;
					if (buf.readUInt32BE(2) !== 0) return fail(1009);
					len = buf.readUInt32BE(6);
					off = 10;
				}
				if (len > o.maxMessage) return fail(1009);
				if (op >= 8 && (!fin || len > 125)) return fail(1002);
				if (buf.length < off + 4 + len) return;
				const mask = buf.subarray(off, off + 4);
				const payload = Buffer.allocUnsafe(len);
				for (let i = 0; i < len; i++) payload[i] = buf[off + 4 + i] ^ mask[i & 3];
				buf = buf.subarray(off + 4 + len);
				if (op === 8) {
					let code = 1000;
					if (len >= 2) code = payload.readUInt16BE(0);
					if (len === 1 || code < 1000 || code === 1004 || code === 1005 || code === 1006 || (code > 1014 && code < 3000) || code > 4999) code = 1002;
					return close(code);
				}
				if (op === 9) { frame(10, payload); continue; }
				if (op === 10) continue;
				if (op === 0) {
					if (!fragOp) return fail(1002);
				} else if (op === 1 || op === 2) {
					if (fragOp) return fail(1002);
					fragOp = op;
					fragLen = 0;
					frags = [];
				} else {
					return fail(1002);
				}
				fragLen += len;
				if (fragLen > o.maxMessage) return fail(1009);
				frags.push(payload);
				if (!fin) continue;
				const msg = frags.length === 1 ? frags[0] : Buffer.concat(frags);
				const mop = fragOp;
				fragOp = 0;
				frags = [];
				if (mop === 2) onFrame(c, msg);
				else {
					let text;
					try { text = td.decode(msg); } catch { return fail(1007); }
					onText(c, text);
				}
			}
		});
		socket.on('error', () => {});
		socket.on('close', () => onClose(c));
		/* the http server's sockets allow half-open: a client that hangs up gets no 'close' otherwise */
		socket.on('end', () => { socket.end(); onClose(c); });
		return c;
	}

	/**
	 * @param {http.IncomingMessage} req
	 * @param {import('node:stream').Duplex} socket
	 * @param {Buffer} head
	 */
	function onUpgrade(req, socket, head) {
		const reject = (code, text, extra = '') => {
			stats.rejected++;
			socket.end(`HTTP/1.1 ${code} ${http.STATUS_CODES[code]}\r\nConnection: close\r\n${extra}` +
				`Content-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(text)}\r\n\r\n${text}`);
		};
		socket.on('error', () => {});
		let path;
		try { path = new URL(req.url ?? '/', 'http://x').pathname; } catch { return reject(400, 'bad url'); }
		const m = /^\/ether\/([^/]+)$/.exec(path);
		if (!m) return reject(404, 'no such endpoint');
		let gid;
		try { gid = decodeURIComponent(m[1]); } catch { return reject(400, 'bad grid id'); }
		if (!GRID_RE.test(gid)) return reject(400, 'bad grid id');
		if (req.method !== 'GET') return reject(405, 'GET only');
		if (String(req.headers.upgrade).toLowerCase() !== 'websocket') return reject(400, 'not a websocket upgrade');
		if (req.headers['sec-websocket-version'] !== '13') return reject(426, 'websocket version 13 only', 'Sec-WebSocket-Version: 13\r\n');
		const key = req.headers['sec-websocket-key'];
		if (typeof key !== 'string' || Buffer.from(key, 'base64').length !== 16) return reject(400, 'bad Sec-WebSocket-Key');
		const addr = req.socket.remoteAddress ?? '?';
		const g = getGrid(gid);
		if (g.conns.size >= o.maxSocketsPerGrid) return reject(503, 'grid full');
		if ((perAddr.get(addr) ?? 0) >= o.maxSocketsPerAddr) return reject(503, 'too many connections from this address');
		const acceptKey = createHash('sha1').update(key + WS_GUID).digest('base64');
		socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
			`Sec-WebSocket-Accept: ${acceptKey}\r\n\r\n`);
		/** @type {any} */ (socket).setNoDelay?.(true);
		stats.upgrades++;
		perAddr.set(addr, (perAddr.get(addr) ?? 0) + 1);
		const c = accept(socket, head, g, addr);
		g.conns.add(c);
		allConns.add(c);
		o.log(`grid ${gid}: ${c.id} joined from ${addr} (${g.conns.size})`);
		publishPeers(g);
	}

	// ---- static files and API ----

	const mounts = [['/host/', join(root, 'host')], ['/build/', join(root, 'build')], ['/', join(root, 'web')]];

	/**
	 * Map a URL path to a file inside a mount, or null. No dotfiles, no
	 * '..', no backslashes, drive letters, NULs or Windows device names.
	 * @param {string} p decoded path
	 */
	function lookup(p) {
		if (p === '/join') p = '/join.html';
		for (const [prefix, base] of mounts) {
			if (!p.startsWith(prefix)) continue;
			const segs = p.slice(prefix.length).split('/');
			for (const s of segs) {
				if (s.startsWith('.') || /[\\:\0]/.test(s) || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(s)) return null;
			}
			let file = join(base, ...segs.filter((s) => s !== ''));
			const rel = relative(base, file);
			if (rel.startsWith('..') || isAbsolute(rel)) return null;
			let st;
			try { st = statSync(file); } catch { return null; }
			if (st.isDirectory()) {
				file = join(file, 'index.html');
				try { st = statSync(file); } catch { return null; }
			}
			if (!st.isFile()) return null;
			try {
				const real = realpathSync(file), rb = realpathSync(base);
				if (real !== rb && !real.startsWith(rb + sep)) return null;
			} catch { return null; }
			return { file, st };
		}
		return null;
	}

	/** @param {http.ServerResponse} res @param {number} code @param {string} text */
	function plain(res, code, text, head = false) {
		res.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': Buffer.byteLength(text), 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' });
		res.end(head ? undefined : text);
	}

	/** @param {http.IncomingMessage} req @param {http.ServerResponse} res */
	function onRequest(req, res) {
		const head = req.method === 'HEAD';
		if (req.method !== 'GET' && !head) {
			res.setHeader('Allow', 'GET, HEAD');
			return plain(res, 405, 'method not allowed\n');
		}
		let p;
		try { p = decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname); } catch { return plain(res, 400, 'bad url\n', head); }

		// the join page's relative URLs break under /join/: send it to /join (the fragment stays with the browser)
		if (p === '/join/') {
			const q = new URL(req.url ?? '/', 'http://x').search;
			res.writeHead(301, { Location: '/join' + q, 'Content-Length': 0, 'Cache-Control': 'no-cache' });
			return res.end();
		}
		const api = /^\/api\/grid\/([^/]+)$/.exec(p);
		if (api) {
			if (!GRID_RE.test(api[1])) return plain(res, 400, 'bad grid id\n', head);
			const g = grids.get(api[1]);
			const body = JSON.stringify({ grid: api[1], peers: g ? peersOf(g) : [] });
			res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store' });
			return res.end(head ? undefined : body);
		}
		if (p.startsWith('/ether/')) return plain(res, 426, 'WebSocket endpoint\n', head);

		const hit = lookup(p);
		if (!hit) {
			if (p === '/join' || p === '/join/' || p === '/join.html')
				return plain(res, 404, 'The join page is not built yet (web/join.html is missing).\n', head);
			return plain(res, 404, 'not found\n', head);
		}
		serveFile(req, res, p, hit, head, 0).catch(() => res.destroy());
	}

	// ---- encodings: each file version compressed once ----

	/**
	 * @typedef {object} Encodings  the encodings of one version of one file
	 * @property {string} ver       versionOf its stat
	 * @property {number} size
	 * @property {Promise<Buffer> | null} data  its bytes, read once for the passes running at the same time
	 * @property {number} users      passes using data; the bytes are let go when none is left
	 * @property {Promise<Buffer | null> | null} gzip
	 * @property {Promise<Buffer | null> | null} br       the fast pass (big files), or the only one
	 * @property {number} brLen     its length once done and kept
	 * @property {Buffer | null} brBest   the best pass, once done
	 * @property {number} bytes     encoded bytes kept (counted against maxCache)
	 * @property {Promise<void> | null} best  the best pass, once queued
	 * @property {boolean} small     one brotli pass at the best quality
	 */
	/** least recently used first */
	/** @type {Map<string, Encodings>} */
	const encs = new Map();
	/** bytes of encoded bodies kept in encs */
	let encBytes = 0;
	/** best brotli passes run one at a time, behind each other */
	let bestChain = Promise.resolve();
	const STALE = new Error('the file changed while it was read');

	/** @param {string} file  drop the file's encodings */
	function forget(file) {
		const e = encs.get(file);
		if (!e) return;
		encs.delete(file);
		encBytes -= e.bytes;
		stats.encodedBytes = encBytes;
	}

	/**
	 * A pass of `e` kept `delta` more bytes: count them, and drop the least
	 * recently used files' encodings while the total is over maxCache.
	 * @param {string} file @param {Encodings} e @param {number} delta
	 */
	function account(file, e, delta) {
		if (encs.get(file) !== e) return;
		e.bytes += delta;
		encBytes += delta;
		for (const [f, x] of encs) {
			if (encBytes <= o.maxCache) break;
			if (x === e) continue;
			forget(f);
		}
		stats.encodedBytes = encBytes;
	}

	/**
	 * @param {string} file @param {import('node:fs').Stats} st @param {boolean} [content] a content-addressed file
	 * @returns {Encodings}
	 */
	function encodingsOf(file, st, content = false) {
		const ver = versionOf(st);
		let e = encs.get(file);
		if (!e || e.ver !== ver) {
			forget(file);
			e = { ver, size: st.size, data: null, users: 0, gzip: null, br: null, brLen: 0, brBest: null, best: null, bytes: 0,
				small: st.size < (content ? SMALLCONTENT : BIGFILE) };
		} else encs.delete(file);
		encs.set(file, e);	/* the most recently used */
		return e;
	}

	/** The file's bytes, once per version; rejects with STALE when the file is not that version any more. @param {string} file @param {Encodings} e */
	function source(file, e) {
		return (e.data ??= readFile(file).then(async (b) => {
			const st = await stat(file);
			if (b.length !== e.size || versionOf(st) !== e.ver) throw STALE;
			return b;
		}));
	}

	/**
	 * Run one pass on the file's bytes: they are read at most once for the
	 * passes that overlap and let go when the last of them ends (a 22 MiB
	 * root tar is not kept for a gzip asked for later; it is read again).
	 * @template T @param {string} file @param {Encodings} e @param {(b: Buffer) => Promise<T>} fn @returns {Promise<T>}
	 */
	function withSource(file, e, fn) {
		e.users++;
		return source(file, e).then(fn).finally(() => { if (--e.users === 0) e.data = null; });
	}

	/*
	 * zlib's callback forms run on the thread pool, a chunk at a time, so
	 * the event loop (and the ether switch on it) goes on meanwhile.
	 */
	/** @param {Buffer} b @param {number} quality @returns {Promise<Buffer>} */
	const brotli = (b, quality) => new Promise((res, rej) => zlib.brotliCompress(b, {
		params: { [zlib.constants.BROTLI_PARAM_QUALITY]: quality, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: b.length, [zlib.constants.BROTLI_PARAM_LGWIN]: brWindow(b.length) },
	}, (err, z) => (err ? rej(err) : res(z))));
	/** @param {Buffer} b @returns {Promise<Buffer>} */
	const gzip = (b) => new Promise((res, rej) => zlib.gzip(b, { level: 9 }, (err, z) => (err ? rej(err) : res(z))));

	/** @param {string} file @param {Encodings} e @returns {Promise<void>} the best pass done */
	function queueBest(file, e) {
		if (e.small) return Promise.resolve();
		if (e.best) return e.best;
		return (e.best = bestChain = bestChain.then(async () => {
			if (encs.get(file) !== e) return;
			const z = await withSource(file, e, (b) => brotli(b, BR_BEST));
			stats.compressions.brBest++;
			if (encs.get(file) === e && z.length < e.size) {
				e.brBest = z;
				e.br = null;
				const was = e.brLen;
				e.brLen = 0;
				account(file, e, z.length - was);
			}
		}).catch(() => { if (encs.get(file) === e) forget(file); }));
	}

	/**
	 * The body to send in `coding`, with its ETag suffix, or null for the
	 * identity (the encoding is not smaller). Big files: the best brotli
	 * when it is ready, else the fast pass (and the best one is queued).
	 * @param {string} file @param {Encodings} e @param {'br'|'gzip'} coding
	 * @returns {Promise<{ body: Buffer, tag: string } | null>}
	 */
	async function encoded(file, e, coding) {
		if (coding === 'gzip') {
			const z = await (e.gzip ??= withSource(file, e, gzip).then((z) => {
				stats.compressions.gzip++;
				if (z.length >= e.size) return null;
				account(file, e, z.length);
				return z;
			}));
			return z && { body: z, tag: 'gz' };
		}
		if (e.brBest) return { body: e.brBest, tag: 'br' + BR_BEST };
		queueBest(file, e);
		const q = e.small ? BR_BEST : BR_FAST;
		const p = (e.br ??= withSource(file, e, (b) => brotli(b, q)).then((z) => {
			stats.compressions.br++;
			if (z.length >= e.size) return null;
			if (!e.brBest) {
				e.brLen = z.length;
				account(file, e, z.length);
			}
			return z;
		}));
		const z = await p;
		return z && { body: z, tag: 'br' + q };
	}

	/**
	 * Prepare every encoding of the kernels and the site's files now, in the
	 * background, so that the first visitors get the best brotli at once:
	 * the files at the top of each mount, so not the root's contents
	 * (build/rootfiles/, 9,000 files, compressed when asked for).
	 */
	async function precompress() {
		/** @type {string[]} */
		const files = [];
		for (const [, base] of mounts) {
			let names;
			try { names = await readdir(base); } catch { continue; }
			for (const n of names) {
				const dot = n.lastIndexOf('.');
				if (n.startsWith('.') || !COMPRESSIBLE.has(n.slice(dot).toLowerCase())) continue;
				const f = join(base, n);
				try {
					const st = await stat(f);
					if (st.isFile() && st.size <= o.maxCompress) files.push(f);
				} catch { /* gone */ }
			}
		}
		/* every file's quick encodings first, then the best passes (a root tar's takes half a minute) */
		/** @type {Promise<void>[]} */
		const best = [];
		for (const f of files) {
			try {
				const e = encodingsOf(f, await stat(f));
				await encoded(f, e, 'gzip');
				await encoded(f, e, 'br');
				best.push(queueBest(f, e));
			} catch { /* changed or gone: done on demand */ }
		}
		await Promise.all(best);
		o.log(`hub: encodings of ${files.length} files prepared`);
	}

	/**
	 * Serve a file found by lookup.
	 * @param {http.IncomingMessage} req @param {http.ServerResponse} res @param {string} p the URL path
	 * @param {{ file: string, st: import('node:fs').Stats }} hit @param {boolean} head @param {number} attempt
	 */
	async function serveFile(req, res, p, hit, head, attempt) {
		const { file, st } = hit;
		const size = st.size;
		const ver = versionOf(st);
		const content = p.startsWith(CONTENT_PREFIX);
		const base = file.slice(Math.max(file.lastIndexOf('/'), file.lastIndexOf('\\')) + 1);
		const dot = base.lastIndexOf('.');
		const ext = dot < 0 ? '' : base.slice(dot).toLowerCase();
		const compressible = o.compress && (content || COMPRESSIBLE.has(ext)) && size > 0 && size <= o.maxCompress;
		const range = req.headers.range;
		/* a range is a range of the identity: ranges never get an encoded body */
		const coding = compressible && !range ? negotiate(/** @type {string|undefined} */ (req.headers['accept-encoding'])) : 'identity';
		const cache = content ? IMMUTABLE : 'no-cache';
		/** @type {Record<string, string | number>} */
		const h = {
			'Content-Type': MIME[/** @type {keyof MIME} */ (ext)] ?? 'application/octet-stream',
			'Last-Modified': st.mtime.toUTCString(),
			'Cache-Control': cache,
			'X-Content-Type-Options': 'nosniff',
		};
		if (compressible) h['Vary'] = 'Accept-Encoding';
		if (o.crossOriginIsolation) {
			h['Cross-Origin-Opener-Policy'] = 'same-origin';
			h['Cross-Origin-Embedder-Policy'] = 'require-corp';
			h['Cross-Origin-Resource-Policy'] = 'same-origin';
		}
		/* any representation of this version is still good (they decode to the same bytes) */
		const inm = req.headers['if-none-match'];
		const ims = req.headers['if-modified-since'];
		let fresh = false;
		/** @type {string | null} */
		let matched = null;
		if (inm) {
			for (let t of inm.split(',')) {
				t = t.trim();
				if (t.startsWith('W/')) t = t.slice(2);
				if (t === '*' || t === `"${ver}"` || (t.startsWith(`"${ver}-`) && t.endsWith('"'))) { fresh = true; matched = t === '*' ? null : t; break; }
			}
		} else if (ims) {
			const since = Date.parse(ims);
			fresh = Number.isFinite(since) && Math.floor(st.mtimeMs / 1000) * 1000 <= since;
		}
		if (fresh) {
			/** @type {Record<string, string | number>} */
			const h304 = { ETag: matched ?? `"${ver}"`, 'Cache-Control': cache, 'Last-Modified': h['Last-Modified'] };
			if (compressible) h304['Vary'] = 'Accept-Encoding';
			res.writeHead(304, h304);
			return res.end();
		}
		if (coding !== 'identity') {
			let enc;
			try {
				enc = await encoded(file, encodingsOf(file, st, content), coding);
			} catch (err) {
				if (err !== STALE || attempt > 2) throw err;
				/* the file changed under us: serve the version that is there now */
				const again = lookup(p);
				if (!again) return plain(res, 404, 'not found\n', head);
				return serveFile(req, res, p, again, head, attempt + 1);
			}
			if (enc) {
				h['Content-Encoding'] = coding;
				h['ETag'] = `"${ver}-${enc.tag}"`;
				h['Content-Length'] = enc.body.length;
				/* the size the page will receive, for download progress */
				h['X-Decoded-Length'] = size;
				res.writeHead(200, h);
				return res.end(head ? undefined : enc.body);
			}
		}
		const etag = `"${ver}"`;
		h['ETag'] = etag;
		h['Accept-Ranges'] = 'bytes';
		let start = 0, end = size - 1, status = 200;
		const ifRange = req.headers['if-range'];
		if (range && (!ifRange || ifRange === etag)) {
			const r = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
			if (r && (r[1] !== '' || r[2] !== '')) {
				if (r[1] === '') {
					const n = Number(r[2]);
					start = Math.max(0, size - n);
					if (n === 0) start = size;
				} else {
					start = Number(r[1]);
					if (r[2] !== '') end = Math.min(Number(r[2]), size - 1);
				}
				if (start >= size || start > end) {
					res.writeHead(416, { 'Content-Range': `bytes */${size}`, 'Cache-Control': 'no-cache' });
					return res.end();
				}
				status = 206;
				h['Content-Range'] = `bytes ${start}-${end}/${size}`;
			}
		}
		h['Content-Length'] = size === 0 ? 0 : end - start + 1;
		res.writeHead(status, h);
		if (head || size === 0) return res.end();
		const s = createReadStream(file, { start, end });
		s.on('error', () => res.destroy());
		s.pipe(res);
	}

	const server = http.createServer(onRequest);
	server.on('upgrade', onUpgrade);
	server.on('clientError', (_e, socket) => { try { socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); } catch { /* gone */ } });

	/** @type {any} */
	let ticker = null;
	const tick = () => {
		const now = o.now();
		for (const c of [...allConns]) {
			if (now - c.lastSeen > o.pingTimeout) {
				o.log(`grid ${c.grid.id}: ${c.id} timed out`);
				c.destroy();
			} else c.ping();
		}
		for (const [id, g] of grids) {
			if (g.conns.size === 0 && now - g.idleSince >= o.gridIdle) grids.delete(id);
			else for (const [k, e] of g.fdb) if (now - e.seen > o.macAge) g.fdb.delete(k);
		}
	};

	return {
		server,
		grids,
		stats,
		options: o,
		/** Prepare the encodings of the kernels and the site's files (what precompress does at listen). */
		precompress,
		/** Run the ping/ageing timer now (tests). */
		tick,
		/**
		 * @param {number} [port] @param {string} [host]
		 * @returns {Promise<{ port: number, host: string }>}
		 */
		async listen(port = o.port, host = o.host) {
			const bad = o.badPorts ?? BAD_PORTS;
			if (port !== 0 && bad.has(port))
				(o.warn ?? console.warn)(`hub: port ${port} is on the browsers' blocked-port list; pages will not load from it`);
			const once = (p) => new Promise((res, rej) => {
				server.once('error', rej);
				server.listen(p, host, () => {
					server.off('error', rej);
					res(/** @type {import('node:net').AddressInfo} */ (server.address()).port);
				});
			});
			let got = await once(port);
			/* an OS-chosen port that browsers and fetch() refuse: pick again */
			for (let i = 0; port === 0 && bad.has(got) && i < 50; i++) {
				await new Promise((res) => server.close(() => res(undefined)));
				got = await once(0);
			}
			if (!ticker) {
				ticker = setInterval(tick, o.pingInterval);
				ticker.unref?.();
				if (o.precompress) precompress().catch(() => {});
			}
			return { port: got, host };
		},
		/** URLs the site is reachable at (loopback and each LAN IPv4 when bound to all addresses). */
		urls() {
			const a = /** @type {import('node:net').AddressInfo | null} */ (server.address());
			if (!a) return [];
			const port = a.port;
			if (a.address !== '0.0.0.0' && a.address !== '::') return [`http://${a.family === 'IPv6' ? `[${a.address}]` : a.address}:${port}/`];
			const out = [`http://localhost:${port}/`];
			for (const list of Object.values(networkInterfaces())) for (const i of list ?? [])
				if (i.family === 'IPv4' && !i.internal) out.push(`http://${i.address}:${port}/`);
			return out;
		},
		/** Close every socket and stop listening. */
		close() {
			if (ticker) clearInterval(ticker);
			ticker = null;
			for (const c of [...allConns]) { c.close(1001); c.destroy(); }
			return new Promise((res) => {
				server.close(() => res(undefined));
				server.closeAllConnections?.();
			});
		},
	};
}

function randomHex() {
	const b = new Uint8Array(6);
	crypto.getRandomValues(b);
	return Buffer.from(b).toString('hex');
}

/** @param {string[]} argv */
async function main(argv) {
	const opts = { port: 8080, host: '0.0.0.0', root: '.', qr: false };
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		const val = () => {
			if (i + 1 >= argv.length) throw new Error(`${a} needs a value`);
			return argv[++i];
		};
		if (a === '--port') opts.port = Number(val());
		else if (a === '--host') opts.host = val();
		else if (a === '--root') opts.root = val();
		else if (a === '--qr') opts.qr = true;
		else throw new Error(`usage: node server/hub.mjs [--port 8080] [--host 0.0.0.0] [--root .] [--qr]`);
	}
	const hub = createHub({ root: opts.root, precompress: true, log: (m) => process.stdout.write(m + '\n') });
	await hub.listen(opts.port, opts.host);
	const root = resolve(opts.root);
	process.stdout.write(`9back hub: serving ${root}\n`);
	if (!existsSync(join(root, 'web'))) process.stdout.write(`  (no ${join(root, 'web')} yet: only /host/, /build/ and the API work)\n`);
	const urls = hub.urls();
	for (const u of urls) process.stdout.write(`  ${u}\n`);
	if (opts.qr) {
		/* prefer a private LAN address (192.168/16, 10/8, 172.16/12) over VPN or other ones */
		const rank = (u) => (/\/\/192\.168\./.test(u) ? 0 : /\/\/10\./.test(u) ? 1 : /\/\/172\.(1[6-9]|2\d|3[01])\./.test(u) ? 2 : u.includes('localhost') ? 9 : 5);
		const lan = [...urls].sort((a, b) => rank(a) - rank(b))[0];
		process.stdout.write(`\n${lan}\n` + qrToTerminal(encodeQR(lan, { ecl: 'M' }), { border: 2 }));
	}
	/*
	 * Shut down on any of the usual signals; give open sockets a moment,
	 * then exit regardless; a second signal exits at once. On Windows a
	 * console Ctrl-C/Ctrl-Break arrives as SIGINT/SIGBREAK; MSYS tools
	 * (Git Bash `timeout -s INT`, `kill -INT`) cannot deliver signals to
	 * native processes at all, so in an interactive terminal the hub also
	 * reads its own keyboard: Ctrl-C, Ctrl-D or q quits.
	 */
	let stopping = false;
	const stop = (why) => {
		if (stopping) process.exit(130);
		stopping = true;
		process.stdout.write(`hub: ${why}, shutting down\n`);
		if (process.stdin.isTTY) { try { process.stdin.setRawMode(false); } catch { /* not a tty any more */ } }
		setTimeout(() => process.exit(0), 1500).unref();
		hub.close().then(() => process.exit(0));
	};
	for (const sig of ['SIGINT', 'SIGTERM', 'SIGBREAK', 'SIGHUP']) process.on(sig, () => stop(sig));
	if (process.stdin.isTTY) {
		process.stdin.setRawMode(true);
		process.stdin.on('data', (d) => { if (d.includes(3) || d.includes(4) || d.includes(0x71)) stop('quit key'); });
		process.stdout.write('  (Ctrl-C or q to stop)\n');
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	main(process.argv.slice(2)).catch((e) => {
		process.stderr.write(`hub: ${e.message}\n`);
		process.exit(1);
	});
}
