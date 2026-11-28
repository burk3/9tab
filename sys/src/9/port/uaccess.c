/* SPDX-License-Identifier: MIT */
/*
 * The kernel's only way to user memory (AGENTS.md decision 8).
 * With KZERO 0 a user address cannot be told from a kernel one, so no
 * kernel code may dereference one: system calls take user addresses
 * as uintptr and copy through these routines.
 *
 * Each access translates the address in up's own page tables (mmu.c)
 * and, when the page is not mapped for the access, takes the fault a
 * user load or store would (fault(), so demand loading, zero fill,
 * stack and copy-on-write behave as for the program itself); a bad
 * address gets the treatment of validaddr.  A kernel pointer obtained
 * this way stays valid only within its page and until the next sleep.
 */
#include	"u.h"
#include	"../port/lib.h"
#include	"mem.h"
#include	"dat.h"
#include	"fns.h"
#include	"../port/error.h"

_Noreturn static void
badaddr(uintptr addr, usize len)
{
	if(up->kp)	/* segmentioproc on another process's segment */
		error(Ebadarg);
	pprint("suicide: invalid address %#p/%llud in sys call pc=%#p\n", addr, (uvlong)len, userpc());
	postnote(up, 1, "sys: bad address in syscall", NDebug);
	error(Ebadarg);
}

static void
checkrange(uintptr addr, usize len)
{
	if(up == nil)
		panic("user access without a process: %#p", addr);
	if(addr >= USTKTOP || len > USTKTOP - addr)
		badaddr(addr, len);
}

/*
 * The kernel address of user byte addr, mapped for reading (or
 * writing), faulting it in as the program would.  Valid within
 * addr's page until the next sleep.
 */
void*
uaddr(uintptr addr, int write)
{
	void *k;
	int i;

	checkrange(addr, 1);
	for(i = 0; i < 100; i++){
		if((k = mmuuseraddr(addr, write)) != nil)
			return k;
		/* pc -1: never the exec check of fault() */
		if(fault(addr, (uintptr)-1, !write) < 0)
			badaddr(addr, 1);
	}
	panic("uaddr: %#p never mapped", addr);
}

/*
 * The kernel address of n bytes at user addr, all within one page.
 */
void*
uaddrn(uintptr addr, usize n, int write)
{
	if(n == 0 || (addr & (BY2PG-1)) + n > BY2PG)
		badaddr(addr, n);
	checkrange(addr, n);
	return uaddr(addr, write);
}

void
copyin(void *dst, uintptr src, usize n)
{
	usize m;
	uchar *d;

	checkrange(src, n);
	d = dst;
	while(n > 0){
		m = BY2PG - (src & (BY2PG-1));
		if(m > n)
			m = n;
		memmove(d, uaddr(src, 0), m);
		d += m;
		src += m;
		n -= m;
	}
}

void
copyout(uintptr dst, void *src, usize n)
{
	usize m;
	uchar *s;

	checkrange(dst, n);
	s = src;
	while(n > 0){
		m = BY2PG - (dst & (BY2PG-1));
		if(m > n)
			m = n;
		memmove(uaddr(dst, 1), s, m);
		s += m;
		dst += m;
		n -= m;
	}
}

void
uzero(uintptr dst, usize n)
{
	usize m;

	checkrange(dst, n);
	while(n > 0){
		m = BY2PG - (dst & (BY2PG-1));
		if(m > n)
			m = n;
		memset(uaddr(dst, 1), 0, m);
		dst += m;
		n -= m;
	}
}

uintptr
uptrin(uintptr addr)
{
	uintptr v;

	copyin(&v, addr, sizeof v);
	return v;
}

void
uptrout(uintptr addr, uintptr v)
{
	copyout(addr, &v, sizeof v);
}

/*
 * The length of the NUL-terminated user string at addr, at most
 * max; -1 if no NUL within max bytes.
 */
long
ustrlen(uintptr addr, ulong max)
{
	uchar *k, *e;
	ulong n, m;

	n = 0;
	while(n < max){
		checkrange(addr, 1);
		m = BY2PG - (addr & (BY2PG-1));
		if(m > max - n)
			m = max - n;
		k = uaddr(addr, 0);
		e = memchr(k, 0, m);
		if(e != nil)
			return n + (e - k);
		n += m;
		addr += m;
	}
	return -1;
}

/*
 * A malloc'd copy of the user string at addr, of at most max
 * bytes before its NUL (error Etoolong otherwise).
 */
char*
ustrdup(uintptr addr, ulong max)
{
	long n;
	char *s;

	n = ustrlen(addr, max);
	if(n < 0)
		error(Etoolong);
	s = smalloc(n+1);
	if(waserror()){
		free(s);
		nexterror();
	}
	copyin(s, addr, n);
	s[n] = 0;
	poperror();
	return s;
}

/*
 * Memory for the current system call: freed when it returns (or
 * the process exits in it), so error paths need not free it.
 */
typedef struct Systmp Systmp;
struct Systmp
{
	Systmp	*next;
	uvlong	data[];
};

void*
systmp(usize n)
{
	Systmp *t;

	t = smalloc(sizeof(Systmp) + n);
	t->next = up->systmp;
	up->systmp = t;
	return t->data;
}

void
systmpfree(Proc *p)
{
	Systmp *t, *next;

	for(t = p->systmp; t != nil; t = next){
		next = t->next;
		free(t);
	}
	p->systmp = nil;
}

/*
 * A system call's string argument (a file name, a status): a kernel
 * copy valid until the system call returns.
 */
char*
ustring(uintptr addr)
{
	long n;
	char *s;

	n = ustrlen(addr, 1<<16);
	if(n < 0)
		error(Etoolong);
	s = systmp(n+1);
	copyin(s, addr, n);
	s[n] = 0;
	return s;
}
