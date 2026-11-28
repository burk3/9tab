#!/usr/bin/env node
// SPDX-License-Identifier: MIT
//
// p9vm: run an rc script inside a headless 9front arm64 VM under QEMU,
// with files in and out through raw disks.
//
//   node tools/p9vm.mjs run --script build.rc [--in in.tar] [--out out.tar]
//        [--out-size MiB] [--timeout secs] [--log vm.log] [--persist] [--quiet]
//   node tools/p9vm.mjs prepare        # decompress image, extract kernel
//
// Library:  import { runVm } from './p9vm.mjs';
//           await runVm({ script, input, outputPath, onConsole, timeoutMs });
//
// Guest side (see tools/README-p9vm.md): the script runs under rc as glenda
// with cwd $p9vm/in (the --in tar unpacked there), $p9in naming the raw
// input disk, $p9out the raw output disk and $p9outdir an empty directory.
// If $p9outdir is non-empty when the script ends it is tarred onto $p9out;
// otherwise the script may write a tar to $p9out itself.

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
/** The image's vendor/: this tree's, else (a git worktree) the main checkout's, used in place (snapshot=on: read-only). */
function vendorDir() {
	const local = path.join(ROOT, 'vendor');
	const has = (v) => fs.existsSync(path.join(v, '9front-12175.arm64.qcow2.gz')) || fs.existsSync(path.join(v, 'work', '9front-12175.arm64.qcow2'));
	if (has(local)) return local;
	const g = spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: ROOT, encoding: 'utf8' });
	const main = g.status === 0 ? path.join(path.dirname(g.stdout.trim()), 'vendor') : '';
	return main && has(main) ? main : local;
}
const VENDOR = vendorDir();
const WORK = path.join(VENDOR, 'work');
const IMAGE_GZ = path.join(VENDOR, '9front-12175.arm64.qcow2.gz');
const IMAGE = path.join(WORK, '9front-12175.arm64.qcow2');
const KERNEL = path.join(WORK, '9qemu.u');
const PERSIST = path.join(WORK, 'persist.qcow2');

/** Guest device names: each virtio-blk disk is its own controller, sdF0, sdG0, ... in PCI order. */
const DEV = { ctl: '/dev/sdG0/data', in: '/dev/sdH0/data', out: '/dev/sdI0/data' };

function qemuDir() {
	if (process.env.QEMU_DIR) return process.env.QEMU_DIR;
	if (process.platform === 'win32') return 'C:\\Program Files\\qemu';
	return '';
}
function qemuBin(name) {
	const d = qemuDir();
	const exe = process.platform === 'win32' ? name + '.exe' : name;
	return d ? path.join(d, exe) : exe;
}
export const QEMU = qemuBin('qemu-system-aarch64');
export const QEMU_IMG = qemuBin('qemu-img');

/** True when QEMU and the image (compressed or not) are present. */
export function available() {
	const q = spawnSync(QEMU, ['--version'], { stdio: 'ignore' });
	return q.status === 0 && (fs.existsSync(IMAGE) || fs.existsSync(IMAGE_GZ));
}

/** Decompress the image once and extract the kernel from its FAT partition. */
export async function prepare(log = () => {}) {
	fs.mkdirSync(WORK, { recursive: true });
	if (!fs.existsSync(IMAGE)) {
		log(`decompressing ${IMAGE_GZ}\n`);
		const tmp = IMAGE + '.part';
		await pipeline(fs.createReadStream(IMAGE_GZ), zlib.createGunzip(), fs.createWriteStream(tmp));
		fs.renameSync(tmp, IMAGE);
	}
	if (!fs.existsSync(KERNEL)) {
		// The image is MBR: 0.fat (boot.scr, plan9.ini, 9qemu.u), 1.img (plan9).
		log('extracting 9qemu.u from the FAT partition (7z)\n');
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p9vm-fat-'));
		try {
			let r = spawnSync('7z', ['x', '-y', `-o${tmp}`, IMAGE, '0.fat'], { stdio: 'ignore' });
			if (r.status !== 0) throw new Error('7z failed to extract 0.fat (is 7z on PATH?)');
			r = spawnSync('7z', ['x', '-y', `-o${tmp}`, path.join(tmp, '0.fat'), '9QEMU.U'], { stdio: 'ignore' });
			const k = path.join(tmp, '9QEMU.U');
			if (r.status !== 0 || !fs.existsSync(k)) throw new Error('7z failed to extract 9QEMU.U');
			fs.copyFileSync(k, KERNEL);
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	}
	return { image: IMAGE, kernel: KERNEL };
}

// ---- tiny ustar writer / reader ----

function octal(n, len) {
	return n.toString(8).padStart(len - 1, '0') + '\0';
}

/**
 * Entries with `dir: true` are directories (name without trailing slash).
 * @param {{name: string, data?: Buffer|string, mode?: number, dir?: boolean}[]} files
 * @returns {Buffer}
 */
export function makeTar(files) {
	const parts = [];
	const now = Math.floor(Date.now() / 1000);
	for (const f of files) {
		const data = f.dir ? Buffer.alloc(0) : Buffer.isBuffer(f.data) ? f.data : Buffer.from(f.data ?? '');
		const name = f.dir ? f.name + '/' : f.name;
		if (Buffer.byteLength(name) > 100) throw new Error(`tar name too long: ${name}`);
		const h = Buffer.alloc(512);
		h.write(name, 0, 100);
		h.write(octal(f.mode ?? (f.dir ? 0o755 : 0o644), 8), 100);
		h.write(octal(0, 8), 108);
		h.write(octal(0, 8), 116);
		h.write(octal(data.length, 12), 124);
		h.write(octal(now, 12), 136);
		h.write('        ', 148);
		h.write(f.dir ? '5' : '0', 156);
		h.write('ustar\0', 257);
		h.write('00', 263);
		let sum = 0;
		for (const b of h) sum += b;
		h.write(octal(sum, 7) + ' ', 148);
		parts.push(h, data, Buffer.alloc((512 - (data.length % 512)) % 512));
	}
	parts.push(Buffer.alloc(1024));
	return Buffer.concat(parts);
}

/** Parse a tar size field (octal, or base-256 when the top bit is set). */
export function tarNum(buf) {
	if (buf[0] & 0x80) {
		let n = buf[0] & 0x7f;
		for (let i = 1; i < buf.length; i++) n = n * 256 + buf[i];
		return n;
	}
	const s = buf.toString('latin1').replace(/\0.*$/s, '').trim();
	return s ? parseInt(s, 8) : 0;
}

/**
 * Walk tar headers in a file (or raw disk image) and return the archive's
 * length including the two-block end marker; 0 if it starts with zeros.
 * @param {string} file
 */
export function tarLength(file) {
	const fd = fs.openSync(file, 'r');
	try {
		const size = fs.fstatSync(fd).size;
		const h = Buffer.alloc(512);
		let off = 0;
		for (;;) {
			if (off + 512 > size) throw new Error(`tar runs off the end of ${file} at ${off}`);
			fs.readSync(fd, h, 0, 512, off);
			if (h.every((b) => b === 0)) return off === 0 ? 0 : Math.min(off + 1024, size);
			let sum = 0;
			for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : h[i];
			if (sum !== tarNum(h.subarray(148, 156))) throw new Error(`bad tar header checksum at ${off} in ${file}`);
			const n = tarNum(h.subarray(124, 136));
			off += 512 + Math.ceil(n / 512) * 512;
		}
	} finally {
		fs.closeSync(fd);
	}
}

// ---- the VM ----

function plan9ini(extra = '') {
	return [
		'console=0',
		'*maxmem=0x140000000',
		'*ncpu=4',
		'nobootprompt=local!/dev/sdF0/fs',
		'user=glenda',
		extra,
	].filter(Boolean).join('\n') + '\n';
}

function runRc() {
	// Runs in the guest; never typed, so its markers are not echoed.
	return `#!/bin/rc
p9vm=/tmp/p9vm
p9in=${DEV.in}
p9out=${DEV.out}
p9outdir=$p9vm/out
mkdir -p $p9vm/in $p9outdir
cd $p9vm/in
if(! ~ $p9vmhasin 0){
	tar xf $p9in || { echo 'P9VM-RESULT<input tar failed>'; exit }
}
echo P9VM-STARTED
rc $p9vm/script.rc
st=$status
if(~ $#st 0) st=''
x=\`{ls $p9outdir}
if(~ $p9vmhasout 1 && ! ~ $#x 0){
	@{cd $p9outdir && tar c . >$p9out} || if(~ $"st '') st='output tar failed'
}
if(~ $p9vmpersist 1){
	for(c in \`{ls /srv | grep '\\.cmd$'}) echo sync >>$c
}
echo 'P9VM-RESULT<'^$"st^'>'
`;
}

/**
 * Boot the VM, run an rc script, collect output, shut down.
 * @param {object} o
 * @param {string} o.script rc script text
 * @param {string} [o.input] path of a tar to attach as the input disk
 * @param {string} [o.outputPath] where to write the output tar
 * @param {number} [o.outSizeMiB] size of the output disk (default 1024)
 * @param {(s: string) => void} [o.onConsole] serial console bytes
 * @param {number} [o.timeoutMs] hard limit for the whole run (default 30 min)
 * @param {string} [o.logPath] full serial transcript
 * @param {boolean} [o.persist] run on vendor/work/persist.qcow2, keep changes
 * @param {number} [o.smp] CPUs (default 4)
 * @returns {Promise<{ok: boolean, status: string, outputBytes: number, bootMs: number, totalMs: number}>}
 */
export async function runVm(o) {
	const t0 = Date.now();
	const onConsole = o.onConsole ?? (() => {});
	await prepare((s) => onConsole(`[p9vm] ${s}`));
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p9vm-'));
	const logFd = o.logPath ? fs.openSync(o.logPath, 'w') : null;
	let qemu = null;
	const cleanup = () => {
		if (qemu && qemu.exitCode === null) {
			try { qemu.kill('SIGKILL'); } catch {}
		}
	};
	process.once('exit', cleanup);
	try {
		// disks
		let sys;
		if (o.persist) {
			if (!fs.existsSync(PERSIST)) {
				const r = spawnSync(QEMU_IMG, ['create', '-q', '-f', 'qcow2', '-F', 'qcow2', '-b', IMAGE, PERSIST]);
				if (r.status !== 0) throw new Error('qemu-img create failed: ' + r.stderr);
			}
			sys = `file=${PERSIST},if=none,id=d0,format=qcow2`;
		} else {
			sys = `file=${IMAGE},if=none,id=d0,format=qcow2,snapshot=on`;
		}
		const ctl = path.join(tmp, 'ctl.tar');
		fs.writeFileSync(ctl, makeTar([
			{ name: 'p9vm/run.rc', data: runRc(), mode: 0o755 },
			{ name: 'p9vm/script.rc', data: o.script, mode: 0o755 },
		]));
		let input = path.join(tmp, 'in.raw');
		if (o.input) {
			const sz = fs.statSync(o.input).size;
			if (sz % 512 === 0 && sz > 0) input = path.resolve(o.input);
			else {
				fs.copyFileSync(o.input, input);
				fs.truncateSync(input, Math.max(512, Math.ceil(sz / 512) * 512));
			}
		} else fs.writeFileSync(input, Buffer.alloc(65536));
		const outRaw = path.join(tmp, 'out.raw');
		fs.writeFileSync(outRaw, '');
		fs.truncateSync(outRaw, (o.outSizeMiB ?? 1024) * 1024 * 1024);
		const ini = path.join(tmp, 'plan9.ini');
		fs.writeFileSync(ini, plan9ini());

		const serialPort = await freePort();
		const monPort = await freePort();
		const args = [
			'-M', 'virt-2.12,gic-version=3', '-cpu', 'cortex-a72',
			'-m', '4G', '-smp', String(o.smp ?? 4),
			'-accel', 'tcg,thread=multi',
			'-kernel', KERNEL,
			'-device', `loader,file=${ini},addr=0x40010000,force-raw=on`,
			'-drive', sys, '-device', 'virtio-blk-pci-non-transitional,drive=d0',
			'-drive', `file=${ctl},if=none,id=d1,format=raw,readonly=on`, '-device', 'virtio-blk-pci-non-transitional,drive=d1',
			'-drive', `file=${input},if=none,id=d2,format=raw,readonly=on`, '-device', 'virtio-blk-pci-non-transitional,drive=d2',
			'-drive', `file=${outRaw},if=none,id=d3,format=raw`, '-device', 'virtio-blk-pci-non-transitional,drive=d3',
			'-display', 'none', '-nodefaults',
			'-chardev', `socket,id=s0,host=127.0.0.1,port=${serialPort},server=on,wait=on`,
			'-serial', 'chardev:s0',
			'-monitor', `tcp:127.0.0.1:${monPort},server=on,wait=off`,
		];
		onConsole(`[p9vm] ${QEMU} ${args.join(' ')}\n`);
		qemu = spawn(QEMU, args, { stdio: ['ignore', 'pipe', 'pipe'] });
		let qemuErr = '';
		qemu.stdout.on('data', (d) => { qemuErr += d; });
		qemu.stderr.on('data', (d) => { qemuErr += d; });
		const exited = new Promise((res) => qemu.on('exit', (c) => res(c)));

		const sock = await connectRetry(serialPort, 20000, () => qemu.exitCode !== null);
		let text = '';
		let since = ''; // everything after the run command was sent
		const waiters = [];
		sock.on('data', (d) => {
			const s = d.toString('latin1');
			text += s;
			since += s;
			if (since.length > 1 << 20) since = since.slice(-(1 << 19));
			if (text.length > 1 << 20) text = text.slice(-(1 << 19));
			if (logFd !== null) fs.writeSync(logFd, d);
			onConsole(s);
			for (const w of waiters.slice()) w();
		});
		const send = (s) => sock.write(s);
		const deadline = t0 + (o.timeoutMs ?? 30 * 60 * 1000);
		/** Wait until re matches the console text; returns the match. */
		const waitFor = (re, poll) => new Promise((res, rej) => {
			let timer = null, iv = null;
			const done = (f, v) => {
				clearTimeout(timer); clearInterval(iv);
				waiters.splice(waiters.indexOf(check), 1);
				f(v);
			};
			const check = () => {
				const m = re.exec(text);
				if (m) { text = text.slice(m.index + m[0].length); done(res, m); }
			};
			waiters.push(check);
			timer = setTimeout(() => done(rej, Object.assign(new Error(`timeout waiting for ${re}`), { timeout: true })),
				Math.max(0, deadline - Date.now()));
			exited.then(() => done(rej, new Error(`qemu exited: ${qemuErr.trim()}`)));
			if (poll) iv = setInterval(poll, 3000);
			check();
		});

		// The injected plan9.ini answers the boot questions (nobootprompt,
		// user); if one is asked anyway, or the kernel panics, give up now.
		const b = await waitFor(/init: starting \/bin\/rc|bootargs is [^\n]*\]|user\[[^\n]*\]|panic: [^\n]*/);
		if (!b[0].startsWith('init')) throw new Error(`boot failed: ${b[0]}`);
		// Take over the console rc: set a prompt whose echo cannot match.
		const setPrompt = () => send("prompt=('p9vm'^'> ' '\t')\n");
		setPrompt();
		await waitFor(/p9vm> /, setPrompt);
		const bootMs = Date.now() - t0;
		onConsole(`\n[p9vm] shell ready after ${(bootMs / 1000).toFixed(1)}s\n`);
		const env = [
			`p9vmhasin=${o.input ? 1 : 0}`,
			`p9vmhasout=${o.outputPath ? 1 : 0}`,
			`p9vmpersist=${o.persist ? 1 : 0}`,
		].join(' ');
		// Let any repeated prompt commands drain, then forget them.
		await sleep(1500);
		text = '';
		for (const l of o.typeFirst ?? []) {
			send(l + '\n');
			await waitFor(/p9vm> /);
		}
		since = '';
		send(`mkdir -p /tmp && cd /tmp && rm -rf /tmp/p9vm && tar xf ${DEV.ctl} && ${env} rc /tmp/p9vm/run.rc\n`);
		// run.rc ends with the result marker; a prompt before it means the
		// command line itself failed.
		const m = await waitFor(/P9VM-RESULT<([^>]*)>|p9vm> /);
		const status = m[1] ?? 'p9vm: guest command line failed (see console)';

		// hjfs reports a finished sync on the console (its stderr); wait for
		// it before pulling the plug on a persistent disk.
		if (o.persist) {
			const end = Math.min(deadline, Date.now() + 120000);
			while (!/hjfs: sync/.test(since) && Date.now() < end) await sleep(200);
			if (!/hjfs: sync/.test(since)) onConsole('\n[p9vm] warning: no hjfs sync confirmation\n');
		}

		// shut down
		await monitorQuit(monPort);
		await Promise.race([exited, sleep(10000)]);
		cleanup();
		await exited;

		let outputBytes = 0;
		if (o.outputPath) {
			outputBytes = tarLength(outRaw);
			fs.mkdirSync(path.dirname(path.resolve(o.outputPath)), { recursive: true });
			if (outputBytes === 0) fs.writeFileSync(o.outputPath, '');
			else {
				fs.truncateSync(outRaw, outputBytes);
				fs.copyFileSync(outRaw, o.outputPath);
			}
		}
		return { ok: status === '', status, outputBytes, bootMs, totalMs: Date.now() - t0 };
	} finally {
		cleanup();
		process.removeListener('exit', cleanup);
		if (logFd !== null) fs.closeSync(logFd);
		// QEMU may hold files for a moment after exit on Windows.
		for (let i = 0; i < 20; i++) {
			try { fs.rmSync(tmp, { recursive: true, force: true }); break; } catch { await sleep(250); }
		}
	}
}

function sleep(ms) {
	return new Promise((r) => setTimeout(r, ms));
}

function freePort() {
	return new Promise((res, rej) => {
		const s = net.createServer();
		s.listen(0, '127.0.0.1', () => {
			const p = s.address().port;
			s.close(() => res(p));
		});
		s.on('error', rej);
	});
}

async function connectRetry(port, ms, dead) {
	const end = Date.now() + ms;
	for (;;) {
		try {
			return await new Promise((res, rej) => {
				const s = net.connect(port, '127.0.0.1', () => res(s));
				s.on('error', rej);
			});
		} catch (e) {
			if (dead() || Date.now() > end) throw new Error(`cannot connect to qemu serial port: ${e.message}`);
			await sleep(200);
		}
	}
}

async function monitorQuit(port) {
	try {
		await new Promise((res) => {
			const s = net.connect(port, '127.0.0.1', () => { s.write('quit\n'); setTimeout(() => { s.destroy(); res(); }, 500); });
			s.on('error', () => res());
		});
	} catch {}
}

// ---- CLI ----

function parseArgs(argv) {
	const o = { _: [] };
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a.startsWith('--')) {
			const k = a.slice(2);
			if (['persist', 'quiet'].includes(k)) o[k] = true;
			else if (k === 'type') (o.type ??= []).push(argv[++i]);
			else o[k] = argv[++i];
		} else o._.push(a);
	}
	return o;
}

async function main() {
	const a = parseArgs(process.argv.slice(2));
	const cmd = a._[0];
	if (cmd === 'prepare') {
		const r = await prepare((s) => process.stderr.write(s));
		console.log(JSON.stringify(r));
		return 0;
	}
	if (cmd !== 'run' || !a.script) {
		process.stderr.write('usage: node tools/p9vm.mjs run --script f.rc [--in in.tar] [--out out.tar] [--out-size MiB] [--timeout secs] [--log vm.log] [--persist] [--quiet]\n       node tools/p9vm.mjs prepare\n');
		return 2;
	}
	const r = await runVm({
		script: fs.readFileSync(a.script, 'utf8'),
		input: a.in,
		outputPath: a.out,
		outSizeMiB: a['out-size'] ? Number(a['out-size']) : undefined,
		timeoutMs: (a.timeout ? Number(a.timeout) : 1800) * 1000,
		logPath: a.log,
		persist: a.persist,
		typeFirst: a.type,
		onConsole: a.quiet ? undefined : (s) => process.stdout.write(s),
	});
	process.stderr.write(`\n[p9vm] status '${r.status}' boot ${(r.bootMs / 1000).toFixed(1)}s total ${(r.totalMs / 1000).toFixed(1)}s` +
		(a.out ? ` output ${r.outputBytes} bytes -> ${a.out}` : '') + '\n');
	return r.ok ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	main().then((c) => process.exit(c), (e) => {
		process.stderr.write(`[p9vm] error: ${e.message}\n`);
		process.exit(e.timeout ? 124 : 3);
	});
}
