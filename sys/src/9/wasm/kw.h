/* SPDX-License-Identifier: MIT */
/*
 * kwemu, the arm64 user-mode CPU (emu/include/kw_emu.h, emu/KERNEL.md).
 * Include after u.h; kw_emu.h's integer types come from
 * wasm/include/linux/types.h.
 */
#define __KERNEL__
#include <kw_emu.h>
#undef __KERNEL__

_Static_assert(sizeof(struct kw_regs) == 800, "kw_regs");
_Static_assert(sizeof(struct kw_regs) <= sizeof(((PFPU*)0)->kwregs), "PFPU.kwregs");

extern struct kw_cpu *kwcpu;

#define KWREGS(p)	((struct kw_regs*)(p)->kwregs)
