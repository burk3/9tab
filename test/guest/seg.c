/* SPDX-License-Identifier: MIT */
/* segattach, segbrk, segdetach; shared segments survive fork */
#include <u.h>
#include <libc.h>

void
main(void)
{
	ulong *p, *q;
	int i, ok;
	Waitmsg *w;

	ok = 1;
	p = segattach(0, "shared", (void*)0x10000000, 1024*1024);	/* room to grow */
	if(p == (void*)-1)
		sysfatal("segattach: %r");
	for(i = 0; i < 1024*1024/sizeof(ulong); i += 512)
		p[i] = i;
	switch(fork()){
	case -1:
		sysfatal("fork: %r");
	case 0:
		for(i = 0; i < 1024*1024/sizeof(ulong); i += 512)
			if(p[i] != i)
				exits("child sees wrong data");
		p[1] = 0xfeed;	/* shared: the parent sees it */
		exits(nil);
	}
	w = wait();
	if(w == nil || w->msg[0] != 0){
		print("seg: FAIL child: %s\n", w ? w->msg : "no wait");
		ok = 0;
	}
	if(p[1] != 0xfeed){
		print("seg: FAIL shared write not seen\n");
		ok = 0;
	}
	q = segbrk(p, (char*)p + 4*1024*1024);
	if(q == (void*)-1){
		print("seg: FAIL segbrk: %r\n");
		ok = 0;
	} else {
		p[4*1024*1024/sizeof(ulong) - 1] = 7;
		if(p[4*1024*1024/sizeof(ulong) - 1] != 7)
			ok = 0;
	}
	if(segdetach(p) < 0){
		print("seg: FAIL segdetach: %r\n");
		ok = 0;
	}
	if(segattach(0, "nonexistent", nil, 4096) != (void*)-1){
		print("seg: FAIL nonexistent class attached\n");
		ok = 0;
	}
	print("seg: %s\n", ok ? "ok" : "FAIL");
	exits(nil);
}
