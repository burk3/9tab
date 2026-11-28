/* SPDX-License-Identifier: MIT */
/* a nil dereference: 9front's suicide message, the process left Broken */
#include <u.h>
#include <libc.h>

void
main(void)
{
	int *volatile p;

	p = nil;
	print("nilderef: reading nil\n");
	print("nilderef: %d\n", *p);
	exits("not reached");
}
