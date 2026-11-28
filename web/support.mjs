// SPDX-License-Identifier: MIT
/**
 * Can this browser run a 9back node? Each check is a real probe, not a
 * user-agent guess. `checkSupport()` resolves to
 *   { ok, checks: [{ id, label, ok, why }] }
 * and `renderSupport(report)` builds the page shown instead of a broken node.
 * @module support
 */

/* (module (import "m" "f" (func (result i32))) (func (export "g") (result i32) call 0)) */
const JSPI_TEST = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 127, 2, 7, 1, 1, 109, 1, 102, 0, 0,
	3, 2, 1, 0, 7, 5, 1, 1, 103, 0, 1, 10, 6, 1, 4, 0, 16, 0, 11]);
/* (module (memory i64 0)) */
const MEMORY64_TEST = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 5, 3, 1, 4, 0]);
/* (module (func try catch_all end)): legacy exception handling, what the kernel's setjmp/longjmp is built on */
const EH_TEST = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 4, 1, 96, 0, 0, 3, 2, 1, 0, 10, 8, 1, 6, 0, 6, 64, 25, 11, 11]);

/**
 * @typedef {{ id: string, label: string, ok: boolean, why?: string }} Check
 * @typedef {{ ok: boolean, checks: Check[] }} SupportReport
 */

async function checkJspi() {
	if (typeof WebAssembly !== 'object') return 'WebAssembly is not available';
	const missing = ['Suspending', 'promising'].filter((k) => typeof (/** @type {any} */ (WebAssembly))[k] !== 'function');
	if (missing.length) return missing.map((k) => 'WebAssembly.' + k).join(' and ') + ' not defined';
	try {
		const W = /** @type {any} */ (WebAssembly);
		const f = new W.Suspending(() => new Promise((r) => setTimeout(() => r(42), 0)));
		const inst = new WebAssembly.Instance(new WebAssembly.Module(JSPI_TEST), { m: { f } });
		const g = W.promising(inst.exports.g);
		let timer;
		const v = await Promise.race([g(), new Promise((r) => { timer = setTimeout(() => r('timeout'), 3000); })]);
		clearTimeout(timer);
		return v === 42 ? '' : v === 'timeout' ? 'a suspended call did not resume' : `test returned ${v}`;
	} catch (e) {
		return 'present but unusable: ' + (/** @type {Error} */ (e).message || e);
	}
}

/** @param {Uint8Array} bytes */
function validates(bytes) {
	try {
		return typeof WebAssembly === 'object' && WebAssembly.validate(bytes);
	} catch {
		return false;
	}
}

function moduleWorkers() {
	let asked = false;
	try {
		/* the constructor reads `type` only if it knows module workers */
		const w = new Worker('data:text/javascript,', { get type() { asked = true; return 'module'; } });
		w.terminate();
	} catch { /* data: URLs may be refused; the getter already ran */ }
	return asked;
}

/**
 * @param {{ first?: boolean }} [opts]  first: also what the first node needs (gzip streams)
 * @returns {Promise<SupportReport>}
 */
export async function checkSupport(opts = {}) {
	/** @type {Check[]} */
	const checks = [];
	const add = (id, label, ok, why = '') => checks.push({ id, label, ok, why: ok ? '' : why });
	const jspi = await checkJspi();
	add('jspi', 'WebAssembly JSPI (WebAssembly.Suspending, WebAssembly.promising)', jspi === '', jspi);
	add('memory64', 'WebAssembly memory64', validates(MEMORY64_TEST), 'a memory64 module does not validate');
	add('eh', 'WebAssembly exception handling (try/catch)', validates(EH_TEST), 'a module with try/catch_all does not validate');
	add('worker', 'Module Web Workers', typeof Worker === 'function' && moduleWorkers(), 'new Worker(url, { type: "module" }) is not supported');
	add('net', 'BroadcastChannel and WebSocket', typeof BroadcastChannel === 'function' && typeof WebSocket === 'function',
		[typeof BroadcastChannel !== 'function' && 'BroadcastChannel', typeof WebSocket !== 'function' && 'WebSocket'].filter(Boolean).join(' and ') + ' missing');
	add('crypto', 'crypto.getRandomValues', typeof crypto === 'object' && typeof crypto.getRandomValues === 'function', 'not available');
	if (opts.first)
		add('gzip', 'DecompressionStream (gzip), for the root image', typeof DecompressionStream === 'function', 'not available');
	return { ok: checks.every((c) => c.ok), checks };
}

/**
 * The "this browser cannot run a node" page.
 * @param {SupportReport} report
 * @returns {HTMLElement}
 */
export function renderSupport(report) {
	const sec = document.createElement('section');
	sec.className = 'support';
	sec.setAttribute('aria-labelledby', 'support-h');
	const h = document.createElement('h1');
	h.id = 'support-h';
	h.textContent = 'This browser cannot run a 9back node';
	const p = document.createElement('p');
	p.textContent = 'A node is the 9front kernel compiled to WebAssembly. It needs these engine features:';
	const ul = document.createElement('ul');
	ul.className = 'checks';
	for (const c of report.checks) {
		const li = document.createElement('li');
		li.className = c.ok ? 'ok' : 'no';
		const mark = document.createElement('span');
		mark.className = 'mark';
		mark.textContent = c.ok ? 'yes' : 'no';
		li.append(mark, ' ' + c.label);
		if (!c.ok && c.why) {
			const w = document.createElement('span');
			w.className = 'why';
			w.textContent = ' — ' + c.why;
			li.append(w);
		}
		ul.append(li);
	}
	const known = document.createElement('p');
	known.textContent = 'JSPI is known to work in Chrome and Edge 137 or later (desktop and Android), Firefox 153 or later, '
		+ 'and Safari 27 or later (macOS, and every browser on iOS and iPadOS 27). memory64 in Safari is not verified.';
	sec.append(h, p, ul, known);
	return sec;
}
