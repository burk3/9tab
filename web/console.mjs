// SPDX-License-Identifier: MIT
/**
 * The node console: a dumb line console in the Plan 9 manner. Output is
 * UTF-8 text with only newline, tab and backspace interpreted (no escape
 * sequences: ESC shows as U+241B, other control characters are dropped).
 * Input is a line: Enter sends it with a newline, Ctrl-D sends it followed
 * by EOF (0x04), Delete sends the interrupt character 0x7f, Esc 0x1b.
 *
 * Scrollback is a list of block chunks, each a run of whole lines, trimmed from the
 * top beyond MAXLINES lines or MAXCHARS characters, so megabytes of output
 * cost a bounded DOM. Writes are rendered once per animation frame.
 * @module console
 */

const MAXLINES = 10000;
const MAXCHARS = 1 << 20;
const MERGE = 16 << 10;	/* append to the last text node while it is shorter than this */
const HISTORY = 200;

/** @param {string} s */
const countLines = (s) => {
	let n = 0;
	for (let i = s.indexOf('\n'); i >= 0; i = s.indexOf('\n', i + 1)) n++;
	return n;
};

export class Console {
	/**
	 * @param {HTMLElement} root  element to build the console in
	 * @param {{ onInput: (data: string) => void }} opts
	 */
	constructor(root, opts) {
		this.onInput = opts.onInput;
		this.dec = new TextDecoder('utf-8');
		/** @type {{ node: HTMLElement, text: Text|null, chars: number, lines: number, sealed: boolean }[]} */
		this.chunks = [];
		this.lines = 0;
		this.chars = 0;
		/** @type {string[]} */
		this.queue = [];
		/** @type {(() => void)[]} */
		this.done = [];
		this.scheduled = false;
		/** @type {string[]} */
		this.history = [];
		this.hpos = 0;

		root.classList.add('console');
		root.innerHTML = `
<div class="out" tabindex="0" aria-label="Console output"><div class="text"></div></div>
<form class="cin" autocomplete="off">
	<label class="sr" for="cin-line">Console input</label>
	<input id="cin-line" class="line" type="text" inputmode="text" enterkeyhint="send"
		autocapitalize="off" autocorrect="off" spellcheck="false" autocomplete="off">
	<button type="submit" class="send">Send</button>
	<span class="keys" role="group" aria-label="Control keys">
		<button type="button" data-key="eof" title="End of file (Ctrl-D)">^D</button>
		<button type="button" data-key="del" title="Interrupt (Delete)">Del</button>
		<button type="button" data-key="esc" title="Escape">Esc</button>
	</span>
</form>`;
		this.out = /** @type {HTMLElement} */ (root.querySelector('.out'));
		this.pre = /** @type {HTMLElement} */ (root.querySelector('.text'));
		this.form = /** @type {HTMLFormElement} */ (root.querySelector('form'));
		this.input = /** @type {HTMLInputElement} */ (root.querySelector('.line'));

		this.form.addEventListener('submit', (e) => {
			e.preventDefault();
			this.sendLine('\n');
		});
		this.input.addEventListener('keydown', (e) => this.key(e));
		this.input.addEventListener('paste', (e) => this.paste(e));
		for (const b of root.querySelectorAll('.keys button, .send')) {
			/* keep the on-screen keyboard up: the buttons never take focus from the line */
			b.addEventListener('pointerdown', (e) => { if (document.activeElement === this.input) e.preventDefault(); });
		}
		for (const b of root.querySelectorAll('[data-key]')) {
			b.addEventListener('click', () => {
				const k = /** @type {HTMLElement} */ (b).dataset.key;
				if (k === 'eof') this.sendLine('\x04');
				else if (k === 'del') this.onInput('\x7f');
				else if (k === 'esc') this.onInput('\x1b');
			});
		}
		this.out.addEventListener('click', () => {
			const sel = getSelection();
			if (!sel || sel.isCollapsed) this.input.focus({ preventScroll: true });
		});
	}

	/** Send the line being edited, followed by `end` ('\n' or EOF). @param {string} end */
	sendLine(end) {
		const v = this.input.value;
		if (v && end === '\n') {
			if (this.history[this.history.length - 1] !== v) this.history.push(v);
			if (this.history.length > HISTORY) this.history.shift();
		}
		this.hpos = this.history.length;
		this.input.value = '';
		this.onInput(v + end);
	}

	/** @param {KeyboardEvent} e */
	key(e) {
		if (e.isComposing) return;
		const ctrl = e.ctrlKey && !e.altKey && !e.metaKey;
		if (ctrl && (e.key === 'd' || e.key === 'D')) {
			e.preventDefault();
			this.sendLine('\x04');
		} else if (e.key === 'Delete' && !e.ctrlKey && !e.altKey && !e.metaKey) {
			e.preventDefault();
			this.onInput('\x7f');
		} else if (e.key === 'Escape') {
			e.preventDefault();
			this.onInput('\x1b');
		} else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
			if (!this.history.length) return;
			e.preventDefault();
			this.hpos = Math.max(0, Math.min(this.history.length, this.hpos + (e.key === 'ArrowUp' ? -1 : 1)));
			this.input.value = this.history[this.hpos] ?? '';
		}
	}

	/** Pasted lines are sent as they are; text after the last newline stays in the line. @param {ClipboardEvent} e */
	paste(e) {
		const text = e.clipboardData?.getData('text/plain');
		if (!text || !/[\r\n]/.test(text)) return;
		e.preventDefault();
		const el = this.input;
		const s = el.selectionStart ?? el.value.length, t = el.selectionEnd ?? s;
		const all = (el.value.slice(0, s) + text + el.value.slice(t)).replace(/\r\n?/g, '\n');
		const cut = all.lastIndexOf('\n') + 1;
		el.value = all.slice(cut);
		this.hpos = this.history.length;
		this.onInput(all.slice(0, cut));
	}

	/**
	 * Queue console bytes; `done` runs once they are on screen.
	 * @param {Uint8Array} bytes @param {() => void} [done]
	 */
	write(bytes, done) {
		const s = this.dec.decode(bytes, { stream: true });
		if (s) this.queue.push(s);
		if (done) this.done.push(done);
		this.schedule();
	}

	/** A line from the host (not the kernel), set apart. @param {string} text */
	note(text) {
		this.queue.push({ note: text });
		this.schedule();
	}

	schedule() {
		if (this.scheduled) return;
		this.scheduled = true;
		/* a frame when the page paints; a timer as well, since an occluded or
		   hidden page may get no frames at all and the worker waits for acks */
		let fired = false;
		const run = () => {
			if (fired) return;
			fired = true;
			clearTimeout(timer);
			this.scheduled = false;
			this.render();
		};
		const timer = setTimeout(run, 100);
		if (document.visibilityState === 'visible') requestAnimationFrame(run);
	}

	render() {
		const out = this.out;
		const bottom = out.scrollTop + out.clientHeight >= out.scrollHeight - 8;
		for (const item of this.queue) {
			if (typeof item === 'string') this.appendText(item);
			else this.appendNote(/** @type {any} */ (item).note);
		}
		this.queue.length = 0;
		this.trim();
		if (bottom) out.scrollTop = out.scrollHeight;
		const done = this.done;
		this.done = [];
		for (const f of done) f();
	}

	/**
	 * Append kernel text. Output lives in block chunks that end at line
	 * boundaries, so a write re-lays out only the last block, not the
	 * whole scrollback.
	 * @param {string} s
	 */
	appendText(s) {
		if (/[\x00-\x08\x0b-\x1f\x7f]/.test(s)) s = this.controls(s);
		if (!s) return;
		let cur = this.chunks[this.chunks.length - 1];
		if (!cur || !cur.text || cur.sealed) cur = this.block('');
		const t = /** @type {Text} */ (cur.text);
		const lines = countLines(s);
		t.appendData(s);
		cur.chars += s.length;
		cur.lines += lines;
		this.chars += s.length;
		this.lines += lines;
		if (cur.chars < MERGE) return;
		const nl = t.data.lastIndexOf('\n');
		if (nl < 0) return;	/* one long line: keep growing */
		cur.sealed = true;
		if (nl === t.length - 1) return;
		/* move the partial last line into a new block */
		const rest = t.data.slice(nl + 1);
		t.deleteData(nl + 1, rest.length);
		cur.chars -= rest.length;
		this.chars -= rest.length;
		const next = this.block(rest);
		this.chars += rest.length;
		next.chars = rest.length;
	}

	/** A new block chunk holding `text` (counted by the caller). @param {string} text */
	block(text) {
		const node = document.createElement('div');
		const t = document.createTextNode(text);
		node.append(t);
		this.pre.append(node);
		const c = { node, text: t, chars: 0, lines: 0, sealed: false };
		this.chunks.push(c);
		return c;
	}

	/** @param {string} text */
	appendNote(text) {
		const last = this.chunks[this.chunks.length - 1];
		if (last && last.text && last.text.length && !last.text.data.endsWith('\n')) this.appendText('\n');
		if (last) last.sealed = true;
		const node = document.createElement('div');
		node.className = 'note';
		node.textContent = text + '\n';
		this.pre.append(node);
		this.chunks.push({ node, text: null, chars: text.length + 1, lines: 1, sealed: true });
		this.chars += text.length + 1;
		this.lines++;
	}

	/** Interpret backspace and carriage return, drop other controls. @param {string} s */
	controls(s) {
		let o = '';
		for (let i = 0; i < s.length; i++) {
			const c = s.charCodeAt(i);
			if (c === 10 || c === 9 || c >= 32 && c !== 127) o += s[i];
			else if (c === 8) {
				if (o.length && !o.endsWith('\n')) o = o.slice(0, -1);
				else if (!o.length) this.rubout();
			} else if (c === 27) o += '␛';
			/* \r, NUL, DEL and the rest: dropped */
		}
		return o;
	}

	/** Backspace at the start of a write: erase the last character on screen. */
	rubout() {
		const last = this.chunks[this.chunks.length - 1];
		if (!last || !last.text || last.sealed) return;
		const t = last.text;
		if (t.length && !t.data.endsWith('\n')) {
			t.deleteData(t.length - 1, 1);
			last.chars--;
			this.chars--;
		}
	}

	trim() {
		while ((this.lines > MAXLINES || this.chars > MAXCHARS) && this.chunks.length > 1) {
			const c = /** @type {any} */ (this.chunks.shift());
			c.node.remove();
			this.lines -= c.lines;
			this.chars -= c.chars;
		}
		const only = this.chunks[0];
		if (only && only.text && this.chars > MAXCHARS) {
			/* one huge chunk: keep its tail from a line start */
			const t = only.text;
			let cut = t.length - MAXCHARS;
			const nl = t.data.indexOf('\n', cut);
			if (nl >= 0 && nl < t.length - 1) cut = nl + 1;
			const gone = t.data.slice(0, cut);
			t.deleteData(0, cut);
			only.chars -= cut;
			only.lines -= countLines(gone);
			this.chars -= cut;
			this.lines -= countLines(gone);
		}
	}

	focus() {
		this.input.focus({ preventScroll: true });
	}
}
