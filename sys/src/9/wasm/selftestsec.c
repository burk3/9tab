/* SPDX-License-Identifier: MIT */
/*
 * Security self-test, run by proc 0 from init0 when the boot
 * configuration has selftestsec=1 (driven by test/sec.test.mjs; all
 * lines are prefixed "selftestsec: ").
 *
 *	1. known-answer tests of the libsec primitives devtls and
 *	   devcap use (published vectors);
 *	2. devtls between kernel conversations joined by pipes, for
 *	   every cipher suite: small and maximal records both ways, a
 *	   bulk stream with throughput, tampering, rekeying, hangup,
 *	   several conversations at once;
 *	3. devcap: caphash/capuse as factotum uses them;
 *	4. an oracle on the console (#t/eia0): the test sends lines
 *	   "op key iv aad in" (hex, "-" for empty) and compares the
 *	   answers with node:crypto, and "tls ..." lines that make a
 *	   conversation exchange records with the test.
 */
#include "u.h"
#include "../port/lib.h"
#include "mem.h"
#include "dat.h"
#include "fns.h"
#include "../port/error.h"

#include <libsec.h>

/* libc, not in the kernel's lib.h */
extern int enc64(char*, int, uchar*, int);

static int nfail;

#define	SST(...)	print("selftestsec: " __VA_ARGS__)

static void
fail(char *fmt, ...)
{
	char buf[200];
	va_list arg;

	va_start(arg, fmt);
	vseprint(buf, buf+sizeof buf, fmt, arg);
	va_end(arg);
	nfail++;
	SST("FAIL %s\n", buf);
}

static vlong
nsnow(void)
{
	return fastticks(nil);
}

static Rendez waitrz;

static int
ge(void *a)
{
	int *p;

	p = a;
	return p[0] >= p[1];
}

/* wait until *count >= target or ms pass */
static void
waitfor(int *count, int target, int ms)
{
	int w[2];
	vlong end;

	end = nsnow() + (vlong)ms*1000000;
	for(;;){
		w[0] = *count;
		w[1] = target;
		if(ge(w) || nsnow() >= end)
			break;
		tsleep(&waitrz, return0, nil, 5);
	}
}

/*
 * hex
 */
static int
hexval(int c)
{
	if(c >= '0' && c <= '9')
		return c - '0';
	if(c >= 'a' && c <= 'f')
		return c - 'a' + 10;
	if(c >= 'A' && c <= 'F')
		return c - 'A' + 10;
	return -1;
}

/* decode hex s into p (at most n bytes); returns the length or -1 */
static int
dehex(uchar *p, int n, char *s)
{
	int i, a, b;

	if(strcmp(s, "-") == 0)
		return 0;
	for(i = 0; s[0] != 0; i++, s += 2){
		if(i >= n)
			return -1;
		a = hexval(s[0]);
		b = hexval(s[1]);
		if(a < 0 || b < 0)
			return -1;
		p[i] = a<<4 | b;
	}
	return i;
}

static char*
tohex(char *s, uchar *p, int n)
{
	static char hx[] = "0123456789abcdef";
	int i;

	for(i = 0; i < n; i++){
		*s++ = hx[p[i]>>4];
		*s++ = hx[p[i]&15];
	}
	*s = 0;
	return s;
}

/* print "selftestsec: <tag><hex>\n" in pieces that fit print's buffer */
static void
printhex(char *tag, uchar *p, int n)
{
	char buf[2*96+1];
	int k;

	print("selftestsec: %s", tag);
	while(n > 0){
		k = n > 96 ? 96 : n;
		tohex(buf, p, k);
		print("%s", buf);
		p += k;
		n -= k;
	}
	print("\n");
}

/*
 * the primitives behind one name; returns the output length,
 * -1 for an authentication failure, -2 for a bad request.
 */
typedef DigestState* Hashfn(uchar*, ulong, uchar*, DigestState*);
typedef DigestState* Macfn(uchar*, ulong, uchar*, ulong, uchar*, DigestState*);

static struct {
	char	*name;
	Hashfn	*h;
	Macfn	*mac;
	int	dlen;
} hashes[] = {
	"md5",		md5,		hmac_md5,	MD5dlen,
	"sha1",		sha1,		hmac_sha1,	SHA1dlen,
	"sha224",	sha2_224,	hmac_sha2_224,	SHA2_224dlen,
	"sha256",	sha2_256,	hmac_sha2_256,	SHA2_256dlen,
	"sha384",	sha2_384,	hmac_sha2_384,	SHA2_384dlen,
	"sha512",	sha2_512,	hmac_sha2_512,	SHA2_512dlen,
};

static int
runop(char *op, uchar *key, int nkey, uchar *iv, int niv, uchar *aad, int naad,
	uchar *in, int nin, uchar *out)
{
	int i, k, chunk, off;
	DigestState *s, ds;
	AESstate as;
	AESGCMstate *gs;
	DES3state d3;
	ulong dk[32];
	RC4state rs;
	Chachastate cs;
	u32int ctr;

	/* hashes and hmacs: iv[0]+1, when given, is the chunk size */
	chunk = niv > 0 ? iv[0]+1 : nin+1;
	for(i = 0; i < nelem(hashes); i++){
		if(strcmp(op, hashes[i].name) == 0){
			s = nil;
			for(off = 0; off < nin; off += k){
				k = nin - off < chunk ? nin - off : chunk;
				s = (*hashes[i].h)(in+off, k, nil, s);
			}
			(*hashes[i].h)(nil, 0, out, s);
			return hashes[i].dlen;
		}
		if(strncmp(op, "hmac_", 5) == 0 && strcmp(op+5, hashes[i].name) == 0){
			s = nil;
			for(off = 0; off < nin; off += k){
				k = nin - off < chunk ? nin - off : chunk;
				s = (*hashes[i].mac)(in+off, k, key, nkey, nil, s);
			}
			(*hashes[i].mac)(nil, 0, key, nkey, out, s);
			return hashes[i].dlen;
		}
	}
	if(strcmp(op, "poly1305") == 0){
		if(nkey != 32)
			return -2;
		memset(&ds, 0, sizeof ds);
		for(off = 0; off < nin; off += k){
			k = nin - off < chunk ? nin - off : chunk;
			poly1305(in+off, k, key, nkey, nil, &ds);
		}
		poly1305(nil, 0, key, nkey, out, &ds);
		return Poly1305dlen;
	}
	if(strcmp(op, "aes_ecb") == 0){
		if(nin % 16)
			return -2;
		setupAESstate(&as, key, nkey, nil);
		if(as.rounds == 0)
			return -2;
		for(i = 0; i < nin; i += 16)
			aes_encrypt(as.ekey, as.rounds, in+i, out+i);
		return nin;
	}
	if(strcmp(op, "aes_cbc_enc") == 0 || strcmp(op, "aes_cbc_dec") == 0){
		if(nin % 16 || niv != 16)
			return -2;
		setupAESstate(&as, key, nkey, iv);
		if(as.rounds == 0)
			return -2;
		memmove(out, in, nin);
		if(op[8] == 'e')
			aesCBCencrypt(out, nin, &as);
		else
			aesCBCdecrypt(out, nin, &as);
		return nin;
	}
	if(strcmp(op, "aes_gcm_enc") == 0 || strcmp(op, "aes_gcm_dec") == 0){
		gs = smalloc(sizeof *gs);
		setupAESGCMstate(gs, key, nkey, iv, niv);
		if(op[8] == 'e'){
			memmove(out, in, nin);
			aesgcm_encrypt(out, nin, aad, naad, out+nin, gs);
			k = nin+16;
		}else if(nin < 16)
			k = -2;
		else {
			k = nin-16;
			memmove(out, in, k);
			if(aesgcm_decrypt(out, k, aad, naad, in+k, gs) != 0)
				k = -1;
		}
		free(gs);
		return k;
	}
	if(strcmp(op, "des_ecb") == 0){
		if(nkey != 8 || nin % 8)
			return -2;
		des_key_setup(key, dk);
		memmove(out, in, nin);
		for(i = 0; i < nin; i += 8)
			block_cipher(dk, out+i, 0);
		return nin;
	}
	if(strcmp(op, "des3_cbc_enc") == 0 || strcmp(op, "des3_cbc_dec") == 0){
		if(nkey != 24 || niv != 8 || nin % 8)
			return -2;
		setupDES3state(&d3, (uchar(*)[8])key, iv);
		memmove(out, in, nin);
		if(op[9] == 'e')
			des3CBCencrypt(out, nin, &d3);
		else
			des3CBCdecrypt(out, nin, &d3);
		return nin;
	}
	if(strcmp(op, "rc4") == 0){
		setupRC4state(&rs, key, nkey);
		memmove(out, in, nin);
		rc4(&rs, out, nin);
		return nin;
	}
	/* chacha: iv is a 4-byte little-endian block counter and the nonce (12 or 8 bytes) */
	if(strcmp(op, "chacha") == 0){
		if((nkey != 32 && nkey != 16) || (niv != 16 && niv != 12))
			return -2;
		ctr = iv[0] | iv[1]<<8 | iv[2]<<16 | (u32int)iv[3]<<24;
		setupChachastate(&cs, key, nkey, iv+4, niv-4, 20);
		chacha_setblock(&cs, ctr);
		memmove(out, in, nin);
		chacha_encrypt(out, nin, &cs);
		return nin;
	}
	if(strcmp(op, "ccpoly_enc") == 0 || strcmp(op, "ccpoly_dec") == 0){
		if(nkey != 32 || (niv != 12 && niv != 8))
			return -2;
		setupChachastate(&cs, key, nkey, iv, niv, 20);
		if(op[7] == 'e'){
			memmove(out, in, nin);
			ccpoly_encrypt(out, nin, aad, naad, out+nin, &cs);
			return nin+16;
		}
		if(nin < 16)
			return -2;
		k = nin-16;
		memmove(out, in, k);
		if(ccpoly_decrypt(out, k, aad, naad, in+k, &cs) != 0)
			return -1;
		return k;
	}
	return -2;
}

/*
 * 1. known answers
 */
typedef struct Kat Kat;
struct Kat
{
	char	*op;
	char	*key;
	char	*iv;
	char	*aad;
	char	*in;	/* hex, or "'text" */
	char	*out;
	char	*src;
};

static Kat kats[] = {
	/* RFC 1321 A.5 */
	"md5", "-", "-", "-", "'", "d41d8cd98f00b204e9800998ecf8427e", "RFC 1321",
	"md5", "-", "-", "-", "'abc", "900150983cd24fb0d6963f7d28e17f72", "RFC 1321",
	"md5", "-", "-", "-", "'message digest", "f96b697d7cb7938d525a2f31aaf161d0", "RFC 1321",
	"md5", "-", "-", "-", "'12345678901234567890123456789012345678901234567890123456789012345678901234567890",
		"57edf4a22be3c955ac49da2e2107b67a", "RFC 1321",
	/* FIPS 180-2 appendices */
	"sha1", "-", "-", "-", "'abc", "a9993e364706816aba3e25717850c26c9cd0d89d", "FIPS 180-2 A.1",
	"sha1", "-", "-", "-", "'abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq",
		"84983e441c3bd26ebaae4aa1f95129e5e54670f1", "FIPS 180-2 A.2",
	"sha224", "-", "-", "-", "'abc", "23097d223405d8228642a477bda255b32aadbce4bda0b3f7e36c9da7", "FIPS 180-2 C.1",
	"sha256", "-", "-", "-", "'abc", "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad", "FIPS 180-2 B.1",
	"sha256", "-", "-", "-", "'abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq",
		"248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1", "FIPS 180-2 B.2",
	"sha384", "-", "-", "-", "'abc",
		"cb00753f45a35e8bb5a03d699ac65007272c32ab0eded1631a8b605a43ff5bed8086072ba1e7cc2358baeca134c825a7", "FIPS 180-2 D.1",
	"sha512", "-", "-", "-", "'abc",
		"ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f", "FIPS 180-2 C.1",
	"sha512", "-", "-", "-", "'abcdefghbcdefghicdefghijdefghijkefghijklfghijklmghijklmnhijklmnoijklmnopjklmnopqklmnopqrlmnopqrsmnopqrstnopqrstu",
		"8e959b75dae313da8cf4f72814fc143f8f7779c6eb9f7fa17299aeadb6889018501d289e4900f7e4331b99dec4b5433ac7d329eeb6dd26545e96e55b874be909", "FIPS 180-2 C.2",
	/* RFC 2202 */
	"hmac_md5", "0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b", "-", "-", "'Hi There", "9294727a3638bb1c13f48ef8158bfc9d", "RFC 2202 1",
	"hmac_md5", "4a656665", "-", "-", "'what do ya want for nothing?", "750c783e6ab0b503eaa86e310a5db738", "RFC 2202 2",
	"hmac_sha1", "0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b", "-", "-", "'Hi There", "b617318655057264e28bc0b6fb378c8ef146be00", "RFC 2202 1",
	"hmac_sha1", "4a656665", "-", "-", "'what do ya want for nothing?", "effcdf6ae5eb2fa2d27416d5f184df9c259a7c79", "RFC 2202 2",
	"hmac_sha1", "*aa:80", "-", "-",
		"'Test Using Larger Than Block-Size Key - Hash Key First", "aa4ae5e15272d00e95705637ce8a3b55ed402112", "RFC 2202 6",
	/* RFC 4231 */
	"hmac_sha224", "0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b", "-", "-", "'Hi There",
		"896fb1128abbdf196832107cd49df33f47b4b1169912ba4f53684b22", "RFC 4231 1",
	"hmac_sha256", "0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b", "-", "-", "'Hi There",
		"b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7", "RFC 4231 1",
	"hmac_sha384", "0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b", "-", "-", "'Hi There",
		"afd03944d84895626b0825f4ab46907f15f9dadbe4101ec682aa034c7cebc59cfaea9ea9076ede7f4af152e8b2fa9cb6", "RFC 4231 1",
	"hmac_sha512", "0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b", "-", "-", "'Hi There",
		"87aa7cdea5ef619d4ff0b4241a1d6cb02379f4e2ce4ec2787ad0b30545e17cdedaa833b7d6b8a702038b274eaea3f4e4be9d914eeb61f1702e696c203a126854", "RFC 4231 1",
	"hmac_sha256", "4a656665", "-", "-", "'what do ya want for nothing?",
		"5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843", "RFC 4231 2",
	"hmac_sha512", "4a656665", "-", "-", "'what do ya want for nothing?",
		"164b7a7bfcf819e2e395fbe73b56e0a387bd64222e831fd610270cd7ea2505549758bf75c05a994a6d034f65f8f0e6fdcaeab1a34d4a6b4b636e070a38bce737", "RFC 4231 2",
	"hmac_sha256", "*aa:131", "-", "-",
		"'Test Using Larger Than Block-Size Key - Hash Key First",
		"60e431591ee0b67f0d8a26aacbf5b77f8e0bc6213728c5140546040f0ee37f54", "RFC 4231 6",
	"hmac_sha512", "*aa:131", "-", "-",
		"'Test Using Larger Than Block-Size Key - Hash Key First",
		"80b24263c7c1a3ebb71493c1dd7be8b49b46d1f41b4aeec1121b013783f8f3526b56d037e05f2598bd0fd2215d6a1e5295e64f73f63f0aec8b915a985d786598", "RFC 4231 6",
	/* FIPS 197 appendix C */
	"aes_ecb", "000102030405060708090a0b0c0d0e0f", "-", "-", "00112233445566778899aabbccddeeff",
		"69c4e0d86a7b0430d8cdb78070b4c55a", "FIPS 197 C.1",
	"aes_ecb", "000102030405060708090a0b0c0d0e0f1011121314151617", "-", "-", "00112233445566778899aabbccddeeff",
		"dda97ca4864cdfe06eaf70a0ec0d7191", "FIPS 197 C.2",
	"aes_ecb", "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f", "-", "-", "00112233445566778899aabbccddeeff",
		"8ea2b7ca516745bfeafc49904b496089", "FIPS 197 C.3",
	/* SP 800-38A F.2.1, F.2.2, F.2.5 */
	"aes_cbc_enc", "2b7e151628aed2a6abf7158809cf4f3c", "000102030405060708090a0b0c0d0e0f", "-",
		"6bc1bee22e409f96e93d7e117393172aae2d8a571e03ac9c9eb76fac45af8e51",
		"7649abac8119b246cee98e9b12e9197d5086cb9b507219ee95db113a917678b2", "SP 800-38A F.2.1",
	"aes_cbc_dec", "2b7e151628aed2a6abf7158809cf4f3c", "000102030405060708090a0b0c0d0e0f", "-",
		"7649abac8119b246cee98e9b12e9197d5086cb9b507219ee95db113a917678b2",
		"6bc1bee22e409f96e93d7e117393172aae2d8a571e03ac9c9eb76fac45af8e51", "SP 800-38A F.2.2",
	"aes_cbc_enc", "603deb1015ca71be2b73aef0857d77811f352c073b6108d72d9810a30914dff4", "000102030405060708090a0b0c0d0e0f", "-",
		"6bc1bee22e409f96e93d7e117393172aae2d8a571e03ac9c9eb76fac45af8e51",
		"f58c4c04d6e5f1ba779eabfb5f7bfbd69cfc4e967edb808d679f777bc6702c7d", "SP 800-38A F.2.5",
	/* GCM specification (McGrew/Viega) test cases 2, 3, 4, 16 */
	"aes_gcm_enc", "00000000000000000000000000000000", "000000000000000000000000", "-",
		"00000000000000000000000000000000",
		"0388dace60b6a392f328c2b971b2fe78ab6e47d42cec13bdf53a67b21257bddf", "GCM test case 2",
	"aes_gcm_enc", "feffe9928665731c6d6a8f9467308308", "cafebabefacedbaddecaf888", "-",
		"d9313225f88406e5a55909c5aff5269a86a7a9531534f7da2e4c303d8a318a721c3c0c95956809532fcf0e2449a6b525b16aedf5aa0de657ba637b391aafd255",
		"42831ec2217774244b7221b784d0d49ce3aa212f2c02a4e035c17e2329aca12e21d514b25466931c7d8f6a5aac84aa051ba30b396a0aac973d58e091473f5985"
		"4d5c2af327cd64a62cf35abd2ba6fab4", "GCM test case 3",
	"aes_gcm_enc", "feffe9928665731c6d6a8f9467308308", "cafebabefacedbaddecaf888", "feedfacedeadbeeffeedfacedeadbeefabaddad2",
		"d9313225f88406e5a55909c5aff5269a86a7a9531534f7da2e4c303d8a318a721c3c0c95956809532fcf0e2449a6b525b16aedf5aa0de657ba637b39",
		"42831ec2217774244b7221b784d0d49ce3aa212f2c02a4e035c17e2329aca12e21d514b25466931c7d8f6a5aac84aa051ba30b396a0aac973d58e091"
		"5bc94fbc3221a5db94fae95ae7121a47", "GCM test case 4",
	"aes_gcm_dec", "feffe9928665731c6d6a8f9467308308", "cafebabefacedbaddecaf888", "feedfacedeadbeeffeedfacedeadbeefabaddad2",
		"42831ec2217774244b7221b784d0d49ce3aa212f2c02a4e035c17e2329aca12e21d514b25466931c7d8f6a5aac84aa051ba30b396a0aac973d58e091"
		"5bc94fbc3221a5db94fae95ae7121a47",
		"d9313225f88406e5a55909c5aff5269a86a7a9531534f7da2e4c303d8a318a721c3c0c95956809532fcf0e2449a6b525b16aedf5aa0de657ba637b39", "GCM test case 4 (decrypt)",
	"aes_gcm_enc", "feffe9928665731c6d6a8f9467308308feffe9928665731c6d6a8f9467308308", "cafebabefacedbaddecaf888", "feedfacedeadbeeffeedfacedeadbeefabaddad2",
		"d9313225f88406e5a55909c5aff5269a86a7a9531534f7da2e4c303d8a318a721c3c0c95956809532fcf0e2449a6b525b16aedf5aa0de657ba637b39",
		"522dc1f099567d07f47f37a32a84427d643a8cdcbfe5c0c97598a2bd2555d1aa8cb08e48590dbb3da7b08b1056828838c5f61e6393ba7a0abcc9f662"
		"76fc6ece0f4e1768cddf8853bb2d551b", "GCM test case 16",
	/* the classic DES example (Grabbe) and a 3DES degenerate key */
	"des_ecb", "133457799bbcdff1", "-", "-", "0123456789abcdef", "85e813540f0ab405", "DES worked example",
	"des3_cbc_enc", "133457799bbcdff1133457799bbcdff1133457799bbcdff1", "0000000000000000", "-",
		"0123456789abcdef", "85e813540f0ab405", "3DES with K1=K2=K3 is DES",
	/* RC4: the Wikipedia/RFC 6229 examples */
	"rc4", "'Key", "-", "-", "'Plaintext", "bbf316e8d940af0ad3", "RC4 Key/Plaintext",
	"rc4", "0102030405", "-", "-", "00000000000000000000000000000000", "b2396305f03dc027ccc3524a0a1118a8", "RFC 6229 40-bit key, offset 0",
	/* RFC 8439 2.4.2, 2.5.2, 2.8.2 */
	"chacha", "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f", "01000000000000000000004a00000000", "-",
		"'Ladies and Gentlemen of the class of '99: If I could offer you only one tip for the future, sunscreen would be it.",
		"6e2e359a2568f98041ba0728dd0d6981e97e7aec1d4360c20a27afccfd9fae0bf91b65c5524733ab8f593dabcd62b3571639d624e65152ab8f530c359f0861d8"
		"07ca0dbf500d6a6156a38e088a22b65e52bc514d16ccf806818ce91ab77937365af90bbf74a35be6b40b8eedf2785e42874d", "RFC 8439 2.4.2",
	"poly1305", "85d6be7857556d337f4452fe42d506a80103808afb0db2fd4abff6af4149f51b", "-", "-",
		"'Cryptographic Forum Research Group", "a8061dc1305136c6c22b8baf0c0127a9", "RFC 8439 2.5.2",
	"ccpoly_enc", "808182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9f", "070000004041424344454647", "50515253c0c1c2c3c4c5c6c7",
		"'Ladies and Gentlemen of the class of '99: If I could offer you only one tip for the future, sunscreen would be it.",
		"d31a8d34648e60db7b86afbc53ef7ec2a4aded51296e08fea9e2b5a736ee62d63dbea45e8ca9671282fafb69da92728b1a71de0a9e060b2905d6a5b67ecd3b36"
		"92ddbd7f2d778b8c9803aee328091b58fab324e4fad675945585808b4831d7bc3ff4def08e4b7a9de576d26586cec64b6116"
		"1ae10b594f09e26a7e902ecbd0600691", "RFC 8439 2.8.2",
};

/* decode a Kat field: hex, 'text, or *XX:N (byte XX N times) */
static int
katfield(uchar *p, int n, char *s)
{
	int k;

	if(s[0] == '*'){
		k = strtol(s+4, nil, 10);
		if(k > n)
			return -1;
		memset(p, hexval(s[1])<<4 | hexval(s[2]), k);
		return k;
	}
	if(s[0] == '\''){
		k = strlen(s+1);
		if(k > n)
			return -1;
		memmove(p, s+1, k);
		return k;
	}
	return dehex(p, n, s);
}

static void
testkats(void)
{
	static uchar key[256], iv[64], aad[64], in[512], out[600], want[600];
	int i, nk, ni, na, nin, nw, n, nok;
	Kat *k;

	nok = 0;
	for(i = 0; i < nelem(kats); i++){
		k = &kats[i];
		nk = katfield(key, sizeof key, k->key);
		ni = katfield(iv, sizeof iv, k->iv);
		na = katfield(aad, sizeof aad, k->aad);
		nin = katfield(in, sizeof in, k->in);
		nw = katfield(want, sizeof want, k->out);
		if(nk < 0 || ni < 0 || na < 0 || nin < 0 || nw < 0){
			fail("kat %s %s: bad vector", k->op, k->src);
			continue;
		}
		n = runop(k->op, key, nk, iv, ni, aad, na, in, nin, out);
		if(n != nw || memcmp(out, want, nw) != 0){
			fail("kat %s %s: wrong answer (%d bytes)", k->op, k->src, n);
			if(n > 0)
				printhex("got ", out, n);
			continue;
		}
		nok++;
	}
	SST("kat %s: %d of %d vectors\n", nok == nelem(kats) ? "ok" : "FAIL", nok, (int)nelem(kats));
}

/* million 'a' (FIPS 180-2, RFC 1321 style), fed in uneven pieces */
static void
testmillion(void)
{
	static struct { char *name; char *want; } mil[] = {
		"md5",	"7707d6ae4e027c70eea2a935c2296f21",
		"sha1",	"34aa973cd4c4daa4f61eeb2bdbad27316534016f",
		"sha256", "cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0",
		"sha512", "e718483d0ce769644e2e42c7bc15b4638e1f98b13b2044285632a803afa973ebde0ff244877ea60a4cb0432ce577c31beb009c5c2c49aa2e4eadb217ad8cc09b",
	};
	uchar *buf, d[64], w[64];
	DigestState *s;
	int i, j, k, n, off, ok;

	buf = smalloc(1000);
	memset(buf, 'a', 1000);
	ok = 1;
	for(i = 0; i < nelem(mil); i++){
		for(j = 0; j < nelem(hashes); j++)
			if(strcmp(hashes[j].name, mil[i].name) == 0)
				break;
		s = nil;
		for(off = 0, k = 1; off < 1000000; off += n, k = k*7 % 997 + 1){
			n = 1000000 - off < k ? 1000000 - off : k;
			s = (*hashes[j].h)(buf, n, nil, s);
		}
		(*hashes[j].h)(nil, 0, d, s);
		n = dehex(w, sizeof w, mil[i].want);
		if(memcmp(d, w, n) != 0){
			fail("million a %s", mil[i].name);
			ok = 0;
		}
	}
	free(buf);
	SST("million %s: md5 sha1 sha256 sha512 of 10^6 'a' in uneven pieces\n", ok ? "ok" : "FAIL");
}

static void
testtsmemcmp(void)
{
	uchar a[33], b[33];
	int i, ok;

	ok = 1;
	for(i = 0; i < 33; i++)
		a[i] = b[i] = i*37;
	if(tsmemcmp(a, b, 33) != 0)
		ok = 0;
	for(i = 0; i < 33; i++){
		b[i] ^= 0x80;
		if(tsmemcmp(a, b, 33) == 0)
			ok = 0;
		b[i] ^= 0x80;
	}
	if(!ok)
		fail("tsmemcmp");
	SST("tsmemcmp %s\n", ok ? "ok" : "FAIL");
}

/*
 * 2. devtls
 */
typedef struct Suite Suite;
struct Suite
{
	char	*hash;
	char	*enc;
	int	maclen;
	int	keylen;
	int	ivlen;
};

static Suite suites[] = {
	"sha1",		"clear",		20,	0,	0,
	"md5",		"rc4_128",		16,	16,	0,
	"sha1",		"rc4_128",		20,	16,	0,
	"sha1",		"3des_ede_cbc",		20,	24,	8,
	"md5",		"aes_128_cbc",		16,	16,	16,
	"sha1",		"aes_128_cbc",		20,	16,	16,
	"sha1",		"aes_256_cbc",		20,	32,	16,
	"sha256",	"aes_128_cbc",		32,	16,	16,
	"sha256",	"aes_256_cbc",		32,	32,	16,
	"clear",	"aes_128_gcm_aead",	0,	16,	4,
	"clear",	"aes_256_gcm_aead",	0,	32,	4,
	"clear",	"ccpoly64_aead",	0,	32,	0,
	"clear",	"ccpoly96_aead",	0,	32,	12,
};

enum {
	Maxrec	= 1<<14,
	Bulk	= 4*1024*1024,
	Linelen	= 128*1024,
};

typedef struct Tconv Tconv;
struct Tconv
{
	Chan	*ctl;
	Chan	*data;
	Chan	*hand;
	int	n;
};

static long
chread(Chan *c, void *a, long n)
{
	return devtab[c->type]->read(c, a, n, 0);
}

static long
chwrite(Chan *c, void *a, long n)
{
	return devtab[c->type]->write(c, a, n, 0);
}

/* read exactly n bytes */
static void
chreadn(Chan *c, uchar *a, long n)
{
	long m;

	while(n > 0){
		m = chread(c, a, n);
		if(m <= 0)
			error("short read");
		a += m;
		n -= m;
	}
}

static void
mkpipe(Chan *c[2])
{
	static char *datastr[] = {"data", "data1"};

	c[0] = namec("#|", Atodir, 0, 0);
	c[1] = cclone(c[0]);
	if(walk(&c[0], datastr+0, 1, 1, nil) < 0 || walk(&c[1], datastr+1, 1, 1, nil) < 0)
		error(Egreg);
	c[0] = devtab[c[0]->type]->open(c[0], ORDWR);
	c[1] = devtab[c[1]->type]->open(c[1], ORDWR);
}

static void
tctl(Tconv *t, char *fmt, ...)
{
	char buf[1024], *e;
	va_list arg;

	va_start(arg, fmt);
	e = vseprint(buf, buf+sizeof buf, fmt, arg);
	va_end(arg);
	chwrite(t->ctl, buf, e - buf);
}

static Chan*
tfile(Tconv *t, char *name, int mode)
{
	char path[64];

	snprint(path, sizeof path, "#a/tls/%d/%s", t->n, name);
	return namec(path, Aopen, mode, 0);
}

static char*
tstatus(Tconv *t, char *buf, int n)
{
	Chan *c;

	c = tfile(t, "status", OREAD);
	if(waserror()){
		cclose(c);
		nexterror();
	}
	n = chread(c, buf, n-1);
	buf[n] = 0;
	poperror();
	cclose(c);
	return buf;
}

/* open a conversation on lower, as pushtls does: clone, fd */
static void
tlsnew(Tconv *t, Chan *lower)
{
	char buf[32];
	Fgrp *f;
	int n, fd;

	memset(t, 0, sizeof *t);
	if(up->fgrp == nil)
		up->fgrp = dupfgrp(nil);
	t->ctl = namec("#a/tls/clone", Aopen, ORDWR, 0);
	n = chread(t->ctl, buf, sizeof buf - 1);
	buf[n] = 0;
	t->n = strtol(buf, nil, 0);
	t->data = tfile(t, "data", ORDWR);
	t->hand = tfile(t, "hand", ORDWR);
	incref(&lower->Ref);
	fd = newfd(lower, 0);
	if(fd < 0){
		cclose(lower);
		error(Enofd);
	}
	tctl(t, "fd %d 0x303", fd);
	/* devtls holds its own reference now */
	f = up->fgrp;
	lock(&f->Lock);
	f->fd[fd] = nil;
	unlock(&f->Lock);
	cclose(lower);
	tctl(t, "version 0x303");
}

static void
tlsfree(Tconv *t)
{
	if(t->hand != nil)
		cclose(t->hand);
	if(t->data != nil)
		cclose(t->data);
	if(t->ctl != nil)
		cclose(t->ctl);
	memset(t, 0, sizeof *t);
}

static int
nsecret(Suite *s)
{
	return 2*s->maclen + 2*s->keylen + 2*s->ivlen;
}

/* "secret" with the suite's algorithms and the secret bytes */
static void
tlssecret(Tconv *t, Suite *s, int isclient, uchar *sec)
{
	char b64[512];

	enc64(b64, sizeof b64, sec, nsecret(s));
	tctl(t, "secret %s %s %d %s", s->hash, s->enc, isclient, b64);
}

static char finished[] = "\x14\x00\x00\x0c" "finished1234";

/* after secret: change cipher spec and send a Finished on hand */
static void
tlschange(Tconv *t)
{
	tctl(t, "changecipher");
	chwrite(t->hand, finished, 16);
}

/* receive the peer's Finished (and with it its change cipher spec), open */
static void
tlsopened(Tconv *t)
{
	uchar buf[64];

	chreadn(t->hand, buf, 16);
	if(memcmp(buf, finished, 16) != 0)
		error("wrong finished message");
	tctl(t, "opened");
}

/* xorshift fill, the same stream for writer and checker */
static void
fill(uchar *p, int n, u32int *st)
{
	u32int x;
	int i;

	x = *st;
	for(i = 0; i < n; i++){
		x ^= x << 13;
		x ^= x >> 17;
		x ^= x << 5;
		p[i] = x >> 24;
	}
	*st = x;
}

static void
randbytes(uchar *p, int n)
{
	genrandom(p, n);
}

/* bulk transfer between two kprocs */
typedef struct Xfer Xfer;
struct Xfer
{
	Chan	*w;
	Chan	*r;
	vlong	total;
	u32int	seed;
	uchar	wdig[SHA2_256dlen];
	uchar	rdig[SHA2_256dlen];
	vlong	got;
	vlong	t0;
	vlong	t1;
	int	done;
	int	*alldone;
	char	err[ERRMAX];
};

static void
xwriter(void *a)
{
	Xfer *x;
	uchar *buf;
	DigestState *s;
	vlong off;
	u32int st;
	int n, k;

	x = a;
	buf = smalloc(65536);
	s = nil;
	st = x->seed;
	if(waserror()){
		snprint(x->err, sizeof x->err, "writer: %s", up->errstr);
		x->done++;
		(*x->alldone)++;
		free(buf);
		pexit("", 1);
	}
	x->t0 = nsnow();
	for(off = 0, k = 1; off < x->total; off += n){
		/* uneven writes: some records short, some split */
		k = (k*7919 + 1) % 65536;
		n = k < 1 ? 1 : k;
		if(n > x->total - off)
			n = x->total - off;
		fill(buf, n, &st);
		s = sha2_256(buf, n, nil, s);
		chwrite(x->w, buf, n);
	}
	sha2_256(nil, 0, x->wdig, s);
	poperror();
	free(buf);
	x->done++;
	(*x->alldone)++;
	pexit("", 1);
}

static void
xreader(void *a)
{
	Xfer *x;
	uchar *buf;
	DigestState *s;
	long n;

	x = a;
	buf = smalloc(65536);
	s = nil;
	if(waserror()){
		snprint(x->err, sizeof x->err, "reader: %s", up->errstr);
		x->done++;
		(*x->alldone)++;
		free(buf);
		pexit("", 1);
	}
	while(x->got < x->total){
		n = chread(x->r, buf, 65536);
		if(n <= 0)
			error("eof");
		s = sha2_256(buf, n, nil, s);
		x->got += n;
	}
	sha2_256(nil, 0, x->rdig, s);
	x->t1 = nsnow();
	poperror();
	free(buf);
	x->done++;
	(*x->alldone)++;
	pexit("", 1);
}

static void
xstart(Xfer *x, Chan *w, Chan *r, vlong total, int *alldone)
{
	memset(x, 0, sizeof *x);
	x->w = w;
	x->r = r;
	x->total = total;
	x->seed = 0x9e3779b9 ^ (u32int)total;
	x->alldone = alldone;
	kproc("tlsw", xwriter, x);
	kproc("tlsr", xreader, x);
}

static int
xcheck(Xfer *x, char *what)
{
	if(x->err[0] != 0){
		fail("%s: %s", what, x->err);
		return 0;
	}
	if(x->done != 2 || x->got != x->total){
		fail("%s: incomplete, %lld of %lld bytes", what, x->got, x->total);
		return 0;
	}
	if(memcmp(x->wdig, x->rdig, SHA2_256dlen) != 0){
		fail("%s: checksum mismatch", what);
		return 0;
	}
	return 1;
}

/* a pair of conversations over one pipe, A the client */
typedef struct Pair Pair;
struct Pair
{
	Chan	*p[2];
	Tconv	a;
	Tconv	b;
};

static void
pairopen(Pair *pr, Suite *s)
{
	uchar sec[256];

	mkpipe(pr->p);
	tlsnew(&pr->a, pr->p[0]);
	tlsnew(&pr->b, pr->p[1]);
	randbytes(sec, nsecret(s));
	tlssecret(&pr->a, s, 1, sec);
	tlssecret(&pr->b, s, 0, sec);
	tlschange(&pr->a);
	tlschange(&pr->b);
	tlsopened(&pr->a);
	tlsopened(&pr->b);
}

static void
pairclose(Pair *pr)
{
	tlsfree(&pr->a);
	tlsfree(&pr->b);
	if(pr->p[0] != nil)
		cclose(pr->p[0]);
	if(pr->p[1] != nil)
		cclose(pr->p[1]);
	memset(pr, 0, sizeof *pr);
}

/* write n bytes on w, read them back on r */
static int
echo1(Chan *w, Chan *r, int n, u32int seed)
{
	uchar *wb, *rb;
	u32int st;
	int got, m, ok;

	wb = smalloc(n+1);
	rb = smalloc(n+1);
	st = seed;
	fill(wb, n, &st);
	chwrite(w, wb, n);
	got = 0;
	while(got < n){
		m = chread(r, rb+got, n - got);
		if(m <= 0)
			break;
		got += m;
	}
	ok = got == n && memcmp(wb, rb, n) == 0;
	free(wb);
	free(rb);
	return ok;
}

static int sizes[] = { 1, 2, 15, 16, 17, 100, 1000, Maxrec-1, Maxrec, Maxrec+1, 3*Maxrec, 65536, 100000 };

static int
hasstr(char *s, char *sub)
{
	return strstr(s, sub) != nil;
}

static void
testsuite(Suite *s, int bulk)
{
	Pair pr;
	Xfer x;
	char buf[512], what[64], *e;
	int i, ok, alldone;
	vlong dt;
	Suite *rk;
	uchar sec[256];

	snprint(what, sizeof what, "tls %s/%s", s->hash, s->enc);
	memset(&pr, 0, sizeof pr);
	if(waserror()){
		fail("%s: %s", what, up->errstr);
		pairclose(&pr);
		return;
	}
	pairopen(&pr, s);
	tstatus(&pr.a, buf, sizeof buf);
	if(!hasstr(buf, "State: Established") || !hasstr(buf, s->enc))
		fail("%s: status %s", what, buf);

	/* small and maximal records, both ways */
	ok = 1;
	for(i = 0; i < nelem(sizes); i++){
		if(!echo1(pr.a.data, pr.b.data, sizes[i], i+1) || !echo1(pr.b.data, pr.a.data, sizes[i], i+100)){
			fail("%s: echo of %d bytes", what, sizes[i]);
			ok = 0;
		}
	}

	/* bulk, one way, then the other way small, at the same time */
	alldone = 0;
	xstart(&x, pr.a.data, pr.b.data, bulk, &alldone);
	if(!echo1(pr.b.data, pr.a.data, 777, 5)){
		fail("%s: small echo during the bulk stream", what);
		ok = 0;
	}
	waitfor(&alldone, 2, 120000);
	if(!xcheck(&x, what))
		ok = 0;
	dt = x.t1 - x.t0;

	/* rekey: new secrets for a different suite, both sides */
	rk = strcmp(s->enc, "ccpoly96_aead") == 0 ? &suites[9] : &suites[12];
	randbytes(sec, nsecret(rk));
	tlssecret(&pr.a, rk, 1, sec);
	tlssecret(&pr.b, rk, 0, sec);
	tlschange(&pr.a);
	tlschange(&pr.b);
	/*
	 * the change cipher specs and Finished messages arrive in band
	 * with the data: reading data processes them
	 */
	if(!echo1(pr.a.data, pr.b.data, 5000, 77) || !echo1(pr.b.data, pr.a.data, 5000, 78)){
		fail("%s: echo after rekey", what);
		ok = 0;
	}
	chreadn(pr.a.hand, (uchar*)buf, 16);
	chreadn(pr.b.hand, (uchar*)buf, 16);
	if(memcmp(buf, finished, 16) != 0){
		fail("%s: finished after rekey", what);
		ok = 0;
	}
	tstatus(&pr.b, buf, sizeof buf);
	if(!hasstr(buf, "EncIn: ") || !hasstr(buf, rk->enc) || hasstr(buf, "NewEnc")){
		fail("%s: status after rekey: %s", what, buf);
		ok = 0;
	}

	/* hangup: A sends close notify; B's reads and A's writes fail */
	tctl(&pr.a, "hangup");
	if(!waserror()){
		chread(pr.b.data, buf, sizeof buf);
		poperror();
		fail("%s: read after peer hangup succeeded", what);
		ok = 0;
	}else if(!hasstr(up->errstr, "hungup")){
		fail("%s: read after peer hangup: %s", what, up->errstr);
		ok = 0;
	}
	if(!waserror()){
		chwrite(pr.a.data, "x", 1);
		poperror();
		fail("%s: write after hangup succeeded", what);
		ok = 0;
	}else if(!hasstr(up->errstr, "hungup")){
		fail("%s: write after hangup: %s", what, up->errstr);
		ok = 0;
	}
	poperror();
	pairclose(&pr);
	e = ok ? "ok" : "FAIL";
	SST("tls %s %s/%s: echo %d sizes both ways, rekey to %s, hangup; %d MB in %lld ms, %lld KB/s\n",
		e, s->hash, s->enc, (int)nelem(sizes), rk->enc, bulk>>20, dt/1000000,
		dt > 0 ? (vlong)bulk*1000000000LL/1024/dt : 0);
}

/*
 * a relay between two pipes that can flip one bit of what passes
 */
typedef struct Relay Relay;
struct Relay
{
	Chan	*from;
	Chan	*to;
	int	armed;		/* flip bit 0 of byte 'at' of the next read */
	int	at;
	int	flipped;
	int	exited;
};

static void
relay(void *a)
{
	Relay *r;
	uchar *buf;
	long n;

	r = a;
	buf = smalloc(65536);
	if(waserror()){
		free(buf);
		r->exited = 1;
		pexit("", 1);
	}
	for(;;){
		n = chread(r->from, buf, 65536);
		if(n <= 0)
			break;
		if(r->armed && n > r->at){
			buf[r->at] ^= 1;
			r->armed = 0;
			r->flipped = 1;
		}
		chwrite(r->to, buf, n);
	}
	poperror();
	free(buf);
	r->exited = 1;
	pexit("", 1);
}

static void
testtamper(Suite *s)
{
	Chan *p[2], *q[2];
	Tconv a, b;
	Relay ab, ba;
	uchar sec[256], buf[512];
	char st[512], what[64], why[ERRMAX];
	int ok;

	snprint(what, sizeof what, "tamper %s/%s", s->hash, s->enc);
	memset(&a, 0, sizeof a);
	memset(&b, 0, sizeof b);
	strcpy(why, "-");
	if(waserror()){
		fail("%s: %s", what, up->errstr);
		return;
	}
	ok = 1;
	mkpipe(p);
	mkpipe(q);
	tlsnew(&a, p[0]);
	tlsnew(&b, q[0]);
	memset(&ab, 0, sizeof ab);
	memset(&ba, 0, sizeof ba);
	ab.from = p[1];
	ab.to = q[1];
	ba.from = q[1];
	ba.to = p[1];
	kproc("relayab", relay, &ab);
	kproc("relayba", relay, &ba);
	randbytes(sec, nsecret(s));
	tlssecret(&a, s, 1, sec);
	tlssecret(&b, s, 0, sec);
	tlschange(&a);
	tlschange(&b);
	tlsopened(&a);
	tlsopened(&b);
	if(!echo1(a.data, b.data, 300, 1)){
		fail("%s: echo before tampering", what);
		ok = 0;
	}

	/* flip a bit in the body of A's next record */
	ab.at = 5 + 40;
	ab.armed = 1;
	memset(buf, 'z', 200);
	chwrite(a.data, buf, 200);
	/*
	 * once opened, data reads only say "tls error"; the reason
	 * goes to the hand file, as tlshand expects
	 */
	if(!waserror()){
		chread(b.data, buf, sizeof buf);
		poperror();
		fail("%s: tampered record accepted", what);
		ok = 0;
	}else if(!hasstr(up->errstr, "tls error")){
		fail("%s: tampered record: %s", what, up->errstr);
		ok = 0;
	}
	if(!waserror()){
		chread(b.hand, buf, sizeof buf);
		poperror();
		fail("%s: B hand read after the error succeeded", what);
		ok = 0;
	}else if(!hasstr(up->errstr, "bad record mac")){
		fail("%s: B hand after the error: %s", what, up->errstr);
		ok = 0;
	}else
		kstrcpy(why, up->errstr, sizeof why);
	tstatus(&b, st, sizeof st);
	if(!hasstr(st, "State: Errored")){
		fail("%s: B state %s", what, st);
		ok = 0;
	}
	/* B sent a fatal alert; A reports it */
	if(!waserror()){
		chread(a.data, buf, sizeof buf);
		poperror();
		fail("%s: A read after alert succeeded", what);
		ok = 0;
	}else if(!hasstr(up->errstr, "tls error")){
		fail("%s: A after alert: %s", what, up->errstr);
		ok = 0;
	}
	if(!waserror()){
		chread(a.hand, buf, sizeof buf);
		poperror();
		fail("%s: A hand read after alert succeeded", what);
		ok = 0;
	}else if(!hasstr(up->errstr, "bad record mac")){
		fail("%s: A hand after alert: %s", what, up->errstr);
		ok = 0;
	}
	tstatus(&a, st, sizeof st);
	if(!hasstr(st, "State: Errored")){
		fail("%s: A state %s", what, st);
		ok = 0;
	}
	poperror();
	tlsfree(&a);
	tlsfree(&b);
	/* closing the near ends hangs up the relays' reads */
	cclose(p[0]);
	cclose(q[0]);
	waitfor(&ab.exited, 1, 5000);
	waitfor(&ba.exited, 1, 5000);
	if(!ab.exited || !ba.exited || !ab.flipped){
		fail("%s: relays", what);
		ok = 0;
	}
	cclose(p[1]);
	cclose(q[1]);
	SST("tamper %s %s/%s: flipped bit rejected by B (%s), alert reported by A\n",
		ok ? "ok" : "FAIL", s->hash, s->enc, why);
}

/* several conversations of different suites at the same time */
static void
testconcurrent(void)
{
	enum { N = 6, Each = 1024*1024 };
	static int pick[N] = { 5, 8, 9, 10, 11, 12 };
	Pair pr[N];
	Xfer x[2*N];
	int i, ok, alldone;
	vlong t0, dt;

	memset(pr, 0, sizeof pr);
	if(waserror()){
		fail("concurrent: %s", up->errstr);
		return;
	}
	for(i = 0; i < N; i++)
		pairopen(&pr[i], &suites[pick[i]]);
	alldone = 0;
	t0 = nsnow();
	for(i = 0; i < N; i++){
		xstart(&x[2*i], pr[i].a.data, pr[i].b.data, Each, &alldone);
		xstart(&x[2*i+1], pr[i].b.data, pr[i].a.data, Each, &alldone);
	}
	waitfor(&alldone, 4*N, 120000);
	dt = nsnow() - t0;
	ok = 1;
	for(i = 0; i < 2*N; i++)
		if(!xcheck(&x[i], "concurrent"))
			ok = 0;
	for(i = 0; i < N; i++)
		pairclose(&pr[i]);
	poperror();
	SST("concurrent %s: %d conversations, %d MB each way each, %lld ms, %lld KB/s in all\n",
		ok ? "ok" : "FAIL", N, Each>>20, dt/1000000,
		dt > 0 ? (vlong)2*N*Each*1000000000LL/1024/dt : 0);
}

static void
testtlsmisc(void)
{
	Chan *c;
	char buf[512];
	int n, ok;

	ok = 1;
	if(waserror()){
		fail("tls misc: %s", up->errstr);
		return;
	}
	c = namec("#a/tls/encalgs", Aopen, OREAD, 0);
	n = chread(c, buf, sizeof buf - 1);
	buf[n] = 0;
	cclose(c);
	if(!hasstr(buf, "ccpoly96_aead") || !hasstr(buf, "aes_256_gcm_aead") || !hasstr(buf, "3des_ede_cbc"))
		ok = 0;
	SST("tls encalgs: %s\n", buf);
	c = namec("#a/tls/hashalgs", Aopen, OREAD, 0);
	n = chread(c, buf, sizeof buf - 1);
	buf[n] = 0;
	cclose(c);
	if(!hasstr(buf, "sha256"))
		ok = 0;
	SST("tls hashalgs: %s\n", buf);
	/* an open that fails in the device */
	if(!waserror()){
		c = namec("#a/tls/encalgs", Aopen, OWRITE, 0);
		cclose(c);
		poperror();
		ok = 0;
	}else if(!hasstr(up->errstr, "permission"))
		ok = 0;
	poperror();
	if(!ok)
		fail("tls algorithms");
}

static void
testtls(void)
{
	int i;

	testtlsmisc();
	for(i = 0; i < nelem(suites); i++)
		testsuite(&suites[i], Bulk);
	for(i = 0; i < nelem(suites); i++)
		testtamper(&suites[i]);
	testconcurrent();
}

/*
 * 3. devcap
 */
static void
capadd(char *fromto, char *key)
{
	uchar hash[SHA1dlen];
	Chan *c;

	hmac_sha1((uchar*)fromto, strlen(fromto), (uchar*)key, strlen(key), hash, nil);
	c = namec("#¤/caphash", Aopen, OWRITE, 0);
	if(waserror()){
		cclose(c);
		nexterror();
	}
	chwrite(c, hash, SHA1dlen);
	poperror();
	cclose(c);
}

typedef struct Capuse Capuse;
struct Capuse
{
	char	*asuser;	/* run as this user first (nil: eve) */
	char	*use;		/* written to capuse */
	char	user[64];	/* up->user afterwards */
	char	err[ERRMAX];	/* error from capuse, "" if none */
	char	hasherr[ERRMAX];	/* error opening caphash afterwards */
	Chan	*hashc;		/* or writing to this caphash chan eve opened */
	int	done;
};

static void
capuser(void *a)
{
	Capuse *u;
	Chan *c;

	u = a;
	if(u->asuser != nil)
		procsetuser(u->asuser);
	if(!waserror()){
		c = namec("#¤/capuse", Aopen, OWRITE, 0);
		if(waserror()){
			cclose(c);
			nexterror();
		}
		chwrite(c, u->use, strlen(u->use));
		poperror();
		cclose(c);
		poperror();
	}else
		kstrcpy(u->err, up->errstr, ERRMAX);
	kstrcpy(u->user, up->user, sizeof u->user);
	if(!waserror()){
		if(u->hashc != nil)
			chwrite(u->hashc, "01234567890123456789", SHA1dlen);
		else {
			c = namec("#¤/caphash", Aopen, OWRITE, 0);
			cclose(c);
		}
		poperror();
	}else
		kstrcpy(u->hasherr, up->errstr, ERRMAX);
	u->done = 1;
	pexit("", 1);
}

static void
capuse(Capuse *u, char *asuser, char *use)
{
	memset(u, 0, sizeof *u);
	u->asuser = asuser;
	u->use = use;
	kproc("capuse", capuser, u);
	waitfor(&u->done, 1, 5000);
}

static void
testcap(void)
{
	Capuse u;
	Chan *c;
	char key[64], use[128];
	uchar r[16];
	int i, ok;

	ok = 1;
	if(waserror()){
		fail("cap: %s", up->errstr);
		return;
	}
	/* become a named host owner, as factotum/wrkey do through #c/hostowner */
	c = namec("#c/hostowner", Aopen, OWRITE, 0);
	chwrite(c, "bootes", 6);
	cclose(c);
	if(strcmp(eve, "bootes") != 0 || strcmp(up->user, "bootes") != 0){
		fail("cap: hostowner: eve '%s' user '%s'", eve, up->user);
		ok = 0;
	}
	genrandom(r, sizeof r);
	enc64(key, sizeof key, r, sizeof r);

	/* from@to: the capability changes bootes to glenda, once */
	capadd("bootes@glenda", key);
	snprint(use, sizeof use, "bootes@glenda@%s", key);
	capuse(&u, nil, use);
	if(!u.done || u.err[0] != 0 || strcmp(u.user, "glenda") != 0){
		fail("cap: use: err '%s' user '%s'", u.err, u.user);
		ok = 0;
	}
	if(!hasstr(u.hasherr, "permission")){
		fail("cap: glenda opened caphash: '%s'", u.hasherr);
		ok = 0;
	}
	capuse(&u, nil, use);
	if(!hasstr(u.err, "invalid capability") || strcmp(u.user, "bootes") != 0){
		fail("cap: second use: err '%s' user '%s'", u.err, u.user);
		ok = 0;
	}

	/* to only; a wrong key fails and does not consume it */
	capadd("glenda", key);
	snprint(use, sizeof use, "glenda@%sx", key);
	capuse(&u, nil, use);
	if(!hasstr(u.err, "invalid capability")){
		fail("cap: wrong key: err '%s'", u.err);
		ok = 0;
	}
	snprint(use, sizeof use, "glenda@%s", key);
	capuse(&u, nil, use);
	if(u.err[0] != 0 || strcmp(u.user, "glenda") != 0){
		fail("cap: to-only use: err '%s' user '%s'", u.err, u.user);
		ok = 0;
	}

	/* from must be the caller */
	capadd("bootes@glenda", key);
	snprint(use, sizeof use, "bootes@glenda@%s", key);
	capuse(&u, "sys", use);
	if(!hasstr(u.err, "must match user") || strcmp(u.user, "sys") != 0){
		fail("cap: from mismatch: err '%s' user '%s'", u.err, u.user);
		ok = 0;
	}

	/* only eve writes caphash, even through a chan eve opened */
	capuse(&u, "sys", "nobody@x");
	if(!hasstr(u.hasherr, "permission")){
		fail("cap: sys opened caphash: '%s'", u.hasherr);
		ok = 0;
	}
	c = namec("#¤/caphash", Aopen, OWRITE, 0);
	memset(&u, 0, sizeof u);
	u.asuser = "sys";
	u.use = "nobody@x";
	u.hashc = c;
	kproc("capuse", capuser, &u);
	waitfor(&u.done, 1, 5000);
	cclose(c);
	if(!hasstr(u.hasherr, "permission")){
		fail("cap: sys wrote caphash through eve's chan: '%s'", u.hasherr);
		ok = 0;
	}

	/* at most Maxhash (256) are kept: the oldest goes */
	capadd("bootes@first", key);
	for(i = 0; i < 256; i++){
		snprint(use, sizeof use, "bootes@u%d", i);
		capadd(use, key);
	}
	snprint(use, sizeof use, "bootes@first@%s", key);
	capuse(&u, nil, use);
	if(!hasstr(u.err, "invalid capability")){
		fail("cap: overflow kept the oldest: err '%s'", u.err);
		ok = 0;
	}
	snprint(use, sizeof use, "bootes@u255@%s", key);
	capuse(&u, nil, use);
	if(u.err[0] != 0 || strcmp(u.user, "u255") != 0){
		fail("cap: newest after overflow: err '%s' user '%s'", u.err, u.user);
		ok = 0;
	}

	/* expiry: 60 s; the clock jumps 61 s ahead */
	capadd("bootes@late", key);
	MACHP(0)->ticks += 61*HZ;
	snprint(use, sizeof use, "bootes@late@%s", key);
	capuse(&u, nil, use);
	if(!hasstr(u.err, "invalid capability")){
		fail("cap: expired capability accepted: err '%s'", u.err);
		ok = 0;
	}
	capadd("bootes@fresh", key);
	snprint(use, sizeof use, "bootes@fresh@%s", key);
	capuse(&u, nil, use);
	if(u.err[0] != 0 || strcmp(u.user, "fresh") != 0){
		fail("cap: fresh capability: err '%s' user '%s'", u.err, u.user);
		ok = 0;
	}
	poperror();
	SST("cap %s: hostowner bootes; from@to and to-only use, single use, wrong key, "
		"from mismatch, eve-only caphash, 256 kept, 60 s expiry\n", ok ? "ok" : "FAIL");
}

/*
 * 4. the console oracle
 */
static char *line;
static int nline, lfill;

/* the next line; a line ending in \ continues on the next one (acked with "+") */
static char*
getline(Chan *c)
{
	char *p;
	int n, len;

	len = 0;
	for(;;){
		p = memchr(line+len, '\n', lfill-len);
		if(p == nil){
			if(lfill >= nline)
				error("line too long");
			n = chread(c, line+lfill, nline-lfill);
			if(n <= 0)
				error("console eof");
			lfill += n;
			continue;
		}
		if(p > line && p[-1] == '\r'){
			memmove(p-1, p, line+lfill-p);
			lfill--;
			p--;
		}
		if(p > line+len && p[-1] == '\\'){
			/* join: drop "\\\n" */
			memmove(p-1, p+1, line+lfill-(p+1));
			lfill -= 2;
			len = p-1 - line;
			SST("+\n");
			continue;
		}
		*p = 0;
		return line;
	}
}

/* tls hash enc isclient sechex inhex inlen sizes */
static void
oracletls(char **f, int nf)
{
	Suite s;
	Chan *p[2];
	Tconv t;
	uchar *sec, *in, *buf, *raw, dig[SHA2_256dlen];
	char *sz[32];
	int i, j, n, nin, inlen, got, nsz, nraw, size, have, seen;
	DigestState *ds;

	if(nf != 8)
		error("usage: tls hash enc isclient sechex inhex inlen sizes");
	memset(&t, 0, sizeof t);
	memset(&s, 0, sizeof s);
	s.hash = f[1];
	s.enc = f[2];
	sec = smalloc(strlen(f[4])/2+1);
	in = smalloc(strlen(f[5])/2+1);
	buf = smalloc(65536);
	raw = smalloc(256*1024);
	n = dehex(sec, strlen(f[4])/2+1, f[4]);
	nin = dehex(in, strlen(f[5])/2+1, f[5]);
	inlen = strtol(f[6], nil, 0);
	if(n < 0 || nin < 0)
		error("bad hex");
	mkpipe(p);
	tlsnew(&t, p[0]);
	{
		char b64[512];
		enc64(b64, sizeof b64, sec, n);
		tctl(&t, "secret %s %s %s %s", s.hash, s.enc, f[3], b64);
	}
	tlschange(&t);
	/* the test's change cipher spec, Finished and data records */
	chwrite(p[1], in, nin);
	n = chread(t.hand, buf, 64);
	printhex("hand ", buf, n);
	tctl(&t, "opened");
	ds = nil;
	for(got = 0; got < inlen; got += n){
		n = chread(t.data, buf, 65536);
		if(n <= 0)
			error("short data");
		ds = sha2_256(buf, n, nil, ds);
	}
	sha2_256(nil, 0, dig, ds);
	snprint((char*)buf, 64, "in %d ", got);
	printhex((char*)buf, dig, SHA2_256dlen);
	nsz = getfields(f[7], sz, nelem(sz), 1, ",");
	for(i = 0; i < nsz; i++){
		size = strtol(sz[i], nil, 0);
		if(size > 65536)
			error("size too big");
		for(j = 0; j < size; j++)
			buf[j] = j + size;
		chwrite(t.data, buf, size);
	}
	tctl(&t, "hangup");
	/* everything the conversation wrote, up to its close notify */
	nraw = 0;
	seen = 0;
	have = 0;
	while(!seen){
		n = chread(p[1], raw+nraw, 256*1024 - nraw);
		if(n <= 0)
			break;
		nraw += n;
		while(have + 5 <= nraw){
			j = raw[have+3]<<8 | raw[have+4];
			if(have + 5 + j > nraw)
				break;
			if(raw[have] == 21)
				seen = 1;
			have += 5 + j;
		}
		if(nraw >= 256*1024)
			error("too much output");
	}
	printhex("= ", raw, nraw);
	tlsfree(&t);
	cclose(p[0]);
	cclose(p[1]);
	free(sec);
	free(in);
	free(buf);
	free(raw);
}

static void
oracle(void)
{
	Chan *c;
	char *f[10];
	uchar *key, *iv, *aad, *in, *out;
	int nf, nk, ni, na, nin, n, nops;

	line = smalloc(Linelen);
	nline = Linelen;
	lfill = 0;
	key = smalloc(1024);
	iv = smalloc(64);
	aad = smalloc(1024);
	in = smalloc(Linelen/2);
	out = smalloc(Linelen/2+64);
	c = namec("#t/eia0", Aopen, ORDWR, 0);
	nops = 0;
	SST("oracle ready\n");
	for(;;){
		if(waserror()){
			SST("= error %s\n", up->errstr);
			if(strcmp(up->errstr, "console eof") == 0 || strcmp(up->errstr, "line too long") == 0)
				break;
			lfill = 0;
			continue;
		}
		getline(c);
		nf = tokenize(line, f, nelem(f));
		if(nf >= 1 && strcmp(f[0], "end") == 0){
			poperror();
			break;
		}
		if(nf >= 1 && strcmp(f[0], "tls") == 0)
			oracletls(f, nf);
		else {
			if(nf != 5)
				error("usage: op key iv aad in");
			nk = dehex(key, 1024, f[1]);
			ni = dehex(iv, 64, f[2]);
			na = dehex(aad, 1024, f[3]);
			nin = dehex(in, Linelen/2, f[4]);
			if(nk < 0 || ni < 0 || na < 0 || nin < 0)
				error("bad hex");
			n = runop(f[0], key, nk, iv, ni, aad, na, in, nin, out);
			if(n == -1)
				SST("= fail\n");
			else if(n < 0)
				error("bad request");
			else
				printhex("= ", out, n);
		}
		nops++;
		poperror();
		/* tokenize wrote NULs into the line: skip it by its original length */
		lfill = 0;
	}
	cclose(c);
	SST("oracle done, %d requests\n", nops);
	free(line);
	free(key);
	free(iv);
	free(aad);
	free(in);
	free(out);
}

void
selftestsec(void)
{
	char *v;

	/* selftestsec=1: everything; else a list of kat, tls, cap */
	v = getconf("selftestsec");
	if(v == nil || strcmp(v, "1") == 0)
		v = "kat tls cap";
	nfail = 0;
	SST("start\n");
	if(hasstr(v, "kat")){
		testkats();
		testmillion();
		testtsmemcmp();
	}
	if(hasstr(v, "tls"))
		testtls();
	if(hasstr(v, "cap"))
		testcap();
	SST("done, %d failures\n", nfail);
	oracle();
}
