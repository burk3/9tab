/* SPDX-License-Identifier: MIT */
/*
 * The host side of the machine: the IRQ word, its dispatch, halting.
 */
#include "u.h"
#include "../port/lib.h"
#include "mem.h"
#include "dat.h"
#include "fns.h"

/* Devices raise interrupts by setting bits here (decision 9). */
u32int hostirqs;

__attribute__((export_name("hostirq"))) u32int
hostirq(void)
{
	return HOSTPTR(&hostirqs);
}

/*
 * Take pending interrupts: at idle, slice ends and in sched.
 * Bits without a handler are cleared and ignored.
 */
void
hostpoll(void)
{
	u32int b;
	int s;

	if((b = hostirqs) == 0)
		return;
	hostirqs = 0;
	s = splhi();
	m->intr++;
	if(b & IRQcons)
		uartwasmintr();
	if(b & IRQhost9p)
		host9pintr();
	if(b & IRQether)
		etherwasmintr();
	if(b & IRQinput){
		screenmouseintr();
		kbdwasmintr();
	}
	splx(s);
}

/* the panic message: the host stops the instance at its next suspension */
void
hostpanic(char *s)
{
	host_panic(HOSTPTR(s), strlen(s));
}

/* hwrandbuf (port/random.c) */
void
hostrandom(void *p, ulong n)
{
	host_random(HOSTPTR(p), n);
}

void
hostprint(char *s, int n)
{
	host_log(HOSTPTR(s), n);
}

/*
 * exit: the machine resets, as a 9front machine does (rebootcmd's
 * exit(0) for /dev/reboot, reboot()'s exit(2), panic's exit(1) after
 * host_panic): the host sees a reboot request.  halt: power off
 * (#Z/pmctl).  The host stops the instance at its next suspension;
 * park there.
 */
_Noreturn void
exit(int)
{
	splhi();
	host_exit(2);
	for(;;)
		host_idle(-1);
}

_Noreturn void
halt(void)
{
	splhi();
	host_exit(0);
	for(;;)
		host_idle(-1);
}

/* libc's %r (fmt/errfmt.c) */
void
rerrstr(char *buf, uint nbuf)
{
	if(up == nil){
		utfecpy(buf, buf+nbuf, "no error");
		return;
	}
	utfecpy(buf, buf+nbuf, up->errstr);
}

/*
 * Wasm has no readable return address.  Debugging fields
 * (Lock.pc, qpc, malloc tags) hold 0.
 */
uintptr
getcallerpc(void*)
{
	return 0;
}
