// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';

import { Fs9p, Errors, IOHDRSZ } from '../host/fs9p.mjs';
import { Tree, DMDIR as TDMDIR } from '../host/rootfs.mjs';
import {
	Client, P9Error, tmsg, decodeR, encodeDir, text, T, R, NOTAG, NOFID,
	OREAD, OWRITE, ORDWR, OEXEC, OTRUNC, ORCLOSE, DMDIR, DMAPPEND, DMEXCL,
} from './helpers/9pclient.mjs';

const te = new TextEncoder();

/** Tree with a few files; clock fixed at 1000 s. */
function mktree(opts = {}) {
	const tree = new Tree({ uid: 'glenda', now: () => 1000, ...opts });
	tree.mkdir('/usr/glenda', { mode: 0o775 });
	tree.mkdir('/sys', { mode: 0o775, uid: 'sys', gid: 'sys' });
	tree.writeFile('/usr/glenda/hello', 'hello world\n');
	tree.writeFile('/usr/glenda/secret', 'shh', { mode: 0o600 });
	return tree;
}

/** Server + versioned/attached client (fid 0 = root). */
async function setup({ srvOpts = {}, user = 'glenda', msize = 8192 + IOHDRSZ, tree = mktree() } = {}) {
	const srv = new Fs9p(tree, srvOpts);
	const c = new Client(srv.request);
	await c.version(msize);
	await c.attach(0, user);
	return { srv, c, tree };
}

/** Expect an Rerror with exactly this string. */
async function rejects(p, ename) {
	await assert.rejects(p, (e) => {
		assert.ok(e instanceof P9Error, `expected Rerror, got ${e}`);
		assert.equal(e.message, ename);
		return true;
	});
}

function deferred() {
	let resolve, reject;
	const promise = new Promise((a, b) => { resolve = a; reject = b; });
	return { promise, resolve, reject };
}

test('version negotiation', async () => {
	const srv = new Fs9p(mktree(), { msize: 65536 });
	const c = new Client(srv.request);
	let m = await c.version(8216);
	assert.equal(m.version, '9P2000');
	assert.equal(m.msize, 8216);
	assert.equal(m.tag, NOTAG);
	m = await c.version(1 << 24);			/* server never increases */
	assert.equal(m.msize, 65536);
	m = await c.version(8216, '9P2000.L');		/* suffix after '.' stripped */
	assert.equal(m.version, '9P2000');
	m = await c.version(8216, '9P2000.u');
	assert.equal(m.version, '9P2000');
	m = await c.version(8216, '9P3000');		/* later version: answer ours */
	assert.equal(m.version, '9P2000');
	m = await c.version(8216, '9P1999');
	assert.equal(m.version, 'unknown');
	m = await c.version(8216, 'styx');
	assert.equal(m.version, 'unknown');
	await rejects(c.version(100), Errors.msize);
	/* the default server maximum is 1 MiB, what the 9front kernel accepts */
	const d = new Client(new Fs9p(mktree()).request);
	assert.equal((await d.version(1 << 30)).msize, 1 << 20);
});

test('Tversion resets the fids of its connection', async () => {
	const { c } = await setup();
	await c.walk(0, 1, ['usr']);
	await c.version(8216);
	await rejects(c.clunk(0), Errors.unknownfid);
	await rejects(c.clunk(1), Errors.unknownfid);
	await c.attach(0);
});

test('attach and auth', async () => {
	const srv = new Fs9p(mktree());
	const c = new Client(srv.request);
	await c.version();
	await rejects(c.auth(5), Errors.auth);
	const m = await c.attach(0, 'glenda', '');
	assert.equal(m.qid.type, 0x80);
	assert.equal(m.qid.path, 0n);
	await rejects(c.attach(0), Errors.fidinuse);
	await rejects(c.attach(1, 'glenda', '', 7), Errors.unknownfid);
	const st = await c.stat(0);
	assert.equal(st.dir.name, '/');
	assert.equal(st.dir.mode >>> 0, (DMDIR | 0o775) >>> 0);
});

test('walk: multi-step, partial, .., clone, newfid==fid', async () => {
	const { c, tree } = await setup();
	let m = await c.walk(0, 1, ['usr', 'glenda', 'hello']);
	assert.equal(m.wqid.length, 3);
	assert.equal(m.wqid[0].type, 0x80);
	assert.equal(m.wqid[2].type, 0);
	assert.equal(m.wqid[2].path, BigInt(tree.walk('/usr/glenda/hello').path));
	assert.equal((await c.stat(1)).dir.name, 'hello');

	/* partial walk: Rwalk with fewer qids, newfid not created */
	m = await c.walk(0, 2, ['usr', 'nope', 'x']);
	assert.equal(m.wqid.length, 1);
	await rejects(c.clunk(2), Errors.unknownfid);
	/* first element fails: Rerror */
	await rejects(c.walk(0, 2, ['nope']), Errors.nonexist);
	/* walking from a file */
	await rejects(c.walk(1, 2, ['x']), Errors.notdir);
	/* walking through a file */
	m = await c.walk(0, 2, ['usr', 'glenda', 'hello', 'x']);
	assert.equal(m.wqid.length, 3);
	await rejects(c.clunk(2), Errors.unknownfid);
	/* newfid in use */
	await rejects(c.walk(0, 1, ['usr']), Errors.fidinuse);

	/* .. at the root is the root; .. goes up */
	m = await c.walk(0, 3, ['..']);
	assert.equal(m.wqid[0].path, 0n);
	m = await c.walk(0, 4, ['usr', 'glenda', '..', '..', 'sys']);
	assert.equal(m.wqid.length, 5);
	assert.equal(m.wqid[2].path, m.wqid[0].path);
	assert.equal(m.wqid[3].path, 0n);
	assert.equal((await c.stat(4)).dir.name, 'sys');

	/* clone with no names */
	m = await c.walk(1, 5, []);
	assert.equal(m.wqid.length, 0);
	assert.equal((await c.stat(5)).dir.name, 'hello');

	/* newfid == fid, several names; a failed walk leaves the fid alone */
	await c.walk(0, 6, []);
	m = await c.walk(6, 6, ['usr', 'glenda']);
	assert.equal(m.wqid.length, 2);
	assert.equal((await c.stat(6)).dir.name, 'glenda');
	m = await c.walk(6, 6, ['hello', 'deeper']);
	assert.equal(m.wqid.length, 1);
	assert.equal((await c.stat(6)).dir.name, 'glenda');

	/* MAXWELEM: 16 names fine, 17 is a malformed message */
	tree.mkdir('/' + Array.from({ length: 16 }, (_, i) => 'd' + i).join('/'));
	m = await c.walk(0, 7, Array.from({ length: 16 }, (_, i) => 'd' + i));
	assert.equal(m.wqid.length, 16);
	await rejects(c.walk(0, 8, Array.from({ length: 17 }, () => 'd0')), Errors.badmsg);

	/* an open fid cannot be walked */
	await c.open(1, OREAD);
	await rejects(c.walk(1, 9, []), Errors.openclone);
});

test('open, read, write, growth, truncation', async () => {
	const { c } = await setup();
	await c.walk(0, 1, ['usr', 'glenda', 'hello']);
	const o = await c.open(1, OREAD);
	assert.equal(o.qid.type, 0);
	assert.equal(o.iounit, 8192);
	assert.equal(text((await c.read(1, 0, 100)).data), 'hello world\n');
	assert.equal(text((await c.read(1, 6, 5)).data), 'world');
	assert.equal((await c.read(1, 12, 100)).data.length, 0);
	assert.equal((await c.read(1, 1n << 40n, 100)).data.length, 0);
	await rejects(c.read(1, 0xffffffffffffffffn, 1), Errors.badoffset);	/* negative vlong */
	await rejects(c.write(1, 0, 'x'), Errors.botch);
	await rejects(c.open(1, OREAD), Errors.botch);
	await c.clunk(1);

	await c.walk(0, 2, ['usr', 'glenda', 'hello']);
	await c.open(2, ORDWR);
	assert.equal((await c.write(2, 6, 'there')).count, 5);
	assert.equal(text(await c.readAll(2)), 'hello there\n');
	/* write past the end: the gap reads as zeros */
	await c.write(2, 20, 'Z');
	const all = await c.readAll(2);
	assert.equal(all.length, 21);
	assert.deepEqual([...all.subarray(12, 20)], [0, 0, 0, 0, 0, 0, 0, 0]);
	assert.equal(all[20], 0x5a);
	const st = await c.stat(2);
	assert.equal(st.dir.length, 21n);
	assert.ok(st.dir.qid.vers > 0);
	await c.clunk(2);

	/* OTRUNC */
	await c.walk(0, 3, ['usr', 'glenda', 'hello']);
	await c.open(3, OWRITE | OTRUNC);
	assert.equal((await c.stat(3)).dir.length, 0n);
	await rejects(c.read(3, 0, 1), Errors.botch);
	await c.clunk(3);

	/* a large file read in iounit pieces */
	const big = new Uint8Array(100000);
	for (let i = 0; i < big.length; i++) big[i] = (i * 7) & 0xff;
	const { c: c2, tree } = await setup();
	tree.writeFile('/big', big, { mode: 0o775 });
	await c2.walk(0, 1, ['big']);
	await c2.open(1, OEXEC);
	const back = await c2.readAll(1, 1 << 20);
	assert.deepEqual(back, big);
	/* the tree borrowed the buffer; a write copies, the original stays intact */
	await c2.walk(0, 2, ['big']);
	await c2.open(2, OWRITE);
	await c2.write(2, 0, 'XY');
	assert.equal(big[0], 0);
	assert.equal(tree.readFile('/big')[0], 0x58);
});

test('directories cannot be written, truncated', async () => {
	const { c } = await setup();
	await c.walk(0, 1, ['usr']);
	await rejects(c.open(1, OWRITE), Errors.isdir);
	await rejects(c.open(1, ORDWR), Errors.isdir);
	await rejects(c.open(1, OREAD | OTRUNC), Errors.isdir);
	await c.open(1, OREAD);
	await rejects(c.write(1, 0, 'x'), Errors.botch);
});

test('create: files, directories, permission inheritance, errors', async () => {
	const { c, tree } = await setup();
	tree.mkdir('/restricted', { mode: 0o750 });
	await c.walk(0, 1, ['restricted']);
	let m = await c.create(1, 'f', 0o666, ORDWR);
	assert.equal(m.qid.type, 0);
	assert.equal(m.iounit, 8192);
	await c.write(1, 0, 'data');
	assert.equal(text((await c.read(1, 0, 10)).data), 'data');
	let st = (await c.stat(1)).dir;
	assert.equal(st.mode, 0o640);			/* 0666 & (~0666 | 0750&0666) */
	assert.equal(st.uid, 'glenda');
	assert.equal(st.gid, 'glenda');
	assert.equal(st.muid, 'glenda');
	assert.equal(st.name, 'f');
	await c.clunk(1);

	await c.walk(0, 2, ['restricted']);
	m = await c.create(2, 'd', DMDIR | 0o777, OREAD);
	assert.equal(m.qid.type, 0x80);
	st = (await c.stat(2)).dir;
	assert.equal(st.mode >>> 0, (DMDIR | 0o750) >>> 0);	/* 0777 & (~0777 | 0750) */
	assert.equal(Client.dirs(await c.readAll(2)).length, 0);
	await c.clunk(2);
	assert.equal(tree.stat('/restricted/d').type, 'dir');

	/* the group of a new file is the directory's */
	tree.mkdir('/sysdir', { mode: 0o777, uid: 'sys', gid: 'sys' });
	await c.walk(0, 3, ['sysdir']);
	await c.create(3, 'g', 0o644, OWRITE);
	st = (await c.stat(3)).dir;
	assert.equal(st.uid, 'glenda');
	assert.equal(st.gid, 'sys');
	await c.clunk(3);

	await c.walk(0, 4, ['restricted']);
	await rejects(c.create(4, 'f', 0o666, OREAD), Errors.exist);
	await rejects(c.create(4, '.', 0o666, OREAD), Errors.filename);
	await rejects(c.create(4, '..', 0o666, OREAD), Errors.filename);
	await rejects(c.create(4, 'a/b', 0o666, OREAD), Errors.filename);
	await rejects(c.create(4, '', 0o666, OREAD), Errors.filename);
	await rejects(c.create(4, 'wd', DMDIR | 0o777, OWRITE), Errors.isdir);
	await c.walk(0, 5, ['usr', 'glenda', 'hello']);
	await rejects(c.create(5, 'x', 0o666, OREAD), Errors.notdir);
	await c.open(4, OREAD);
	await rejects(c.create(4, 'y', 0o666, OREAD), Errors.botch);

	/* creating in a directory removed under the fid */
	tree.mkdir('/gone');
	await c.walk(0, 6, ['gone']);
	tree.remove('/gone');
	await rejects(c.create(6, 'x', 0o666, OREAD), Errors.deleted);

	/* DMTMP is kept, unknown bits dropped */
	await c.walk(0, 7, ['usr', 'glenda']);
	await c.create(7, 'tmp', 0x04000000 | 0x00800000 | 0o664, OWRITE);
	assert.equal((await c.stat(7)).dir.mode >>> 0, (0x04000000 | 0o664) >>> 0);
});

test('remove: files, empty and non-empty directories, always clunks', async () => {
	const { c, tree } = await setup();
	await c.walk(0, 1, ['usr', 'glenda', 'hello']);
	await c.remove(1);
	assert.equal(tree.walk('/usr/glenda/hello'), null);
	await rejects(c.clunk(1), Errors.unknownfid);

	await c.walk(0, 2, ['usr']);
	await rejects(c.remove(2), Errors.notempty);
	await rejects(c.clunk(2), Errors.unknownfid);	/* clunked even though remove failed */

	tree.mkdir('/empty');
	await c.walk(0, 3, ['empty']);
	await c.remove(3);
	assert.equal(tree.walk('/empty'), null);

	await c.walk(0, 4, []);
	await rejects(c.remove(4), Errors.perm);		/* the root */
	await rejects(c.remove(99), Errors.unknownfid);
});

test('stat encoding byte for byte against a hand-computed Dir', async () => {
	const tree = new Tree({ uid: 'sys', now: () => 1700000000 });
	tree.writeFile('/a', 'xyz', { mode: 0o644, uid: 'glenda', gid: 'sys', mtime: 1600000000 });
	const srv = new Fs9p(tree);
	await new Client(srv.request).version();
	srv.request(tmsg(T.attach, 1, (w) => w.u32(0).u32(NOFID).str('glenda').str('')));
	srv.request(tmsg(T.walk, 2, (w) => w.u32(0).u32(1).u16(1).str('a')));
	const r = srv.request(tmsg(T.stat, 0x0203, (w) => w.u32(1)));
	/* Dir: size[2] type[2] dev[4] qid[13] mode[4] atime[4] mtime[4] length[8] name uid gid muid */
	const dir = [
		0x3f, 0x00,				/* size 63 = 65 - 2 */
		0x00, 0x00,				/* type */
		0x00, 0x00, 0x00, 0x00,			/* dev */
		0x00,					/* qid.type */
		0x00, 0x00, 0x00, 0x00,			/* qid.vers 0 */
		0x01, 0, 0, 0, 0, 0, 0, 0,		/* qid.path 1 (root is 0) */
		0xa4, 0x01, 0x00, 0x00,			/* mode 0644 */
		0x00, 0x10, 0x5e, 0x5f,			/* atime 1600000000 = 0x5f5e1000 */
		0x00, 0x10, 0x5e, 0x5f,			/* mtime */
		0x03, 0, 0, 0, 0, 0, 0, 0,		/* length 3 */
		0x01, 0x00, 0x61,			/* "a" */
		0x06, 0x00, 0x67, 0x6c, 0x65, 0x6e, 0x64, 0x61,	/* "glenda" */
		0x03, 0x00, 0x73, 0x79, 0x73,		/* "sys" */
		0x06, 0x00, 0x67, 0x6c, 0x65, 0x6e, 0x64, 0x61,	/* "glenda" (muid) */
	];
	assert.equal(dir.length, 65);
	const want = new Uint8Array([
		0x4a, 0x00, 0x00, 0x00,			/* size 74 = 4+1+2+2+65 */
		0x7d,					/* Rstat */
		0x03, 0x02,				/* tag */
		0x41, 0x00,				/* nstat 65 */
		...dir,
	]);
	assert.deepEqual(r, want);

	/* wstat round trip: mode 0600 by its owner; the reply stat differs in mode and qid.vers */
	const wd = encodeDir({ mode: 0o600 });
	const ws = srv.request(tmsg(T.wstat, 4, (w) => w.u32(1).u16(wd.length).raw(wd)));
	assert.equal(decodeR(ws).type, R.wstat);
	const r2 = srv.request(tmsg(T.stat, 0x0203, (w) => w.u32(1)));
	const want2 = want.slice();
	want2[9 + 9] = 1;			/* qid.vers 1 */
	want2[9 + 21] = 0x80;			/* mode 0600 = 0x180 */
	assert.deepEqual(r2, want2);

	/* all don't-touch: a sync, nothing changes */
	const ws2 = srv.request(tmsg(T.wstat, 5, (w) => w.u32(1).u16(49).raw(encodeDir({}))));
	assert.equal(decodeR(ws2).type, R.wstat);
	assert.deepEqual(srv.request(tmsg(T.stat, 0x0203, (w) => w.u32(1))), want2);

	/* the stat entry as sent back by a client (dirstat, modify, dirwstat) works too */
	const echoed = r2.slice(9);
	echoed[2] = 0x4d;			/* kernel type/dev values are ignored */
	echoed[4] = 7;
	assert.equal(decodeR(srv.request(tmsg(T.wstat, 6, (w) => w.u32(1).u16(65).raw(echoed)))).type, R.wstat);
	assert.deepEqual(srv.request(tmsg(T.stat, 0x0203, (w) => w.u32(1))), want2);
});

test('wstat: rename, length, mtime, gid, and the errors', async () => {
	const { c, tree } = await setup({ srvOpts: { groups: { sys: ['glenda'], adm: ['other'] } } });
	await c.walk(0, 1, ['usr', 'glenda', 'hello']);
	await c.wstat(1, encodeDir({ name: 'bye' }));
	assert.equal(tree.walk('/usr/glenda/hello'), null);
	assert.ok(tree.walk('/usr/glenda/bye'));
	assert.equal((await c.stat(1)).dir.name, 'bye');
	await rejects(c.wstat(1, encodeDir({ name: 'secret' })), Errors.exist);
	await rejects(c.wstat(1, encodeDir({ name: 'a/b' })), Errors.filename);

	await c.wstat(1, encodeDir({ length: 5 }));
	assert.equal(text(tree.readFile('/usr/glenda/bye')), 'hello');
	await c.wstat(1, encodeDir({ length: 8 }));
	assert.deepEqual([...tree.readFile('/usr/glenda/bye')], [...te.encode('hello'), 0, 0, 0]);

	await c.wstat(1, encodeDir({ mtime: 12345 }));
	assert.equal((await c.stat(1)).dir.mtime, 12345);

	await c.wstat(1, encodeDir({ gid: 'sys' }));		/* owner and member of sys */
	assert.equal((await c.stat(1)).dir.gid, 'sys');
	await rejects(c.wstat(1, encodeDir({ gid: 'adm' })), Errors.notowner);

	/* atomic: a failing part leaves everything as it was */
	await rejects(c.wstat(1, encodeDir({ mode: 0o600, name: 'secret' })), Errors.exist);
	assert.equal((await c.stat(1)).dir.mode, 0o664);

	await rejects(c.wstat(1, encodeDir({ mode: DMDIR | 0o775 })), Errors.wtype);
	await rejects(c.wstat(1, encodeDir({ mode: 0x00800000 | 0o664 })), Errors.wbits);
	await rejects(c.wstat(1, encodeDir({ uid: 'other' })), Errors.wuid);
	const st = (await c.stat(1)).dir;
	await rejects(c.wstat(1, encodeDir({ qid: { type: 0xff, vers: 0xffffffff, path: 999n } })), Errors.wpath);
	await rejects(c.wstat(1, encodeDir({ qid: { type: 0xff, vers: st.qid.vers + 1, path: 0xffffffffffffffffn } })), Errors.wvers);
	await rejects(c.wstat(1, encodeDir({ qid: { type: 0x80, vers: 0xffffffff, path: 0xffffffffffffffffn } })), Errors.wtype);
	await rejects(c.wstat(1, encodeDir({ mode: DMAPPEND | 0o664, qid: { type: 0, vers: 0xffffffff, path: 0xffffffffffffffffn } })), Errors.wmismatch);
	await rejects(c.wstat(1, new Uint8Array([1, 0, 0])), Errors.baddir);
	await rejects(c.wstat(1, encodeDir({}).subarray(0, 40)), Errors.baddir);
	/* uid equal to the current one is not a change */
	await c.wstat(1, encodeDir({ uid: 'glenda' }));

	/* directory length */
	await c.walk(0, 2, ['usr']);
	await c.wstat(2, encodeDir({ length: 0 }));
	await rejects(c.wstat(2, encodeDir({ length: 1 })), Errors.isdir);
	/* the root cannot be renamed */
	await rejects(c.wstat(0, encodeDir({ name: 'x' })), Errors.perm);
	/* DMAPPEND can be set and cleared; qid.type follows */
	await c.wstat(1, encodeDir({ mode: DMAPPEND | 0o664 }));
	assert.equal((await c.stat(1)).dir.qid.type, 0x40);
	await c.wstat(1, encodeDir({ mode: 0o664 }));
	assert.equal((await c.stat(1)).dir.qid.type, 0);
});

test('directory reads: whole entries, small counts, offset rule', async () => {
	const { c, tree } = await setup();
	for (let i = 0; i < 20; i++) tree.writeFile(`/d/file${String(i).padStart(2, '0')}`, 'x'.repeat(i));
	await c.walk(0, 1, ['d']);
	await c.open(1, OREAD);
	/* one entry is 49 + 6 ("fileNN") + 3*6 ("glenda") = 73 bytes */
	await rejects(c.read(1, 0, 72), Errors.short);
	let m = await c.read(1, 0, 73);
	assert.equal(m.data.length, 73);
	let ents = Client.dirs(m.data);
	assert.equal(ents[0].name, 'file00');
	m = await c.read(1, 73, 200);			/* two whole entries fit in 200 */
	ents = Client.dirs(m.data);
	assert.deepEqual(ents.map((d) => d.name), ['file01', 'file02']);
	assert.equal(ents[1].length, 2n);
	await rejects(c.read(1, 100, 200), Errors.badoffset);
	await rejects(c.read(1, 73, 200), Errors.badoffset);	/* not the end of the previous read */
	let off = 73 + m.data.length, names = ['file00', 'file01', 'file02'];
	for (;;) {
		m = await c.read(1, off, 150);
		if (m.data.length === 0) break;
		names.push(...Client.dirs(m.data).map((d) => d.name));
		off += m.data.length;
	}
	assert.equal(names.length, 20);
	assert.equal(names[19], 'file19');
	/* offset 0 restarts */
	m = await c.read(1, 0, 8192);
	assert.equal(Client.dirs(m.data).length, 20);
	/* entries removed after the listing started are skipped */
	m = await c.read(1, 0, 73);
	tree.remove('/d/file01');
	m = await c.read(1, 73, 73);
	assert.equal(Client.dirs(m.data)[0].name, 'file02');
});

test('permissions: owner/group/other, walk search, permissive', async () => {
	const tree = mktree();
	tree.mkdir('/private', { mode: 0o700 });
	tree.writeFile('/private/x', 'x', { mode: 0o666 });
	tree.writeFile('/grp', 'g', { mode: 0o640, gid: 'sys' });
	tree.writeFile('/ro', 'r', { mode: 0o444 });
	tree.writeFile('/exe', 'e', { mode: 0o711 });
	const { c } = await setup({ tree, user: 'bob', srvOpts: { groups: { sys: ['bob'] } } });

	await c.walk(0, 1, ['usr', 'glenda', 'secret']);
	await rejects(c.open(1, OREAD), Errors.perm);
	assert.equal((await c.walk(0, 2, ['private', 'x'])).wqid.length, 1);	/* no search permission in private */
	await c.walk(0, 2, ['private']);
	await rejects(c.walk(2, 9, ['x']), Errors.perm);
	await c.walk(0, 3, ['grp']);
	await c.open(3, OREAD);					/* group read via the groups map */
	await c.walk(0, 4, ['grp']);
	await rejects(c.open(4, OWRITE), Errors.perm);
	await c.walk(0, 5, ['ro']);
	await rejects(c.open(5, OREAD | OTRUNC), Errors.perm);	/* OTRUNC needs write */
	await rejects(c.open(5, OREAD | ORCLOSE), Errors.perm);	/* ORCLOSE needs write in the parent */
	await c.walk(0, 6, ['exe']);
	await rejects(c.open(6, OREAD), Errors.perm);
	await c.open(6, OEXEC);
	await rejects(c.create(0, 'new', 0o666, OWRITE), Errors.perm);	/* root is 0775 glenda */
	await c.walk(0, 7, ['ro']);
	await rejects(c.remove(7), Errors.perm);
	await c.walk(0, 8, ['ro']);
	await rejects(c.wstat(8, encodeDir({ mode: 0o666 })), Errors.notowner);
	await rejects(c.wstat(8, encodeDir({ length: 0 })), Errors.perm);
	await rejects(c.wstat(8, encodeDir({ name: 'ro2' })), Errors.perm);

	/* the same as glenda works */
	const g = (await setup({ tree })).c;
	await g.walk(0, 1, ['usr', 'glenda', 'secret']);
	await g.open(1, ORDWR);

	/* permissive: everything goes */
	const p = (await setup({ tree, user: 'bob', srvOpts: { permissive: true } })).c;
	await p.walk(0, 1, ['private', 'x']);
	await p.open(1, ORDWR);
	await p.walk(0, 2, ['ro']);
	await p.wstat(2, encodeDir({ mode: 0o600 }));
	await p.create(0, 'bobfile', 0o644, OWRITE);
	assert.equal((await p.stat(0)).dir.uid, 'bob');

	/* the user option overrides the attach uname */
	const u = (await setup({ tree, user: 'whoever', srvOpts: { user: 'glenda' } })).c;
	await u.walk(0, 1, ['usr', 'glenda', 'secret']);
	await u.open(1, OREAD);
});

test('ORCLOSE removes on clunk', async () => {
	const { c, tree } = await setup();
	await c.walk(0, 1, ['usr', 'glenda']);
	await c.create(1, 'tmpfile', 0o664, ORDWR | ORCLOSE);
	await c.write(1, 0, 'temp');
	assert.ok(tree.walk('/usr/glenda/tmpfile'));
	await c.clunk(1);
	assert.equal(tree.walk('/usr/glenda/tmpfile'), null);

	await c.walk(0, 2, ['usr', 'glenda', 'hello']);
	await c.open(2, OREAD | ORCLOSE);
	await c.clunk(2);
	assert.equal(tree.walk('/usr/glenda/hello'), null);

	/* Tversion clunks with ORCLOSE semantics too */
	await c.walk(0, 3, ['usr', 'glenda', 'secret']);
	await c.open(3, OREAD | ORCLOSE);
	await c.version();
	assert.equal(tree.walk('/usr/glenda/secret'), null);
});

test('DMAPPEND: writes go to the end, OTRUNC ignored', async () => {
	const { c, tree } = await setup();
	await c.walk(0, 1, ['usr', 'glenda']);
	const m = await c.create(1, 'log', DMAPPEND | 0o664, OWRITE);
	assert.equal(m.qid.type, 0x40);
	await c.write(1, 0, 'one\n');
	await c.write(1, 0, 'two\n');
	await c.write(1, 100, 'three\n');
	assert.equal(text(tree.readFile('/usr/glenda/log')), 'one\ntwo\nthree\n');
	await c.clunk(1);
	await c.walk(0, 2, ['usr', 'glenda', 'log']);
	await c.open(2, OWRITE | OTRUNC);
	assert.equal(text(tree.readFile('/usr/glenda/log')), 'one\ntwo\nthree\n');
	assert.equal((await c.stat(2)).dir.mode >>> 0, (DMAPPEND | 0o664) >>> 0);
});

test('DMEXCL: one open at a time, across connections', async () => {
	const { srv, c } = await setup();
	await c.walk(0, 1, ['usr', 'glenda']);
	const m = await c.create(1, 'lock', DMEXCL | 0o664, ORDWR);
	assert.equal(m.qid.type, 0x20);
	await c.walk(0, 2, ['usr', 'glenda', 'lock']);
	await rejects(c.open(2, OREAD), Errors.locked);
	const c2 = new Client(srv.connection().request);
	await c2.version();
	await c2.attach(0);
	await c2.walk(0, 1, ['usr', 'glenda', 'lock']);
	await rejects(c2.open(1, OREAD), Errors.locked);
	await c.clunk(1);
	await c2.open(1, OREAD);
	await rejects(c.open(2, OREAD), Errors.locked);
	await c2.remove(1);
});

test('two connections: separate fid tables and msize', async () => {
	const { srv, c } = await setup();
	const c2 = new Client(srv.connection().request);
	const v = await c2.version(512);
	assert.equal(v.msize, 512);
	await c2.attach(0, 'glenda');		/* fid 0 again, own table */
	await c2.walk(0, 1, ['usr', 'glenda', 'hello']);
	await rejects(c.clunk(1), Errors.unknownfid);
	await c2.open(1, OREAD);
	const o = await c2.read(1, 0, 10000);
	assert.equal(o.data.length, 12);
	/* each connection's iounit follows its msize */
	await c.walk(0, 1, ['usr', 'glenda', 'hello']);
	assert.equal((await c.open(1, OREAD)).iounit, 8192);
	await c2.walk(0, 2, ['usr', 'glenda', 'hello']);
	assert.equal((await c2.open(2, OREAD)).iounit, 512 - 24);
	/* a write on one is visible on the other */
	await c2.walk(0, 3, ['usr', 'glenda', 'hello']);
	await c2.open(3, OWRITE);
	await c2.write(3, 0, 'J');
	assert.equal(text((await c.read(1, 0, 5)).data), 'Jello');
	await c2.version();				/* resets only c2 */
	await c.clunk(1);
});

test('msize limits: Tread count clamped, oversized messages rejected', async () => {
	const { c, tree } = await setup({ msize: 1024 });
	tree.writeFile('/big', new Uint8Array(5000));
	await c.walk(0, 1, ['big']);
	assert.equal((await c.open(1, ORDWR)).iounit, 1000);
	assert.equal((await c.read(1, 0, 100000)).data.length, 1000);
	/* a Twrite filling msize exactly is fine; one byte more is rejected */
	const ok = await c.write(1, 0, new Uint8Array(1024 - 23));
	assert.equal(ok.count, 1000);			/* clamped to iounit */
	await rejects(c.write(1, 0, new Uint8Array(1024 - 22)), Errors.toobig);
	/* a stat that does not fit in msize */
	const srv = new Fs9p(tree, { msize: 256 });
	const s = new Client(srv.request);
	await s.version(256);
	await s.attach(0);
	tree.writeFile('/' + 'n'.repeat(200), 'x');
	await s.walk(0, 1, ['n'.repeat(200)]);
	await rejects(s.stat(1), Errors.msize);
});

test('malformed and unknown messages', async () => {
	const { srv } = await setup();
	let r = decodeR(srv.request(new Uint8Array([3, 0, 0, 0])));
	assert.equal(r.type, R.error);
	assert.equal(r.tag, NOTAG);
	/* size field disagrees with the buffer */
	const t = tmsg(T.clunk, 9, (w) => w.u32(0));
	t[0] = 99;
	r = decodeR(srv.request(t));
	assert.equal(r.ename, Errors.badmsg);
	assert.equal(r.tag, 9);
	/* trailing garbage */
	r = decodeR(srv.request(tmsg(T.clunk, 10, (w) => w.u32(0).u8(1))));
	assert.equal(r.ename, Errors.badmsg);
	/* truncated string */
	r = decodeR(srv.request(tmsg(T.walk, 11, (w) => w.u32(0).u32(1).u16(1).u16(10).u8(65))));
	assert.equal(r.ename, Errors.badmsg);
	/* R-message types and Terror */
	r = decodeR(srv.request(tmsg(106, 12)));
	assert.equal(r.ename, Errors.unknownmsg);
	r = decodeR(srv.request(tmsg(R.read, 13, (w) => w.u32(0))));
	assert.equal(r.ename, Errors.unknownmsg);
	assert.throws(() => srv.request('nope'), TypeError);
});

test('lazy files: async open/read, sync sources, declared length, errors', async () => {
	const { c, tree } = await setup();
	let calls = 0;
	const content = te.encode('lazy content');
	tree.writeFile('/lazy', () => { calls++; return Promise.resolve(content); });
	tree.writeFile('/synclazy', () => te.encode('now'));
	tree.writeFile('/sized', () => Promise.resolve(te.encode('12345')), { length: 5 });
	assert.equal(tree.stat('/lazy').length, null);
	assert.equal(tree.stat('/sized').length, 5);

	await c.walk(0, 1, ['lazy']);
	const o = await c.open(1, OREAD);
	assert.equal(c.sync, false, 'open of an unloaded lazy file waits');
	assert.equal(o.qid.type, 0);
	const m = await c.read(1, 0, 100);
	assert.equal(c.sync, true, 'loaded now');
	assert.equal(text(m.data), 'lazy content');
	assert.equal(calls, 1);
	assert.equal((await c.stat(1)).dir.length, 12n);

	await c.walk(0, 2, ['synclazy']);
	await c.open(2, OREAD);
	assert.equal(c.sync, true, 'a synchronous source never makes a request async');
	assert.equal(text((await c.read(2, 0, 10)).data), 'now');

	/* stat with a declared length does not load; without one it does */
	await c.walk(0, 3, ['sized']);
	assert.equal((await c.stat(3)).dir.length, 5n);
	assert.equal(c.sync, true);
	tree.writeFile('/unsized', () => Promise.resolve(te.encode('abc')));
	await c.walk(0, 4, ['unsized']);
	assert.equal((await c.stat(4)).dir.length, 3n);
	assert.equal(c.sync, false);

	/* directory reads load lazy children of unknown length */
	tree.writeFile('/ld/a', () => Promise.resolve(te.encode('aaaa')));
	tree.writeFile('/ld/b', () => te.encode('bb'));
	await c.walk(0, 5, ['ld']);
	await c.open(5, OREAD);
	const ents = Client.dirs((await c.read(5, 0, 8192)).data);
	assert.deepEqual(ents.map((d) => [d.name, d.length]), [['a', 4n], ['b', 2n]]);

	/* a failing source: Rerror with its message, and a later access retries */
	let fail = true;
	tree.writeFile('/flaky', () => fail ? Promise.reject(new Error('fetch failed: 404')) : Promise.resolve(te.encode('ok')));
	await c.walk(0, 6, ['flaky']);
	await rejects(c.open(6, OREAD), 'fetch failed: 404');
	fail = false;
	await c.open(6, OREAD);
	assert.equal(text((await c.read(6, 0, 10)).data), 'ok');

	/* OTRUNC of an unloaded lazy file needs no load */
	let loaded = false;
	tree.writeFile('/trunc', () => { loaded = true; return Promise.resolve(te.encode('zzz')); });
	await c.walk(0, 7, ['trunc']);
	await c.open(7, OWRITE | OTRUNC);
	assert.equal(c.sync, true);
	assert.equal(loaded, false);
	assert.equal(tree.readFile('/trunc').length, 0);

	/* host readFile of a lazy file */
	tree.writeFile('/hostlazy', () => Promise.resolve(te.encode('hl')));
	const p = tree.readFile('/hostlazy');
	assert.ok(p instanceof Promise);
	assert.equal(text(await p), 'hl');
});

test('flush cancels a pending request; its reply is never sent', async () => {
	const { srv, c, tree } = await setup();
	const d = deferred();
	tree.writeFile('/slow', () => d.promise);
	await c.walk(0, 1, ['slow']);
	const pending = srv.request(tmsg(T.open, 77, (w) => w.u32(1).u8(OREAD)));
	assert.ok(pending instanceof Promise);
	/* a second request with the same tag while it is pending */
	assert.equal(decodeR(srv.request(tmsg(T.clunk, 77, (w) => w.u32(1)))).ename, Errors.duptag);
	const rf = srv.request(tmsg(T.flush, 78, (w) => w.u16(77)));
	assert.ok(rf instanceof Uint8Array, 'Tflush is answered immediately');
	const f = decodeR(rf);
	assert.equal(f.type, R.flush);
	assert.equal(f.tag, 78);
	d.resolve(te.encode('finally'));
	assert.equal(await pending, null);
	/* as though it had never been sent: the fid is not open */
	await rejects(c.read(1, 0, 10), Errors.botch);
	await c.open(1, OREAD);
	assert.equal(c.sync, true);
	assert.equal(text((await c.read(1, 0, 10)).data), 'finally');
	/* flushing an unknown tag, or a completed one, still gets Rflush */
	assert.equal(decodeR(srv.request(tmsg(T.flush, 79, (w) => w.u16(4242)))).type, R.flush);
	/* the tag can be reused after the Rflush */
	assert.equal(decodeR(srv.request(tmsg(T.clunk, 77, (w) => w.u32(1)))).type, R.clunk);

	/* Tversion aborts pending requests too */
	const d2 = deferred();
	tree.writeFile('/slow2', () => d2.promise);
	await c.walk(0, 2, ['slow2']);
	const p2 = srv.request(tmsg(T.read, 80, (w) => w.u32(2).u64(0).u32(10)));
	assert.ok(p2 instanceof Uint8Array);		/* not open: immediate Rerror */
	const p3 = srv.request(tmsg(T.stat, 81, (w) => w.u32(2)));
	assert.ok(p3 instanceof Promise);
	await c.version();
	d2.resolve(te.encode('x'));
	assert.equal(await p3, null);
});

test('onChange reports mutations from 9P and the host API', async () => {
	const events = [];
	const tree = mktree({ onChange: (ev) => events.push([ev.op, ev.path, ev.oldPath]) });
	const { c } = await setup({ tree });
	events.length = 0;
	await c.walk(0, 1, ['usr', 'glenda']);
	await c.create(1, 'n', 0o664, OWRITE);
	await c.write(1, 0, 'x');
	await c.wstat(1, encodeDir({ name: 'm' }));
	await c.remove(1);
	tree.writeFile('/h', 'h');
	tree.remove('/h');
	assert.deepEqual(events, [
		['create', '/usr/glenda/n', undefined],
		['write', '/usr/glenda/n', undefined],
		['wstat', '/usr/glenda/m', '/usr/glenda/n'],
		['remove', '/usr/glenda/m', undefined],
		['create', '/h', undefined],
		['remove', '/h', undefined],
	]);
});

test('host tree API', () => {
	const tree = new Tree({ uid: 'sys', now: () => 5 });
	const d = tree.mkdir('/a/b/c', { mode: 0o755 });
	assert.equal(d.mode >>> 0, (TDMDIR | 0o755) >>> 0);
	assert.equal(tree.stat('/a').mode >>> 0, (TDMDIR | 0o775) >>> 0);
	tree.writeFile('a/b/c/f', 'text', { mode: 0o600, uid: 'glenda', gid: 'glenda', mtime: 77 });
	const st = tree.stat('/a/b/c/f');
	assert.deepEqual({ ...st, qid: undefined }, {
		name: 'f', type: 'file', mode: 0o600, uid: 'glenda', gid: 'glenda', muid: 'glenda',
		atime: 77, mtime: 77, length: 4, qid: undefined,
	});
	assert.equal(text(tree.readFile('/a/b/c/f')), 'text');
	assert.deepEqual(tree.list('/a/b/c'), ['f']);
	assert.throws(() => tree.remove('/a'), /not empty/);
	tree.remove('/a', { recursive: true });
	assert.equal(tree.walk('/a'), null);
	assert.throws(() => tree.readFile('/nope'), /does not exist/);
	assert.throws(() => tree.walk('/../x'), /not allowed/);
	tree.writeFile('/f', 'x');
	assert.throws(() => tree.mkdir('/f'), /exists/);
	assert.throws(() => tree.writeFile('/f/g', 'x'), /not a directory/);
	/* qid paths are unique and stable */
	const p1 = tree.stat('/f').qid.path;
	tree.writeFile('/f', 'y');
	assert.equal(tree.stat('/f').qid.path, p1);
	assert.equal(tree.stat('/f').qid.vers, 1);
});
