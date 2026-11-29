#!/usr/bin/env node
// SPDX-License-Identifier: MIT
/**
 * Make a 9back root image from the 9front arm64 seed tar.
 *
 *   node tools/mkseedroot.mjs [--full] [--no-overlay] [--seed seed.tar] [--proto file] [-o out.tar[.gz]]
 *
 * The image is the base set: every directory, every overlay file and the
 * files tools/root.proto chooses (its header states the rule syntax and
 * why each group is in). Every other file of the system root goes in the
 * manifest beside the image (root.files.txt beside root.tar.gz,
 * host/rootfiles.mjs), and its content, named by its hash, in rootfiles/
 * beside it (`<2 hex>/<hash>`, each distinct content once; one already
 * there with its length is not written again). --full puts every member
 * in the image and writes no manifest. The overlay root/ (files 9back
 * adds or replaces; tools/rootsrc.mjs) is applied first and always
 * included; --no-overlay leaves it out.
 * The seed is --seed, else $SEED, else S:/src/9back/vendor/seed/9front-arm64.tar
 * (vendor/seed/9front-arm64.tar of the main checkout). Members keep
 * the seed's modes, owners and mtimes (read and written with
 * host/tar.mjs). Output: -o, default build/root.tar.gz
 * (build/root-full.tar.gz with --full); a .gz name is gzip -9 with
 * the header OS byte 255, as tools/mkroot.mjs writes, and the same
 * tar uncompressed is written beside it without the .gz (x.tar.gz and
 * x.tar, x.tgz and x.tar), which the hub compresses for the page
 * (web/node-worker.mjs, host/rootfetch.mjs). Prints the
 * member counts, the uncompressed and gzip sizes, and the manifest's.
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync, statSync, renameSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tar } from '../host/tar.mjs';
import { formatManifest, manifestName, HASHLEN, CONTENTS } from '../host/rootfiles.mjs';
import { globRe } from './mkroot.mjs';
import { loadRootSource } from './rootsrc.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_SEED = 'S:/src/9back/vendor/seed/9front-arm64.tar';
export const DEFAULT_PROTO = join(ROOT, 'tools', 'root.proto');

/** The seed path: explicit, $SEED, the main checkout's vendor/, this tree's vendor/. */
export function seedPath(explicit) {
	if (explicit) return explicit;
	if (process.env.SEED) return process.env.SEED;
	const local = join(ROOT, 'vendor', 'seed', '9front-arm64.tar');
	if (!existsSync(DEFAULT_SEED) && existsSync(local)) return local;
	return DEFAULT_SEED;
}

/**
 * Expand {a,b} alternatives (not nested) into separate globs.
 * @param {string} g @returns {string[]}
 */
function braces(g) {
	const i = g.indexOf('{');
	if (i < 0) return [g];
	const j = g.indexOf('}', i);
	if (j < 0) throw new Error(`unbalanced { in ${g}`);
	return g.slice(i + 1, j).split(',').flatMap((alt) => braces(g.slice(0, i) + alt + g.slice(j + 1)));
}

/**
 * @typedef {{ include: boolean, dirOnly: boolean, re: RegExp, text: string }} Rule
 * @param {string} text  proto file contents
 * @returns {Rule[]}
 */
export function parseProto(text) {
	/** @type {Rule[]} */
	const rules = [];
	let ln = 0;
	for (const raw of text.split(/\r?\n/)) {
		ln++;
		const line = raw.replace(/#.*/, '').trim();
		if (line === '') continue;
		const m = /^([+-])\s*(\S+)$/.exec(line);
		if (!m) throw new Error(`proto:${ln}: expected '+ glob' or '- glob'`);
		for (let g of braces(m[2].replace(/^\/+/, ''))) {
			const dirOnly = g.endsWith('/');
			if (dirOnly) g = g.slice(0, -1);
			rules.push({ include: m[1] === '+', dirOnly, re: globRe(g), text: m[0] });
		}
	}
	return rules;
}

/**
 * @param {Rule[]} rules @param {string} name @param {boolean} isdir
 */
function chosen(rules, name, isdir) {
	let inc = false;
	for (const r of rules)
		if ((!r.dirOnly || isdir) && r.re.test(name)) inc = r.include;
	return inc;
}

/**
 * Select members of the system root (the seed with the overlay applied)
 * for the base image: every directory (dirs: true), the files the rules
 * choose (all with full), every overlay member, and the parents of each.
 * The files left out are `rest`, in path order.
 * @param {import('./rootsrc.mjs').RootSource} src
 * @param {{ full?: boolean, rules?: Rule[], dirs?: boolean }} opts
 * @returns {{ entries: import('../host/tar.mjs').TarInput[], files: number, dirs: number, bytes: number, overlay: string[],
 *   rest: import('./rootsrc.mjs').SrcEntry[] }}
 */
export function selectSeed(src, opts) {
	const rules = opts.rules ?? parseProto(readFileSync(DEFAULT_PROTO, 'utf8'));
	/** @type {Set<string>} */
	const want = new Set();
	/** @type {import('./rootsrc.mjs').SrcEntry[]} */
	const rest = [];
	for (const e of src.map.values()) {
		if (e.name === '') continue;
		if (!opts.full && !e.overlay && !(opts.dirs && e.type === 'dir') && !chosen(rules, e.name, e.type === 'dir')) {
			if (e.type === 'file') rest.push(e);
			continue;
		}
		want.add(e.name);
		/* implied parents */
		for (let p = e.name; (p = p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '') !== '';)
			want.add(p);
	}
	rest.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
	const res = { entries: /** @type {import('../host/tar.mjs').TarInput[]} */ ([]), files: 0, dirs: 0, bytes: 0, overlay: src.overlaid, rest };
	/** @type {Set<string>} */
	const emitted = new Set();
	/** @param {string} name */
	const emit = (name) => {
		if (emitted.has(name)) return;
		const parent = name.includes('/') ? name.slice(0, name.lastIndexOf('/')) : '';
		if (parent) emit(parent);
		emitted.add(name);
		const e = /** @type {import('./rootsrc.mjs').SrcEntry} */ (src.map.get(name));
		if (e.type === 'dir') {
			res.entries.push({ name, type: 'dir', mode: e.mode, uid: e.uid, gid: e.gid, mtime: e.mtime });
			res.dirs++;
		} else {
			res.entries.push({ name, type: 'file', mode: e.mode, uid: e.uid, gid: e.gid, mtime: e.mtime, data: e.data });
			res.files++;
			res.bytes += /** @type {Uint8Array} */ (e.data).length;
		}
	};
	for (const name of src.map.keys()) if (want.has(name)) emit(name);
	return res;
}

/** @param {Uint8Array} img */
export function gzip9(img) {
	const gz = new Uint8Array(gzipSync(img, { level: 9 }));
	gz[9] = 0xff;	/* OS: unknown, not the build host's */
	return gz;
}

/** @param {Uint8Array} b  the content's name: the first HASHLEN hex digits of its SHA-256 */
export const contentHash = (b) => createHash('sha256').update(b).digest('hex').slice(0, HASHLEN);

/**
 * The root image as a tar: the base image and the manifest of the rest
 * (or, with full, every member in the tar and no manifest).
 * @param {{ seed?: string, full?: boolean, proto?: string, rules?: Rule[], overlay?: string|null }} [opts]
 *   overlay: the overlay directory (default root/), null for none; rules: instead of the proto file's
 */
export function mkseedroot(opts = {}) {
	const { src, skipped } = loadRootSource({ seed: seedPath(opts.seed), overlay: opts.overlay });
	const rules = opts.full ? [] : opts.rules ?? parseProto(readFileSync(opts.proto ?? DEFAULT_PROTO, 'utf8'));
	const sel = selectSeed(src, { full: opts.full, rules, dirs: true });
	/** @type {(import('../host/rootimage.mjs').ManifestEntry & { data: Uint8Array })[]} */
	const files = sel.rest.map((e) => {
		const data = /** @type {Uint8Array} */ (e.data);
		return { path: '/' + e.name, hash: contentHash(data), length: data.length, mode: e.mode, mtime: e.mtime, uid: e.uid, gid: e.gid, data };
	});
	return { ...sel, skipped, tar: tar(sel.entries), lazy: files, manifest: opts.full ? null : formatManifest(files) };
}

/**
 * Write the contents of manifest files into a content directory
 * (`<dir>/<hash[0:2]>/<hash>`), each distinct one once; a content already
 * there with its length is not written again (a content's name is its
 * hash). Each is written to a temporary name and renamed.
 * @param {string} dir
 * @param {{ hash: string, data: Uint8Array }[]} files
 * @returns {{ written: number, kept: number, distinct: number, bytes: number }}
 */
export function writeContents(dir, files) {
	const res = { written: 0, kept: 0, distinct: 0, bytes: 0 };
	/** @type {Set<string>} */
	const seen = new Set();
	for (const f of files) {
		if (seen.has(f.hash)) continue;
		seen.add(f.hash);
		res.distinct++;
		res.bytes += f.data.length;
		const sub = join(dir, f.hash.slice(0, 2));
		const p = join(sub, f.hash);
		let st = null;
		try { st = statSync(p); } catch { /* not there */ }
		if (st && st.isFile() && st.size === f.data.length) { res.kept++; continue; }
		mkdirSync(sub, { recursive: true });
		const tmp = `${p}.tmp${process.pid}`;
		writeFileSync(tmp, f.data);
		renameSync(tmp, p);
		res.written++;
	}
	return res;
}

const MiB = (n) => `${(n / 1048576).toFixed(1)} MiB`;

/** @param {string[]} argv */
function main(argv) {
	/** @type {{ seed?: string, full?: boolean, proto?: string, overlay?: string|null }} */
	const opts = {};
	let out;
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		const val = () => {
			if (i + 1 >= argv.length) throw new Error(`${a} needs a value`);
			return argv[++i];
		};
		if (a === '--full') opts.full = true;
		else if (a === '--no-overlay') opts.overlay = null;
		else if (a === '--seed') opts.seed = val();
		else if (a === '--proto') opts.proto = val();
		else if (a === '-o') out = val();
		else {
			process.stderr.write('usage: node tools/mkseedroot.mjs [--full] [--no-overlay] [--seed seed.tar] [--proto file] [-o out.tar[.gz]]\n');
			process.exit(2);
		}
	}
	out ??= join(ROOT, 'build', opts.full ? 'root-full.tar.gz' : 'root.tar.gz');
	const t0 = Date.now();
	const r = mkseedroot(opts);
	const gz = gzip9(r.tar);
	mkdirSync(dirname(resolve(out)), { recursive: true });
	/** @type {string[]} */
	const outs = [out];
	if (/\.(t?gz)$/.test(out)) {
		writeFileSync(out, gz);
		/* the plain tar beside it, for the hub to compress (web/node-worker.mjs) */
		const plain = out.replace(/\.tgz$/, '.tar').replace(/\.gz$/, '');
		if (plain.endsWith('.tar')) {
			writeFileSync(plain, r.tar);
			outs.push(plain);
		}
	} else writeFileSync(out, r.tar);
	let more = '';
	if (r.manifest !== null) {
		/* the manifest of the rest beside the image, their contents in rootfiles/ beside it */
		const man = join(dirname(resolve(out)), manifestName(out.replace(/^.*[\\/]/, '')));
		writeFileSync(man, r.manifest);
		const c = writeContents(join(dirname(resolve(out)), CONTENTS), r.lazy);
		const mb = Buffer.byteLength(r.manifest);
		more = `\nmkseedroot: manifest ${man}: ${r.lazy.length} files on first use, ${MiB(c.bytes)} in ${c.distinct} contents ` +
			`(${c.written} written, ${c.kept} there already); manifest ${mb} bytes, gzip ${gzip9(Buffer.from(r.manifest)).length}`;
	}
	process.stdout.write(`mkseedroot: ${opts.full ? 'full' : 'base'} root: ${r.files} files, ${r.dirs} directories, ` +
		`${MiB(r.bytes)} of file data; tar ${r.tar.length} bytes (${MiB(r.tar.length)}), gzip ${gz.length} bytes (${MiB(gz.length)}) -> ${outs.join(', ')}` +
		`${r.overlay.length ? `; overlay: ${r.overlay.length} files` : ''}${r.skipped.length ? `; skipped ${r.skipped.length} links/specials` : ''}${more} (${((Date.now() - t0) / 1000).toFixed(1)} s)\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	try {
		main(process.argv.slice(2));
	} catch (e) {
		process.stderr.write(`mkseedroot: ${/** @type {Error} */ (e).message}\n`);
		process.exit(1);
	}
}
