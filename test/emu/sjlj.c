// SPDX-License-Identifier: MIT
/*
 * The runtime half of LLVM's wasm setjmp/longjmp lowering
 * (-mllvm -wasm-enable-sjlj, on wasm exception handling): what a libc
 * provides. Must be its own translation unit, compiled without the
 * lowering; __builtin_wasm_throw(1, ...) throws the C longjmp tag
 * (__c_longjmp).
 *
 * Adapted from wasi-libc's libc-top-half/musl/src/setjmp/wasm32/rt.c
 * (https://github.com/WebAssembly/wasi-libc): the buffer layout, the
 * three functions and the tag definition follow it.  wasi-libc offers it
 * under Apache-2.0 WITH LLVM-exception, Apache-2.0 or MIT; it is used
 * here under MIT, whose text, as wasi-libc's LICENSE-MIT has it (with no
 * copyright line), is:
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
#include <stdint.h>

/* The tag LLVM throws and catches for longjmp; its value is a pointer. */
__asm__(".globl __c_longjmp\n.tagtype __c_longjmp i64\n__c_longjmp:\n");

struct jmpimpl {
	void *invocation;
	uint32_t label;
	struct { void *env; int val; } arg;
};

void
__wasm_setjmp(void *env, uint32_t label, void *invocation)
{
	struct jmpimpl *j = env;

	j->invocation = invocation;
	j->label = label;
}

uint32_t
__wasm_setjmp_test(void *env, void *invocation)
{
	struct jmpimpl *j = env;

	return j->invocation == invocation ? j->label : 0;
}

void
__wasm_longjmp(void *env, int val)
{
	struct jmpimpl *j = env;

	j->arg.env = env;
	j->arg.val = val == 0 ? 1 : val;
	__builtin_wasm_throw(1, &j->arg);
}
