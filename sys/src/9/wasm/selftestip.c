/* SPDX-License-Identifier: MIT */
/*
 * IP self-test, run by proc 0 from init0 when the boot configuration
 * has selftestip=N (N 1 or 2).  Two kernels on one ether hub
 * (test/ip.test.mjs) configure 10.9.0.N/24 on #l0 through the device
 * files, as ip/ipconfig does, and talk to each other as ip/ping,
 * dial and announce do: through #I/<proto>/clone, ctl, data, listen.
 * Node 1 serves (udp echo, tcp and il listeners); node 2 drives.
 * Lines are prefixed "selftestip: ".
 */
#include "u.h"
#include "../port/lib.h"
#include "mem.h"
#include "dat.h"
#include "fns.h"
#include "../port/error.h"
#include "../ip/ip.h"

#define	ST(...)	print("selftestip: " __VA_ARGS__)

enum {
	Udpport	= 7000,
	Tcpport	= 5000,
	Ilport	= 5001,
	Nbulk	= 8*1024*1024,
	Nil	= 128*1024,
	Nshort	= 50,
	Nshortdata	= 32,
	Chunk	= 8192,
	Ilchunk	= 1024,
};

static int nfail;
static int node, peer;
static char myip[32], peerip[32];
static char myll[64], peerll[64];

static void setphase(char*, char*);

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

static void
msleep(int ms)
{
	tsleep(&up->sleep, return0, nil, ms);
}

/*
 * File access as user space would do it, without a file descriptor.
 */
static Chan*
kopen(char *path, int mode)
{
	return namec(path, Aopen, mode, 0);
}

static long
kread(Chan *c, void *a, long n, vlong off)
{
	return devtab[c->type]->read(c, a, n, off);
}

static long
kwrite(Chan *c, void *a, long n)
{
	return devtab[c->type]->write(c, a, n, 0);
}

static void
kprint(Chan *c, char *fmt, ...)
{
	char buf[256];
	va_list arg;
	int n;

	va_start(arg, fmt);
	n = vseprint(buf, buf+sizeof buf, fmt, arg) - buf;
	va_end(arg);
	kwrite(c, buf, n);
}

/* read all of a file into buf (NUL-terminated); its length */
static int
readfile(char *path, char *buf, int nbuf)
{
	Chan *c;
	int n, m;

	c = kopen(path, OREAD);
	if(waserror()){
		cclose(c);
		nexterror();
	}
	n = 0;
	while(n < nbuf-1){
		m = kread(c, buf+n, nbuf-1-n, n);
		if(m <= 0)
			break;
		n += m;
	}
	buf[n] = 0;
	poperror();
	cclose(c);
	return n;
}

/* the conversation number a clone or listen ctl reads as */
static int
convno(Chan *c)
{
	char buf[32];
	int n;

	n = kread(c, buf, sizeof buf - 1, 0);
	if(n < 0)
		n = 0;
	buf[n] = 0;
	return strtol(buf, nil, 10);
}

/* read exactly n bytes; fewer at end of file */
static long
readn(Chan *c, void *a, long n)
{
	long m, k;

	for(m = 0; m < n; m += k){
		k = kread(c, (uchar*)a+m, n-m, 0);
		if(k <= 0)
			break;
	}
	return m;
}

static Chan*
dialretry(char *dest, char *local, Chan **ctl, int tries)
{
	Chan *c;
	int i;

	for(i = 0;; i++){
		if(!waserror()){
			c = chandial(dest, local, nil, ctl);
			poperror();
			return c;
		}
		if(i >= tries)
			nexterror();
		msleep(100);
	}
}

/*
 * The test data: an LCG stream per direction, so that the reader
 * checks every byte, and an FNV-1a sum of it to print.
 */
static uchar
gen(ulong *s)
{
	*s = *s*1103515245 + 12345;
	return *s >> 16;
}

static ulong
fnv(ulong h, uchar *p, long n)
{
	while(n-- > 0){
		h ^= *p++;
		h *= 16777619;
	}
	return h;
}

typedef struct Xfer Xfer;
struct Xfer
{
	Rendez	r;
	Chan	*c;
	ulong	seed;
	vlong	n;
	int	chunk;
	vlong	ns;
	vlong	got;		/* progress */
	ulong	sum;
	int	ok;
	int	done;
	char	err[ERRMAX];
};

static int
xferdone(void *a)
{
	return ((Xfer*)a)->done;
}

static void
writer(void *a)
{
	Xfer *x;
	uchar *buf;
	vlong left, t0;
	ulong s;
	long k, i;

	x = a;
	buf = smalloc(x->chunk);
	s = x->seed;
	x->sum = 2166136261;
	if(waserror()){
		utfecpy(x->err, x->err+sizeof x->err, up->errstr);
		goto out;
	}
	t0 = nsnow();
	for(left = x->n; left > 0; left -= k){
		k = left < x->chunk ? left : x->chunk;
		for(i = 0; i < k; i++)
			buf[i] = gen(&s);
		x->sum = fnv(x->sum, buf, k);
		kwrite(x->c, buf, k);
		x->got += k;
	}
	x->ns = nsnow() - t0;
	x->ok = 1;
	poperror();
out:
	free(buf);
	x->done = 1;
	wakeup(&x->r);
	pexit("", 1);
}

/* read x->n bytes, checking them against the stream */
static void
reader(Xfer *x)
{
	uchar *buf;
	vlong got, t0;
	ulong s;
	long k, i;

	buf = smalloc(Chunk);
	s = x->seed;
	x->sum = 2166136261;
	x->ok = 1;
	if(waserror()){
		utfecpy(x->err, x->err+sizeof x->err, up->errstr);
		x->ok = 0;
		free(buf);
		return;
	}
	t0 = nsnow();
	for(got = 0; got < x->n; got += k){
		x->got = got;
		/* never past n: what follows belongs to the caller */
		k = kread(x->c, buf, x->n - got < Chunk ? x->n - got : Chunk, 0);
		if(k <= 0){
			snprint(x->err, sizeof x->err, "eof after %lld bytes", got);
			x->ok = 0;
			break;
		}
		if(got+k > x->n){
			snprint(x->err, sizeof x->err, "%lld bytes too many", got+k - x->n);
			x->ok = 0;
			k = x->n - got;
		}
		for(i = 0; i < k; i++)
			if(buf[i] != gen(&s) && x->ok){
				snprint(x->err, sizeof x->err, "bad byte at %lld", got+i);
				x->ok = 0;
			}
		x->sum = fnv(x->sum, buf, k);
	}
	x->n = got;
	x->ns = nsnow() - t0;
	poperror();
	free(buf);
}

/* both directions at once on c: write n bytes from wseed, read n from rseed */
static void
duplex(Chan *c, vlong n, int chunk, ulong wseed, ulong rseed, Xfer *w, Xfer *r)
{
	memset(w, 0, sizeof *w);
	memset(r, 0, sizeof *r);
	w->c = c;
	w->seed = wseed;
	w->n = n;
	w->chunk = chunk;
	r->c = c;
	r->seed = rseed;
	r->n = n;
	kproc("ipwriter", writer, w);
	reader(r);
	while(!w->done)
		sleep(&w->r, xferdone, w);
}

static vlong
kbps(vlong bytes, vlong ns)
{
	if(ns <= 0)
		return 0;
	return bytes*1000000000LL/1024/ns;
}

static void
xferreport(char *what, Xfer *w, Xfer *r)
{
	check(w->ok && r->ok, what);
	ST("%s %s: sent %lld bytes sum %.8lux%s%s; recv %lld bytes in %lld ms = %lld KB/s sum %.8lux%s%s\n",
		what, w->ok && r->ok ? "ok" : "FAIL",
		w->n, w->sum, w->ok ? "" : " error ", w->err,
		r->n, r->ns/1000000, kbps(r->n, r->ns), r->sum, r->ok ? "" : " error ", r->err);
}

/*
 * The interface, as ip/ipconfig sets it up: bind the medium to
 * the device through ipifc/clone, then add the address.
 */
static Chan *ifcctl;

static void
mkll(char *ll, int nll, uchar *ea)
{
	snprint(ll, nll, "fe80::%.2ux%.2ux:%.2uxff:fe%.2ux:%.2ux%.2ux",
		ea[0]^2, ea[1], ea[2], ea[3], ea[4], ea[5]);
}

static int
ifcup(void)
{
	char buf[1024], *f[2];
	uchar ea[6];
	vlong t0, t1, t2;
	int n;

	if(waserror()){
		check(0, "ifc");
		ST("ifc FAIL: %s\n", up->errstr);
		return -1;
	}
	t0 = nsnow();
	ifcctl = kopen("#I/ipifc/clone", ORDWR);
	n = convno(ifcctl);
	kprint(ifcctl, "bind ether #l0/ether0");
	t1 = nsnow();
	kprint(ifcctl, "add %s 255.255.255.0", myip);
	t2 = nsnow();
	readfile("#l0/ether0/addr", buf, sizeof buf);
	if(parseether(ea, buf) < 0)
		error("bad #l0/ether0/addr");
	mkll(myll, sizeof myll, ea);
	kprint(ifcctl, "add %s /64", myll);
	t2 = nsnow() - t2;
	t1 -= t0;
	t0 = nsnow() - t0;
	snprint(buf, sizeof buf, "#I/ipifc/%d/status", n);
	readfile(buf, buf, sizeof buf);
	poperror();
	if(getfields(buf, f, 2, 1, "\n") < 1)
		f[0] = "";
	f[0][48 < strlen(f[0]) ? 48 : strlen(f[0])] = 0;
	ST("ifc ok: #I/ipifc/%d %s/24 %s/64 ea %E in %lld ms (bind %lld, add %lld): %s\n",
		n, myip, myll, ea, t0/1000000, t1/1000000, t2/1000000, f[0]);
	return 0;
}

/*
 * Echo requests as ip/ping sends them: an IP header's room, then
 * the ICMP header; the kernel fills in addresses, id and checksum.
 * A kproc reads replies until it has the number wanted.
 */
typedef struct Ping Ping;
struct Ping
{
	Chan	*d;
	int	hs;		/* IP header size */
	int	reply;		/* echo reply type */
	Rendez	r;
	int	want;
	int	got;
	int	done;
	vlong	rttmin;
	vlong	rttmax;
	vlong	rttsum;
};

static int
pinged(void *a)
{
	Ping *p;

	p = a;
	return p->got >= p->want || p->done;
}

static int
pingdone(void *a)
{
	return ((Ping*)a)->done;
}

static void
pingreader(void *a)
{
	uchar buf[512], *icmp;
	vlong t0, rtt;
	Ping *p;
	int n;

	p = a;
	if(waserror())
		goto out;
	while(p->got < p->want){
		n = kread(p->d, buf, sizeof buf, 0);
		if(n <= 0)
			break;
		if(n < p->hs + 8 + 8)
			continue;
		icmp = buf + p->hs;
		if(icmp[0] != p->reply || icmp[1] != 0)
			continue;
		memmove(&t0, icmp+8, sizeof t0);
		rtt = nsnow() - t0;
		if(p->got == 0 || rtt < p->rttmin)
			p->rttmin = rtt;
		if(rtt > p->rttmax)
			p->rttmax = rtt;
		p->rttsum += rtt;
		p->got++;
		wakeup(&p->r);
	}
	poperror();
out:
	p->done = 1;
	wakeup(&p->r);
	pexit("", 1);
}

/* send echo requests every ms until want replies came back; the number sent */
static int
ping(char *what, char *proto, char *dst, int v6, int want, int ms, int timeoutms, Ping *p)
{
	uchar buf[128], *icmp;
	char dest[128];
	Chan *ctl;
	vlong t0, end;
	int i, n, sent;

	memset(p, 0, sizeof *p);
	p->hs = v6 ? 40 : 20;
	p->reply = v6 ? 129 : 0;
	p->want = want;
	snprint(dest, sizeof dest, "#I/%s!%s!1", proto, dst);
	if(waserror()){
		check(0, what);
		ST("%s FAIL: %s\n", what, up->errstr);
		return 0;
	}
	p->d = chandial(dest, nil, nil, &ctl);
	kproc("pingreader", pingreader, p);
	end = nsnow() + (vlong)timeoutms*1000000;
	n = p->hs + 8 + 8 + 48;
	sent = 0;
	for(i = 0; p->got < want && nsnow() < end; i++){
		memset(buf, 0, n);
		icmp = buf + p->hs;
		icmp[0] = v6 ? 128 : 8;
		icmp[1] = 0;
		hnputs(icmp+6, i);
		t0 = nsnow();
		memmove(icmp+8, &t0, sizeof t0);
		memset(icmp+16, 'p', 48);
		kwrite(p->d, buf, n);
		sent++;
		tsleep(&p->r, pinged, p, ms);
	}
	poperror();
	if(p->got >= want){
		while(!p->done)
			sleep(&p->r, pingdone, p);
		cclose(p->d);
		cclose(ctl);
	}
	/* else the reader still holds the conversation; leave it */
	return sent;
}

static void
pingreport(char *what, Ping *p, int sent)
{
	check(p->got >= p->want, what);
	ST("%s %s: %d sent, %d replies, rtt min %lld.%03lld max %lld.%03lld avg %lld.%03lld ms\n",
		what, p->got >= p->want ? "ok" : "FAIL", sent, p->got,
		p->rttmin/1000000, p->rttmin/1000%1000,
		p->rttmax/1000000, p->rttmax/1000%1000,
		p->got ? p->rttsum/p->got/1000000 : 0, p->got ? p->rttsum/p->got/1000%1000 : 0);
}

/* how many echo requests this node has received (#I/icmp/stats) */
static int
echoesin(void)
{
	char buf[2048], *p;

	readfile("#I/icmp/stats", buf, sizeof buf);
	p = strstr(buf, "\nEchoRequest: ");
	if(p == nil)
		return 0;
	return strtol(p+14, nil, 10);
}

static void
testarp(void)
{
	char buf[4096], *l[64], *f[8];
	uchar ea[6];
	int i, n, ok;

	if(waserror()){
		check(0, "arp");
		ST("arp FAIL: %s\n", up->errstr);
		return;
	}
	readfile("#I/arp", buf, sizeof buf);
	poperror();
	n = getfields(buf, l, nelem(l), 1, "\n");
	ok = 0;
	for(i = 0; i < n; i++){
		if(tokenize(l[i], f, nelem(f)) < 4)
			continue;
		if(strcmp(f[2], peerip) == 0){
			ok = strcmp(f[1], "OK") == 0 && parseether(ea, f[3]) == 0;
			if(ok)
				mkll(peerll, sizeof peerll, ea);
			ST("arp %s: %s %s %s %s\n", ok ? "ok" : "FAIL", f[0], f[1], f[2], f[3]);
			break;
		}
	}
	if(i == n)
		ST("arp FAIL: no entry for %s in %d lines\n", peerip, n);
	check(ok, "arp");
}

/*
 * UDP: a connected conversation each way (dial with a local port);
 * node 2 sends each size, node 1 echoes it back.
 */
static int udpsizes[] = { 64, 1472, 4000 };
static Chan *udpd, *udpctl;

static void
udpfill(uchar *p, int n, int seed)
{
	ulong s;
	int i;

	s = seed;
	for(i = 0; i < n; i++)
		p[i] = gen(&s);
}

static void
udpopen(void)
{
	char dest[64], local[16];

	snprint(dest, sizeof dest, "#I/udp!%s!%d", peerip, Udpport);
	snprint(local, sizeof local, "%d", Udpport);
	udpd = chandial(dest, local, nil, &udpctl);
}

static void
testudp(void)
{
	uchar *buf, *want;
	int i, n, sz, ok;
	char line[256], *p, *e;

	buf = smalloc(8192);
	want = smalloc(8192);
	ok = 1;
	p = line;
	e = line + sizeof line;
	if(waserror()){
		ok = 0;
		p = seprint(p, e, " error %s", up->errstr);
		goto out;
	}
	for(i = 0; i < nelem(udpsizes); i++){
		sz = udpsizes[i];
		udpfill(want, sz, sz);
		if(node == 2){
			kwrite(udpd, want, sz);
			n = kread(udpd, buf, 8192, 0);
		} else {
			n = kread(udpd, buf, 8192, 0);
			kwrite(udpd, buf, n);
		}
		if(n != sz || memcmp(buf, want, sz) != 0){
			ok = 0;
			p = seprint(p, e, " %d:got %d bad", sz, n);
		} else
			p = seprint(p, e, " %d", sz);
	}
	poperror();
out:
	free(buf);
	free(want);
	check(ok, "udp");
	ST("udp %s: %s %s datagrams%s\n", ok ? "ok" : "FAIL",
		node == 2 ? "sent and got back" : "got and echoed", "", line);
	cclose(udpd);
	cclose(udpctl);
}

/*
 * Streams (tcp, il).  Node 1 announces and listens, as listen(8)
 * does; each call starts with a command byte:
 *	B n[4]	both send n bytes at once
 *	E	echo Nshortdata bytes, then hang up
 *	Q	stop listening
 */
typedef struct Listener Listener;
struct Listener
{
	char	*proto;
	int	port;
	int	chunk;
	int	ncalls;
	int	done;
	char	err[ERRMAX];
	Rendez	r;
};

static Listener tcpl = { "tcp", Tcpport, Chunk };
static Listener ill = { "il", Ilport, Ilchunk };
static Xfer srvw, srvr;

static int
listenerdone(void *a)
{
	return ((Listener*)a)->done;
}

static int
serve(Listener *l, Chan *d)
{
	uchar cmd[8], buf[Nshortdata];
	char what[32];
	vlong n;

	if(readn(d, cmd, 1) != 1)
		error("no command");
	switch(cmd[0]){
	case 'B':
		if(readn(d, cmd+1, 4) != 4)
			error("short B");
		n = nhgetl(cmd+1);
		duplex(d, n, l->chunk, 1, 2, &srvw, &srvr);
		/* the client has all our data when it says F; then hang up (il discards unacked data) */
		if(readn(d, cmd, 1) != 1 || cmd[0] != 'F')
			error("no F");
		snprint(what, sizeof what, "%s server", l->proto);
		xferreport(what, &srvw, &srvr);
		break;
	case 'E':
		if(readn(d, buf, sizeof buf) != sizeof buf)
			error("short E");
		kwrite(d, buf, sizeof buf);
		break;
	case 'Q':
		return 1;
	default:
		error("bad command");
	}
	return 0;
}

static void
listener(void *a)
{
	char path[64];
	Chan *ac, *lc, *d;
	Listener *l;
	int an, n, quit;

	l = a;
	ac = nil;
	if(waserror()){
		utfecpy(l->err, l->err+sizeof l->err, up->errstr);
		if(ac != nil)
			cclose(ac);
		goto out;
	}
	snprint(path, sizeof path, "#I/%s/clone", l->proto);
	ac = kopen(path, ORDWR);
	an = convno(ac);
	kprint(ac, "announce %d", l->port);
	for(quit = 0; !quit; ){
		snprint(path, sizeof path, "#I/%s/%d/listen", l->proto, an);
		lc = kopen(path, ORDWR);
		d = nil;
		if(waserror()){
			if(d != nil)
				cclose(d);
			cclose(lc);
			nexterror();
		}
		n = convno(lc);
		snprint(path, sizeof path, "#I/%s/%d/data", l->proto, n);
		d = kopen(path, ORDWR);
		l->ncalls++;
		quit = serve(l, d);
		poperror();
		cclose(d);
		cclose(lc);
	}
	poperror();
	cclose(ac);
out:
	l->done = 1;
	wakeup(&l->r);
	pexit("", 1);
}

static Xfer cliw, clir;

static void
bulk(char *what, char *proto, int port, vlong n, int chunk)
{
	char dest[64];
	uchar hdr[5];
	Chan *d, *ctl;
	vlong t0, dt;

	snprint(dest, sizeof dest, "#I/%s!%s!%d", proto, peerip, port);
	if(waserror()){
		check(0, what);
		ST("%s FAIL: %s\n", what, up->errstr);
		return;
	}
	d = dialretry(dest, nil, &ctl, 50);
	t0 = nsnow();
	hdr[0] = 'B';
	hnputl(hdr+1, n);
	kwrite(d, hdr, sizeof hdr);
	duplex(d, n, chunk, 2, 1, &cliw, &clir);
	kwrite(d, "F", 1);
	while(kread(d, hdr, 1, 0) > 0)
		;
	dt = nsnow() - t0;
	poperror();
	cclose(d);
	cclose(ctl);
	xferreport(what, &cliw, &clir);
	ST("%s duplex: %lld bytes each way in %lld ms = %lld KB/s each way\n",
		what, n, dt/1000000, kbps(n, dt));
}

static void
shortcalls(char *proto, int port, int ncalls)
{
	char dest[64];
	uchar buf[Nshortdata], back[Nshortdata];
	Chan *d, *ctl;
	vlong t0, dt;
	int i, ok;

	snprint(dest, sizeof dest, "#I/%s!%s!%d", proto, peerip, port);
	memset(buf, 0, sizeof buf);
	ok = 0;
	t0 = nsnow();
	if(waserror()){
		check(0, "short calls");
		ST("%s short FAIL after %d calls: %s\n", proto, ok, up->errstr);
		return;
	}
	for(i = 0; i < ncalls; i++){
		d = dialretry(dest, nil, &ctl, 10);
		if(waserror()){
			cclose(d);
			cclose(ctl);
			nexterror();
		}
		buf[0] = 'E';
		snprint((char*)buf+1, sizeof buf-1, "call %d", i);
		kwrite(d, buf, 1);
		kwrite(d, buf, sizeof buf);
		if(readn(d, back, sizeof back) == sizeof back && memcmp(buf, back, sizeof buf) == 0)
			ok++;
		poperror();
		cclose(d);
		cclose(ctl);
	}
	poperror();
	dt = nsnow() - t0;
	check(ok == ncalls, "short calls");
	ST("%s short %s: %d of %d calls echoed in %lld ms, %lld calls/s\n", proto,
		ok == ncalls ? "ok" : "FAIL", ok, ncalls, dt/1000000,
		dt > 0 ? (vlong)ncalls*1000000000LL/dt : 0);
}

static void
quitlistener(char *proto, int port)
{
	char dest[64];
	Chan *d, *ctl;

	snprint(dest, sizeof dest, "#I/%s!%s!%d", proto, peerip, port);
	if(waserror()){
		ST("%s quit: %s\n", proto, up->errstr);
		return;
	}
	d = dialretry(dest, nil, &ctl, 10);
	kwrite(d, "Q", 1);
	poperror();
	cclose(d);
	cclose(ctl);
}

/*
 * Conversations that are not Closed, from #I/<proto>/<n>/status;
 * *nconv is how many exist.
 */
static int
openconvs(char *proto, int *nconv, char *first, int nfirst)
{
	char path[64], buf[256], *p;
	int i, open;

	open = 0;
	*first = 0;
	for(i = 0; ; i++){
		snprint(path, sizeof path, "#I/%s/%d/status", proto, i);
		if(waserror())
			break;
		readfile(path, buf, sizeof buf);
		poperror();
		if(strncmp(buf, "Closed", 6) != 0){
			if(open == 0){
				buf[strlen(buf) > 40 ? 40 : strlen(buf)] = 0;
				if((p = strchr(buf, '\n')) != nil)
					*p = 0;
				snprint(first, nfirst, "%d: %s", i, buf);
			}
			open++;
		}
	}
	*nconv = i;
	return open;
}

static void
leakcheck(char *proto, int ms)
{
	char first[64];
	vlong t0, end;
	int n, nconv;

	t0 = nsnow();
	end = t0 + (vlong)ms*1000000;
	while((n = openconvs(proto, &nconv, first, sizeof first)) > 0 && nsnow() < end){
		setphase("leak check", nil);	/* waiting, not stuck */
		msleep(250);
	}
	check(n == 0, "conversation leak");
	ST("%s convs %s: %d allocated, %d not Closed after %lld ms%s%s\n", proto,
		n == 0 ? "ok" : "FAIL", nconv, n, (nsnow()-t0)/1000000,
		n ? ", first " : "", first);
}

/*
 * A phase that makes no progress for Stuckms gets the state of
 * its protocol's conversations printed, once.
 */
enum {
	Stuckms	= 5000,
};
static char *phase;
static char *phaseproto;
static int phaseno;
static int finished;

static void
setphase(char *name, char *proto)
{
	phase = name;
	phaseproto = proto;
	phaseno++;
}

static void
dumpconvs(char *proto)
{
	char path[64], buf[512], *p;
	int i;

	for(i = 0; ; i++){
		snprint(path, sizeof path, "#I/%s/%d/status", proto, i);
		if(waserror())
			break;
		readfile(path, buf, sizeof buf);
		poperror();
		if(strncmp(buf, "Closed", 6) == 0)
			continue;
		if((p = strchr(buf, '\n')) != nil)
			*p = 0;
		buf[160] = 0;
		ST("  %s/%d: %s\n", proto, i, buf);
	}
	snprint(path, sizeof path, "#I/%s/stats", proto);
	if(!waserror()){
		readfile(path, buf, sizeof buf);
		poperror();
		for(p = buf; (p = strchr(p, '\n')) != nil; )
			*p = ' ';
		buf[200] = 0;
		ST("  %s stats: %s\n", proto, buf);
	}
}

static void
watchdog(void*)
{
	int last, n, told;

	last = -1;
	told = 0;
	for(n = 0; !finished; n++){
		msleep(Stuckms);
		if(phaseno != last){
			last = phaseno;
			told = 0;
			continue;
		}
		if(told || finished)
			continue;
		told = 1;
		ST("stuck in %s for %d ms: client w %lld/%lld r %lld/%lld, server w %lld/%lld r %lld/%lld\n",
			phase, Stuckms, cliw.got, cliw.n, clir.got, clir.n, srvw.got, srvw.n, srvr.got, srvr.n);
		if(clir.err[0] || srvr.err[0])
			ST("  reader errors: client '%s' server '%s'\n", clir.err, srvr.err);
		if(phaseproto != nil)
			dumpconvs(phaseproto);
		if(phaseproto == nil || strcmp(phaseproto, "il") != 0)
			dumpconvs("il");
	}
	pexit("", 1);
}

static void
waitlistener(Listener *l)
{
	vlong end;

	end = nsnow() + 120000LL*1000000;
	while(!l->done && nsnow() < end){
		/* node 2 drives and watches the calls; this is waiting, not stuck */
		setphase(phase, phaseproto);
		tsleep(&l->r, listenerdone, l, 1000);
	}
	check(l->done && l->err[0] == 0, "listener");
	ST("%s listener %s: %d calls%s%s\n", l->proto, l->done && l->err[0] == 0 ? "ok" : "FAIL",
		l->ncalls, l->err[0] ? ", error " : "", l->err);
}

void
selftestip(void)
{
	Ping p;
	char *s;
	vlong end;
	int sent;

	s = getconf("selftestip");
	node = strtol(s, nil, 10);
	if(node != 1 && node != 2){
		ST("selftestip=%s: want 1 or 2\n", s);
		return;
	}
	peer = 3 - node;
	snprint(myip, sizeof myip, "10.9.0.%d", node);
	snprint(peerip, sizeof peerip, "10.9.0.%d", peer);
	nfail = 0;
	ST("start node %d\n", node);
	setphase("ifc", nil);
	kproc("ipwatchdog", watchdog, nil);
	if(ifcup() < 0)
		goto done;

	if(node == 1){
		/* be ready for everything node 2 does, then tell it so by pinging it */
		if(waserror()){
			check(0, "setup");
			ST("setup FAIL: %s\n", up->errstr);
			goto done;
		}
		udpopen();
		poperror();
		kproc("tcplisten", listener, &tcpl);
		kproc("illisten", listener, &ill);
		setphase("ping", "icmp");
		sent = ping("ping", "icmp", peerip, 0, 1, 100, 20000, &p);
		pingreport("ping", &p, sent);
		testarp();
		setphase("udp", "udp");
		testudp();
		setphase("tcp listener", "tcp");
		waitlistener(&tcpl);
		setphase("il listener", "il");
		waitlistener(&ill);
	} else {
		/* wait for node 1 to be ready (it pings us) */
		end = nsnow() + 20000LL*1000000;
		while(echoesin() == 0 && nsnow() < end)
			msleep(20);
		check(echoesin() > 0, "node 1 ready");
		setphase("ping", "icmp");
		if(waserror()){
			check(0, "setup");
			ST("setup FAIL: %s\n", up->errstr);
			goto done;
		}
		udpopen();
		poperror();
		sent = ping("ping", "icmp", peerip, 0, 10, 10, 5000, &p);
		pingreport("ping", &p, sent);
		testarp();
		if(peerll[0]){
			/* peerll: from the MAC address arp learnt */
			sent = ping("ping6", "icmpv6", peerll, 1, 3, 100, 5000, &p);
			pingreport("ping6", &p, sent);
		}
		setphase("udp", "udp");
		testudp();
		setphase("tcp", "tcp");
		bulk("tcp", "tcp", Tcpport, Nbulk, Chunk);
		ST("lossy on\n");
		setphase("tcp lossy", "tcp");
		bulk("tcp lossy", "tcp", Tcpport, Nbulk, Chunk);
		ST("lossy off\n");
		setphase("tcp short", "tcp");
		shortcalls("tcp", Tcpport, Nshort);
		setphase("il", "il");
		bulk("il", "il", Ilport, Nil, Ilchunk);
		setphase("quit", "tcp");
		quitlistener("tcp", Tcpport);
		quitlistener("il", Ilport);
	}
	setphase("leak check", nil);
	leakcheck("tcp", 15000);
	leakcheck("il", 15000);
done:
	finished = 1;
	ST("done, %d failures\n", nfail);
}
