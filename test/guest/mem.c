/* SPDX-License-Identifier: MIT */
/* malloc and brk: grow, touch, free, grow again */
#include <u.h>
#include <libc.h>

enum { Chunk = 1024*1024, N = 48 };

void
main(void)
{
	uchar *p[N];
	int i, j, ok, round;
	void *b0, *b1;

	ok = 1;
	for(round = 0; round < 2; round++){
		for(i = 0; i < N; i++){
			p[i] = malloc(Chunk);
			if(p[i] == nil){
				print("mem: FAIL malloc %d MB: %r\n", i);
				exits("fail");
			}
			for(j = 0; j < Chunk; j += 4096)
				p[i][j] = i+j;
		}
		for(i = 0; i < N; i++)
			for(j = 0; j < Chunk; j += 4096)
				if(p[i][j] != (uchar)(i+j))
					ok = 0;
		for(i = 0; i < N; i++)
			free(p[i]);
	}
	b0 = sbrk(0);
	if(sbrk(8*Chunk) == (void*)-1)
		ok = 0;
	b1 = sbrk(0);
	if((uchar*)b1 - (uchar*)b0 < 8*Chunk)
		ok = 0;
	memset(b0, 1, 8*Chunk);
	if(brk(b0) < 0)
		ok = 0;
	print("mem: %s %d MB twice, brk +%d MB and back\n", ok ? "ok" : "FAIL", N, 8);
	exits(nil);
}
