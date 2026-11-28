/* SPDX-License-Identifier: MIT */
/*
 * Self-test of #Z, the host 9P channel device, run by proc 0 from
 * init0 when the boot configuration has selftest9p=<mode>
 * (test/host9p.test.mjs populates the host tree and reads the
 * lines, all prefixed "selftest9p: "):
 *
 *	1	the transport by hand, then a kproc in a namespace of its
 *		own mounts #Z/9p on /n (cached) and /mnt (not) through
 *		devmnt's attach path, as sysmount does for mount(1),
 *		and works the files the test put there.
 *	nofs	open #Z/9p on a host without a file server.
 *	rc	mount the root image on /root and read /arm64/bin/rc.
 */
#include "u.h"
#include "../port/lib.h"
#include "mem.h"
#include "dat.h"
#include "fns.h"
#include "../port/error.h"
#include <libsec.h>

#define	ST(...)	print("selftest9p: " __VA_ARGS__)

enum {
	Bufsz	= 128*1024,
	Nconc	= 4,
	Npat	= 100*1024,	/* bytes written by the create test */
};

extern int host9pnconn(void);	/* devhost9p.c */

static int nfail;

static void
check(int ok, char *what)
{
	if(!ok){
		nfail++;
		ST("FAIL %s\n", what);
	}
}

static vlong
nsnow(void)
{
	return fastticks(nil);
}

static int
reached(void *a)
{
	int *w;

	w = a;
	return w[0] >= w[1];
}

/* wait until *count >= target, at most ms */
static void
waitcount(int *count, int target, int ms)
{
	int w[2];
	vlong end;

	end = nsnow() + (vlong)ms*1000000;
	for(;;){
		w[0] = *count;
		w[1] = target;
		if(reached(w) || nsnow() >= end)
			break;
		tsleep(&up->sleep, return0, nil, 5);
	}
}

static int
mbps(vlong bytes, vlong ns)
{
	if(ns <= 0)
		return 0;
	return bytes*1000LL/ns;	/* bytes/ns*1000 = MB/s (10^6) */
}

static char*
hex(uchar *d, int n, char *buf)
{
	int i;

	for(i = 0; i < n; i++)
		sprint(buf+2*i, "%02x", d[i]);
	buf[2*n] = 0;
	return buf;
}

static long
kread(Chan *c, void *buf, long n, vlong off)
{
	return devtab[c->type]->read(c, buf, n, off);
}

static long
kwrite(Chan *c, void *buf, long n, vlong off)
{
	return devtab[c->type]->write(c, buf, n, off);
}

/* read a whole file: length, sha256 and time taken */
static vlong
readsum(char *path, uchar *digest, vlong *ns)
{
	Chan *c;
	uchar *buf;
	vlong off, t0;
	long n;
	DigestState *s;

	buf = smalloc(Bufsz);
	if(waserror()){
		free(buf);
		nexterror();
	}
	t0 = nsnow();
	c = namec(path, Aopen, OREAD, 0);
	if(waserror()){
		cclose(c);
		nexterror();
	}
	s = nil;
	off = 0;
	while((n = kread(c, buf, Bufsz, off)) > 0){
		s = sha2_256(buf, n, nil, s);
		off += n;
	}
	sha2_256(nil, 0, digest, s);
	poperror();
	cclose(c);
	*ns = nsnow() - t0;
	poperror();
	free(buf);
	return off;
}

/* read a small file into buf, NUL terminated */
static long
getstr(char *path, char *buf, long n)
{
	Chan *c;
	long m, k;

	c = namec(path, Aopen, OREAD, 0);
	if(waserror()){
		cclose(c);
		nexterror();
	}
	m = 0;
	while(m < n-1 && (k = kread(c, buf+m, n-1-m, m)) > 0)
		m += k;
	buf[m] = 0;
	poperror();
	cclose(c);
	return m;
}

static void
putstr(char *path, char *s, int create)
{
	Chan *c;

	if(create)
		c = namec(path, Acreate, OWRITE, 0664);
	else
		c = namec(path, Aopen, OWRITE|OTRUNC, 0);
	if(waserror()){
		cclose(c);
		nexterror();
	}
	kwrite(c, s, strlen(s), 0);
	poperror();
	cclose(c);
}

/* the error text of opening path, or nil when it opened */
static char*
openerr(char *path, int mode, char *buf)
{
	Chan *c;

	if(waserror()){
		strecpy(buf, buf+ERRMAX, up->errstr);
		return buf;
	}
	c = namec(path, Aopen, mode, 0);
	poperror();
	cclose(c);
	return nil;
}

static void
kstat(char *path, Dir *d, uchar *buf, int nbuf)
{
	Chan *c;
	int n;

	c = namec(path, Aaccess, 0, 0);
	if(waserror()){
		cclose(c);
		nexterror();
	}
	n = devtab[c->type]->stat(c, buf, nbuf);
	if(convM2D(buf, n, d, (char*)buf+n) != n)
		error("bad stat");
	poperror();
	cclose(c);
}

static void
initdir(Dir *d)
{
	memset(d, 0xff, sizeof *d);	/* nulldir */
	d->name = d->uid = d->gid = d->muid = "";
}

static void
kwstat(char *path, Dir *d)
{
	Chan *c;
	uchar buf[256];
	int n;

	n = convD2M(d, buf, sizeof buf);
	c = namec(path, Aaccess, 0, 0);
	if(waserror()){
		cclose(c);
		nexterror();
	}
	devtab[c->type]->wstat(c, buf, n);
	poperror();
	cclose(c);
}

/* the names in a directory, space separated, in server order */
static int
dirnames(char *path, char *out, char *e)
{
	Chan *c;
	uchar *buf, *p;
	char strs[512];
	Dir d;
	long n, m;
	vlong off;
	int count;

	buf = smalloc(8192);
	c = namec(path, Aopen, OREAD, 0);
	if(waserror()){
		cclose(c);
		free(buf);
		nexterror();
	}
	off = 0;
	count = 0;
	*out = 0;
	while((n = kread(c, buf, 8192, off)) > 0){
		off += n;
		for(p = buf; p < buf+n; p += m){
			m = BIT16SZ + GBIT16(p);
			if(m > sizeof strs || convM2D(p, m, &d, strs) != m)
				error("bad directory entry");
			out = seprint(out, e, "%s%s", count ? " " : "", d.name);
			count++;
		}
	}
	poperror();
	cclose(c);
	free(buf);
	return count;
}

/*
 * mount #Z/9p on old: what sysmount does for mount(1) (bindmount),
 * from the kernel: a fresh connection, mntattach (Tversion, Tattach),
 * cmount.
 */
static void
mount9p(char *old, int flag, char *spec)
{
	Chan *bc, *c0, *c1;

	bc = namec("#Z/9p", Aopen, ORDWR, 0);
	if(waserror()){
		cclose(bc);
		nexterror();
	}
	c0 = mntattach(bc, nil, spec, flag&MCACHE);
	poperror();
	cclose(bc);
	if(waserror()){
		cclose(c0);
		nexterror();
	}
	c1 = namec(old, Amount, 0, 0);
	if(waserror()){
		cclose(c1);
		nexterror();
	}
	cmount(c0, c1, flag, spec);
	poperror();
	cclose(c1);
	ST("mount %s ok: flags %s%s%s\n", old,
		(flag&MORDER) == MREPL ? "MREPL" : "MBEFORE/MAFTER",
		flag&MCREATE ? "|MCREATE" : "", flag&MCACHE ? "|MCACHE" : "");
	poperror();
	cclose(c0);
}

static void
unmount(char *old)
{
	Chan *c;

	c = namec(old, Amount, 0, 0);
	if(waserror()){
		cclose(c);
		nexterror();
	}
	cunmount(c, nil);
	poperror();
	cclose(c);
}

static void
usepgrp(Pgrp *pg)
{
	Pgrp *o;

	incref(&pg->Ref);
	o = up->pgrp;
	up->pgrp = pg;
	if(o != nil)
		closepgrp(o);
}

/*
 * The transport by hand: framing checks, Tversion/Rversion, a reply
 * read in pieces.
 */
static void
testraw(void)
{
	Chan *c;
	Fcall f;
	uchar buf[256], *p;
	char ebuf[ERRMAX], names[64];
	int n, k, bad;
	long m;

	c = namec("#Z", Aopen, OREAD, 0);
	m = kread(c, buf, sizeof buf, 0);
	n = 0;
	names[0] = 0;
	for(p = buf; p < buf+m; p += BIT16SZ+GBIT16(p)){
		Dir d;
		char strs[64];

		if(convM2D(p, BIT16SZ+GBIT16(p), &d, strs) > 0)
			n += snprint(names+n, sizeof names-n, "%s ", d.name);
	}
	cclose(c);
	check(strcmp(names, "9p pmctl ") == 0, "raw: #Z lists 9p pmctl");

	c = namec("#Z/9p", Aopen, ORDWR, 0);
	if(waserror()){
		cclose(c);
		check(0, "raw: error");
		ST("raw FAIL: %s\n", up->errstr);
		return;
	}
	/* not one T-message: short, size mismatch, an R type */
	bad = 0;
	for(k = 0; k < 3; k++){
		memset(buf, 0, sizeof buf);
		switch(k){
		case 0: n = 3; break;
		case 1: n = 20; PBIT32(buf, 19); buf[4] = Tversion; break;
		case 2: n = 7; PBIT32(buf, 7); buf[4] = Rversion; break;
		}
		if(waserror()){
			strecpy(ebuf, ebuf+sizeof ebuf, up->errstr);
			if(strstr(ebuf, "not one 9P T-message") != nil)
				bad++;
			continue;
		}
		kwrite(c, buf, n, 0);
		poperror();
	}
	check(bad == 3, "raw: malformed writes rejected");

	f.type = Tversion;
	f.tag = NOTAG;
	f.msize = 8192+IOHDRSZ;
	f.version = "9P2000";
	n = convS2M(&f, buf, sizeof buf);
	kwrite(c, buf, n, 0);
	m = kread(c, buf, sizeof buf, 0);
	k = convM2S(buf, m, &f);
	check(k == m && f.type == Rversion && f.msize == 8192+IOHDRSZ && strcmp(f.version, "9P2000") == 0,
		"raw: Rversion");

	/* Rattach is 20 bytes: read it 5 bytes at a time */
	f.type = Tattach;
	f.tag = 1;
	f.fid = 1;
	f.afid = NOFID;
	f.uname = "glenda";
	f.aname = "";
	n = convS2M(&f, buf, sizeof buf);
	kwrite(c, buf, n, 0);
	m = 0;
	while(m < 20){
		k = kread(c, buf+m, 5, 0);
		if(k <= 0)
			break;
		m += k;
	}
	k = convM2S(buf, m, &f);
	check(m == 20 && k == 20 && f.type == Rattach && f.tag == 1, "raw: Rattach in pieces");
	poperror();
	cclose(c);
	ST("raw ok: #Z lists '%s', %d malformed writes rejected, Rversion msize %d, Rattach read in %d-byte pieces\n",
		names, bad, 8192+IOHDRSZ, 5);
	USED(ebuf);
}

/* (lazy/flush) a reader stuck on a file whose reply never comes */
static struct {
	Proc	*p;
	int	state;		/* 1 sleeping, 2 interrupted, 3 returned */
	char	err[ERRMAX];
	vlong	t0, ns;
} nv;

static void
neverreader(void *a)
{
	char buf[64];

	usepgrp(a);
	nv.p = up;
	if(waserror()){
		strecpy(nv.err, nv.err+sizeof nv.err, up->errstr);
		nv.ns = nsnow() - nv.t0;
		nv.state = 2;
		pexit("", 1);
	}
	nv.state = 1;
	nv.t0 = nsnow();
	getstr("/n/never", buf, sizeof buf);
	poperror();
	nv.state = 3;
	pexit("", 1);
}

/* several kprocs reading different files through one mount */
static struct {
	Pgrp	*pg;
	int	n;
	uchar	dig[Nconc][SHA2_256dlen];
	vlong	len[Nconc];
	vlong	ns[Nconc];
	int	ok[Nconc];
} cc;

static void
ccreader(void *a)
{
	int i;
	char path[32];

	i = (int)(uintptr)a;
	usepgrp(cc.pg);
	if(!waserror()){
		snprint(path, sizeof path, "/n/c%d", i);
		cc.len[i] = readsum(path, cc.dig[i], &cc.ns[i]);
		cc.ok[i] = 1;
		poperror();
	}else
		ST("conc FAIL: c%d: %s\n", i, up->errstr);
	cc.n++;
	pexit("", 1);
}

static void
testmounts(void)
{
	char buf[512], ebuf[ERRMAX], hx[2*SHA2_256dlen+1], *e;
	uchar dig[SHA2_256dlen], sbuf[512], *pat;
	vlong len, ns, ns2, t0, total, tns;
	Dir d;
	Chan *c;
	int i, n, ok;
	long m;

	/* the kproc's namespace of its own (rfork RFNAMEG from #/) */
	usepgrp(newpgrp());
	closepgrp(up->pgrp);	/* newpgrp's own reference */

	/*
	 * /n with MCACHE (mount -C, what the root gets): file data lands
	 * in the kernel's page cache (cache.c, validated by qid.vers)
	 * and reads get devmnt's read-ahead.  /mnt without: every read
	 * goes to the host.  Both MCREATE (mount -c), so files can be
	 * created in the mounted directory itself.
	 */
	mount9p("/n", MREPL|MCREATE|MCACHE, "");

	/* walk, open, read a small file */
	getstr("/n/small", buf, sizeof buf);
	check(strcmp(buf, "hello from the host 9P server\n") == 0, "small");
	ST("small %s: '%.*s'\n", strcmp(buf, "hello from the host 9P server\n") == 0 ? "ok" : "FAIL",
		utfnlen(buf, strlen(buf)) - 1, buf);

	/* a multi-megabyte file, twice: the second read comes from the cache */
	len = readsum("/n/big", dig, &ns);
	readsum("/n/big", sbuf, &ns2);
	check(memcmp(dig, sbuf, SHA2_256dlen) == 0, "big: reread differs");
	ST("big ok: %lld bytes sha256 %s, first read %lld ms %d MB/s, cached reread %lld ms %d MB/s\n",
		len, hex(dig, SHA2_256dlen, hx), ns/1000000, mbps(len, ns), ns2/1000000, mbps(len, ns2));

	/* directory reads */
	n = dirnames("/n/dir", buf, buf+sizeof buf);
	ST("dir ok: %d entries: %s\n", n, buf);

	/* create, write, read back, remove */
	pat = smalloc(Npat);
	for(i = 0; i < Npat; i++)
		pat[i] = i*7 + (i>>10);
	c = namec("/n/dir/new", Acreate, OWRITE, 0664);
	for(i = 0; i < Npat; i += m)
		m = kwrite(c, pat+i, Npat-i < 8192 ? Npat-i : 8192, i);
	cclose(c);
	kstat("/n/dir/new", &d, sbuf, sizeof sbuf);
	ok = d.length == Npat;
	c = namec("/n/dir/new", Aopen, OREAD, 0);
	{
		uchar *rb;
		long got;

		rb = smalloc(Npat+1);
		got = 0;
		while((m = kread(c, rb+got, Npat+1-got, got)) > 0)
			got += m;
		ok = ok && got == Npat && memcmp(rb, pat, Npat) == 0;
		free(rb);
	}
	cclose(c);
	c = namec("/n/dir/new", Aremove, 0, 0);
	devtab[c->type]->remove(c);
	c->type = 0;	/* remove clunked the fid; see sysremove */
	cclose(c);
	ok = ok && openerr("/n/dir/new", OREAD, ebuf) != nil;
	free(pat);
	check(ok, "create/write/read/remove");
	ST("create %s: wrote %d bytes in 8K writes, stat length %lld, read back equal, removed\n",
		ok ? "ok" : "FAIL", Npat, d.length);

	/* stat and wstat: truncate, mode, rename */
	kstat("/n/wstat", &d, sbuf, sizeof sbuf);
	ok = d.length == 10;
	initdir(&d);
	d.length = 0;
	kwstat("/n/wstat", &d);
	kstat("/n/wstat", &d, sbuf, sizeof sbuf);
	ok = ok && d.length == 0;
	initdir(&d);
	d.mode = 0600;
	kwstat("/n/wstat", &d);
	kstat("/n/wstat", &d, sbuf, sizeof sbuf);
	ok = ok && (d.mode & 0777) == 0600;
	initdir(&d);
	d.name = "renamed";
	kwstat("/n/wstat", &d);
	kstat("/n/renamed", &d, sbuf, sizeof sbuf);
	ok = ok && strcmp(d.name, "renamed") == 0 && (d.mode&0777) == 0600 && d.length == 0;
	ok = ok && openerr("/n/wstat", OREAD, ebuf) != nil;
	check(ok, "wstat");
	ST("wstat %s: truncated to %lld, mode %luo, renamed to %s (uid %s)\n", ok ? "ok" : "FAIL",
		d.length, d.mode&0777, d.name, d.uid);

	/* the server's error strings surface as error() text */
	e = buf;
	e = seprint(e, buf+sizeof buf, "nonexistent '%s'", openerr("/n/nope", OREAD, ebuf));
	e = seprint(e, buf+sizeof buf, "; readonly '%s'", openerr("/n/ro", OWRITE, ebuf));
	if(waserror()){
		e = seprint(e, buf+sizeof buf, "; chown '%s'", up->errstr);
	}else{
		initdir(&d);
		d.uid = "bob";
		kwstat("/n/renamed", &d);
		poperror();
		e = seprint(e, buf+sizeof buf, "; chown succeeded");
	}
	USED(e);
	ST("errors: %s\n", buf);

	/* a lazy file: the reply comes from a promise while we sleep */
	t0 = nsnow();
	getstr("/n/lazy", buf, sizeof buf);
	ns = nsnow() - t0;
	ok = strcmp(buf, "lazy contents\n") == 0;
	check(ok, "lazy");
	ST("lazy %s: read after %lld ms\n", ok ? "ok" : "FAIL", ns/1000000);

	/* a reply that never comes: a note interrupts the reader, devmnt flushes */
	memset(&nv, 0, sizeof nv);
	kproc("9pnever", neverreader, up->pgrp);
	waitcount(&nv.state, 1, 2000);
	tsleep(&up->sleep, return0, nil, 50);
	ok = nv.state == 1;
	postnote(nv.p, 1, "interrupt", NUser);
	waitcount(&nv.state, 2, 2000);
	ok = ok && nv.state == 2 && strncmp(nv.err, Eintr, strlen(Eintr)) == 0;
	check(ok, "flush");
	ST("flush %s: reader interrupted after %lld ms with '%s'\n", ok ? "ok" : "FAIL",
		nv.ns/1000000, nv.err);

	/* concurrent readers through one mount */
	memset(&cc, 0, sizeof cc);
	cc.pg = up->pgrp;
	t0 = nsnow();
	for(i = 0; i < Nconc; i++){
		snprint(buf, sizeof buf, "9pconc%d", i);
		kproc(buf, ccreader, (void*)(uintptr)i);
	}
	waitcount(&cc.n, Nconc, 30000);
	tns = nsnow() - t0;
	total = 0;
	ok = cc.n == Nconc;
	for(i = 0; i < Nconc; i++){
		ok = ok && cc.ok[i];
		total += cc.len[i];
		ST("conc c%d: %lld bytes sha256 %s\n", i, cc.len[i], hex(cc.dig[i], SHA2_256dlen, hx));
	}
	check(ok, "concurrent readers");
	ST("conc %s: %d kprocs, %lld bytes in %lld ms, %d MB/s\n", ok ? "ok" : "FAIL",
		Nconc, total, tns/1000000, mbps(total, tns));

	/* a second, independent mount (a second connection), not cached */
	mount9p("/mnt", MREPL|MCREATE, "");
	getstr("/mnt/small", buf, sizeof buf);
	ok = strcmp(buf, "hello from the host 9P server\n") == 0;
	len = readsum("/mnt/big", sbuf, &ns);
	ok = ok && memcmp(dig, sbuf, SHA2_256dlen) == 0;
	/* written through one mount, read through the other (cached) one */
	putstr("/mnt/xfile", "first\n", 1);
	getstr("/n/xfile", buf, sizeof buf);
	ok = ok && strcmp(buf, "first\n") == 0;
	putstr("/mnt/xfile", "second version\n", 0);
	getstr("/n/xfile", buf, sizeof buf);
	ok = ok && strcmp(buf, "second version\n") == 0;
	check(ok, "second mount");
	ST("mnt %s: small equal, big %lld bytes uncached %lld ms %d MB/s, same sha256; xfile seen through /n: '%.*s'\n",
		ok ? "ok" : "FAIL", len, ns/1000000, mbps(len, ns), utfnlen(buf, strlen(buf))-1, buf);

	/* clean unmount; the connections close with their last chan */
	unmount("/mnt");
	ok = openerr("/mnt/small", OREAD, ebuf) != nil;
	unmount("/n");
	ok = ok && openerr("/n/small", OREAD, ebuf) != nil;
	/* unopened and cached mount chans are clunked by closeproc, later */
	t0 = nsnow();
	while(host9pnconn() > 0 && nsnow() - t0 < 2000LL*1000000)
		tsleep(&up->sleep, return0, nil, 5);
	n = host9pnconn();
	ok = ok && n == 0;
	check(ok, "unmount");
	ST("unmount %s: /mnt and /n are #/ again; %d connections left after %lld ms\n",
		ok ? "ok" : "FAIL", n, (nsnow() - t0)/1000000);
}

static int t9done;

static void
t9proc(void*)
{
	if(waserror()){
		check(0, "mounts: error");
		ST("mounts FAIL: %s\n", up->errstr);
	}else{
		testmounts();
		poperror();
	}
	t9done = 1;
	pexit("", 1);
}

/* the root image: /arm64/bin/rc through a mount on /root */
static void
testrc(void)
{
	char buf[512], hx[2*SHA2_256dlen+1];
	uchar dig[SHA2_256dlen], hdr[32];
	vlong len, ns;
	Chan *c;
	Dir d;
	int n;

	mount9p("/root", MREPL|MCREATE|MCACHE, "");
	kstat("/root/arm64/bin/rc", &d, (uchar*)buf, sizeof buf);
	c = namec("/root/arm64/bin/rc", Aopen, OREAD, 0);
	n = kread(c, hdr, sizeof hdr, 0);
	cclose(c);
	len = readsum("/root/arm64/bin/rc", dig, &ns);
	check(n == sizeof hdr && len == d.length, "rc: size");
	ST("rc ok: stat length %lld mode %luo, read %lld bytes in %lld ms, magic %#.8ux, sha256 %s\n",
		d.length, d.mode&0777, len, ns/1000000,
		(u32int)hdr[0]<<24 | hdr[1]<<16 | hdr[2]<<8 | hdr[3], hex(dig, SHA2_256dlen, hx));
	n = dirnames("/root", buf, buf+sizeof buf);
	ST("root: %d entries: %s\n", n, buf);
	unmount("/root");
}

void
selftest9p(void)
{
	char *mode, ebuf[ERRMAX];

	nfail = 0;
	mode = getconf("selftest9p");
	ST("start %s\n", mode);
	if(strcmp(mode, "nofs") == 0){
		ST("nofs: open '%s'\n", openerr("#Z/9p", ORDWR, ebuf));
	}else if(strcmp(mode, "rc") == 0){
		if(waserror()){
			check(0, "rc: error");
			ST("rc FAIL: %s\n", up->errstr);
		}else{
			testrc();
			poperror();
		}
	}else{
		testraw();
		t9done = 0;
		kproc("9ptest", t9proc, nil);
		waitcount(&t9done, 1, 120000);
		check(t9done, "mounts: timeout");
	}
	ST("done, %d failures\n", nfail);
}
