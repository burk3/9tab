/* SPDX-License-Identifier: MIT */
/* fork + wait: exit statuses and pids come back */
#include <u.h>
#include <libc.h>

void
main(void)
{
	int i, pid[8], n, ok;
	char want[32];
	Waitmsg *w;

	for(i = 0; i < nelem(pid); i++){
		switch(pid[i] = fork()){
		case -1:
			sysfatal("fork: %r");
		case 0:
			if(i == 0)
				exits(nil);
			snprint(want, sizeof want, "status%d", i);
			exits(want);
		}
	}
	ok = 1;
	for(n = 0; n < nelem(pid); n++){
		w = wait();
		if(w == nil)
			sysfatal("wait: %r");
		for(i = 0; i < nelem(pid); i++)
			if(pid[i] == w->pid)
				break;
		if(i == nelem(pid)){
			print("forkwait: FAIL unknown pid %d\n", w->pid);
			ok = 0;
		} else {
			if(i == 0)
				want[0] = 0;
			else
				snprint(want, sizeof want, "forkwait %d: status%d", w->pid, i);
			if(strcmp(w->msg, want) != 0){
				print("forkwait: FAIL pid %d msg '%s' want '%s'\n", w->pid, w->msg, want);
				ok = 0;
			}
			pid[i] = -2;
		}
		free(w);
	}
	if(wait() != nil){
		print("forkwait: FAIL extra wait\n");
		ok = 0;
	}
	print("forkwait: %s\n", ok ? "ok" : "FAIL");
	exits(ok ? nil : "fail");
}
