/* SPDX-License-Identifier: MIT */
/*
 * The keyboard of a node with a screen, #b, as pc/devkbd.c: the host
 * queues PS/2 set 1 scancodes (keys that type no character, and every
 * key with keys=raw) and raises IRQinput; kbdfs reads them from
 * scancode, as on a 9front PC.  Characters (the browser's layout
 * decides them, a phone's keyboard, a paste) come from the host as
 * UTF-8 text and are read from kbdtext as kbd(3) messages, an `r' and
 * an `R' (press and release) for each rune, which bootrc copies into
 * kbdfs's kbdin.  Without a screen there is no #b.
 *
 * Scancodes and text are one stream, in the host's order.  Both
 * readers end in kbdfs's keychan (scanproc's kbdputsc, kbdin's r
 * messages), so a batch of one kind is handed out only when the
 * reader of the batch before it has come back for more, that is,
 * once that batch is in keychan: a rune typed before Return is
 * never overtaken by it.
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

enum {
	Ksc,		/* stream kinds: scancodes */
	Ktext,		/* UTF-8 text */
	Nring	= 16*1024,
	Stuckms	= 2000,	/* a reader that has not come back for this long is not waited for */
};

static Dirtab kbdtab[] = {
	".",		{Qdir, 0, QTDIR},	0,	0555,
	"scancode",	{Qscancode, 0},		0,	0440,
	"leds",		{Qleds, 0},		0,	0220,
	"kbdtext",	{Qkbdtext, 0},		0,	0440,
};

static struct {
	Lock	Lock;
	Rendez	r[2];		/* a reader of each kind sleeps on its own */
	uchar	c[Nring];	/* bytes */
	uchar	k[Nring];	/* their kinds */
	ulong	ri;
	ulong	wi;
	int	out;		/* kind of the batch handed out last, until its reader is back; -1 none */
	ulong	outms;
	Ref	open[2];	/* readers of scancode, kbdtext */
} kb = { .out = -1 };

static void
wakeall(void)
{
	wakeup(&kb.r[Ksc]);
	wakeup(&kb.r[Ktext]);
}

static void
put(uchar *p, int n, int kind)
{
	int i;

	ilock(&kb.Lock);
	/* nobody reads this kind (yet): drop it rather than block the other */
	if(kb.open[kind].ref == 0 || Nring - (kb.wi - kb.ri) < n){
		iunlock(&kb.Lock);
		return;
	}
	for(i = 0; i < n; i++){
		kb.c[kb.wi % Nring] = p[i];
		kb.k[kb.wi % Nring] = kind;
		kb.wi++;
	}
	iunlock(&kb.Lock);
}

/* IRQinput: take the host's scancodes and text, in its order */
void
kbdwasmintr(void)
{
	uchar buf[256];
	int n, any;

	do {
		any = 0;
		while((n = host_kbd_read(HOSTPTR(buf), sizeof buf)) > 0){
			put(buf, n, Ksc);
			any = 1;
		}
		while((n = host_kbd_text(HOSTPTR(buf), sizeof buf)) > 0){
			put(buf, n, Ktext);
			any = 1;
		}
	} while(any);
	wakeall();
}

/* drop what nobody reads any more from the head of the stream; kb.Lock held */
static void
skipdead(void)
{
	while(kb.ri != kb.wi && kb.open[kb.k[kb.ri % Nring]].ref == 0)
		kb.ri++;
}

static int
kready(void *a)
{
	int k;

	k = *(int*)a;
	return kb.ri != kb.wi && kb.k[kb.ri % Nring] == k
		&& (kb.out < 0 || kb.out == k || TK2MS(m->ticks) - kb.outms > Stuckms);
}

/* the next batch of kind k: scancodes as they are, text as r and R messages */
static long
kread(int k, uchar *a, long n)
{
	uchar u[UTFmax];
	long o;
	int i, l;

	if(k == Ktext && n < 2*(UTFmax+2))
		error(Eshort);
	ilock(&kb.Lock);
	if(kb.out == k)
		kb.out = -1;	/* this reader's last batch is in kbdfs */
	iunlock(&kb.Lock);
	wakeall();
	for(;;){
		/* a timeout: kready() also turns true when the other reader is stuck */
		tsleep(&kb.r[k], kready, &k, 100);
		ilock(&kb.Lock);
		skipdead();
		if(kready(&k))
			break;
		iunlock(&kb.Lock);
	}
	o = 0;
	while(kb.ri != kb.wi && kb.k[kb.ri % Nring] == k){
		if(k == Ksc){
			if(o >= n)
				break;
			a[o++] = kb.c[kb.ri++ % Nring];
			continue;
		}
		/* one rune: the host gives whole ones */
		l = 0;
		do
			u[l] = kb.c[(kb.ri + l) % Nring];
		while(++l < UTFmax && kb.ri + l != kb.wi && kb.k[(kb.ri + l) % Nring] == Ktext
			&& (kb.c[(kb.ri + l) % Nring] & 0xC0) == 0x80);
		if(o + 2*(l+2) > n)
			break;
		for(i = 0; i < 2; i++){
			a[o++] = i == 0? 'r': 'R';
			memmove(a+o, u, l);
			o += l;
			a[o++] = 0;
		}
		kb.ri += l;
	}
	if(o > 0){
		kb.out = k;
		kb.outms = TK2MS(m->ticks);
	}
	iunlock(&kb.Lock);
	wakeall();
	return o;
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

static int
kbdkind(Chan *c)
{
	switch((ulong)c->qid.path){
	case Qscancode:
		return Ksc;
	case Qkbdtext:
		return Ktext;
	}
	return -1;
}

static Chan*
kbdopen(Chan *c, int omode)
{
	int k;

	if(!iseve())
		error(Eperm);
	if((k = kbdkind(c)) >= 0){
		if(waserror()){
			decref(&kb.open[k]);
			nexterror();
		}
		if(incref(&kb.open[k]) != 1)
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
	int k;

	if((c->flag & COPEN) && (k = kbdkind(c)) >= 0){
		decref(&kb.open[k]);
		/* its stream goes with it: drop what is left of that kind */
		ilock(&kb.Lock);
		if(kb.out == k)
			kb.out = -1;
		while(kb.ri != kb.wi && kb.k[kb.ri % Nring] == k)
			kb.ri++;
		iunlock(&kb.Lock);
		wakeall();
	}
}

static long
kbdread(Chan *c, void *a, long n, vlong)
{
	int k;

	if((k = kbdkind(c)) >= 0)
		return kread(k, a, n);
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

	devreset,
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
