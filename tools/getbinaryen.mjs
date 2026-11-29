// SPDX-License-Identifier: MIT
// Binaryen (wasm-opt) for the kernel build's lowering step (tools/build.mjs):
// the official release for this platform, checked against a pinned SHA-256
// and unpacked into vendor/binaryen with Node's built-ins only.
//
//	node tools/getbinaryen.mjs [--dest dir]
//
// The archive is fetched from Binaryen's GitHub releases and nothing else
// is sent. It is unpacked into a new empty directory beside the
// destination, which then takes the destination's name; a destination
// that already holds this version is left alone. Nothing from the archive
// is run but `wasm-opt --version`. As a module: findWasmOpt(root).

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { untar } from "../host/tar.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const VERSION = 133;
/** Release archive suffix and SHA-256 (the release's own .sha256 files) by `${platform}-${arch}`. */
const ARCHIVES = {
	"win32-x64": ["x86_64-windows", "17a2cbeac6b5693c5fbafab3838d3c65fd9c1eb38b05f5baec6c657e8c84995b"],
	"win32-arm64": ["arm64-windows", "492a8e1847a0be1554bb9a7f384227981d60bc013aedc02d8ba1372c3943178c"],
	"linux-x64": ["x86_64-linux", "2dc9c7813f5375db93d96ead4b78222fcc3e2677bbb832297af4797782a37489"],
	"linux-arm64": ["aarch64-linux", "89c07ea56faf38d0fbecf36ca8ec0721756716185f265b568e133d427f299bf8"],
	"darwin-x64": ["x86_64-macos", "13a9b90be775c6389ce3d1f879cb8627bea56708ba8c122983941d53a8199b95"],
	"darwin-arm64": ["arm64-macos", "ad66da82ac13f163e424b1643f16c6dfcccc98b5966296b43e52d3cab04f84a8"],
};
/** What the build tells a user with no wasm-opt. */
export const HOWTO = `node tools/getbinaryen.mjs (Binaryen ${VERSION} into vendor/binaryen), or set WASM_OPT to a wasm-opt that has --table64-lowering`;

const exe = (dir) => path.join(dir, "bin", process.platform === "win32" ? "wasm-opt.exe" : "wasm-opt");

/**
 * The main checkout of this tree when it is a git worktree
 * (`git rev-parse --git-common-dir`, as tools/seedget.mjs finds the seed), else null.
 * @param {string} root
 * @returns {string|null}
 */
function mainCheckout(root) {
	const g = spawnSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: root, encoding: "utf8" });
	if (g.status !== 0 || !g.stdout.trim()) return null;
	const main = path.dirname(g.stdout.trim());
	return path.resolve(main) !== path.resolve(root) ? main : null;
}

/**
 * The wasm-opt the build uses (AGENTS.md "Building and running"):
 * WASM_OPT, else this tree's vendor/binaryen, else the main checkout's,
 * else `wasm-opt` on PATH when there is one; null when there is none.
 * @param {string} [root]
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string|null}
 */
export function findWasmOpt(root = ROOT, env = process.env) {
	if (env.WASM_OPT) return env.WASM_OPT;
	const here = exe(path.join(root, "vendor", "binaryen"));
	if (fs.existsSync(here)) return here;
	const main = mainCheckout(root);
	if (main && fs.existsSync(exe(path.join(main, "vendor", "binaryen")))) return exe(path.join(main, "vendor", "binaryen"));
	const p = spawnSync("wasm-opt", ["--version"], { encoding: "utf8" });
	return p.status === 0 ? "wasm-opt" : null;
}

/** @param {string} url @returns {Promise<Buffer>} */
async function download(url) {
	const r = await fetch(url, { redirect: "follow" });
	if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
	return Buffer.from(await r.arrayBuffer());
}

/**
 * Write the archive's members under dir, without their top directory
 * (binaryen-version_N/). Symbolic links become copies of their target.
 * @param {Uint8Array} tar @param {string} dir
 */
function unpack(tar, dir) {
	/** @type {Map<string, import("../host/tar.mjs").TarEntry>} */
	const files = new Map();
	const links = [];
	for (const e of untar(tar)) {
		const rel = e.name.split("/").slice(1).join("/");
		if (!rel || rel.split("/").includes("..")) continue;
		const out = path.join(dir, ...rel.split("/"));
		if (e.type === "dir") fs.mkdirSync(out, { recursive: true });
		else if (e.type === "file") {
			fs.mkdirSync(path.dirname(out), { recursive: true });
			fs.writeFileSync(out, e.data, { mode: (e.mode & 0o777) | 0o600 });
			files.set(e.name, e);
		} else links.push(e);
	}
	for (const l of links) {
		const target = l.type === "link" ? l.linkname : path.posix.normalize(path.posix.join(path.posix.dirname(l.name), l.linkname ?? ""));
		const t = files.get(target);
		if (!t) continue;
		const out = path.join(dir, ...l.name.split("/").slice(1));
		fs.mkdirSync(path.dirname(out), { recursive: true });
		fs.writeFileSync(out, t.data, { mode: (t.mode & 0o777) | 0o600 });
	}
}

/** @param {string} w @returns {string} */
function version(w) {
	const p = spawnSync(w, ["--version"], { encoding: "utf8" });
	if (p.status !== 0) throw new Error(`${w} --version failed: ${p.stderr || p.error?.message}`);
	return p.stdout.trim();
}

async function main() {
	const args = process.argv.slice(2);
	let dest = path.join(ROOT, "vendor", "binaryen");
	for (let i = 0; i < args.length; i++) {
		if (args[i] === "--dest" && i + 1 < args.length) dest = path.resolve(args[++i]);
		else {
			console.error("usage: node tools/getbinaryen.mjs [--dest dir]");
			process.exit(1);
		}
	}
	const key = `${process.platform}-${process.arch}`;
	const a = ARCHIVES[/** @type {keyof typeof ARCHIVES} */ (key)];
	if (!a) {
		console.error(`getbinaryen: Binaryen ${VERSION} has no release for ${key}; install it and set WASM_OPT`);
		process.exit(1);
	}
	const [suffix, sha] = a;
	const stamp = `binaryen-version_${VERSION}-${suffix} ${sha}\n`;
	const stampFile = path.join(dest, ".getbinaryen");
	if (fs.existsSync(stampFile) && fs.readFileSync(stampFile, "utf8") === stamp && fs.existsSync(exe(dest))) {
		console.log(`getbinaryen: ${exe(dest)} is there (${version(exe(dest))})`);
		return;
	}
	if (fs.existsSync(dest)) {
		console.error(`getbinaryen: ${dest} exists and is not Binaryen ${VERSION} from this tool; remove it first`);
		process.exit(1);
	}
	const name = `binaryen-version_${VERSION}-${suffix}.tar.gz`;
	const url = `https://github.com/WebAssembly/binaryen/releases/download/version_${VERSION}/${name}`;
	console.log(`getbinaryen: ${url}`);
	const gz = await download(url);
	const got = crypto.createHash("sha256").update(gz).digest("hex");
	if (got !== sha) {
		console.error(`getbinaryen: ${name}: SHA-256 ${got}, expected ${sha}; not unpacked`);
		process.exit(1);
	}
	fs.mkdirSync(path.dirname(dest), { recursive: true });
	const tmp = fs.mkdtempSync(dest + ".new-");
	try {
		unpack(zlib.gunzipSync(gz), tmp);
		fs.writeFileSync(path.join(tmp, ".getbinaryen"), stamp);
		if (!fs.existsSync(exe(tmp))) throw new Error(`the archive has no ${path.relative(tmp, exe(tmp))}`);
		fs.renameSync(tmp, dest);
	} catch (e) {
		fs.rmSync(tmp, { recursive: true, force: true });
		throw e;
	}
	console.log(`getbinaryen: ${name} (${gz.length} bytes, SHA-256 ok) -> ${dest}: ${version(exe(dest))}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
	main().catch((e) => { console.error(`getbinaryen: ${e.message}`); process.exit(1); });
