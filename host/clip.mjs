// SPDX-License-Identifier: MIT
/**
 * A node's snarf (#Z/snarf, rio's /dev/snarf) and the host's clipboard,
 * the page's side of it without the DOM (AGENTS.md "Who gets a screen";
 * the page's view is web/clip.mjs). Runs in Node and browsers; the
 * clipboard, permissions and the node are passed in, so the tests drive
 * it with fakes.
 *
 * - Out of the node: a new node text goes to `clipboard.writeText` at
 *   once; when that is refused or missing, the text is `waiting` (the
 *   page's panel shows it, and its Copy button copies it from a click).
 * - Into the node: `sync()` (the page calls it when the screen or the
 *   window gets the focus, or a pointer goes down on the screen) reads
 *   the host clipboard only when that is silent: the user turned it on
 *   with `enable()` (the page's control, from a click: the browser's own
 *   prompt comes then), and the `clipboard-read` permission is
 *   `granted` now. Where the permission cannot be queried, nothing is
 *   read but by `enable()` itself.
 *
 * The text is never logged; it goes only to `send` (the node) and the
 * clipboard.
 *
 * @module clip
 */

/** localStorage key: the user turned on reading the host clipboard (this browser) */
export const AUTOKEY = '9back.clipboard.read';

/**
 * @typedef {object} ClipboardLike
 * @property {() => Promise<string>} [readText]
 * @property {(text: string) => Promise<void>} [writeText]
 *
 * @typedef {object} PermissionsLike
 * @property {(d: { name: string }) => Promise<{ state: string }>} [query]
 *
 * @typedef {object} ClipState
 * @property {string} text  the node's snarf text
 * @property {boolean} waiting  the node's text is not on the host clipboard (a write was refused)
 * @property {boolean} auto  the user turned on reading the host clipboard
 * @property {'granted'|'prompt'|'denied'|'unsupported'} read  the clipboard-read permission
 * @property {string} why  a few words on what last happened (no text in it)
 */

/**
 * The clipboard-read permission's state, or 'unsupported' where it cannot
 * be queried (Firefox, Safari: no automatic reads there).
 * @param {PermissionsLike | undefined} permissions
 * @returns {Promise<'granted'|'prompt'|'denied'|'unsupported'>}
 */
export async function readPermission(permissions) {
	if (!permissions || typeof permissions.query !== 'function') return 'unsupported';
	try {
		const s = (await permissions.query({ name: 'clipboard-read' })).state;
		return s === 'granted' || s === 'prompt' || s === 'denied' ? s : 'unsupported';
	} catch {
		return 'unsupported';
	}
}

/**
 * Why a clipboard call failed, in a few words.
 * @param {unknown} e @param {boolean} secure
 */
export function refusal(e, secure) {
	if (!secure) return 'this page is not a secure context (plain http), so the browser keeps its clipboard from it';
	const name = /** @type {any} */ (e)?.name;
	if (name === 'NotAllowedError') return 'the browser refused (no focus, no permission, or its policy)';
	if (name === 'NotFoundError' || name === 'TypeError') return 'this browser has no clipboard API here';
	return 'the browser refused' + (name ? ` (${name})` : '');
}

export class ClipSync {
	/**
	 * @param {object} o
	 * @param {ClipboardLike} [o.clipboard]  navigator.clipboard
	 * @param {PermissionsLike} [o.permissions]  navigator.permissions
	 * @param {boolean} [o.secure]  isSecureContext (default true)
	 * @param {boolean} [o.auto]  the user turned on reading earlier (AUTOKEY)
	 * @param {(text: string) => void} o.send  give the node a new snarf text
	 * @param {(s: ClipState) => void} [o.onChange]
	 * @param {(auto: boolean) => void} [o.remember]  keep `auto` (AUTOKEY)
	 */
	constructor(o) {
		this.o = o;
		this.secure = o.secure !== false;
		/** @type {ClipState} */
		this.state = { text: '', waiting: false, auto: !!o.auto, read: 'unsupported', why: '' };
		/** the host clipboard's text as last written or read here: a read finding it again sends nothing */
		this.lastHost = /** @type {string|null} */ (null);
		this.reading = false;
	}

	get clipboard() {
		return this.secure ? this.o.clipboard : undefined;
	}

	/** @param {Partial<ClipState>} p */
	set(p) {
		Object.assign(this.state, p);
		this.o.onChange?.({ ...this.state });
	}

	/** The permission's state now (for the page's control). */
	async permission() {
		const read = this.secure ? await readPermission(this.o.permissions) : 'unsupported';
		if (read !== this.state.read) this.set({ read });
		return read;
	}

	/**
	 * The node's snarf changed (the kernel closed /dev/snarf after writing
	 * it): put it on the host clipboard now, or mark it waiting.
	 * @param {string} text
	 */
	async fromNode(text) {
		this.set({ text });
		const cb = this.clipboard;
		if (!cb || typeof cb.writeText !== 'function') {
			this.set({ waiting: true, why: refusal({ name: 'NotFoundError' }, this.secure) });
			return false;
		}
		try {
			await cb.writeText(text);
		} catch (e) {
			if (this.state.text === text) this.set({ waiting: true, why: refusal(e, this.secure) });
			return false;
		}
		this.lastHost = text;
		if (this.state.text === text) this.set({ waiting: false, why: 'copied to this device' });
		return true;
	}

	/** The text was copied to the host clipboard another way (the panel's Copy). */
	copied() {
		this.lastHost = this.state.text;
		this.set({ waiting: false, why: 'copied to this device' });
	}

	/**
	 * The user's text for the node (the panel's box).
	 * @param {string} text
	 */
	fromPanel(text) {
		if (text === this.state.text) return;
		this.set({ text, waiting: false, why: 'given to the node' });
		this.o.send(text);
	}

	/** Whether sync() may read the host clipboard now: turned on, and granted. */
	async mayRead() {
		if (!this.state.auto) return false;
		const cb = this.clipboard;
		if (!cb || typeof cb.readText !== 'function') return false;
		return (await this.permission()) === 'granted';
	}

	/**
	 * The screen or the window got the focus, or a pointer went down on
	 * the screen: hand the host clipboard to the node, if that is silent
	 * and it changed.
	 */
	async sync() {
		if (this.reading || !(await this.mayRead())) return false;
		return this.read();
	}

	/**
	 * The page's control, from a click: read the host clipboard now (the
	 * browser asks the user the first time) and from then on in sync().
	 */
	async enable() {
		const cb = this.clipboard;
		if (!cb || typeof cb.readText !== 'function') {
			this.set({ why: refusal({ name: 'NotFoundError' }, this.secure) });
			return false;
		}
		this.lastHost = null;
		const ok = await this.read();
		if (ok !== null) {
			this.set({ auto: true });
			this.o.remember?.(true);
		}
		await this.permission();
		return ok !== null;
	}

	/** Stop reading the host clipboard. */
	disable() {
		this.set({ auto: false, why: '' });
		this.o.remember?.(false);
	}

	/**
	 * Read the host clipboard and give the node its text when it is new.
	 * @returns {Promise<boolean|null>} sent, nothing new, or null: refused
	 */
	async read() {
		const cb = /** @type {ClipboardLike} */ (this.clipboard);
		this.reading = true;
		let t;
		try {
			t = await /** @type {any} */ (cb).readText();
		} catch (e) {
			this.set({ why: refusal(e, this.secure) });
			return null;
		} finally {
			this.reading = false;
		}
		if (typeof t !== 'string' || t === '' || t === this.lastHost) return false;
		this.lastHost = t;
		if (t === this.state.text) return false;
		this.set({ text: t, waiting: false, why: 'pasted from this device' });
		this.o.send(t);
		return true;
	}
}
