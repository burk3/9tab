/* SPDX-License-Identifier: MIT */
/* error() and a channel for test/sjlj/cases.c, in their own object. */
typedef long long jmp_buf[4];
typedef struct Label Label;
struct Label
{
	jmp_buf	jb;
};
extern _Noreturn void longjmp(jmp_buf, int);

Label errlab[8];
int nerrlab;

void
maybeerror(int x)
{
	if(x)
		longjmp(errlab[--nerrlab].jb, 1);
}

static int chans[4];

void*
mkchan(int id)
{
	chans[0] = id;
	return &chans[0];
}

int
chanid(void *c)
{
	return *(int*)c;
}
