// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

import { untar, tar, gunzipMaybe, isGzip } from '../host/tar.mjs';
import { Tree, loadTar, DMDIR } from '../host/rootfs.mjs';
import { mkroot, collect, globRe, looksExecutable, parseManifest, R_MAGIC } from '../tools/mkroot.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const te = new TextEncoder(), td = new TextDecoder();

/**
 * Hand-built header block, independent of host/tar.mjs. Fields are
 * written as given (strings verbatim), then the checksum.
 */
function hdr(f) {
	const h = new Uint8Array(512);
	const put = (o, n, s) => { const b = typeof s === 'string' ? te.encode(s) : s; h.set(b.subarray(0, n), o); };
	put(0, 100, f.name ?? '');
	put(100, 8, f.mode ?? '000644 \0');
	put(108, 8, f.uid ?? '000000 \0');
	put(116, 8, f.gid ?? '000000 \0');
	put(124, 12, f.size ?? '00000000000 ');
	put(136, 12, f.mtime ?? '00000000000 ');
	h[156] = (f.type ?? '0').charCodeAt(0);
	put(157, 100, f.linkname ?? '');
	put(257, 6, f.magic ?? 'ustar\0');
	put(263, 2, f.version ?? '00');
	put(265, 32, f.uname ?? '');
	put(297, 32, f.gname ?? '');
	put(345, 155, f.prefix ?? '');
	h.fill(0x20, 148, 156);
	let s = 0;
	for (const c of h) s += c;
	put(148, 8, s.toString(8).padStart(6, '0') + '\0 ');
	return h;
}
const oct = (v, n) => v.toString(8).padStart(n - 1, '0') + ' ';
function body(data) {
	const b = typeof data === 'string' ? te.encode(data) : data;
	const out = new Uint8Array(Math.ceil(b.length / 512) * 512);
	out.set(b);
	return out;
}
function cat(...parts) {
	let n = 0;
	for (const p of parts) n += p.length;
	const out = new Uint8Array(n + 1024);	/* two zero blocks */
	n = 0;
	for (const p of parts) { out.set(p, n); n += p.length; }
	return out;
}

/**
 * The header logic of 9front's sys/src/cmd/tar.c (readhdr: parsepax,
 * getname, parsehdr, parsename, isdir), ported to check what our writer
 * emits is read the way 9front reads it.
 */
function read9front(img) {
	const out = [];
	const cs = (b, o, n) => { let e = o; while (e < o + n && b[e]) e++; return td.decode(b.subarray(o, e)); };
	const octal = (b, o, n) => parseInt(cs(b, o, n).trim() || '0', 8);
	let off = 0, paxname = null;
	for (;;) {
		const bp = img.subarray(off, off + 512);
		const isustar = cs(bp, 257, 6) === 'ustar';		/* strcmp(bp->magic, "ustar") */
		const name0 = bp[345] === 0 || !isustar ? cs(bp, 0, 100) : cs(bp, 345, 155) + '/' + cs(bp, 0, 100);
		if (name0 === '') break;
		const size = octal(bp, 124, 12);
		const lf = String.fromCharCode(bp[156]);
		off += 512;
		if (isustar && lf === 'x') {
			const recs = td.decode(img.subarray(off, off + size));
			const m = /^\d+ path=(.*)\n/m.exec(recs);
			if (m) paxname = m[1];
			off += Math.ceil(size / 512) * 512;
			continue;
		}
		const name = paxname ?? name0;
		paxname = null;
		const isdir = lf === '5' || name.endsWith('/') || (octal(bp, 100, 8) & 0o170000) === 0o40000;
		out.push({ name, mode: (octal(bp, 100, 8) & 0o777) | (isdir ? DMDIR : 0), uid: cs(bp, 265, 32) });
		off += isdir ? 0 : Math.ceil(size / 512) * 512;
	}
	return out;
}

test('round trip', () => {
	const big = new Uint8Array(70000).map((_, i) => i * 31);
	const entries = [
		{ name: 'adm', type: 'dir', mode: 0o775, uid: 'adm', gid: 'adm', mtime: 1234567890 },
		{ name: 'adm/users', data: 'adm:adm:adm:\n', mode: 0o664, uid: 'adm', gid: 'adm', mtime: 1234567891 },
		{ name: 'arm64/bin/ls', data: big, mode: 0o775 },
		{ name: 'empty', data: '' },
		{ name: 'lib/ünïcode', data: 'ü' },
	];
	const img = tar(entries);
	assert.equal(img.length % 10240, 0);
	const back = [...untar(img)];
	assert.deepEqual(back.map((e) => [e.name, e.type, e.mode, e.uid, e.gid, e.mtime]), [
		['adm', 'dir', 0o775, 'adm', 'adm', 1234567890],
		['adm/users', 'file', 0o664, 'adm', 'adm', 1234567891],
		['arm64/bin/ls', 'file', 0o775, 'glenda', 'glenda', 0],
		['empty', 'file', 0o664, 'glenda', 'glenda', 0],
		['lib/ünïcode', 'file', 0o664, 'glenda', 'glenda', 0],
	]);
	assert.equal(td.decode(back[1].data), 'adm:adm:adm:\n');
	assert.deepEqual(back[2].data, big);
	assert.equal(back[2].data.buffer, img.buffer, 'data is a view, not a copy');
	assert.equal(back[3].data.length, 0);
	/* the header layout 9front tar expects */
	assert.equal(td.decode(img.subarray(257, 265)), 'ustar\x0000');
	assert.equal(img[156], 0x35);			/* '5' */
	assert.equal(td.decode(img.subarray(0, 4)), 'adm/');	/* directories end in '/' */
	assert.deepEqual(read9front(img).map((e) => e.name), ['adm/', 'adm/users', 'arm64/bin/ls', 'empty', 'lib/ünïcode']);
});

test('long names: prefix split, pax path, long user names', () => {
	const deep = Array.from({ length: 12 }, (_, i) => 'directory' + i).join('/') + '/file.c';	/* 126 bytes */
	const flat = 'x'.repeat(180);						/* no '/' to split at */
	const huge = 'd/'.repeat(150) + 'f';					/* > 255 */
	const img = tar([
		{ name: deep, data: 'deep' },
		{ name: flat, data: 'flat' },
		{ name: huge, type: 'dir' },
		{ name: 'u', data: 'u', uid: 'a-user-name-longer-than-32-bytes!!', gid: 'g' },
	]);
	const back = [...untar(img)];
	assert.deepEqual(back.map((e) => e.name), [deep, flat, huge.replace(/\/$/, ''), 'u']);
	assert.equal(td.decode(back[0].data), 'deep');
	assert.equal(td.decode(back[1].data), 'flat');
	assert.equal(back[2].type, 'dir');
	assert.equal(back[3].uid, 'a-user-name-longer-than-32-bytes!!');
	assert.equal(back[3].gid, 'g');
	/* the first used the prefix field, the second a pax record */
	assert.notEqual(img[345], 0);
	const nine = read9front(img);
	assert.deepEqual(nine.map((e) => e.name), [deep, flat, huge + '/', 'u']);
	assert.equal(nine[2].mode >>> 0, (DMDIR | 0o775) >>> 0);
});

test('hand-built ustar with the prefix field', () => {
	const img = cat(
		hdr({ name: 'sys/src/cmd/', type: '5', mode: '000775 \0', uname: 'sys', gname: 'sys', prefix: 'usr/glenda' }),
		hdr({ name: 'tar.c', type: '0', mode: '0000644\0', size: oct(5, 12), mtime: oct(1700000000, 12), uname: 'glenda', gname: 'sys', prefix: 'usr/glenda/sys/src/cmd' }),
		body('hello'),
	);
	const e = [...untar(img)];
	assert.equal(e.length, 2);
	assert.deepEqual([e[0].name, e[0].type, e[0].mode, e[0].uid], ['usr/glenda/sys/src/cmd', 'dir', 0o775, 'sys']);
	assert.deepEqual([e[1].name, e[1].type, e[1].mode, e[1].uid, e[1].gid, e[1].mtime],
		['usr/glenda/sys/src/cmd/tar.c', 'file', 0o644, 'glenda', 'sys', 1700000000]);
	assert.equal(td.decode(e[1].data), 'hello');
});

test('what 9front tar writes: %6lo modes, NUL typeflag, pax/romana + PAXED', () => {
	/* mkhdr: sprint("%6lo ", mode), "%11lluo ", linkflag LF_PLAIN1 '\0'; mkpaxhdr for names > 99 */
	const longname = 'usr/glenda/' + 'n'.repeat(120);
	const rec = (() => { let n = 0, nn = longname.length + 1; while (n !== nn) { n = nn; nn = `${n} path=${longname}\n`.length; } return `${n} path=${longname}\n`; })();
	const img = cat(
		hdr({ name: 'usr/', type: '5', mode: '   775 ', size: '          0 ', mtime: '14000000000 ', uname: 'glenda', gname: 'glenda' }),
		hdr({ name: 'usr/f', type: '\0', mode: '   664 ', size: '          3 ', mtime: '14000000000 ', uname: 'glenda', gname: 'glenda' }),
		body('abc'),
		hdr({ name: 'pax/romana', type: 'x', mode: '   664 ', size: oct(rec.length, 12), uname: 'glenda', gname: 'glenda' }),
		body(rec),
		hdr({ name: 'PAXED', type: '\0', mode: '   664 ', size: '          2 ', uname: 'glenda', gname: 'glenda' }),
		body('zz'),
	);
	const e = [...untar(img)];
	assert.deepEqual(e.map((x) => [x.name, x.type, x.mode, x.mtime]), [
		['usr', 'dir', 0o775, 0o14000000000],
		['usr/f', 'file', 0o664, 0o14000000000],
		[longname, 'file', 0o664, 0],
	]);
	assert.equal(td.decode(e[2].data), 'zz');
});

test('GNU long names, pax records, links and specials skipped', () => {
	const gnu = 'ustar  \0';
	const ln = 'a/'.repeat(80) + 'gnulong';
	const img = cat(
		hdr({ name: '././@LongLink', type: 'L', magic: gnu, version: '', size: oct(ln.length + 1, 12) }),
		body(ln + '\0'),
		hdr({ name: 'truncated', type: '0', magic: gnu, version: '', size: oct(1, 12), uname: 'u1', gname: 'g1' }),
		body('1'),
		hdr({ name: 'PaxHeaders/x', type: 'x', size: oct(51, 12) }),
		body('21 path=pax/name.txt\n14 uname=paxu\n16 mtime=99.125\n'),
		hdr({ name: 'ignored', type: '0', size: oct(2, 12), uname: 'hdru' }),
		body('px'),
		hdr({ name: 'hard', type: '1', linkname: 'pax/name.txt' }),
		hdr({ name: 'sym', type: '2', linkname: '/elsewhere' }),
		hdr({ name: 'dev', type: '3' }),
		hdr({ name: 'fifo', type: '6' }),
		hdr({ name: './dot/', type: '5' }),
		hdr({ name: 'old-style-dir/', type: '0', magic: '\0\0\0\0\0\0', version: '\0\0', uid: '000144 \0' }),
	);
	const e = [...untar(img)];
	assert.deepEqual(e.map((x) => [x.name, x.type]), [
		[ln, 'file'], ['pax/name.txt', 'file'], ['hard', 'link'], ['sym', 'symlink'], ['dot', 'dir'], ['old-style-dir', 'dir'],
	]);
	assert.equal(e[0].uid, 'u1');
	assert.equal(td.decode(e[0].data), '1');
	assert.equal(e[1].uid, 'paxu');
	assert.equal(e[1].mtime, 99);
	assert.equal(td.decode(e[1].data), 'px');
	assert.equal(e[2].linkname, 'pax/name.txt');
	assert.equal(e[3].linkname, '/elsewhere');
	assert.equal(e[5].uid, '100');			/* no uname: numeric uid */

	/* a corrupted header is an error */
	const bad = img.slice();
	bad[5] ^= 1;
	assert.throws(() => [...untar(bad)], /checksum/);
	/* a truncated member */
	assert.throws(() => [...untar(img.subarray(0, 700))], /truncated/);
});

test('base-256 sizes are read', () => {
	const h = hdr({ name: 'b', size: new Uint8Array([0x80, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 3]) });
	const e = [...untar(cat(h, body('xyz')))];
	assert.equal(td.decode(e[0].data), 'xyz');
});

test('gzip detection and decompression (bytes and streams)', async () => {
	const img = tar([{ name: 'f', data: 'gzipped content' }]);
	const gz = await collectStream(new Blob([img]).stream().pipeThrough(new CompressionStream('gzip')));
	assert.ok(isGzip(gz));
	assert.ok(!isGzip(img));
	assert.deepEqual(await gunzipMaybe(gz), img);
	assert.equal(await gunzipMaybe(img), img, 'not gzip: returned as is');
	assert.deepEqual(await gunzipMaybe(gz.buffer), img);
	/* streams, with the magic split across one-byte chunks */
	assert.deepEqual(await gunzipMaybe(chunked(gz, 1)), img);
	assert.deepEqual(await gunzipMaybe(chunked(gz, 4096)), img);
	assert.deepEqual(await gunzipMaybe(chunked(img, 1000)), img);
	assert.deepEqual(await gunzipMaybe(chunked(new Uint8Array(0), 1)), new Uint8Array(0));
	assert.throws(() => loadTar(new Tree(), gz), /gzip/);
});

async function collectStream(s) {
	const parts = [];
	for await (const p of s) parts.push(p);
	const n = parts.reduce((a, p) => a + p.length, 0);
	const out = new Uint8Array(n);
	let o = 0;
	for (const p of parts) { out.set(p, o); o += p.length; }
	return out;
}
function chunked(b, n) {
	let o = 0;
	return new ReadableStream({
		pull(c) {
			if (o >= b.length) { c.close(); return; }
			c.enqueue(b.slice(o, o + n));
			o += n;
		},
	});
}

test('loadTar populates a tree', () => {
	const img = tar([
		{ name: 'bin', type: 'dir', mode: 0o775, uid: 'sys', gid: 'sys' },
		{ name: 'arm64/bin/rc', data: 'RC', mode: 0o775, uid: 'sys', gid: 'sys', mtime: 42 },
		{ name: 'lib/namespace', data: 'ns', mode: 0o664 },
	]);
	const tree = new Tree({ uid: 'glenda', now: () => 7 });
	const r = loadTar(tree, img, { prefix: '/root' });
	assert.deepEqual(r, { files: 2, dirs: 1, skipped: [] });
	const st = tree.stat('/root/arm64/bin/rc');
	assert.equal(st.mode, 0o775);
	assert.equal(st.uid, 'sys');
	assert.equal(st.mtime, 42);
	assert.equal(td.decode(tree.readFile('/root/arm64/bin/rc')), 'RC');
	/* a missing parent got a sane directory */
	const p = tree.stat('/root/arm64');
	assert.equal(p.mode >>> 0, (DMDIR | 0o775) >>> 0);
	assert.equal(p.uid, 'glenda');
	assert.equal(tree.stat('/root/bin').mode >>> 0, (DMDIR | 0o775) >>> 0);
	/* member data is borrowed from the image */
	assert.equal(tree.walk('/root/lib/namespace').data.buffer, img.buffer);
});

test('a real tar from the reference tree (GNU tar, in 9front awk tests)', { skip: !existsSync(join(root, 'reference/9front/sys/src/cmd/awk/test/arnold-fixes.tar')) }, () => {
	/* No tar written by Plan 9 tools is in the tree; this one is old-GNU format. */
	const img = new Uint8Array(readFileSync(join(root, 'reference/9front/sys/src/cmd/awk/test/arnold-fixes.tar')));
	const e = [...untar(img)];
	assert.equal(e[0].name, 'arnold-fixes');
	assert.equal(e[0].type, 'dir');
	assert.equal(e[0].mode, 0o755);
	assert.equal(e[0].uid, 'bwk');
	assert.equal(e[0].gid, 'fac');
	assert.equal(e[1].name, 'arnold-fixes/unary-plus.bad');
	assert.equal(e[1].data.length, 0o27);
	assert.equal(td.decode(e[1].data.subarray(0, 2)), 'q\n');
	assert.ok(e.length > 5);
	assert.ok(e.every((x) => x.name.startsWith('arnold-fixes')));
	const tree = new Tree();
	const r = loadTar(tree, img);
	assert.equal(r.files + r.dirs, e.length);
	assert.equal(tree.stat('/arnold-fixes/unary-plus.bad').length, 0o27);
});

test('mkroot: modes, manifest, executables, determinism', async () => {
	const dir = mkdtempSync(join(tmpdir(), '9back-mkroot-'));
	try {
		const w = (p, d) => { mkdirSync(dirname(join(dir, p)), { recursive: true }); writeFileSync(join(dir, p), d); };
		w('arm64/bin/ls', 'not really a binary');
		w('rc/bin/ps', 'echo hi');
		w('lib/script', '#!/bin/rc\necho');
		const aout = new Uint8Array(40);
		new DataView(aout.buffer).setUint32(0, R_MAGIC);	/* big-endian, as a.out.h */
		w('usr/glenda/prog', aout);
		w('lib/plain', 'text');
		w('adm/users', 'adm:adm:adm:\n');
		w('special/thing', 'x');
		w('.9back-modes', '# mode uid gid path\n664 adm adm adm/users\nd775 adm - adm\n600 - - lib/plain\n');
		const opts = { uid: 'sys', gid: 'sys', mtime: 1000, exec: ['special/**'] };
		const ents = collect(dir, opts);
		const m = Object.fromEntries(ents.map((e) => [e.name, [e.type, e.mode.toString(8), e.uid, e.gid]]));
		assert.deepEqual(m, {
			'adm': ['dir', '775', 'adm', 'sys'],
			'adm/users': ['file', '664', 'adm', 'adm'],
			'arm64': ['dir', '775', 'sys', 'sys'],
			'arm64/bin': ['dir', '775', 'sys', 'sys'],
			'arm64/bin/ls': ['file', '775', 'sys', 'sys'],
			'lib': ['dir', '775', 'sys', 'sys'],
			'lib/plain': ['file', '600', 'sys', 'sys'],
			'lib/script': ['file', '775', 'sys', 'sys'],
			'rc': ['dir', '775', 'sys', 'sys'],
			'rc/bin': ['dir', '775', 'sys', 'sys'],
			'rc/bin/ps': ['file', '775', 'sys', 'sys'],
			'special': ['dir', '775', 'sys', 'sys'],
			'special/thing': ['file', '775', 'sys', 'sys'],
			'usr': ['dir', '775', 'sys', 'sys'],
			'usr/glenda': ['dir', '775', 'sys', 'sys'],
			'usr/glenda/prog': ['file', '775', 'sys', 'sys'],
		});
		assert.deepEqual(ents.map((e) => e.name), Object.keys(m).sort());
		assert.ok(!ents.some((e) => e.name === '.9back-modes'));

		const a = mkroot(dir, opts), b = mkroot(dir, opts);
		assert.deepEqual(a, b);
		const ga = mkroot(dir, { ...opts, gzip: true }), gb = mkroot(dir, { ...opts, gzip: true });
		assert.deepEqual(ga, gb);
		assert.equal(ga[9], 0xff);

		/* the command line */
		const out = join(dir, '..', `${dir.split(/[\\/]/).pop()}.tar.gz`);
		execFileSync(process.execPath, [join(root, 'tools/mkroot.mjs'), dir, out, '--uid', 'sys', '--gid', 'sys', '--mtime', '1000', '--exec', 'special/**']);
		const img = new Uint8Array(readFileSync(out));
		rmSync(out);
		assert.deepEqual(img, ga);
		const tree = new Tree();
		return gunzipMaybe(img).then((t) => {
			loadTar(tree, t);
			assert.equal(tree.stat('/usr/glenda/prog').mode, 0o775);
			assert.equal(tree.stat('/adm/users').uid, 'adm');
			assert.equal(td.decode(tree.readFile('/lib/script')), '#!/bin/rc\necho');
		});
	} finally {
		setTimeout(() => rmSync(dir, { recursive: true, force: true }), 0);
	}
});

test('mkroot helpers', () => {
	assert.ok(globRe('*/bin/**').test('arm64/bin/ls'));
	assert.ok(globRe('*/bin/**').test('arm64/bin/aux/vga'));
	assert.ok(!globRe('*/bin/**').test('usr/glenda/bin/x/y'.replace('usr/glenda/', 'a/b/')));
	assert.ok(globRe('**/*.rc').test('x.rc'));
	assert.ok(globRe('**/*.rc').test('a/b/x.rc'));
	assert.ok(globRe('lib/[a-c]?').test('lib/bz'));
	assert.ok(!globRe('lib/[!a-c]?').test('lib/bz'));
	assert.equal(R_MAGIC, 0x8c47);
	const a = new Uint8Array(32);
	a.set([0, 0, 0x8c, 0x47]);
	assert.ok(looksExecutable(a));
	assert.ok(looksExecutable(te.encode('#!/bin/rc')));
	assert.ok(!looksExecutable(te.encode('plain text that is long enough to be checked')));
	assert.throws(() => parseManifest('bad line'), /expected/);
	assert.throws(() => parseManifest('999 a b c'), /bad mode/);
	assert.deepEqual([...parseManifest('0644 a b ./x y/\n')], [['x y', { mode: 0o644, uid: 'a', gid: 'b' }]]);
});
