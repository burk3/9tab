/* SPDX-License-Identifier: MIT */
/* test/emu/guest.S as one flat image at UTZERO (0x10000). */
ENTRY(_start)
SECTIONS
{
	. = 0x10000;
	.text : { *(.text*) *(.rodata*) *(.data*) }
	/DISCARD/ : { *(.comment) *(.note*) *(.eh_frame*) }
}
