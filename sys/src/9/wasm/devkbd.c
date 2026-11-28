/* SPDX-License-Identifier: MIT */
/*
 * The keyboard of a node with a screen, #b, as pc/devkbd.c: the host
 * queues PS/2 set 1 scancodes (a physical keyboard) and raises
 * IRQinput; kbdfs reads them from scancode, as on a 9front PC.
 * Text that does not come as keys (a phone's soft keyboard) is
 * queued by the host as UTF-8 and read from kbdtext, which bootrc
 * copies into kbdfs's kbdin: kbdfs(8) takes a string written there
 * as typed runes.  Without a screen there is no #b.
 */
#include "u.h"
#include "../port/lib.h"
#include "mem.h"
#include "dat.h"
#include "fns.h"
#include "io.h"
#include "../port/error.h"

HOSTIMPORT(host_kbd_read)	int	host_kbd_read(u32int, u32int);
HOSTIMPORT(host_kbd_text)	int	host_kbd_text(u32int, u32int);

enum {
	Qdir,
	Qscancode,
	Qleds,
	Qkbdtext,
};

static Dirtab kbdtab[] = {
	".",		{Qdir, 0, QTDIR},	0,	0555,
	"scancode",	{Qscancode, 0},		0,	0440,
	"leds",		{Qleds, 0},		0,	0220,
	"kbdtext",	{Qkbdtext, 0},		0,	0440,
};

typedef struct Kq Kq;
struct Kq {
	Ref	Ref;
	Queue	*q;
};

static Kq kbd;		/* scancodes */
static Kq text;		/* runes, UTF-8 */

/* IRQinput: take the host's scancodes and text */
void
kbdwasmintr(void)
{
	uchar buf[256];
	int n;

	if(kbd.q == nil)
		return;
	while((n = host_kbd_read(HOSTPTR(buf), sizeof buf)) > 0)
		qproduce(kbd.q, buf, n);
	while((n = host_kbd_text(HOSTPTR(buf), sizeof buf)) > 0)
		qproduce(text.q, buf, n);
}

static void
kbdreset(void)
{
	kbd.q = qopen(4*1024, Qcoalesce, 0, 0);
	text.q = qopen(64*1024, Qcoalesce, 0, 0);
	if(kbd.q == nil || text.q == nil)
		panic("kbdreset");
	qnoblock(kbd.q, 1);
	qnoblock(text.q, 1);
}

static Chan*
kbdattach(char *spec)
{
	if(!conf.monitor)
		error(Enodev);
	return devattach('b', spec);
}

static Walkqid*
kbdwalk(Chan *c, Chan *nc, char **name, int nname)
{
	return devwalk(c, nc, name, nname, kbdtab, nelem(kbdtab), devgen);
}

static int
kbdstat(Chan *c, uchar *dp, int n)
{
	return devstat(c, dp, n, kbdtab, nelem(kbdtab), devgen);
}

static Kq*
kbdq(Chan *c)
{
	switch((ulong)c->qid.path){
	case Qscancode:
		return &kbd;
	case Qkbdtext:
		return &text;
	}
	return nil;
}

static Chan*
kbdopen(Chan *c, int omode)
{
	Kq *k;

	if(!iseve())
		error(Eperm);
	if((k = kbdq(c)) != nil){
		if(waserror()){
			decref(&k->Ref);
			nexterror();
		}
		if(incref(&k->Ref) != 1)
			error(Einuse);
		c = devopen(c, omode, kbdtab, nelem(kbdtab), devgen);
		poperror();
		return c;
	}
	return devopen(c, omode, kbdtab, nelem(kbdtab), devgen);
}

static void
kbdclose(Chan *c)
{
	Kq *k;

	if((c->flag & COPEN) && (k = kbdq(c)) != nil)
		decref(&k->Ref);
}

static long
kbdread(Chan *c, void *a, long n, vlong)
{
	Kq *k;

	if((k = kbdq(c)) != nil)
		return qread(k->q, a, n);
	if(c->qid.path == Qdir)
		return devdirread(c, a, n, kbdtab, nelem(kbdtab), devgen);
	error(Egreg);
}

/* leds: there are none */
static long
kbdwrite(Chan *c, void*, long n, vlong)
{
	if(c->qid.path != Qleds)
		error(Egreg);
	return n;
}

Dev kbddevtab = {
	'b',
	"kbd",

	kbdreset,
	devinit,
	devshutdown,
	kbdattach,
	kbdwalk,
	kbdstat,
	kbdopen,
	devcreate,
	kbdclose,
	kbdread,
	devbread,
	kbdwrite,
	devbwrite,
	devremove,
	devwstat,
};
