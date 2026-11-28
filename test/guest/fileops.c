/* SPDX-License-Identifier: MIT */
/* dup, seek, stat/wstat on /env, errstr, await */
#include <u.h>
#include <libc.h>

int ok = 1;

void
fail(char *what)
{
	print("fileops: FAIL %s: %r\n", what);
	ok = 0;
}

void
main(void)
{
	int fd, fd2, n;
	char buf[ERRMAX], abuf[256];
	Dir *d, nd;

	fd = create("/env/fileopstest", ORDWR, 0666);
	if(fd < 0)
		fail("create");
	if(write(fd, "hello, world", 12) != 12)
		fail("write");
	fd2 = dup(fd, -1);
	if(fd2 < 0)
		fail("dup");
	if(seek(fd2, 7, 0) != 7)
		fail("seek");
	n = read(fd, buf, sizeof buf);
	if(n != 5 || memcmp(buf, "world", 5) != 0)
		fail("read after seek on dup");
	if(seek(fd, -5, 2) != 7)
		fail("seek from end");
	d = dirfstat(fd);
	if(d == nil || d->length != 12 || strcmp(d->name, "fileopstest") != 0)
		fail("dirfstat");
	free(d);
	close(fd);
	close(fd2);
	/* devenv refuses wstat (devwstat): the error comes back */
	nulldir(&nd);
	nd.name = "fileopstest2";
	if(dirwstat("/env/fileopstest", &nd) >= 0)
		fail("dirwstat succeeded");
	rerrstr(buf, sizeof buf);
	if(strcmp(buf, "permission denied") != 0){
		print("fileops: FAIL wstat error '%s'\n", buf);
		ok = 0;
	}
	d = dirstat("/env/fileopstest");
	if(d == nil || d->length != 12)
		fail("dirstat");
	free(d);
	if(remove("/env/fileopstest") < 0)
		fail("remove");

	/* errstr: the last error comes back, and the buffer is swapped in */
	if(open("/nonexistent/file", OREAD) >= 0)
		fail("open nonexistent");
	rerrstr(buf, sizeof buf);
	if(strstr(buf, "does not exist") == nil){
		print("fileops: FAIL errstr '%s'\n", buf);
		ok = 0;
	}
	strcpy(buf, "my own error");
	errstr(buf, sizeof buf);
	rerrstr(buf, sizeof buf);
	if(strcmp(buf, "my own error") != 0){
		print("fileops: FAIL errstr swap '%s'\n", buf);
		ok = 0;
	}

	/* await: the raw wait message */
	switch(n = fork()){
	case -1:
		fail("fork");
		break;
	case 0:
		exits("bye now");
	}
	if(await(abuf, sizeof abuf) < 0)
		fail("await");
	snprint(buf, sizeof buf, "%d ", n);
	if(strncmp(abuf, buf, strlen(buf)) != 0 || strstr(abuf, "bye now") == nil){
		print("fileops: FAIL await '%s'\n", abuf);
		ok = 0;
	}
	print("fileops: %s await '%s'\n", ok ? "ok" : "FAIL", abuf);
	exits(nil);
}
