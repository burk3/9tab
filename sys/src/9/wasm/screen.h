/* SPDX-License-Identifier: MIT */
/* The screen, mouse and cursor of a node whose host supplies a screen (screen.c). */

/* devmouse.c */
typedef struct Cursor Cursor;
extern Cursor cursor;
extern void mousetrack(int, int, int, ulong);
extern void absmousetrack(int, int, int, ulong);
extern Point mousexy(void);

extern void mouseaccelerate(int);
extern int m3mouseputc(Queue*, int);
extern int m5mouseputc(Queue*, int);
extern int mouseputc(Queue*, int);
extern void mouseresize(void);
extern void mouseredraw(void);

/* screen.c */
extern void	mousectl(Cmdbuf*);
extern void	blankscreen(int);
extern void	flushmemscreen(Rectangle);
extern Memdata*	attachscreen(Rectangle*, ulong*, int*, int*, int*);
extern void	cursoron(void);
extern void	cursoroff(void);
extern void	setcursor(Cursor*);
extern void	getcolor(ulong, ulong*, ulong*, ulong*);
extern int	setcolor(ulong, ulong, ulong, ulong);

/* devdraw.c */
extern QLock	drawlock;
extern void	deletescreenimage(void);
extern void	resetscreenimage(void);

#define ishwimage(i)	1		/* for ../port/devdraw.c */
