// SPDX-License-Identifier: MIT
/*
 * A tiny wasm64 "kernel" around kwemu for test/emu.test.mjs, built the way
 * 9back's kernel is (zig cc, wasm64-freestanding, bulk memory, sign-ext,
 * nontrapping-fptoint, mutable globals, wasm exception handling with LLVM's
 * setjmp/longjmp lowering) and linked against build/kwemu.o or
 * build/kwemu-jit.o (tools/build-emu.mjs).
 *
 * Physical = linear address (phys_base 0), as in 9back. Two address spaces
 * (Sv48 page tables per kw_emu.h), two register sets. The JavaScript test
 * builds mappings and drives kw_run itself through the k_* exports, or
 * calls k_loop, a service loop with demand paging and the A/D protocol.
 * Pointers and guest addresses cross as u64 (BigInt): this is a test
 * module, not 9back.wasm's host interface.
 */
#include <stdint.h>
#include <stddef.h>
#include "kw_emu.h"

#define EXPORT(n) __attribute__((export_name(#n)))

/* setjmp/longjmp: lowered by LLVM (-mllvm -wasm-enable-sjlj) onto wasm
 * exceptions; the runtime helpers are in sjlj.c. */
typedef struct { uint64_t w[4]; } jmp_buf[1];
int setjmp(jmp_buf) __attribute__((returns_twice));
void longjmp(jmp_buf, int) __attribute__((noreturn));

/* Sv48 PTE bits (kw_emu.h). */
enum {
	PTE_V = 1<<0, PTE_R = 1<<1, PTE_W = 1<<2, PTE_X = 1<<3,
	PTE_U = 1<<4, PTE_G = 1<<5, PTE_A = 1<<6, PTE_D = 1<<7,
	PTE_SW = 1<<8,		/* software: reserved, populate on fault */
};
#define PGSZ 4096ULL
#define NFRAME 2048		/* 8 MiB of frames */

static uint8_t cpublock[KW_CPU_SIZE] __attribute__((aligned(16)));
static uint8_t frames[NFRAME*PGSZ] __attribute__((aligned(4096)));
static uint32_t nframe;
static volatile uint32_t irqword __attribute__((aligned(64)));
static struct kw_regs regs[2];
static uint64_t root[2];
static uint64_t stats[4];	/* syscalls, demand faults, A/D faults, other */
static jmp_buf errjb;
#define cpu ((struct kw_cpu*)cpublock)

static void
zero(void *p, size_t n)
{
	__builtin_memset(p, 0, n);
}

EXPORT(k_frame) uint64_t
k_frame(void)
{
	uint8_t *f;

	if(nframe == NFRAME)
		longjmp(errjb, 1000);
	f = frames + nframe++*PGSZ;
	zero(f, PGSZ);
	return (uint64_t)(uintptr_t)f;
}

static uint64_t*
walk(int as, uint64_t va, int create)
{
	uint64_t *t, e;
	int l;

	t = (uint64_t*)(uintptr_t)root[as];
	for(l = 3; l > 0; l--){
		uint64_t *s = &t[(va >> (12 + 9*l)) & 511];
		e = *s;
		if((e & PTE_V) == 0){
			if(!create)
				return NULL;
			e = (k_frame() >> 12) << 10 | PTE_V;
			*s = e;
		}
		t = (uint64_t*)(uintptr_t)((e >> 10) << 12);
	}
	return &t[(va >> 12) & 511];
}

EXPORT(k_init) void
k_init(void)
{
	kw_cpu_init(cpu);
	cpu->phys_base = 0;
	cpu->irq_pending = &irqword;
	irqword = 0;
	nframe = 0;
	zero(regs, sizeof regs);
	zero(stats, sizeof stats);
	root[0] = k_frame();
	root[1] = k_frame();
	kw_set_pgd(cpu, root[0]);
}

/* Leaf PTE of va in address space `as` (created), set to pa | flags. */
EXPORT(k_map) void
k_map(uint32_t as, uint64_t va, uint64_t pa, uint32_t flags)
{
	*walk(as, va, 1) = (pa >> 12) << 10 | flags;
}

EXPORT(k_pte) uint64_t
k_pte(uint32_t as, uint64_t va)
{
	uint64_t *p = walk(as, va, 0);

	return p ? *p : 0;
}

EXPORT(k_setpte) void
k_setpte(uint32_t as, uint64_t va, uint64_t pte)
{
	*walk(as, va, 1) = pte;
}

/* Physical (= linear) address mapped at va, or 0. */
EXPORT(k_pa) uint64_t
k_pa(uint32_t as, uint64_t va)
{
	uint64_t *p = walk(as, va, 0);

	if(p == NULL || (*p & PTE_V) == 0)
		return 0;
	return ((*p >> 10) << 12) | (va & (PGSZ-1));
}

EXPORT(k_as) void k_as(uint32_t as) { kw_set_pgd(cpu, root[as]); }
EXPORT(k_flush) void k_flush(uint64_t s, uint64_t e) { kw_flush_tlb_range(cpu, s, e); }
EXPORT(k_flushall) void k_flushall(void) { kw_flush_tlb_all(cpu); }
EXPORT(k_clrex) void k_clrex(void) { kw_clear_reservation(cpu); }
EXPORT(k_abi) uint32_t k_abi(void) { return kw_abi_version(); }
EXPORT(k_isa) uint64_t k_isa(void) { return kw_isa_supported(); }
EXPORT(k_regs) uint64_t k_regs(uint32_t r) { return (uint64_t)(uintptr_t)&regs[r]; }
EXPORT(k_cpu) uint64_t k_cpu(void) { return (uint64_t)(uintptr_t)cpu; }
EXPORT(k_irq) uint64_t k_irq(void) { return (uint64_t)(uintptr_t)&irqword; }
EXPORT(k_icount) uint64_t k_icount(void) { return cpu->icount; }
EXPORT(k_budget) uint64_t k_budget(void) { return cpu->budget; }
EXPORT(k_evaccess) uint32_t k_evaccess(void) { return cpu->ev.access; }
EXPORT(k_evaddr) uint64_t k_evaddr(void) { return cpu->ev.addr; }
EXPORT(k_evinsn) uint64_t k_evinsn(void) { return cpu->ev.insn; }
EXPORT(k_stat) uint64_t k_stat(uint32_t i) { return stats[i]; }
EXPORT(k_cpusize) uint64_t k_cpusize(void) { return KW_CPU_SIZE; }

EXPORT(k_run) uint32_t
k_run(uint32_t r, uint64_t budget)
{
	cpu->budget = budget;
	return kw_run(cpu, &regs[r]);
}

/* A fault as a kernel's fault(): populate reserved pages, set A (and D). */
static void
fault(int as, uint64_t va, uint32_t access)
{
	uint64_t *p, pte, need;

	p = walk(as, va, 0);
	if(p == NULL)
		longjmp(errjb, 100 + KW_EV_FAULT);
	pte = *p;
	if((pte & PTE_V) == 0){
		if((pte & PTE_SW) == 0)
			longjmp(errjb, 100 + KW_EV_FAULT);
		pte = (k_frame() >> 12) << 10 | (pte & (PTE_R|PTE_W|PTE_X)) | PTE_V | PTE_U;
		stats[1]++;
	}
	need = access == KW_ACCESS_WRITE ? PTE_W : access == KW_ACCESS_EXEC ? PTE_X : PTE_R;
	if((pte & need) == 0)
		longjmp(errjb, 100 + KW_EV_FAULT);
	if((pte & PTE_A) == 0 || (access == KW_ACCESS_WRITE && (pte & PTE_D) == 0))
		stats[2]++;
	pte |= PTE_A | (access == KW_ACCESS_WRITE ? PTE_D : 0);
	*p = pte;
	kw_flush_tlb_range(cpu, va & ~(PGSZ-1), (va & ~(PGSZ-1)) + PGSZ);
}

/*
 * Run regs[r] in address space `as` in slices of `slice` instructions until
 * it calls exit (x0 = 0); returns its x1. Faults are serviced; any other
 * event longjmps out (through a wasm exception) and k_loop returns
 * -(100 + kind). x0 = 1, 2 and 3 calls return x1 + x2 in x0.
 */
EXPORT(k_loop) int64_t
k_loop(uint32_t r, uint32_t as, uint64_t slice)
{
	uint32_t k;
	int e;

	if((e = setjmp(errjb)) != 0)
		return -e;
	for(;;){
		cpu->budget = slice;
		k = kw_run(cpu, &regs[r]);
		switch(k){
		case KW_EV_BUDGET:
		case KW_EV_INTERRUPT:
			break;
		case KW_EV_SYSCALL:
			stats[0]++;
			if(regs[r].x[0] == 0)
				return regs[r].x[1];
			regs[r].x[0] = regs[r].x[1] + regs[r].x[2];
			kw_clear_reservation(cpu);
			break;
		case KW_EV_FAULT:
			fault(as, cpu->ev.addr, cpu->ev.access);
			kw_clear_reservation(cpu);
			break;
		default:
			stats[3]++;
			longjmp(errjb, 100 + k);
		}
	}
}

/* n round trips of kw_run on a guest that does nothing but SVC. */
EXPORT(k_svcloop) uint64_t
k_svcloop(uint32_t r, uint64_t n)
{
	uint64_t i, bad = 0;

	for(i = 0; i < n; i++){
		cpu->budget = 1000;
		if(kw_run(cpu, &regs[r]) != KW_EV_SYSCALL)
			bad++;
	}
	return bad;
}

EXPORT(k_pgdloop) void
k_pgdloop(uint64_t n)
{
	uint64_t i;

	for(i = 0; i < n; i++)
		kw_set_pgd(cpu, root[i & 1]);
}

EXPORT(k_flushloop) void
k_flushloop(uint64_t n, uint32_t all)
{
	uint64_t i;

	for(i = 0; i < n; i++)
		if(all)
			kw_flush_tlb_all(cpu);
		else
			kw_flush_tlb_range(cpu, 0x20000, 0x21000);
}

EXPORT(k_initloop) void
k_initloop(uint64_t n)
{
	uint64_t i;

	for(i = 0; i < n; i++)
		kw_cpu_init(cpu);
	cpu->phys_base = 0;
	cpu->irq_pending = &irqword;
	kw_set_pgd(cpu, root[0]);
}

/*
 * Linear-memory (shadow) stack used by k_loop(r, as, slice): fill the free
 * stack below this frame with a pattern, run, and find the deepest byte
 * written, within `probe` bytes. Returns bytes; the guest's exit value
 * goes to *out.
 */
EXPORT(k_stackprobe) uint64_t
k_stackprobe(uint32_t r, uint32_t as, uint64_t slice, int64_t *out, uint64_t probe)
{
	volatile uint8_t mark;
	uint8_t *top, *p;

	top = (uint8_t*)&mark - 256;
	__asm__("" : "+r"(top));	/* not derived from mark for the optimiser */
	__builtin_memset(top - probe, 0xa5, probe);
	*out = k_loop(r, as, slice);
	for(p = top - probe; p < top && *(volatile uint8_t*)p == 0xa5; p++)
		;
	return (uint64_t)(top - p) + 256;
}
