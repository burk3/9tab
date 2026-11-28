// SPDX-License-Identifier: MIT
/**
 * The 9back site: the front door (web/index.html with no grid in the
 * fragment), the node view (index.html or join.html with a grid), and the
 * good-tab behaviour around it. One node per tab, run by
 * web/node-worker.mjs. All state is in the URL fragment (host/gridconf.mjs).
 * A terminal has a screen (web/screen.mjs) and runs rio, unless the
 * fragment says screen=0; its console text is then a log behind a toggle.
 */

import {
	newGrid, parseFragment, toFragment, joinUrl, defaultName, describeDevice, deviceSummary, nodeConf, JOIN_ROLES, wantsScreen,
} from '../host/gridconf.mjs';
import { screenView } from './screen.mjs';
import { encodeQR, qrToSvg } from '../host/qr.mjs';
import { checkSupport, renderSupport } from './support.mjs';
import { Console } from './console.mjs';

const app = /** @type {HTMLElement} */ (document.getElementById('app'));
const page = document.body.dataset.page === 'join' ? 'join' : 'index';

const ROLE_LABEL = { first: 'first node', cpu: 'cpu server', term: 'terminal' };

/** @param {string} tag @param {Record<string, any>} [attrs] @param {...(Node|string|null|undefined|false)} kids */
function h(tag, attrs = {}, ...kids) {
	const e = document.createElement(tag);
	for (const [k, v] of Object.entries(attrs)) {
		if (v === undefined || v === null || v === false) continue;
		if (k === 'class') e.className = v;
		else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
		else if (v === true) e.setAttribute(k, '');
		else e.setAttribute(k, String(v));
	}
	for (const c of kids) if (c !== null && c !== undefined && c !== false) e.append(c);
	return e;
}

/** @param {number} ms */
function duration(ms) {
	const s = Math.max(0, Math.floor(ms / 1000));
	if (s < 60) return s + 's';
	const m = Math.floor(s / 60);
	if (m < 60) return m + 'm ' + String(s % 60).padStart(2, '0') + 's';
	const hh = Math.floor(m / 60);
	if (hh < 48) return hh + 'h ' + String(m % 60).padStart(2, '0') + 'm';
	return Math.floor(hh / 24) + 'd ' + (hh % 24) + 'h';
}

/** @param {string} grid */
const shortGrid = (grid) => grid.slice(0, 8);

/**
 * Is a hub server behind this origin? It answers /api/grid/<id> with JSON.
 * @param {string} grid
 */
async function detectHub(grid) {
	if (!/^https?:$/.test(location.protocol)) return false;
	const ac = new AbortController();
	const timer = setTimeout(() => ac.abort(), 2500);
	try {
		const r = await fetch(location.origin + '/api/grid/' + encodeURIComponent(grid), { cache: 'no-store', signal: ac.signal });
		if (!r.ok || !/json/.test(r.headers.get('content-type') ?? '')) return false;
		const j = await r.json();
		return !!j && Array.isArray(j.peers);
	} catch {
		return false;
	} finally {
		clearTimeout(timer);
	}
}

// ---- the front door ----

/** @param {import('../host/gridconf.mjs').Fragment} f */
async function landing(f) {
	document.title = '9back';
	const status = h('p', { class: 'checking' }, 'Checking this browser…');
	const start = h('button', { class: 'primary', type: 'button', disabled: true }, 'Start a grid');
	const errs = f.errors.length
		? h('p', { class: 'warn', role: 'alert' }, `The link's ${f.errors.join(', ')} ${f.errors.length > 1 ? 'are' : 'is'} not valid, so no grid was joined.`)
		: null;
	const view = h('main', { class: 'door' },
		h('header', { class: 'tag' }, h('span', { class: 'brand' }, '9back')),
		h('section', { class: 'body', 'aria-labelledby': 'door-h' },
			h('h1', { id: 'door-h' }, 'Plan 9 in a tab'),
			errs,
			h('p', {}, '9back is the 9front kernel compiled to WebAssembly. Each browser tab is one Plan 9 machine.'),
			h('p', {}, 'Start a grid and this tab becomes its first node: the file server, auth server and DHCP server '
				+ 'for every node that joins. Other tabs, laptops and phones join by opening a link or scanning its QR code; '
				+ 'the hub server only switches their ethernet frames. The cluster lives in the tabs.'),
			h('div', { class: 'actions' }, start),
			status,
			h('p', { class: 'fine' }, 'Closing the first node’s tab ends the grid. Nothing is stored: a grid lasts as long as its tabs.'),
		),
	);
	app.replaceChildren(view);
	start.addEventListener('click', () => {
		const { grid, key } = newGrid();
		const p = { grid, key, role: 'first', name: defaultName('first'), conf: f.conf, jit: f.jit, screen: f.screen };
		history.replaceState(null, '', '#' + toFragment(p));
		current = location.hash;
		runNode(p, true);
	});
	const rep = await checkSupport({ first: true });
	if (rep.ok) {
		status.remove();
		start.disabled = false;
		start.focus();
	} else {
		status.replaceWith(renderSupport(rep));
		start.remove();
	}
}

/** @param {string} text */
function joinProblem(text) {
	document.title = '9back';
	const home = new URL('./', location.href).href;
	app.replaceChildren(h('main', { class: 'door' },
		h('header', { class: 'tag' }, h('span', { class: 'brand' }, '9back')),
		h('section', { class: 'body' },
			h('h1', {}, 'This join link is incomplete'),
			h('p', {}, text),
			h('p', {}, 'Ask for the link again (any node of the grid shows it under “join”), or ',
				h('a', { href: home }, 'start a grid of your own'), '.'))));
}

// ---- the node ----

/**
 * @param {{ grid: string, key: string, role: string, name: string, conf: string, jit?: boolean, screen?: boolean }} p
 * @param {boolean} fresh  this tab just created the grid
 */
async function runNode(p, fresh) {
	document.title = `${p.name} · 9back`;
	app.replaceChildren(h('main', { class: 'door' }, h('header', { class: 'tag' }, h('span', { class: 'brand' }, '9back')),
		h('section', { class: 'body' }, h('p', { class: 'checking' }, 'Checking this browser…'))));
	const [rep, hub] = await Promise.all([checkSupport({ first: p.role === 'first' }), detectHub(p.grid)]);
	if (!rep.ok) {
		app.replaceChildren(h('main', { class: 'door' }, h('header', { class: 'tag' }, h('span', { class: 'brand' }, '9back')),
			h('section', { class: 'body' }, renderSupport(rep))));
		return;
	}
	const graphical = wantsScreen(p);
	const scr = graphical ? screenView() : null;
	const ui = nodeView(p, hub, fresh, scr);
	app.replaceChildren(ui.root);
	const cons = new Console(ui.consoleEl, { onInput: (d) => worker.postMessage({ t: 'input', data: d }) });
	const device = describeDevice();
	const st = { state: 'loading', message: '', net: 'connecting', mac: '', peers: /** @type {any[]} */ ([]), me: '', stats: /** @type {any} */ (null), progress: '', kernel: '' };

	const worker = new Worker(new URL('node-worker.mjs', import.meta.url), { type: 'module', name: `9back ${p.name}` });
	worker.onerror = (e) => {
		e.preventDefault?.();
		setState('failed', 'the node worker did not start' + (e.message ? ': ' + e.message : ''));
	};
	worker.onmessage = (ev) => {
		const m = ev.data;
		switch (m.t) {
		case 'cursor':
		case 'blit':
			scr?.message(m);
			break;
		case 'cons':
			if (m.dropped) cons.note(`[${m.dropped} bytes of console output dropped]`);
			cons.write(m.data, () => worker.postMessage({ t: 'ack' }));
			break;
		case 'note':
			cons.note(m.text);
			break;
		case 'state':
			setState(m.state, m.message ?? '');
			break;
		case 'progress':
			st.progress = m.total ? `kernel ${Math.round((100 * m.got) / m.total)}%` : '';
			renderStatus();
			break;
		case 'kernel':
			st.kernel = m.jit ? 'JIT' : 'interpreter';
			renderStatus();
			break;
		case 'stats':
			st.stats = m;
			renderStatus();
			break;
		case 'net':
			st.net = m.state;
			st.mac = m.mac;
			st.portId = m.id;
			ui.setNet(hub, st.net);
			break;
		case 'peers':
			st.peers = Array.isArray(m.peers) ? m.peers : [];
			st.me = m.me;
			ui.setPeers(st.peers, st.me);
			break;
		}
	};
	/* the screen's size is its box's now, fixed for the life of the kernel */
	const screen = scr ? scr.attach((m, t) => worker.postMessage(m, t ?? [])) : undefined;
	worker.postMessage({
		t: 'start', role: p.role, name: p.name, grid: p.grid,
		conf: nodeConf({ role: p.role, name: p.name, grid: p.grid, key: p.key, conf: p.conf, screen: graphical }),
		transport: hub ? 'ws' : 'bc', origin: location.origin, jit: p.jit !== false,
		hello: { name: p.name, role: p.role, device },
		screen,
	}, screen?.canvas ? [screen.canvas] : []);
	cons.note(`9back: node ${p.name} (${ROLE_LABEL[p.role]}) in grid ${shortGrid(p.grid)}, `
		+ (hub ? 'over the hub server' : 'this browser only (no hub server)')
		+ (screen ? `; screen ${screen.width}×${screen.height}` : ''));
	ui.setNet(hub, 'connecting');

	/** @param {string} s @param {string} [msg] */
	function setState(s, msg = '') {
		st.state = s;
		st.message = msg;
		if (s !== 'loading') st.progress = '';
		const text = {
			loading: 'loading', booting: 'booting', running: 'running', halted: 'halted', stopped: 'stopped',
			panicked: 'panicked', trapped: 'crashed', failed: 'failed',
		}[s] ?? s;
		ui.kstate.textContent = 'kernel ' + text + (msg ? ': ' + msg : '');
		ui.kstate.dataset.state = s;
		if (s === 'panicked' || s === 'trapped' || s === 'failed') {
			cons.note(`9back: kernel ${text}${msg ? ': ' + msg : ''}`);
			/* nothing on the screen says why: show the log */
			if (scr) ui.showLog(true);
		}
		renderStatus();
	}

	function renderStatus() {
		const s = st.stats;
		const bits = [];
		if (st.progress) bits.push(st.progress);
		if (st.kernel) bits.push(st.kernel);
		if (s && s.uptime) bits.push('up ' + duration(s.uptime));
		if (s && s.kernel) {
			const k = s.kernel;
			bits.push(`switches ${k.switches}`, `stacks ${k.started - k.freed + 1}`, `idles ${k.idles}`, `yields ${k.yields}`);
		}
		if (s && s.ether) bits.push(`ether tx ${s.ether.txFrames} rx ${s.ether.rxFrames}`);
		ui.counters.textContent = bits.join(' · ');
	}

	setInterval(() => ui.setPeers(st.peers, st.me), 5000);

	// good-tab behaviour
	/** @type {any} */
	let lock = null;
	async function wake() {
		if (document.visibilityState !== 'visible' || !('wakeLock' in navigator) || !isSecureContext || lock) return;
		try {
			lock = await /** @type {any} */ (navigator).wakeLock.request('screen');
			lock.addEventListener('release', () => { lock = null; });
		} catch { /* not allowed now: fine */ }
	}
	let hiddenAt = document.visibilityState === 'hidden' ? performance.now() : 0;
	document.addEventListener('visibilitychange', () => {
		if (document.visibilityState === 'hidden') {
			hiddenAt = performance.now();
			return;
		}
		worker.postMessage({ t: 'visible' });
		wake();
		const away = hiddenAt ? performance.now() - hiddenAt : 0;
		hiddenAt = 0;
		if (away > 2000) ui.backgrounded(away);
	});
	wake();
	addEventListener('pagehide', () => {
		worker.postMessage({ t: 'close' });
		// the worker may be gone before it says bye: on BroadcastChannel, say it for it
		if (!hub && st.portId) {
			try {
				const bc = new BroadcastChannel('9back.grid.' + p.grid);
				bc.postMessage({ t: 'bye', id: st.portId });
				bc.close();
			} catch {}
		}
	});
	addEventListener('pageshow', (e) => { if (e.persisted) location.reload(); });
	if (p.role === 'first') {
		addEventListener('beforeunload', (e) => {
			e.preventDefault();
			e.returnValue = '';
		});
	}
	if (scr) scr.focus();
	else cons.focus();
}

/**
 * Build the node view.
 * @param {{ grid: string, key: string, role: string, name: string }} p
 * @param {boolean} hub
 * @param {boolean} fresh
 * @param {import('./screen.mjs').ScreenView|null} scr  a terminal's screen
 */
function nodeView(p, hub, fresh, scr) {
	const consoleEl = h('section', { 'aria-label': scr ? 'Kernel log' : 'Console' });
	/* a screen: the canvas, with the console as a log behind a toggle */
	const logBtn = h('button', { type: 'button', class: 'logtoggle', 'aria-pressed': 'false', onclick: () => showLog(consoleEl.hidden) }, 'log');
	const kbdBtn = h('button', { type: 'button', class: 'kbd', title: 'Bring up the keyboard', onclick: () => scr?.keyboard() }, 'keyboard');
	const fullBtn = h('button', { type: 'button', title: 'Full screen; the page then takes keys such as Ctrl-W where the browser allows', onclick: full }, 'full screen');
	const screenBar = scr ? h('div', { class: 'screenbar', role: 'toolbar', 'aria-label': 'Screen' }, logBtn, kbdBtn, fullBtn) : null;
	if (scr) {
		consoleEl.hidden = true;
		consoleEl.classList.add('log');
	}
	/** @param {boolean} on */
	function showLog(on) {
		if (!scr) return;
		consoleEl.hidden = !on;
		scr.root.hidden = on;
		logBtn.setAttribute('aria-pressed', String(on));
		logBtn.textContent = on ? 'screen' : 'log';
		if (!on) scr.focus();
	}
	async function full() {
		const el = scr?.root;
		if (!el) return;
		try {
			if (document.fullscreenElement) await document.exitFullscreen();
			else {
				await el.requestFullscreen({ navigationUI: 'hide' });
				/* Chromium: keys like Ctrl-W reach the page while fullscreen */
				await /** @type {any} */ (navigator).keyboard?.lock?.();
				scr?.focus();
			}
		} catch { /* not allowed here */ }
	}
	const kstate = h('span', { class: 'kstate', role: 'status', 'aria-live': 'polite', 'data-state': 'loading' }, 'kernel loading');
	const counters = h('span', { class: 'counters' });
	const net = h('span', { class: 'net' });
	const notice = h('div', { class: 'notice', hidden: true });

	// join panel
	let joinRole = 'term';
	const base = hub ? location.origin : new URL('./', location.href).href;
	const joinPage = hub ? 'join' : 'join.html';
	const qr = h('div', { class: 'qr', role: 'img' });
	const urlBox = /** @type {HTMLInputElement} */ (h('input', { class: 'url', type: 'text', readonly: true, 'aria-label': 'Join link', spellcheck: 'false' }));
	const copied = h('span', { class: 'copied', 'aria-live': 'polite' });
	const roleRadios = h('fieldset', { class: 'roles' }, h('legend', {}, 'The new node is a'),
		...JOIN_ROLES.map((r) => h('label', {},
			h('input', { type: 'radio', name: 'joinrole', value: r, checked: r === joinRole, onchange: () => { joinRole = r; renderJoin(); } }),
			' ', ROLE_LABEL[r])));
	const reach = h('p', { class: 'fine' });
	const joinPanel = h('details', { class: 'panel join', open: p.role === 'first' || undefined },
		h('summary', {}, h('span', { class: 'ptitle' }, 'join'), h('span', { class: 'pnote' }, 'add a node')),
		h('div', { class: 'pbody' },
			roleRadios,
			qr,
			h('div', { class: 'urlrow' }, urlBox,
				h('button', { type: 'button', onclick: copy }, 'Copy')),
			copied,
			h('button', { type: 'button', class: 'primary wide', onclick: () => window.open(link(), '_blank', 'noopener') },
				'Open another node in a new tab'),
			reach));
	function link() {
		return joinUrl(base, { grid: p.grid, key: p.key, role: joinRole }, joinPage);
	}
	function renderJoin() {
		const u = link();
		urlBox.value = u;
		qr.innerHTML = qrToSvg(encodeQR(u, { ecl: 'M' }), { border: 4 });
		qr.setAttribute('aria-label', `QR code of the join link for a ${ROLE_LABEL[joinRole]}`);
		if (!hub) reach.textContent = 'There is no hub server behind this page, so only tabs of this browser can join (over BroadcastChannel). '
			+ 'Run node server/hub.mjs to let other devices in.';
		else if (/^(localhost|127\.|\[::1\])/.test(location.host))
			reach.textContent = 'This page is open as localhost, which a phone cannot reach: open it by the LAN address the hub server prints '
				+ 'to get a link phones can use.';
		else reach.textContent = 'Scan the code with a phone, or open the link on any device that can reach this server.';
	}
	async function copy() {
		const u = link();
		try {
			await navigator.clipboard.writeText(u);
		} catch {
			urlBox.select();
			try { document.execCommand('copy'); } catch { /* the text is selected for the user */ }
		}
		copied.textContent = 'Copied.';
		setTimeout(() => { copied.textContent = ''; }, 2000);
	}
	renderJoin();

	// grid panel
	const count = h('span', { class: 'pnote' });
	const peerList = h('ul', { class: 'peers' });
	const gridWarn = h('p', { class: 'warn', hidden: true });
	const gridPanel = h('details', { class: 'panel grid', open: true },
		h('summary', {}, h('span', { class: 'ptitle' }, 'grid'), count),
		h('div', { class: 'pbody' }, h('p', { class: 'transport' }, net), gridWarn, peerList));

	const main = h('main', { class: 'node' + (fresh ? ' fresh' : '') },
		h('div', { class: 'cpane' + (scr ? ' graphical' : '') }, screenBar, scr?.root, consoleEl, h('div', { class: 'status' }, kstate, counters)),
		h('aside', { class: 'side', 'aria-label': 'Grid' }, joinPanel, gridPanel));
	joinPanel.querySelector('summary')?.addEventListener('click', () => main.classList.remove('fresh'));

	const root = h('div', { class: 'nodeview' },
		h('header', { class: 'tag' },
			h('span', { class: 'brand' }, '9back'),
			h('span', { class: 'who' }, h('b', {}, p.name), ' ', ROLE_LABEL[p.role]),
			h('span', { class: 'gridid', title: 'grid id ' + p.grid }, 'grid ' + shortGrid(p.grid))),
		notice,
		main);

	return {
		root, consoleEl, kstate, counters, showLog,
		/** @param {boolean} hubbed @param {string} state */
		setNet(hubbed, state) {
			net.textContent = (hubbed ? 'hub server' : 'this browser only (BroadcastChannel)') + ' · '
				+ (state === 'open' ? 'connected' : state === 'connecting' ? 'connecting…' : 'disconnected');
			net.dataset.state = state;
		},
		/** @param {any[]} peers @param {string} me */
		setPeers(peers, me) {
			count.textContent = peers.length === 1 ? '1 node' : `${peers.length} nodes`;
			const now = Date.now();
			const firsts = peers.filter((q) => q.role === 'first').length;
			gridWarn.hidden = firsts <= 1;
			gridWarn.textContent = `${firsts} nodes claim to be this grid's first node; only one can serve it.`;
			if (peers.length > 1) main.classList.remove('fresh');
			peerList.replaceChildren(...peers.map((q) => {
				const isMe = q.mac === me;
				const ip = q.device && typeof q.device.ip === 'string' ? q.device.ip : '';
				return h('li', { class: isMe ? 'me' : '' },
					h('div', { class: 'l1' },
						h('b', {}, q.name || '(unnamed)'),
						' ', h('span', { class: 'role' }, ROLE_LABEL[q.role] ?? (q.role || '?')),
						ip ? h('span', { class: 'ip' }, ip) : null,
						isMe ? h('span', { class: 'mark' }, 'this tab') : null),
					h('div', { class: 'l2' },
						[deviceSummary(q.device), 'here ' + duration(now - (Number(q.since) || now))].filter(Boolean).join(' · ')));
			}));
		},
		/** @param {number} away */
		backgrounded(away) {
			notice.replaceChildren(
				h('span', {}, `This tab was in the background for ${duration(away)}; the browser may have slowed or paused this node meanwhile.`),
				h('button', { type: 'button', onclick: () => { notice.hidden = true; } }, 'OK'));
			notice.hidden = false;
		},
	};
}

// ---- start ----

let current = location.hash;
addEventListener('hashchange', () => {
	if (location.hash !== current) location.reload();
});

const f = parseFragment(location.hash);
if (page === 'join') {
	if (!f.ok) joinProblem(f.errors.length ? `Its ${f.errors.join(', ')} ${f.errors.length > 1 ? 'are' : 'is'} not valid.` : 'It has no grid id or key.');
	else {
		const role = f.role && JOIN_ROLES.includes(f.role) ? f.role : 'term';
		const name = f.name ?? defaultName(role);
		const p = { grid: f.grid, key: f.key, role, name, conf: f.conf, jit: f.jit, screen: f.screen };
		history.replaceState(null, '', '#' + toFragment(p));
		current = location.hash;
		runNode(/** @type {any} */ (p), false);
	}
} else if (f.ok) {
	const role = f.role ?? 'term';
	const name = f.name ?? defaultName(role);
	const p = { grid: f.grid, key: f.key, role, name, conf: f.conf, jit: f.jit, screen: f.screen };
	if (!f.name || !f.role) history.replaceState(null, '', '#' + toFragment(p));
	current = location.hash;
	runNode(/** @type {any} */ (p), false);
} else {
	landing(f);
}
