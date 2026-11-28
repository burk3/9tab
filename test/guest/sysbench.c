/* SPDX-License-Identifier: MIT */
/* trivial system calls per second (errstr), and fork+wait per second */
#include <u.h>
#include <libc.h>

void
main(int argc, char **argv)
{
	int i, n;
	vlong t0, dt;
	char buf[ERRMAX];

	n = argc > 1 ? atoi(argv[1]) : 100000;
	buf[0] = 0;
	t0 = nsec();
	for(i = 0; i < n; i++)
		errstr(buf, sizeof buf);
	dt = nsec() - t0;
	print("sysbench: %d errstr calls in %lld ms, %lld/s\n", n, dt/1000000, dt > 0 ? (vlong)n*1000000000LL/dt : 0);
	n /= 100;
	t0 = nsec();
	for(i = 0; i < n; i++){
		switch(fork()){
		case -1:
			sysfatal("fork: %r");
		case 0:
			exits(nil);
		}
		free(wait());
	}
	dt = nsec() - t0;
	print("sysbench: %d fork+wait in %lld ms, %lld/s\n", n, dt/1000000, dt > 0 ? (vlong)n*1000000000LL/dt : 0);
	exits(nil);
}
