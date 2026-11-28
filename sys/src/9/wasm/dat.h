/* SPDX-License-Identifier: MIT */
/*
 * Time.
 *
 * HZ should divide 1000 evenly, ideally.
 */
#define	HZ		100			/* clock frequency */
#define	MS2HZ		(1000/HZ)		/* millisec per clock tick */
#define	TK2SEC(t)	((t)/HZ)		/* ticks to seconds */

enum {
	Mhz	= 1000 * 1000,
};

typedef struct Conf	Conf;
typedef struct Confmem	Confmem;
typedef struct FPalloc	FPalloc;
typedef struct FPsave	FPsave;
typedef struct PFPU	PFPU;
typedef struct ISAConf	ISAConf;
typedef struct Label	Label;
typedef struct MMMU	MMMU;
typedef struct Mach	Mach;
typedef struct Page	Page;
typedef struct PhysUart	PhysUart;
typedef struct Pcidev	Pcidev;
typedef struct PMMU	PMMU;
typedef struct Proc	Proc;
typedef u64int		PTE;
typedef struct Uart	Uart;
typedef struct Ureg	Ureg;
typedef uvlong		Tval;
typedef void		KMap;

#pragma incomplete Pcidev
#pragma incomplete Ureg

#define MAXSYSARG	5	/* for mount(fd, mpt, flag, arg, srv) */

/*
 *  parameters for sysproc.c
 */
#define AOUT_MAGIC	(R_MAGIC)

/*
 * Proc.errlab[] are setjmp buffers (wasm SjLj, decision 4).
 * Proc.sched names how the Proc's kernel stack starts: its JSPI
 * stack id is Proc.index+1 (stack 0 is the boot/scheduler stack),
 * and an unstarted stack enters entry() through proc_entry.
 */
struct Label
{
	union {
		jmp_buf	jb;
		struct {
			void	(*entry)(void);
		};
	};
};

struct FPsave
{
	uvlong	regs[32][2];

	ulong	control;
	ulong	status;
};

struct FPalloc
{
	union { FPsave; FPsave	FPsave; };

	FPalloc	*link;	/* when context nests */
};

/*
 * A user Proc's whole CPU state, FP included, is kwemu's struct kw_regs
 * (kw.h), kept here; there is no lazy FP.  fpsave stacks the FP state
 * saved for note handlers (fpunotify/fpunoted).
 */
struct PFPU
{
	int	fpstate;
	FPalloc	*fpsave;
	uvlong	kwregs[100] __attribute__((aligned(16)));
};

enum
{
	FPinit,
	FPactive,
	FPprotected,
	FPinactive,		/* fpsave valid when fpstate >= FPincative */

	/* bits or'd with the state */
	FPnotify = 0x100,
};

struct Confmem
{
	uintptr	base;
	ulong	npage;
	uintptr	limit;
	uintptr	kbase;
	uintptr	klimit;
};

struct Conf
{
	ulong	nmach;		/* processors */
	ulong	nproc;		/* processes */
	Confmem	mem[1];		/* physical memory */
	ulong	npage;		/* total physical pages of memory */
	ulong	upages;		/* user page pool */
	ulong	copymode;	/* 0 is copy on write, 1 is copy on reference */
	ulong	ialloc;		/* max interrupt time allocation in bytes */
	ulong	pipeqsize;	/* size in bytes of pipe queues */
	ulong	nimage;		/* number of page cache image headers */
	ulong	nswap;		/* number of swap pages */
	int	nswppo;		/* max # of pageouts per segment pass */
	int	monitor;	/* flag */
};

/*
 *  MMU stuff in Mach.
 */
struct MMMU
{
	uintptr	mmupgd;		/* root kwemu runs on now; 0 none */
};

/*
 *  MMU stuff in proc
 */
#define NCOLOR	1

struct PMMU
{
	Page	*mmuroot;	/* Sv48 root table (kwemu's format) */
	Page	*mmuused;	/* the other table pages */
	Page	*mmufree;	/* table pages kept for reuse */
};

#include "../port/portdat.h"

struct Mach
{
	int	machno;			/* physical id of processor */
	uintptr	splpc;			/* pc of last caller to splhi */
	Proc*	proc;			/* current process on this processor */

	MMMU;

	PMach;

	uintptr	stack;			/* bottom of the boot stack */
	int	spl;			/* interrupts off (splhi) */
	int	inclock;		/* in clockpoll */

	int	fpstate;
	FPalloc	*fpsave;

	int	cputype;
	ulong	delayloop;
};

typedef struct Active Active;
struct Active
{
	char	machs[MAXMACH];		/* active CPUs */
	int	exiting;		/* shutdown */
};
extern Active active;

#define MACHP(n)	(&mach0)

extern Mach mach0;
extern Mach *m;
extern Proc *up;

/*
 *  a parsed plan9.ini line
 */
#define NISAOPT		8

struct ISAConf {
	char	*type;
	uvlong	port;
	int	irq;
	ulong	dma;
	ulong	mem;
	ulong	size;
	ulong	freq;

	int	nopt;
	char	*opt[NISAOPT];
};

#define DBGFLG		(0)

extern int vflag;
extern char dbgflg[256];

#define dbgprint	print		/* for now */

/*
 *  hardware info about a device (devsd's legacy config)
 */
typedef struct {
	ulong	port;
	int	size;
} Devport;

struct DevConf
{
	ulong	intnum;			/* interrupt number */
	char	*type;			/* card type, malloced */
	int	nports;			/* Number of ports */
	Devport	*ports;			/* The ports themselves */
};
