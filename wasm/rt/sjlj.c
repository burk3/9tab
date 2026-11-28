/* SPDX-License-Identifier: MIT */
/*
 * Runtime for LLVM's wasm SjLj lowering (-mllvm -wasm-enable-sjlj,
 * WebAssemblyLowerEmscriptenEHSjLj): setjmp/longjmp on wasm exception
 * handling, as in wasi-libc's rt.c.  longjmp throws the __c_longjmp
 * tag (tag.S) with a pointer to the arg pair; each function that
 * called setjmp catches it and asks __wasm_setjmp_test whether the
 * buffer belongs to its own invocation.
 */
#include <u.h>

typedef struct Jmpbuf Jmpbuf;
struct Jmpbuf
{
	void	*fid;		/* function invocation id */
	uint	label;
	struct {
		void	*env;
		int	val;
	} arg;
};

_Static_assert(sizeof(Jmpbuf) <= sizeof(jmp_buf), "jmp_buf too small");

void
__wasm_setjmp(void *env, uint label, void *fid)
{
	Jmpbuf *jb = env;

	if(label == 0 || fid == nil)
		__builtin_trap();
	jb->fid = fid;
	jb->label = label;
}

uint
__wasm_setjmp_test(void *env, void *fid)
{
	Jmpbuf *jb = env;

	if(jb->fid == fid)
		return jb->label;
	return 0;
}

void
__wasm_longjmp(void *env, int val)
{
	Jmpbuf *jb = env;

	if(val == 0)
		val = 1;
	jb->arg.env = env;
	jb->arg.val = val;
	__builtin_wasm_throw(1, &jb->arg);	/* 1: C_LONGJMP, the __c_longjmp tag */
}
