// SPDX-License-Identifier: MIT
/**
 * The Cloudflare hub's Worker (cf/hub/wrangler.jsonc). Static assets
 * (build/cf/hub/, staged by tools/mkcf.mjs) are served by Cloudflare
 * without running this code; the Worker runs first only for the two
 * dynamic prefixes (`run_worker_first`):
 *
 *   GET /ether/<grid>      WebSocket, to the grid's Durable Object
 *                          (cf/hub/grid.mjs). The upgrade must come from a
 *                          page of this origin, or carry no Origin header
 *                          (the Node CLI); another site's page is accepted
 *                          and closed at once with 4003 and its reason.
 *   GET /api/grid/<grid>   {"grid","peers"}, from the same object.
 *
 * Grid ids outside GRID_RE get 400, a plain GET of /ether/<grid> 426, as
 * from the Node hub (server/hub.mjs).
 *
 * @module cf/hub/worker
 */

import { GRID_RE, CLOSE } from '../../server/switch.mjs';

export { GridHub } from './grid.mjs';

/** @param {number} status @param {string} text */
const plain = (status, text) => new Response(text, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' } });

/**
 * Accept a WebSocket here and close it at once with a code and reason
 * the node's console shows (host/ether.mjs onrefused).
 * @param {number} code @param {string} reason
 */
function refuse(code, reason) {
	const [client, server] = Object.values(new /** @type {any} */ (globalThis).WebSocketPair());
	server.accept();
	server.close(code, reason);
	return new Response(null, { status: 101, webSocket: client });
}

/**
 * Is the upgrade from a page of this site (or from no page at all)?
 * @param {Request} req @param {URL} url
 */
export function originOk(req, url) {
	const o = req.headers.get('Origin');
	if (o === null || o === url.origin) return true;
	/* wrangler dev rewrites the URL to the route's host; the Host header stays the one the browser used */
	try {
		const u = new URL(o);
		return u.protocol === url.protocol && u.host === req.headers.get('Host');
	} catch {
		return false;
	}
}

export default {
	/** @param {Request} req @param {any} env */
	async fetch(req, env) {
		const url = new URL(req.url);
		const m = /^\/(ether|api\/grid)\/([^/]+)$/.exec(url.pathname);
		if (!m) return plain(404, 'not found\n');
		let gid;
		try { gid = decodeURIComponent(m[2]); } catch { return plain(400, 'bad grid id\n'); }
		if (!GRID_RE.test(gid)) return plain(400, 'bad grid id\n');
		if (req.method !== 'GET' && req.method !== 'HEAD') return new Response('method not allowed\n', { status: 405, headers: { Allow: 'GET, HEAD' } });
		if (m[1] === 'ether') {
			if (req.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return plain(426, 'WebSocket endpoint\n');
			if (!originOk(req, url)) return refuse(CLOSE.ORIGIN, `this hub serves the pages of ${url.origin} only`);
		}
		const stub = env.GRIDS.get(env.GRIDS.idFromName(gid));
		return stub.fetch(req);
	},
};
