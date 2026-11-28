// SPDX-License-Identifier: MIT
/**
 * A raw RFC 6455 client over node:net for hub tests: it can send what a
 * browser never would (unmasked, fragmented, oversized frames) and can
 * refuse to answer pings.
 */
import net from 'node:net';
import { randomBytes, createHash } from 'node:crypto';

/**
 * @param {number} port
 * @param {string} path
 * @param {{ autoPong?: boolean, headers?: Record<string, string> }} [opts]
 */
export function rawConnect(port, path, opts = {}) {
	return new Promise((resolve, reject) => {
		const sock = net.connect(port, '127.0.0.1');
		const key = randomBytes(16).toString('base64');
		let buf = Buffer.alloc(0), upgraded = false;
		/** @type {{ op: number, fin: boolean, payload: Buffer }[]} */
		const frames = [];
		const waiters = [];
		let closed = false;
		const client = {
			sock, frames,
			get closed() { return closed; },
			/** @param {number} op @param {Uint8Array} payload */
			send(op, payload, { fin = true, mask = true, len64 = false, lenOverride } = {}) {
				const n = payload.length;
				const parts = [];
				const b0 = (fin ? 0x80 : 0) | op;
				const m = mask ? 0x80 : 0;
				const L = lenOverride ?? n;
				if (len64 || L > 65535) {
					const h = Buffer.alloc(10);
					h[0] = b0; h[1] = m | 127;
					h.writeBigUInt64BE(BigInt(L), 2);
					parts.push(h);
				} else if (L >= 126) {
					parts.push(Buffer.from([b0, m | 126, L >> 8, L & 255]));
				} else parts.push(Buffer.from([b0, m | L]));
				if (mask) {
					const k = randomBytes(4);
					const p = Buffer.from(payload);
					for (let i = 0; i < p.length; i++) p[i] ^= k[i & 3];
					parts.push(k, p);
				} else parts.push(Buffer.from(payload));
				sock.write(Buffer.concat(parts));
			},
			/** Resolve with the first frame (already received or later) matching pred. */
			waitFrame(pred, ms = 10000) {
				const i = frames.findIndex(pred);
				if (i >= 0) return Promise.resolve(frames.splice(i, 1)[0]);
				return new Promise((res, rej) => {
					const t = setTimeout(() => rej(new Error('waitFrame timed out')), ms);
					waiters.push({ pred, res: (f) => { clearTimeout(t); res(f); } });
				});
			},
			whenClosed: /** @type {Promise<void>} */ (new Promise((res) => sock.on('close', () => { closed = true; res(); }))),
			end() { sock.destroy(); },
		};
		sock.on('error', () => {});
		sock.on('data', (chunk) => {
			buf = Buffer.concat([buf, chunk]);
			if (!upgraded) {
				const e = buf.indexOf('\r\n\r\n');
				if (e < 0) return;
				const head = buf.subarray(0, e).toString();
				buf = buf.subarray(e + 4);
				if (!head.startsWith('HTTP/1.1 101')) { reject(Object.assign(new Error(head.split('\r\n')[0]), { head })); sock.destroy(); return; }
				const want = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
				if (!head.includes(`Sec-WebSocket-Accept: ${want}`)) { reject(new Error('bad accept')); return; }
				upgraded = true;
				resolve(client);
			}
			while (buf.length >= 2) {
				let len = buf[1] & 127, off = 2;
				if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
				else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
				if (buf.length < off + len) return;
				const f = { op: buf[0] & 15, fin: !!(buf[0] & 0x80), payload: Buffer.from(buf.subarray(off, off + len)) };
				buf = buf.subarray(off + len);
				if (f.op === 9 && opts.autoPong !== false) client.send(10, f.payload);
				const w = waiters.findIndex((x) => x.pred(f));
				if (w >= 0) waiters.splice(w, 1)[0].res(f);
				else frames.push(f);
			}
		});
		const extra = Object.entries(opts.headers ?? {}).map(([k, v]) => `${k}: ${v}\r\n`).join('');
		sock.write(`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
			`Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n${extra}\r\n`);
		sock.on('close', () => { if (!upgraded) reject(new Error('closed before upgrade')); });
	});
}

/** Close code of a close frame. @param {{ payload: Buffer }} f */
export const closeCode = (f) => (f.payload.length >= 2 ? f.payload.readUInt16BE(0) : 1005);
