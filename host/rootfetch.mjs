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
 * static host without the tar, or serving it as it is (22 MiB), or with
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
 * @module rootfetch
 */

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
