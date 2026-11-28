/* SPDX-License-Identifier: MIT */
/*
 * Architecture pieces that belong to the user-mode milestone
 * (trap.c, mmu.c, fpu: kwemu, syscalls, faults, notes) and to the
 * swap device, which this kernel does not have.  Those that the
 * kernel reaches without user processes do nothing; the others
 * panic saying what is missing.
 */
#include "u.h"
#include "../port/lib.h"
#include "mem.h"
#include "dat.h"
#include "fns.h"
#include "ureg.h"
#include "../port/error.h"

#define	NOTYET(s)	panic("%s: user mode is not built yet", s)

void	(*kproftimer)(uintptr);
Swapalloc swapalloc;

/* trap.c */
void
trapinit(void)
{
}

int
userureg(Ureg*)
{
	return 0;	/* nothing runs in user mode yet */
}

void
evenaddr(uintptr addr)
{
	if(addr & 3){
		postnote(up, 1, "sys: odd address", NDebug);
		error(Ebadarg);
	}
}

void
setkernur(Ureg *ureg, Proc *p)
{
	memset(ureg, 0, sizeof(*ureg));
	ureg->pc = 0;
	ureg->sp = (uintptr)p;
}

void
setregisters(Ureg*, char*, char*, int)
{
	NOTYET("setregisters");
}

void
setupwatchpts(Proc*, Watchpt*, int n)
{
	if(n > 0)
		error("no watchpoints");
}

uintptr
userpc(void)
{
	if(up->dbgreg == nil)
		return 0;
	return up->dbgreg->pc;
}

uintptr
dbgpc(Proc *p)
{
	Ureg *ur;

	ur = p->dbgreg;
	if(ur == nil)
		return 0;
	return ur->pc;
}

void
callwithureg(void (*fn)(Ureg*))
{
	Ureg ureg;

	memset(&ureg, 0, sizeof ureg);
	(*fn)(&ureg);
}

void
dumpstack(void)
{
	iprint("dumpstack: no stack walk on wasm; see the host's trap trace\n");
}

void
dumpregs(Ureg*)
{
}

void
touser(uintptr)
{
	NOTYET("touser");
}

void
procfork(Proc*)
{
}

void
procsetup(Proc*)
{
}

void
procsave(Proc*)
{
}

void
procrestore(Proc*)
{
}

FPsave*
notefpsave(Proc*)
{
	return nil;
}

/* mmu.c */
void
mmuswitch(Proc*, int)
{
}

void
mmurelease(Proc*)
{
}

void
putmmu(uintptr, uintptr, Page*)
{
	NOTYET("putmmu");
}

/* swap: no swap device */
void
kickpager(void)
{
}

void
putswap(Page*)
{
	panic("putswap: no swap");
}

void
dupswap(Page*)
{
	panic("dupswap: no swap");
}

int
swapcount(uintptr)
{
	return 0;
}

int
swapfull(void)
{
	return 1;
}

void
pagersummary(void)
{
}

void
setswapchan(Chan*)
{
	error("no swap device");
}
