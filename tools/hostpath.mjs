// SPDX-License-Identifier: MIT
/**
 * Plan 9 path names stored on the host (the overlay root/, forked sources,
 * files extracted from the seed under build/).  Windows cannot open a
 * path component that is a reserved device name (CON, PRN, AUX, NUL,
 * COM1-COM9, LPT1-LPT9, any case, with or without an extension), and
 * 9front has some (/arm64/bin/aux, /sys/src/cmd/aux, /arm64/bin/con).
 *
 * The escape, per path component:
 *   stored = '_' + name  when name is a reserved name preceded by zero or
 *                        more underscores ("aux" -> "_aux", "_aux" -> "__aux",
 *                        "aux.c" -> "_aux.c");
 *   stored = name        otherwise.
 *   name = stored minus its first '_'  when stored is one or more '_' then
 *                        a reserved name; otherwise name = stored.
 * So every Plan 9 name has exactly one stored form, no stored component is
 * a reserved name, and decoding inverts encoding.
 *
 * @module hostpath
 */

/** a reserved name, possibly with an extension, after leading underscores */
const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

/** @param {string} name a component */
export function isReserved(name) {
	return RESERVED.test(name);
}

/** Plan 9 component -> stored component @param {string} name */
export function encodeName(name) {
	return RESERVED.test(name.replace(/^_*/, '')) ? '_' + name : name;
}

/** stored component -> Plan 9 component @param {string} stored */
export function decodeName(stored) {
	return /^_+/.test(stored) && RESERVED.test(stored.replace(/^_+/, '')) ? stored.slice(1) : stored;
}

/** @param {string} p a '/'-separated Plan 9 path */
export const encodePath = (p) => p.split('/').map((c) => (c === '' || c === '.' || c === '..' ? c : encodeName(c))).join('/');
/** @param {string} p a '/'-separated stored path */
export const decodePath = (p) => p.split('/').map((c) => (c === '' || c === '.' || c === '..' ? c : decodeName(c))).join('/');
