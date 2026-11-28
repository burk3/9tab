/* SPDX-License-Identifier: MIT */
/* libthread: procs and threads passing a token around a ring of channels */
#include <u.h>
#include <libc.h>
#include <thread.h>

enum { Nproc = 4, Nthr = 3, Rounds = 500 };

Channel *ring[Nproc*Nthr+1];
Channel *fin;

void
hop(void *a)
{
	int i, me;
	ulong v;

	me = (int)(uintptr)a;
	for(i = 0; i < Rounds; i++){
		v = recvul(ring[me]);
		sendul(ring[me+1], v+1);
	}
	sendul(fin, me);
}

void
starter(void *a)
{
	int p, t;

	p = (int)(uintptr)a;
	for(t = 1; t < Nthr; t++)
		threadcreate(hop, (void*)(uintptr)(p*Nthr+t), 8192);
	hop((void*)(uintptr)(p*Nthr));
}

void
threadmain(int, char**)
{
	int i, n;
	ulong v;

	n = Nproc*Nthr;
	for(i = 0; i <= n; i++)
		ring[i] = chancreate(sizeof(ulong), 0);
	fin = chancreate(sizeof(ulong), n);
	for(i = 0; i < Nproc; i++)
		proccreate(starter, (void*)(uintptr)i, 16384);
	v = 0;
	for(i = 0; i < Rounds; i++){
		sendul(ring[0], v);
		v = recvul(ring[n]);
	}
	for(i = 0; i < n; i++)
		recvul(fin);
	if(v == (ulong)Rounds*n)
		print("threads: ok %d procs %d threads %lud hops\n", Nproc, n, v);
	else
		print("threads: FAIL %lud hops, want %d\n", v, Rounds*n);
	threadexitsall(nil);
}
