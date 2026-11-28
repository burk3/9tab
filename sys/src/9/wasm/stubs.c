/* SPDX-License-Identifier: MIT */
/*
 * The swap device, which this kernel does not have, and the kernel
 * profiler hook.
 */
#include "u.h"
#include "../port/lib.h"
#include "mem.h"
#include "dat.h"
#include "fns.h"
#include "../port/error.h"

void	(*kproftimer)(uintptr);
Swapalloc swapalloc;
Image	*swapimage;	/* none */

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
