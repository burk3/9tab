/* SPDX-License-Identifier: MIT */
/*
 * User page tables in kwemu's format (AGENTS.md decision 7; emu/KERNEL.md):
 * the RISC-V Sv48 layout, 4 levels of 512 entries, one per Proc, built
 * on demand by putmmu from table pages of the user page pool.  Kernel
 * virtual = physical = linear address; the kernel itself is never mapped.
 *
 * kwemu never writes PTEs, so every leaf has A set and every writable
 * one D.  It caches only fully permitted translations, so an upgrade
 * (invalid -> valid, more permissions) needs no flush; a change to a
 * valid leaf does, as does a kernel write into a mapped executable page.
 */
#include "u.h"
#include "../port/lib.h"
#include "mem.h"
#include "dat.h"
#include "fns.h"
#include "../port/error.h"
#include "kw.h"

enum {
	PteV	= 1<<0,
	PteR	= 1<<1,
	PteW	= 1<<2,
	PteX	= 1<<3,
	PteU	= 1<<4,
	PteA	= 1<<6,
	PteD	= 1<<7,
	PpnShift	= 10,

	Levels	= 4,
	Lshift	= 9,
};

#define PTX(va, l)	(((va) >> (PGSHIFT + (l)*Lshift)) & ((1<<Lshift)-1))
#define PTEPA(pte)	(((pte) >> PpnShift) << PGSHIFT)

static Page*
tablepage(Proc *p)
{
	Page *pg;

	if((pg = p->mmufree) != nil){
		p->mmufree = pg->next;
		pg->next = nil;
	} else {
		pg = newpage(0, nil);
		pg->va = 0;
	}
	memset(kaddr(pg->pa), 0, BY2PG);
	return pg;
}

/*
 * The leaf PTE for va in p's tables, allocating the tables on the
 * way if alloc; nil when absent.
 */
static uvlong*
mmuwalk(Proc *p, uintptr va, int alloc)
{
	uvlong *t, pte;
	Page *pg;
	int l;

	if(va >= USTKTOP)
		return nil;
	if(p->mmuroot == nil){
		if(!alloc)
			return nil;
		p->mmuroot = tablepage(p);
	}
	t = kaddr(p->mmuroot->pa);
	for(l = Levels-1; l > 0; l--){
		pte = t[PTX(va, l)];
		if((pte & PteV) == 0){
			if(!alloc)
				return nil;
			pg = tablepage(p);
			pg->next = p->mmuused;
			p->mmuused = pg;
			pte = (pg->pa >> PGSHIFT) << PpnShift | PteV;
			t[PTX(va, l)] = pte;
		}
		t = kaddr(PTEPA(pte));
	}
	return &t[PTX(va, 0)];
}

/*
 * The kernel address of user va in up's current mapping, if it is
 * mapped for the access (write: writable), else nil.  Used by the
 * user-memory copy routines (uaccess.c).
 */
void*
mmuuseraddr(uintptr va, int write)
{
	uvlong *pte;

	pte = mmuwalk(up, va, 0);
	if(pte == nil || (*pte & PteV) == 0)
		return nil;
	if(write && (*pte & PteW) == 0)
		return nil;
	return (uchar*)kaddr(PTEPA(*pte)) + (va & (BY2PG-1));
}

void
putmmu(uintptr va, uintptr pa, Page *pg)
{
	uvlong *pte, old, new;
	int s;

	s = splhi();
	pte = mmuwalk(up, va, 1);
	old = *pte;
	new = (pa >> PGSHIFT) << PpnShift | PteV | PteR | PteU | PteA;
	if(pa & PTEWRITE)
		new |= PteW | PteD;
	if((pa & PTENOEXEC) == 0)
		new |= PteX;
	*pte = new;
	if(m->mmupgd == up->mmuroot->pa){
		if((old & PteV) != 0 && old != new)
			kw_flush_tlb_range(kwcpu, va, va+BY2PG);
		else if(needtxtflush(pg) && (new & PteX) != 0)
			kw_flush_tlb_range(kwcpu, va, va+BY2PG);
	}
	if(needtxtflush(pg))
		donetxtflush(pg);
	splx(s);
}

/* all of p's tables but the root go back to its free list */
static void
mmufree(Proc *p)
{
	Page *pg, *next;

	for(pg = p->mmuused; pg != nil; pg = next){
		next = pg->next;
		pg->next = p->mmufree;
		p->mmufree = pg;
	}
	p->mmuused = nil;
	if(p->mmuroot != nil)
		memset(kaddr(p->mmuroot->pa), 0, BY2PG);
}

void
mmuswitch(Proc *p, int newtlb)
{
	uintptr root;

	if(p == nil || p->kp)
		return;
	if(newtlb)
		mmufree(p);
	if(p->mmuroot == nil)
		p->mmuroot = tablepage(p);
	root = p->mmuroot->pa;
	if(m->mmupgd != root){
		kw_set_pgd(kwcpu, root);
		m->mmupgd = root;
	} else if(newtlb)
		kw_flush_tlb_all(kwcpu);
}

void
mmurelease(Proc *p)
{
	Page *pg, *next;

	mmufree(p);
	if(p->mmuroot != nil){
		if(m->mmupgd == p->mmuroot->pa)
			m->mmupgd = 0;	/* next mmuswitch sets a new root */
		p->mmuroot->next = p->mmufree;
		p->mmufree = p->mmuroot;
		p->mmuroot = nil;
	}
	freepages(p->mmufree, nil, 0);
	p->mmufree = nil;
}

/*
 * The kernel wrote into a frame that may be mapped executable in the
 * current tables (debugger writes): forget decoded code for it.
 */
void
mmuflushva(uintptr va)
{
	kw_flush_tlb_range(kwcpu, va & ~(BY2PG-1), (va & ~(BY2PG-1)) + BY2PG);
}

void
checkmmu(uintptr va, uintptr pa)
{
	uvlong *pte;

	pte = mmuwalk(up, va, 0);
	if(pte == nil || (*pte & PteV) == 0)
		return;
	if(PTEPA(*pte) != (pa & ~(BY2PG-1)))
		print("%lud %s: va=%#p pa=%#p pte=%#llux\n", up->pid, up->text, va, pa, *pte);
}
