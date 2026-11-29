/* SPDX-License-Identifier: MIT */
#include "../port/portfns.h"

/*
 * Host imports (module 9back, AGENTS.md "Host interface").
 * Pointers cross as u32.
 */
#define HOSTIMPORT(n)	__attribute__((import_module("9back"), import_name(#n)))
HOSTIMPORT(host_log)	void	host_log(u32int, u32int);
HOSTIMPORT(host_panic)	void	host_panic(u32int, u32int);
HOSTIMPORT(host_exit)	void	host_exit(int);
HOSTIMPORT(host_now)	double	host_now(void);
HOSTIMPORT(host_wallclock)	double	host_wallclock(void);
HOSTIMPORT(host_random)	void	host_random(u32int, u32int);
HOSTIMPORT(host_cons_read)	int	host_cons_read(u32int, u32int);
HOSTIMPORT(host_idle)	void	host_idle(double);
HOSTIMPORT(host_yield)	int	host_yield(void);
HOSTIMPORT(host_switch)	void	host_switch(int, int);
HOSTIMPORT(host_stack_free)	void	host_stack_free(int);
HOSTIMPORT(host_conf)	int	host_conf(u32int, u32int);
#define HOSTPTR(p)	((u32int)(uintptr)(p))

/* IRQ word bits (hostirq) */
enum {
	IRQcons	= 1<<0,
	IRQhost9p	= 1<<1,
	IRQether	= 1<<2,
	IRQinput	= 1<<3,	/* screen nodes: mouse, scancodes, text */
};
extern u32int hostirqs;

/*
 * waserror()/error() are setjmp/longjmp (LLVM wasm SjLj); the
 * label must be set in the caller's own frame, hence macros.
 */
extern	int	setjmp(jmp_buf) __attribute__((returns_twice));
extern	_Noreturn void	longjmp(jmp_buf, int);
#define	setlabel(l)	setjmp((l)->jb)
#define	gotolabel(l)	longjmp((l)->jb, 1)

/* lock.c */
extern int tas(void *);
extern int cmpswap(long*, long, long);
extern void coherence(void);
extern uvlong vcycles(void);
#define cycles(ip) (*(ip) = vcycles())
extern int splfhi(void);
extern void splflo(void);

/* stack.c: kernel stacks (decision 5) */
extern void kswitch(int, int);
extern void stackcheck(Proc*);
extern void stackfree(Proc*);
extern int stackid(Proc*);

/* clock.c */
extern void clockinit(void);
extern void clockpoll(void);
extern void clockpoll1(Ureg*);
extern void clockshutdown(void);
extern void idlehands(void);

/* host.c */
extern void hostpoll(void);
extern void hostprint(char*, int);
extern void hostpanic(char*);
extern void hostrandom(void*, ulong);
extern _Noreturn void halt(void);

/* uartwasm.c */
extern void uartconsinit(void);
extern void uartwasmintr(void);
extern int uartwasmhold;

/* devhost9p.c, selftest9p.c */
extern void host9pintr(void);
extern void selftest9p(void);

/* etherwasm.c */
extern void etherwasmintr(void);

/* screen.c, devkbd.c */
extern void screeninit(void);
extern int screenpresent(void);
extern void screenmouseintr(void);
extern void kbdwasmintr(void);

/* main.c */
extern char *getconf(char *name);
extern void setconfenv(void);
extern void writeconf(void);
extern void bootargsinit(void);
extern int isaconfig(char*, int, ISAConf*);
extern void links(void);
extern void selftest(void);
extern void selftestsec(void);
extern void selftestip(void);

/* trap.c, mmu.c: user mode on kwemu */
extern void trapinit(void);
extern void slicewake(void);
extern void fpuread(Proc*, FPsave*);
extern void fpuwrite(Proc*, FPsave*);
extern void mmuflushva(uintptr);
extern void checkmmu(uintptr, uintptr);
extern int userureg(Ureg*);
extern void evenaddr(uintptr);
extern void setkernur(Ureg*, Proc*);
extern void procfork(Proc*);
extern void procsetup(Proc*);
extern void procsave(Proc*);
extern void procrestore(Proc *);
extern void dumpstack(void);
extern void dumpregs(Ureg*);
extern void touser(uintptr);

/* mmu */
#define	getpgcolor(a)	0
extern uintptr paddr(void*);
#define PADDR(a) paddr((void*)(a))
extern uintptr cankaddr(uintptr);
extern void* kaddr(uintptr);
#define KADDR(a) kaddr(a)
extern void kmapinval(void);
#define	VA(k)	((uintptr)(k))
extern KMap *kmap(Page*);
extern void kunmap(KMap*);
extern void* vmap(uvlong, vlong);
extern void vunmap(void*, vlong);
