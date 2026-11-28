// SPDX-License-Identifier: MIT
// Guest test cases for test/emu.test.mjs, run by the C test kernel
// (test/emu/kernel.c) on kwemu. Linked at UTZERO (0x10000, guest.ld) into a
// flat image; each case is a global label the test finds in guest.elf and
// enters by setting pc. Test-kernel syscall convention (not 9front's): SVC
// #0 with the call number in x0: 0 exit(x1), 1 putc(x1), 2 report(x1, x2),
// 3 report and clear the exclusive monitor (kernel's choice).
// The data page is at 0x20000 (x20), unless a case says otherwise.

	.text
	.global _start
_start:

// ---- integer, FP, AdvSIMD smoke: results to [x20] ---------------------------
	.global smoke
smoke:
	mov	x20, #0x20000
	// integer
	mov	x1, #1000
	mov	x2, #-7
	mul	x3, x1, x2			// -7000
	str	x3, [x20, #0]
	udiv	x4, x1, x1			// 1
	sdiv	x5, x3, x1			// -7
	add	x4, x4, x5			// -6
	str	x4, [x20, #8]
	movz	x6, #0xdead, lsl #48
	movk	x6, #0xbeef
	ror	x7, x6, #8
	str	x7, [x20, #16]
	umulh	x8, x6, x6
	str	x8, [x20, #24]
	clz	x9, x1
	rbit	x10, x1
	add	x9, x9, x10
	str	x9, [x20, #32]
	adds	x11, x6, x6			// carry out
	cset	x12, cs
	csel	x13, x1, x2, mi
	add	x12, x12, x13
	str	x12, [x20, #40]
	// FP (double)
	fmov	d0, #1.5
	scvtf	d1, x1				// 1000.0
	fmul	d2, d0, d1			// 1500.0
	fdiv	d3, d2, d0			// 1000.0
	fsqrt	d4, d3				// 31.6227766...
	fmadd	d5, d4, d4, d0			// ~1001.5
	str	d4, [x20, #48]
	str	d5, [x20, #56]
	fcvtzs	x14, d5				// 1001
	str	x14, [x20, #64]
	fmov	s6, #0.25
	fcvt	d7, s6
	fadd	d7, d7, d2			// 1500.25
	str	d7, [x20, #72]
	// AdvSIMD
	mov	w15, #3
	dup	v8.4s, w15			// {3,3,3,3}
	movi	v9.4s, #5
	mul	v10.4s, v8.4s, v9.4s		// {15,...}
	add	v10.4s, v10.4s, v8.4s		// {18,...}
	ins	v10.s[2], w1			// {18,18,1000,18}
	addv	s11, v10.4s			// 1054
	umov	w16, v11.s[0]
	str	x16, [x20, #80]
	str	q10, [x20, #96]
	movi	v12.16b, #1
	cnt	v13.16b, v10.16b
	add	v13.16b, v13.16b, v12.16b
	str	q13, [x20, #112]
	fmov	v14.2d, #2.0
	fmul	v15.2d, v14.2d, v14.2d		// {4.0, 4.0}
	faddp	d16, v15.2d			// 8.0
	str	d16, [x20, #128]
	mov	x0, #0
	mov	x1, #7
	svc	#0

// ---- syscalls: three putc, one report whose result comes back in x0 ----------
	.global svcs
svcs:
	mov	x0, #1
	mov	x1, #'h'
	svc	#0
	mov	x0, #1
	mov	x1, #'i'
	svc	#0
	mov	x0, #1
	mov	x1, #'\n'
	svc	#0
	mov	x0, #2
	mov	x1, #10
	mov	x2, #20
	svc	#0				// kernel returns x1 + x2 in x0
	add	x1, x0, #1
	mov	x0, #0
	svc	#0				// exit(31)

// ---- faults ---------------------------------------------------------------
// x2 = unmapped page for a load, x3 for a store, x5 a read-only page,
// x4 an unmapped code page (the kernel maps a RET there).
	.global faults
faults:
	.global fault_load
fault_load:
	ldr	x1, [x2, #8]
	.global fault_store
fault_store:
	str	x1, [x3, #16]
	.global fault_ro
fault_ro:
	str	x1, [x5, #24]
	blr	x4
	mov	x0, #0
	svc	#0				// exit(loaded value)

// ---- accessed/dirty: one load and one store to [x20] --------------------------
	.global ad
ad:
	ldr	x1, [x20]
	.global ad_store
ad_store:
	add	x1, x1, #1
	str	x1, [x20]
	mov	x0, #0
	svc	#0

// ---- remap: report [x20] forever ------------------------------------------
	.global remap
remap:
	ldr	x1, [x20]
	mov	x0, #2
	svc	#0
	b	remap

// ---- code poke: report a constant forever (the kernel rewrites the MOV) ------
	.balign	64
	.global poke
poke:
	mov	x1, #1
	mov	x0, #2
	svc	#0
	b	poke

// ---- spin: count in x1 forever (budget) -------------------------------------
	.global spin
spin:
	add	x1, x1, #1
	b	spin

// ---- irq: count to 1000, then store 1 to [x6] (the IRQ word), count on ------
	.global irq
irq:
	add	x1, x1, #1
	cmp	x1, #1000
	b.ne	irq
	mov	w5, #1
	str	w5, [x6]
irq2:
	add	x1, x1, #1
	b	irq2

// ---- illegal, breakpoint, misaligned ----------------------------------------
	.global ill_udf
ill_udf:
	udf	#0x1234
	.global ill_sysreg
ill_sysreg:
	mrs	x1, sctlr_el1
	.global ill_brk
ill_brk:
	brk	#0x42
	.global misaligned_excl
misaligned_excl:
	ldxr	x1, [x2]
	.global misaligned_pc
misaligned_pc:
	br	x2

// ---- system registers EL0 code may read: each reports its value or traps ---
	.global sysregs
sysregs:
	mrs	x1, tpidr_el0
	mov	x0, #2
	svc	#0
	mrs	x1, fpcr
	mov	x0, #2
	svc	#0
	mrs	x1, fpsr
	mov	x0, #2
	svc	#0
	mrs	x1, nzcv
	mov	x0, #2
	svc	#0
	mrs	x1, cntvct_el0
	mov	x0, #2
	svc	#0
	mrs	x1, cntfrq_el0
	mov	x0, #2
	svc	#0
	mrs	x1, ctr_el0
	mov	x0, #2
	svc	#0
	mrs	x1, dczid_el0
	mov	x0, #2
	svc	#0
	mrs	x1, midr_el1
	mov	x0, #2
	svc	#0
	mrs	x1, tpidrro_el0
	mov	x0, #2
	svc	#0
	msr	tpidr_el0, x9
	mov	x0, #0
	svc	#0

// ---- exclusives across a syscall ------------------------------------------
// LDXR, then a syscall (where the kernel may clear the monitor), then STXR;
// exit(status of the STXR: 0 stored, 1 failed).
	.global excl
excl:
	ldxr	x1, [x20]
	mov	x0, #3
	svc	#0
	mov	x3, #77
	stxr	w4, x3, [x20]
	mov	x0, #0
	mov	x1, x4
	svc	#0

// ---- hot integer loop: x1 iterations of xorshift + rotate-add ---------------
// x2 seed; exit(x3).
	.balign	64
	.global hot
hot:
	eor	x2, x2, x2, lsl #13
	eor	x2, x2, x2, lsr #7
	eor	x2, x2, x2, lsl #17
	add	x3, x3, x2
	ror	x3, x3, #3
	subs	x1, x1, #1
	b.ne	hot
	mov	x0, #0
	mov	x1, x3
	svc	#0

// ---- hot memory + FP loop: x1 passes over 256 doubles at [x20] --------------
// a[i] = a[i] * 0.5 + i; exit(bits of the sum of the last pass).
	.balign	64
	.global hotmem
hotmem:
	fmov	d1, #0.5
1:	mov	x4, #0
	fmov	d2, xzr
	mov	x5, x20
2:	ldr	d0, [x5]
	scvtf	d3, x4
	fmadd	d0, d0, d1, d3
	str	d0, [x5], #8
	fadd	d2, d2, d0
	add	x4, x4, #1
	cmp	x4, #256
	b.ne	2b
	subs	x1, x1, #1
	b.ne	1b
	fmov	x1, d2
	mov	x0, #0
	svc	#0

// ---- round trip: SVC forever ----------------------------------------------
	.balign	64
	.global svcloop
svcloop:
	svc	#0
	b	svcloop
