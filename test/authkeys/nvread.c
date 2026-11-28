/* SPDX-License-Identifier: MIT */
/* print what readnvram(&safe, 0) gets from $nvram */
#include <u.h>
#include <libc.h>
#include <authsrv.h>

static void
hex(char *tag, uchar *p, int n)
{
	int i;

	print(" %s=", tag);
	for(i = 0; i < n; i++)
		print("%2.2ux", p[i]);
}

void
main(void)
{
	Nvrsafe s;
	int r;

	print("offsets machsum=%d authkey=%d config=%d configsum=%d authid=%d authidsum=%d authdom=%d authdomsum=%d aesmachkey=%d aesmachsum=%d\n",
		(int)offsetof(Nvrsafe, machsum), (int)offsetof(Nvrsafe, authkey), (int)offsetof(Nvrsafe, config),
		(int)offsetof(Nvrsafe, configsum), (int)offsetof(Nvrsafe, authid), (int)offsetof(Nvrsafe, authidsum),
		(int)offsetof(Nvrsafe, authdom), (int)offsetof(Nvrsafe, authdomsum), (int)offsetof(Nvrsafe, aesmachkey),
		(int)offsetof(Nvrsafe, aesmachsum));
	memset(&s, 0x55, sizeof s);
	r = readnvram(&s, 0);
	print("readnvram=%d sizeof=%d authid=[%.*s] authdom=[%.*s]", r, (int)sizeof s,
		utfnlen(s.authid, ANAMELEN), s.authid, utfnlen(s.authdom, DOMLEN), s.authdom);
	hex("aes", s.aesmachkey, AESKEYLEN);
	hex("des", (uchar*)s.machkey, DESKEYLEN);
	print("\n");
	exits(r < 0 ? "readnvram failed" : nil);
}
