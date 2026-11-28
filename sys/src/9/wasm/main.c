/* SPDX-License-Identifier: MIT */
#include "u.h"
#include "tos.h"
#include "../port/lib.h"
#include "mem.h"
#include "dat.h"
#include "fns.h"
#include "../port/error.h"
#include "pool.h"
#include "io.h"
#include "ureg.h"

Conf conf;
Mach mach0;
Mach *m = &mach0;
Proc *up;
Active active;
int vflag;
char dbgflg[256];

extern char __stack_low[], __stack_high[];
extern void bootstackinit(void);

int
isaconfig(char *, int, ISAConf *)
{
	return 0;
}

/*
 * Linear memory is physical memory: the kernel image, the boot
 * stack and the unused first 64 KiB below __heap_base, the rest
 * up to MEMSIZE for xalloc and the user page pool.
 */
uintptr
paddr(void *v)
{
	uintptr a;

	a = (uintptr)v;
	if(a >= MEMSIZE)
		panic("paddr: va=%#p pc=%#p", v, getcallerpc(&v));
	return a;
}

void*
kaddr(uintptr pa)
{
	if(pa >= MEMSIZE)
		panic("kaddr: pa=%#p pc=%#p", pa, getcallerpc(&pa));
	return (void*)pa;
}

uintptr
cankaddr(uintptr pa)
{
	if(pa >= MEMSIZE)
		return 0;
	return MEMSIZE - pa;
}

KMap*
kmap(Page *p)
{
	return kaddr(p->pa);
}

void
kunmap(KMap*)
{
}

void
kmapinval(void)
{
}

void*
vmap(uvlong pa, vlong)
{
	panic("vmap %#llux: no device memory on wasm", pa);
}

void
vunmap(void*, vlong)
{
}

static void
meminit(void)
{
	Confmem *cm;

	cm = &conf.mem[0];
	cm->base = PGROUND((uintptr)__heap_base);
	cm->limit = MEMSIZE;
	cm->npage = (cm->limit - cm->base)/BY2PG;
}

static void
confinit(void)
{
	int userpcnt;
	ulong kpages;
	char *p;
	int i;

	conf.nmach = 1;

	if(p = getconf("service")){
		if(strcmp(p, "cpu") == 0)
			cpuserver = 1;
		else if(strcmp(p,"terminal") == 0)
			cpuserver = 0;
	}

	if(p = getconf("*kernelpercent"))
		userpcnt = 100 - strtol(p, 0, 0);
	else
		userpcnt = 0;

	if(userpcnt < 10)
		userpcnt = 60 + cpuserver*10;

	conf.npage = 0;
	for(i = 0; i < nelem(conf.mem); i++)
		conf.npage += conf.mem[i].npage;

	kpages = conf.npage - (conf.npage*userpcnt)/100;
	conf.upages = conf.npage - kpages;
	conf.ialloc = (kpages/2)*BY2PG;

	/* set up other configuration parameters */
	conf.nproc = 100 + ((conf.npage*BY2PG)/MB)*5;
	if(cpuserver)
		conf.nproc *= 3;
	if(conf.nproc > 2000)
		conf.nproc = 2000;
	conf.nswap = 0;
	conf.nswppo = 0;
	conf.nimage = 200;

	conf.copymode = 0;

	/*
	 * Guess how much is taken by the large permanent
	 * datastructures. Mntcache and Mntrpc are not accounted for.
	 */
	kpages = conf.npage - conf.upages;
	kpages *= BY2PG;
	kpages -= conf.upages*sizeof(Page)
		+ conf.nproc*sizeof(Proc*)
		+ conf.nimage*sizeof(Image);
	mainmem->maxsize = kpages;
	imagmem->maxsize = kpages;
}

static void
machinit(void)
{
	m->machno = 0;
	m->stack = (uintptr)__stack_low;
	m->ticks = 1;
	m->perf.period = 1;
	m->spl = 1;
	active.machs[m->machno] = 1;
}

/*
 *  starting place for first process
 */
void
init0(void)
{
	uintptr usp, frame[5];

	chandevinit();

	if(!waserror()){
		ksetenv("terminal", "wasm 9back", 0);
		ksetenv("cputype", "arm64", 0);
		ksetenv("objtype", "arm64", 0);
		if(cpuserver)
			ksetenv("service", "cpu", 0);
		else
			ksetenv("service", "terminal", 0);
		setconfenv();
		poperror();
	}
	kproc("alarm", alarmkproc, 0);

	if(getconf("selftest") != nil)
		selftest();
	if(getconf("selftest9p") != nil)
		selftest9p();
	if(getconf("selftestsec") != nil)
		selftestsec();
	if(getconf("selftestip") != nil)
		selftestip();

	/* initcode's stack, as arm64's init0 builds it, through uaccess.c */
	usp = USTKTOP-sizeof(Tos) - 8 - sizeof(uintptr)*4;
	memset(frame, 0, sizeof frame);
	frame[0] = usp + 1*sizeof(uintptr);	/* sp[0] = &sp[1] */
	frame[1] = usp + 4*sizeof(uintptr);	/* sp[1] = "boot" at &sp[4] */
	strcpy((char*)&frame[4], "boot");
	copyout(usp, frame, sizeof frame);

	uartwasmhold = 1;
	splhi();
	touser(usp);
}

/*
 * Boot, on stack 0 (the promising export kmain).
 */
__attribute__((export_name("kmain"))) void
kmain(void)
{
	m = &mach0;
	up = nil;
	machinit();
	bootstackinit();
	hwrandbuf = hostrandom;
	uartconsinit();
	quotefmtinstall();
	bootargsinit();
	meminit();
	confinit();
	xinit();
	printinit();
	screeninit();
	print("\nPlan 9\n");
	trapinit();
	clockinit();
	print("cpu0: wasm64, JSPI kernel stacks; boot stack %#p-%#p, image end %#p\n",
		(uintptr)__stack_low, (uintptr)__stack_high, (uintptr)__heap_base);
	timersinit();
	todset((vlong)host_wallclock(), 0, 0);
	pageinit();
	procinit0();
	links();
	chandevreset();
	userinit();
	splhi();
	schedinit();
}

void
reboot(void*, void*, ulong)
{
	writeconf();
	splhi();
	serialoq = nil;
	chandevshutdown();
	clockshutdown();
	exit(2);
}
