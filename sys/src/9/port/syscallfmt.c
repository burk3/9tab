/*
 * Print functions for system call tracing.
 */
#include "u.h"
#include "../port/lib.h"
#include "mem.h"
#include "dat.h"
#include "fns.h"

#include "../../libc/9syscall/sys.h"

/*
 * User memory is copied in (uaccess.c); an address that cannot be read
 * is shown as such instead of killing the traced process.
 */
static void
fmtrwdata(Fmt* f, uintptr a, int n, char* suffix)
{
	int i;
	char *t;

	if(a == 0){
		fmtprint(f, "0x0%s", suffix);
		return;
	}
	t = smalloc(n+1);
	if(waserror()){
		free(t);
		fmtprint(f, " %#p/?%s", a, suffix);
		return;
	}
	copyin(t, a, n);
	poperror();
	t[n] = 0;
	for(i = 0; i < n; i++)
		if(t[i] <= 0x20 || t[i] >= 0x7f)	/* printable ascii? */
			t[i] = '.';

	fmtprint(f, " %#p/\"%s\"%s", a, t, suffix);
	free(t);
}

static void
fmtuserstring(Fmt* f, uintptr a, char* suffix)
{
	char *t;

	if(a == 0){
		fmtprint(f, "0/\"\"%s", suffix);
		return;
	}
	if(waserror()){
		fmtprint(f, "%#p/?%s", a, suffix);
		return;
	}
	t = ustrdup(a, 1<<16);
	poperror();
	fmtprint(f, "%#p/\"%s\"%s", a, t, suffix);
	free(t);
}

/* argv[i] of an exec, 0 at the end or if unreadable */
static uintptr
fmtuserptr(uintptr p)
{
	uintptr v;

	if(waserror())
		return 0;
	v = uptrin(p);
	poperror();
	return v;
}

void
syscallfmt(ulong syscallno, uintptr pc, Uarg *list)
{
	long l;
	Fmt fmt;
	uintptr v;
	vlong vl;
	uintptr p;
	int i[2], len;
	uintptr a, argv;
	char *t;

	fmtstrinit(&fmt);
	fmtprint(&fmt, "%uld %s ", up->pid, up->text);

	if(syscallno >= nsyscall)
		fmtprint(&fmt, " %uld ", syscallno);
	else
		fmtprint(&fmt, "%s ", sysctab[syscallno]?
			sysctab[syscallno]: "huh?");

	fmtprint(&fmt, "%p ", pc);
	switch(syscallno){
	case SYSR1:
		p = uarg(list, uintptr);
		fmtprint(&fmt, "%#p", p);
		break;
	case _ERRSTR:					/* deprecated */
	case CHDIR:
	case EXITS:
	case REMOVE:
		a = uarg(list, uintptr);
		fmtuserstring(&fmt, a, "");
		break;
	case BIND:
		a = uarg(list, uintptr);
		fmtuserstring(&fmt, a, " ");
		a = uarg(list, uintptr);
		fmtuserstring(&fmt, a, " ");
		i[0] = uarg(list, int);
		fmtprint(&fmt, "%#ux",  i[0]);
		break;
	case CLOSE:
	case NOTED:
		i[0] = uarg(list, int);
		fmtprint(&fmt, "%d", i[0]);
		break;
	case DUP:
		i[0] = uarg(list, int);
		i[1] = uarg(list, int);
		fmtprint(&fmt, "%d %d", i[0], i[1]);
		break;
	case ALARM:
		l = uarg(list, unsigned long);
		fmtprint(&fmt, "%#lud ", l);
		break;
	case EXEC:
		a = uarg(list, uintptr);
		fmtuserstring(&fmt, a, "");
		argv = uarg(list, uintptr);
		for(;;){
			a = fmtuserptr(argv);
			if(a == 0)
				break;
			fmtprint(&fmt, " ");
			fmtuserstring(&fmt, a, "");
			argv += sizeof(uintptr);
		}
		break;
	case _FSESSION:					/* deprecated */
	case _FSTAT:					/* deprecated */
	case _FWSTAT:					/* obsolete */
		i[0] = uarg(list, int);
		a = uarg(list, uintptr);
		fmtprint(&fmt, "%d %#p", i[0], a);
		break;
	case FAUTH:
		i[0] = uarg(list, int);
		a = uarg(list, uintptr);
		fmtprint(&fmt, "%d", i[0]);
		fmtuserstring(&fmt, a, "");
		break;
	case SEGBRK:
	case RENDEZVOUS:
		v = uarg(list, uintptr);
		fmtprint(&fmt, "%#p ", v);
		v = uarg(list, uintptr);
		fmtprint(&fmt, "%#p", v);
		break;
	case _MOUNT:					/* deprecated */
		i[0] = uarg(list, int);
		fmtprint(&fmt, "%d ", i[0]);
		a = uarg(list, uintptr);
		fmtuserstring(&fmt, a, " ");
		i[0] = uarg(list, int);
		fmtprint(&fmt, "%#ux ", i[0]);
		a = uarg(list, uintptr);
		fmtuserstring(&fmt, a, "");
		break;
	case OPEN:
		a = uarg(list, uintptr);
		fmtuserstring(&fmt, a, " ");
		i[0] = uarg(list, int);
		fmtprint(&fmt, "%#ux", i[0]);
		break;
	case OSEEK:					/* deprecated */
		i[0] = uarg(list, int);
		l = uarg(list, long);
		i[1] = uarg(list, int);
		fmtprint(&fmt, "%d %ld %d", i[0], l, i[1]);
		break;
	case SLEEP:
		l = uarg(list, long);
		fmtprint(&fmt, "%ld", l);
		break;
	case _STAT:					/* obsolete */
	case _WSTAT:					/* obsolete */
		a = uarg(list, uintptr);
		fmtuserstring(&fmt, a, " ");
		a = uarg(list, uintptr);
		fmtprint(&fmt, "%#p", a);
		break;
	case RFORK:
		i[0] = uarg(list, int);
		fmtprint(&fmt, "%#ux", i[0]);
		break;
	case PIPE:
	case BRK_:
		v = uarg(list, uintptr);
		fmtprint(&fmt, "%#p", v);
		break;
	case CREATE:
		a = uarg(list, uintptr);
		fmtuserstring(&fmt, a, " ");
		i[0] = uarg(list, int);
		i[1] = uarg(list, int);
		fmtprint(&fmt, "%#ux %#ux", i[0], i[1]);
		break;
	case FD2PATH:
	case FSTAT:
	case FWSTAT:
		i[0] = uarg(list, int);
		a = uarg(list, uintptr);
		l = uarg(list, unsigned long);
		fmtprint(&fmt, "%d %#p %lud", i[0], a, l);
		break;
	case NOTIFY:
	case SEGDETACH:
	case _WAIT:					/* deprecated */
		v = uarg(list, uintptr);
		fmtprint(&fmt, "%#p", v);
		break;
	case SEGATTACH:
		i[0] = uarg(list, int);
		fmtprint(&fmt, "%d ", i[0]);
		a = uarg(list, uintptr);
		fmtuserstring(&fmt, a, " ");
		/*FALLTHROUGH*/
	case SEGFREE:
	case SEGFLUSH:
		v = uarg(list, uintptr);
		l = uarg(list, unsigned long);
		fmtprint(&fmt, "%#p %lud", v, l);
		break;
	case UNMOUNT:
		a = uarg(list, uintptr);
		fmtuserstring(&fmt, a, " ");
		a = uarg(list, uintptr);
		fmtuserstring(&fmt, a, "");
		break;
	case SEMACQUIRE:
	case SEMRELEASE:
		v = uarg(list, uintptr);
		i[0] = uarg(list, int);
		fmtprint(&fmt, "%#p %d", v, i[0]);
		break;
	case TSEMACQUIRE:
		v = uarg(list, uintptr);
		l = uarg(list, ulong);
		fmtprint(&fmt, "%#p %ld", v, l);
		break;
	case SEEK:
		v = uarg(list, uintptr);
		i[0] = uarg(list, int);
		vl = uarg(list, vlong);
		i[1] = uarg(list, int);
		fmtprint(&fmt, "%#p %d %#llux %d", v, i[0], vl, i[1]);
		break;
	case FVERSION:
		i[0] = uarg(list, int);
		i[1] = uarg(list, int);
		fmtprint(&fmt, "%d %d ", i[0], i[1]);
		a = uarg(list, uintptr);
		fmtuserstring(&fmt, a, " ");
		l = uarg(list, unsigned long);
		fmtprint(&fmt, "%lud", l);
		break;
	case WSTAT:
	case STAT:
		a = uarg(list, uintptr);
		fmtuserstring(&fmt, a, " ");
		/*FALLTHROUGH*/
	case ERRSTR:
	case AWAIT:
		a = uarg(list, uintptr);
		l = uarg(list, unsigned long);
		fmtprint(&fmt, "%#p %lud", a, l);
		break;
	case MOUNT:
		i[0] = uarg(list, int);
		i[1] = uarg(list, int);
		fmtprint(&fmt, "%d %d ", i[0], i[1]);
		a = uarg(list, uintptr);
		fmtuserstring(&fmt, a, " ");
		i[0] = uarg(list, int);
		fmtprint(&fmt, "%#ux ", i[0]);
		a = uarg(list, uintptr);
		fmtuserstring(&fmt, a, "");
		break;
	case _READ:					/* deprecated */
	case PREAD:
		i[0] = uarg(list, int);
		v = uarg(list, uintptr);
		l = uarg(list, long);
		fmtprint(&fmt, "%d %#p %ld", i[0], v, l);
		if(syscallno == PREAD){
			vl = uarg(list, vlong);
			fmtprint(&fmt, " %lld", vl);
		}
		break;
	case _WRITE:					/* deprecated */
	case PWRITE:
		i[0] = uarg(list, int);
		v = uarg(list, uintptr);
		l = uarg(list, long);
		fmtprint(&fmt, "%d ", i[0]);
		len = MIN(l, 64);
		fmtrwdata(&fmt, v, len, " ");
		fmtprint(&fmt, "%ld", l);
		if(syscallno == PWRITE){
			vl = uarg(list, vlong);
			fmtprint(&fmt, " %lld", vl);
		}
		break;
	case _NSEC:
		if(sizeof(uintptr) == sizeof(vlong))
			break;
		v = uarg(list, uintptr);
		fmtprint(&fmt, "%#p", v);
		break;
	}

	t = fmtstrflush(&fmt);
	qlock(&up->debug);
	free(up->syscalltrace);
	up->syscalltrace = t;
	qunlock(&up->debug);
}

void
sysretfmt(ulong syscallno, Uarg *list, uintptr ret, uvlong start, uvlong stop)
{
	long l;
	uintptr v;
	Fmt fmt;
	vlong vl;
	int i, len;
	uintptr a;
	char *t, *errstr;

	fmtstrinit(&fmt);

	errstr = "\"\"";
	switch(syscallno){
	case EXEC:
	case SEGBRK:
	case SEGATTACH:
	case RENDEZVOUS:
		if((void *)ret == (void*)-1)
			errstr = up->syserrstr;
		fmtprint(&fmt, " = %#p", (void *)ret);
		break;
	case AWAIT:
		a = uarg(list, uintptr);
		l = uarg(list, unsigned long);
		if(ret > 0){
			fmtuserstring(&fmt, a, " ");
			fmtprint(&fmt, "%lud = %ld", l, (long)ret);
		}
		else{
			fmtprint(&fmt, "%#p/\"\" %lud = %ld", a, l, (long)ret);
			errstr = up->syserrstr;
		}
		break;
	case _ERRSTR:
	case ERRSTR:
		a = uarg(list, uintptr);
		if(syscallno == _ERRSTR)
			l = 64;
		else
			l = uarg(list, unsigned long);
		if(ret > 0){
			fmtuserstring(&fmt, a, " ");
			fmtprint(&fmt, "%lud = %ld", l, (long)ret);
		}
		else{
			fmtprint(&fmt, "\"\" %lud = %ld", l, (long)ret);
			errstr = up->syserrstr;
		}
		break;
	case FD2PATH:
		i = uarg(list, int);
		USED(i);
		a = uarg(list, uintptr);
		l = uarg(list, unsigned long);
		if(ret > 0){
			fmtuserstring(&fmt, a, " ");
			fmtprint(&fmt, "%lud = %ld", l, (long)ret);
		}
		else{
			fmtprint(&fmt, "\"\" %lud = %ld", l, (long)ret);
			errstr = up->syserrstr;
		}
		break;
	case _READ:
	case PREAD:
		i = uarg(list, int);
		USED(i);
		v = uarg(list, uintptr);
		l = uarg(list, long);
		if(ret > 0){
			len = MIN(ret, 64);
			fmtrwdata(&fmt, v, len, "");
		}
		else{
			fmtprint(&fmt, "/\"\"");
			errstr = up->syserrstr;
		}
		fmtprint(&fmt, " %ld", l);
		if(syscallno == PREAD){
			vl = uarg(list, vlong);
			fmtprint(&fmt, " %lld", vl);
		}
		fmtprint(&fmt, " = %ld", (long)ret);
		break;
	case _NSEC:
		if(sizeof(uintptr) == sizeof(vlong)){
			fmtprint(&fmt, " = %lld", (vlong)ret);
			break;
		}
		/* wet floor */
	case ALARM:
	case _WRITE:
	case PWRITE:
	default:
		if((long)ret == -1)
			errstr = up->syserrstr;
		fmtprint(&fmt, " = %ld", (long)ret);
		break;
	}
	fmtprint(&fmt, " %s %#llud %#llud\n", errstr, start, stop);

	t = fmtstrflush(&fmt);
	qlock(&up->debug);
	free(up->syscalltrace);
	up->syscalltrace = t;
	qunlock(&up->debug);
}
