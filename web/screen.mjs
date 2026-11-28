// SPDX-License-Identifier: MIT
/**
 * A terminal's screen on the page: the canvas the node's worker draws
 * (an OffscreenCanvas transferred to it, or rectangles it posts back where
 * there is none), the Plan 9 cursor as the canvas's CSS cursor, and input
 * turned into what the kernel takes (host/kernel.mjs): absolute mouse
 * positions and buttons; keys that type a character (by the browser's own
 * layout), a phone's soft keyboard and pastes as text, typed as runes; other
 * keys (Enter, arrows, modifiers, Ctrl-letter) as KeyboardEvent codes, which
 * the kernel side makes PS/2 scancodes for kbdfs (KeyMapper in
 * host/screen.mjs; with keys=raw every key is a scancode).
 *
 * Mouse: buttons 1, 2, 3 are the left, middle and right buttons (the
 * context menu is suppressed), the wheel is buttons 4 and 5. Touch: a tap
 * is a button 1 click, a touch that moves is a button 1 drag, a long press
 * is button 3 (rio's menu: slide to an item, lift to choose it).
 *
 * @module web/screen
 */

import { fitScreen, cursorImage, SCROLLUP, SCROLLDOWN, KeyMapper } from '../host/screen.mjs';

/** A touch held this long without moving is button 3. */
const LONGPRESS = 450;
/** A touch that moves farther than this (CSS px) before then is a drag. */
const SLOP = 8;
/** Wheel delta (pixels) per scroll button click. */
const WHEELSTEP = 48;

/**
 * @typedef {object} ScreenView
 * @property {HTMLElement} root
 * @property {(post: (m: any, transfer?: Transferable[]) => void) => { width: number, height: number, canvas?: OffscreenCanvas }} attach
 *   size the canvas to its box (fixed from then on) and wire input; what the worker's start message carries
 * @property {(m: any) => void} message  a worker message for the screen (cursor, blit)
 * @property {() => void} focus
 * @property {() => void} keyboard  bring up a phone's keyboard
 */

/**
 * @param {{ touch?: boolean, rawKeys?: boolean }} [o]  rawKeys: every key a scancode (keys=raw)
 * @returns {ScreenView}
 */
export function screenView(o = {}) {
	const touch = o.touch ?? (matchMedia('(pointer: coarse)').matches);
	const canvas = document.createElement('canvas');
	canvas.className = 'screen';
	canvas.tabIndex = 0;
	canvas.setAttribute('aria-label', 'Screen: rio. Click it to type.');
	/* text that comes as no key: a hidden textarea, which a phone's keyboard types into */
	const ta = document.createElement('textarea');
	ta.className = 'kbdtext';
	ta.setAttribute('aria-label', 'Keyboard input');
	ta.autocapitalize = 'off';
	ta.setAttribute('autocorrect', 'off');
	ta.setAttribute('autocomplete', 'off');
	ta.spellcheck = false;
	const box = document.createElement('div');
	box.className = 'screenbox';
	box.append(canvas, ta);

	let width = 0, height = 0;
	/** @type {(m: any, transfer?: Transferable[]) => void} */
	let post = () => {};
	/** @type {CanvasRenderingContext2D|null} the page draws (no OffscreenCanvas) */
	let ctx = null;

	/** CSS pixels in the canvas -> screen pixels */
	function pt(e) {
		const r = canvas.getBoundingClientRect();
		const x = Math.floor(((e.clientX - r.left) * width) / r.width);
		const y = Math.floor(((e.clientY - r.top) * height) / r.height);
		return [Math.max(0, Math.min(width - 1, x)), Math.max(0, Math.min(height - 1, y))];
	}
	let buttons = 0;
	let last = [0, 0];
	const mouse = (xy, b) => {
		last = xy;
		buttons = b;
		post({ t: 'mouse', x: xy[0], y: xy[1], b });
	};
	/** browser buttons (1 left, 2 right, 4 middle) -> Plan 9 (1 left, 2 middle, 4 right) */
	const p9buttons = (b) => (b & 1) | ((b & 4) ? 2 : 0) | ((b & 2) ? 4 : 0);

	// ---- mouse and pen ----
	canvas.addEventListener('contextmenu', (e) => e.preventDefault());
	canvas.addEventListener('pointerdown', (e) => {
		if (e.pointerType === 'touch') return touchDown(e);
		e.preventDefault();
		canvas.focus({ preventScroll: true });
		canvas.setPointerCapture(e.pointerId);
		mouse(pt(e), p9buttons(e.buttons));
	});
	canvas.addEventListener('pointermove', (e) => {
		if (e.pointerType === 'touch') return touchMove(e);
		/* coalesced events: the kernel only needs the latest position */
		mouse(pt(e), p9buttons(e.buttons));
	});
	const up = (e) => {
		if (e.pointerType === 'touch') return touchUp(e);
		mouse(pt(e), p9buttons(e.buttons));
	};
	canvas.addEventListener('pointerup', up);
	canvas.addEventListener('pointercancel', up);
	canvas.addEventListener('auxclick', (e) => e.preventDefault());
	let wheel = 0;
	canvas.addEventListener('wheel', (e) => {
		e.preventDefault();
		wheel += e.deltaMode === 1 ? e.deltaY * 16 : e.deltaMode === 2 ? e.deltaY * 400 : e.deltaY;
		const xy = pt(e);
		while (Math.abs(wheel) >= WHEELSTEP) {
			const b = wheel < 0 ? SCROLLUP : SCROLLDOWN;
			wheel -= Math.sign(wheel) * WHEELSTEP;
			mouse(xy, buttons | b);
			mouse(xy, buttons & ~(SCROLLUP | SCROLLDOWN));
		}
	}, { passive: false });

	// ---- touch: tap, drag, long press ----
	/** @type {{ id: number, x0: number, y0: number, timer: any, mode: 'wait'|'drag'|'menu' }|null} */
	let t = null;
	function touchDown(e) {
		e.preventDefault();
		if (t) return;	/* one finger is the mouse */
		canvas.setPointerCapture(e.pointerId);
		const xy = pt(e);
		mouse(xy, 0);
		t = { id: e.pointerId, x0: e.clientX, y0: e.clientY, mode: 'wait', timer: setTimeout(() => {
			if (!t || t.mode !== 'wait') return;
			t.mode = 'menu';
			mouse(last, 4);
		}, LONGPRESS) };
	}
	function touchMove(e) {
		if (!t || e.pointerId !== t.id) return;
		const xy = pt(e);
		if (t.mode === 'wait') {
			if (Math.hypot(e.clientX - t.x0, e.clientY - t.y0) < SLOP) return;
			clearTimeout(t.timer);
			t.mode = 'drag';
			mouse(last, 1);
		}
		mouse(xy, t.mode === 'menu' ? 4 : 1);
	}
	function touchUp(e) {
		if (!t || e.pointerId !== t.id) return;
		clearTimeout(t.timer);
		const xy = e.type === 'pointercancel' ? last : pt(e);
		if (t.mode === 'wait') mouse(xy, 1);	/* a tap: click */
		mouse(xy, 0);
		t = null;
	}

	// ---- keys: characters as text, the rest as scancodes (host/screen.mjs KeyMapper) ----
	const keys = new KeyMapper({ raw: !!o.rawKeys });
	/** @param {KeyboardEvent} e */
	const like = (e) => ({
		key: e.key, code: e.code, keyCode: e.keyCode, shiftKey: e.shiftKey, ctrlKey: e.ctrlKey, altKey: e.altKey,
		metaKey: e.metaKey, isComposing: e.isComposing, altGraph: !!e.getModifierState?.('AltGraph'),
	});
	/** @param {{ actions: import('../host/screen.mjs').KeyAction[], handled: boolean }} r @param {Event} [e] */
	function send(r, e) {
		if (r.handled) e?.preventDefault();
		for (const a of r.actions) post(a);
	}
	function release() {
		send({ actions: keys.release(), handled: false });
		if (buttons && !t) mouse(last, 0);
	}
	for (const el of [canvas, ta]) {
		el.addEventListener('keydown', (e) => send(keys.down(like(e)), e));
		el.addEventListener('keyup', (e) => send(keys.up(like(e)), e));
		el.addEventListener('blur', release);
	}
	document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') release(); });
	/* pastes and soft keyboards: text */
	const SENTINEL = '​';
	const reset = () => {
		ta.value = SENTINEL;
		ta.setSelectionRange(1, 1);
	};
	reset();
	ta.addEventListener('beforeinput', (e) => {
		const ie = /** @type {InputEvent} */ (e);
		if (ie.isComposing || ie.inputType === 'insertCompositionText') return;
		let text = null;
		if (ie.inputType === 'insertText' || ie.inputType === 'insertReplacementText') text = ie.data ?? ie.dataTransfer?.getData('text/plain') ?? '';
		else if (ie.inputType === 'insertLineBreak' || ie.inputType === 'insertParagraph') text = '\n';
		else if (ie.inputType === 'deleteContentBackward') text = '\b';
		else if (ie.inputType === 'insertFromPaste' || ie.inputType === 'insertFromDrop') text = ie.dataTransfer?.getData('text/plain') ?? null;
		if (text === null) return;
		e.preventDefault();
		if (text) post({ t: 'text', text: text.replace(/\r\n?/g, '\n') });
		reset();
	});
	ta.addEventListener('compositionend', (e) => {
		if (e.data) post({ t: 'text', text: e.data });
		reset();
	});
	/* whatever got into the textarea anyway (no beforeinput, an IME) */
	ta.addEventListener('input', () => {
		const v = ta.value.replaceAll(SENTINEL, '');
		if (ta.value === '') post({ t: 'text', text: '\b' });
		else if (v) post({ t: 'text', text: v });
		reset();
	});
	canvas.addEventListener('paste', (e) => {
		const text = e.clipboardData?.getData('text/plain');
		if (!text) return;
		e.preventDefault();
		post({ t: 'text', text: text.replace(/\r\n?/g, '\n') });
	});

	return {
		root: box,
		attach(p) {
			post = p;
			const dpr = globalThis.devicePixelRatio || 1;
			const r = box.getBoundingClientRect();
			const f = fitScreen(r.width, r.height, dpr);
			width = f.width;
			height = f.height;
			canvas.width = width;
			canvas.height = height;
			/* shown at its size, or smaller while its box is (a phone's keyboard is up) */
			const fit = () => {
				const b = box.getBoundingClientRect();
				const k = b.width > 0 && b.height > 0 ? Math.min(1, b.width / f.cssWidth, b.height / f.cssHeight) : 1;
				canvas.style.width = f.cssWidth * k + 'px';
				canvas.style.height = f.cssHeight * k + 'px';
			};
			fit();
			if (typeof ResizeObserver === 'function') new ResizeObserver(fit).observe(box);
			if (typeof canvas.transferControlToOffscreen === 'function') {
				const off = canvas.transferControlToOffscreen();
				return { width, height, canvas: off };
			}
			ctx = canvas.getContext('2d', { alpha: false });
			return { width, height };
		},
		message(m) {
			if (m.t === 'blit' && ctx) ctx.putImageData(new ImageData(new Uint8ClampedArray(m.rgba), m.w, m.h), m.x, m.y);
			else if (m.t === 'cursor') setCursor(m);
		},
		focus() {
			if (touch) return;
			canvas.focus({ preventScroll: true });
		},
		/** bring up a phone's keyboard */
		keyboard() {
			ta.focus({ preventScroll: true });
			reset();
		},
	};

	/** @param {{ x: number, y: number, clr: Uint8Array, set: Uint8Array }} c */
	function setCursor(c) {
		const img = cursorImage(c, 1);
		const cv = document.createElement('canvas');
		cv.width = img.width;
		cv.height = img.height;
		const g = cv.getContext('2d');
		if (!g) return;
		g.putImageData(new ImageData(img.rgba, img.width, img.height), 0, 0);
		canvas.style.cursor = `url(${cv.toDataURL('image/png')}) ${img.hotx} ${img.hoty}, crosshair`;
	}
}
