/* SPDX-License-Identifier: MIT */
/*
 * mandel: the Mandelbrot set, computed by every cpu server of the
 * grid at once (9back).  The idea and the view follow
 * /sys/src/games/mandel.c; the arithmetic is farmed out.
 *
 *	mandel [-d] [-l] [-o file] [-t tile] [-p depth] [-i iter] [-x re -y im -r radius]
 *	mandel -b [-L] [-W width -H height] [-k remotes] [-R renders] [options above]
 *	mandel -w
 *
 * The viewer cuts the picture into tiles and feeds them to its
 * workers, depth tiles each at a time: a child mandel -w on this
 * machine (none with -L) and, for each cpu server in /lib/ndb/grid
 * (re-read every 1.5 s; role=term entries are skipped), rcpu -h node
 * -c 'mandel -w'; while local only (-l, l, the menu) no worker is
 * started on another node, and one already running is kept, unused,
 * for when the whole grid is back.  A worker that dies, stalls or leaves the grid is
 * dropped and its tiles go back on the queue; with the queue empty,
 * idle workers take second copies of the tiles given out last.  Each
 * tile is framed in the colour of the node that computed it until the
 * frames fade after the render; the status lines give the time and,
 * for each node, its tiles and its share of the computing (they take
 * as many lines as the nodes need).  Button 1 zooms in (a click, or a
 * dragged rectangle), button 2 out, button 3 is the menu; keys: a
 * again, l local only/whole grid, n by node, + and - double and halve
 * the iterations, r reset, q quit.  -o writes the counts and the
 * nodes' shares after each render, -d logs the workers on standard
 * error, -b renders without a display and prints the times.
 *
 * Worker protocol (doubles as the hex of their IEEE bits, so both
 * ends compute with the same values):
 *	worker	M sysname\n			(once, when it starts)
 *	viewer	T gen id x0 y0 x1 y1 iter xmin ymax step\n
 *	viewer	C gen\n				(drop requests of earlier gens)
 *	worker	R gen id x0 y0 x1 y1 us n\n, then n bytes: the tile's
 *		(x1-x0)*(y1-y0) counts, row by row, packed (see pack);
 *		us: the microseconds it took
 * Pixel (x, y) is the point xmin + x*step, ymax - y*step; its count is
 * the number of iterations before |z| > 2, iter when it never was.
 * The worker writes the replies waiting at once in one write (one 9P
 * message under rcpu) and computes below normal priority, so the
 * node's network path never waits for it.
 */
#include <u.h>
#include <libc.h>
#include <draw.h>
#include <thread.h>
#include <mouse.h>
#include <keyboard.h>
#include <bio.h>

enum {
	Maxtile	= 256,		/* largest tile side a worker computes */
	Maxdepth	= 16,
	Maxpack	= 4*Maxtile*Maxtile,	/* the most a packed tile can take */
	Batchbytes	= 8000,	/* replies coalesced into one write, at most about */
	Npal	= 256,
	Ncol	= 12,
	Tickms	= 100,
	Gridms	= 1500,		/* re-read /lib/ndb/grid */
	Stallms	= 15000,	/* a worker silent this long with work is dropped */
	Hellomsec	= 60000,	/* a worker that does not start in this long is dropped */
	Retryms	= 20000,	/* a node whose worker died is tried again after this */
	Holdms	= 3000,		/* the frames stay this long after a render */
	Fadems	= 1500,		/* and fade out over this long */
	Workpri	= 5,		/* the worker's arithmetic, below PriNormal */
};

enum { Tqueued, Tflight, Tdone };
enum { Wstart, Wready, Wdead };
enum { Mhello, Mtile, Mdead };

typedef struct Tile Tile;
typedef struct Node Node;
typedef struct Worker Worker;
typedef struct Msg Msg;
typedef struct Req Req;

struct Tile
{
	Rectangle	r;	/* in picture coordinates */
	int	state;
	int	copies;	/* workers computing it */
	int	col;	/* the colour of the node that computed it */
	vlong	sent;
};

struct Node
{
	char	*name;
	int	col;
	int	local;
	int	ingrid;
	int	use;	/* -b: one of the workers this run uses */
	Worker	*w;
	vlong	retry;
	int	ntiles;	/* this render */
	vlong	comp;	/* microseconds computing, this render */
	vlong	rtt;	/* ms from request to reply, this render */
	Node	*next;
};

struct Worker
{
	Node	*n;
	int	pid;	/* its note group */
	int	fd;	/* requests */
	int	rfd;	/* replies */
	int	state;
	vlong	t0;
	vlong	progress;	/* the last reply, or work given to it idle */
	int	nflight;
	Tile	*flight[Maxdepth];
	int	fgen[Maxdepth];
	vlong	fsent[Maxdepth];
	vlong	avg;	/* ms between replies, running mean */
};

struct Msg
{
	Worker	*w;
	int	type;
	int	gen;
	int	id;
	Rectangle	r;
	int	us;
	ushort	*data;
};

int	mainstacksize = 64*1024;

/* the view */
double	cx0 = -0.75, cy0 = 0, rad0 = 1.25;
double	cx, cy, rad;
int	baseiter = 4000;
int	maxiter;
double	xmin, ymax, step;

/* the picture */
int	W, H;
ushort	*counts;
Image	*pic;
Rectangle	picr, statr;
uchar	pal[Npal][3];
Font	*big;
Image	*bg, *fg, *dim, *grey;
Image	*colimg[Ncol], *tintimg[Ncol];
ulong	colours[Ncol] = {
	0xFF3030, 0x30D030, 0x3070FF, 0xFFD000, 0xE040E0, 0x00D0D0,
	0xFF8000, 0x9050FF, 0xA0FF40, 0xFF70A0, 0x40A0A0, 0xC0A060,
};
int	ncolused;

/* the render */
Tile	*tiles;
int	ntiles, ndone, nextq, gen;
vlong	tstart, tend;
int	rendering;
int	tilesize = 32;
int	depth = 1;	/* tiles a worker is given at a time */
int	localonly, bynode;
int	nolocal;
int	nlines = 2;	/* of status: the time, then the legend */
int	nshown, nlegend, lastmissing;
int	framealpha;
int	nrender;

Node	*nodes;
char	*mysys;
char	*prog = "/bin/mandel";
char	*outfile;
Channel	*msgc, *tickc;
Mousectl	*mctl;
Keyboardctl	*kctl;

/* -b */
int	bench;
int	debug;
int	nremote = -1;
int	nrenders = 1;
vlong	bwait;

vlong
now(void)
{
	return nsec()/1000000;
}

uvlong
dbits(double d)
{
	union { double d; uvlong u; } u;

	u.d = d;
	return u.u;
}

double
bitsd(uvlong b)
{
	union { double d; uvlong u; } u;

	u.u = b;
	return u.d;
}

char*
readfile(char *file)
{
	int fd, n, m;
	char *s;

	if((fd = open(file, OREAD)) < 0)
		return nil;
	m = 0;
	s = nil;
	for(;;){
		s = realloc(s, m+8192+1);
		if(s == nil)
			sysfatal("realloc: %r");
		if((n = read(fd, s+m, 8192)) <= 0)
			break;
		m += n;
	}
	close(fd);
	s[m] = 0;
	return s;
}

/*
 * the worker: three procs, so that reading the next request and
 * writing the last reply overlap the arithmetic
 */

struct Req
{
	int	gen, id;
	Rectangle	r;
	int	iter;
	double	xmin, ymax, step;
	char	*buf;	/* the reply */
	int	n;
};

Channel	*reqc, *outc;
int	cancelgen;	/* requests of earlier renders are not computed */

int
iterate(double cr, double ci, int max)
{
	double zr, zi, r2, i2;
	int n;

	zr = zi = 0;
	for(n = 0; n < max; n++){
		r2 = zr*zr;
		i2 = zi*zi;
		if(r2 + i2 > 4)
			break;
		zi = 2*zr*zi + ci;
		zr = r2 - i2 + cr;
	}
	return n;
}

/*
 * a tile's counts on the wire: runs of equal counts, each the
 * difference from the last run's count (zigzag) and the run's
 * length, both as varints (7 bits a byte, low first, high bit
 * set on all but the last)
 */
uchar*
putv(uchar *p, ulong v)
{
	while(v >= 0x80){
		*p++ = v | 0x80;
		v >>= 7;
	}
	*p++ = v;
	return p;
}

int
getv(uchar **pp, uchar *e, ulong *v)
{
	uchar *p;
	int s;

	p = *pp;
	*v = 0;
	for(s = 0; s < 28; s += 7){
		if(p >= e)
			return -1;
		*v |= (ulong)(*p & 0x7F) << s;
		if((*p++ & 0x80) == 0){
			*pp = p;
			return 0;
		}
	}
	return -1;
}

int
pack(ushort *c, int n, uchar *out)
{
	int i, j, d, prev;
	uchar *p;

	p = out;
	prev = 0;
	for(i = 0; i < n; i = j){
		for(j = i; j < n && c[j] == c[i]; j++)
			;
		d = c[i] - prev;
		p = putv(p, d < 0 ? -2*d - 1 : 2*d);
		p = putv(p, j - i);
		prev = c[i];
	}
	return p - out;
}

int
unpack(uchar *p, int len, ushort *c, int n)
{
	uchar *e;
	ulong zz, run;
	int k, v;

	e = p + len;
	v = 0;
	for(k = 0; k < n; ){
		if(getv(&p, e, &zz) < 0 || getv(&p, e, &run) < 0)
			return -1;
		v += zz & 1 ? -(int)((zz+1)/2) : (int)(zz/2);
		if(v < 0 || v > 65535 || run < 1 || run > n - k)
			return -1;
		while(run-- > 0)
			c[k++] = v;
	}
	return p == e ? 0 : -1;
}
void
wreadproc(void *)
{
	Biobuf b;
	char *s, *f[12];
	Req *q;
	int n;

	Binit(&b, 0, OREAD);
	while((s = Brdline(&b, '\n')) != nil){
		s[Blinelen(&b)-1] = 0;
		n = tokenize(s, f, nelem(f));
		if(n == 2 && strcmp(f[0], "C") == 0){
			cancelgen = atoi(f[1]);
			continue;
		}
		if(n != 11 || strcmp(f[0], "T") != 0){
			fprint(2, "mandel: bad request\n");
			break;
		}
		q = mallocz(sizeof *q, 1);
		q->gen = atoi(f[1]);
		q->id = atoi(f[2]);
		q->r = Rect(atoi(f[3]), atoi(f[4]), atoi(f[5]), atoi(f[6]));
		q->iter = atoi(f[7]);
		q->xmin = bitsd(strtoull(f[8], nil, 16));
		q->ymax = bitsd(strtoull(f[9], nil, 16));
		q->step = bitsd(strtoull(f[10], nil, 16));
		if(Dx(q->r) <= 0 || Dy(q->r) <= 0 || Dx(q->r) > Maxtile || Dy(q->r) > Maxtile
		|| q->iter < 1 || q->iter > 65535){
			fprint(2, "mandel: bad request\n");
			free(q);
			break;
		}
		sendp(reqc, q);
	}
	sendp(reqc, nil);
	threadexits(nil);
}

/*
 * the replies waiting when the last write is done go in one write:
 * one 9P message for many tiles when stdout is rcpu's
 */
void
wwriteproc(void *)
{
	Req *q, *qs[64];
	char *buf;
	int i, n, tot, end;

	end = 0;
	while(!end){
		q = recvp(outc);
		if(q == nil)
			break;
		n = 0;
		qs[n++] = q;
		tot = q->n;
		while(n < nelem(qs) && tot < Batchbytes && (q = nbrecvp(outc)) != nil){
			if(q->n < 0){
				free(q);
				end = 1;
				break;
			}
			qs[n++] = q;
			tot += q->n;
		}
		if(qs[0]->n < 0)
			break;
		buf = malloc(tot);
		tot = 0;
		for(i = 0; i < n; i++){
			memmove(buf + tot, qs[i]->buf, qs[i]->n);
			tot += qs[i]->n;
			free(qs[i]->buf);
			free(qs[i]);
		}
		if(write(1, buf, tot) != tot)
			end = 1;
		free(buf);
	}
	threadexitsall(nil);
}

void
workmain(void)
{
	Req *q;
	int x, y, c, h, n;
	ushort *cp, *cbuf;
	uchar *packed;
	vlong t0;
	char *s;

	cbuf = malloc(2*Maxtile*Maxtile);
	packed = malloc(Maxpack);
	reqc = chancreate(sizeof(Req*), 4*Maxdepth);
	outc = chancreate(sizeof(Req*), 4*Maxdepth);
	proccreate(wreadproc, nil, 64*1024);
	proccreate(wwriteproc, nil, 64*1024);
	/*
	 * the arithmetic yields to everything else on the node: the
	 * network path of the tiles (TLS, exportfs, rcpu, the viewer)
	 * must not wait for its 100 ms quantum
	 */
	s = smprint("/proc/%d/ctl", getpid());
	if((c = open(s, OWRITE)) >= 0){
		fprint(c, "pri %d", Workpri);
		close(c);
	}
	free(s);
	q = mallocz(sizeof *q, 1);
	q->buf = smprint("M %s\n", mysys);
	q->n = strlen(q->buf);
	sendp(outc, q);
	while((q = recvp(reqc)) != nil){
		if(q->gen < cancelgen){
			free(q);
			continue;
		}
		t0 = nsec();
		n = Dx(q->r)*Dy(q->r);
		cp = cbuf;
		for(y = q->r.min.y; y < q->r.max.y; y++)
			for(x = q->r.min.x; x < q->r.max.x; x++)
				*cp++ = iterate(q->xmin + x*q->step, q->ymax - y*q->step, q->iter);
		n = pack(cbuf, n, packed);
		s = smprint("R %d %d %d %d %d %d %d %d\n", q->gen, q->id,
			q->r.min.x, q->r.min.y, q->r.max.x, q->r.max.y, (int)((nsec()-t0)/1000), n);
		h = strlen(s);
		q->buf = malloc(h + n);
		memmove(q->buf, s, h);
		memmove(q->buf + h, packed, n);
		free(s);
		q->n = h + n;
		sendp(outc, q);
	}
	q = mallocz(sizeof *q, 1);
	q->n = -1;
	sendp(outc, q);
	threadexits(nil);
}

/*
 * the viewer's workers
 */

void
readproc(void *a)
{
	Worker *w;
	Biobuf b;
	char *s, *f[10];
	Msg *m;
	int n;
	uchar *packed;

	w = a;
	packed = malloc(Maxpack);
	Binit(&b, w->rfd, OREAD);
	while((s = Brdline(&b, '\n')) != nil){
		s[Blinelen(&b)-1] = 0;
		n = tokenize(s, f, nelem(f));
		m = mallocz(sizeof *m, 1);
		m->w = w;
		if(n == 2 && strcmp(f[0], "M") == 0)
			m->type = Mhello;
		else if(n == 9 && strcmp(f[0], "R") == 0){
			m->type = Mtile;
			m->gen = atoi(f[1]);
			m->id = atoi(f[2]);
			m->r = Rect(atoi(f[3]), atoi(f[4]), atoi(f[5]), atoi(f[6]));
			m->us = atoi(f[7]);
			n = atoi(f[8]);
			if(Dx(m->r) <= 0 || Dy(m->r) <= 0 || Dx(m->r) > Maxtile || Dy(m->r) > Maxtile
			|| n <= 0 || n > Maxpack){
				free(m);
				break;
			}
			m->data = malloc(2*Dx(m->r)*Dy(m->r));
			if(Bread(&b, packed, n) != n || unpack(packed, n, m->data, Dx(m->r)*Dy(m->r)) < 0){
				free(m->data);
				free(m);
				break;
			}
		}else{
			free(m);
			break;
		}
		sendp(msgc, m);
	}
	Bterm(&b);
	free(packed);
	close(w->rfd);
	m = mallocz(sizeof *m, 1);
	m->w = w;
	m->type = Mdead;
	sendp(msgc, m);
	threadexits(nil);
}

void
dlog(char *fmt, ...)
{
	va_list arg;
	char buf[256];

	if(!debug)
		return;
	va_start(arg, fmt);
	vsnprint(buf, sizeof buf, fmt, arg);
	va_end(arg);
	fprint(2, "mandel: %lld %s\n", now(), buf);
}

void
startworker(Node *n)
{
	int p[2], q[2], pid, fd;
	Worker *w;

	if(pipe(p) < 0 || pipe(q) < 0)
		return;
	switch(pid = rfork(RFPROC|RFFDG|RFNOTEG|RFNOWAIT|RFENVG)){
	case -1:
		close(p[0]); close(p[1]); close(q[0]); close(q[1]);
		return;
	case 0:
		dup(p[0], 0);
		dup(q[1], 1);
		if(!debug && (fd = open("/dev/null", OWRITE)) >= 0)
			dup(fd, 2);
		for(fd = 3; fd < 100; fd++)
			close(fd);
		if(n->local)
			execl(prog, "mandel", "-w", nil);
		else
			execl("/bin/rcpu", "rcpu", "-h", n->name, "-c", "mandel -w", nil);
		_exits("exec");
	}
	close(p[0]);
	close(q[1]);
	w = mallocz(sizeof *w, 1);
	w->n = n;
	w->pid = pid;
	w->fd = p[1];
	w->rfd = q[0];
	w->state = Wstart;
	w->t0 = now();
	n->w = w;
	dlog("%s: starting", n->name);
	proccreate(readproc, w, 64*1024);
}

void	dispatch(void);
void	quit(void);
void	drawstatus(void);

void
drop(Worker *w, char *why)
{
	int i;
	Tile *t;

	if(w->state == Wdead)
		return;
	w->state = Wdead;
	dlog("%s: dropped: %s (%d tiles in flight)", w->n->name, why, w->nflight);
	postnote(PNGROUP, w->pid, "kill");
	close(w->fd);
	for(i = 0; i < w->nflight; i++){
		if(w->fgen[i] != gen)
			continue;
		t = w->flight[i];
		t->copies--;
		if(t->state != Tdone && t->copies == 0){
			t->state = Tqueued;
			if(t - tiles < nextq)
				nextq = t - tiles;
		}
	}
	w->nflight = 0;
	if(w->n->w == w)
		w->n->w = nil;
	w->n->retry = now() + Retryms;
	dispatch();
}

int
usable(Node *n)
{
	Worker *w;

	w = n->w;
	if(w == nil || w->state != Wready)
		return 0;
	if(bench)
		return n->use;
	return n->local || !localonly;
}

Tile*
nexttile(Worker *w)
{
	Tile *t, *best;
	int i;

	for(; nextq < ntiles; nextq++)
		if(tiles[nextq].state == Tqueued)
			return &tiles[nextq];
	/*
	 * nothing queued: a second copy of the tile given out last,
	 * the furthest from done in a deep queue (or the only one)
	 */
	best = nil;
	for(t = tiles; t < tiles+ntiles; t++){
		if(t->state != Tflight || t->copies != 1)
			continue;
		for(i = 0; i < w->nflight; i++)
			if(w->flight[i] == t && w->fgen[i] == gen)
				break;
		if(i < w->nflight)
			continue;
		if(best == nil || t->sent > best->sent)
			best = t;
	}
	return best;
}

void
sendtile(Worker *w, Tile *t)
{
	char buf[256];
	int n;

	n = snprint(buf, sizeof buf, "T %d %d %d %d %d %d %d %llux %llux %llux\n",
		gen, (int)(t - tiles), t->r.min.x, t->r.min.y, t->r.max.x, t->r.max.y,
		maxiter, dbits(xmin), dbits(ymax), dbits(step));
	if(write(w->fd, buf, n) != n){
		drop(w, "write failed");
		return;
	}
	if(w->nflight == 0)
		w->progress = now();
	w->flight[w->nflight] = t;
	w->fgen[w->nflight] = gen;
	w->fsent[w->nflight] = now();
	w->nflight++;
	if(t->state == Tqueued){
		t->state = Tflight;
		t->sent = now();
	}
	t->copies++;
}

void
dispatch(void)
{
	Node *n;
	Tile *t;
	int more;

	if(!rendering)
		return;
	do{
		more = 0;
		for(n = nodes; n != nil; n = n->next){
			if(!usable(n) || n->w->nflight >= depth)
				continue;
			if((t = nexttile(n->w)) == nil)
				return;
			sendtile(n->w, t);
			more = 1;
		}
	}while(more);
}

/*
 * the grid
 */

Node*
lookup(char *name, int local)
{
	Node *n, **l;

	for(l = &nodes; (n = *l) != nil; l = &n->next)
		if(strcmp(n->name, name) == 0)
			return n;
	n = mallocz(sizeof *n, 1);
	n->name = strdup(name);
	n->local = local;
	n->col = ncolused++ % Ncol;
	*l = n;
	return n;
}

void
gridscan(void)
{
	char *s, *line, *e, *f[32], *v, *name, *role;
	int i, nf;
	Node *n;
	vlong t;

	for(n = nodes; n != nil; n = n->next)
		if(!n->local)
			n->ingrid = 0;
	if((s = readfile("/lib/ndb/grid")) != nil){
		for(line = s; *line != 0; line = e){
			if((e = strchr(line, '\n')) != nil)
				*e++ = 0;
			else
				e = line + strlen(line);
			nf = tokenize(line, f, nelem(f));
			name = role = nil;
			for(i = 0; i < nf; i++){
				if((v = strchr(f[i], '=')) == nil)
					continue;
				*v++ = 0;
				if(strcmp(f[i], "sys") == 0)
					name = v;
				else if(strcmp(f[i], "role") == 0)
					role = v;
			}
			if(name == nil || *name == 0 || strcmp(name, mysys) == 0)
				continue;
			if(role != nil && strcmp(role, "term") == 0)
				continue;
			lookup(name, 0)->ingrid = 1;
		}
		free(s);
	}
	t = now();
	for(n = nodes; n != nil; n = n->next){
		if(!n->ingrid){
			if(n->w != nil)
				drop(n->w, "left the grid");
			continue;
		}
		/* local only: no worker is started on another node (one running stays) */
		if(n->w == nil && t >= n->retry && (n->local || !localonly))
			startworker(n);
	}
}

/*
 * drawing
 */

void
initpal(void)
{
	static int pt[] = { 0, 41, 108, 164, 219, 256 };
	static int c[][3] = {
		{ 0, 7, 100 }, { 32, 107, 203 }, { 237, 255, 255 },
		{ 255, 170, 0 }, { 0, 2, 0 }, { 0, 7, 100 },
	};
	int i, k, j;

	k = 0;
	for(i = 0; i < Npal; i++){
		while(i >= pt[k+1])
			k++;
		for(j = 0; j < 3; j++)
			pal[i][j] = c[k][j] + (c[k+1][j] - c[k][j]) * (i - pt[k]) / (pt[k+1] - pt[k]);
	}
}

/* RGB24 bytes (B, G, R) of a count */
void
colour(uchar *p, int c)
{
	uchar *q;

	if(c >= maxiter){
		p[0] = p[1] = p[2] = 0;
		return;
	}
	q = pal[(c*4) & (Npal-1)];
	p[0] = q[2];
	p[1] = q[1];
	p[2] = q[0];
}

Image*
alphaimg(ulong rgb, int a)
{
	return allocimage(display, Rect(0, 0, 1, 1), RGBA32, 1, setalpha(rgb<<8 | 0xFF, a));
}

void
initdrawing(void)
{
	int i;

	big = openfont(display, "/lib/font/bit/pelm/ascii.16.font");
	if(big == nil)
		big = font;
	bg = allocimage(display, Rect(0, 0, 1, 1), RGB24, 1, 0xF0F0E0FF);
	fg = display->black;
	dim = allocimage(display, Rect(0, 0, 1, 1), RGB24, 1, 0x888888FF);
	grey = allocimage(display, Rect(0, 0, 1, 1), RGB24, 1, 0x303030FF);
	for(i = 0; i < Ncol; i++){
		colimg[i] = allocimage(display, Rect(0, 0, 1, 1), RGB24, 1, colours[i]<<8 | 0xFF);
		tintimg[i] = alphaimg(colours[i], 0x90);
	}
}

void
layout(void)
{
	Rectangle r;

	if(display != nil){
		r = screen->r;
		statr = r;
		statr.max.y = r.min.y + nlines*big->height + 8;
		picr = r;
		picr.min.y = statr.max.y;
		W = Dx(picr);
		H = Dy(picr);
		freeimage(pic);
		pic = allocimage(display, Rect(0, 0, W, H), RGB24, 0, 0x303030FF);
		if(pic == nil)
			sysfatal("allocimage: %r");
	}
	if(W < 1)
		W = 1;
	if(H < 1)
		H = 1;
	free(counts);
	counts = mallocz(2*W*H, 1);
	if(counts == nil)
		sysfatal("malloc: %r");
}

void
showtile(Tile *t, Image *frame)
{
	Rectangle sr;

	sr = rectaddpt(t->r, picr.min);
	draw(screen, sr, pic, nil, t->r.min);
	if(t->state != Tdone)
		return;
	if(bynode)
		draw(screen, sr, tintimg[t->col], nil, ZP);
	if(frame != nil)
		border(screen, sr, 1, frame, ZP);
}

/* the whole picture, frames at framealpha */
void
redraw(void)
{
	Image *fr[Ncol];
	Tile *t;
	int i;

	if(display == nil)
		return;
	draw(screen, picr, pic, nil, ZP);
	for(i = 0; i < Ncol; i++)
		fr[i] = nil;
	if(framealpha > 0)
		for(i = 0; i < Ncol; i++)
			fr[i] = framealpha >= 255 ? colimg[i] : alphaimg(colours[i], framealpha);
	if(bynode || framealpha > 0)
		for(t = tiles; t < tiles+ntiles; t++)
			if(t->state == Tdone){
				if(bynode)
					draw(screen, rectaddpt(t->r, picr.min), tintimg[t->col], nil, ZP);
				if(fr[t->col] != nil)
					border(screen, rectaddpt(t->r, picr.min), 1, fr[t->col], ZP);
			}
	if(framealpha > 0 && framealpha < 255)
		for(i = 0; i < Ncol; i++)
			freeimage(fr[i]);
	drawstatus();
	flushimage(display, 1);
}

/*
 * the legend, one entry a node, from p, wrapped at maxx: the number
 * of lines it takes, drawn when dodraw (not below maxy).  worst: the
 * longest each entry of a node in the grid can be
 */
int
legend(Font *f, Point p, int maxx, int maxy, int dodraw, int worst, vlong all)
{
	char buf[256];
	Node *n;
	Rectangle sw;
	int x0, lines;

	x0 = p.x;
	lines = 1;
	nshown = nlegend = 0;
	for(n = nodes; n != nil; n = n->next){
		if(worst){
			if(!n->local && !n->ingrid)
				continue;
			snprint(buf, sizeof buf, "%s %d (100%%)", n->name, ntiles > 9999 ? ntiles : 9999);
		}else{
			if(n->ntiles == 0 && !usable(n) && !(n->w != nil && n->w->state == Wstart))
				continue;
			if(n->w != nil && n->w->state == Wstart)
				snprint(buf, sizeof buf, "%s ...", n->name);
			else if(!n->local && localonly && n->ntiles == 0)
				snprint(buf, sizeof buf, "%s idle", n->name);
			else
				snprint(buf, sizeof buf, "%s %d (%d%%)", n->name, n->ntiles, (int)(100*n->comp/all));
		}
		if(p.x + f->height + stringwidth(f, buf) > maxx && p.x > x0){
			p.x = x0;
			p.y += f->height;
			lines++;
		}
		nlegend++;
		if(dodraw && p.y + f->height <= maxy){
			nshown++;
			sw = Rect(p.x, p.y + 2, p.x + f->height - 4, p.y + f->height - 2);
			draw(screen, sw, colimg[n->col], nil, ZP);
			string(screen, Pt(sw.max.x + 4, p.y), n->w == nil || n->w->state != Wready ? dim : fg, ZP, f, buf);
		}
		p.x += f->height + stringwidth(f, buf) + 16;
	}
	return lines;
}

/* the status lines needed now: the time, then the legend at its longest */
int
statuslines(void)
{
	return 1 + legend(big, Pt(screen->r.min.x + 6, 0), screen->r.max.x - 6, 0, 0, 1, 1);
}

void
drawstatus(void)
{
	char buf[256];
	Point p;
	Node *n;
	Font *f;
	int nn;
	vlong t, all;

	if(display == nil)
		return;
	draw(screen, statr, bg, nil, ZP);
	t = (rendering ? now() : tend) - tstart;
	nn = 0;
	all = 0;
	for(n = nodes; n != nil; n = n->next)
		if(n->ntiles > 0){
			nn++;
			all += n->comp;
		}
	if(all == 0)
		all = 1;
	if(rendering)
		snprint(buf, sizeof buf, "%.1f s   %d/%d tiles   %s", t/1000.0, ndone, ntiles,
			localonly ? "local only" : "whole grid");
	else
		snprint(buf, sizeof buf, "%.1f s   done by %d node%s   %s", t/1000.0, nn, nn == 1 ? "" : "s",
			localonly ? "local only" : "whole grid");
	/* too wide (a phone): the short form; the menu says the mode */
	if(stringwidth(big, buf) > Dx(statr) - 12){
		if(rendering)
			snprint(buf, sizeof buf, "%.1f s  %d/%d", t/1000.0, ndone, ntiles);
		else
			snprint(buf, sizeof buf, "%.1f s  %d node%s", t/1000.0, nn, nn == 1 ? "" : "s");
	}
	p = addpt(statr.min, Pt(6, 4));
	string(screen, p, fg, ZP, big, buf);
	p.y += big->height;
	/* a node that came in after the layout: the small font, if that fits */
	f = big;
	if(p.y + legend(big, p, statr.max.x - 6, 0, 0, 0, all)*big->height > statr.max.y)
		f = font;
	legend(f, p, statr.max.x - 6, statr.max.y, 1, 0, all);
	if(nshown < nlegend && nlegend != lastmissing)
		dlog("legend: %d of %d nodes shown", nshown, nlegend);
	lastmissing = nshown < nlegend ? nlegend : 0;
}
/*
 * renders
 */

void
setview(void)
{
	double z;

	step = 2*rad / (W < H ? W : H);
	xmin = cx - (W/2)*step;
	ymax = cy + (H/2)*step;
	maxiter = baseiter;
	if(rad < rad0){
		z = log(rad0/rad) / log(2);
		maxiter = baseiter + baseiter*z/4;
	}
	if(maxiter > 65535)
		maxiter = 65535;
}

void
startrender(void)
{
	int x, y, i;
	Tile *t;
	Node *n;

	/* room for the legend of every node there is, at any width */
	if(display != nil && statuslines() != nlines){
		nlines = statuslines();
		dlog("status: %d lines", nlines);
		layout();
	}
	setview();
	gen++;
	/* what the workers still have of the last render is not wanted */
	for(n = nodes; n != nil; n = n->next)
		if(n->w != nil && n->w->state == Wready){
			fprint(n->w->fd, "C %d\n", gen);
			n->w->nflight = 0;
		}
	free(tiles);
	ntiles = ((W + tilesize-1)/tilesize) * ((H + tilesize-1)/tilesize);
	tiles = mallocz(ntiles * sizeof *tiles, 1);
	i = 0;
	for(y = 0; y < H; y += tilesize)
		for(x = 0; x < W; x += tilesize){
			t = &tiles[i++];
			t->r = Rect(x, y, x+tilesize, y+tilesize);
			if(t->r.max.x > W)
				t->r.max.x = W;
			if(t->r.max.y > H)
				t->r.max.y = H;
			t->state = Tqueued;
		}
	ndone = nextq = 0;
	for(n = nodes; n != nil; n = n->next){
		n->ntiles = 0;
		n->comp = n->rtt = 0;
	}
	memset(counts, 0, 2*W*H);
	if(display != nil)
		draw(pic, pic->r, grey, nil, ZP);
	tstart = now();
	rendering = 1;
	framealpha = 255;
	redraw();
	dispatch();
}

void
dump(void)
{
	int fd;
	char *s;
	Node *n;
	Biobuf *b;

	if(outfile == nil)
		return;
	if((fd = create(outfile, OWRITE, 0664)) >= 0){
		fprint(fd, "mandel %d %d %d %llux %llux %llux\n", W, H, maxiter, dbits(xmin), dbits(ymax), dbits(step));
		write(fd, counts, 2*W*H);
		close(fd);
	}
	s = smprint("%s.nodes", outfile);
	if((b = Bopen(s, OWRITE)) != nil){
		for(n = nodes; n != nil; n = n->next)
			if(n->ntiles > 0)
				Bprint(b, "node %s %d %lld %lld\n", n->name, n->ntiles, n->comp/1000, n->rtt);
		Bprint(b, "render %d %lld ms %d tiles\n", nrender, tend - tstart, ntiles);
		Bterm(b);
	}
	free(s);
}

void
report(void)
{
	Node *n;

	print("render %d: %lld ms, %d tiles of %dx%d, %dx%d pixels, %d iterations\n",
		nrender, tend - tstart, ntiles, tilesize, tilesize, W, H, maxiter);
	for(n = nodes; n != nil; n = n->next)
		if(n->ntiles > 0)
			print("\t%s\t%d tiles\tcompute %lld ms\tround trips %lld ms\t%.1f ms a tile over compute\n",
				n->name, n->ntiles, n->comp/1000, n->rtt, (n->rtt - n->comp/1000.0)/n->ntiles);
}

void
finish(void)
{
	rendering = 0;
	tend = now();
	nrender++;
	dump();
	if(bench){
		report();
		if(nrender >= nrenders)
			quit();
		startrender();
		return;
	}
	redraw();
}

void
gotile(Msg *m)
{
	Worker *w;
	Tile *t;
	Node *n;
	int i, x, y, dx;
	uchar *buf, *p;
	ushort *c;
	vlong tm;

	w = m->w;
	n = w->n;
	if(w->state == Wdead)
		return;
	tm = now();
	for(i = 0; i < w->nflight; i++)
		if(w->fgen[i] == m->gen && w->flight[i] - tiles == m->id)
			break;
	if(i == w->nflight)
		return;
	t = w->flight[i];
	w->avg = w->avg == 0 ? tm - w->progress : (3*w->avg + tm - w->progress)/4;
	w->progress = tm;
	tm -= w->fsent[i];
	w->nflight--;
	memmove(&w->flight[i], &w->flight[i+1], (w->nflight - i)*sizeof w->flight[0]);
	memmove(&w->fgen[i], &w->fgen[i+1], (w->nflight - i)*sizeof w->fgen[0]);
	memmove(&w->fsent[i], &w->fsent[i+1], (w->nflight - i)*sizeof w->fsent[0]);
	if(m->gen != gen)
		return;
	t->copies--;
	if(t->state == Tdone || !eqrect(m->r, t->r))
		return;
	t->state = Tdone;
	t->col = n->col;
	n->ntiles++;
	n->comp += m->us;
	n->rtt += tm;
	ndone++;
	dx = Dx(t->r);
	for(y = 0; y < Dy(t->r); y++)
		memmove(&counts[(t->r.min.y + y)*W + t->r.min.x], &m->data[y*dx], 2*dx);
	if(display != nil){
		buf = malloc(3*dx*Dy(t->r));
		p = buf;
		for(y = t->r.min.y; y < t->r.max.y; y++){
			c = &counts[y*W + t->r.min.x];
			for(x = 0; x < dx; x++, p += 3)
				colour(p, c[x]);
		}
		loadimage(pic, t->r, buf, 3*dx*Dy(t->r));
		free(buf);
		showtile(t, colimg[t->col]);
	}
	if(ndone == ntiles)
		finish();
}

void
domsg(Msg *m)
{
	Worker *w;

	w = m->w;
	switch(m->type){
	case Mhello:
		if(w->state == Wstart){
			w->state = Wready;
			dlog("%s: ready after %lld ms", w->n->name, now() - w->t0);
			w->progress = now();
		}
		break;
	case Mtile:
		gotile(m);
		break;
	case Mdead:
		drop(w, "exited");
		free(w);
		break;
	}
	free(m->data);
	free(m);
	dispatch();
}

void
tick(void)
{
	static vlong lastgrid, laststat;
	Node *n;
	Worker *w;
	vlong t, lim;
	int a, k, nl, nr, ng;

	t = now();
	for(n = nodes; n != nil; n = n->next){
		if((w = n->w) == nil)
			continue;
		if(w->state == Wstart && t - w->t0 > Hellomsec)
			drop(w, "did not start");
		else if(w->state == Wready && w->nflight > 0){
			lim = 10*w->avg;
			if(lim < Stallms)
				lim = Stallms;
			if(t - w->progress > lim)
				drop(w, "stalled");
		}
	}
	if(t - lastgrid >= Gridms){
		lastgrid = t;
		gridscan();
		dispatch();
	}
	if(bench && !rendering && nrender == 0){
		nl = nr = ng = 0;
		for(n = nodes; n != nil; n = n->next){
			if(!n->local && n->ingrid)
				ng++;
			if(n->w == nil || n->w->state != Wready)
				continue;
			if(n->local)
				nl++;
			else
				nr++;
		}
		if((nl > 0 || nolocal) && nr >= (nremote < 0 ? ng : nremote) || t > bwait){
			k = 0;
			for(n = nodes; n != nil; n = n->next)
				if(n->w != nil && n->w->state == Wready)
				if(n->local || nremote < 0 || k++ < nremote)
					n->use = 1;
			startrender();
		}
		return;
	}
	if(display == nil)
		return;
	if(!rendering && framealpha > 0){
		a = 255 - (t - tend - Holdms) * 255 / Fadems;
		if(a > 255)
			a = 255;
		if(a < 0)
			a = 0;
		if(a != framealpha){
			framealpha = a;
			redraw();
			return;
		}
	}
	if(rendering || t - laststat >= 1000){
		laststat = t;
		drawstatus();
		flushimage(display, 1);
	}
}

void
tickproc(void *)
{
	for(;;){
		sleep(Tickms);
		nbsendul(tickc, 1);
	}
}

/*
 * the mouse
 */

Point
topoint(Point p, double *re, double *im)
{
	*re = xmin + (p.x - picr.min.x) * step;
	*im = ymax - (p.y - picr.min.y) * step;
	return p;
}

void
band(Rectangle r, Image *c)
{
	Rectangle s;
	int i;

	r = canonrect(r);
	for(i = 0; i < 4; i++){
		s = r;
		switch(i){
		case 0: s.max.y = s.min.y+1; break;
		case 1: s.min.y = s.max.y-1; break;
		case 2: s.max.x = s.min.x+1; break;
		case 3: s.min.x = s.max.x-1; break;
		}
		if(c == nil)
			draw(screen, s, pic, nil, subpt(s.min, picr.min));
		else
			draw(screen, s, c, nil, ZP);
	}
}

void
zoomin(Mouse m)
{
	Rectangle r;
	Point p0;
	double re0, im0, re1, im1;

	p0 = m.xy;
	if(!ptinrect(p0, picr)){
		while(m.buttons)
			if(recv(mctl->c, &m) < 0)
				break;
		return;
	}
	r = Rpt(p0, p0);
	while(m.buttons & 1){
		band(r, nil);
		r = Rpt(p0, m.xy);
		rectclip(&r, picr);
		band(r, display->white);
		flushimage(display, 1);
		if(recv(mctl->c, &m) < 0)
			break;
	}
	band(r, nil);
	r = canonrect(r);
	if(Dx(r) < 5 && Dy(r) < 5){
		topoint(p0, &cx, &cy);
		rad /= 4;
	}else{
		topoint(r.min, &re0, &im0);
		topoint(r.max, &re1, &im1);
		cx = (re0 + re1)/2;
		cy = (im0 + im1)/2;
		rad = (re1 - re0 > im0 - im1 ? re1 - re0 : im0 - im1)/2;
	}
	startrender();
}

void
zoomout(Mouse m)
{
	Point p;

	p = m.xy;
	while(m.buttons)
		if(recv(mctl->c, &m) < 0)
			break;
	if(!ptinrect(p, picr))
		return;
	topoint(p, &cx, &cy);
	rad *= 4;
	if(rad > 4)
		rad = 4;
	startrender();
}

char *items[] = { "again", "local only", "by node", "reset", "exit", nil };
Menu menu = { items };

void
quit(void)
{
	Node *n;

	for(n = nodes; n != nil; n = n->next)
		if(n->w != nil)
			postnote(PNGROUP, n->w->pid, "kill");
	threadexitsall(nil);
}

void
toggle(int what)
{
	switch(what){
	case 0:
		startrender();
		break;
	case 1:
		localonly = !localonly;
		items[1] = localonly ? "whole grid" : "local only";
		if(!localonly)
			gridscan();	/* the workers local only did not start */
		startrender();
		break;
	case 2:
		bynode = !bynode;
		items[2] = bynode ? "by colour" : "by node";
		redraw();
		break;
	case 3:
		cx = cx0;
		cy = cy0;
		rad = rad0;
		startrender();
		break;
	case 4:
		quit();
	case 5:
		if(baseiter <= 65535/2)
			baseiter *= 2;
		startrender();
		break;
	case 6:
		if(baseiter >= 2)
			baseiter /= 2;
		startrender();
		break;
	}
}

int
notes(void*, char *s)
{
	if(strstr(s, "write on closed pipe") != nil)
		return 1;
	return 0;
}

void
usage(void)
{
	fprint(2, "usage: mandel [-d] [-l] [-o file] [-t tile] [-p depth] [-i iter] [-x re -y im -r radius]\n"
		"	mandel -b [-W width -H height] [-k remotes] [-R renders] [options]\n"
		"	mandel -w\n");
	threadexitsall("usage");
}

void
threadmain(int argc, char **argv)
{
	int work;
	char *s;
	Mouse m;
	Rune r;
	ulong ul;
	Msg *msg;
	Alt a[6];

	memset(a, 0, sizeof a);
	a[0].v = &m;
	a[2].v = &r;
	a[3].v = &msg;
	a[4].v = &ul;
	a[0].op = a[1].op = a[2].op = a[3].op = a[4].op = CHANRCV;
	a[5].op = CHANEND;
	work = 0;
	W = 640;
	H = 480;
	ARGBEGIN{
	case 'w': work = 1; break;
	case 'b': bench = 1; break;
	case 'o': outfile = EARGF(usage()); break;
	case 't': tilesize = atoi(EARGF(usage())); break;
	case 'p': depth = atoi(EARGF(usage())); break;
	case 'i': baseiter = atoi(EARGF(usage())); break;
	case 'x': cx0 = atof(EARGF(usage())); break;
	case 'y': cy0 = atof(EARGF(usage())); break;
	case 'r': rad0 = atof(EARGF(usage())); break;
	case 'W': W = atoi(EARGF(usage())); break;
	case 'H': H = atoi(EARGF(usage())); break;
	case 'k': nremote = atoi(EARGF(usage())); break;
	case 'R': nrenders = atoi(EARGF(usage())); break;
	case 'l': localonly = 1; break;
	case 'L': nolocal = 1; break;
	case 'd': debug = 1; break;
	default: usage();
	}ARGEND
	if(argc != 0)
		usage();
	if(tilesize < 4 || tilesize > Maxtile || depth < 1 || depth > Maxdepth
	|| baseiter < 1 || baseiter > 65535 || rad0 <= 0)
		usage();
	if((s = readfile("/dev/sysname")) == nil || *s == 0)
		s = sysname();
	mysys = s;
	if(argv0 != nil && argv0[0] == '/')
		prog = argv0;
	if(work){
		workmain();
		return;
	}
	threadnotify(notes, 1);
	cx = cx0;
	cy = cy0;
	rad = rad0;
	initpal();
	msgc = chancreate(sizeof(Msg*), 16);
	tickc = chancreate(sizeof(ulong), 1);
	if(bench){
		if(localonly)
			nremote = 0;
		bwait = now() + 120000;
		a[0].op = a[1].op = a[2].op = CHANNOP;
	}else{
		if(initdraw(nil, nil, "mandel") < 0)
			sysfatal("initdraw: %r");
		if((mctl = initmouse(nil, screen)) == nil)
			sysfatal("initmouse: %r");
		if((kctl = initkeyboard(nil)) == nil)
			sysfatal("initkeyboard: %r");
		a[0].c = mctl->c;
		a[1].c = mctl->resizec;
		a[2].c = kctl->c;
		initdrawing();
		items[1] = localonly ? "whole grid" : "local only";
	}
	a[3].c = msgc;
	a[4].c = tickc;
	layout();
	if(!nolocal)
		lookup(mysys, 1)->ingrid = 1;
	gridscan();
	proccreate(tickproc, nil, 8*1024);
	if(!bench)
		startrender();
	for(;;){
		switch(alt(a)){
		case 0:
			if(m.buttons & 1)
				zoomin(m);
			else if(m.buttons & 2)
				zoomout(m);
			else if(m.buttons & 4)
				toggle(menuhit(3, mctl, &menu, nil));
			break;
		case 1:
			if(getwindow(display, Refnone) < 0)
				sysfatal("getwindow: %r");
			layout();
			startrender();
			break;
		case 2:
			switch(r){
			case 'a': toggle(0); break;
			case 'l': toggle(1); break;
			case 'n': toggle(2); break;
			case '+': toggle(5); break;
			case '-': toggle(6); break;
			case 'r': toggle(3); break;
			case 'q': case Kdel: quit();
			}
			break;
		case 3:
			domsg(msg);
			break;
		case 4:
			tick();
			break;
		}
	}
}
