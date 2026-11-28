/* SPDX-License-Identifier: MIT */
/* a CPU-bound loop; MIPS from cycles() (kwemu counts instructions) and nsec */
#include <u.h>
#include <libc.h>

void
main(int argc, char **argv)
{
	uvlong c0, c1;
	vlong t0, dt;
	ulong x, y;
	long i, n;

	n = argc > 1 ? atol(argv[1]) : 50000000;
	x = 1;
	y = 7;
	t0 = nsec();
	cycles(&c0);
	for(i = 0; i < n; i++){
		x = x*1103515245 + 12345;
		y ^= x >> 3;
	}
	cycles(&c1);
	dt = nsec() - t0;
	print("cpubench: %llud instructions in %lld ms, %lld MIPS (%lux)\n",
		c1-c0, dt/1000000, dt > 0 ? (vlong)(c1-c0)*1000/dt : 0, x^y);
	exits(nil);
}
