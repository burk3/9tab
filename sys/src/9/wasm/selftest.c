/* SPDX-License-Identifier: MIT */
/*
 * Kernel self-test, run by proc 0 from init0 when the boot
 * configuration has selftest=1 (test/boot.test.mjs reads its lines,
 * all prefixed "selftest: ").
 */
#include "u.h"
#include "../port/lib.h"
#include "mem.h"
#include "dat.h"
#include "fns.h"
#include "../port/error.h"

static int nfail;

#define	ST(...)	print("selftest: " __VA_ARGS__)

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

/* wait until *(int*)a >= target, re-checking every ms */
typedef struct Waitn Waitn;
struct Waitn
{
	int	*count;
	int	target;
};

static int
reached(void *a)
{
	Waitn *w;

	w = a;
	return *w->count >= w->target;
}

static Rendez donerz;

static void
waitcount(int *count, int target, int ms)
{
	Waitn w;
	vlong end;

	w.count = count;
	w.target = target;
	end = nsnow() + (vlong)ms*1000000;
	while(!reached(&w) && nsnow() < end)
		tsleep(&donerz, reached, &w, 10);
}

/*
 * (b) kprocs sleeping for different periods wake in order.
 */
enum {
	Nsleep	= 5,
};
static int periods[Nsleep] = { 50, 10, 40, 20, 30 };

static struct {
	Lock	Lock;
	int	n;
	int	order[Nsleep];
	vlong	took[Nsleep];
} sl;

static void
sleeper(void *a)
{
	int i, ms;
	vlong t0, dt;

	i = (int)(uintptr)a;
	ms = periods[i];
	t0 = nsnow();
	tsleep(&up->sleep, return0, nil, ms);
	dt = nsnow() - t0;
	lock(&sl.Lock);
	sl.order[sl.n] = i;
	sl.took[sl.n] = dt;
	sl.n++;
	unlock(&sl.Lock);
	wakeup(&donerz);
	pexit("", 1);
}

static void
testsleep(void)
{
	char name[KNAMELEN], buf[256], *p, *e;
	int i, ok, ms;
	vlong dt;

	sl.n = 0;
	for(i = 0; i < Nsleep; i++){
		snprint(name, sizeof name, "sleep%d", periods[i]);
		kproc(name, sleeper, (void*)(uintptr)i);
	}
	waitcount(&sl.n, Nsleep, 2000);
	check(sl.n == Nsleep, "sleep: not all sleepers woke");
	ok = sl.n == Nsleep;
	p = buf;
	e = buf + sizeof buf;
	for(i = 0; i < sl.n; i++){
		ms = periods[sl.order[i]];
		dt = sl.took[i];
		p = seprint(p, e, " %d:%lld.%03lld", ms, dt/1000000, (dt/1000)%1000);
		if(i > 0 && periods[sl.order[i-1]] > ms)
			ok = 0;
		if(dt < (vlong)ms*1000000 || dt > (vlong)(ms+40)*1000000)
			ok = 0;
	}
	check(ok, "sleep: wrong order or timing");
	ST("sleep %s: period:took ms%s\n", ok ? "ok" : "FAIL", buf);
}

/*
 * (c) waserror/error/nexterror unwinding.
 */
static int handlers;

static int
deep(int n)
{
	char buf[64];

	if(n == 0)
		error("deep error");
	snprint(buf, sizeof buf, "frame %d", n);
	return deep(n-1) + strlen(buf);
}

static int
middle(int n)
{
	int r;

	if(waserror()){
		handlers++;
		nexterror();
	}
	r = deep(n);
	poperror();
	return r;
}

static void
testerror(void)
{
	int base, round, ok;
	volatile int reached;

	base = up->nerrlab;
	ok = 1;
	for(round = 0; round < 3; round++){
		handlers = 0;
		reached = 0;
		if(waserror()){
			if(strcmp(up->errstr, "deep error") != 0 || handlers != 1 || reached != 1)
				ok = 0;
			if(up->nerrlab != base)
				ok = 0;
			continue;
		}
		/* a context switch between the label and the error */
		tsleep(&up->sleep, return0, nil, 2);
		reached = 1;
		middle(6 + round);
		poperror();
		ok = 0;	/* not reached */
	}
	/* error in this frame, after a switch, with nothing nested */
	if(!waserror()){
		sched();
		error("here");
	}
	if(strcmp(up->errstr, "here") != 0 || up->nerrlab != base)
		ok = 0;
	check(ok, "error: unwinding");
	ST("error %s: 3 rounds through nested waserror, error 6-8 frames deep, nerrlab %d\n",
		ok ? "ok" : "FAIL", up->nerrlab);
}

/*
 * Locals and parameters set after waserror() and read in the handler
 * or after it, as 9front code does everywhere.  At -O2 without
 * tools/sjlj.mjs the handler reads the values from the time of the
 * setjmp.  maybeerror is not inlined, so the error is a real call.
 */
static int stalecount;
static Chan stalechan0;

static __attribute__((noinline)) void
maybeerror(int x)
{
	if(x)
		error("stale?");
	stalecount++;
}

static int
stalelocal(int x)
{
	int v;

	v = 1;
	if(waserror())
		return v;
	v = 2;
	maybeerror(x);
	v = 3;
	poperror();
	return v;
}

/* namec's shape: the Chan the handler must close */
static int
stalechan(int x)
{
	Chan *c;

	c = nil;
	if(waserror()){
		if(c == nil)
			return -1;
		return c->type;
	}
	c = &stalechan0;
	maybeerror(x);
	poperror();
	return 0;
}

static int
staleparam(int x)
{
	if(waserror())
		return x;
	x *= 7;
	maybeerror(x);
	poperror();
	return 0;
}

static void
stalesetit(int *p, int v)
{
	*p = v;
}

static int
staleaddr(int x)
{
	int v;
	Qid q;

	v = 1;
	q.vers = 1;
	if(waserror())
		return v + q.vers;
	stalesetit(&v, 5);
	q.vers = 30;
	maybeerror(x);
	poperror();
	return 0;
}

static int
staleloop(int x)
{
	int i, n;

	n = 0;
	for(i = 0; i < 4; i++){
		if(waserror()){
			n += i;
			continue;
		}
		if(i & 1)
			maybeerror(x);
		poperror();
	}
	return n;
}

static void
teststale(void)
{
	int bad, one;

	one = nfail >= 0;	/* 1, not a constant to the compiler */
	stalechan0.type = 42;
	bad = 0;
	if(stalelocal(one) != 2) bad |= 1<<0;
	if(stalechan(one) != 42) bad |= 1<<1;
	if(staleparam(one) != 7) bad |= 1<<2;
	if(staleaddr(one) != 35) bad |= 1<<3;
	if(staleloop(one) != 4) bad |= 1<<4;
	check(bad == 0, "stale: a handler saw a stale local");
	ST("stale %s: locals and parameters set after waserror, read in the handler (stale cases %#x)\n", bad == 0 ? "ok" : "FAIL", bad);
}

/*
 * (d) sleep/wakeup ping-pong between two kprocs.
 */
enum {
	Npingpong	= 5000,
};

static struct {
	Rendez	r[2];
	int	turn;
	int	count;
	int	done;
} pp;

static int
myturn(void *a)
{
	return pp.turn == (int)(uintptr)a;
}

static void
ponger(void *a)
{
	int i, me;

	me = (int)(uintptr)a;
	for(i = 0; i < Npingpong; i++){
		sleep(&pp.r[me], myturn, a);
		pp.count++;
		pp.turn = !me;
		wakeup(&pp.r[!me]);
	}
	pp.done++;
	wakeup(&donerz);
	pexit("", 1);
}

static void
testpingpong(void)
{
	vlong t0, dt;
	int rate;

	memset(&pp, 0, sizeof pp);
	pp.turn = 0;
	t0 = nsnow();
	kproc("ping", ponger, (void*)0);
	kproc("pong", ponger, (void*)1);
	waitcount(&pp.done, 2, 60000);
	dt = nsnow() - t0;
	check(pp.done == 2 && pp.count == 2*Npingpong, "pingpong: incomplete");
	rate = dt > 0 ? (vlong)pp.count*1000000000LL/dt : 0;
	ST("pingpong %s: %d handoffs in %lld ms, %d handoffs/s\n",
		pp.done == 2 && pp.count == 2*Npingpong ? "ok" : "FAIL",
		pp.count, dt/1000000, rate);
}

/*
 * (e) a kproc exits; its Proc and stack id are reused.
 */
static struct {
	int	n;
	int	stack[2];
} ex;

static void
exiter(void*)
{
	ex.stack[ex.n] = stackid(up);
	ex.n++;
	wakeup(&donerz);
	pexit("", 1);	/* returning would leave it Broken (linkproc) */
}

static void
testexit(void)
{
	ex.n = 0;
	kproc("exit0", exiter, nil);
	waitcount(&ex.n, 1, 1000);
	tsleep(&up->sleep, return0, nil, 20);	/* let the scheduler bury it */
	kproc("exit1", exiter, nil);
	waitcount(&ex.n, 2, 1000);
	tsleep(&up->sleep, return0, nil, 20);
	check(ex.n == 2 && ex.stack[0] == ex.stack[1], "exit: stack id not reused");
	ST("exit %s: stack %d freed, then %d\n", ex.n == 2 && ex.stack[0] == ex.stack[1] ? "ok" : "FAIL",
		ex.stack[0], ex.stack[1]);
}

/*
 * (f) console input through the uart (#t/eia0).
 */
static void
testcons(void)
{
	Chan *c;
	char buf[128];
	int n, m;

	c = namec("#t/eia0", Aopen, ORDWR, 0);
	if(waserror()){
		cclose(c);
		check(0, "cons: error");
		ST("cons FAIL: %s\n", up->errstr);
		return;
	}
	ST("cons: waiting for a line\n");
	n = 0;
	while(n < sizeof buf - 1){
		m = devtab[c->type]->read(c, buf+n, sizeof buf - 1 - n, 0);
		if(m <= 0)
			break;
		n += m;
		if(memchr(buf, '\n', n) != nil)
			break;
	}
	buf[n] = 0;
	if(n > 0 && buf[n-1] == '\n')
		buf[--n] = 0;
	poperror();
	cclose(c);
	ST("cons ok: read '%s'\n", buf);
}

/*
 * print's verbs against the type model: long 32 bits, vlong and
 * pointers 64, all through clang's va_arg.
 */
static void
testfmt(void)
{
	char buf[256], *want;
	long l;
	ulong ul;
	vlong vl;
	uintptr p;
	int ok;

	l = -2;
	ul = 0xdeadbeef;
	vl = -0x123456789aLL;
	p = 0x1234567890abULL;
	snprint(buf, sizeof buf, "%d %ld %lux %lld %llux %p %#p %zd %s %c %ud %hhd|%d",
		-1, l, ul, vl, (uvlong)vl, p, (void*)p, (intptr)-5, "str", 'x', 7u, 300, (int)sizeof(long));
	want = "-1 -2 deadbeef -78187493530 ffffffedcba98766 1234567890ab 0x1234567890ab -5 str x 7 44|4";
	ok = strcmp(buf, want) == 0;
	check(ok, "fmt");
	if(!ok)
		ST("fmt FAIL: got '%s' want '%s'\n", buf, want);
	else
		ST("fmt ok: %s\n", buf);
}

void
selftest(void)
{
	nfail = 0;
	ST("start\n");
	testfmt();
	testsleep();
	testerror();
	teststale();
	testpingpong();
	testexit();
	testcons();
	stackcheck(up);
	ST("done, %d failures\n", nfail);
}
