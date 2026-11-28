/* SPDX-License-Identifier: MIT */
/*
 * Locals across waserror(), for test/sjlj.test.mjs: each case returns
 * what its handler (or the code after it) reads; the test compares it
 * with the value Plan 9 C gives.  Compiled the way the kernel is
 * (tools/cflags.mjs, the tools/sjlj.mjs step); helpers.c is a separate
 * object, so the error in maybeerror is a real call.
 */
typedef long long jmp_buf[4];
typedef struct Label Label;
struct Label
{
	jmp_buf	jb;
};
extern int setjmp(jmp_buf) __attribute__((returns_twice));
extern Label errlab[];
extern int nerrlab;
extern void maybeerror(int);
extern void *mkchan(int);
extern int chanid(void*);
#define waserror()	setjmp(errlab[nerrlab++].jb)
#define poperror()	nerrlab--
#define nil	((void*)0)

/* a local assigned after waserror(), read in the handler: 2 */
int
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

/* namec's shape: the pointer the handler closes: 42 */
int
pointer(int x)
{
	void *c;

	c = nil;
	if(waserror()){
		if(c == nil)
			return -1;
		return chanid(c);
	}
	c = mkchan(42);
	maybeerror(x);
	poperror();
	return 0;
}

/* a parameter assigned after waserror(): 7*x */
int
param(int x)
{
	if(waserror())
		return x;
	x = x*7;
	maybeerror(x);
	poperror();
	return 0;
}

/* the local's address passed to an inlinable function: 5 */
static void
setit(int *p, int v)
{
	*p = v;
}

int
address(int x)
{
	int v;

	v = 1;
	if(waserror())
		return v;
	setit(&v, 5);
	maybeerror(x);
	poperror();
	return 0;
}

/* a struct member and an array element: 30 + 4 */
typedef struct Pair Pair;
struct Pair
{
	int	a;
	int	b;
};

int
aggregate(int x)
{
	Pair p;
	int arr[4];

	p.a = 1;
	arr[2] = 1;
	if(waserror())
		return p.a + arr[2];
	p.a = 30;
	arr[2] = 4;
	maybeerror(x);
	poperror();
	return 0;
}

/* assigned in a loop's header, before waserror() in the text: 2 */
int
loop(int x)
{
	int i;

	for(i = 0; i < 3; i++){
		if(waserror())
			return i;
		if(i == 2)
			maybeerror(x);
		poperror();
	}
	return -1;
}

/* read after the handler, which falls through: -5 */
int
fallthrough(int x)
{
	int n;

	n = 0;
	if(waserror()){
		n = -n;
	}else{
		n = 5;
		maybeerror(x);
		poperror();
	}
	return n;
}

/* changed in the handler, then a retry through a backward goto: 3 */
static int guard;	/* untreated, the handler sees 0 for ever */

int
retry(int x)
{
	int tries;

	tries = 0;
	guard = 0;
again:
	if(waserror()){
		if(++guard > 10)
			return -2;
		if(tries < 3)
			goto again;
		return tries;
	}
	tries++;
	maybeerror(x);
	poperror();
	return -1;
}

/* the cases and the value each must return when x is 1 */
int
check(int x)
{
	int bad;

	bad = 0;
	if(stalelocal(x) != 2) bad |= 1<<0;
	if(pointer(x) != 42) bad |= 1<<1;
	if(param(x) != 7*x) bad |= 1<<2;
	if(address(x) != 5) bad |= 1<<3;
	if(aggregate(x) != 34) bad |= 1<<4;
	if(loop(x) != 2) bad |= 1<<5;
	if(fallthrough(x) != -5) bad |= 1<<6;
	if(retry(x) != 3) bad |= 1<<7;
	if(nerrlab != 0) bad |= 1<<8;
	return bad;
}
