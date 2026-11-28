/* SPDX-License-Identifier: MIT */
/* notes: atnotify, noted(NCONT), postnote between processes, alarm, NDFLT */
#include <u.h>
#include <libc.h>

int ntest, nalarm;
double fpkeep;

int
handler(void*, char *msg)
{
	double x;

	if(strcmp(msg, "test") == 0){
		ntest++;
		x = 1.5;	/* the handler uses FP; the interrupted code's must survive */
		fpkeep = x * 3;
		return 1;
	}
	if(strcmp(msg, "alarm") == 0){
		nalarm++;
		return 1;
	}
	return 0;
}

void
main(void)
{
	int i, pid, ppid, ok;
	double f;
	Waitmsg *w;
	char buf[64];

	ok = 1;
	atnotify(handler, 1);

	/* to self */
	f = 2.25;
	postnote(PNPROC, getpid(), "test");
	if(ntest != 1 || f != 2.25){
		print("notes: FAIL self ntest %d f %g\n", ntest, f);
		ok = 0;
	}

	/* from a child */
	ppid = getpid();
	switch(pid = fork()){
	case -1:
		sysfatal("fork: %r");
	case 0:
		for(i = 0; i < 3; i++)
			if(postnote(PNPROC, ppid, "test") < 0)
				sysfatal("postnote: %r");
		exits(nil);
	}
	w = wait();
	free(w);
	sleep(10);
	if(ntest != 4){
		print("notes: FAIL child notes ntest %d\n", ntest);
		ok = 0;
	}

	/* alarm interrupts a sleep */
	alarm(50);
	i = sleep(5000);
	if(nalarm != 1){
		print("notes: FAIL alarm %d (sleep returned %d)\n", nalarm, i);
		ok = 0;
	}

	/* a note nobody handles kills (NDFLT) */
	switch(pid = fork()){
	case -1:
		sysfatal("fork: %r");
	case 0:
		atnotify(handler, 0);
		for(;;)
			sleep(1000);
	}
	sleep(20);
	postnote(PNPROC, pid, "die die die");
	w = wait();
	snprint(buf, sizeof buf, "notes %d: die die die", pid);
	if(w == nil || w->pid != pid || strcmp(w->msg, buf) != 0){
		print("notes: FAIL killed child: %s\n", w ? w->msg : "no wait");
		ok = 0;
	}
	free(w);
	print("notes: %s (%d test notes, %d alarm)\n", ok ? "ok" : "FAIL", ntest, nalarm);
	exits(ok ? nil : "fail");
}
