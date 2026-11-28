/* SPDX-License-Identifier: MIT */
/*
 * mkref db user password: what auth/changeuser does for a new Plan 9 user
 * (install() and setkey() in cmd/auth/changeuser.c and lib/readwrite.c),
 * without the console dialogue: passtokey() from libauthsrv, then create
 * db/user, write key (DES) and aeskey, and expire=0 ("never").
 */
#include <u.h>
#include <libc.h>
#include <authsrv.h>

static void
put(char *db, char *u, char *f, void *p, int n)
{
	char buf[256];
	int fd;

	snprint(buf, sizeof buf, "%s/%s/%s", db, u, f);
	if((fd = open(buf, OWRITE)) < 0 || write(fd, p, n) != n)
		sysfatal("%s: %r", buf);
	close(fd);
}

void
main(int argc, char **argv)
{
	char buf[256];
	Authkey k;
	int fd;

	if(argc != 4){
		fprint(2, "usage: mkref db user password\n");
		exits("usage");
	}
	passtokey(&k, argv[3]);
	snprint(buf, sizeof buf, "%s/%s", argv[1], argv[2]);
	if((fd = create(buf, OREAD, 0777|DMDIR)) < 0)
		sysfatal("create %s: %r", buf);
	close(fd);
	put(argv[1], argv[2], "key", k.des, DESKEYLEN);
	put(argv[1], argv[2], "aeskey", k.aes, AESKEYLEN);
	put(argv[1], argv[2], "expire", "0", 1);
	print("mkref: %s installed\n", argv[2]);
	exits(nil);
}
