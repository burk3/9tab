// SPDX-License-Identifier: MIT
/**
 * A 9back node booted the stock way onto a root image (host/rootimage.mjs:
 * nobootprompt=host, user glenda), its console driven like a person at a
 * serial terminal: kbdfs echoes what is typed, so run() types one command
 * line, waits for its echo, and returns what was printed after it up to
 * the next prompt. The prompt is set to a marker whose own echo cannot
 * match it.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { boot } from "../../host/kernel.mjs";
import { machineNvram, bootConf } from "../../host/rootimage.mjs";
import { loadRootImageFile } from "../../host/rootdisk.mjs";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const WASM = path.join(ROOT, "build", "9back.wasm");
export const WASMJIT = path.join(ROOT, "build", "9back-jit.wasm");
export const IMAGE = path.join(ROOT, "build", "root.tar.gz");
export const PROMPT = "9b% ";
/** a terminal's shell prompt at the end of the console: glenda's profile names the node (`term-1% `) */
export const TERMPROMPT = /(?:^|\n)[A-Za-z0-9][\w.-]*% $/;

/** Why a root-image test cannot run, or null. */
export function missing(jit = false) {
	const w = jit ? WASMJIT : WASM;
	if (!fs.existsSync(w)) return `${path.relative(ROOT, w)} is missing: run node tools/build.mjs`;
	if (!fs.existsSync(IMAGE)) return `${path.relative(ROOT, IMAGE)} is missing: run node tools/mkseedroot.mjs (needs the seed, vendor/seed)`;
	return null;
}

export class Node {
	/**
	 * @param {{ jit?: boolean, service?: 'cpu'|'terminal', nvram?: boolean, key?: string,
	 *   conf?: string[], tree?: (tree: import('../../host/rootfs.mjs').Tree) => void,
	 *   image?: boolean, root?: { tree: any, fs: any }, ether?: any, confText?: string, bootms?: number, wasm?: string,
	 *   snarf?: import('../../host/host9p.mjs').SnarfLike }} [o]
	 *   image false: no root of its own (a joining node; confText says how it boots); wasm: the kernel file;
	 *   snarf: the host's snarf behind #Z/snarf
	 */
	constructor(o = {}) {
		this.o = o;
		this.text = "";
		this.dec = new TextDecoder();
		/** @type {Array<() => void>} */
		this.waiters = [];
		/** @type {any} */
		this.k = null;
		this.exit = null;
	}

	async start() {
		const o = this.o;
		const t0 = performance.now();
		const img = o.root ?? (o.image === false ? null : await loadRootImageFile(IMAGE));
		this.tree = img?.tree;
		this.fs = img?.fs;
		if (o.tree && img) o.tree(img.tree);
		const service = o.service ?? "terminal";
		this.nvram = o.nvram === false ? undefined : (service === "cpu" || o.nvram || o.key) ? machineNvram({ key: o.key }) : undefined;
		this.conf = o.confText ?? [...bootConf({ service, nvram: !!this.nvram }), ...(o.conf ?? [])].join("\n") + "\n";
		/* count what the boot pulls from the host */
		this.reads = { treads: 0, bytes: 0 };
		const inner = img?.fs;
		const reads = this.reads;
		const counting = {
			connection() {
				const c = inner.connection();
				const note = (r) => {
					if (r && r[4] === 117) { reads.treads++; reads.bytes += r.length - 11; }
					return r;
				};
				return {
					request(t) {
						const r = c.request(t);
						return r instanceof Uint8Array || r === null ? note(r) : r.then(note);
					},
					close() { c.close?.(); },
				};
			},
		};
		this.t0 = performance.now();
		this.k = await boot({
			wasm: fs.readFileSync(o.wasm ?? (o.jit ? WASMJIT : WASM)),
			conf: this.conf,
			jit: !!o.jit,
			fs: inner ? counting : undefined,
			nvram: this.nvram,
			ether: o.ether,
			snarf: o.snarf,
			onConsole: (b) => {
				this.text += this.dec.decode(b, { stream: true }).replaceAll("\r\n", "\n");
				for (const w of this.waiters.splice(0)) w();
			},
		});
		this.k.exited.then((r) => {
			this.exit = r;
			for (const w of this.waiters.splice(0)) w();
		});
		this.loadms = this.t0 - t0;
		const shell = service === "cpu" ? /# $/ : TERMPROMPT;
		await this.until((t) => shell.test(t), 0, o.bootms ?? 120000);
		this.bootms = performance.now() - this.t0;
		this.bootreads = { ...reads };
		/* let boot-time daemons finish talking, then take over the prompt */
		await this.quiet(800, 15000);
		await this.type(`prompt=('9b'^'% ' '	')`);
		return this;
	}

	/** wait until pred(console text since from) holds */
	until(pred, from = 0, ms = 30000) {
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error(`timeout; console since:\n${this.text.slice(from).slice(-3000)}`)), ms);
			const check = () => {
				if (this.exit) {
					clearTimeout(timer);
					reject(Object.assign(new Error(`kernel exited: ${this.exit.reason} ${this.exit.message ?? ""}\n${this.text.slice(from).slice(-3000)}`), { exit: this.exit }));
					return;
				}
				const t = this.text.slice(from);
				if (pred(t)) {
					clearTimeout(timer);
					resolve(t);
				} else
					this.waiters.push(check);
			};
			check();
		});
	}

	/** wait until no console output for ms (at most max) */
	async quiet(ms, max) {
		const end = performance.now() + max;
		for (;;) {
			const n = this.text.length;
			await new Promise((r) => setTimeout(r, ms));
			if (this.text.length === n || performance.now() > end) return;
		}
	}

	/** type a line and wait for the prompt; the text after the line's echo */
	async type(line, ms = 60000) {
		const from = this.text.length;
		this.k.input(line + "\n");
		const echo = line + "\n";
		const t = await this.until((t) => t.includes(echo) && t.endsWith(PROMPT) && t.indexOf(echo) + echo.length <= t.length - PROMPT.length, from, ms);
		return t.slice(t.indexOf(echo) + echo.length, -PROMPT.length);
	}

	/** run one command line: its output */
	run(line, ms) {
		return this.type(line, ms);
	}

	stop() {
		this.k?.stop();
	}
}
