/* SPDX-License-Identifier: MIT */
/* deep recursion grows the stack segment on demand */
#include <u.h>
#include <libc.h>

int
deep(int n)
{
	volatile char pad[200];

	pad[0] = n;
	if(n == 0)
		return 0;
	return deep(n-1) + 1 + pad[0]*0;
}

void
main(void)
{
	int n;

	n = deep(50000);	/* about 11 MB of stack */
	print("recurse: %s %d\n", n == 50000 ? "ok" : "FAIL", n);
	exits(nil);
}
