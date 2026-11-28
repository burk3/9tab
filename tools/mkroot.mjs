#!/usr/bin/env node
// SPDX-License-Identifier: MIT
/**
 * Pack a host directory into a 9back root image.
 *
 *   node tools/mkroot.mjs <dir> <out.tar[.gz]> [--uid glenda] [--gid glenda]
 *                         [--exec <glob>]... [--mtime <seconds>]
 *
 * Host file systems (Windows in particular) carry no Plan 9 modes or
 * owners, so each member gets, in order of precedence:
 *   1. the line for its path in `<dir>/.9back-modes` (`mode uid gid path`,
 *      octal mode, `-` for the default uid/gid, `#` comments; a `d` prefix
 *      on the mode is accepted and ignored);
 *   2. directories 0775; files 0775 when they match `*\/bin/**`, `rc/bin/**`
 *      or an --exec glob, start with `#!`, or start with a Plan 9 a.out
 *      magic (arm64 R_MAGIC 0x00008c47 and the other a.out.h magics);
 *   3. files 0664.
 * Members are sorted by name; --mtime fixes every mtime (else the host
 * file's). A .gz output is gzip level 9 with the header OS byte forced
 * to 255, so the image is byte-identical across hosts.
 */

import { readdirSync, readFileSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { pathToFileURL } from 'node:url';
import { tar } from '../host/tar.mjs';

export const MANIFEST = '.9back-modes';

/**
 * Glob to RegExp: `**` any characters including '/', `*` and `?` within
 * one path element, `[...]` classes.
 * @param {string} g
 */
export function globRe(g) {
	let re = '';
	for (let i = 0; i < g.length; i++) {
		const c = g[i];
		if (c === '*') {
			if (g[i + 1] === '*') {
				i++;
				if (g[i + 1] === '/') { i++; re += '(?:.*/)?'; }
				else re += '.*';
			} else re += '[^/]*';
		} else if (c === '?') re += '[^/]';
		else if (c === '[') {
			const j = g.indexOf(']', i + 1);
			if (j < 0) { re += '\\['; continue; }
			let cls = g.slice(i + 1, j);
			if (cls.startsWith('!')) cls = '^' + cls.slice(1);
			re += '[' + cls.replace(/\\/g, '\\\\') + ']';
			i = j;
		} else re += c.replace(/[.+^${}()|\\]/g, '\\$&');
	}
	return new RegExp('^' + re + '$');
}

/** Plan 9 a.out magics (a.out.h _MAGIC(f, b) for b in 8..28, with and without HDR_MAGIC). */
const AOUT = new Set();
for (let b = 8; b <= 28; b++) {
	const m = ((4 * b) + 0) * b + 7;
	AOUT.add(m);
	AOUT.add(m | 0x8000);
}
/** arm64 */
export const R_MAGIC = 0x8000 | ((4 * 28) * 28 + 7);

/** @param {Uint8Array} b */
export function looksExecutable(b) {
	if (b.length >= 2 && b[0] === 0x23 && b[1] === 0x21) return true;	/* #! */
	if (b.length >= 32) {
		const m = ((b[0] << 24) | (b[1] << 16) | (b[2] << 8) | b[3]) >>> 0;
		if (AOUT.has(m)) return true;
	}
	return false;
}

/**
 * @param {string} text
 * @returns {Map<string, { mode: number, uid: string | null, gid: string | null }>}
 */
export function parseManifest(text) {
	const out = new Map();
	let ln = 0;
	for (const raw of text.split(/\r?\n/)) {
		ln++;
		const line = raw.trim();
		if (line === '' || line.startsWith('#')) continue;
		const m = /^(\S+)\s+(\S+)\s+(\S+)\s+(.+)$/.exec(line);
		if (!m) throw new Error(`${MANIFEST}:${ln}: expected 'mode uid gid path'`);
		const ms = m[1].replace(/^d/, '');
		if (!/^[0-7]{1,4}$/.test(ms)) throw new Error(`${MANIFEST}:${ln}: bad mode ${m[1]}`);
		const path = m[4].replace(/^\.?\/+/, '').replace(/\/+$/, '');
		out.set(path, { mode: parseInt(ms, 8), uid: m[2] === '-' ? null : m[2], gid: m[3] === '-' ? null : m[3] });
	}
	return out;
}

/**
 * Collect the members for a directory.
 * @param {string} dir
 * @param {{ uid?: string, gid?: string, exec?: string[], mtime?: number }} [opts]
 * @returns {import('../host/tar.mjs').TarInput[]}
 */
export function collect(dir, opts = {}) {
	const uid = opts.uid ?? 'glenda', gid = opts.gid ?? uid;
	const mpath = join(dir, MANIFEST);
	const manifest = existsSync(mpath) ? parseManifest(readFileSync(mpath, 'utf8')) : new Map();
	const execRe = ['*/bin/**', 'rc/bin/**', ...(opts.exec ?? [])].map(globRe);
	/** @type {import('../host/tar.mjs').TarInput[]} */
	const out = [];
	/** @param {string} abs @param {string} rel */
	const walk = (abs, rel) => {
		const names = readdirSync(abs).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
		for (const name of names) {
			if (rel === '' && name === MANIFEST) continue;
			const a = join(abs, name), r = rel ? rel + '/' + name : name;
			const st = statSync(a);
			const mt = opts.mtime ?? Math.floor(st.mtimeMs / 1000);
			const m = manifest.get(r);
			if (st.isDirectory()) {
				out.push({ name: r, type: 'dir', mode: m?.mode ?? 0o775, uid: m?.uid ?? uid, gid: m?.gid ?? gid, mtime: mt });
				walk(a, r);
			} else if (st.isFile()) {
				const data = new Uint8Array(readFileSync(a));
				let mode = m?.mode;
				if (mode === undefined)
					mode = execRe.some((re) => re.test(r)) || looksExecutable(data) ? 0o775 : 0o664;
				out.push({ name: r, type: 'file', mode, uid: m?.uid ?? uid, gid: m?.gid ?? gid, mtime: mt, data });
			}
		}
	};
	walk(dir, '');
	return out;
}

/**
 * Pack `dir` into a tar (gzip when gz).
 * @param {string} dir
 * @param {{ uid?: string, gid?: string, exec?: string[], mtime?: number, gzip?: boolean }} [opts]
 */
export function mkroot(dir, opts = {}) {
	const img = tar(collect(dir, opts));
	if (!opts.gzip) return img;
	const gz = new Uint8Array(gzipSync(img, { level: 9 }));
	gz[9] = 0xff;	/* OS: unknown, not the build host's */
	return gz;
}

/** @param {string[]} argv */
function main(argv) {
	/** @type {string[]} */
	const pos = [];
	/** @type {{ uid?: string, gid?: string, exec: string[], mtime?: number, gzip?: boolean }} */
	const opts = { exec: [] };
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		const val = () => {
			if (i + 1 >= argv.length) throw new Error(`${a} needs a value`);
			return argv[++i];
		};
		if (a === '--uid') opts.uid = val();
		else if (a === '--gid') opts.gid = val();
		else if (a === '--exec') opts.exec.push(val());
		else if (a === '--mtime') opts.mtime = Number(val());
		else if (a.startsWith('--')) throw new Error(`unknown option ${a}`);
		else pos.push(a);
	}
	if (pos.length !== 2) {
		process.stderr.write('usage: node tools/mkroot.mjs <dir> <out.tar[.gz]> [--uid u] [--gid g] [--exec glob]... [--mtime secs]\n');
		process.exit(2);
	}
	if (opts.mtime !== undefined && !Number.isFinite(opts.mtime)) throw new Error('--mtime: number of seconds expected');
	opts.gzip = /\.(t?gz)$/.test(pos[1]);
	const img = mkroot(pos[0], opts);
	writeFileSync(pos[1], img);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	try {
		main(process.argv.slice(2));
	} catch (e) {
		process.stderr.write(`mkroot: ${/** @type {Error} */ (e).message}\n`);
		process.exit(1);
	}
}
