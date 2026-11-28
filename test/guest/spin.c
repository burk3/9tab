/* SPDX-License-Identifier: MIT */
/* spin [seconds]: burn CPU without system calls */
#include <u.h>
#include <libc.h>

void
main(int argc, char **argv)
{
	vlong end;
	ulong x;
	long i;

	end = nsec() + (vlong)(argc > 1 ? atoi(argv[1]) : 5)*1000000000LL;
	x = 1;
	while(nsec() < end)
		for(i = 0; i < 10000000; i++)
			x = x*1103515245 + 12345;
	print("spin: done %lux\n", x);
	exits(nil);
}
