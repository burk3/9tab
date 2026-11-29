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
 * - `/cfg/<first node>/cpustart`: start ip/dhcpd with the grid's pool;
 * - `/lib/ndb/grid`: one `sys=` entry per node. The first node's is static
 *   (`ether=` and 10.9.0.1; cpurc configures it with `ip/ipconfig -N`).
 *   Every other node's address is the one dhcpd handed it, read from
 *   dhcpd's own lease records (`/lib/ndb/dhcp/<ip>`: the lease's end, then
 *   the client id, `id01<mac>` from 9front's ipconfig), so a joiner needs
 *   no hello before its DHCP and dhcpd stays the only allocator: the
 *   entries carry no `ether=`, which would make them static bindings that
 *   dhcpd does not reconcile with its pool. A node is listed while it is
 *   in the peers list (a kernel reboot keeps its port, MAC and, from
 *   dhcpd's binding by client id, its address); one that leaves is
 *   dropped. Every entry ends `role=first`, `role=cpu` or `role=term`
 *   (from the peers list; ndb/cs, dhcpd and ipconfig ignore it): the
 *   grid program (sys/src/cmd/grid.c) shows it. Names: `names()` below. ndb/cs on every node sees a new file
 *   by itself (libndb re-opens a database file whose qid changed before
 *   each search), so nothing writes `refresh` to /net/cs.
 *
 * No Node-only APIs (the browser's node worker uses it too).
 *
 * @module grid
 */

import { gridSecrets } from './authkeys.mjs';
import { AUTHDOM } from './rootimage.mjs';

export const NET = '10.9.0';
export const FIRST = `${NET}.1`;
/** dhcpd's pool for joining nodes */
export const POOL0 = 100, POOLN = 100;
/** dhcpd's lease records (dhcpd(8)), one file per pool address */
export const BINDDIR = '/lib/ndb/dhcp';

const utf8 = new TextEncoder();
const text = new TextDecoder();

/** @param {Uint8Array|string} mac */
export function macHex(mac) {
	if (typeof mac === 'string') return mac.replace(/:/g, '').toLowerCase();
	return Array.from(mac, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** A Plan 9 sysname that ndb and cs accept. @param {any} s */
export const okName = (s) => typeof s === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,26}$/.test(s);

/** @param {string} ip */
const ipNum = (ip) => ip.split('.').reduce((a, x) => a * 256 + Number(x), 0);
/** an address dhcpd can give a joiner: on the grid's net, not the first node's */
const okIp = (ip) => typeof ip === 'string' && ip.startsWith(NET + '.') && /^\d+$/.test(ip.slice(NET.length + 1))
	&& Number(ip.slice(NET.length + 1)) > 1 && Number(ip.slice(NET.length + 1)) < 255;

/**
 * Who is called what in the grid's ndb. `peers` in the order of the peers
 * list (by `since`: who came first). The first node always has its own
 * name. Any other node with a valid name has it unless a node before it in
 * the list (or the first node) has it already; then it is listed as its
 * alias, `<name>-<last 4 hex digits of its MAC>` (6, then 12 if that is
 * taken too). A node without a valid name is not listed. Both the first
 * node's host (which writes the file) and a joiner's host (which tells its
 * console) compute this from the same list.
 * @param {Array<{ mac?: string, name?: string }>} peers
 * @param {{ mac: Uint8Array|string, name: string }} first
 * @returns {Map<string, string>}  mac hex -> name
 */
export function names(peers, first) {
	const fm = macHex(first.mac);
	/** @type {Map<string, string>} */
	const out = new Map([[fm, first.name]]);
	const used = new Set([first.name]);
	const later = [];
	for (const p of peers) {
		const mac = macHex(p.mac ?? '');
		if (!/^[0-9a-f]{12}$/.test(mac) || out.has(mac) || !okName(p.name)) continue;
		const n = /** @type {string} */ (p.name);
		if (used.has(n)) later.push([mac, n]);
		else {
			out.set(mac, n);
			used.add(n);
		}
	}
	/* aliases after every node that has its own name, so none takes one */
	for (const [mac, n] of later) {
		if (out.has(mac)) continue;
		for (const k of [4, 6, 12]) {
			const a = `${n.slice(0, 26 - k)}-${mac.slice(12 - k)}`;
			if (!used.has(a)) {
				out.set(mac, a);
				used.add(a);
				break;
			}
		}
	}
	return out;
}

/**
 * dhcpd's lease records in a tree: mac hex -> { ip, lease }, the latest
 * lease of each client (a client has one binding as dhcpd keeps them; if
 * there are more, the one with the latest end). Records that are not an
 * ethernet client's (a declined address, a non-ether id) are skipped.
 * @param {import('./rootfs.mjs').Tree} tree
 */
export function leases(tree) {
	/** @type {Map<string, { ip: string, lease: number }>} */
	const out = new Map();
	let files;
	try {
		files = tree.list(BINDDIR);
	} catch {
		return out;
	}
	for (const ip of files) {
		if (!okIp(ip)) continue;
		let b;
		try {
			b = tree.readFile(`${BINDDIR}/${ip}`);
		} catch {
			continue;
		}
		if (!(b instanceof Uint8Array)) continue;
		const [t, id] = text.decode(b).split('\n');
		const m = /^(?:id01|hwa01_)([0-9a-f]{12})$/.exec(id ?? '');
		const lease = Number(t);
		if (!m || !Number.isFinite(lease)) continue;
		const old = out.get(m[1]);
		if (!old || lease > old.lease) out.set(m[1], { ip, lease });
	}
	return out;
}

/**
 * The files `firstNode` writes at every boot (from the join key, the name
 * and the peers): a persistent tree (host/rootstate.mjs) does not save them.
 * @param {string} name  the first node's
 * @returns {(path: string) => boolean}
 */
export const hostFiles = (name) => {
	const s = new Set(['/adm/keys', '/lib/ndb/grid', `/cfg/${name}/cpustart`]);
	return (p) => s.has(p);
};

/**
 * The first node's grid files.
 * @param {import('./rootfs.mjs').Tree} tree  the grid's root tree
 * @param {{ name: string, mac: Uint8Array|string, key: string, authdom?: string }} o
 */
export function firstNode(tree, o) {
	if (!okName(o.name)) throw new TypeError('firstNode: bad sysname');
	const authdom = o.authdom ?? AUTHDOM;
	const g = gridSecrets(o.key, { authdom });
	const fmac = macHex(o.mac);
	tree.writeFile('/adm/keys', g.keysFile(), { mode: 0o600, uid: 'glenda', gid: 'glenda' });
	tree.mkdir(`/cfg/${o.name}`, { mode: 0o775, uid: 'sys', gid: 'sys' });
	tree.writeFile(`/cfg/${o.name}/cpustart`, utf8.encode(
		'#!/bin/rc\n' +
		'# 9back (written by the host): the grid\'s DHCP server; joining nodes\n' +
		'# get addresses from the pool (the host names them in /lib/ndb/grid)\n' +
		`ip/dhcpd ${NET}.${POOL0} ${POOLN}\n` +
		'# the root on 9fs (tcp564) for nodes booting with nobootprompt=tcp:\n' +
		'# no authentication, no encryption, served as none; only when the\n' +
		'# boot configuration says fstcp=1 (debugging)\n' +
		"if(~ $fstcp 1)\n\taux/listen1 'tcp!*!564' /bin/auth/none /bin/exportfs -r /root &\n"), { mode: 0o775, uid: 'sys', gid: 'sys' });
	/** @type {Array<{ mac?: string, name?: string, role?: string, device?: any }>} */
	let peers = [];
	/** mac hex -> { name, ip } as last written */
	let listed = new Map();
	let last = '';
	const write = () => {
		const named = names(peers, { mac: fmac, name: o.name });
		const leased = leases(tree);
		/** ip -> mac: dhcpd's records first, then what nodes say of themselves (device.ip) for addresses no record has */
		const owner = new Map();
		const addr = new Map();
		for (const [mac, l] of leased) {
			if (!named.has(mac) || mac === fmac || owner.has(l.ip)) continue;
			owner.set(l.ip, mac);
			addr.set(mac, l.ip);
		}
		for (const p of peers) {
			const mac = macHex(p.mac ?? '');
			const ip = p.device?.ip;
			if (!named.has(mac) || mac === fmac || addr.has(mac) || !okIp(ip) || owner.has(ip)) continue;
			/* a record says another client has it, or the node is wrong: skip */
			if ([...leased.values()].some((l) => l.ip === ip)) continue;
			owner.set(ip, mac);
			addr.set(mac, ip);
		}
		/** mac -> role from the node's hello (anything but cpu is a term: it serves nothing) */
		const role = new Map();
		for (const p of peers) {
			const mac = macHex(p.mac ?? '');
			if (!role.has(mac)) role.set(mac, p.role === 'cpu' ? 'cpu' : 'term');
		}
		const next = new Map([[fmac, { name: o.name, ip: FIRST, role: 'first' }]]);
		for (const [mac, ip] of [...addr].sort((a, b) => ipNum(a[1]) - ipNum(b[1])))
			next.set(mac, { name: /** @type {string} */ (named.get(mac)), ip, role: role.get(mac) ?? 'term' });
		/*
		 * A joiner's entry has no dom=: dhcpd sends an entry's dom as the
		 * client's host name, which ipconfig puts in the node's /net/ndb
		 * over its sysname, so a node listed under an alias would take the
		 * alias as its own name. Without it dhcpd names nobody, and a
		 * node's own name is its boot sysname= whatever its entry says.
		 */
		let s = '# 9back: written by the first node\'s host, one entry per node in the grid;\n' +
			'# the first node\'s is static, the others have the address dhcpd gave them\n';
		for (const [mac, n] of next)
			s += mac === fmac
				? `sys=${n.name} dom=${n.name}.${authdom} ether=${mac} ip=${n.ip} role=${n.role}\n`
				: `sys=${n.name} ip=${n.ip} role=${n.role}\n`;
		listed = next;
		if (s === last) return false;
		last = s;
		tree.writeFile('/lib/ndb/grid', utf8.encode(s), { mode: 0o664, uid: 'sys', gid: 'sys' });
		return true;
	};
	/* dhcpd's records change as it hands out addresses: follow them */
	let pending = false;
	const prev = tree.onChange;
	tree.onChange = (ev) => {
		prev?.(ev);
		if (pending || !ev.path.startsWith(BINDDIR + '/')) return;
		pending = true;
		queueMicrotask(() => {
			pending = false;
			write();
		});
	};
	write();
	return {
		/**
		 * The grid view changed (port.peers: { mac, name, role, device }). Returns
		 * whether the file changed.
		 * @param {Array<{ mac?: string, name?: string, role?: string, device?: any }>} list
		 */
		update(list) {
			peers = Array.isArray(list) ? list : [];
			return write();
		},
		/** name -> address of every node listed */
		get nodes() { return new Map([...listed.values()].map((n) => [n.name, n.ip])); },
	};
}
