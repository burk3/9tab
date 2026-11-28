/* SPDX-License-Identifier: MIT */
/* print of floats and vlongs: FP and 64-bit arithmetic through the CPU */
#include <u.h>
#include <libc.h>

int ok = 1;

void
check(char *got, char *want)
{
	if(strcmp(got, want) != 0){
		print("fmt: FAIL got '%s' want '%s'\n", got, want);
		ok = 0;
	}
}

void
main(void)
{
	char buf[256];
	vlong v;
	uvlong u;
	double d;
	int i;

	d = 0;
	for(i = 1; i <= 10; i++)
		d += 1.0/i;
	snprint(buf, sizeof buf, "%.10f %g %e %.3g", d, 1e100, 12345.678, sqrt(2.0));
	check(buf, "2.9289682540 1e+100 1.234568e+04 1.41");
	v = -1234567890123456789LL;
	u = 0xfedcba9876543210ULL;
	snprint(buf, sizeof buf, "%lld %llux %llud %lld %llx", v, u, u/7, v%1000, u>>4);
	check(buf, "-1234567890123456789 fedcba9876543210 2623536934927580674 -789 fedcba987654321");
	snprint(buf, sizeof buf, "%d %ud %x %5.2f %-6s|", -42, 3000000000U, 0xbeef, -3.14159, "ab");
	check(buf, "-42 3000000000 beef -3.14 ab    |");
	d = atof("6.02214076e23");
	snprint(buf, sizeof buf, "%g %.0f", d, floor(2.75)*1e6);
	check(buf, "6.02214e+23 2000000");
	print("fmt: %s\n", ok ? "ok" : "FAIL");
	exits(nil);
}
