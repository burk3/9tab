/* SPDX-License-Identifier: MIT */
/*
 * One CPU, no kernel preemption, nothing interrupts: tas and
 * cmpswap are plain memory operations and splhi/spllo only track
 * a flag (AGENTS.md decision 5).
 */
#include "u.h"
#include "../port/lib.h"
#include "mem.h"
#include "dat.h"
#include "fns.h"

int
tas(void *a)
{
	ulong *p, v;

	p = a;
	v = *p;
	*p = 0xdeaddead;
	return v;
}

/* libc's, for libmemdraw */
int
_tas(int *a)
{
	return tas(a);
}

int
cmpswap(long *addr, long old, long new)
{
	if(*addr != old)
		return 0;
	*addr = new;
	return 1;
}

void
coherence(void)
{
}

int
splhi(void)
{
	int s;

	s = m->spl;
	m->spl = 1;
	m->splpc = getcallerpc(nil);
	return s;
}

int
spllo(void)
{
	int s;

	s = m->spl;
	m->spl = 0;
	return s;
}

void
splx(int s)
{
	m->spl = s;
}

void
splxpc(int s)
{
	m->spl = s;
}

int
islo(void)
{
	return !m->spl;
}

int
splfhi(void)
{
	return splhi();
}

void
splflo(void)
{
	spllo();
}

/* nanoseconds of host time: the cycle counter */
uvlong
vcycles(void)
{
	return (uvlong)host_now();
}

long
lcycles(void)
{
	return vcycles();
}
