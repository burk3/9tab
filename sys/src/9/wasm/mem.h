/* SPDX-License-Identifier: MIT */
/*
 * Memory and machine-specific definitions for objtype wasm.
 * Kernel virtual = physical = linear-memory address (KZERO 0); the
 * first 64 KiB of linear memory are never used.  User space is
 * 9front arm64's: same page size and user layout.
 */
#define KiB		1024u
#define MiB		1048576u
#define GiB		1073741824u

#define	PGSHIFT		12		/* log(BY2PG) */
#define	BY2PG		(1ULL<<PGSHIFT)	/* bytes per page */
#define	ROUND(s, sz)	(((s)+(sz-1))&~(sz-1))
#define	PGROUND(s)	ROUND(s, BY2PG)

/* effective user virtual address space (as arm64) */
#define EVASHIFT	36
#define EVAMASK		((1ULL<<EVASHIFT)-1)

#define	MAXMACH		1		/* one CPU */
#define	MACHSIZE	(8*KiB)

/*
 * Every Proc's shadow stack (clang's linear-memory stack) lies just
 * below the Proc, as on other ports.  clang frames are big.
 */
#define KSTACK		(64*KiB)
#define STACKALIGN(sp)	((sp) & ~15)
#define STACKCANARY	0x9bac57ac9bac57acULL

#define	KZERO		0ULL
#define	KTZERO		0ULL
#define	KMAPEND		0ULL

#define	UZERO		0ULL			/* user segment */
#define	UTZERO		(UZERO+0x10000)		/* user text start */
#define	USTKTOP		((EVAMASK>>1)-0xFFFF)	/* user segment end +1 */
#define	USTKSIZE	(16*1024*1024)		/* user stack size */

#define BLOCKALIGN	64			/* only used in allocb.c */

#define BI2BY		8			/* bits per byte */
#define BY2SE		4
#define BY2WD		8
#define BY2V		8			/* only used in xalloc.c */

#define	PTEMAPMEM	(1024*1024)
#define	PTEPERTAB	(PTEMAPMEM/BY2PG)
#define	SEGMAPSIZE	8192
#define	SSEGMAPSIZE	16
#define	PPN(x)		((x)&~(BY2PG-1))

/*
 * Software PTE bits handed to putmmu by the portable code.
 * The MMU (mmu.c, kwemu's Sv48 format) translates them.
 */
#define	PTEVALID	(1<<0)
#define	PTEWRITE	(1<<1)
#define	PTERONLY	0
#define	PTEUNCACHED	(1<<2)
#define	PTENOEXEC	(1<<3)
#define	PTECACHED	0

#define MIN(a, b)	((a) < (b)? (a): (b))
#define MAX(a, b)	((a) > (b)? (a): (b))
