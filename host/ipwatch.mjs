// SPDX-License-Identifier: MIT
/**
 * Learn a node's IPv4 address from its own ethernet frames, without the
 * kernel's help: the source address of the ARP packets and IPv4 packets
 * it sends (its ARP announcements and requests, anything it says once
 * configured; 0.0.0.0, the DHCP client's source, is ignored), or the
 * address a DHCP ACK sent to its MAC gives it. The node worker puts it in
 * the hello it shows the grid.
 *
 * No Node-only APIs.
 *
 * @module ipwatch
 */

const ARP = 0x0806, IPV4 = 0x0800;

/** @param {Uint8Array} f @param {number} o */
const ip4 = (f, o) => `${f[o]}.${f[o + 1]}.${f[o + 2]}.${f[o + 3]}`;
/** @param {Uint8Array} a @param {Uint8Array} b @param {number} o */
const sameMac = (a, b, o) => a[0] === b[o] && a[1] === b[o + 1] && a[2] === b[o + 2] && a[3] === b[o + 3] && a[4] === b[o + 4] && a[5] === b[o + 5];
const unusable = (ip) => ip === '0.0.0.0' || ip === '255.255.255.255' || ip.startsWith('127.') || /^(22[4-9]|23\d)\./.test(ip);

/**
 * The address a frame says `mac` has, or null.
 * @param {Uint8Array} f  an ethernet frame
 * @param {Uint8Array} mac  the node's MAC
 * @param {boolean} out  sent by the node (else received)
 * @returns {string|null}
 */
export function addressIn(f, mac, out) {
	if (f.length < 14) return null;
	const type = (f[12] << 8) | f[13];
	if (out) {
		if (!sameMac(mac, f, 6)) return null;
		if (type === ARP && f.length >= 42 && f[14] === 0 && f[15] === 1 && f[16] === 8 && f[17] === 0) {
			const spa = ip4(f, 28);
			return unusable(spa) ? null : spa;
		}
		if (type === IPV4 && f.length >= 34 && (f[14] >> 4) === 4) {
			const src = ip4(f, 26);
			return unusable(src) ? null : src;
		}
		return null;
	}
	// a DHCP ACK (UDP 67 -> 68, op 2, message type 5) for this MAC
	if (type !== IPV4 || f.length < 14 + 20 + 8 + 240 || (f[14] >> 4) !== 4) return null;
	const ihl = (f[14] & 15) * 4;
	const u = 14 + ihl;
	if (f[14 + 9] !== 17 || f.length < u + 8 + 240) return null;
	if (((f[u] << 8) | f[u + 1]) !== 67 || ((f[u + 2] << 8) | f[u + 3]) !== 68) return null;
	const b = u + 8;
	if (f[b] !== 2 || !sameMac(mac, f, b + 28)) return null;
	if (f[b + 236] !== 99 || f[b + 237] !== 130 || f[b + 238] !== 83 || f[b + 239] !== 99) return null;
	let ack = false;
	for (let o = b + 240; o < f.length;) {
		const code = f[o];
		if (code === 255) break;
		if (code === 0) { o++; continue; }
		const len = f[o + 1];
		if (code === 53 && len >= 1) ack = f[o + 2] === 5;
		o += 2 + len;
	}
	if (!ack) return null;
	const yi = ip4(f, b + 16);
	return unusable(yi) ? null : yi;
}

/**
 * Watch a port's traffic (its send() and onframe) for the node's own
 * address; call onip(ip) whenever it changes. Wrap the port before the
 * kernel takes it.
 * @param {{ mac: Uint8Array, send: (f: Uint8Array) => boolean, onframe: ((f: Uint8Array) => void) | null }} port
 * @param {(ip: string) => void} onip
 * @returns {{ readonly ip: string|null }}
 */
export function watchAddress(port, onip) {
	let ip = null;
	const saw = (a) => {
		if (a && a !== ip) {
			ip = a;
			onip(a);
		}
	};
	const send = port.send.bind(port);
	port.send = (f) => {
		saw(addressIn(f, port.mac, true));
		return send(f);
	};
	/* frames in: host/ether.mjs ports hand them to _deliver, which calls onframe */
	const p = /** @type {any} */ (port);
	if (typeof p._deliver === 'function') {
		const deliver = p._deliver.bind(p);
		p._deliver = (f) => {
			saw(addressIn(f, port.mac, false));
			deliver(f);
		};
	}
	return { get ip() { return ip; } };
}
