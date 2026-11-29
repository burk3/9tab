/* SPDX-License-Identifier: MIT */
/*
 * Runtime for LLVM's wasm SjLj lowering (-mllvm -wasm-enable-sjlj,
 * WebAssemblyLowerEmscriptenEHSjLj): setjmp/longjmp on wasm exception
 * handling.  longjmp throws the __c_longjmp tag (tag.S) with a pointer
 * to the arg pair; each function that called setjmp catches it and asks
 * __wasm_setjmp_test whether the buffer belongs to its own invocation.
 *
 * Adapted from wasi-libc's libc-top-half/musl/src/setjmp/wasm32/rt.c
 * (https://github.com/WebAssembly/wasi-libc): the buffer layout and the
 * three functions follow it.  wasi-libc offers it under Apache-2.0 WITH
 * LLVM-exception, Apache-2.0 or MIT; it is used here under MIT, whose
 * text, as wasi-libc's LICENSE-MIT has it (with no copyright line), is:
 *
 * Permission is hereby granted, free of charge, to any
 * person obtaining a copy of this software and associated
 * documentation files (the "Software"), to deal in the
 * Software without restriction, including without
 * limitation the rights to use, copy, modify, merge,
 * publish, distribute, sublicense, and/or sell copies of
 * the Software, and to permit persons to whom the Software
 * is furnished to do so, subject to the following
 * conditions:
 *
 * The above copyright notice and this permission notice
 * shall be included in all copies or substantial portions
 * of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF
 * ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED
 * TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A
 * PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT
 * SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY
 * CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION
 * OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR
 * IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER
 * DEALINGS IN THE SOFTWARE.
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
