// SPDX-License-Identifier: MIT
/**
 * The 9back system root as a source of files: the 9front arm64 seed tar
 * (vendor/seed) with the overlay directory `root/` applied: files that
 * 9back adds to the image or replaces in it, at their paths in the root
 * (names escaped by tools/hostpath.mjs: root/arm64/bin/_aux is /arm64/bin/aux).
 * tools/mkseedroot.mjs makes the root image from it and tools/mkpaqfs.mjs
 * takes bootfs.paq's binaries from it (where 9front's mkfs takes them
 * from the installed system, `-s /`).
 *
 * Overlay attributes: a file that replaces a seed member keeps that
 * member's mode, owner, group and mtime; a new file takes its parent
 * directory's owner and group, mode 0775 if it is an executable (a Plan 9
 * a.out or a `#!` script) and 0664 otherwise; a new directory is 0775
 * with its parent's owner and group.  New members get the seed's newest
 * mtime, so the result does not depend on checkout times.
 *
 * The sources of 9back's own programs (SOURCES: files and directories of
 * this repository's sys/, at the same paths in the root) are added after
 * the overlay, with the attributes of new overlay members (each file 0664),
 * so that `cd /sys/src/cmd/mandel; mk install` rebuilds a program in the
 * grid with the recipe tools/mkarm64.mjs uses in the 9front VM.  They are
 * not overlay members: the base image takes them only if tools/root.proto
 * chooses them, so they are fetched on first use.
 *
 * @module rootsrc
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { untar } from '../host/tar.mjs';
import { decodeName } from './hostpath.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const OVERLAY = path.join(ROOT, 'root');

/**
 * The sources the root carries, as repository paths (stored names,
 * tools/hostpath.mjs): a directory stands for every file under it.
 * The programs whose binaries the overlay holds (sys/src/9/boot/BINARIES)
 * and what their mkfiles include that the seed lacks.
 */
export const SOURCES = [
	'sys/src/mkfile.proto',
	'sys/src/cmd/mkone',
	'sys/src/cmd/_aux/kbdfs',
	'sys/src/cmd/grid',
	'sys/src/cmd/mandel',
];

/**
 * @typedef {object} SrcEntry
 * @property {string} name   path without a leading '/' ('' is the root)
 * @property {'file'|'dir'} type
 * @property {number} mode   permission bits (0777)
 * @property {string} uid
 * @property {string} gid
 * @property {number} mtime  seconds
 * @property {Uint8Array} [data]  files only
 * @property {Set<string>} [kids] directories only: names of the members inside
 * @property {boolean} [overlay]  from root/
 */

/** a Plan 9 a.out (magic: 4*b*b+7 big-endian, b in 8..28, maybe HDR_MAGIC) or a #! script */
export function isExecutable(b) {
	if (b.length >= 2 && b[0] === 0x23 && b[1] === 0x21) return true;
	if (b.length < 32) return false;
	const m = ((b[0] << 24) | (b[1] << 16) | (b[2] << 8) | b[3]) >>> 0;
	const x = m & ~0x80008000;
	for (let k = 8; k <= 28; k++) if (x === 4 * k * k + 7) return true;
	return false;
}

/** The source tree: a Map from path to entry, every directory with its kids. */
export class RootSource {
	constructor() {
		/** @type {Map<string, SrcEntry>} */
		this.map = new Map();
		this.map.set('', { name: '', type: 'dir', mode: 0o775, uid: 'sys', gid: 'sys', mtime: 0, kids: new Set() });
		this.newest = 0;
		/** @type {string[]} overlay members, in the order applied */
		this.overlaid = [];
		/** @type {string[]} source files added (SOURCES), in the order applied */
		this.sources = [];
	}

	/** @param {string} name */
	get(name) {
		return this.map.get(name.replace(/^\/+/, '').replace(/\/+$/, ''));
	}

	/** @param {SrcEntry} e */
	put(e) {
		const parent = e.name.includes('/') ? e.name.slice(0, e.name.lastIndexOf('/')) : '';
		if (e.name !== '' && !this.map.has(parent))
			this.put({ name: parent, type: 'dir', mode: 0o775, uid: 'sys', gid: 'sys', mtime: e.mtime });
		const old = this.map.get(e.name);
		if (e.type === 'dir') e.kids = old?.kids ?? new Set();
		this.map.set(e.name, e);
		if (e.name !== '') this.map.get(parent)?.kids?.add(e.name.slice(e.name.lastIndexOf('/') + 1));
	}

	/**
	 * Add the members of a seed tar image.
	 * @param {Uint8Array} tarBytes
	 * @returns {string[]} names of members skipped (links, specials)
	 */
	addTar(tarBytes) {
		const skipped = [];
		for (const e of untar(tarBytes)) {
			if (e.type !== 'file' && e.type !== 'dir') { skipped.push(e.name); continue; }
			if (e.mtime > this.newest) this.newest = e.mtime;
			const s = { name: e.name, type: e.type, mode: e.mode & 0o777, uid: e.uid, gid: e.gid, mtime: e.mtime };
			if (e.type === 'file') s.data = e.data;
			if (e.name === '') { Object.assign(this.map.get(''), s, { kids: this.map.get('').kids }); continue; }
			this.put(s);
		}
		return skipped;
	}

	/**
	 * Apply an overlay directory (see the module comment).
	 * @param {string} dir
	 */
	addOverlay(dir = OVERLAY) {
		if (!fs.existsSync(dir)) return;
		const walk = (host, name) => {
			for (const d of fs.readdirSync(host, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
				const n = name ? `${name}/${decodeName(d.name)}` : decodeName(d.name);
				const h = path.join(host, d.name);
				const old = this.map.get(n);
				const pn = name;
				const parent = this.map.get(pn) ?? this.map.get('');
				if (d.isDirectory()) {
					if (!old) this.put({ name: n, type: 'dir', mode: 0o775, uid: parent.uid, gid: parent.gid, mtime: this.newest, overlay: true });
					walk(h, n);
				} else if (d.isFile()) {
					const data = new Uint8Array(fs.readFileSync(h));
					if (old && old.type === 'file')
						this.put({ ...old, data, overlay: true });
					else
						this.put({ name: n, type: 'file', mode: isExecutable(data) ? 0o775 : 0o664, uid: parent.uid, gid: parent.gid, mtime: this.newest, data, overlay: true });
					this.overlaid.push(n);
				}
			}
		};
		walk(dir, '');
	}

	/**
	 * Add repository files at their Plan 9 paths (see SOURCES): a new file
	 * takes its parent's owner and group, mode 0664, the seed's newest mtime;
	 * one that is there already is replaced, keeping its attributes.
	 * @param {string[]} [list]  repository paths, relative to the tree
	 * @param {string} [top]  the tree they are in
	 */
	addSources(list = SOURCES, top = ROOT) {
		/** @param {string} rel */
		const add = (rel) => {
			const h = path.join(top, rel);
			const st = fs.statSync(h);
			if (st.isDirectory()) {
				for (const d of fs.readdirSync(h).sort()) add(`${rel}/${d}`);
				return;
			}
			const n = rel.split('/').map(decodeName).join('/');
			const parts = n.split('/');
			/* new directories: 0775, their parent's owner and group */
			for (let k = 1; k < parts.length; k++) {
				const d = parts.slice(0, k).join('/');
				if (this.map.has(d)) continue;
				const up = /** @type {SrcEntry} */ (this.map.get(parts.slice(0, k - 1).join('/')));
				this.put({ name: d, type: 'dir', mode: 0o775, uid: up.uid, gid: up.gid, mtime: this.newest });
			}
			const parent = /** @type {SrcEntry} */ (this.map.get(parts.slice(0, -1).join('/')));
			const data = new Uint8Array(fs.readFileSync(h));
			const old = this.map.get(n);
			if (old && old.type === 'file') this.put({ ...old, data });
			else this.put({ name: n, type: 'file', mode: 0o664, uid: parent.uid, gid: parent.gid, mtime: this.newest, data });
			this.sources.push(n);
		};
		for (const rel of list) add(rel);
	}
}

/**
 * The seed with the overlay applied, then the sources (SOURCES).
 * @param {{ seed: string, overlay?: string|null, sources?: boolean }} o  overlay null: none; sources false: none
 */
export function loadRootSource(o) {
	const src = new RootSource();
	const skipped = src.addTar(new Uint8Array(fs.readFileSync(o.seed)));
	if (o.overlay !== null) src.addOverlay(o.overlay ?? OVERLAY);
	if (o.sources !== false) src.addSources();
	return { src, skipped };
}
