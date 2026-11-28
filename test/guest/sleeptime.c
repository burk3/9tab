/* SPDX-License-Identifier: MIT */
/* sleep accuracy: each sleep(ms) takes at least ms, not much more */
#include <u.h>
#include <libc.h>

void
main(void)
{
	static int ms[] = { 1, 10, 50, 100, 250 };
	int i, ok;
	vlong t0, dt;

	ok = 1;
	for(i = 0; i < nelem(ms); i++){
		t0 = nsec();
		sleep(ms[i]);
		dt = nsec() - t0;
		print("sleeptime: %d ms took %lld.%03lld ms\n", ms[i], dt/1000000, (dt/1000)%1000);
		if(dt < (vlong)ms[i]*1000000 - 1000000 || dt > (vlong)(ms[i]+50)*1000000)
			ok = 0;
	}
	print("sleeptime: %s\n", ok ? "ok" : "FAIL");
	exits(nil);
}
