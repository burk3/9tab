// SPDX-License-Identifier: MIT
/**
 * Grid parameters shared by the node pages (web/) and the Node CLI: grid
 * ids and join keys, the URL fragment that carries them, the join URL and
 * the kinds of node it can ask for, default node names, the device
 * summary a node announces, and the boot configuration a node's kernel
 * gets.
 *
 * Fragment (`#` part of a node or join URL, never the path or query):
 *   grid=<id>    grid id, base64url, >= 22 characters (128 random bits)
 *   key=<secret> join key, base64url, >= 22 characters (128 random bits)
 *   role=first|cpu|term
 *   name=<sysname>
 *   conf=<text>  extra boot configuration lines (URI-encoded, `\n`-separated)
 *   jit=0        run user code interpreted (default: with kwemu's JIT when
 *                this browser can; host/node.mjs chooseKernel)
 *   screen=0     a terminal stays a text console (default: a terminal in a
 *                browser gets a screen and runs rio; cpu and first nodes
 *                never have one)
 *   keys=raw     on a screen, every key goes as its scancode, characters
 *                too (kbdfs's US layout; key presses for games); by default
 *                keys that type a character go as that character
 *   direct=0     a page with a hub behind it sends every frame through the
 *                hub (default: nodes of the same browser are reached
 *                directly over BroadcastChannel; host/ether.mjs hybrid)
 *
 * Pure: no DOM, no I/O. Randomness comes from crypto.getRandomValues
 * unless a source is passed in.
 *
 * @module gridconf
 */

/** Roles a node can have. */
export const ROLES = Object.freeze(['first', 'cpu', 'term']);
/** Roles a join URL can ask for (there is one first node per grid). */
export const JOIN_ROLES = Object.freeze(['cpu', 'term']);
/**
 * @typedef {object} JoinKind  a kind of node the join panel offers
 * @property {string} id      the kind's name (the panel's radio value)
 * @property {string} label   what the panel calls it
 * @property {'cpu'|'term'} role  the node's role (a console terminal is a terminal)
 * @property {boolean} screen  whether the node gets a screen (false for a
 *   terminal: its join link says `screen=0`)
 * @property {string} about   one sentence on what it is
 */
/**
 * The kinds of node a join link can make, in the join panel's order, the
 * default first.
 * @type {readonly JoinKind[]}
 */
export const JOIN_KINDS = Object.freeze([
	Object.freeze({ id: 'term', label: 'terminal', role: /** @type {const} */ ('term'), screen: true,
		about: 'A screen running rio; wants a three-button mouse.' }),
	Object.freeze({ id: 'console', label: 'console terminal', role: /** @type {const} */ ('term'), screen: false,
		about: 'A text console with a prompt and no rio; good on a phone.' }),
	Object.freeze({ id: 'cpu', label: 'cpu server', role: /** @type {const} */ ('cpu'), screen: false,
		about: 'No screen of its own; the other nodes run programs on it.' }),
]);
/** Random bytes in a grid id and in a join key. */
export const ID_BYTES = 16;

/** Grid ids we accept: the hub's GRID_RE, and long enough to be unguessable. */
export const GRID_ID_RE = /^[A-Za-z0-9_-]{22,64}$/;
/** Join keys. */
export const KEY_RE = /^[A-Za-z0-9_-]{22,128}$/;
/** Node names (Plan 9 sysname: short, no spaces or slashes). */
export const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,26}$/;

/**
 * @typedef {'first'|'cpu'|'term'} Role
 * @typedef {(n: number) => Uint8Array} RandomSource  n random bytes
 *
 * @typedef {object} Fragment
 * @property {string|null} grid
 * @property {string|null} key
 * @property {Role|null} role
 * @property {string|null} name
 * @property {string} conf   extra boot configuration ('' if none)
 * @property {boolean} jit   false when the fragment says jit=0 (or false, off, no)
 * @property {boolean} screen  false when the fragment says screen=0 (or false, off, no)
 * @property {boolean} rawKeys  the fragment says keys=raw
 * @property {boolean} direct  false when the fragment says direct=0 (or false, off, no)
 * @property {boolean} ok    grid and key are both present and valid
 * @property {string[]} errors  what was present but invalid
 */

/** @type {RandomSource} */
const cryptoRandom = (n) => {
	const b = new Uint8Array(n);
	crypto.getRandomValues(b);
	return b;
};

/**
 * base64url without padding.
 * @param {Uint8Array} b
 */
export function base64url(b) {
	const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
	let s = '';
	let i = 0;
	for (; i + 2 < b.length; i += 3) {
		const v = (b[i] << 16) | (b[i + 1] << 8) | b[i + 2];
		s += A[v >> 18] + A[(v >> 12) & 63] + A[(v >> 6) & 63] + A[v & 63];
	}
	if (i + 1 === b.length) {
		const v = b[i] << 16;
		s += A[v >> 18] + A[(v >> 12) & 63];
	} else if (i + 2 === b.length) {
		const v = (b[i] << 16) | (b[i + 1] << 8);
		s += A[v >> 18] + A[(v >> 12) & 63] + A[(v >> 6) & 63];
	}
	return s;
}

/**
 * A new grid: a random id and a random join key, 128 bits each.
 * @param {RandomSource} [random]
 * @returns {{ grid: string, key: string }}
 */
export function newGrid(random = cryptoRandom) {
	const grid = base64url(random(ID_BYTES));
	const key = base64url(random(ID_BYTES));
	if (grid.length < 22 || key.length < 22) throw new Error('newGrid: random source returned too few bytes');
	return { grid, key };
}

/**
 * Read the grid parameters from a URL fragment (`location.hash`, with or
 * without its `#`). Unknown parameters are ignored.
 * @param {string} hash
 * @returns {Fragment}
 */
export function parseFragment(hash) {
	const s = String(hash ?? '').replace(/^#/, '');
	/** @type {Map<string, string>} */
	const kv = new Map();
	for (const part of s.split('&')) {
		if (!part) continue;
		const eq = part.indexOf('=');
		const k = eq < 0 ? part : part.slice(0, eq);
		const raw = eq < 0 ? '' : part.slice(eq + 1);
		let v;
		try {
			v = decodeURIComponent(raw);
		} catch {
			v = raw;
		}
		if (!kv.has(k)) kv.set(k, v);
	}
	/** @type {string[]} */
	const errors = [];
	/**
	 * @param {string} k @param {(v: string) => boolean} valid
	 * @returns {string|null}
	 */
	const take = (k, valid) => {
		if (!kv.has(k)) return null;
		const v = /** @type {string} */ (kv.get(k));
		if (valid(v)) return v;
		errors.push(k);
		return null;
	};
	const grid = take('grid', (v) => GRID_ID_RE.test(v));
	const key = take('key', (v) => KEY_RE.test(v));
	const role = /** @type {Role|null} */ (take('role', (v) => ROLES.includes(v)));
	const name = take('name', (v) => NAME_RE.test(v));
	const conf = cleanConf(kv.get('conf') ?? '');
	const jit = !/^(0|false|off|no)$/i.test(kv.get('jit') ?? '');
	const screen = !/^(0|false|off|no)$/i.test(kv.get('screen') ?? '');
	const rawKeys = kv.get('keys') === 'raw';
	const direct = !/^(0|false|off|no)$/i.test(kv.get('direct') ?? '');
	return { grid, key, role, name, conf, jit, screen, rawKeys, direct, ok: grid !== null && key !== null, errors };
}

/**
 * The fragment text (without `#`) for a set of parameters; empty ones are
 * left out, jit, screen and direct only when they are false (`jit=0`,
 * `screen=0`, `direct=0`), keys only when raw (`keys=raw`).
 * @param {{ grid?: string|null, key?: string|null, role?: string|null, name?: string|null, conf?: string|null, jit?: boolean, screen?: boolean, rawKeys?: boolean, direct?: boolean }} p
 */
export function toFragment(p) {
	const out = [];
	for (const k of /** @type {const} */ (['grid', 'key', 'role', 'name', 'conf'])) {
		const v = p[k];
		if (v) out.push(k + '=' + encodeURIComponent(v));
	}
	if (p.jit === false) out.push('jit=0');
	if (p.screen === false) out.push('screen=0');
	if (p.rawKeys) out.push('keys=raw');
	if (p.direct === false) out.push('direct=0');
	return out.join('&');
}

/**
 * The join URL for more nodes: `<base>join#grid=…&key=…&role=…`, then
 * `&screen=0` for a terminal when `p.screen` is false (a console
 * terminal; a cpu server never has a screen, so its link never says so).
 * `origin` is an origin (`http://10.0.0.5:8080`) or a base URL ending in
 * `/`; `page` is the join page relative to it (`join` on the hub server,
 * `join.html` on a plain static server).
 * @param {string} origin
 * @param {{ grid: string, key: string, role: string, screen?: boolean }} p
 * @param {string} [page]
 */
export function joinUrl(origin, p, page = 'join') {
	if (!GRID_ID_RE.test(p.grid)) throw new TypeError('joinUrl: bad grid id');
	if (!KEY_RE.test(p.key)) throw new TypeError('joinUrl: bad key');
	if (!JOIN_ROLES.includes(p.role)) throw new TypeError('joinUrl: role must be cpu or term');
	const base = /\/$/.test(origin) ? origin : origin + '/';
	const u = new URL(page, base);
	u.search = '';
	u.hash = '';
	const screen = p.role === 'term' && p.screen === false ? false : undefined;
	return u.href + '#' + toFragment({ grid: p.grid, key: p.key, role: p.role, screen });
}

/**
 * A default node name: `fs` for the first node, `cpu-xxxx` or `term-xxxx`
 * (16 random bits in hex) for the others.
 * @param {string} role
 * @param {RandomSource} [random]
 */
export function defaultName(role, random = cryptoRandom) {
	if (role === 'first') return 'fs';
	const prefix = role === 'cpu' ? 'cpu' : 'term';
	const b = random(2);
	return prefix + '-' + Array.from(b.subarray(0, 2), (x) => x.toString(16).padStart(2, '0')).join('');
}

/**
 * What this node tells the grid about its device: enough to recognise
 * "the phone" and "the laptop" in the grid panel, nothing more.
 * @param {{ navigator?: any, screen?: any }} [env]  defaults to globalThis
 * @returns {{ platform: string, browser: string, mobile: boolean, cores: number, touch: boolean, screen: string }}
 */
export function describeDevice(env = /** @type {any} */ (globalThis)) {
	const nav = env.navigator ?? {};
	const scr = env.screen;
	const ua = typeof nav.userAgent === 'string' ? nav.userAgent : '';
	const uad = nav.userAgentData;

	let platform = '';
	if (uad && typeof uad.platform === 'string' && uad.platform) platform = uad.platform;
	else if (/iPhone|iPad|iPod/.test(ua)) platform = 'iOS';
	else if (/Android/.test(ua)) platform = 'Android';
	else if (/CrOS/.test(ua)) platform = 'ChromeOS';
	else if (/Mac OS X|Macintosh/.test(ua)) platform = 'macOS';
	else if (/Windows/.test(ua)) platform = 'Windows';
	else if (/Linux/.test(ua)) platform = 'Linux';
	else if (/Node\.js/.test(ua)) platform = 'Node';

	let browser = '';
	if (uad && Array.isArray(uad.brands)) {
		const brands = uad.brands.filter((b) => b && typeof b.brand === 'string' && !/Not.?A.?Brand/i.test(b.brand));
		const pick = brands.find((b) => /Edge|Opera|Brave|Vivaldi|Samsung/i.test(b.brand))
			?? brands.find((b) => /Chrome/i.test(b.brand) && !/Chromium/i.test(b.brand))
			?? brands[0];
		if (pick) browser = `${pick.brand.replace(/^(Google|Microsoft) /, '')} ${pick.version}`.trim();
	}
	if (!browser) {
		let m;
		if ((m = /Edg(?:A|iOS)?\/(\d+)/.exec(ua))) browser = 'Edge ' + m[1];
		else if ((m = /(?:Firefox|FxiOS)\/(\d+)/.exec(ua))) browser = 'Firefox ' + m[1];
		else if ((m = /SamsungBrowser\/(\d+)/.exec(ua))) browser = 'Samsung Internet ' + m[1];
		else if ((m = /(?:Chrome|CriOS)\/(\d+)/.exec(ua))) browser = 'Chrome ' + m[1];
		else if ((m = /Version\/(\d+)[.\d]* (?:Mobile\/\S+ )?Safari\//.exec(ua))) browser = 'Safari ' + m[1];
		else if ((m = /Node\.js\/v?(\d+)/.exec(ua))) browser = 'Node ' + m[1];
	}

	const mobile = uad && typeof uad.mobile === 'boolean' ? uad.mobile : /Mobi|Android|iPhone|iPad/.test(ua);
	const cores = Number.isInteger(nav.hardwareConcurrency) ? nav.hardwareConcurrency : 0;
	const touch = (Number(nav.maxTouchPoints) || 0) > 0;
	const screen = scr && scr.width && scr.height ? `${Math.round(scr.width)}x${Math.round(scr.height)}` : '';
	return { platform, browser, mobile, cores, touch, screen };
}

/**
 * One line of the device summary for the grid panel.
 * @param {any} d  a device object from a hello
 */
export function deviceSummary(d) {
	if (!d || typeof d !== 'object') return '';
	const parts = [];
	const str = (v) => (typeof v === 'string' ? v.slice(0, 40) : '');
	if (typeof d.ip === 'string' && /^\d{1,3}(\.\d{1,3}){3}$/.test(d.ip)) parts.push(d.ip);
	if (str(d.browser)) parts.push(str(d.browser));
	if (str(d.platform)) parts.push(str(d.platform));
	if (Number.isInteger(d.cores) && d.cores > 0) parts.push(d.cores + (d.cores === 1 ? ' core' : ' cores'));
	if (d.touch === true) parts.push('touch');
	if (str(d.screen)) parts.push(str(d.screen).replace('x', '×'));
	return parts.join(' · ');
}

/**
 * Keep only well-formed configuration lines: `key=value`, no control
 * characters, no comments or blank lines.
 * @param {string} text
 */
export function cleanConf(text) {
	return String(text ?? '')
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter((l) => /^[^=#\s][^=\s]*=[^\x00-\x1f\x7f]*$/.test(l))
		.join('\n');
}

/**
 * Whether a node gets a screen: a terminal does, unless told not to
 * (`screen=0`); the first node and cpu servers never do.
 * @param {{ role: string, screen?: boolean }} p
 */
export const wantsScreen = (p) => p.role === 'term' && p.screen !== false;

/**
 * The kernel boot configuration (plan9.ini style) of a node. The console
 * is the uart (`console=0`: kbdfs reads /dev/eia0) unless the node has
 * a screen (`screen`, a terminal's), whose kbdfs reads the keyboard.
 * @param {{ role: string, name: string, grid: string, key: string, conf?: string, screen?: boolean }} p
 * @returns {string}  `key=value` lines, each ending in `\n`
 */
export function nodeConf(p) {
	if (!ROLES.includes(p.role)) throw new TypeError('nodeConf: role must be first, cpu or term');
	if (!NAME_RE.test(p.name)) throw new TypeError('nodeConf: bad node name');
	if (!GRID_ID_RE.test(p.grid)) throw new TypeError('nodeConf: bad grid id');
	if (!KEY_RE.test(p.key)) throw new TypeError('nodeConf: bad key');
	if (p.screen && p.role !== 'term') throw new TypeError('nodeConf: only a terminal has a screen');
	const lines = [
		...(p.screen ? [] : ['console=0']),
		'sysname=' + p.name,
		'service=' + (p.role === 'term' ? 'terminal' : 'cpu'),
		'user=glenda',
	];
	// the first node boots the stock way onto the root it serves itself
	// (bootrc's host method, #Z/9p), its machine key in #Z/nvram
	if (p.role === 'first') lines.push('nobootprompt=host', 'nvram=#Z/nvram');
	// the others boot diskless from it: DHCP, then its root over TLS
	// authenticated with the join key's dp9ik key (#Z/nvram); bootrc
	// gives up after bootretry tries and powers off
	else lines.push('nobootprompt=tls', 'nvram=#Z/nvram', 'bootretry=3', 'nora6=1');
	lines.push('grid=' + p.grid, 'gridrole=' + p.role, 'gridkey=' + p.key);
	const extra = cleanConf(p.conf ?? '');
	if (extra) lines.push(...extra.split('\n'));
	return lines.join('\n') + '\n';
}
