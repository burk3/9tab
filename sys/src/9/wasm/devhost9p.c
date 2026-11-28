/* SPDX-License-Identifier: MIT */
/*
 * #Z: the host's 9P file server as a channel device (AGENTS.md
 * decision 10, "Host interface").  #Z/9p is a 9P transport like a
 * pipe to a file server: each open is a new connection, a write is
 * exactly one T-message, a read returns one R-message, sleeping
 * until the host has queued one.  Replies come in any order and
 * some never come (flushed tags); devmnt sorts them out.
 */
#include "u.h"
#include "../port/lib.h"
#include "mem.h"
#include "dat.h"
#include "fns.h"
#include "../port/error.h"

HOSTIMPORT(host_9p_open)	int	host_9p_open(void);
HOSTIMPORT(host_9p_write)	int	host_9p_write(int, u32int, u32int);
HOSTIMPORT(host_9p_read)	int	host_9p_read(int, u32int, u32int);
HOSTIMPORT(host_9p_close)	void	host_9p_close(int);

enum {
	Qdir,
	Q9p,

	Hdrsz	= BIT32SZ+BIT8SZ+BIT16SZ,	/* size[4] type[1] tag[2] */
};

static Dirtab h9dir[] = {
	".",	{Qdir, 0, QTDIR},	0,	DMDIR|0555,
	"9p",	{Q9p},			0,	0666,
};

typedef struct Conn Conn;
struct Conn
{
	Conn	*next;
	int	id;		/* host connection */
	QLock	rl;		/* one reader at a time */
	Rendez	r;		/* the reader waits for a reply */
	uchar	*buf;		/* reader's buffer, while it waits */
	long	len;
	int	got;		/* host_9p_read's result */
};

static struct {
	Lock	Lock;
	Conn	*list;
} conns;

static char Enohost[] = "no host 9P file server (boot without fs)";
static char Enotmsg[] = "#Z: write is not one 9P T-message";

/* IRQhost9p: a promised reply was queued; wake every reader */
void
host9pintr(void)
{
	Conn *cn;

	lock(&conns.Lock);
	for(cn = conns.list; cn != nil; cn = cn->next)
		wakeup(&cn->r);
	unlock(&conns.Lock);
}

/* open connections (selftest9p.c) */
int
host9pnconn(void)
{
	Conn *cn;
	int n;

	n = 0;
	lock(&conns.Lock);
	for(cn = conns.list; cn != nil; cn = cn->next)
		n++;
	unlock(&conns.Lock);
	return n;
}

static Chan*
h9attach(char *spec)
{
	return devattach('Z', spec);
}

static Walkqid*
h9walk(Chan *c, Chan *nc, char **name, int nname)
{
	return devwalk(c, nc, name, nname, h9dir, nelem(h9dir), devgen);
}

static int
h9stat(Chan *c, uchar *db, int n)
{
	return devstat(c, db, n, h9dir, nelem(h9dir), devgen);
}

static Chan*
h9open(Chan *c, int omode)
{
	Conn *cn;
	int id;

	if(c->qid.type & QTDIR)
		return devopen(c, omode, h9dir, nelem(h9dir), devgen);
	if(openmode(omode) != ORDWR)
		error(Eperm);
	cn = smalloc(sizeof(Conn));
	id = host_9p_open();
	if(id < 0){
		free(cn);
		error(Enohost);
	}
	cn->id = id;
	lock(&conns.Lock);
	cn->next = conns.list;
	conns.list = cn;
	unlock(&conns.Lock);
	c->aux = cn;
	c->mode = ORDWR;
	c->flag |= COPEN;
	c->offset = 0;
	c->iounit = 0;	/* devmnt picks its own msize */
	return c;
}

static void
h9close(Chan *c)
{
	Conn *cn, **l;

	if((c->flag & COPEN) == 0 || c->qid.path != Q9p)
		return;
	cn = c->aux;
	c->aux = nil;
	if(cn == nil)
		return;
	lock(&conns.Lock);
	for(l = &conns.list; *l != nil; l = &(*l)->next)
		if(*l == cn){
			*l = cn->next;
			break;
		}
	unlock(&conns.Lock);
	host_9p_close(cn->id);
	free(cn);
}

static int
replied(void *a)
{
	Conn *cn;

	cn = a;
	cn->got = host_9p_read(cn->id, HOSTPTR(cn->buf), cn->len);
	return cn->got != 0;
}

static long
h9read(Chan *c, void *va, long n, vlong)
{
	Conn *cn;
	int got;

	if(c->qid.type & QTDIR)
		return devdirread(c, va, n, h9dir, nelem(h9dir), devgen);
	cn = c->aux;
	if(n <= 0)
		return 0;
	eqlock(&cn->rl);
	if(waserror()){
		cn->buf = nil;
		qunlock(&cn->rl);
		nexterror();
	}
	cn->buf = va;
	cn->len = n;
	/* wakeups are speculative (host9pintr wakes everyone): look again */
	do
		sleep(&cn->r, replied, cn);
	while(cn->got == 0);
	got = cn->got;
	cn->buf = nil;
	poperror();
	qunlock(&cn->rl);
	if(got < 0)
		error(Ehungup);
	return got;
}

static long
h9write(Chan *c, void *va, long n, vlong)
{
	Conn *cn;
	uchar *p;
	int t;

	if(c->qid.type & QTDIR)
		error(Eisdir);
	cn = c->aux;
	p = va;
	if(n < Hdrsz || GBIT32(p) != n)
		error(Enotmsg);
	t = p[BIT32SZ];
	if(t < Tversion || t >= Tmax || (t & 1) != 0 || t == Terror)
		error(Enotmsg);
	if(host_9p_write(cn->id, HOSTPTR(p), n) < 0)
		error(Ehungup);
	/* a reply may be queued already; let a sleeping reader look */
	wakeup(&cn->r);
	return n;
}

Dev host9pdevtab = {
	'Z',
	"host9p",

	devreset,
	devinit,
	devshutdown,
	h9attach,
	h9walk,
	h9stat,
	h9open,
	devcreate,
	h9close,
	h9read,
	devbread,
	h9write,
	devbwrite,
	devremove,
	devwstat,
};
