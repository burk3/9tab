// SPDX-License-Identifier: MIT
/**
 * Which root image the first node's page downloads: `build/root.tar`
 * (the plain tar, which the hub sends brotli) or `build/root.tar.gz` (the
 * same tar, gzip -9, as any static host serves it).
 *
 * The page asks for the headers of both first (two HEADs at once, one
 * round trip, no body bytes) and then downloads one of them: the tar
 * only when it comes encoded, its encoded length is known, and that is
 * at most TAR_RATIO of the .gz's length. Otherwise it is the .gz: a
 * static host without the tar, or serving it as it is (13 MiB), or with
 * no lengths to compare; a client the hub can only give gzip (a phone
 * on plain http), whose gzip of the tar is no smaller than the .gz; and
 * a host that refuses HEAD. A page outside a secure context, whose
 * browser offers no brotli, takes the .gz without asking (below).
 * Nothing is downloaded twice: a HEAD costs
 * the headers only, where a GET aborted after its headers would already
 * have some of a 22 MiB body in flight.
 *
 * `chooseRoot` is the decision, pure; `fetchRootImage` does the requests.
 *
 * The rest of the system root: `fetchManifest` gets the image's manifest
 * (build/root.files.txt, host/rootimage.mjs) at the same time as the
 * image, and `siteFiles` loads a manifest file's content from the site
 * on first use (build/rootfiles/<2 hex>/<hash>): its length is checked,
 * and its SHA-256 where `crypto.subtle` exists (a secure context: not on
 * http://<lan-ip>, where only the length is). A load that fails (no
 * answer, an HTTP error, no data for IDLEMS, the wrong length or hash)
 * rejects, so the program opening the file gets an error and the file
 * stays lazy for the next try; the console gets one line the first time
 * (`9back: cannot fetch <path> from the site (<why>)`) and one when a
 * fetch works again.
 *
 * @module rootfetch
 */

import { MANIFEST, contentPath, checkContent } from './rootfiles.mjs';

/** A content fetch that receives nothing for this long fails. */
export const IDLEMS = 30000;

/** The tar is taken only when its encoded length is at most this share of the .gz's. */
export const TAR_RATIO = 0.9;

/**
 * What a HEAD said about one file.
 * @typedef {object} Probe
 * @property {number} status    HTTP status, 0 when the request failed
 * @property {string} encoding  Content-Encoding, lower case; 'identity' when none
 * @property {number} length    Content-Length (of the encoded body), NaN when not given
 */

/**
 * @param {Response | null | undefined} res a HEAD's response, or nothing when it failed
 * @returns {Probe}
 */
export function probeOf(res) {
	if (!res) return { status: 0, encoding: 'identity', length: NaN };
	const cl = res.headers.get('content-length');
	return {
		status: res.status,
		encoding: (res.headers.get('content-encoding') ?? '').trim().toLowerCase() || 'identity',
		length: cl !== null && /^\s*\d+\s*$/.test(cl) ? Number(cl) : NaN,
	};
}

/**
 * The image to download.
 * @param {Probe} tar  the HEAD of root.tar
 * @param {Probe} gz   the HEAD of root.tar.gz
 * @returns {'tar' | 'gz'}
 */
export function chooseRoot(tar, gz) {
	if (tar.status !== 200) return 'gz';
	/* only the tar is there: take it, whatever it costs (a GET of the .gz would only fail) */
	if (gz.status === 404 || gz.status === 410) return 'tar';
	if (gz.status !== 200) return 'gz';
	if (tar.encoding === 'identity') return 'gz';
	if (!Number.isFinite(tar.length) || !Number.isFinite(gz.length) || gz.length <= 0) return 'gz';
	return tar.length <= gz.length * TAR_RATIO ? 'tar' : 'gz';
}

/**
 * The size of the body the page will read (decoded), for progress: the
 * hub's X-Decoded-Length, else Content-Length when the body is not
 * encoded, else 0 (unknown).
 * @param {Response} res
 */
export function decodedLength(res) {
	const h = res.headers;
	return Number(h.get('x-decoded-length')) || (h.get('content-encoding') ? 0 : Number(h.get('content-length')) || 0);
}

/**
 * Probe both images and GET the cheaper one. Outside a secure context
 * (`secure` false: a page on plain http from another machine) browsers
 * offer no brotli, so the .gz is fetched at once, unprobed: the request
 * a phone on http://<lan-ip> makes is the one it would make without the
 * tar (and the hub need not gzip the tar to answer a HEAD).
 * @param {string} base  the directory URL holding them (ends in '/'), e.g. new URL('../build/', import.meta.url)
 * @param {{ fetch?: typeof fetch, secure?: boolean }} [o]  secure: default true
 * @returns {Promise<{ which: 'tar' | 'gz', url: string, res: Response, total: number, tar: Probe | null, gz: Probe | null }>}
 */
export async function fetchRootImage(base, o = {}) {
	const f = o.fetch ?? globalThis.fetch;
	const tarUrl = new URL('root.tar', base).href, gzUrl = new URL('root.tar.gz', base).href;
	if (o.secure === false) {
		const res = await f(gzUrl);
		return { which: 'gz', url: gzUrl, res, total: decodedLength(res), tar: null, gz: null };
	}
	/** @param {string} u */
	const head = (u) => f(u, { method: 'HEAD' }).then(probeOf, () => probeOf(null));
	const [tar, gz] = await Promise.all([head(tarUrl), head(gzUrl)]);
	const which = chooseRoot(tar, gz);
	const url = which === 'tar' ? tarUrl : gzUrl;
	const res = await f(url);
	return { which, url, res, total: decodedLength(res), tar, gz };
}

/** @param {any} e  a short reason, for a console line */
const reason = (e) => String(e?.message ?? e ?? 'unknown error').split('\n')[0];

/**
 * The image's manifest (MANIFEST beside the images in `base`): its text,
 * or why there is none (a site built before manifests, a bare static
 * host, a failed request).
 * @param {string} base  the directory URL holding the images (ends in '/')
 * @param {{ fetch?: typeof fetch }} [o]
 * @returns {Promise<{ manifest: string } | { missing: string }>}
 */
export async function fetchManifest(base, o = {}) {
	const f = o.fetch ?? globalThis.fetch;
	try {
		const res = await f(new URL(MANIFEST, base).href);
		if (res.status === 404 || res.status === 410) return { missing: `the site has no list of the root's other files (build/${MANIFEST})` };
		if (!res.ok) return { missing: `the list of the root's other files could not be fetched (HTTP ${res.status})` };
		return { manifest: await res.text() };
	} catch (e) {
		return { missing: `the list of the root's other files could not be fetched (${reason(e)})` };
	}
}

/**
 * Read a response's body, failing when no data comes for `idle` ms.
 * @param {Response} res @param {AbortController} ac @param {number} idle
 * @returns {Promise<Uint8Array>}
 */
async function readBody(res, ac, idle) {
	if (!res.body) return new Uint8Array(await res.arrayBuffer());
	const reader = res.body.getReader();
	/** @type {Uint8Array[]} */
	const parts = [];
	let n = 0;
	for (;;) {
		/** @type {any} */
		let t;
		const stall = new Promise((_, rej) => { t = setTimeout(() => { ac.abort(); rej(new Error(`no data for ${idle / 1000} s`)); }, idle); });
		let r;
		try {
			r = await Promise.race([reader.read(), stall]);
		} finally {
			clearTimeout(t);
		}
		if (r.done) break;
		parts.push(r.value);
		n += r.value.length;
	}
	if (parts.length === 1) return parts[0];
	const out = new Uint8Array(n);
	let o = 0;
	for (const p of parts) { out.set(p, o); o += p.length; }
	return out;
}

/**
 * The loader of manifest files from the site: `load(entry)` fetches the
 * content by its hash from `base` (the manifest's directory), checks it
 * and resolves with its bytes; one request per content at a time (files
 * with the same content share it). A failure rejects with an Error
 * saying why (the program opening the file gets it); `onLine` gets one
 * line at the first failure and one when a fetch works again.
 * @param {string} base  the directory URL of the manifest (ends in '/')
 * @param {{ fetch?: typeof fetch, digest?: ((b: Uint8Array) => Promise<ArrayBuffer>) | null,
 *   onLine?: (line: string) => void, idle?: number }} [o]
 *   digest: SHA-256 (default crypto.subtle's when there is one); idle: IDLEMS
 * @returns {{ load: (e: import('./rootfiles.mjs').ManifestEntry) => Promise<Uint8Array>, stats: { fetches: number, bytes: number, failures: number }, readonly failing: boolean }}
 */
export function siteFiles(base, o = {}) {
	const f = o.fetch ?? globalThis.fetch;
	const subtle = globalThis.crypto?.subtle;
	const digest = o.digest !== undefined ? o.digest : subtle ? (/** @type {Uint8Array} */ b) => subtle.digest('SHA-256', b) : null;
	const onLine = o.onLine ?? (() => {});
	const idle = o.idle ?? IDLEMS;
	let failing = false;
	const stats = { fetches: 0, bytes: 0, failures: 0 };
	/** @type {Map<string, Promise<Uint8Array>>} */
	const inflight = new Map();
	/** @param {import('./rootfiles.mjs').ManifestEntry} e */
	async function get(e) {
		const ac = new AbortController();
		/** @type {any} */
		let t = setTimeout(() => ac.abort(new Error(`no answer for ${idle / 1000} s`)), idle);
		let res;
		try {
			res = await f(new URL(contentPath(e.hash), base).href, { signal: ac.signal });
		} catch (err) {
			throw ac.signal.aborted && ac.signal.reason ? ac.signal.reason : err;
		} finally {
			clearTimeout(t);
		}
		if (!res.ok) throw new Error(`HTTP ${res.status}`);
		const b = await readBody(res, ac, idle);
		return checkContent(e, b, digest);
	}
	return {
		stats,
		get failing() { return failing; },
		load(e) {
			let p = inflight.get(e.hash);
			if (!p) {
				stats.fetches++;
				p = get(e).finally(() => inflight.delete(e.hash));
				inflight.set(e.hash, p);
			}
			return p.then((b) => {
				stats.bytes += b.length;
				if (failing) {
					failing = false;
					onLine('9back: files are fetched from the site again');
				}
				return b;
			}, (err) => {
				stats.failures++;
				const why = reason(err);
				if (!failing) {
					failing = true;
					onLine(`9back: cannot fetch ${e.path} from the site (${why})`);
				}
				throw new Error(`cannot fetch it from the site: ${why}`);
			});
		},
	};
}
