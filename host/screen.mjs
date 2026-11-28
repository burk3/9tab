// SPDX-License-Identifier: MIT
/**
 * What a node's screen needs on the host side, with no DOM: the PS/2
 * set 1 scancodes a physical key sends (the keyboard kbdfs reads from
 * #b/scancode, as on a 9front PC), what a browser key event becomes
 * (KeyMapper), the browser cursor image of a Plan 9 cursor, and the
 * screen size for a canvas. Used by host/kernel.mjs (boot({ screen })),
 * web/ and the tests.
 *
 * @module screen
 */

/**
 * KeyboardEvent.code -> set 1 make code (an 0xe0 prefix for the
 * escaped keys); the break code is the make code with bit 7 set.
 * kbdfs's tables decide what each key means (Caps Lock is Ctl, Delete
 * is the interrupt key, as on 9front).
 * @type {Readonly<Record<string, number[]>>}
 */
export const SCANCODES = Object.freeze({
	Escape: [0x01], Digit1: [0x02], Digit2: [0x03], Digit3: [0x04], Digit4: [0x05], Digit5: [0x06],
	Digit6: [0x07], Digit7: [0x08], Digit8: [0x09], Digit9: [0x0a], Digit0: [0x0b], Minus: [0x0c],
	Equal: [0x0d], Backspace: [0x0e], Tab: [0x0f],
	KeyQ: [0x10], KeyW: [0x11], KeyE: [0x12], KeyR: [0x13], KeyT: [0x14], KeyY: [0x15], KeyU: [0x16],
	KeyI: [0x17], KeyO: [0x18], KeyP: [0x19], BracketLeft: [0x1a], BracketRight: [0x1b], Enter: [0x1c],
	ControlLeft: [0x1d], KeyA: [0x1e], KeyS: [0x1f], KeyD: [0x20], KeyF: [0x21], KeyG: [0x22],
	KeyH: [0x23], KeyJ: [0x24], KeyK: [0x25], KeyL: [0x26], Semicolon: [0x27], Quote: [0x28],
	Backquote: [0x29], ShiftLeft: [0x2a], Backslash: [0x2b], KeyZ: [0x2c], KeyX: [0x2d], KeyC: [0x2e],
	KeyV: [0x2f], KeyB: [0x30], KeyN: [0x31], KeyM: [0x32], Comma: [0x33], Period: [0x34], Slash: [0x35],
	ShiftRight: [0x36], NumpadMultiply: [0x37], AltLeft: [0x38], Space: [0x39], CapsLock: [0x3a],
	F1: [0x3b], F2: [0x3c], F3: [0x3d], F4: [0x3e], F5: [0x3f], F6: [0x40], F7: [0x41], F8: [0x42],
	F9: [0x43], F10: [0x44], NumLock: [0x45], ScrollLock: [0x46], Numpad7: [0x47], Numpad8: [0x48],
	Numpad9: [0x49], NumpadSubtract: [0x4a], Numpad4: [0x4b], Numpad5: [0x4c], Numpad6: [0x4d],
	NumpadAdd: [0x4e], Numpad1: [0x4f], Numpad2: [0x50], Numpad3: [0x51], Numpad0: [0x52],
	NumpadDecimal: [0x53], IntlBackslash: [0x56], F11: [0x57], F12: [0x58],
	NumpadEnter: [0xe0, 0x1c], ControlRight: [0xe0, 0x1d], NumpadDivide: [0xe0, 0x35],
	PrintScreen: [0xe0, 0x37], AltRight: [0xe0, 0x38], Home: [0xe0, 0x47], ArrowUp: [0xe0, 0x48],
	PageUp: [0xe0, 0x49], ArrowLeft: [0xe0, 0x4b], ArrowRight: [0xe0, 0x4d], End: [0xe0, 0x4f],
	ArrowDown: [0xe0, 0x50], PageDown: [0xe0, 0x51], Insert: [0xe0, 0x52], Delete: [0xe0, 0x53],
	MetaLeft: [0xe0, 0x5b], MetaRight: [0xe0, 0x5c], ContextMenu: [0xe0, 0x5d],
});

/**
 * The scancodes of one key going down or up, or null for a key with none.
 * @param {string} code  KeyboardEvent.code
 * @param {boolean} down
 * @returns {Uint8Array|null}
 */
export function scancodes(code, down) {
	const s = SCANCODES[code];
	if (!s) return null;
	const b = Uint8Array.from(s);
	if (!down) b[b.length - 1] |= 0x80;
	return b;
}

/**
 * The scancodes that type an ASCII string on kbdfs's US layout (for
 * tests and scripts): letters, digits, punctuation, space, tab, newline.
 * @param {string} s
 * @returns {Uint8Array}
 */
export function typeScancodes(s) {
	const out = [];
	for (const ch of s) {
		const k = USKEYS.get(ch);
		if (!k) throw new RangeError(`typeScancodes: no key types ${JSON.stringify(ch)}`);
		const [code, shift] = k;
		if (shift) out.push(0x2a);
		out.push(...scancodes(code, true), ...scancodes(code, false));
		if (shift) out.push(0x2a | 0x80);
	}
	return Uint8Array.from(out);
}

/** @type {Map<string, [string, boolean]>} */
const USKEYS = new Map();
{
	const rows = [
		['`1234567890-=', '~!@#$%^&*()_+', ['Backquote', 'Digit1', 'Digit2', 'Digit3', 'Digit4', 'Digit5', 'Digit6', 'Digit7', 'Digit8', 'Digit9', 'Digit0', 'Minus', 'Equal']],
		['[]\\;\',./', '{}|:"<>?', ['BracketLeft', 'BracketRight', 'Backslash', 'Semicolon', 'Quote', 'Comma', 'Period', 'Slash']],
	];
	for (const [lo, hi, codes] of rows)
		codes.forEach((c, i) => {
			USKEYS.set(lo[i], [c, false]);
			USKEYS.set(hi[i], [c, true]);
		});
	for (let c = 0; c < 26; c++) {
		const l = String.fromCharCode(97 + c);
		USKEYS.set(l, ['Key' + l.toUpperCase(), false]);
		USKEYS.set(l.toUpperCase(), ['Key' + l.toUpperCase(), true]);
	}
	USKEYS.set(' ', ['Space', false]);
	USKEYS.set('\t', ['Tab', false]);
	USKEYS.set('\n', ['Enter', false]);
	USKEYS.set('\b', ['Backspace', false]);
}

/**
 * A Plan 9 cursor (/dev/cursor: offset, then clr and set, 16x16 bits,
 * two bytes a row, most significant bit leftmost) as an RGBA image:
 * set bits black, clr bits white, the rest transparent; the hot spot
 * is where the cursor points (minus the offset).
 * @param {{ x: number, y: number, clr: Uint8Array, set: Uint8Array }} c
 * @param {number} [scale]  pixels per cursor pixel
 * @returns {{ width: number, height: number, rgba: Uint8ClampedArray, hotx: number, hoty: number }}
 */
export function cursorImage(c, scale = 1) {
	const n = 16 * scale;
	const rgba = new Uint8ClampedArray(n * n * 4);
	for (let y = 0; y < 16; y++)
		for (let x = 0; x < 16; x++) {
			const bit = 0x80 >> (x & 7);
			const i = y * 2 + (x >> 3);
			let v = -1;
			if (c.clr[i] & bit) v = 255;
			if (c.set[i] & bit) v = 0;
			if (v < 0) continue;
			for (let dy = 0; dy < scale; dy++)
				for (let dx = 0; dx < scale; dx++) {
					const o = ((y * scale + dy) * n + x * scale + dx) * 4;
					rgba[o] = rgba[o + 1] = rgba[o + 2] = v;
					rgba[o + 3] = 255;
				}
		}
	const clamp = (v) => Math.max(0, Math.min(n - 1, v));
	return { width: n, height: n, rgba, hotx: clamp(-c.x * scale), hoty: clamp(-c.y * scale) };
}

/**
 * The screen for a canvas box: Plan 9 pixels are a whole number of
 * device pixels (crisp, nearest-neighbour), as close to one as the
 * device pixel ratio allows.
 * @param {number} cssWidth  the box, CSS pixels
 * @param {number} cssHeight
 * @param {number} [dpr]  devicePixelRatio
 * @param {number} [max]  largest side, pixels
 * @returns {{ width: number, height: number, scale: number, cssWidth: number, cssHeight: number }}
 *   the screen in Plan 9 pixels, device pixels per Plan 9 pixel, the canvas's CSS size
 */
export function fitScreen(cssWidth, cssHeight, dpr = 1, max = 4096) {
	dpr = dpr > 0 && Number.isFinite(dpr) ? dpr : 1;
	const scale = Math.max(1, Math.round(dpr));
	const width = Math.max(64, Math.min(max, Math.floor((cssWidth * dpr) / scale)));
	const height = Math.max(64, Math.min(max, Math.floor((cssHeight * dpr) / scale)));
	return { width, height, scale, cssWidth: (width * scale) / dpr, cssHeight: (height * scale) / dpr };
}

/** KeyboardEvent.key of a key that types no character -> its code, for events without one. */
const NAMEDKEYS = {
	Enter: 'Enter', Tab: 'Tab', Backspace: 'Backspace', Escape: 'Escape', Esc: 'Escape', Delete: 'Delete', Del: 'Delete',
	Insert: 'Insert', Home: 'Home', End: 'End', PageUp: 'PageUp', PageDown: 'PageDown',
	ArrowUp: 'ArrowUp', ArrowDown: 'ArrowDown', ArrowLeft: 'ArrowLeft', ArrowRight: 'ArrowRight',
	Up: 'ArrowUp', Down: 'ArrowDown', Left: 'ArrowLeft', Right: 'ArrowRight',
	Shift: 'ShiftLeft', Control: 'ControlLeft', Alt: 'AltLeft', AltGraph: 'AltRight', Meta: 'MetaLeft', OS: 'MetaLeft',
	CapsLock: 'CapsLock', NumLock: 'NumLock', ScrollLock: 'ScrollLock', ContextMenu: 'ContextMenu', PrintScreen: 'PrintScreen',
	F1: 'F1', F2: 'F2', F3: 'F3', F4: 'F4', F5: 'F5', F6: 'F6', F7: 'F7', F8: 'F8', F9: 'F9', F10: 'F10', F11: 'F11', F12: 'F12',
};

/** The modifiers kept in step with an event's shiftKey, ctrlKey and altKey (AltRight is AltGr to kbdfs). */
const MODIFIERS = [
	{ flag: 'shiftKey', codes: ['ShiftLeft', 'ShiftRight'] },
	{ flag: 'ctrlKey', codes: ['ControlLeft', 'ControlRight'] },
	{ flag: 'altKey', codes: ['AltLeft'] },
];

/**
 * What a key event says, as KeyMapper needs it (a KeyboardEvent has all
 * of it; altGraph is getModifierState('AltGraph')).
 * @typedef {object} KeyEventLike
 * @property {string} key
 * @property {string} [code]
 * @property {number} [keyCode]
 * @property {boolean} [shiftKey]
 * @property {boolean} [ctrlKey]
 * @property {boolean} [altKey]
 * @property {boolean} [metaKey]
 * @property {boolean} [altGraph]
 * @property {boolean} [isComposing]
 */

/**
 * @typedef {{ t: 'key', code: string, down: boolean } | { t: 'text', text: string }} KeyAction
 *   a physical key for #b/scancode, or characters for #b/kbdtext
 */

/**
 * Browser key events -> what the kernel takes. A key that types a
 * character (its `key` is one character, and no Ctrl, Alt or Meta is
 * held, AltGr aside) is that character, as text: the browser's layout,
 * Shift, Caps Lock and dead keys decide it, and auto-repeat repeats it.
 * Every other key (Enter, arrows, function keys, the modifiers,
 * Ctrl-letter) is a scancode, found by `code`, or by `key` or `keyCode`
 * when an event has no `code`; before it, Shift, Ctrl and Alt are put in
 * step with the event (a missing make or break is made up), so the
 * kernel's modifiers are the browser's. `raw`: every key a scancode by
 * its `code` alone, characters included (US layout in kbdfs; programs
 * that read key presses from /dev/kbd see every key).
 */
export class KeyMapper {
	/** @param {{ raw?: boolean }} [o] */
	constructor(o = {}) {
		this.raw = !!o.raw;
		/** @type {Set<string>} scancode keys the kernel has down */
		this.held = new Set();
		/** @type {Set<string>} keys down that went as characters (their release sends nothing) */
		this.chars = new Set();
	}

	/**
	 * A key went down.
	 * @param {KeyEventLike} e
	 * @returns {{ actions: KeyAction[], handled: boolean }}  handled: the page should preventDefault
	 */
	down(e) {
		if (this.raw) {
			if (!e.code || !SCANCODES[e.code]) return { actions: [], handled: false };
			this.held.add(e.code);
			return { actions: [{ t: 'key', code: e.code, down: true }], handled: true };
		}
		if (e.isComposing || e.key === 'Process' || e.key === 'Dead') return { actions: [], handled: false };
		if (isCharacter(e)) {
			this.chars.add(e.code || e.key);
			return { actions: [{ t: 'text', text: e.key }], handled: true };
		}
		const code = keyCode(e);
		if (!code) return { actions: [], handled: false };
		const actions = this.sync(e, code);
		this.held.add(code);
		actions.push({ t: 'key', code, down: true });
		return { actions, handled: true };
	}

	/**
	 * A key went up.
	 * @param {KeyEventLike} e
	 * @returns {{ actions: KeyAction[], handled: boolean }}
	 */
	up(e) {
		if (this.raw) {
			if (!e.code || !this.held.delete(e.code)) return { actions: [], handled: false };
			return { actions: [{ t: 'key', code: e.code, down: false }], handled: true };
		}
		if (this.chars.delete(e.code || e.key)) return { actions: [], handled: true };
		const code = keyCode(e);
		if (!code) return { actions: [], handled: false };
		/** @type {KeyAction[]} */
		const actions = [];
		const group = MODIFIERS.find((g) => g.codes.includes(code));
		/* a modifier going up releases its side, or whichever side the kernel has down */
		for (const c of group && !this.held.has(code) ? group.codes : [code])
			if (this.held.delete(c)) actions.push({ t: 'key', code: c, down: false });
		actions.push(...this.sync(e, code));
		return { actions, handled: actions.length > 0 };
	}

	/** Release every key the kernel has down (the page lost the focus or was hidden). @returns {KeyAction[]} */
	release() {
		const actions = [...this.held].map((code) => /** @type {KeyAction} */ ({ t: 'key', code, down: false }));
		this.held.clear();
		this.chars.clear();
		return actions;
	}

	/**
	 * Makes and breaks that bring the kernel's Shift, Ctrl and Alt in line
	 * with the event, but for the group of `code` itself.
	 * @param {KeyEventLike} e @param {string} code @returns {KeyAction[]}
	 */
	sync(e, code) {
		/** @type {KeyAction[]} */
		const actions = [];
		for (const g of MODIFIERS) {
			if (g.codes.includes(code)) continue;
			const want = !!e[g.flag] && !(g.flag !== 'shiftKey' && e.altGraph);
			const down = g.codes.filter((c) => this.held.has(c));
			if (want && down.length === 0) {
				this.held.add(g.codes[0]);
				actions.push({ t: 'key', code: g.codes[0], down: true });
			} else if (!want)
				for (const c of down) {
					this.held.delete(c);
					actions.push({ t: 'key', code: c, down: false });
				}
		}
		return actions;
	}
}

/** Does the event type a character (its key is one, and only Shift or AltGr is held)? @param {KeyEventLike} e */
function isCharacter(e) {
	if ([...e.key].length !== 1) return false;
	if (e.metaKey) return false;
	if (e.altGraph) return true;
	/* Windows reports AltGr as Ctrl and Alt: then a character that is not a plain letter */
	if (e.ctrlKey && e.altKey) return !/^[a-z0-9]$/i.test(e.key);
	return !e.ctrlKey && !e.altKey;
}

/** The scancode key of an event: its code, else from its key or keyCode. @param {KeyEventLike} e */
function keyCode(e) {
	if (e.code && SCANCODES[e.code]) return e.code;
	if (NAMEDKEYS[e.key]) return NAMEDKEYS[e.key];
	if ([...e.key].length === 1) {
		const k = USKEYS.get(e.key.toLowerCase()) ?? USKEYS.get(e.key);
		if (k) return k[0];
	}
	const n = e.keyCode ?? 0;
	if (n >= 65 && n <= 90) return 'Key' + String.fromCharCode(n);
	if (n >= 48 && n <= 57) return 'Digit' + String.fromCharCode(n);
	return null;
}

/** Plan 9 mouse buttons: 1, 2, 4 for buttons 1-3; 8 and 16 scroll up and down. */
export const SCROLLUP = 8;
export const SCROLLDOWN = 16;
