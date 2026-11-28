/* SPDX-License-Identifier: MIT */
/*
 * Kernel stacks (AGENTS.md decision 5).  Every Proc runs on its own
 * JSPI stack, id Proc.index+1; stack 0 is the boot stack, on which
 * the scheduler runs.  kswitch is the only way between stacks: the
 * suspending import host_switch parks the current stack and resumes
 * (or, for an unstarted id, starts through the promising export
 * proc_entry, ../../../../wasm/rt/stack.S) the next.
 *
 * clang's shadow stack (__stack_pointer) is per stack too: a Proc's
 * is the KSTACK bytes below the Proc structure, with a canary at the
 * bottom; the boot stack is the linker's (__stack_low..__stack_high).
 */
#include "u.h"
#include "../port/lib.h"
#include "mem.h"
#include "dat.h"
#include "fns.h"
#include "ureg.h"

extern uintptr getsp(void);
extern void setsp(uintptr);
extern char __stack_low[], __stack_high[];

uintptr procentrysp(int);
ulong stackused(Proc*);

enum {
	Stackpaint	= 0xa5,	/* unused kernel stack */
};
void procentry(int);

static Proc*
stackproc(int id)
{
	Proc *p;

	if(id <= 0 || id > conf.nproc || (p = proctab(id-1)) == nil)
		panic("stackproc: bad stack id %d", id);
	return p;
}

static uvlong*
canary(Proc *p)
{
	return (uvlong*)((uchar*)p - KSTACK);
}

int
stackid(Proc *p)
{
	return p->index + 1;
}

/*
 * Suspend stack from, run stack to.  Returns when some stack
 * switches back to from.  The shadow-stack pointer is the caller's
 * again on return; nothing here may use the shadow stack between
 * the call and setsp.
 */
__attribute__((noinline)) void
kswitch(int from, int to)
{
	uintptr sp;

	sp = getsp();
	host_switch(from, to);
	setsp(sp);
}

/* proc_entry: the top of the new stack's shadow stack */
uintptr
procentrysp(int id)
{
	return STACKALIGN((uintptr)stackproc(id));
}

/* proc_entry: first code on a new stack */
void
procentry(int id)
{
	Proc *p;

	p = stackproc(id);
	if(p != up)
		panic("procentry: stack %d is not up (%#p)", id, up);
	if(p->sched.entry == nil)
		panic("procentry: stack %d has no entry", id);
	(*p->sched.entry)();
	panic("procentry: %s %lud returned", p->text, p->pid);
}

/*
 * Check the running Proc's stack canary and stack pointer.
 */
void
stackcheck(Proc *p)
{
	uintptr sp, lo;

	if(*canary(p) != STACKCANARY)
		panic("kernel stack overflow: %s %lud canary %#llux", p->text, p->pid, *canary(p));
	/* on its own stack: keep a margin for the panic itself */
	sp = getsp();
	lo = (uintptr)canary(p);
	if(sp >= lo && sp <= (uintptr)p && sp < lo + 1024)
		panic("kernel stack: %s %lud sp %#p within 1K of the bottom %#p", p->text, p->pid, sp, lo);
}

/* p is Moribund: its stack never runs again */
void
stackfree(Proc *p)
{
	stackused(p);
	host_stack_free(stackid(p));
	p->sched.entry = nil;
}

/*
 * The deepest a kernel stack has been (high-water mark of the paint
 * kprocchild puts down); "kstackreport" in the boot configuration
 * prints every new maximum.
 */
ulong kstackmax;

ulong
stackused(Proc *p)
{
	uchar *lo, *a;
	ulong n;
	static int report = -1;

	lo = (uchar*)canary(p) + sizeof(uvlong);
	for(a = lo; a < (uchar*)p && *a == Stackpaint; a++)
		;
	n = (uchar*)p - a;
	if(n > kstackmax){
		kstackmax = n;
		if(report < 0)
			report = getconf("kstackreport") != nil;
		if(report)
			iprint("kstack: new maximum %lud bytes (%s)\n", n, p->text);
	}
	return n;
}

/*
 * A new Proc starts at entry on a fresh stack.
 */
void
kprocchild(Proc *p, void (*entry)(void))
{
	memset((uchar*)canary(p) + sizeof(uvlong), Stackpaint, KSTACK - sizeof(uvlong));
	*canary(p) = STACKCANARY;
	p->sched.entry = entry;
}

/* the boot stack's canary, set by main */
void
bootstackinit(void)
{
	*(uvlong*)__stack_low = STACKCANARY;
}

void
bootstackcheck(void)
{
	if(*(uvlong*)__stack_low != STACKCANARY)
		panic("boot stack overflow");
}
