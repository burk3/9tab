/* SPDX-License-Identifier: MIT */
/* nsec is monotonic and real; cputime grows with work */
#include <u.h>
#include <libc.h>

void
main(void)
{
	vlong t0, t1, prev, now;
	double c0, c1;
	int i, ok;
	ulong x;

	ok = 1;
	prev = nsec();
	for(i = 0; i < 1000; i++){
		now = nsec();
		if(now < prev)
			ok = 0;
		prev = now;
	}
	t0 = nsec();
	c0 = cputime();
	x = 1;
	for(i = 0; i < 20000000; i++)
		x = x*1103515245 + 12345;
	c1 = cputime();
	t1 = nsec();
	if(c1 <= c0 || t1 <= t0)
		ok = 0;
	print("timeops: %s nsec %lld cputime %.3f s for %lld ms of work (%lux)\n",
		ok ? "ok" : "FAIL", t1, c1-c0, (t1-t0)/1000000, x);
	exits(nil);
}
