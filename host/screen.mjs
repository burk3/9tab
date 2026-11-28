// SPDX-License-Identifier: MIT
/**
 * What a node's screen needs on the host side, with no DOM: the PS/2
 * set 1 scancodes a physical key sends (the keyboard kbdfs reads from
 * #b/scancode, as on a 9front PC), the browser cursor image of a Plan 9
 * cursor, and the screen size for a canvas. Used by host/kernel.mjs
 * (boot({ screen })), web/ and the tests.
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

/** Plan 9 mouse buttons: 1, 2, 4 for buttons 1-3; 8 and 16 scroll up and down. */
export const SCROLLUP = 8;
export const SCROLLDOWN = 16;
