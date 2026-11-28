// SPDX-License-Identifier: MIT
/**
 * The grid's first node, on the host side: the files its root tree needs
 * that depend on this grid (AGENTS.md "Grid and join"). Everything static
 * (the network, the services) is in the root image (root/ overlay); the
 * host writes, before the first node boots and as nodes come and go:
 *
 * - `/adm/keys`: the auth server's key database, from the join key
 *   (host/authkeys.mjs gridSecrets: user glenda, authdom 9back), read by
 *   `auth/keyfs` with the machine key from the first node's nvram;
 * - `/lib/ndb/grid`: one `sys=` entry per node, by MAC, with a fixed
 *   address: 10.9.0.1 for the first node, 10.9.0.10 up for the others in
 *   the order they appear; cpurc configures the first node from its entry
 *   (`ip/ipconfig -N`), dhcpd hands the others theirs, and ndb/cs on every
 *   node resolves the names (the file is in the shared root);
 * - `/cfg/<first node>/cpustart`: start ip/dhcpd.
 *
 * No Node-only APIs (the browser's node worker uses it too).
 *
 * @module grid
 */

import { gridSecrets } from './authkeys.mjs';
import { AUTHDOM } from './rootimage.mjs';

export const NET = '10.9.0';
export const FIRST = `${NET}.1`;
/** addresses for joining nodes: static ones from /lib/ndb/grid, then dhcpd's pool */
export const STATIC0 = 10, POOL0 = 100, POOLN = 100;

const utf8 = new TextEncoder();

/** @param {Uint8Array|string} mac */
export function macHex(mac) {
	if (typeof mac === 'string') return mac.replace(/:/g, '').toLowerCase();
	return Array.from(mac, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** A Plan 9 sysname that ndb and cs accept. @param {string} s */
const okName = (s) => typeof s === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,26}$/.test(s);

/**
 * The first node's grid files.
 * @param {import('./rootfs.mjs').Tree} tree  the grid's root tree
 * @param {{ name: string, mac: Uint8Array|string, key: string, authdom?: string }} o
 */
export function firstNode(tree, o) {
	if (!okName(o.name)) throw new TypeError('firstNode: bad sysname');
	const authdom = o.authdom ?? AUTHDOM;
	const g = gridSecrets(o.key, { authdom });
	tree.writeFile('/adm/keys', g.keysFile(), { mode: 0o600, uid: 'glenda', gid: 'glenda' });
	tree.mkdir(`/cfg/${o.name}`, { mode: 0o775, uid: 'sys', gid: 'sys' });
	tree.writeFile(`/cfg/${o.name}/cpustart`, utf8.encode(
		'#!/bin/rc\n' +
		'# 9back (written by the host): the grid\'s DHCP server; addresses come\n' +
		'# from /lib/ndb/grid by MAC, else from the pool\n' +
		`ip/dhcpd ${NET}.${POOL0} ${POOLN}\n` +
		'# the root on 9fs (tcp564) for nodes booting with nobootprompt=tcp:\n' +
		'# no authentication, no encryption, served as none; only when the\n' +
		'# boot configuration says fstcp=1 (debugging)\n' +
		"if(~ $fstcp 1)\n\taux/listen1 'tcp!*!564' /bin/auth/none /bin/exportfs -r /root &\n"), { mode: 0o775, uid: 'sys', gid: 'sys' });
	/** mac hex -> { name, ip } */
	const nodes = new Map([[macHex(o.mac), { name: o.name, ip: FIRST }]]);
	let next = STATIC0;
	let last = '';
	const write = () => {
		let s = '# 9back: written by the first node\'s host, one entry per node (by MAC)\n';
		for (const [mac, n] of nodes) s += `sys=${n.name} dom=${n.name}.${authdom} ether=${mac} ip=${n.ip}\n`;
		if (s === last) return false;
		last = s;
		tree.writeFile('/lib/ndb/grid', utf8.encode(s), { mode: 0o664, uid: 'sys', gid: 'sys' });
		return true;
	};
	write();
	return {
		/**
		 * Add the nodes of a peers list (port.peers: { mac, name }); a node
		 * keeps its address for as long as the tab lives. Returns whether
		 * the file changed.
		 * @param {Array<{ mac: string, name?: string }>} peers
		 */
		update(peers) {
			const used = new Set([...nodes.values()].map((n) => n.name));
			for (const p of peers) {
				const mac = macHex(p.mac ?? '');
				if (!/^[0-9a-f]{12}$/.test(mac) || nodes.has(mac)) continue;
				if (!okName(p.name) || used.has(p.name)) continue;
				if (next >= POOL0) break;
				nodes.set(mac, { name: /** @type {string} */ (p.name), ip: `${NET}.${next++}` });
				used.add(/** @type {string} */ (p.name));
			}
			return write();
		},
		/** name -> address of every node known */
		get nodes() { return new Map([...nodes.values()].map((n) => [n.name, n.ip])); },
	};
}
