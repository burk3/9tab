/* SPDX-License-Identifier: MIT */
/*
 * The host owns the clock (decision 9).  fastticks are host_now
 * nanoseconds; timerset records the next deadline, and clockpoll,
 * called at idle and wherever the scheduler runs (nothing
 * preempts), runs timerintr once it has passed.
 */
#include "u.h"
#include "../port/lib.h"
#include "mem.h"
#include "dat.h"
#include "fns.h"
#include "io.h"
#include "ureg.h"

enum {
	Freq	= 1000000000,	/* fastticks are nanoseconds */
};

static uvlong deadline;		/* next timerintr, fastticks; 0 none */
static Ureg clockureg;

void
clockinit(void)
{
	m->cyclefreq = Freq;
	deadline = 0;
}

void
clockshutdown(void)
{
	deadline = 0;
}

void
timerset(uvlong next)
{
	deadline = next;
}

uvlong
fastticks(uvlong *hz)
{
	if(hz != nil)
		*hz = Freq;
	return (uvlong)host_now();
}

ulong
perfticks(void)
{
	return fastticks(nil);
}

ulong
µs(void)
{
	return fastticks(nil) / 1000;
}

void
microdelay(int n)
{
	uvlong end;

	end = fastticks(nil) + (uvlong)n*1000;
	while(fastticks(nil) < end)
		;
}

void
delay(int n)
{
	while(--n >= 0)
		microdelay(1000);
}

/*
 * Run expired timers.  Not reentrant: a timer function that
 * reaches the scheduler must not run timers again underneath.
 */
void
clockpoll1(Ureg *ureg)
{
	int s;

	if(m->inclock || deadline == 0 || fastticks(nil) < deadline)
		return;
	s = splhi();
	m->inclock = 1;
	m->intr++;
	timerintr(ureg, 0);
	/*
	 * timerintr calls hzclock once however many periods passed;
	 * the host's timers are coarse (15.6 ms on Windows), so keep
	 * m->ticks (NOW, TK2MS, seconds) on real time.
	 */
	if((long)(fastticks(nil)/(Freq/HZ) + 1 - m->ticks) > 0)
		m->ticks = fastticks(nil)/(Freq/HZ) + 1;
	m->inclock = 0;
	splx(s);
}

/* from the kernel (scheduler, idle): not a user context */
void
clockpoll(void)
{
	clockureg.psr = 5;	/* EL1h */
	clockpoll1(&clockureg);
}

/*
 * The idle loop (runproc): wait for an interrupt or the next
 * timer, then take both.
 */
void
idlehands(void)
{
	uvlong now;
	double ms;

	if(hostirqs == 0){
		now = fastticks(nil);
		if(deadline == 0)
			ms = -1;
		else if(deadline <= now)
			ms = 0;
		else
			ms = (double)(deadline - now) / 1e6;
		if(ms != 0){
			host_idle(ms);
			slicewake();
		}
	}
	hostpoll();
	clockpoll();
}
