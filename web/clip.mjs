// SPDX-License-Identifier: MIT
/**
 * The node's snarf on the page (AGENTS.md "Who gets a screen"): the
 * `clipboard` toggle and its panel, a plain text box holding the node's
 * snarf text (rio's snarf and paste, /dev/snarf). What the user puts in
 * the box goes to the node with Send; Copy puts the box on this device's
 * clipboard from the click (execCommand('copy') where there is no
 * clipboard API). The logic, the permission gate and the refusals, is
 * ClipSync (host/clip.mjs); this file is only its view.
 *
 * @module web/clip
 */

import { ClipSync, AUTOKEY } from '../host/clip.mjs';

/** @param {string} tag @param {Record<string, any>} [attrs] @param {...(Node|string)} kids */
function h(tag, attrs = {}, ...kids) {
	const e = document.createElement(tag);
	for (const [k, v] of Object.entries(attrs)) {
		if (k === 'class') e.className = v;
		else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
		else e.setAttribute(k, String(v));
	}
	e.append(...kids);
	return e;
}

function remembered() {
	try {
		return localStorage.getItem(AUTOKEY) === '1';
	} catch {
		return false;
	}
}

/** @param {boolean} on */
function remember(on) {
	try {
		if (on) localStorage.setItem(AUTOKEY, '1');
		else localStorage.removeItem(AUTOKEY);
	} catch { /* not kept: the user turns it on again next time */ }
}

/**
 * @param {{ send: (text: string) => void }} o  send: the node's new snarf text (the worker's `snarf`)
 */
export function clipView(o) {
	const toggle = h('button', { type: 'button', class: 'cliptoggle', 'aria-expanded': 'false', title: "The node's snarf: copy and paste with this device" }, 'clipboard');
	const box = /** @type {HTMLTextAreaElement} */ (h('textarea', {
		class: 'cliptext', rows: '4', spellcheck: 'false', autocapitalize: 'off', autocomplete: 'off',
		'aria-label': "The node's snarf text",
	}));
	const status = h('span', { class: 'clipstatus', 'aria-live': 'polite' });
	const sendBtn = h('button', { type: 'button', onclick: () => { clip.fromPanel(box.value); edited = false; } }, 'Give to the node');
	const copyBtn = h('button', { type: 'button', onclick: copy }, 'Copy to this device');
	const autoBtn = h('button', { type: 'button', onclick: () => clip.enable() }, 'Paste from this device');
	const stopBtn = h('button', { type: 'button', onclick: () => clip.disable() }, 'Stop');
	const autoNote = h('p', { class: 'fine' });
	const panel = h('section', { class: 'clippanel', 'aria-label': 'Clipboard' },
		h('p', { class: 'fine' }, "The node's snarf: what rio's snarf puts there and its paste takes. "
			+ 'Put text in the box and give it to the node, then paste it in rio; Copy puts the box on this device’s clipboard.'),
		box,
		h('div', { class: 'cliprow' }, sendBtn, copyBtn, status),
		h('div', { class: 'cliprow' }, autoBtn, stopBtn),
		autoNote);
	panel.hidden = true;

	/** the user changed the box since the node's text was put in it */
	let edited = false;
	box.addEventListener('input', () => { edited = true; });

	const clip = new ClipSync({
		clipboard: navigator.clipboard,
		permissions: navigator.permissions,
		secure: globalThis.isSecureContext !== false,
		auto: remembered(),
		remember,
		send: o.send,
		onChange: render,
	});

	/** @param {import('../host/clip.mjs').ClipState} s */
	function render(s) {
		if (!edited && box.value !== s.text) box.value = s.text;
		toggle.textContent = s.waiting ? 'clipboard · text waiting' : 'clipboard';
		toggle.classList.toggle('waiting', s.waiting);
		status.textContent = s.why;
		autoBtn.hidden = s.auto;
		stopBtn.hidden = !s.auto;
		autoNote.textContent = !s.auto
			? 'Paste from this device reads this device’s clipboard into the node now, and again by itself each time you click the screen, where the browser allows it (it may ask you first).'
			: s.read === 'granted'
				? 'This device’s clipboard goes to the node each time you click the screen or come back to this window.'
				: 'This browser does not let the page read the clipboard by itself: use Paste from this device each time.';
	}
	render(clip.state);
	clip.permission();

	async function copy() {
		const text = box.value;
		const cb = globalThis.isSecureContext !== false ? navigator.clipboard : undefined;
		let ok = false;
		if (cb?.writeText) {
			try {
				await cb.writeText(text);
				ok = true;
			} catch { /* the old way, below */ }
		}
		if (!ok) {
			box.focus();
			box.select();
			try { ok = document.execCommand('copy'); } catch { ok = false; }
		}
		if (ok && text === clip.state.text) clip.copied();
		else status.textContent = ok ? 'copied to this device' : 'the browser refused: the text is selected, copy it yourself';
	}

	/** @param {boolean} on */
	function show(on) {
		panel.hidden = !on;
		toggle.setAttribute('aria-expanded', String(on));
		toggle.classList.toggle('open', on);
	}
	toggle.addEventListener('click', () => show(panel.hidden));

	/** read the host clipboard into the node when that is silent (the screen, the console, the window) */
	const sync = () => { clip.sync(); };
	addEventListener('focus', sync);
	/** the screen's or the console's own focus and clicks, not the panel's (it may lie over the screen) */
	/** @param {Event} e */
	const syncOn = (e) => { if (!panel.contains(/** @type {Node} */ (e.target))) sync(); };

	return {
		toggle, panel, show,
		/** the worker's `snarf`: the node's new text */
		/** @param {string} text */
		fromNode(text) {
			edited = false;
			clip.fromNode(text);
		},
		/** read the host clipboard into the node, on these elements' focus and pointer down */
		/** @param {HTMLElement} el */
		watch(el) {
			el.addEventListener('focusin', syncOn);
			el.addEventListener('pointerdown', syncOn, true);
		},
	};
}
