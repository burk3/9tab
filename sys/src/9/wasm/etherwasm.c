/* SPDX-License-Identifier: MIT */
/*
 * The virtual ethernet (decision 11): one interface, #l0, whose
 * frames the host forwards through an ether port.  Transmit hands
 * each frame to the host; the host queues received frames, raises
 * IRQether, and the interrupt pulls all of them into etheriq.  The
 * MAC address comes from the host.  The port is a hub: everything
 * it delivers is accepted and devether filters.
 */
#include "u.h"
#include "../port/lib.h"
#include "mem.h"
#include "dat.h"
#include "fns.h"
#include "io.h"
#include "../port/error.h"
#include "../port/netif.h"
#include "../port/etherif.h"

HOSTIMPORT(host_ether_mac)	int	host_ether_mac(u32int);
HOSTIMPORT(host_ether_send)	void	host_ether_send(u32int, u32int);
HOSTIMPORT(host_ether_recv)	int	host_ether_recv(u32int, u32int);

typedef struct Ctlr Ctlr;
struct Ctlr
{
	Ether	*edev;
	uvlong	txframes;
	uvlong	rxframes;
	uvlong	rxnobuf;	/* dropped: no Block */
	uvlong	intrs;
};

static Ctlr ctlr0;
static int probed;

static void
transmit(Ether *edev)
{
	Ctlr *c;
	Block *b;

	c = edev->ctlr;
	while((b = qget(edev->oq)) != nil){
		host_ether_send(HOSTPTR(b->rp), BLEN(b));
		c->txframes++;
		freeb(b);
	}
}

/* IRQether, from hostpoll: take every frame the host holds */
void
etherwasmintr(void)
{
	static uchar scratch[ETHERMAXTU];
	Ctlr *c;
	Block *b;
	int n;

	c = &ctlr0;
	if(c->edev == nil)
		return;
	c->intrs++;
	for(;;){
		b = iallocb(ETHERMAXTU);
		if(b == nil){
			if(host_ether_recv(HOSTPTR(scratch), sizeof scratch) <= 0)
				break;
			c->rxnobuf++;
			continue;
		}
		n = host_ether_recv(HOSTPTR(b->wp), ETHERMAXTU);
		if(n <= 0){
			freeb(b);
			break;
		}
		b->wp += n;
		c->rxframes++;
		etheriq(c->edev, b);
	}
}

static void
attach(Ether*)
{
}

static void
shutdown(Ether*)
{
}

static void
promiscuous(void*, int)
{
}

static void
multicast(void*, uchar*, int)
{
}

static char*
ifstat(void *a, char *s, char *e)
{
	Ether *edev;
	Ctlr *c;

	edev = a;
	c = edev->ctlr;
	s = seprint(s, e, "txframes: %llud\n", c->txframes);
	s = seprint(s, e, "rxframes: %llud\n", c->rxframes);
	s = seprint(s, e, "rxnobuf: %llud\n", c->rxnobuf);
	s = seprint(s, e, "intrs: %llud\n", c->intrs);
	return s;
}

static int
reset(Ether *edev)
{
	if(probed)
		return -1;
	probed = 1;
	if(host_ether_mac(HOSTPTR(edev->ea)) == 0){
		print("#l%d: wasm: the host has no ether port; no interface\n", edev->ctlrno);
		return -1;
	}
	ctlr0.edev = edev;
	edev->ctlr = &ctlr0;
	edev->mbps = 1000;
	edev->maxmtu = ETHERMAXTU;
	edev->attach = attach;
	edev->transmit = transmit;
	edev->shutdown = shutdown;
	edev->arg = edev;
	edev->ifstat = ifstat;
	edev->promiscuous = promiscuous;
	edev->multicast = multicast;
	edev->link = 1;
	return 0;
}

void
etherwasmlink(void)
{
	addethercard("wasm", reset);
}
