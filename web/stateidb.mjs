// SPDX-License-Identifier: MIT
/**
 * The grids saved in this browser: a StateStore (host/rootstate.mjs) in
 * IndexedDB for the first node's tree, run by the node's worker
 * (web/node-worker.mjs), and the list of saved grids for the start page
 * (web/app.mjs). Works in a window and in a Worker.
 *
 * Database `9back`, version 1:
 *
 * - `grids`, keyed by grid id: `{ grid, key, name, mac, conf, created, used, size, count }`.
 *   The join key is the grid's secret; it is stored here (this origin,
 *   this browser, as the URL fragment is), never sent anywhere. `used` is
 *   when the first node last ran or saved, `size` the bytes of file data
 *   saved and `count` the records.
 * - `files`, keyed by `[grid, path]`: the records of host/rootstate.mjs as
 *   they are (structured clone; a file's data a Uint8Array).
 *
 * A commit is one readwrite transaction over both stores: the records, the
 * deletions and the grid's `used`/`size`/`count`; it commits whole or not
 * at all (a full quota aborts it: QuotaExceededError).
 *
 * The lock `9back.first.<grid>` (Web Locks) is held by the page that runs
 * a grid's first node; `firstLock` takes it.
 *
 * @module stateidb
 */

const DB = '9back';
const VERSION = 1;

/** @type {Promise<IDBDatabase> | null} */
let opening = null;

/** @returns {Promise<IDBDatabase>} */
export function openDb() {
	if (opening) return opening;
	opening = new Promise((resolve, reject) => {
		if (typeof indexedDB === 'undefined') {
			reject(new Error('this browser has no IndexedDB here'));
			return;
		}
		let req;
		try {
			req = indexedDB.open(DB, VERSION);
		} catch (e) {
			reject(e);
			return;
		}
		req.onupgradeneeded = () => {
			const db = req.result;
			if (!db.objectStoreNames.contains('grids')) db.createObjectStore('grids', { keyPath: 'grid' });
			if (!db.objectStoreNames.contains('files')) db.createObjectStore('files');
		};
		req.onsuccess = () => {
			const db = req.result;
			db.onversionchange = () => { db.close(); opening = null; };
			resolve(db);
		};
		req.onerror = () => reject(req.error ?? new Error('IndexedDB did not open'));
		req.onblocked = () => reject(new Error('IndexedDB is blocked by another tab'));
	});
	opening.catch(() => { opening = null; });
	return opening;
}

/** @param {IDBRequest} r @returns {Promise<any>} */
const done = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
/** @param {IDBTransaction} tx @returns {Promise<void>} */
const finished = (tx) => new Promise((res, rej) => {
	tx.oncomplete = () => res();
	tx.onabort = () => rej(tx.error ?? new DOMException('the transaction was aborted', 'AbortError'));
	tx.onerror = (e) => e.preventDefault?.();
});
/** every `[grid, path]` key of a grid: arrays sort after strings */
const range = (grid) => IDBKeyRange.bound([grid], [grid, []]);

/**
 * @typedef {object} SavedGrid
 * @property {string} grid
 * @property {string} key
 * @property {string} name
 * @property {string} mac     'xx:xx:xx:xx:xx:xx'
 * @property {string} [conf]
 * @property {number} created ms since the epoch
 * @property {number} used
 * @property {number} size    bytes of file data saved
 * @property {number} count   records saved
 */

/** The saved grids, last used first. @returns {Promise<SavedGrid[]>} */
export async function listGrids() {
	const db = await openDb();
	const all = await done(db.transaction('grids').objectStore('grids').getAll());
	return all.sort((a, b) => (b.used ?? 0) - (a.used ?? 0));
}

/** @param {string} grid @returns {Promise<SavedGrid | undefined>} */
export async function getGrid(grid) {
	const db = await openDb();
	return done(db.transaction('grids').objectStore('grids').get(grid));
}

/**
 * Save a grid's identity (a new grid, before its first node runs).
 * @param {SavedGrid} g
 */
export async function putGrid(g) {
	const db = await openDb();
	const tx = db.transaction('grids', 'readwrite');
	tx.objectStore('grids').put(g);
	await finished(tx);
}

/** Forget a grid and its files, in one transaction. @param {string} grid */
export async function deleteGrid(grid) {
	const db = await openDb();
	const tx = db.transaction(['grids', 'files'], 'readwrite');
	tx.objectStore('files').delete(range(grid));
	tx.objectStore('grids').delete(grid);
	await finished(tx);
}

/**
 * Hold the first-node lock of a grid while `body` runs. Resolves to false
 * (without running it) when another tab holds it, after waiting up to
 * `wait` ms (a reloading tab lets go of it a moment late). Without Web
 * Locks, runs `body` unguarded.
 * @param {string} grid
 * @param {() => Promise<any>} body  the lock is held until it settles
 * @param {number} [wait]
 * @returns {Promise<boolean>}  whether the lock was taken (resolves once it is)
 */
export function firstLock(grid, body, wait = 3000) {
	const locks = /** @type {any} */ (globalThis.navigator)?.locks;
	if (!locks?.request) {
		body();
		return Promise.resolve(true);
	}
	return new Promise((resolve) => {
		const ac = new AbortController();
		const timer = setTimeout(() => ac.abort(), wait);
		locks.request('9back.first.' + grid, { signal: ac.signal }, async () => {
			clearTimeout(timer);
			resolve(true);
			await body();
		}).catch(() => resolve(false));
	});
}

/** Whether a grid's first node runs in some tab of this browser now. @param {string} grid */
export async function firstRunning(grid) {
	const locks = /** @type {any} */ (globalThis.navigator)?.locks;
	if (!locks?.query) return false;
	const q = await locks.query();
	return (q.held ?? []).some((l) => l.name === '9back.first.' + grid);
}

/** A StateStore for one saved grid's first node. */
export class IdbStore {
	/** @param {string} grid */
	constructor(grid) {
		this.grid = grid;
		/** path -> bytes of data, of every saved record */
		/** @type {Map<string, number>} */
		this.sizes = new Map();
	}

	/** @returns {Promise<import('../host/rootstate.mjs').StateRecord[]>} */
	async load() {
		const db = await openDb();
		const tx = db.transaction(['files', 'grids'], 'readwrite');
		const recs = await done(tx.objectStore('files').getAll(range(this.grid)));
		const g = await done(tx.objectStore('grids').get(this.grid));
		this.sizes.clear();
		for (const r of recs) this.sizes.set(r.path, r.data?.length ?? 0);
		if (g) tx.objectStore('grids').put({ ...g, used: Date.now(), ...this._totals() });
		await finished(tx);
		return recs;
	}

	_totals() {
		let size = 0;
		for (const v of this.sizes.values()) size += v;
		return { size, count: this.sizes.size };
	}

	/** @param {{ put?: import('../host/rootstate.mjs').StateRecord[], del?: string[] }} batch */
	async commit(batch) {
		const db = await openDb();
		const tx = db.transaction(['files', 'grids'], 'readwrite');
		const files = tx.objectStore('files');
		for (const p of batch.del ?? []) files.delete([this.grid, p]);
		for (const r of batch.put ?? []) files.put(r, [this.grid, r.path]);
		const sizes = new Map(this.sizes);
		for (const p of batch.del ?? []) sizes.delete(p);
		for (const r of batch.put ?? []) sizes.set(r.path, r.data?.length ?? 0);
		const gs = tx.objectStore('grids');
		const g = await done(gs.get(this.grid));
		let size = 0;
		for (const v of sizes.values()) size += v;
		if (g) gs.put({ ...g, used: Date.now(), size, count: sizes.size });
		await finished(tx);
		this.sizes = sizes;
	}

	async clear() {
		const db = await openDb();
		const tx = db.transaction(['files'], 'readwrite');
		tx.objectStore('files').delete(range(this.grid));
		await finished(tx);
		this.sizes.clear();
	}
}
