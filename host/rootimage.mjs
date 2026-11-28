// SPDX-License-Identifier: MIT
/**
 * A node's root file system and machine key, the same for the Node CLI
 * (host/cli.mjs) and the browser's node worker (web/node-worker.mjs):
 *
 * - `loadRootImage(tar)`: a root image (build/root.tar.gz, gzip or not)
 *   into an in-memory Tree served by an Fs9p whose group membership comes
 *   from the image's own /adm/users, as a Plan 9 file server takes it
 *   from its users file. Attaches act as the user the kernel names (the
 *   host owner), with permission checks on: no permissive mode.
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

/**
 * Load a root image.
 * @param {Uint8Array | ReadableStream<Uint8Array>} image  tar or tar.gz
 * @returns {Promise<{ tree: Tree, fs: Fs9p, files: number, dirs: number, groups: Map<string, string[]> }>}
 */
export async function loadRootImage(image) {
	const bytes = await gunzipMaybe(image);
	const tree = new Tree({ uid: 'sys', gid: 'sys' });
	const r = loadTar(tree, bytes);
	const users = tree.walk('/adm/users');
	let groups = new Map();
	if (users && !users.isDir) groups = parseUsers(new TextDecoder().decode(await tree.readFile('/adm/users')));
	return { tree, fs: new Fs9p(tree, { groups }), files: r.files, dirs: r.dirs, groups };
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
