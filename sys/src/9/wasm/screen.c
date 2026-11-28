/* SPDX-License-Identifier: MIT */
/*
 * The screen, when the host supplies one (boot({ screen })): a
 * framebuffer in kernel memory in XBGR32, whose bytes are R, G, B, x,
 * the order of a canvas's pixels, so the host copies the rectangles
 * flushmemscreen reports without converting them.  The host chooses
 * the size.  Kernel text is drawn on it, as on a 9front terminal,
 * until someone attaches #i (rio); from then on it goes only to the
 * uart.  The cursor is the host's: setcursor hands it the image and
 * nothing is drawn here.  The mouse comes from the host as absolute
 * positions (IRQinput).  Modelled on bcm/screen.c and pc/vga.c.
 */
#include "u.h"
#include "../port/lib.h"
#include "mem.h"
#include "dat.h"
#include "fns.h"
#include "../port/error.h"

#define	Image	IMAGE
#include <draw.h>
#include <memdraw.h>
#include <cursor.h>
#include "screen.h"

HOSTIMPORT(host_screen_size)	int	host_screen_size(u32int);
HOSTIMPORT(host_screen_init)	void	host_screen_init(u32int, int, int, int);
HOSTIMPORT(host_screen_flush)	void	host_screen_flush(int, int, int, int);
HOSTIMPORT(host_cursor)	void	host_cursor(u32int);
HOSTIMPORT(host_mouse_read)	int	host_mouse_read(u32int);

enum {
	Tabstop	= 4,
	Scroll	= 8,
	Minsize	= 64,
	Maxsize	= 4096,
};

Memimage *gscreen;

static Memdata xgdata;
static Memimage *conscol;
static Memimage *back;
static Memsubfont *memdefont;

static Lock screenlock;
static Point curpos;
static int h, w;
static Rectangle window;
static int attached;		/* #i has a client: kernel text no longer drawn */

static void myscreenputs(char *s, int n);
static void screenputc(char *buf, Rectangle *flushr);
static void screenwin(void);

static Memimage*
mkcolor(ulong color)
{
	Memimage *i;

	if(i = allocmemimage(Rect(0,0,1,1), gscreen->chan)){
		i->flags |= Frepl;
		i->clipr = gscreen->r;
		memfillcolor(i, color);
	}
	return i;
}

/* whether the host has a screen for this node */
int
screenpresent(void)
{
	u32int wh[2];

	return host_screen_size(HOSTPTR(wh)) != 0;
}

void
screeninit(void)
{
	u32int wh[2];
	int wid, ht;
	uchar *fb;

	if(host_screen_size(HOSTPTR(wh)) == 0)
		return;
	wid = wh[0];
	ht = wh[1];
	if(wid < Minsize || ht < Minsize || wid > Maxsize || ht > Maxsize){
		print("screen: the host's %dx%d screen is not usable\n", wid, ht);
		return;
	}
	fb = xalloc(wid*ht*4);
	if(fb == nil){
		print("screen: no memory for a %dx%d framebuffer\n", wid, ht);
		return;
	}
	if(memimageinit() < 0)
		panic("screeninit: memimageinit");
	xgdata.bdata = fb;
	xgdata.ref = 1;
	gscreen = allocmemimaged(Rect(0, 0, wid, ht), XBGR32, &xgdata);
	if(gscreen == nil)
		panic("screeninit: allocmemimaged: %r");
	host_screen_init(HOSTPTR(fb), wid, ht, gscreen->width*sizeof(ulong));
	conf.monitor = 1;

	memdefont = getmemdefont();
	back = memwhite;
	conscol = memblack;
	screenwin();
	myscreenputs(kmesg.buf, kmesg.n);
	screenputs = myscreenputs;
}

void
flushmemscreen(Rectangle r)
{
	if(gscreen == nil || !rectclip(&r, gscreen->r))
		return;
	host_screen_flush(r.min.x, r.min.y, r.max.x, r.max.y);
}

Memdata*
attachscreen(Rectangle *r, ulong *chan, int* d, int *width, int *softscreen)
{
	if(gscreen == nil)
		return nil;
	attached = 1;
	*r = gscreen->r;
	*d = gscreen->depth;
	*chan = gscreen->chan;
	*width = gscreen->width;
	*softscreen = 1;	/* devdraw reports what it changed: flushmemscreen */
	gscreen->data->ref++;
	return gscreen->data;
}

/* the cursor is the host's (the page's CSS cursor): give it the image */
void
setcursor(Cursor *c)
{
	host_cursor(HOSTPTR(c));
}

void
cursoron(void)
{
}

void
cursoroff(void)
{
}

int
hwdraw(Memdrawparam*)
{
	return 0;
}

void
getcolor(ulong, ulong *pr, ulong *pg, ulong *pb)
{
	*pr = *pg = *pb = 0;
}

int
setcolor(ulong, ulong, ulong, ulong)
{
	return 0;
}

void
blankscreen(int)
{
}

/* from devmouse: the mouse is absolute, so acceleration and resolution do not matter */
enum
{
	CMaccelerated,
	CMlinear,
	CMres,
};

static Cmdtab mousectlmsg[] =
{
	CMaccelerated,	"accelerated",	0,
	CMlinear,	"linear",	1,
	CMres,		"res",		0,
};

void
mousectl(Cmdbuf *cb)
{
	Cmdtab *ct;

	ct = lookupcmd(cb, mousectlmsg, nelem(mousectlmsg));
	switch(ct->index){
	case CMaccelerated:
		mouseaccelerate(cb->nf == 1? 1: atoi(cb->f[1]));
		break;
	case CMlinear:
		mouseaccelerate(0);
		break;
	case CMres:
		break;
	}
}

/* IRQinput: the host's queued mouse events (x, y, buttons) */
void
screenmouseintr(void)
{
	s32int ev[3];

	while(host_mouse_read(HOSTPTR(ev)) > 0)
		absmousetrack(ev[0], ev[1], ev[2], TK2MS(MACHP(0)->ticks));
}

/*
 * Kernel text on the screen, as pc/vga.c draws it: a console
 * window, until #i has a client.
 */
static void
screenwin(void)
{
	Memimage *i;
	Rectangle r;
	Point p;

	h = memdefont->height;
	w = memdefont->info[' '].width;
	r = gscreen->r;

	if(i = mkcolor(0x0D686BFF)){
		memimagedraw(gscreen, r, i, ZP, nil, ZP, S);
		freememimage(i);
	}

	window = insetrect(r, Dx(r) > 320? 20: 4);
	memimagedraw(gscreen, window, conscol, ZP, memopaque, ZP, S);
	window = insetrect(window, 4);
	memimagedraw(gscreen, window, back, ZP, memopaque, ZP, S);

	if(i = mkcolor(0xAAAAAAFF)){
		memimagedraw(gscreen, Rect(window.min.x, window.min.y,
			window.max.x, window.min.y+h+5+6), i, ZP, nil, ZP, S);
		freememimage(i);

		window = insetrect(window, 5);
		p = addpt(window.min, Pt(10, 0));
		memimagestring(gscreen, p, memblack, ZP, memdefont, " Plan 9 Console ");
		window.min.y += h+6;
	} else
		window = insetrect(window, 5);

	window.max.y = window.min.y+(Dy(window)/h)*h;
	curpos = window.min;

	flushmemscreen(r);
}

static void
myscreenputs(char *s, int n)
{
	static char rb[UTFmax+1];
	static int nrb;
	char *e;
	Rectangle flushr;

	if(attached)
		return;
	/* one CPU, no preemption: a held lock is never released */
	if(!canlock(&screenlock))
		return;
	flushr = Rect(10000, 10000, -10000, -10000);
	e = s + n;
	while(s < e){
		rb[nrb++] = *s++;
		if(nrb >= UTFmax || fullrune(rb, nrb)){
			rb[nrb] = 0;
			screenputc(rb, &flushr);
			nrb = 0;
		}
	}
	flushmemscreen(flushr);
	unlock(&screenlock);
}

static void
scroll(Rectangle *flushr)
{
	int o;
	Point p;
	Rectangle r;

	o = Scroll*h;
	if(o > Dy(window))
		o = Dy(window);
	r = Rpt(window.min, Pt(window.max.x, window.max.y-o));
	p = Pt(window.min.x, window.min.y+o);
	memimagedraw(gscreen, r, gscreen, p, nil, p, S);
	r = Rpt(Pt(window.min.x, window.max.y-o), window.max);
	memimagedraw(gscreen, r, back, ZP, nil, ZP, S);
	combinerect(flushr, window);
	curpos.y -= o;
}

static void
screenputc(char *buf, Rectangle *flushr)
{
	int wd;
	uint pos;
	Point p;
	Rectangle r;
	static int *xp;
	static int xbuf[256];

	if(xp < xbuf || xp >= &xbuf[nelem(xbuf)])
		xp = xbuf;

	switch(buf[0]){
	case '\n':
		if(curpos.y+h >= window.max.y)
			scroll(flushr);
		curpos.y += h;
		screenputc("\r", flushr);
		break;
	case '\r':
		xp = xbuf;
		curpos.x = window.min.x;
		break;
	case '\t':
		if(curpos.x >= window.max.x-Tabstop*w)
			screenputc("\n", flushr);
		pos = (curpos.x-window.min.x)/w;
		pos = Tabstop-pos%Tabstop;
		*xp++ = curpos.x;
		r = Rect(curpos.x, curpos.y, curpos.x+pos*w, curpos.y+h);
		memimagedraw(gscreen, r, back, ZP, nil, ZP, S);
		combinerect(flushr, r);
		curpos.x += pos*w;
		break;
	case '\b':
		if(xp <= xbuf)
			break;
		xp--;
		r = Rect(*xp, curpos.y, curpos.x, curpos.y+h);
		memimagedraw(gscreen, r, back, ZP, nil, ZP, S);
		combinerect(flushr, r);
		curpos.x = *xp;
		break;
	case '\0':
		break;
	default:
		p = memsubfontwidth(memdefont, buf);
		wd = p.x;
		if(curpos.x >= window.max.x-wd)
			screenputc("\n", flushr);
		*xp++ = curpos.x;
		r = Rect(curpos.x, curpos.y, curpos.x+wd, curpos.y+h);
		memimagedraw(gscreen, r, back, ZP, nil, ZP, S);
		memimagestring(gscreen, curpos, conscol, ZP, memdefont, buf);
		combinerect(flushr, r);
		curpos.x += wd;
		break;
	}
}
