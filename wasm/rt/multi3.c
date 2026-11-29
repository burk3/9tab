/* SPDX-License-Identifier: MIT */
/*
 * __multi3, the 128-bit multiply clang calls (overflow checks on uvlong
 * in libc), in place of compiler-rt's: schoolbook on 32-bit halves.
 */
typedef unsigned long long u64;
typedef __int128 ti;
typedef unsigned __int128 tu;

static tu
mul64(u64 a, u64 b)
{
	u64 a0, a1, b0, b1, p00, p01, p10, p11, mid, lo, hi;

	a0 = a & 0xffffffff;
	a1 = a >> 32;
	b0 = b & 0xffffffff;
	b1 = b >> 32;
	p00 = a0*b0;
	p01 = a0*b1;
	p10 = a1*b0;
	p11 = a1*b1;
	mid = (p00 >> 32) + (p01 & 0xffffffff) + (p10 & 0xffffffff);
	lo = (p00 & 0xffffffff) | mid << 32;
	hi = p11 + (p01 >> 32) + (p10 >> 32) + (mid >> 32);
	return (tu)hi << 64 | lo;
}

ti
__multi3(ti a, ti b)
{
	tu ua, ub, r;
	u64 al, ah, bl, bh;

	ua = (tu)a;
	ub = (tu)b;
	al = (u64)ua;
	ah = (u64)(ua >> 64);
	bl = (u64)ub;
	bh = (u64)(ub >> 64);
	r = mul64(al, bl);
	r += (tu)(al*bh + ah*bl) << 64;
	return (ti)r;
}
