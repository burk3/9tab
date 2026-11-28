#!/usr/bin/env node
// SPDX-License-Identifier: MIT
//
// Read a tar written by 9front's tar and write a manifest
// (path, mode, uid, gid, size, mtime per entry) plus a size summary.
//
//   node tools/p9vm/manifest.mjs vendor/seed/9front-arm64.tar vendor/seed/MANIFEST.txt
//
// Prints the summary (total, /arm64/bin, 30 largest files, minimal shell
// node subset) to stdout.

import fs from 'node:fs';

/** @typedef {{path: string, type: string, mode: number, uid: string, gid: string, size: number, mtime: number}} Entry */

function num(b) {
	if (b[0] & 0x80) {
		let n = b[0] & 0x7f;
		for (let i = 1; i < b.length; i++) n = n * 256 + b[i];
		return n;
	}
	const s = b.toString('latin1').replace(/\0.*$/s, '').trim();
	return s ? parseInt(s, 8) : 0;
}
function str(b) {
	const i = b.indexOf(0);
	return b.subarray(0, i < 0 ? b.length : i).toString('utf8');
}

/** @param {string} file @returns {Entry[]} */
export function readTar(file) {
	const fd = fs.openSync(file, 'r');
	const size = fs.fstatSync(fd).size;
	const h = Buffer.alloc(512);
	/** @type {Entry[]} */
	const out = [];
	let off = 0;
	while (off + 512 <= size) {
		fs.readSync(fd, h, 0, 512, off);
		if (h.every((x) => x === 0)) break;
		let name = str(h.subarray(0, 100));
		const magic = h.subarray(257, 262).toString('latin1');
		if (magic === 'ustar') {
			const prefix = str(h.subarray(345, 500));
			if (prefix) name = prefix + '/' + name;
		}
		const tf = String.fromCharCode(h[156] || 0x30);
		const sz = num(h.subarray(124, 136));
		const isDir = tf === '5' || name.endsWith('/');
		out.push({
			path: '/' + name.replace(/\/$/, ''),
			type: isDir ? 'd' : tf === '0' ? '-' : tf,
			mode: num(h.subarray(100, 108)) & 0o7777,
			uid: str(h.subarray(265, 297)) || String(num(h.subarray(108, 116))),
			gid: str(h.subarray(297, 329)) || String(num(h.subarray(116, 124))),
			size: isDir ? 0 : sz,
			mtime: num(h.subarray(136, 148)),
		});
		off += 512 + Math.ceil((isDir ? 0 : sz) / 512) * 512;
	}
	fs.closeSync(fd);
	return out;
}

/** Files of the minimal shell node (paths without leading /). */
export const MINIMAL = {
	'shell and core file utilities': [
		'arm64/init', 'arm64/bin/rc', 'rc/lib/rcmain',
		...'awk basename bind cat chgrp chmod cmp cp date dd diff du echo ed grep ls mkdir mntgen mount mv ns ps pwd read rm sed sleep sort srv tail tee test time touch tr unmount uniq wc xd'
			.split(' ').map((n) => 'arm64/bin/' + n),
	],
	'auth': 'factotum authsrv keyfs changeuser secstore secstored wrkey login newns'.split(' ').map((n) => 'arm64/bin/auth/' + n),
	'ip and name service': [
		...'ipconfig ping'.split(' ').map((n) => 'arm64/bin/ip/' + n),
		...'cs dns query csquery dnsquery dnsgetip'.split(' ').map((n) => 'arm64/bin/ndb/' + n),
	],
	'listen, export, remote': [
		'arm64/bin/aux/listen', 'arm64/bin/aux/listen1', 'arm64/bin/exportfs', 'arm64/bin/tlsclient',
		'arm64/bin/tlssrv', 'arm64/bin/srvfs', 'arm64/bin/auth/guard.srv',
		'rc/bin/rcpu', 'rc/bin/rimport', 'rc/bin/rexport', 'rc/bin/service/tcp17019', 'rc/bin/service/tcp17020', 'rc/bin/service.auth/tcp567',
	],
	'config': ['lib/namespace', 'lib/ndb/local', 'lib/ndb/common', 'adm/users', 'rc/bin/cpurc', 'rc/bin/termrc'],
};

function human(n) {
	if (n >= 1 << 20) return (n / (1 << 20)).toFixed(1) + ' MiB';
	if (n >= 1 << 10) return (n / (1 << 10)).toFixed(1) + ' KiB';
	return n + ' B';
}

function main() {
	const [tar, manifest] = process.argv.slice(2);
	if (!tar || !manifest) {
		process.stderr.write('usage: manifest.mjs seed.tar MANIFEST.txt\n');
		process.exit(2);
	}
	const ents = readTar(tar);
	const lines = ['# path\tmode\tuid\tgid\tsize\tmtime'];
	for (const e of ents)
		lines.push(`${e.path}\t${e.type}${e.mode.toString(8).padStart(4, '0')}\t${e.uid}\t${e.gid}\t${e.size}\t${e.mtime}`);
	fs.writeFileSync(manifest, lines.join('\n') + '\n');

	const files = ents.filter((e) => e.type !== 'd');
	const sum = (a) => a.reduce((s, e) => s + e.size, 0);
	const under = (p) => files.filter((e) => e.path.startsWith(p + '/'));
	const o = [];
	o.push(`tar file: ${human(fs.statSync(tar).size)} (${fs.statSync(tar).size} bytes)`);
	o.push(`entries: ${ents.length} (${files.length} files, ${ents.length - files.length} directories)`);
	o.push(`file bytes: ${human(sum(files))}`);
	for (const p of ['/arm64/bin', '/arm64/lib', '/arm64/include', '/lib', '/sys/lib', '/sys/man', '/sys/include', '/rc', '/acme', '/mail', '/adm', '/usr'])
		o.push(`  ${p}: ${human(sum(under(p)))} in ${under(p).length} files`);
	o.push('', '30 largest files:');
	for (const e of [...files].sort((a, b) => b.size - a.size).slice(0, 30))
		o.push(`  ${String(e.size).padStart(10)}  ${e.path}`);
	o.push('', 'minimal shell node subset:');
	const byPath = new Map(files.map((e) => [e.path, e]));
	let total = 0;
	const missing = [];
	for (const [group, list] of Object.entries(MINIMAL)) {
		let g = 0;
		for (const p of list) {
			const e = byPath.get('/' + p);
			if (e) g += e.size;
			else missing.push(p);
		}
		total += g;
		o.push(`  ${group}: ${human(g)}`);
	}
	const rcbin = files.filter((e) => e.path.startsWith('/rc/') && !MINIMAL['listen, export, remote'].includes(e.path.slice(1)) && !MINIMAL.config.includes(e.path.slice(1)) && e.path !== '/rc/lib/rcmain');
	o.push(`  all of /rc (scripts): ${human(sum(rcbin))}`);
	total += sum(rcbin);
	o.push(`  total: ${human(total)}`);
	if (missing.length) o.push(`  not in the seed: ${missing.join(' ')}`);
	console.log(o.join('\n'));
}

if (process.argv[1] && process.argv[1].endsWith("manifest.mjs")) main();
