// SPDX-License-Identifier: MIT
// host/ipwatch.mjs: a node's address from its own frames (node --test).
// The frames are laid out as 9front sends them (ARP from devarp/ethermedium,
// an IPv4/ICMP packet, a DHCP ACK as ip/dhcpd sends it).

import { test } from "node:test";
import assert from "node:assert/strict";
import { addressIn, watchAddress } from "../host/ipwatch.mjs";
import { createLoopHub } from "../host/ether.mjs";

const MAC = new Uint8Array([0x82, 0x51, 0x98, 0x0c, 0x4b, 0xf5]);
const OTHER = new Uint8Array([0x42, 0xcf, 0x8e, 0x00, 0xcf, 0x76]);
const BCAST = new Uint8Array(6).fill(0xff);
const ip = (s) => s.split(".").map(Number);

function eth(dst, src, type, payload) {
	const f = new Uint8Array(14 + payload.length);
	f.set(dst, 0); f.set(src, 6); f[12] = type >> 8; f[13] = type & 255; f.set(payload, 14);
	return f;
}
function arp(op, sha, spa, tpa) {
	return Uint8Array.from([0, 1, 8, 0, 6, 4, 0, op, ...sha, ...ip(spa), 0, 0, 0, 0, 0, 0, ...ip(tpa)]);
}
function ipv4(src, dst, proto, body) {
	const h = [0x45, 0, 0, 20 + body.length, 0, 0, 0, 0, 255, proto, 0, 0, ...ip(src), ...ip(dst)];
	return Uint8Array.from([...h, ...body]);
}
function dhcp(op, chaddr, yiaddr, type) {
	const b = new Uint8Array(240 + 3 + 1);
	b[0] = op; b[1] = 1; b[2] = 6;
	b.set(ip(yiaddr), 16);
	b.set(chaddr, 28);
	b.set([99, 130, 83, 99], 236);
	b.set([53, 1, type, 255], 240);
	const udp = Uint8Array.from([0, 67, 0, 68, 0, 0, 0, 0, ...b]);
	return ipv4("10.9.0.1", "255.255.255.255", 17, udp);
}

test("ARP and IPv4 sent by the node give its address; 0.0.0.0 does not", () => {
	assert.equal(addressIn(eth(BCAST, MAC, 0x0806, arp(1, MAC, "10.9.0.10", "10.9.0.1")), MAC, true), "10.9.0.10");
	assert.equal(addressIn(eth(BCAST, MAC, 0x0806, arp(1, MAC, "0.0.0.0", "10.9.0.10")), MAC, true), null);
	assert.equal(addressIn(eth(OTHER, MAC, 0x0800, ipv4("10.9.0.11", "10.9.0.1", 1, [8, 0, 0, 0])), MAC, true), "10.9.0.11");
	assert.equal(addressIn(eth(BCAST, MAC, 0x0800, ipv4("0.0.0.0", "255.255.255.255", 17, new Array(8).fill(0))), MAC, true), null);
	// another node's frame, an IPv6 frame
	assert.equal(addressIn(eth(BCAST, OTHER, 0x0806, arp(1, OTHER, "10.9.0.12", "10.9.0.1")), MAC, true), null);
	assert.equal(addressIn(eth(BCAST, MAC, 0x86dd, new Uint8Array(40)), MAC, true), null);
});

test("a DHCP ACK to the node gives its address; an OFFER or another's ACK does not", () => {
	assert.equal(addressIn(eth(BCAST, OTHER, 0x0800, dhcp(2, MAC, "10.9.0.10", 5)), MAC, false), "10.9.0.10");
	assert.equal(addressIn(eth(BCAST, OTHER, 0x0800, dhcp(2, MAC, "10.9.0.10", 2)), MAC, false), null);
	assert.equal(addressIn(eth(BCAST, OTHER, 0x0800, dhcp(2, OTHER, "10.9.0.12", 5)), MAC, false), null);
	assert.equal(addressIn(new Uint8Array(10), MAC, false), null);
});

test("watchAddress on a port: both directions, reported once per change", async () => {
	const hub = createLoopHub();
	const a = hub.open({ mac: MAC }), b = hub.open({ mac: OTHER });
	const seen = [];
	watchAddress(a, (x) => seen.push(x));
	a.onframe = () => {};
	b.send(eth(BCAST, OTHER, 0x0800, dhcp(2, MAC, "10.9.0.10", 5)));
	await new Promise((r) => setTimeout(r, 10));
	a.send(eth(BCAST, MAC, 0x0806, arp(1, MAC, "10.9.0.10", "10.9.0.1")));
	a.send(eth(BCAST, MAC, 0x0806, arp(1, MAC, "10.9.0.20", "10.9.0.1")));
	assert.deepEqual(seen, ["10.9.0.10", "10.9.0.20"]);
	hub.close();
});
