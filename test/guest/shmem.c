/* SPDX-License-Identifier: MIT */
/* rfork(RFMEM|RFPROC): shared memory, rendezvous, semacquire/semrelease */
#include <u.h>
#include <libc.h>

enum { N = 20000, P = 3 };

long semlock = 1;
long counter;
long done;

void
worker(int id)
{
	int i;

	rendezvous((void*)(uintptr)(100+id), (void*)1);	/* wait for go */
	for(i = 0; i < N; i++){
		semacquire(&semlock, 1);
		counter++;
		if(i % 1000 == 0)
			sleep(0);
		semrelease(&semlock, 1);
	}
	semrelease(&done, 1);
	_exits(nil);
}

void
main(void)
{
	int i, n;

	for(i = 0; i < P; i++){
		switch(rfork(RFMEM|RFPROC)){
		case -1:
			sysfatal("rfork: %r");
		case 0:
			worker(i);
		}
	}
	for(i = 0; i < P; i++)
		rendezvous((void*)(uintptr)(100+i), (void*)2);
	for(i = 0; i < P; i++)
		semacquire(&done, 1);
	n = 0;
	while(waitpid() > 0)
		n++;
	if(counter == P*N && n == P)
		print("shmem: ok %ld\n", counter);
	else
		print("shmem: FAIL counter %ld want %d, %d children\n", counter, P*N, n);
	exits(nil);
}
