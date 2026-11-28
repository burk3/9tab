/* SPDX-License-Identifier: MIT */
/*
 * The shadow-stack pointer (__stack_pointer) for the JSPI kernel
 * stacks (AGENTS.md decision 5).  kswitch (../../sys/src/9/wasm/stack.c)
 * saves it in a local across the suspending host_switch; proc_entry,
 * the promising export that starts every new stack, sets it to the
 * Proc's own region before entering C.
 */
	.globaltype __stack_pointer, i64
	.functype procentrysp (i32) -> (i64)
	.functype procentry (i32) -> ()

	.text

	.globl getsp
	.type getsp,@function
getsp:
	.functype getsp () -> (i64)
	global.get __stack_pointer
	end_function

	.globl setsp
	.type setsp,@function
setsp:
	.functype setsp (i64) -> ()
	local.get 0
	global.set __stack_pointer
	end_function

	.globl proc_entry
	.type proc_entry,@function
proc_entry:
	.functype proc_entry (i32) -> ()
	local.get 0
	call procentrysp
	global.set __stack_pointer
	local.get 0
	call procentry
	unreachable
	end_function
