// SPDX-License-Identifier: MIT
/*
 * The runtime half of LLVM's wasm setjmp/longjmp lowering
 * (-mllvm -wasm-enable-sjlj, on wasm exception handling): what a libc
 * provides. Must be its own translation unit, compiled without the
 * lowering; __builtin_wasm_throw(1, ...) throws the C longjmp tag
 * (__c_longjmp).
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
