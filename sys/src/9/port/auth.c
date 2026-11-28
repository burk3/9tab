#include	"u.h"
#include	"../port/lib.h"
#include	"mem.h"
#include	"dat.h"
#include	"fns.h"
#include	"../port/error.h"

#include	<authsrv.h>

char	*eve;
char	hostdomain[DOMLEN];

/*
 *  return true if current user is eve
 */
int
iseve(void)
{
	return strcmp(eve, up->user) == 0;
}

uintptr
sysfversion(Uarg *list)
{
	int msize, arglen, fd;
	char *vers;
	uintptr uvers;
	Chan *c;

	fd = uarg(list, int);
	msize = uarg(list, int);
	uvers = uarg(list, uintptr);
	arglen = uarg(list, int);
	validaddr(uvers, arglen, 1);
	if(arglen <= 0 || arglen > 8192)
		error(Ebadarg);
	vers = systmp(arglen);
	copyin(vers, uvers, arglen);
	/* check there's a NUL in the version string */
	if(memchr(vers, 0, arglen) == nil)
		error(Ebadarg);
	c = fdtochan(fd, ORDWR, 0, 1);
	if(waserror()){
		cclose(c);
		nexterror();
	}
	msize = mntversion(c, vers, msize, arglen);
	cclose(c);
	poperror();
	copyout(uvers, vers, arglen);	/* the version agreed on */
	return msize;
}

uintptr
sys_fsession(Uarg *list)
{
	int fd;
	uintptr str;
	uint len;

	/* deprecated; backwards compatibility only */
	fd = uarg(list, int);
	str = uarg(list, uintptr);
	len = uarg(list, uint);
	if(len == 0)
		error(Ebadarg);
	validaddr(str, len, 1);
	uzero(str, 1);
	USED(fd);
	return 0;
}

uintptr
sysfauth(Uarg *list)
{
	Chan *c, *ac;
	char *aname;
	int fd;

	fd = uarg(list, int);
	aname = ustring(uarg(list, uintptr));
	aname = validnamedup(aname, 1);
	if(waserror()){
		free(aname);
		nexterror();
	}
	c = fdtochan(fd, ORDWR, 0, 1);
	if(waserror()){
		cclose(c);
		nexterror();
	}

	ac = mntauth(c, aname);
	/* at this point ac is responsible for keeping c alive */
	poperror();	/* c */
	cclose(c);
	poperror();	/* aname */
	free(aname);

	if(waserror()){
		cclose(ac);
		nexterror();
	}

	/* always mark it close on exec */
	fd = newfd(ac, OCEXEC);
	if(fd < 0)
		error(Enofd);
	poperror();	/* ac */

	return (uintptr)fd;
}

/*
 *  called by devcons() for user device
 *
 *  anyone can become none
 */
long
userwrite(char *a, int n)
{
	if(n!=4 || strncmp(a, "none", 4)!=0)
		error(Eperm);
	procsetuser("none");
	return n;
}

/*
 *  called by devcons() for host owner/domain
 *
 *  writing hostowner also sets user
 */
long
hostownerwrite(char *a, int n)
{
	char buf[KNAMELEN];

	if(!iseve())
		error(Eperm);
	if(n <= 0)
		error(Ebadarg);
	if(n >= sizeof buf)
		error(Etoolong);
	memmove(buf, a, n);
	buf[n] = 0;

	renameuser(eve, buf);
	srvrenameuser(eve, buf);
	shrrenameuser(eve, buf);
	kstrdup(&eve, buf);
	procsetuser(buf);
	return n;
}

long
hostdomainwrite(char *a, int n)
{
	char buf[DOMLEN];

	if(!iseve())
		error(Eperm);
	if(n <= 0 || n >= DOMLEN)
		error(Ebadarg);
	memset(buf, 0, DOMLEN);
	strncpy(buf, a, n);
	if(buf[0] == 0)
		error(Ebadarg);
	memmove(hostdomain, buf, DOMLEN);
	return n;
}
