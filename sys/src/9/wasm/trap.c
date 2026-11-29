/* SPDX-License-Identifier: MIT */
/*
 * User mode (AGENTS.md decision 6): a Proc in user mode sits in
 * userloop on its own kernel stack, running its arm64 code with
 * kwemu's kw_run and handling each event as 9front arm64's trap.c
 * handles the exception: system calls, faults, notes.  The budget is
 * the preemption: a slice is the CPU's next budget instructions of
 * user code, whatever process runs them and however many system calls
 * come between, and the budget follows the CPU's speed so that a busy
 * slice takes about Slicens.  At each slice end the clock and the IRQ
 * word are polled, the host gives its event loop a turn when one is
 * due (host_yield: the host keeps the time of turns), and the
 * scheduler may run something else.
 *
 * A Proc's user registers are its struct kw_regs (Proc.kwregs, FP
 * included).  While the kernel handles an event they are also in the
 * Ureg of userloop's frame (up->dbgreg), arm64's layout, which the
 * portable code and /proc/n/regs use; it goes back to kw_regs before
 * kw_run.
 */
#include "u.h"
#include "../port/lib.h"
#include "mem.h"
#include "dat.h"
#include "fns.h"
#include "../port/error.h"
#include <tos.h>
#include "ureg.h"
#include "kw.h"

/* SPSR bits user can modify */
#define USPSRMASK	(0xFULL<<28)

enum {
	Slicens	= 500000,	/* a busy slice, ns */
	Minbudget	= 5000,	/* instructions in a slice */
	Maxbudget	= 8000000,

	/* Ureg.type, ESR-style (emu/KERNEL.md) */
	EcSvc	= 0x15,
	EcIabt	= 0x20,
	EcPcalign	= 0x22,
	EcDabt	= 0x24,
	EcBrk	= 0x3C,
};

static uchar kwcpustore[KW_CPU_SIZE] __attribute__((aligned(4096)));
struct kw_cpu *kwcpu;
static uvlong budget = 1000000;	/* instructions in a slice */
static uvlong slicestart;	/* fastticks: the slice began (or the CPU last woke) */

static char *traps[64] = {
	[0x00]	"sys: trap: unknown",
	[0x01]	"sys: trap: WFI or WFE instruction execution",
	[0x0E]	"sys: trap: illegal execution state",
	[0x18]	"sys: trap: illegal MSR/MRS access",
	[0x22]	"sys: trap: misaligned pc",
	[0x26]	"sys: trap: stack pointer misaligned",
	[0x30]	"sys: breakpoint",
	[0x32]	"sys: software step",
	[0x34]	"sys: watchpoint",
	[0x3C]	"sys: breakpoint",
};

void
trapinit(void)
{
	if(kw_abi_version() != KW_ABI_VERSION)
		panic("kwemu ABI %ud, kernel built for %d", kw_abi_version(), KW_ABI_VERSION);
	kwcpu = (struct kw_cpu*)kwcpustore;
	kw_cpu_init(kwcpu);
	kwcpu->phys_base = 0;
	kwcpu->irq_pending = &hostirqs;
	kwcpu->budget = budget;
	m->mmupgd = 0;
}

static void
regs2ureg(struct kw_regs *r, Ureg *u)
{
	memmove(u, r, offsetof(Ureg, psr));	/* r0..r30, sp, pc: same layout */
	u->psr = r->nzcv;
	u->type = 0;
}

static void
ureg2regs(Ureg *u, struct kw_regs *r)
{
	memmove(r, u, offsetof(Ureg, psr));
	r->nzcv = u->psr & USPSRMASK;
}

int
userureg(Ureg* ureg)
{
	return (ureg->psr & 15) == 0;
}

uintptr
userpc(void)
{
	if(up == nil || up->dbgreg == nil)
		return 0;
	return up->dbgreg->pc;
}

uintptr
dbgpc(Proc *p)
{
	Ureg *ur;

	ur = p->dbgreg;
	if(ur == nil)
		return 0;
	return ur->pc;
}

void
evenaddr(uintptr addr)
{
	if(addr & 3){
		postnote(up, 1, "sys: odd address", NDebug);
		error(Ebadarg);
	}
}

static void
faultkw(Ureg *ureg, uintptr addr, int read)
{
	if(fault(addr, ureg->pc, read) < 0)
		faultnote("fault", read? "read": "write", addr);
}

void
syscall(Ureg *ureg)
{
	ulong scallnr;

	scallnr = ureg->r0;
	if(dosyscall(scallnr, ureg->sp+BY2WD, &ureg->r0))
		return;	/* noted: the ureg is the noted one; back to user (noteret) */

	if(up->procctl || up->nnote)
		donotify(ureg);

	if(up->delaysched)
		sched();

	kexit(ureg);
}

/*
 * The CPU was idle until now: the slice's time starts again, so that
 * the budget measures only busy time (idlehands).
 */
void
slicewake(void)
{
	slicestart = fastticks(nil);
}

/*
 * The budget for the next slice, from how long this one took: budget
 * instructions in ns, scaled to Slicens, at most a factor of 4 at a
 * time (a slice that compiled code or waited on the host is slow).
 */
static void
slicetime(uvlong ns)
{
	uvlong b;

	if(ns == 0)
		ns = 1;
	b = budget * Slicens / ns;
	if(b > budget*4)
		b = budget*4;
	if(b < budget/4)
		b = budget/4;
	if(b < Minbudget)
		b = Minbudget;
	if(b > Maxbudget)
		b = Maxbudget;
	budget = b;
}

/*
 * The slice ended: take interrupts and timers, give the host a turn
 * when one is due, maybe let another process run.
 */
static void
sliceend(Ureg *ureg)
{
	uvlong now;

	now = fastticks(nil);
	if(now > slicestart)
		slicetime(now - slicestart);
	hostpoll();
	clockpoll1(ureg);
	if(host_yield()){
		hostpoll();
		now = fastticks(nil);
	}
	kwcpu->budget = budget;
	slicestart = now;
	if(up->delaysched || anyhigher()){
		m->readied = nil;
		sched();
	}
}

/* an interrupt is pending: take it, maybe let another process run */
static void
intrend(void)
{
	hostpoll();
	if(up->delaysched || anyhigher()){
		m->readied = nil;
		sched();
	}
}

/*
 * One event of kw_run, as trap() handles an exception from EL0.
 */
static void
event(int ev, Ureg *ureg)
{
	u32int type;
	int read;
	uintptr addr;

	addr = kwcpu->ev.addr;
	type = 0;
	switch(ev){
	case KW_EV_SYSCALL:
		ureg->type = EcSvc<<26;
		syscall(ureg);
		return;
	case KW_EV_FAULT:
		read = kwcpu->ev.access != KW_ACCESS_WRITE;
		if(kwcpu->ev.access == KW_ACCESS_EXEC)
			ureg->type = EcIabt<<26 | 0x07;
		else
			ureg->type = EcDabt<<26 | (read? 0: 1<<6) | 0x07;
		faultkw(ureg, addr, read);
		break;
	case KW_EV_MISALIGNED:
		if(addr == ureg->pc){
			ureg->type = EcPcalign<<26;
			postnote(up, 1, traps[EcPcalign], NDebug);
		} else {
			ureg->type = EcDabt<<26 | 0x21;
			faultnote("fault", "read", addr);	/* alignment fault */
		}
		break;
	case KW_EV_BREAKPOINT:
		ureg->type = (uvlong)EcBrk<<26 | ((kwcpu->ev.insn >> 5) & 0xffff);
		postnote(up, 1, traps[EcBrk], NDebug);
		break;
	case KW_EV_ILLEGAL:
		ureg->type = 0;
		postnote(up, 1, traps[type], NDebug);
		break;
	case KW_EV_BUDGET:
		ureg->type = 1ULL<<32;
		sliceend(ureg);
		break;
	case KW_EV_INTERRUPT:
		ureg->type = 1ULL<<32;
		intrend();
		break;
	default:
		panic("kw_run: event %d", ev);
	}

	splhi();
	if(up->procctl || up->nnote)
		donotify(ureg);
	kexit(ureg);
}

/*
 * Run up in user mode from ureg; never returns.
 */
_Noreturn static void
userloop(Ureg *start)
{
	Ureg ureg;
	struct kw_regs *r;
	int ev;

	r = KWREGS(up);
	ureg = *start;
	up->dbgreg = &ureg;
	for(;;){
		ureg2regs(&ureg, r);
		splhi();
		if(up->mmuroot == nil || m->mmupgd != up->mmuroot->pa)
			mmuswitch(up, 0);
		kw_clear_reservation(kwcpu);
		spllo();
		ev = kw_run(kwcpu, r);
		regs2ureg(r, &ureg);
		kenter(&ureg);
		event(ev, &ureg);
	}
}

void
touser(uintptr sp)
{
	Ureg ureg;

	memset(&ureg, 0, sizeof ureg);
	ureg.sp = sp;
	ureg.pc = UTZERO+0x28;	/* initcode's entry, after its header */
	ureg.psr = 0;
	memset(KWREGS(up), 0, sizeof(struct kw_regs));
	userloop(&ureg);
}

static void
forkret(void)
{
	Ureg ureg;

	regs2ureg(KWREGS(up), &ureg);
	spllo();
	userloop(&ureg);
}

void
forkchild(Proc *p, Ureg *ureg)
{
	struct kw_regs *r;

	if(((uintptr)p->kwregs & 15) != 0)
		panic("forkchild: kw_regs misaligned");
	kprocchild(p, forkret);
	r = KWREGS(p);
	ureg2regs(ureg, r);
	r->x[0] = 0;
}

uintptr
execregs(uintptr entry, int argc, uintptr argv, uintptr tos)
{
	uintptr sp;
	Ureg *ureg;

	sp = argv - BY2WD;
	uptrout(sp, argc);

	ureg = up->dbgreg;
	ureg->sp = sp;
	ureg->pc = entry;
	ureg->link = 0;

	return tos;
}

/*
 * Notes: the arm64 frame, pushed on the user stack through
 * uaccess.c, exactly as sys/src/9/arm64/trap.c lays it out.
 */
uintptr
notify(Ureg *ureg, char *msg)
{
	uintptr sp, nureg;
	char buf[ERRMAX];

	sp = ureg->sp;
	sp -= 256;	/* debugging: preserve context causing problem */
	sp -= sizeof(Ureg);
	sp = STACKALIGN(sp);

	if(!okaddr(sp-ERRMAX-4*BY2WD, sizeof(Ureg)+ERRMAX+4*BY2WD, 1)
	|| ((uintptr) up->notify & 3) != 0
	|| (sp & 7) != 0)
		return 0;

	if(waserror())
		return 0;
	nureg = sp;
	copyout(nureg, ureg, sizeof(Ureg));
	sp -= BY2WD+ERRMAX;
	memset(buf, 0, sizeof buf);
	strncpy(buf, msg, ERRMAX-1);
	copyout(sp, buf, ERRMAX);
	sp -= 3*BY2WD;
	uptrout(sp+2*BY2WD, sp+3*BY2WD);
	uptrout(sp+1*BY2WD, nureg);
	poperror();
	ureg->r0 = nureg;
	ureg->sp = sp;
	ureg->pc = (uintptr)up->notify;
	ureg->link = 0;

	return nureg;
}

int
noted(Ureg *ureg, uintptr oureg, int arg0)
{
	uintptr sp;
	Ureg nureg;

	if((oureg & 7) != 0)
		return -1;
	if(waserror())
		return -1;
	copyin(&nureg, oureg, sizeof(Ureg));
	poperror();

	setregisters(ureg, (char*)ureg, (char*)&nureg, sizeof(Ureg));

	switch(arg0){
	case NCONT: case NRSTR:
		if(!okaddr(ureg->pc, BY2WD, 0)
		|| !okaddr(ureg->sp, BY2WD, 0)
		|| (ureg->pc & 3) != 0 || (ureg->sp & 7) != 0)
			return -1;
		break;
	case NSAVE:
		sp = oureg - 4 * BY2WD - ERRMAX;
		if(!okaddr(ureg->pc, BY2WD, 0)
		|| !okaddr(sp, 4 * BY2WD, 1)
		|| (nureg.pc & 3) != 0 || (sp & 7) != 0)
			return -1;
		if(waserror())
			return -1;
		uptrout(sp+BY2WD, oureg);
		uptrout(sp, 0);
		poperror();
		ureg->sp = sp;
		ureg->r0 = oureg;
		break;
	}
	return 0;
}

void
setregisters(Ureg* ureg, char* pureg, char* uva, int n)
{
	uvlong v;

	v = ureg->psr;
	memmove(pureg, uva, n);
	ureg->psr = (ureg->psr & USPSRMASK) | (v & ~USPSRMASK);
}

void
setkernur(Ureg *ureg, Proc *p)
{
	memset(ureg, 0, sizeof(*ureg));
	ureg->pc = (uintptr)p->sched.entry;
	ureg->sp = (uintptr)p;
	ureg->link = (uintptr)sched;
	ureg->psr = 5;	/* EL1h: not user */
}

void
setupwatchpts(Proc*, Watchpt*, int n)
{
	if(n > 0)
		error("no watchpoints");
}

void
callwithureg(void (*fn)(Ureg*))
{
	Ureg ureg;

	memset(&ureg, 0, sizeof ureg);
	ureg.psr = 5;
	(*fn)(&ureg);
}

void
dumpstack(void)
{
	iprint("dumpstack: no stack walk on wasm; see the host's trap trace\n");
}

void
dumpregs(Ureg *ureg)
{
	u64int *r;
	int i, x;

	x = splhi();
	if(up != nil)
		iprint("cpu%d: dumpregs ureg %#p process %lud: %s\n", m->machno, ureg,
			up->pid, up->text);
	else
		iprint("cpu%d: dumpregs ureg %#p\n", m->machno, ureg);
	r = &ureg->r0;
	for(i = 0; i < 30; i += 3)
		iprint("R%d %.16llux  R%d %.16llux  R%d %.16llux\n", i, r[i], i+1, r[i+1], i+2, r[i+2]);
	iprint("PC %#p  SP %#p  LR %#p  PSR %llux  TYPE %llux\n",
		ureg->pc, ureg->sp, ureg->link,
		ureg->psr, ureg->type);
	splx(x);
}

/*
 * FP state is in kw_regs; FPsave (/proc/n/fpregs, notes) is a copy:
 * regs[32][2] = v, control = fpcr, status = fpsr.
 */
void
fpuread(Proc *p, FPsave *f)
{
	struct kw_regs *r;

	r = KWREGS(p);
	memmove(f->regs, r->v, sizeof(f->regs));
	f->control = r->fpcr;
	f->status = r->fpsr;
}

void
fpuwrite(Proc *p, FPsave *f)
{
	struct kw_regs *r;

	r = KWREGS(p);
	memmove(r->v, f->regs, sizeof(f->regs));
	r->fpcr = f->control;
	r->fpsr = f->status;
}

/* exec: a fresh user CPU state, FP zeroed (fpsave0), TPIDR 0 */
void
procsetup(Proc *p)
{
	FPalloc *a;

	memset(KWREGS(p), 0, sizeof(struct kw_regs));
	p->fpstate = FPinit;
	while((a = p->fpsave) != nil){
		p->fpsave = a->link;
		free(a);
	}
}

/* fork: the child gets the parent's FP state and TPIDR */
void
procfork(Proc *p)
{
	struct kw_regs *c, *r;

	c = KWREGS(p);
	r = KWREGS(up);
	memmove(c->v, r->v, sizeof(c->v));
	c->fpcr = r->fpcr;
	c->fpsr = r->fpsr;
	c->tpidr_el0 = r->tpidr_el0;
}

void
procsave(Proc *p)
{
	FPalloc *a;

	if(p->state == Moribund){
		while((a = p->fpsave) != nil){
			p->fpsave = a->link;
			free(a);
		}
	}
}

void
procrestore(Proc*)
{
}

/* a note handler runs on a copy of the interrupted FP state */
void
fpunotify(Proc *p)
{
	FPalloc *a;

	a = smalloc(sizeof(FPalloc));
	fpuread(p, &a->FPsave);
	a->link = p->fpsave;
	p->fpsave = a;
	p->fpstate |= FPnotify;
}

void
fpunoted(Proc *p)
{
	FPalloc *a;

	p->fpstate &= ~FPnotify;
	if((a = p->fpsave) == nil)
		return;
	p->fpsave = a->link;
	fpuwrite(p, &a->FPsave);
	free(a);
}

FPsave*
notefpsave(Proc *p)
{
	if(p->fpsave == nil)
		return nil;
	return &p->fpsave->FPsave;
}
