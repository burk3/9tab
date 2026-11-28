/* SPDX-License-Identifier: MIT */
/*
 * The host console as a uart: output goes to host_log, input is
 * taken with host_cons_read when the host raises IRQ bit 0.
 */
#include "u.h"
#include "../port/lib.h"
#include "../port/error.h"
#include "mem.h"
#include "dat.h"
#include "fns.h"
#include "io.h"

extern PhysUart wasmphysuart;

static Uart wasmuart = {
	.name	= "uart0",
	.freq	= 0,
	.baud	= 115200,
	.bits	= 8,
	.stop	= 1,
	.parity	= 'n',
	.phys	= &wasmphysuart,
};

static Uart*
pnp(void)
{
	return &wasmuart;
}

/*
 * Set when proc 0 enters user mode: from then on console input stays in
 * the host's queue until someone has the uart open (#t/eia0, kbdfs), so
 * input typed or piped before the console is up is not lost to the
 * kernel's own console queue, which nobody reads.  Before that (the
 * self-tests) it goes to the console as it always did.
 */
int uartwasmhold;

/* IRQcons: drain the host's console input */
void
uartwasmintr(void)
{
	uchar buf[256];
	int i, n;

	if(uartwasmhold && !wasmuart.enabled)
		return;
	while((n = host_cons_read(HOSTPTR(buf), sizeof buf)) > 0){
		if(!wasmuart.enabled && !wasmuart.console)
			continue;
		for(i = 0; i < n; i++)
			uartrecv(&wasmuart, buf[i]);
	}
}

/* someone opened the uart: take what the host held meanwhile */
static void
enable(Uart*, int)
{
	hostirqs |= IRQcons;
}

static void
disable(Uart*)
{
}

static void
kick(Uart *uart)
{
	int n;

	for(;;){
		if(uart->op >= uart->oe && uartstageoutput(uart) == 0)
			break;
		n = uart->oe - uart->op;
		host_log(HOSTPTR(uart->op), n);
		uart->op += n;
	}
}

static void
dobreak(Uart*, int)
{
}

static int
baud(Uart *uart, int n)
{
	if(n <= 0)
		return -1;
	uart->baud = n;
	return 0;
}

static int
bits(Uart *uart, int n)
{
	if(n < 5 || n > 8)
		return -1;
	uart->bits = n;
	return 0;
}

static int
stop(Uart *uart, int n)
{
	if(n != 1 && n != 2)
		return -1;
	uart->stop = n;
	return 0;
}

static int
parity(Uart *uart, int n)
{
	switch(n){
	case 'n':
	case 'e':
	case 'o':
		uart->parity = n;
		return 0;
	}
	return -1;
}

static void
donothing(Uart*, int)
{
}

static void
putc(Uart*, int c)
{
	uchar b;

	b = c;
	host_log(HOSTPTR(&b), 1);
}

static int
getc(Uart*)
{
	uchar b;

	while(host_cons_read(HOSTPTR(&b), 1) != 1)
		host_idle(10);
	return b;
}

void
uartconsinit(void)
{
	consuart = &wasmuart;
	consuart->console = 1;
	uartctl(consuart, "l8 pn s1");
}

PhysUart wasmphysuart = {
	.name		= "wasm",
	.pnp		= pnp,
	.enable		= enable,
	.disable	= disable,
	.kick		= kick,
	.dobreak	= dobreak,
	.baud		= baud,
	.bits		= bits,
	.stop		= stop,
	.parity		= parity,
	.modemctl	= donothing,
	.rts		= donothing,
	.dtr		= donothing,
	.fifo		= donothing,
	.getc		= getc,
	.putc		= putc,
};
