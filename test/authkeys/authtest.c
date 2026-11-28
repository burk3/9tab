/* SPDX-License-Identifier: MIT */
/*
 * authtest dom user: a dp9ik client (key user=user) and a dp9ik server
 * (the host owner's key) authenticate each other over a pipe through
 * factotum, which gets the tickets from the auth server for dom.
 * The server reports after the client has exited, so lines never mix.
 */
#include <u.h>
#include <libc.h>
#include <auth.h>

static void
show(char *who, AuthInfo *ai)
{
	char buf[256], *p, *e;
	int i;

	p = buf;
	e = buf + sizeof buf;
	p = seprint(p, e, "%s: ok cuid=%s suid=%s nsecret=%d secret=", who, ai->cuid, ai->suid, ai->nsecret);
	for(i = 0; i < ai->nsecret && i < 16; i++)
		p = seprint(p, e, "%2.2ux", ai->secret[i]);
	seprint(p, e, "\n");
	write(1, buf, strlen(buf));
}

void
main(int argc, char **argv)
{
	int p[2], pid;
	AuthInfo *ai;
	Waitmsg *w;
	char *err, ebuf[ERRMAX];

	if(argc != 3){
		fprint(2, "usage: authtest dom user\n");
		exits("usage");
	}
	quotefmtinstall();
	if(pipe(p) < 0)
		sysfatal("pipe: %r");
	alarm(60*1000);
	switch(pid = fork()){
	case -1:
		sysfatal("fork: %r");
	case 0:
		close(p[0]);
		ai = auth_proxy(p[1], nil, "proto=dp9ik role=client dom=%q user=%q", argv[1], argv[2]);
		if(ai == nil){
			print("client: fail: %r\n");
			exits("client");
		}
		show("client", ai);
		exits(nil);
	}
	close(p[1]);
	err = nil;
	ai = auth_proxy(p[0], nil, "proto=dp9ik role=server dom=%q", argv[1]);
	if(ai == nil)
		rerrstr(ebuf, sizeof ebuf);
	close(p[0]);
	while((w = wait()) != nil){
		if(w->pid == pid && w->msg[0])
			err = "client";
		free(w);
	}
	if(ai == nil){
		print("server: fail: %s\n", ebuf);
		err = "server";
	} else
		show("server", ai);
	exits(err);
}
