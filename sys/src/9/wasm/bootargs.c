/* SPDX-License-Identifier: MIT */
/*
 * The boot configuration: plan9.ini-style key=value lines, copied
 * from the host (host_conf).
 */
#include	"u.h"
#include	"../port/lib.h"
#include	"mem.h"
#include	"dat.h"
#include	"fns.h"
#include	"../port/error.h"

enum {
	BOOTARGSLEN	= 16*1024,
	MAXCONF		= 64,
};

static char bootargs[BOOTARGSLEN];
static char *confname[MAXCONF];
static char *confval[MAXCONF];
static int nconf;

static int
findconf(char *k)
{
	int i;

	for(i = 0; i < nconf; i++)
		if(cistrcmp(confname[i], k) == 0)
			return i;
	return -1;
}

static void
addconf(char *k, char *v)
{
	int i;

	i = findconf(k);
	if(i < 0){
		if(nconf >= MAXCONF)
			return;
		i = nconf++;
		confname[i] = k;
	}
	confval[i] = v;
}

static void
plan9iniinit(char *s)
{
	char *toks[MAXCONF];
	int i, n;
	char *v;

	n = getfields(s, toks, MAXCONF, 1, "\n");
	for(i = 0; i < n; i++){
		if(toks[i][0] == '#')
			continue;
		v = strchr(toks[i], '=');
		if(v == nil)
			continue;
		*v++ = '\0';
		addconf(toks[i], v);
	}
}

void
bootargsinit(void)
{
	int n;

	n = host_conf(HOSTPTR(bootargs), sizeof(bootargs)-1);
	if(n < 0)
		n = 0;
	if(n > sizeof(bootargs)-1){
		print("bootargs: configuration truncated to %d bytes\n", (int)sizeof(bootargs)-1);
		n = sizeof(bootargs)-1;
	}
	bootargs[n] = '\0';
	plan9iniinit(bootargs);
	/* the uart is the console, unless the host gives the node a screen */
	if(findconf("console") < 0 && !screenpresent())
		addconf("console", "0");
}

char*
getconf(char *name)
{
	int i;

	if((i = findconf(name)) < 0)
		return nil;
	return confval[i];
}

void
setconfenv(void)
{
	int i;

	for(i = 0; i < nconf; i++){
		if(confname[i][0] != '*')
			ksetenv(confname[i], confval[i], 0);
		ksetenv(confname[i], confval[i], 1);
	}
}

void
writeconf(void)
{
	char *p, *q;
	int n;

	p = getconfenv();
	if(waserror()) {
		free(p);
		nexterror();
	}

	/* convert to name=value\n format */
	for(q=p; *q; q++) {
		q += strlen(q);
		*q = '=';
		q += strlen(q);
		*q = '\n';
	}
	n = q - p + 1;
	if(n >= BOOTARGSLEN)
		error("kernel configuration too large");
	memmove(bootargs, p, n);
	memset(bootargs+n, 0, BOOTARGSLEN-n);
	poperror();
	free(p);
}
