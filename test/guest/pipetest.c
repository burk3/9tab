/* SPDX-License-Identifier: MIT */
/* pipe throughput with large writes, and atomic writes from several writers */
#include <u.h>
#include <libc.h>

enum { Total = 32*1024*1024, Big = 256*1024, Rec = 4096, Nrec = 500, Nw = 4 };

void
main(void)
{
	int p[2], i, n, ok, bad;
	long got;
	uchar *buf;
	vlong t0, dt;

	ok = 1;
	buf = malloc(Big);

	/* throughput */
	if(pipe(p) < 0)
		sysfatal("pipe: %r");
	switch(fork()){
	case -1:
		sysfatal("fork: %r");
	case 0:
		close(p[0]);
		memset(buf, 'x', Big);
		for(got = 0; got < Total; got += Big)
			if(write(p[1], buf, Big) != Big)
				exits("write");
		exits(nil);
	}
	close(p[1]);
	t0 = nsec();
	for(got = 0; (n = read(p[0], buf, Big)) > 0; got += n)
		;
	dt = nsec() - t0;
	close(p[0]);
	free(wait());
	if(got != Total)
		ok = 0;
	print("pipetest: %ld bytes in %lld ms, %lld MB/s\n", got, dt/1000000, dt > 0 ? (vlong)got*1000/dt : 0);

	/* atomicity: records of Rec bytes from Nw writers arrive whole */
	if(pipe(p) < 0)
		sysfatal("pipe: %r");
	for(i = 0; i < Nw; i++){
		switch(fork()){
		case -1:
			sysfatal("fork: %r");
		case 0:
			close(p[0]);
			memset(buf, 'A'+i, Rec);
			for(n = 0; n < Nrec; n++)
				if(write(p[1], buf, Rec) != Rec)
					exits("write");
			exits(nil);
		}
	}
	close(p[1]);
	bad = 0;
	got = 0;
	while((n = read(p[0], buf, Rec)) > 0){
		got += n;
		if(n != Rec)
			bad++;
		for(i = 1; i < n; i++)
			if(buf[i] != buf[0]){
				bad++;
				break;
			}
	}
	close(p[0]);
	for(i = 0; i < Nw; i++)
		free(wait());
	if(bad || got != (long)Rec*Nrec*Nw)
		ok = 0;
	print("pipetest: %s, %ld bytes in records, %d torn\n", ok ? "ok" : "FAIL", got, bad);
	exits(nil);
}
