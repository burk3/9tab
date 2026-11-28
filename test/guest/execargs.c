/* SPDX-License-Identifier: MIT */
/* exec with a long argv and a large environment */
#include <u.h>
#include <libc.h>

enum { Nargs = 2000, Arglen = 40, Envlen = 100000 };

void
main(int argc, char **argv)
{
	char **av, *e;
	int i, j, n;
	ulong sum;

	if(argc > 1 && strcmp(argv[1], "-child") == 0){
		sum = 0;
		for(i = 2; i < argc; i++)
			for(j = 0; argv[i][j]; j++)
				sum += argv[i][j];
		e = getenv("bigenv");
		n = e ? strlen(e) : -1;
		print("execargs: %s argc %d sum %lud env %d\n",
			argc == Nargs+2 && n == Envlen ? "ok" : "FAIL", argc, sum, n);
		exits(nil);
	}
	e = malloc(Envlen+1);
	memset(e, 'e', Envlen);
	e[Envlen] = 0;
	putenv("bigenv", e);
	av = malloc((Nargs+3)*sizeof(char*));
	av[0] = argv[0];
	av[1] = "-child";
	for(i = 0; i < Nargs; i++){
		av[i+2] = malloc(Arglen+1);
		for(j = 0; j < Arglen; j++)
			av[i+2][j] = 'a' + (i+j)%26;
		av[i+2][Arglen] = 0;
	}
	av[Nargs+2] = nil;
	exec(argv[0], av);
	print("execargs: FAIL exec: %r\n");
	exits("exec");
}
