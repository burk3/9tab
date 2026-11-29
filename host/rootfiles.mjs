// SPDX-License-Identifier: MIT
/**
 * The root image's manifest: the files of the system root that are not in
 * the image, fetched on first use (tools/mkseedroot.mjs writes it,
 * host/rootimage.mjs adds its files to a tree, host/rootfetch.mjs and
 * host/rootdisk.mjs load their contents). No imports, so the page's
 * worker loads it before anything else.
 *
 * The manifest (build/root.files.txt beside build/root.tar.gz): a first
 * line `9back root files 1`, then one line per file,
 * `<hash> <length> <mode> <mtime> <uid> <gid> <path>` (mode octal, the
 * 0777 bits; mtime seconds; path absolute, the rest of the line), sorted
 * by path. `hash` is the first HASHLEN hex digits of the content's
 * SHA-256, and the content is `rootfiles/<hash[0:2]>/<hash>` beside the
 * manifest (`contentPath`), the same bytes for every file with that
 * content. Every directory is in the image itself.
 *
 * No Node-only or browser-only APIs.
 *
 * @module rootfiles
 */

/** The manifest's name beside build/root.tar.gz, and the directory of the contents beside it. */
export const MANIFEST = 'root.files.txt';
export const CONTENTS = 'rootfiles';
/** Hex digits of SHA-256 that name a content (96 bits). */
export const HASHLEN = 24;
const MAGIC = '9back root files 1';

/**
 * One manifest file.
 * @typedef {object} ManifestEntry
 * @property {string} path    absolute
 * @property {string} hash    HASHLEN hex digits
 * @property {number} length
 * @property {number} mode    0777 bits
 * @property {number} mtime
 * @property {string} uid
 * @property {string} gid
 */

/**
 * What a node loads its manifest files with.
 * @typedef {object} RootFiles
 * @property {string | Uint8Array} manifest
 * @property {(e: ManifestEntry) => Uint8Array | Promise<Uint8Array>} load  the content, checked
 */

/** @param {string} image  an image's file name: its manifest's (root.tar.gz, root.tar: root.files.txt) */
export const manifestName = (image) => image.replace(/(\.tar\.gz|\.tgz|\.tar)$/, '') + '.files.txt';

/** @param {string} hash  the content's path relative to the manifest's directory */
export const contentPath = (hash) => `${CONTENTS}/${hash.slice(0, 2)}/${hash}`;

/**
 * @param {ManifestEntry[]} entries  sorted by path
 * @returns {string}
 */
export function formatManifest(entries) {
	const l = [MAGIC];
	for (const e of entries) l.push(`${e.hash} ${e.length} ${(e.mode & 0o777).toString(8)} ${e.mtime} ${e.uid} ${e.gid} ${e.path}`);
	return l.join('\n') + '\n';
}

/**
 * @param {string | Uint8Array} text
 * @returns {ManifestEntry[]}
 */
export function parseManifest(text) {
	const s = typeof text === 'string' ? text : new TextDecoder().decode(text);
	const lines = s.split('\n');
	if (lines[0] !== MAGIC) throw new Error('not a 9back root manifest');
	/** @type {ManifestEntry[]} */
	const out = [];
	const re = new RegExp(`^([0-9a-f]{${HASHLEN}}) (\\d+) ([0-7]+) (\\d+) (\\S+) (\\S+) (/.*)$`);
	for (let i = 1; i < lines.length; i++) {
		const l = lines[i];
		if (l === '') continue;
		const m = re.exec(l);
		if (!m) throw new Error(`manifest line ${i + 1}: bad entry`);
		out.push({ hash: m[1], length: Number(m[2]), mode: parseInt(m[3], 8), mtime: Number(m[4]), uid: m[5], gid: m[6], path: m[7] });
	}
	return out;
}

/** @param {Uint8Array} b */
const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

/**
 * Check a content against its entry: its length always, its hash when a
 * SHA-256 is at hand (`digest`: crypto.subtle's, absent outside a secure
 * context, or Node's). Throws (or rejects) with an Error saying what is
 * wrong; else gives the bytes back.
 * @param {ManifestEntry} e
 * @param {Uint8Array} b
 * @param {((b: Uint8Array) => Uint8Array | ArrayBuffer | Promise<ArrayBuffer | Uint8Array>) | null} [digest]  SHA-256
 * @returns {Promise<Uint8Array> | Uint8Array}
 */
export function checkContent(e, b, digest) {
	if (b.length !== e.length) throw new Error(`it has ${b.length} bytes, not ${e.length}`);
	if (!digest) return b;
	/** @param {ArrayBuffer | Uint8Array} d */
	const ok = (d) => {
		if (hex(new Uint8Array(d instanceof Uint8Array ? d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength) : d).subarray(0, HASHLEN / 2)) !== e.hash)
			throw new Error('its content is not the one listed');
		return b;
	};
	const d = digest(b);
	return d instanceof Uint8Array || d instanceof ArrayBuffer ? ok(d) : Promise.resolve(d).then(ok);
}
