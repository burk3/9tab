/* SPDX-License-Identifier: MIT */
/*
 * The <stdint.h> names emu/include/kw_emu.h needs, in Plan 9 types
 * (it includes <linux/types.h> when __KERNEL__ is defined; see
 * sys/src/9/wasm/kw.h).
 */
typedef u8int	uint8_t;
typedef u32int	uint32_t;
typedef u64int	uint64_t;
typedef s32int	int32_t;
