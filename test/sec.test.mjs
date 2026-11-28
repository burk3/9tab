// SPDX-License-Identifier: MIT
// The kernel's security self-test (selftestsec=1, sys/src/9/wasm/selftestsec.c):
// libsec known answers, devtls between kernel conversations, devcap; then
// the kernel's console oracle cross-checked against node:crypto on random
// inputs, and devtls records exchanged with a TLS 1.2 record layer written
// here on node:crypto (node --test).  Needs build/9back.wasm.

import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { boot } from "../host/kernel.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WASM = path.join(ROOT, "build", "9back.wasm");
const P = "selftestsec: ";
/** Console lines longer than this are sent in pieces joined by "\\\n" (the uart queue is 8 KiB). */
const PIECE = 3000;

/** A booted kernel with a line-oriented view of its console. */
async function start(conf) {
	if (!fs.existsSync(WASM)) throw new Error(`${WASM} is missing: run node tools/build.mjs`);
	const dec = new TextDecoder();
	let text = "";
	let pos = 0;
	/** @type {null | (() => void)} */
	let wake = null;
	const k = await boot({
		wasm: fs.readFileSync(WASM),
		conf,
		onConsole(b) {
			text += dec.decode(b, { stream: true }).replace(/\r\n/g, "\n");
			if (wake) wake();
		},
	});
	let dead = null;
	k.exited.then((r) => {
		dead = new Error(`kernel exited: ${r.reason} ${r.message ?? ""}\n${text.slice(-4000)}`);
		if (wake) wake();
	});
	/** Wait for the next console line (after the last one taken) matching re. */
	async function expect(re, ms = 60000) {
		const end = Date.now() + ms;
		for (;;) {
			const rest = text.slice(pos);
			const m = rest.match(re);
			if (m) {
				const nl = rest.indexOf("\n", m.index + m[0].length);
				pos += (nl < 0 ? rest.length : nl + 1);
				return m;
			}
			if (dead) throw dead;
			if (Date.now() > end) throw new Error(`timeout waiting for ${re}; console tail:\n${text.slice(-3000)}`);
			await new Promise((r) => {
				wake = r;
				setTimeout(r, 200);
			});
			wake = null;
		}
	}
	/** Send one line, in acknowledged pieces if it is long. */
	async function send(line) {
		while (line.length > PIECE) {
			k.input(line.slice(0, PIECE) + "\\\n");
			line = line.slice(PIECE);
			await expect(/^selftestsec: \+$/m);
		}
		k.input(line + "\n");
	}
	return { k, expect, send, get text() { return text; } };
}

const hex = (b) => Buffer.from(b).toString("hex");
const unhex = (s) => Buffer.from(s, "hex");
const rnd = (n) => crypto.randomBytes(n);
const rint = (n) => crypto.randomInt(n);
const h = (b) => (b.length ? hex(b) : "-");

/** One oracle request; resolves with the output bytes, or null for "fail". */
async function op(t, name, key, iv, aad, input) {
	await t.send(`${name} ${h(key)} ${h(iv)} ${h(aad)} ${h(input)}`);
	const m = await t.expect(/^selftestsec: = (.*)$/m);
	if (m[1] === "fail") return null;
	if (m[1].startsWith("error")) throw new Error(`kernel: ${m[1]} for ${name}`);
	return unhex(m[1]);
}

// --- reference implementations node:crypto lacks ---

const le = (b) => { let x = 0n; for (let i = b.length - 1; i >= 0; i--) x = (x << 8n) | BigInt(b[i]); return x; };
const tole = (x, n) => { const b = Buffer.alloc(n); for (let i = 0; i < n; i++) { b[i] = Number(x & 255n); x >>= 8n; } return b; };

/** Poly1305 (RFC 8439 2.5) on BigInt. */
function poly1305(key, msg) {
	const r = le(key.subarray(0, 16)) & 0x0ffffffc0ffffffc0ffffffc0fffffffn;
	const s = le(key.subarray(16, 32));
	const p = (1n << 130n) - 5n;
	let a = 0n;
	for (let i = 0; i < msg.length; i += 16) {
		const blk = msg.subarray(i, i + 16);
		a = ((a + le(blk) + (1n << BigInt(8 * blk.length))) * r) % p;
	}
	return tole((a + s) & ((1n << 128n) - 1n), 16);
}

/** ChaCha20 keystream xor (IETF: 32-bit counter, 96-bit nonce). */
function chacha20(key, ctr, nonce12, data) {
	const iv = Buffer.concat([tole(BigInt(ctr), 4), nonce12]);
	const c = crypto.createCipheriv("chacha20", key, iv);
	return Buffer.concat([c.update(data), c.final()]);
}

/** The pre-RFC ChaCha20-Poly1305 (draft-agl, 64-bit nonce): libsec's ccpoly with ivwords 2. */
function ccpoly64(key, nonce8, aad, data, decrypt, tag) {
	const n12 = Buffer.concat([Buffer.alloc(4), nonce8]);
	const otk = chacha20(key, 0, n12, Buffer.alloc(32));
	const len = (n) => tole(BigInt(n), 8);
	if (decrypt) {
		const want = poly1305(otk, Buffer.concat([aad, len(aad.length), data, len(data.length)]));
		if (!crypto.timingSafeEqual(want, tag)) return null;
		return chacha20(key, 1, n12, data);
	}
	const ct = chacha20(key, 1, n12, data);
	return Buffer.concat([ct, poly1305(otk, Buffer.concat([aad, len(aad.length), ct, len(ct.length)]))]);
}

/** RC4 (not in OpenSSL 3's default provider). */
function rc4init(key) {
	const S = new Uint8Array(256).map((_, i) => i);
	for (let i = 0, j = 0; i < 256; i++) {
		j = (j + S[i] + key[i % key.length]) & 255;
		[S[i], S[j]] = [S[j], S[i]];
	}
	return { S, i: 0, j: 0 };
}
function rc4(st, data) {
	const out = Buffer.from(data);
	for (let n = 0; n < out.length; n++) {
		st.i = (st.i + 1) & 255;
		st.j = (st.j + st.S[st.i]) & 255;
		[st.S[st.i], st.S[st.j]] = [st.S[st.j], st.S[st.i]];
		out[n] ^= st.S[(st.S[st.i] + st.S[st.j]) & 255];
	}
	return out;
}

function cipher(name, key, iv, data, dec = false) {
	const c = (dec ? crypto.createDecipheriv : crypto.createCipheriv)(name, key, iv);
	c.setAutoPadding(false);
	return Buffer.concat([c.update(data), c.final()]);
}

function gcm(key, iv, aad, data, dec, tag) {
	const name = `aes-${key.length * 8}-gcm`;
	if (dec) {
		const d = crypto.createDecipheriv(name, key, iv);
		d.setAAD(aad);
		d.setAuthTag(tag);
		try { return Buffer.concat([d.update(data), d.final()]); } catch { return null; }
	}
	const c = crypto.createCipheriv(name, key, iv);
	c.setAAD(aad);
	const ct = Buffer.concat([c.update(data), c.final()]);
	return Buffer.concat([ct, c.getAuthTag()]);
}

function ccpoly96(key, nonce, aad, data, dec, tag) {
	const opts = { authTagLength: 16 };
	if (dec) {
		const d = crypto.createDecipheriv("chacha20-poly1305", key, nonce, opts);
		d.setAAD(aad, { plaintextLength: data.length });
		d.setAuthTag(tag);
		try { return Buffer.concat([d.update(data), d.final()]); } catch { return null; }
	}
	const c = crypto.createCipheriv("chacha20-poly1305", key, nonce, opts);
	c.setAAD(aad, { plaintextLength: data.length });
	const ct = Buffer.concat([c.update(data), c.final()]);
	return Buffer.concat([ct, c.getAuthTag()]);
}

const HASH = { md5: "md5", sha1: "sha1", sha224: "sha224", sha256: "sha256", sha384: "sha384", sha512: "sha512" };
const LENS = [0, 1, 3, 15, 16, 17, 31, 32, 33, 55, 56, 57, 63, 64, 65, 111, 112, 113, 127, 128, 129, 255, 256, 1000, 1500];

/** Cross-check every oracle primitive on random inputs; returns {name: count}. */
async function crosscheck(t) {
	const n = {};
	const ok = (name) => (n[name] = (n[name] ?? 0) + 1);
	for (const len of LENS) {
		const data = rnd(len);
		const chunk = rnd(1);
		for (const [name, nh] of Object.entries(HASH)) {
			assert.equal(hex(await op(t, name, [], chunk, [], data)), crypto.createHash(nh).update(data).digest("hex"), `${name} len ${len}`);
			ok(name);
			const key = rnd([0, 1, 20, 64, 65, 131, 200][rint(7)]);
			assert.equal(hex(await op(t, "hmac_" + name, key, chunk, [], data)), crypto.createHmac(nh, key).update(data).digest("hex"), `hmac_${name} len ${len} key ${key.length}`);
			ok("hmac_" + name);
		}
		const pk = rnd(32);
		assert.equal(hex(await op(t, "poly1305", pk, chunk, [], data)), hex(poly1305(pk, data)), `poly1305 len ${len}`);
		ok("poly1305");
		const rk = rnd(1 + rint(32));
		assert.equal(hex(await op(t, "rc4", rk, [], [], data)), hex(rc4(rc4init(rk), data)), `rc4 len ${len}`);
		ok("rc4");
		for (const kl of [32]) {
			const key = rnd(kl), ctr = rint(1000), n12 = rnd(12), n8 = rnd(8);
			assert.equal(hex(await op(t, "chacha", key, Buffer.concat([tole(BigInt(ctr), 4), n12]), [], data)), hex(chacha20(key, ctr, n12, data)), `chacha len ${len}`);
			assert.equal(hex(await op(t, "chacha", key, Buffer.concat([tole(BigInt(ctr), 4), n8]), [], data)),
				hex(chacha20(key, ctr, Buffer.concat([Buffer.alloc(4), n8]), data)), `chacha 64-bit nonce len ${len}`);
			ok("chacha");
			const aad = rnd(rint(40));
			const c96 = await op(t, "ccpoly_enc", key, n12, aad, data);
			assert.equal(hex(c96), hex(ccpoly96(key, n12, aad, data)), `ccpoly96 enc len ${len}`);
			assert.equal(hex(await op(t, "ccpoly_dec", key, n12, aad, c96)), hex(data), `ccpoly96 dec len ${len}`);
			const bad = Buffer.from(c96);
			bad[rint(bad.length)] ^= 1 << rint(8);
			assert.equal(await op(t, "ccpoly_dec", key, n12, aad, bad), null, `ccpoly96 tampered len ${len}`);
			const c64 = await op(t, "ccpoly_enc", key, n8, aad, data);
			assert.equal(hex(c64), hex(ccpoly64(key, n8, aad, data)), `ccpoly64 enc len ${len}`);
			assert.equal(hex(await op(t, "ccpoly_dec", key, n8, aad, c64)), hex(data), `ccpoly64 dec len ${len}`);
			ok("ccpoly96");
			ok("ccpoly64");
		}
		for (const kl of [16, 24, 32]) {
			const key = rnd(kl), iv = rnd(16), aad = rnd(rint(60));
			const blocks = data.subarray(0, len - (len % 16));
			assert.equal(hex(await op(t, "aes_ecb", key, [], [], blocks)), hex(cipher(`aes-${kl * 8}-ecb`, key, null, blocks)), `aes_ecb ${kl} len ${len}`);
			const ct = await op(t, "aes_cbc_enc", key, iv, [], blocks);
			assert.equal(hex(ct), hex(cipher(`aes-${kl * 8}-cbc`, key, iv, blocks)), `aes_cbc ${kl} len ${len}`);
			assert.equal(hex(await op(t, "aes_cbc_dec", key, iv, [], ct)), hex(blocks), `aes_cbc dec ${kl} len ${len}`);
			ok("aes_ecb");
			ok("aes_cbc");
			for (const ivl of [12, [1, 8, 16, 60][rint(4)]]) {
				const giv = rnd(ivl);
				const g = await op(t, "aes_gcm_enc", key, giv, aad, data);
				assert.equal(hex(g), hex(gcm(key, giv, aad, data)), `aes_gcm ${kl} iv ${ivl} len ${len}`);
				assert.equal(hex(await op(t, "aes_gcm_dec", key, giv, aad, g)), hex(data), `aes_gcm dec ${kl} len ${len}`);
				const bad = Buffer.from(g);
				bad[rint(bad.length)] ^= 1 << rint(8);
				assert.equal(await op(t, "aes_gcm_dec", key, giv, aad, bad), null, `aes_gcm tampered ${kl} len ${len}`);
				ok("aes_gcm");
			}
		}
		const k3 = rnd(24), iv8 = rnd(8);
		const b8 = data.subarray(0, len - (len % 8));
		const d3 = await op(t, "des3_cbc_enc", k3, iv8, [], b8);
		assert.equal(hex(d3), hex(cipher("des-ede3-cbc", k3, iv8, b8)), `des3_cbc len ${len}`);
		assert.equal(hex(await op(t, "des3_cbc_dec", k3, iv8, [], d3)), hex(b8), `des3_cbc dec len ${len}`);
		ok("des3_cbc");
		const k1 = rnd(8);
		assert.equal(hex(await op(t, "des_ecb", k1, [], [], b8)), hex(cipher("des-ede3", Buffer.concat([k1, k1, k1]), null, b8)), `des_ecb len ${len}`);
		ok("des_ecb");
	}
	return n;
}

// --- a TLS 1.2 record layer on node:crypto, the same keys as devtls ---

/** [hash, enc, maclen, keylen, ivlen], as in selftestsec.c */
const SUITES = [
	["sha1", "clear", 20, 0, 0],
	["md5", "rc4_128", 16, 16, 0],
	["sha1", "rc4_128", 20, 16, 0],
	["sha1", "3des_ede_cbc", 20, 24, 8],
	["md5", "aes_128_cbc", 16, 16, 16],
	["sha1", "aes_128_cbc", 20, 16, 16],
	["sha1", "aes_256_cbc", 20, 32, 16],
	["sha256", "aes_128_cbc", 32, 16, 16],
	["sha256", "aes_256_cbc", 32, 32, 16],
	["clear", "aes_128_gcm_aead", 0, 16, 4],
	["clear", "aes_256_gcm_aead", 0, 32, 4],
	["clear", "ccpoly64_aead", 0, 32, 0],
	["clear", "ccpoly96_aead", 0, 32, 12],
];

/** The keys of one direction (set 0 is the client's: "to server"). */
function direction([hash, enc, maclen, keylen, ivlen], sec, set) {
	const mac = sec.subarray(set * maclen, (set + 1) * maclen);
	const ko = 2 * maclen, io = ko + 2 * keylen;
	const key = sec.subarray(ko + set * keylen, ko + (set + 1) * keylen);
	const iv = sec.subarray(io + set * ivlen, io + (set + 1) * ivlen);
	const d = { hash, enc, mac, key, iv, seq: 0n, rc4: enc === "rc4_128" ? rc4init(key) : null, block: 0 };
	if (enc.endsWith("_cbc")) d.block = enc.startsWith("3des") ? 8 : 16;
	return d;
}

const be64 = (x) => { const b = Buffer.alloc(8); b.writeBigUInt64BE(x); return b; };
const hdr = (type, len) => Buffer.from([type, 3, 3, len >> 8, len & 255]);
const cbcname = (d) => (d.block === 8 ? "des-ede3-cbc" : `aes-${d.key.length * 8}-cbc`);
const hmac = (d, aad, pt) => (d.hash === "clear" ? Buffer.alloc(0) : crypto.createHmac(d.hash, d.mac).update(aad).update(pt).digest());

function seal(d, type, pt) {
	const aad = Buffer.concat([be64(d.seq), hdr(type, pt.length)]);
	const seq8 = be64(d.seq);
	d.seq++;
	let body;
	switch (d.enc) {
	case "clear":
		body = Buffer.concat([pt, hmac(d, aad, pt)]);
		break;
	case "rc4_128":
		body = rc4(d.rc4, Buffer.concat([pt, hmac(d, aad, pt)]));
		break;
	case "aes_128_gcm_aead":
	case "aes_256_gcm_aead": {
		const explicit = rnd(8);
		body = Buffer.concat([explicit, gcm(d.key, Buffer.concat([d.iv, explicit]), aad, pt)]);
		break;
	}
	case "ccpoly96_aead": {
		const nonce = Buffer.from(d.iv);
		for (let i = 0; i < 8; i++) nonce[4 + i] ^= seq8[i];
		body = ccpoly96(d.key, nonce, aad, pt);
		break;
	}
	case "ccpoly64_aead":
		body = ccpoly64(d.key, seq8, aad, pt);
		break;
	default: {
		// CBC with an explicit IV; sometimes more padding than needed
		const m = Buffer.concat([pt, hmac(d, aad, pt)]);
		let pad = d.block - ((m.length + 1) % d.block);
		if (pad === d.block) pad = 0;
		if (rint(3) === 0) pad += d.block * (1 + rint(3));
		const padded = Buffer.concat([m, Buffer.alloc(pad + 1, pad)]);
		const iv = rnd(d.block);
		body = Buffer.concat([iv, cipher(cbcname(d), d.key, iv, padded)]);
	}
	}
	return Buffer.concat([hdr(type, body.length), body]);
}

function open(d, type, body) {
	const seq8 = be64(d.seq);
	d.seq++;
	const aadfor = (n) => Buffer.concat([seq8, hdr(type, n)]);
	const unmac = (m) => {
		const ml = d.mac.length;
		const pt = m.subarray(0, m.length - ml);
		assert.equal(hex(m.subarray(m.length - ml)), hex(hmac(d, aadfor(pt.length), pt)), `${d.enc}: record mac`);
		return pt;
	};
	switch (d.enc) {
	case "clear":
		return unmac(body);
	case "rc4_128":
		return unmac(rc4(d.rc4, body));
	case "aes_128_gcm_aead":
	case "aes_256_gcm_aead": {
		const explicit = body.subarray(0, 8), ct = body.subarray(8, body.length - 16);
		const pt = gcm(d.key, Buffer.concat([d.iv, explicit]), aadfor(ct.length), ct, true, body.subarray(body.length - 16));
		assert.ok(pt, `${d.enc}: tag`);
		return pt;
	}
	case "ccpoly96_aead": {
		const nonce = Buffer.from(d.iv);
		for (let i = 0; i < 8; i++) nonce[4 + i] ^= seq8[i];
		const ct = body.subarray(0, body.length - 16);
		const pt = ccpoly96(d.key, nonce, aadfor(ct.length), ct, true, body.subarray(body.length - 16));
		assert.ok(pt, `${d.enc}: tag`);
		return pt;
	}
	case "ccpoly64_aead": {
		const ct = body.subarray(0, body.length - 16);
		const pt = ccpoly64(d.key, seq8, aadfor(ct.length), ct, true, body.subarray(body.length - 16));
		assert.ok(pt, `${d.enc}: tag`);
		return pt;
	}
	default: {
		const iv = body.subarray(0, d.block);
		const p = cipher(cbcname(d), d.key, iv, body.subarray(d.block), true);
		const pad = p[p.length - 1];
		for (let i = p.length - 1 - pad; i < p.length; i++) assert.equal(p[i], pad, `${d.enc}: padding`);
		return unmac(p.subarray(0, p.length - 1 - pad));
	}
	}
}

function records(buf) {
	const out = [];
	for (let i = 0; i < buf.length;) {
		assert.ok(i + 5 <= buf.length, "truncated record header");
		const type = buf[i], ver = buf.readUInt16BE(i + 1), len = buf.readUInt16BE(i + 3);
		assert.equal(ver, 0x0303);
		out.push({ type, body: buf.subarray(i + 5, i + 5 + len) });
		i += 5 + len;
	}
	return out;
}

/** Exchange records with one kernel conversation; returns the record plaintext lengths it produced. */
async function interop(t, suite, isclient) {
	const [hash, enc, maclen, keylen, ivlen] = suite;
	const sec = rnd(2 * maclen + 2 * keylen + 2 * ivlen);
	const kout = direction(suite, sec, isclient ? 0 : 1);	// what the kernel writes with
	const kin = direction(suite, sec, isclient ? 1 : 0);	// what we write with
	const fin = Buffer.concat([Buffer.from([0x14, 0, 0, 12]), Buffer.from("node-finish!")]);
	const appsizes = [1, 0, 100, 16384, 3000];
	const app = appsizes.map((n) => rnd(n));
	const inbytes = Buffer.concat([
		Buffer.from([20, 3, 3, 0, 1, 1]),
		seal(kin, 22, fin),
		...app.map((a) => seal(kin, 23, a)),
	]);
	const indata = Buffer.concat(app);
	const sizes = [1, 100, 16384, 16385, 0, 777];
	await t.send(`tls ${hash} ${enc} ${isclient} ${hex(sec)} ${hex(inbytes)} ${indata.length} ${sizes.join(",")}`);
	const hm = await t.expect(/^selftestsec: (hand|= error) (.*)$/m, 120000);
	assert.equal(hm[1], "hand", `kernel: ${hm[2]}`);
	assert.equal(hm[2], hex(fin), `${enc}: our Finished as the kernel read it`);
	const im = await t.expect(/^selftestsec: in (\d+) ([0-9a-f]+)$/m);
	assert.equal(Number(im[1]), indata.length);
	assert.equal(im[2], crypto.createHash("sha256").update(indata).digest("hex"), `${enc}: our records as the kernel read them`);
	const om = await t.expect(/^selftestsec: = ([0-9a-f]*)$/m, 120000);
	const recs = records(unhex(om[1]));
	assert.deepEqual(recs[0], { type: 20, body: Buffer.from([1]) }, "change cipher spec first, in clear");
	const kfin = open(kout, 22, recs[1].body);
	assert.equal(recs[1].type, 22);
	assert.equal(kfin.toString("latin1"), "\x14\x00\x00\x0cfinished1234");
	const lens = [];
	const got = [];
	let i = 2;
	for (; i < recs.length && recs[i].type === 23; i++) {
		const pt = open(kout, 23, recs[i].body);
		lens.push(pt.length);
		got.push(pt);
	}
	assert.equal(i, recs.length - 1, "then only the close notify");
	assert.equal(recs[i].type, 21);
	assert.equal(hex(open(kout, 21, recs[i].body)), "0100", "close notify alert");
	const want = Buffer.concat(sizes.map((n) => Buffer.from(Array.from({ length: n }, (_, j) => (j + n) & 255))));
	assert.equal(hex(Buffer.concat(got)), hex(want), `${enc}: kernel plaintext`);
	return lens;
}

/** Boot, run body(t), always stop the kernel. */
async function withkernel(conf, body) {
	const t = await start(conf);
	try {
		await body(t);
		await t.send("end");
		await t.expect(/^selftestsec: oracle done/m);
	} finally {
		t.k.stop();
	}
}

test("security self-test: libsec known answers, devtls, devcap; primitives against node:crypto", { timeout: 900000 }, () =>
	withkernel("console=0\nselftestsec=1\n", async (t) => {
		const done = await t.expect(/^selftestsec: done, (\d+) failures$/m, 600000);
		const out = t.text;
		const lines = out.split("\n").filter((l) => l.startsWith(P));
		for (const l of lines) if (/^selftestsec: (kat|million|tsmemcmp|tls|tamper|concurrent|cap) /.test(l)) console.log("# " + l);
		assert.doesNotMatch(out, /selftestsec: FAIL/, lines.filter((l) => /FAIL/.test(l)).join("\n"));
		assert.equal(done[1], "0");
		assert.match(out, /^selftestsec: kat ok: (\d+) of \1 vectors$/m);
		assert.match(out, /^selftestsec: million ok/m);
		assert.match(out, /^selftestsec: tsmemcmp ok/m);
		for (const [hash, enc] of SUITES) {
			assert.match(out, new RegExp(`^selftestsec: tls ok ${hash}/${enc}: `, "m"), `tls ${hash}/${enc}`);
			assert.match(out, new RegExp(`^selftestsec: tamper ok ${hash}/${enc}: `, "m"), `tamper ${hash}/${enc}`);
		}
		assert.match(out, /^selftestsec: concurrent ok/m);
		assert.match(out, /^selftestsec: cap ok/m);

		await t.expect(/^selftestsec: oracle ready$/m);
		const counts = await crosscheck(t);
		console.log("# cross-checked against node:crypto (or the reference code above): " +
			Object.entries(counts).map(([k, v]) => `${k} ${v}`).join(", "));
	}));

test("devtls records against a TLS 1.2 record layer on node:crypto", { timeout: 300000 }, () =>
	withkernel("console=0\nselftestsec=oracle\n", async (t) => {
		await t.expect(/^selftestsec: oracle ready$/m);
		for (const [i, s] of SUITES.entries()) {
			const lens = await interop(t, s, i & 1);
			assert.deepEqual(lens, [1, 100, 16384, 16384, 1, 0, 777], `${s[1]}: record sizes (16384 is one record, 16385 two)`);
			console.log(`# record interop ok ${s[0]}/${s[1]} (kernel ${i & 1 ? "client" : "server"}): kernel read our records, we read its ${lens.length} records`);
		}
	}));
