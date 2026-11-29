// SPDX-License-Identifier: MIT
/**
 * A node's root file system and machine key, the same for the Node CLI
 * (host/cli.mjs) and the browser's node worker (web/node-worker.mjs):
 *
 * - `loadRootImage(tar, { files })`: a root image (build/root.tar.gz, gzip
 *   or not) into an in-memory Tree served by an Fs9p whose group
 *   membership comes from the image's own /adm/users, as a Plan 9 file
 *   server takes it from its users file. Attaches act as the user the
 *   kernel names (the host owner), with permission checks on: no
 *   permissive mode. `files`: the image's manifest (build/root.files.txt,
 *   host/rootfiles.mjs), whose files are added as lazy files (refetchable,
 *   with their length and attributes, `addManifest`) whose content
 *   `files.load(entry)` gives on first use: from the site
 *   (host/rootfetch.mjs siteFiles) or a directory (host/rootdisk.mjs,
 *   Node only).
 * - `machineNvram(...)`: the nvram record (sizeof(Nvrsafe), 128 bytes on
 *   arm64) that `factotum -S` reads from `#Z/nvram`, derived by
 *   host/authkeys.mjs's gridSecrets, the one derivation (no crypto here).
 * - `bootConf(...)`: the boot configuration keys that make the stock boot
 *   path (bootrc) come up without asking anything.
 *
 * No Node-only APIs.
 *
 * @module rootimage
 */

import { Fs9p } from './fs9p.mjs';
import { Tree, loadTar } from './rootfs.mjs';
import { gunzipMaybe } from './tar.mjs';
import { gridSecrets } from './authkeys.mjs';
import { parseManifest } from './rootfiles.mjs';

/** The authentication domain of 9back machines (nvram authdom). */
export const AUTHDOM = '9back';

/**
 * Group membership from a Plan 9 users file (`id:name:leader:members`,
 * members comma-separated): group name -> members, the leader included.
 * @param {string} text
 * @returns {Map<string, string[]>}
 */
export function parseUsers(text) {
	/** @type {Map<string, string[]>} */
	const groups = new Map();
	for (const line of String(text).split('\n')) {
		const l = line.trim();
		if (l === '' || l.startsWith('#')) continue;
		const f = l.split(':');
		if (f.length < 3 || f[1] === '') continue;
		const members = (f[3] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
		if (f[2] && !members.includes(f[2])) members.push(f[2]);
		groups.set(f[1], members);
	}
	return groups;
}

export { MANIFEST, CONTENTS, HASHLEN, manifestName, contentPath, formatManifest, parseManifest, checkContent } from './rootfiles.mjs';

/** @typedef {import('./rootfiles.mjs').ManifestEntry} ManifestEntry */
/** @typedef {import('./rootfiles.mjs').RootFiles} RootFiles */
/**
 * Add a manifest's files to a tree loaded from its image: lazy,
 * refetchable, with their attributes. Directories keep their times
 * (creating the entries does not touch them).
 * @param {Tree} tree
 * @param {ManifestEntry[]} entries
 * @param {(e: ManifestEntry) => Uint8Array | Promise<Uint8Array>} load
 * @returns {number} files added
 */
export function addManifest(tree, entries, load) {
	/** @type {Map<import('./rootfs.mjs').Node, [number, number, string, number]>} */
	const dirs = new Map();
	let k = 0;
	for (const e of entries) {
		const slash = e.path.lastIndexOf('/');
		const dir = tree.walk(e.path.slice(0, slash) || '/');
		if (dir && dir.isDir && !dirs.has(dir)) dirs.set(dir, [dir.mtime, dir.atime, dir.muid, dir.vers]);
		const n = tree.walk(e.path);
		if (n && n.isDir) continue;
		tree.writeFile(e.path, () => load(e), { mode: e.mode, uid: e.uid, gid: e.gid, mtime: e.mtime, length: e.length, refetch: true });
		k++;
	}
	for (const [d, [m, a, u, v]] of dirs) {
		d.mtime = m;
		d.atime = a;
		d.muid = u;
		d.vers = v;
	}
	return k;
}

/**
 * Load a root image.
 * @param {Uint8Array | ReadableStream<Uint8Array>} image  tar or tar.gz
 * @param {{ files?: RootFiles, budget?: number }} [o]  files: the image's manifest and how to load its contents
 * @returns {Promise<{ tree: Tree, fs: Fs9p, files: number, dirs: number, lazy: number, groups: Map<string, string[]> }>}
 */
export async function loadRootImage(image, o = {}) {
	const bytes = await gunzipMaybe(image);
	const tree = new Tree({ uid: 'sys', gid: 'sys', budget: o.budget });
	const r = loadTar(tree, bytes);
	const lazy = o.files ? addManifest(tree, parseManifest(o.files.manifest), o.files.load) : 0;
	const users = tree.walk('/adm/users');
	let groups = new Map();
	if (users && !users.isDir) groups = parseUsers(new TextDecoder().decode(await tree.readFile('/adm/users')));
	return { tree, fs: new Fs9p(tree, { groups }), files: r.files, dirs: r.dirs, lazy, groups };
}

/**
 * The machine's nvram: gridSecrets(key, { authid, authdom }).nvram, so the
 * host owner is authid (glenda) with the dp9ik key whose password is `key`
 * (a grid's join key, or the CLI's --key; base64url). A random key when
 * none is given.
 * @param {{ key?: string, authid?: string, authdom?: string }} [o]
 * @returns {Uint8Array}
 */
export function machineNvram(o = {}) {
	let key = o.key;
	if (!key) {
		const b = new Uint8Array(18);
		crypto.getRandomValues(b);
		key = Array.from(b, (x) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'[x & 63]).join('');
	}
	return gridSecrets(key, { authid: o.authid ?? 'glenda', authdom: o.authdom ?? AUTHDOM }).nvram;
}

/**
 * A service=cpu boot without an nvram would stop at factotum -S's
 * questions on the console: refuse it.
 * @param {string} conf  boot configuration text
 * @param {Uint8Array|undefined} nvram
 */
export function checkBootConf(conf, nvram) {
	/* the kernel's getconf takes the first; the CLI and nodeConf give one */
	const m = /^service=(\S*)/m.exec(conf);
	if (m && m[1] === 'cpu' && !nvram)
		throw new Error('service=cpu needs an nvram (factotum -S would ask for the machine key on the console): give the host an nvram');
}

/**
 * Boot configuration for the stock boot path onto the host's root:
 * `nobootprompt=host` (bootrc's host method, #Z/9p), the user and
 * service, and `nvram=#Z/nvram` when the host supplies one.  The
 * console is the uart (`console=0`: kbdfs reads /dev/eia0), except on a
 * node with a screen, whose kbdfs reads the keyboard, as a 9front
 * terminal with a display does.
 * @param {{ service?: 'cpu'|'terminal', user?: string, nvram?: boolean, sysname?: string, screen?: boolean }} [o]
 * @returns {string[]}  key=value lines
 */
export function bootConf(o = {}) {
	const l = [...(o.screen ? [] : ['console=0']), 'nobootprompt=host', `service=${o.service ?? 'terminal'}`, `user=${o.user ?? 'glenda'}`];
	if (o.nvram) l.push('nvram=#Z/nvram');
	if (o.sysname) l.push(`sysname=${o.sysname}`);
	return l;
}
