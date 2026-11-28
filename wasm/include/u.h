/* SPDX-License-Identifier: MIT */
/*
 * u.h for objtype wasm: the kernel built by clang (zig cc) for
 * wasm64-freestanding.  Plan 9's type model, as on arm64: long and
 * ulong are 32 bits, vlong 64, pointers and uintptr 64.  clang's
 * wasm64 is LP64, so long is redefined after the 64-bit typedefs.
 * A long literal suffix (1L, 0UL) still means 64 bits to clang.
 */
#define nil		((void*)0)

typedef	unsigned short	ushort;
typedef	unsigned char	uchar;
typedef	unsigned int	ulong;
typedef	unsigned int	uint;
typedef	signed char	schar;
typedef	long long	vlong;
typedef	unsigned long long uvlong;
typedef vlong	intptr;
typedef uvlong	uintptr;
typedef unsigned long long usize;
typedef	uint		Rune;
typedef union FPdbleword FPdbleword;
typedef unsigned int	mpdigit;	/* for /sys/include/mp.h */
typedef unsigned char u8int;
typedef unsigned short u16int;
typedef unsigned int	u32int;
typedef unsigned long long u64int;
typedef signed char s8int;
typedef signed short s16int;
typedef signed int s32int;
typedef signed long long s64int;

#define	long	int

/*
 * setjmp/longjmp are LLVM's wasm SjLj (exception handling); the
 * buffer holds the runtime's jmp_buf_impl (see wasm/rt/sjlj.c).
 */
typedef uintptr	jmp_buf[4];

/* FPCR (control) */
#define	FPINEX		(1<<12)
#define	FPUNFL		(1<<11)
#define	FPOVFL		(1<<10)
#define	FPZDIV		(1<<9)
#define	FPINVAL		(1<<8)

#define	FPRNR		(0<<22)
#define	FPRPINF		(1<<22)
#define	FPRNINF		(2<<22)
#define	FPRZ		(3<<22)

#define	FPRMASK		(3<<22)

/* FPSR (status) */
#define	FPPEXT	0
#define	FPPSGL	0
#define	FPPDBL	0
#define	FPPMASK	0
#define	FPAINEX		(1<<4)
#define	FPAUNFL		(1<<3)
#define	FPAOVFL		(1<<2)
#define	FPAZDIV		(1<<1)
#define	FPAINVAL	(1<<0)

union FPdbleword
{
	double	x;
	struct {	/* little endian */
		ulong lo;
		ulong hi;
	};
};

typedef	__builtin_va_list va_list;
#define va_start(list, start)	__builtin_va_start(list, start)
#define va_end(list)		__builtin_va_end(list)
#define va_arg(list, mode)	__builtin_va_arg(list, mode)
#define va_copy(dst, src)	__builtin_va_copy(dst, src)

/* Plan 9 compiler intrinsics */
#define	USED(...)	((void)(__VA_ARGS__))
#define	SET(...)
