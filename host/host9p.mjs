// SPDX-License-Identifier: MIT
/**
 * Host side of the kernel's host device `#Z` (AGENTS.md "Host
 * interface": host_9p_open/write/read/close, IRQ bit 1, and
 * host_nvram_size/read/write). Used by host/kernel.mjs for
 * `boot({ fs, nvram })`.
 *
 * `fs` is an `Fs9p` (host/fs9p.mjs) or anything with
 * `connection() -> { request(Uint8Array) -> Uint8Array | Promise<Uint8Array|null> }`.
 * A reply returned at once is queued before host_9p_write returns; a
 * promised one is queued when it settles (then IRQ bit 1 is raised);
 * `null` means the request is never answered (flushed). The T-message
 * is copied out of kernel memory once; the reply is copied in once.
 *
 * @module host9p
 */

/**
 * @typedef {object} FsConnection
 * @property {(t: Uint8Array) => Uint8Array | null | Promise<Uint8Array | null>} request
 * @property {() => void} [close]
 *
 * @typedef {object} FsServer
 * @property {() => FsConnection} connection
 */

const Rerror = 107;
const utf8 = new TextEncoder();

/**
 * An Rerror for the tag of `t` (for a server that threw instead of answering).
 * @param {Uint8Array} t @param {unknown} e
 */
function rerror(t, e) {
	const s = utf8.encode(String((e && /** @type {any} */ (e).message) || e || 'host file server failed').slice(0, 256));
	const n = 7 + 2 + s.length;
	const b = new Uint8Array(n);
	b[0] = n; b[1] = n >>> 8; b[2] = 0; b[3] = 0;
	b[4] = Rerror;
	b[5] = t[5]; b[6] = t[6];
	b[7] = s.length; b[8] = s.length >>> 8;
	b.set(s, 9);
	return b;
}

/**
 * The `9back` imports for `#Z`.
 * @param {FsServer | null | undefined} fs
 * @param {object} env
 * @param {Uint8Array} [env.nvram]  #Z/nvram's contents, changed in place by writes
 * @param {() => Uint8Array} env.mem  current view of kernel memory
 * @param {() => void} env.raise  set IRQ bit 1 and wake the kernel
 * @param {(msg: string) => void} [env.warn]
 */
export function host9pImports(fs, env) {
	/** @type {Map<number, { conn: FsConnection, q: Uint8Array[], off: number }>} */
	const conns = new Map();
	let next = 0;
	const warn = env.warn ?? ((m) => console.warn(m));

	/**
	 * @param {number} id
	 * @param {{ conn: FsConnection, q: Uint8Array[], off: number }} c
	 * @param {unknown} r
	 * @param {Uint8Array} t
	 * @param {boolean} async
	 */
	function queue(id, c, r, t, async) {
		if (conns.get(id) !== c) return;	/* closed meanwhile */
		if (r === null || r === undefined) return;
		if (!(r instanceof Uint8Array)) r = rerror(t, 'host file server returned a non-Uint8Array reply');
		c.q.push(/** @type {Uint8Array} */ (r));
		if (async) env.raise();
	}

	return {
		host_9p_open() {
			if (!fs) return -1;
			let conn;
			try {
				conn = fs.connection();
			} catch (e) {
				warn(`host9p: connection(): ${e && /** @type {any} */ (e).message || e}`);
				return -1;
			}
			const id = next++;
			conns.set(id, { conn, q: [], off: 0 });
			return id;
		},
		/** @param {number} id @param {number} p @param {number} n */
		host_9p_write(id, p, n) {
			const c = conns.get(id);
			if (!c) return -1;
			p >>>= 0;
			const t = env.mem().slice(p, p + (n >>> 0));
			let r;
			try {
				r = c.conn.request(t);
			} catch (e) {
				r = rerror(t, e);
			}
			if (r && typeof (/** @type {any} */ (r).then) === 'function') {
				/** @type {Promise<Uint8Array|null>} */ (r).then(
					(x) => queue(id, c, x, t, true),
					(e) => queue(id, c, rerror(t, e), t, true));
			} else
				queue(id, c, r, t, false);
			return 0;
		},
		/** @param {number} id @param {number} p @param {number} n */
		host_9p_read(id, p, n) {
			const c = conns.get(id);
			if (!c) return -1;
			if (c.q.length === 0) return 0;
			const b = c.q[0];
			const k = Math.min(n >>> 0, b.length - c.off);
			env.mem().set(c.off === 0 && k === b.length ? b : b.subarray(c.off, c.off + k), p >>> 0);
			c.off += k;
			if (c.off === b.length) {
				c.q.shift();
				c.off = 0;
			}
			return k;
		},
		host_nvram_size() {
			return env.nvram ? env.nvram.length : -1;
		},
		/** @param {number} off @param {number} p @param {number} n */
		host_nvram_read(off, p, n) {
			const nv = env.nvram;
			if (!nv) return -1;
			if (!(off >= 0) || off >= nv.length) return 0;
			const k = Math.min(n >>> 0, nv.length - off);
			env.mem().set(nv.subarray(off, off + k), p >>> 0);
			return k;
		},
		/** @param {number} off @param {number} p @param {number} n */
		host_nvram_write(off, p, n) {
			const nv = env.nvram;
			if (!nv) return -1;
			if (!(off >= 0) || off >= nv.length) return 0;
			const k = Math.min(n >>> 0, nv.length - off);
			nv.set(env.mem().subarray(p >>> 0, (p >>> 0) + k), off);
			return k;
		},
		/** @param {number} id */
		host_9p_close(id) {
			const c = conns.get(id);
			if (!c) return;
			conns.delete(id);
			if (typeof c.conn.close === 'function') {
				try { c.conn.close(); } catch {}
			}
		},
	};
}
