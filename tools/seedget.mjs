// SPDX-License-Identifier: MIT
// Extract named paths from the 9front arm64 userland seed tar
// (vendor/seed/9front-arm64.tar, or $SEED) into a directory, keeping modes.
//
//	node tools/seedget.mjs [-t seed.tar] [-o build/seedfs] path...
//
// A path names a file or a directory (everything under it), as in the
// tar (/arm64/bin/rc, /rc/lib).  Files already extracted with the same
// size and mtime are left alone.  As a module: seedget(paths, opts).

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { untar } from "../host/tar.mjs";
import { encodePath } from "./hostpath.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const LOCALSEED = path.join(ROOT, "vendor", "seed", "9front-arm64.tar");

/**
 * The seed tar of the main checkout when this tree is a git worktree of it
 * (`git rev-parse --git-common-dir`, as tools/p9vm.mjs finds the VM image),
 * else null.
 * @returns {string|null}
 */
export function mainSeed() {
	const g = spawnSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: ROOT, encoding: "utf8" });
	if (g.status !== 0 || !g.stdout.trim()) return null;
	const p = path.join(path.dirname(g.stdout.trim()), "vendor", "seed", "9front-arm64.tar");
	return path.resolve(p) !== path.resolve(LOCALSEED) && fs.existsSync(p) ? p : null;
}

/** The seed tar: $SEED, else this tree's vendor/seed, else the main checkout's (as tools/mkseedroot.mjs seedPath). */
export const SEEDTAR = process.env.SEED
	?? (fs.existsSync(LOCALSEED) ? LOCALSEED : mainSeed())
	?? LOCALSEED;
export const SEEDFS = path.join(ROOT, "build", "seedfs");

/**
 * @param {string[]} want  tar paths ("/arm64/bin/rc")
 * @param {{tar?: string, out?: string}} [opts]
 * @returns {string[]} the host files written or found current
 */
export function seedget(want, opts = {}) {
	const tarfile = opts.tar ?? SEEDTAR;
	const out = opts.out ?? SEEDFS;
	const names = want.map((w) => w.replace(/^\/+/, "").replace(/\/+$/, ""));
	const stamp = path.join(out, ".seedget");
	let have = {};
	try { have = JSON.parse(fs.readFileSync(stamp, "utf8")); } catch {}
	const tarst = fs.statSync(tarfile);
	const key = `${tarst.size} ${tarst.mtimeMs}`;
	const missing = names.filter((n) => have[n] !== key || !fs.existsSync(path.join(out, encodePath(n))));
	const got = new Set();
	if (missing.length > 0) {
		const bytes = new Uint8Array(fs.readFileSync(tarfile));
		for (const e of untar(bytes)) {
			const hit = missing.find((n) => e.name === n || e.name.startsWith(n + "/"));
			if (hit === undefined) continue;
			const dst = path.join(out, encodePath(e.name));
			if (e.type === "dir") {
				fs.mkdirSync(dst, { recursive: true });
			} else if (e.type === "file") {
				fs.mkdirSync(path.dirname(dst), { recursive: true });
				fs.writeFileSync(dst, e.data);
				try { fs.chmodSync(dst, e.mode & 0o777); } catch {}
				fs.utimesSync(dst, e.mtime, e.mtime);
			}
			got.add(hit);
		}
		for (const n of missing) {
			if (!got.has(n)) throw new Error(`seedget: ${n} is not in ${tarfile}`);
			have[n] = key;
		}
		fs.mkdirSync(out, { recursive: true });
		fs.writeFileSync(stamp, JSON.stringify(have, null, 1));
	}
	return names.map((n) => path.join(out, encodePath(n)));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const args = process.argv.slice(2);
	const opts = {};
	const paths = [];
	for (let i = 0; i < args.length; i++) {
		if (args[i] === "-t") opts.tar = args[++i];
		else if (args[i] === "-o") opts.out = args[++i];
		else paths.push(args[i]);
	}
	if (paths.length === 0) {
		console.error("usage: node tools/seedget.mjs [-t seed.tar] [-o dir] path...");
		process.exit(1);
	}
	for (const f of seedget(paths, opts)) console.log(path.relative(ROOT, f));
}
