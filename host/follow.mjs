// SPDX-License-Identifier: MIT
/**
 * A joining node's host watches the grid view for the first node: a
 * joiner's root is the first node's, so when the first node leaves the
 * grid the joiner has lost its root (its programs block on the file
 * server, then fail with hung-up errors). The host says so on the
 * console and, when a first node is back, boots the joiner again so it
 * mounts the root afresh.
 *
 * No Node-only APIs.
 *
 * @module follow
 */

/**
 * @param {{ peers: Array<{ id?: string, role?: string }>, onpeers: ((p: any[]) => void) | null }} port
 * @param {{ onGone?: () => void, onBack?: () => void }} h
 * @returns {{ stop: () => void, readonly present: boolean }}
 */
export function followFirst(port, h) {
	const prev = port.onpeers;
	let present = port.peers.some((p) => p.role === 'first');
	/* back means back after gone: a first node first seen late (the peers list arriving) is not a return */
	let lost = false;
	let stopped = false;
	/** @param {any[]} list */
	const check = (list) => {
		if (stopped) return;
		const now = list.some((p) => p.role === 'first');
		if (present && !now) {
			lost = true;
			h.onGone?.();
		} else if (!present && now && lost) {
			lost = false;
			h.onBack?.();
		}
		present = now;
	};
	port.onpeers = (list) => {
		prev?.(list);
		check(list);
	};
	return {
		stop() {
			stopped = true;
			port.onpeers = prev;
		},
		get present() { return present; },
	};
}

/** What the host prints on a joiner's console when the first node goes. */
export const GONE = '\n9back: the first node has left the grid: this node\'s root is gone (programs will hang or fail). It boots again when a first node is back.\n';
export const BACK = '\n9back: the first node is back: booting again\n';
