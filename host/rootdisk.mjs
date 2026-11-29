// SPDX-License-Identifier: MIT
/**
 * A root image's manifest files read from disk (Node only: loaded by
 * host/cli.mjs, tools and tests, never by a page): the manifest beside the
 * image (`root.tar.gz` -> `root.files.txt`, host/rootfiles.mjs) and the
 * contents in `rootfiles/` beside it, each checked (length and SHA-256)
 * as the page checks what it fetches.
 *
 * @module rootdisk
 */

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { manifestName, contentPath, checkContent } from './rootfiles.mjs';
import { loadRootImage } from './rootimage.mjs';

/** @param {Uint8Array} b */
const sha256 = (b) => new Uint8Array(createHash('sha256').update(b).digest());

/**
 * The manifest files of the image at `image`, read from disk, or null when
 * there is no manifest beside it.
 * @param {string} image  path of root.tar.gz or root.tar
 * @returns {import('./rootfiles.mjs').RootFiles | null}
 */
export function diskFiles(image) {
	const dir = path.dirname(path.resolve(image));
	const man = path.join(dir, manifestName(path.basename(image)));
	if (!fs.existsSync(man)) return null;
	return {
		manifest: fs.readFileSync(man, 'utf8'),
		/** @param {import('./rootfiles.mjs').ManifestEntry} e */
		load(e) {
			let b;
			try {
				b = new Uint8Array(fs.readFileSync(path.join(dir, contentPath(e.hash))));
			} catch (err) {
				throw new Error(`${e.path}: cannot read its content (${/** @type {any} */ (err).code ?? err})`);
			}
			try {
				return /** @type {Uint8Array} */ (checkContent(e, b, sha256));
			} catch (err) {
				throw new Error(`${e.path}: ${/** @type {Error} */ (err).message}`);
			}
		},
	};
}

/**
 * Load the image at `image`, with its manifest files when it has a manifest.
 * @param {string} image
 * @param {{ budget?: number }} [o]
 */
export async function loadRootImageFile(image, o = {}) {
	const files = diskFiles(image) ?? undefined;
	return loadRootImage(new Uint8Array(fs.readFileSync(image)), { files, budget: o.budget });
}
