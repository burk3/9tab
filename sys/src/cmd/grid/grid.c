/* SPDX-License-Identifier: MIT */
/*
 * grid: the nodes of a 9back grid, one row each, from /lib/ndb/grid
 * (written by the first node's host as nodes come and go: sys=, ip=,
 * role=first|cpu|term).  Button 1 on a first or cpu row opens a rio
 * window with rcpu -h on that node; button 3 there gives a menu
 * (shell, stats).  Terminals serve nothing: their rows are shown, greyed,
 * and do nothing.  The row of the node grid runs on has a mark.
 */
#include <u.h>
#include <libc.h>
#include <draw.h>
#include <event.h>
#include <keyboard.h>
#include <bio.h>
#include <ndb.h>
#include <ip.h>

typedef struct Node Node;
struct Node {
	char	*name;
	char	*ip;
	char	*role;
	int	self;
	Rectangle r;
};

enum {
	Margin	= 6,	/* round the window's contents */
	Gap	= 4,	/* between rows */
	Vpad	= 5,	/* above and below a row's text */
	Hpad	= 8,	/* inside a row, left and right */
	Colgap	= 12,	/* between columns */
	Nnode	= 254,
};

enum {
	Shell,
	Stats,
};

char	*file = "/lib/ndb/grid";
Node	node[Nnode];
int	nnode;
int	pressed = -1;
char	mysys[64];
char	myip[64];
Qid	fqid;
long	fmtime;
vlong	flength;
int	fok;
int	nopen;

Image	*back;		/* the window */
Image	*rowcol;	/* a row that opens a shell */
Image	*rowedge;
Image	*downcol;	/* the same, pressed */
Image	*deadcol;	/* a terminal's row */
Image	*deadedge;
Image	*grey;		/* secondary text */
Image	*rolecol;

char	*menustr[] = { "shell", "stats", nil };
Menu	menu = { menustr };

char*
estrdup(char *s)
{
	s = strdup(s);
	if(s == nil)
		sysfatal("out of memory");
	return s;
}

int
clickable(Node *n)
{
	return strcmp(n->role, "first") == 0 || strcmp(n->role, "cpu") == 0;
}

/* a name that may go into a command line as it is */
int
goodname(char *s)
{
	if(*s == 0 || strlen(s) > 63)
		return 0;
	for(; *s; s++)
		if(!(*s >= 'a' && *s <= 'z' || *s >= 'A' && *s <= 'Z' || *s >= '0' && *s <= '9' || *s == '-' || *s == '_' || *s == '.'))
			return 0;
	return 1;
}

void
clearnodes(void)
{
	int i;

	for(i=0; i<nnode; i++){
		free(node[i].name);
		free(node[i].ip);
		free(node[i].role);
	}
	nnode = 0;
}

void
readself(void)
{
	int fd, n;
	uchar ip[IPaddrlen];

	if(mysys[0] == 0 && (fd = open("/dev/sysname", OREAD)) >= 0){
		n = read(fd, mysys, sizeof mysys - 1);
		if(n < 0)
			n = 0;
		mysys[n] = 0;
		close(fd);
	}
	myip[0] = 0;
	if(myipaddr(ip, "/net") >= 0 && ipcmp(ip, IPnoaddr) != 0 && ipcmp(ip, v4prefix) != 0)
		snprint(myip, sizeof myip, "%I", ip);
}

void
readgrid(void)
{
	Ndb *db;
	Ndbtuple *t, *s, *r, *a;
	Node *n;

	clearnodes();
	readself();
	db = ndbopen(file);
	if(db == nil)
		return;
	while((t = ndbparse(db)) != nil){
		s = ndbfindattr(t, t, "sys");
		a = ndbfindattr(t, t, "ip");
		r = ndbfindattr(t, t, "role");
		if(s != nil && goodname(s->val) && nnode < Nnode){
			n = &node[nnode++];
			n->name = estrdup(s->val);
			n->ip = estrdup(a != nil ? a->val : "");
			n->role = estrdup(r != nil ? r->val : "");
			if(myip[0] != 0)
				n->self = strcmp(n->ip, myip) == 0;
			else
				n->self = strcmp(n->name, mysys) == 0;
		}
		ndbfree(t);
	}
	ndbclose(db);
}

/* has the file changed since it was last read? */
int
changed(void)
{
	Dir *d;
	int c;

	d = dirstat(file);
	if(d == nil){
		c = fok;
		fok = 0;
		return c;
	}
	c = !fok || d->qid.path != fqid.path || d->qid.vers != fqid.vers
		|| d->mtime != fmtime || d->length != flength;
	fok = 1;
	fqid = d->qid;
	fmtime = d->mtime;
	flength = d->length;
	free(d);
	return c;
}

/* draw s within width w at p, cut short with an ellipsis */
void
fitstring(Image *dst, Point p, Image *c, char *s, int w)
{
	int n, ew;
	Rune *r;

	if(w <= 0)
		return;
	if(stringwidth(font, s) <= w){
		string(dst, p, c, ZP, font, s);
		return;
	}
	ew = runestringwidth(font, L"…");
	r = runesmprint("%s", s);
	if(r == nil)
		return;
	for(n = runestrlen(r); n > 0 && runestringnwidth(font, r, n) + ew > w; n--)
		;
	p = runestringn(dst, p, c, ZP, font, r, n);
	if(ew <= w - runestringnwidth(font, r, n))
		runestring(dst, p, c, ZP, font, L"…");
	free(r);
}

int
rowheight(void)
{
	return font->height + 2*Vpad;
}

/* where the rows go; the header's rectangle in *h (empty without one) */
void
geometry(Rectangle *h)
{
	Rectangle r;
	int i, y, dy;

	r = insetrect(screen->r, Margin);
	dy = rowheight();
	*h = Rect(r.min.x, r.min.y, r.max.x, r.min.y);
	/* a header when there is room for it and a row */
	if(Dy(r) >= font->height + Gap + dy){
		h->max.y = r.min.y + font->height;
		r.min.y = h->max.y + Gap;
	}
	y = r.min.y;
	for(i=0; i<nnode; i++){
		if(y + dy > r.max.y)
			node[i].r = ZR;
		else
			node[i].r = Rect(r.min.x, y, r.max.x, y + dy);
		y += dy + Gap;
	}
}

void
drawrow(int i)
{
	Node *n;
	Rectangle r;
	Image *bg, *edge, *fg, *fg2;
	Point p;
	int x, x1, mark, namew, rolew, ipw, w, k;

	n = &node[i];
	r = n->r;
	if(Dx(r) <= 0 || Dy(r) <= 0)
		return;
	if(!clickable(n)){
		bg = back;
		edge = deadedge;
		fg = grey;
		fg2 = grey;
	}else if(i == pressed){
		bg = downcol;
		edge = downcol;
		fg = display->white;
		fg2 = display->white;
	}else{
		bg = rowcol;
		edge = rowedge;
		fg = display->black;
		fg2 = rolecol;
	}
	draw(screen, r, bg, nil, ZP);
	border(screen, r, 1, edge, ZP);

	/* the columns: mark, name, role, address; address then role go when there is no room */
	mark = font->height;
	namew = 0;
	for(k=0; k<nnode; k++)
		if((w = stringwidth(font, node[k].name)) > namew)
			namew = w;
	rolew = stringwidth(font, "first");
	ipw = stringwidth(font, "10.9.0.255");
	w = Dx(r) - 2*Hpad - mark;
	if(namew + Colgap + rolew + Colgap + ipw > w)
		ipw = 0;
	if(namew + Colgap + rolew > w)
		rolew = 0;
	x = r.min.x + Hpad;
	p = Pt(x, r.min.y + (Dy(r) - font->height)/2);
	if(n->self)
		fillellipse(screen, Pt(x + mark/3, r.min.y + Dy(r)/2), mark/5, mark/5, fg, ZP);
	x += mark;
	x1 = r.max.x - Hpad;
	if(ipw > 0){
		w = stringwidth(font, n->ip);
		string(screen, Pt(x1 - w, p.y), fg2, ZP, font, n->ip);
		x1 -= ipw + Colgap;
	}
	if(rolew > 0){
		string(screen, Pt(x1 - rolew, p.y), fg2, ZP, font, n->role);
		x1 -= rolew + Colgap;
	}
	fitstring(screen, Pt(x, p.y), fg, n->name, x1 - x);
}

void
redraw(void)
{
	Rectangle h;
	char buf[64];
	int i, w, more;

	geometry(&h);
	draw(screen, screen->r, back, nil, ZP);
	if(Dy(h) > 0){
		string(screen, h.min, display->black, ZP, font, "grid");
		if(fok)
			snprint(buf, sizeof buf, "%d node%s", nnode, nnode == 1 ? "" : "s");
		else
			snprint(buf, sizeof buf, "no %s", file);
		w = stringwidth(font, buf);
		if(stringwidth(font, "grid") + Colgap + w <= Dx(h))
			string(screen, Pt(h.max.x - w, h.min.y), grey, ZP, font, buf);
	}
	more = 0;
	for(i=0; i<nnode; i++)
		if(Dx(node[i].r) > 0)
			drawrow(i);
		else
			more++;
	if(more > 0 && Dy(h) > 0){
		/* the header says how many are not shown */
		snprint(buf, sizeof buf, "%d more below", more);
		w = stringwidth(font, buf);
		if(stringwidth(font, "grid") + Colgap + w <= Dx(h)){
			draw(screen, Rect(h.min.x + stringwidth(font, "grid"), h.min.y, h.max.x, h.max.y), back, nil, ZP);
			string(screen, Pt(h.max.x - w, h.min.y), grey, ZP, font, buf);
		}
	}
	flushimage(display, 1);
}

void
eresized(int new)
{
	if(new && getwindow(display, Refnone) < 0)
		sysfatal("can't reattach to window: %r");
	redraw();
}

/* a new window's rectangle on rio's screen: most of a phone's, a part of a desktop's */
Rectangle
newrect(int dx, int dy)
{
	Rectangle s, r;
	int off;

	s = insetrect(display->image->r, 4);
	if(dx > Dx(s))
		dx = Dx(s);
	if(dy > Dy(s))
		dy = Dy(s);
	off = 24 * (nopen++ % 8);
	r = Rect(0, 0, dx, dy);
	r = rectaddpt(r, Pt(s.min.x + (Dx(s) - dx)/4 + off, s.min.y + (Dy(s) - dy)/3 + off));
	if(r.max.x > s.max.x)
		r = rectaddpt(r, Pt(s.max.x - r.max.x, 0));
	if(r.max.y > s.max.y)
		r = rectaddpt(r, Pt(0, s.max.y - r.max.y));
	return r;
}

/* rio's own way: a new window through wctl, running the command */
void
open1(char *name, int what)
{
	Rectangle r;
	char *cmd;
	int fd;

	if(!goodname(name))
		return;
	if(what == Stats){
		r = newrect(420, 220);
		cmd = smprint("stats -lmisce %s", name);
	}else{
		r = newrect(640, 420);
		cmd = smprint("rcpu -h %s", name);
	}
	if(cmd == nil)
		return;
	fd = open("/dev/wctl", OWRITE);
	if(fd < 0){
		fprint(2, "grid: /dev/wctl: %r\n");
		free(cmd);
		return;
	}
	if(fprint(fd, "new -r %d %d %d %d %s", r.min.x, r.min.y, r.max.x, r.max.y, cmd) < 0)
		fprint(2, "grid: new window: %r\n");
	close(fd);
	free(cmd);
}

int
rowat(Point p)
{
	int i;

	for(i=0; i<nnode; i++)
		if(ptinrect(p, node[i].r))
			return i;
	return -1;
}

void
show(int i, int down)
{
	pressed = down ? i : -1;
	drawrow(i);
	flushimage(display, 1);
}

/* the buttons went down on a row; act when they come up on it, as rio's menus do */
void
click(Mouse m)
{
	char name[64];
	int i, b, in, k;

	b = m.buttons & 7;
	i = rowat(m.xy);
	if(i < 0 || !clickable(&node[i]) || b != 1 && b != 4){
		while(m.buttons)
			m = emouse();
		return;
	}
	snprint(name, sizeof name, "%s", node[i].name);
	if(b == 4){
		show(i, 1);
		k = emenuhit(3, &m, &menu);
		show(i, 0);
		if(k >= 0)
			open1(name, k);
		return;
	}
	show(i, 1);
	for(;;){
		m = emouse();
		if((m.buttons & 7) != b)
			break;
		in = ptinrect(m.xy, node[i].r);
		if(in != (pressed == i))
			show(i, in);
	}
	in = m.buttons == 0 && ptinrect(m.xy, node[i].r);
	if(pressed == i)
		show(i, 0);
	while(m.buttons)
		m = emouse();
	if(in)
		open1(name, Shell);
}

Image*
col(ulong rgba)
{
	Image *i;

	i = allocimage(display, Rect(0,0,1,1), screen->chan, 1, rgba);
	if(i == nil)
		sysfatal("allocimage: %r");
	return i;
}

void
usage(void)
{
	fprint(2, "usage: grid [-f font] [file]\n");
	exits("usage");
}

void
main(int argc, char **argv)
{
	char *fontname;
	ulong timer;
	Event e;

	fontname = nil;
	ARGBEGIN{
	case 'f':
		fontname = EARGF(usage());
		break;
	default:
		usage();
	}ARGEND
	if(argc > 1)
		usage();
	if(argc == 1)
		file = argv[0];

	fmtinstall('I', eipfmt);
	if(initdraw(nil, fontname, "grid") < 0)
		sysfatal("initdraw: %r");
	back = display->white;
	rowcol = allocimagemix(display, DPalebluegreen, DWhite);
	rowedge = col(0x7FB2B2FF);
	downcol = col(0x2D6E6EFF);
	deadedge = col(0xDDDDDDFF);
	grey = col(0x8C8C8CFF);
	rolecol = col(0x3F6060FF);
	if(rowcol == nil)
		sysfatal("allocimage: %r");

	changed();
	readgrid();
	redraw();
	einit(Emouse|Ekeyboard);
	timer = etimer(0, 1000);
	for(;;){
		switch(eread(Emouse|Ekeyboard|timer, &e)){
		case Ekeyboard:
			if(e.kbdc == Kdel || e.kbdc == 'q')
				exits(nil);
			break;
		case Emouse:
			if(e.mouse.buttons)
				click(e.mouse);
			break;
		default:
			if(changed()){
				readgrid();
				redraw();
			}
			break;
		}
	}
}
