// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';

import {
	newGrid, parseFragment, toFragment, joinUrl, defaultName, describeDevice, deviceSummary, nodeConf, cleanConf, wantsScreen,
	JOIN_KINDS, JOIN_ROLES, base64url, GRID_ID_RE, KEY_RE,
} from '../host/gridconf.mjs';
import { GRID_RE } from '../host/ether.mjs';

const G = 'AAAAAAAAAAAAAAAAAAAAAA';	/* 22 chars */
const K = 'kkkkkkkkkkkkkkkkkkkkk_';

test('base64url matches Buffer', () => {
	for (let n = 0; n < 40; n++) {
		const b = new Uint8Array(n).map((_, i) => (i * 37 + n) & 255);
		assert.equal(base64url(b), Buffer.from(b).toString('base64url'));
	}
});

test('newGrid: 128-bit base64url id and key, distinct, hub-compatible', () => {
	const seen = new Set();
	for (let i = 0; i < 200; i++) {
		const { grid, key } = newGrid();
		assert.equal(grid.length, 22);
		assert.equal(key.length, 22);
		assert.match(grid, GRID_ID_RE);
		assert.match(grid, GRID_RE);
		assert.match(key, KEY_RE);
		assert.notEqual(grid, key);
		assert.ok(!seen.has(grid) && !seen.has(key));
		seen.add(grid).add(key);
	}
	let calls = 0;
	const r = newGrid((n) => { calls++; assert.equal(n, 16); return new Uint8Array(n).fill(0xff); });
	assert.equal(calls, 2);
	assert.equal(r.grid, '_____________________w');
	assert.throws(() => newGrid(() => new Uint8Array(4)));
});

test('parseFragment: all parameters, with or without #', () => {
	const f = parseFragment(`#grid=${G}&key=${K}&role=cpu&name=cpu-1a2b&conf=selftest%3D1`);
	assert.deepEqual(f, { grid: G, key: K, role: 'cpu', name: 'cpu-1a2b', conf: 'selftest=1', jit: true, screen: true, rawKeys: false, direct: true, ok: true, errors: [] });
	assert.deepEqual(parseFragment(`grid=${G}&key=${K}`).ok, true);
	assert.equal(parseFragment(`grid=${G}&key=${K}`).role, null);
});

test('parseFragment: empty, partial and bad input', () => {
	assert.deepEqual(parseFragment(''), { grid: null, key: null, role: null, name: null, conf: '', jit: true, screen: true, rawKeys: false, direct: true, ok: false, errors: [] });
	assert.deepEqual(parseFragment('#conf=selftest%3D1'), { grid: null, key: null, role: null, name: null, conf: 'selftest=1', jit: true, screen: true, rawKeys: false, direct: true, ok: false, errors: [] });
	/* jit=0 turns the JIT off; anything else leaves it on */
	assert.equal(parseFragment(`#grid=${G}&key=${K}&jit=0`).jit, false);
	assert.equal(parseFragment('#jit=off').jit, false);
	assert.equal(parseFragment('#jit=1').jit, true);
	/* screen=0 keeps a terminal a text console */
	assert.equal(parseFragment(`#grid=${G}&key=${K}&screen=0`).screen, false);
	assert.equal(parseFragment('#screen=1').screen, true);
	/* keys=raw: every key a scancode */
	assert.equal(parseFragment(`#grid=${G}&key=${K}&keys=raw`).rawKeys, true);
	assert.equal(parseFragment('#keys=text').rawKeys, false);
	/* direct=0: a page with a hub sends every frame through it */
	assert.equal(parseFragment(`#grid=${G}&key=${K}&direct=0`).direct, false);
	assert.equal(parseFragment('#direct=1').direct, true);
	const bad = parseFragment('#grid=short&key=bad!key&role=root&name=a%20b&x=1');
	assert.equal(bad.ok, false);
	assert.deepEqual(bad.errors, ['grid', 'key', 'role', 'name']);
	assert.equal(parseFragment('#grid=%E0%A4%A&key=x').grid, null);	/* malformed escape: no throw */
	/* first occurrence wins */
	assert.equal(parseFragment(`#role=term&role=first`).role, 'term');
	/* multi-line conf; junk lines dropped */
	assert.equal(parseFragment('#conf=' + encodeURIComponent('a=1\n\n# c\nnot a line\n*b=2 3\nc=\x01')).conf, 'a=1\n*b=2 3');
});

test('toFragment round-trips through parseFragment', () => {
	const p = { grid: G, key: K, role: 'first', name: 'fs', conf: 'selftest=1\n*debug=1' };
	const s = toFragment(p);
	assert.ok(!s.includes('\n'));
	const f = parseFragment('#' + s);
	assert.deepEqual({ grid: f.grid, key: f.key, role: f.role, name: f.name, conf: f.conf }, p);
	assert.equal(toFragment({ grid: G, key: null, conf: '' }), `grid=${G}`);
	assert.equal(toFragment({ grid: G, jit: true }), `grid=${G}`);
	assert.equal(toFragment({ grid: G, jit: false }), `grid=${G}&jit=0`);
	assert.equal(parseFragment('#' + toFragment({ ...p, jit: false })).jit, false);
	assert.equal(toFragment({ grid: G, screen: false }), `grid=${G}&screen=0`);
	assert.equal(toFragment({ grid: G, screen: true }), `grid=${G}`);
	assert.equal(toFragment({ grid: G, rawKeys: true }), `grid=${G}&keys=raw`);
	assert.equal(parseFragment('#' + toFragment({ ...p, rawKeys: true })).rawKeys, true);
	assert.equal(toFragment({ grid: G, direct: false }), `grid=${G}&direct=0`);
	assert.equal(toFragment({ grid: G, direct: true }), `grid=${G}`);
	assert.equal(parseFragment('#' + toFragment({ ...p, direct: false })).direct, false);
});

test('joinUrl: hub and static layouts; key only after #', () => {
	const u = joinUrl('http://10.0.0.5:8080', { grid: G, key: K, role: 'cpu' });
	assert.equal(u, `http://10.0.0.5:8080/join#grid=${G}&key=${K}&role=cpu`);
	const url = new URL(u);
	assert.ok(!url.pathname.includes(K) && !url.search.includes(K));
	assert.equal(joinUrl('https://example.org/9tab/web/', { grid: G, key: K, role: 'term' }, 'join.html'),
		`https://example.org/9tab/web/join.html#grid=${G}&key=${K}&role=term`);
	assert.equal(joinUrl('http://h:1/', { grid: G, key: K, role: 'term' }), `http://h:1/join#grid=${G}&key=${K}&role=term`);
	assert.throws(() => joinUrl('http://h', { grid: G, key: K, role: 'first' }), TypeError);
	assert.throws(() => joinUrl('http://h', { grid: 'x', key: K, role: 'cpu' }), TypeError);
	assert.throws(() => joinUrl('http://h', { grid: G, key: '', role: 'cpu' }), TypeError);
	const f = parseFragment(new URL(u).hash);
	assert.equal(f.ok, true);
	assert.equal(f.role, 'cpu');
});

test('joinUrl: screen=0 only on a terminal link', () => {
	const term = new URL(joinUrl('http://h:1', { grid: G, key: K, role: 'term', screen: false }));
	assert.equal(term.pathname, '/join');
	assert.equal(term.search, '');
	assert.ok(term.hash.endsWith('&role=term&screen=0'), 'console terminal link ends in role=term&screen=0');
	assert.ok(!term.pathname.includes(K) && !term.search.includes(K));
	for (const screen of [true, undefined]) {
		const u = joinUrl('http://h:1', { grid: G, key: K, role: 'term', screen });
		assert.ok(!u.includes('screen='), 'a terminal with a screen says nothing about it');
	}
	for (const screen of [false, true, undefined]) {
		const u = joinUrl('http://h:1', { grid: G, key: K, role: 'cpu', screen });
		assert.ok(!u.includes('screen='), 'a cpu link never carries screen=');
		assert.ok(u.endsWith('&role=cpu'));
	}
});

test('JOIN_KINDS: three kinds, each a join role, round trip through the fragment', () => {
	assert.deepEqual(JOIN_KINDS.map((k) => k.id), ['term', 'console', 'cpu']);
	assert.equal(new Set(JOIN_KINDS.map((k) => k.label)).size, JOIN_KINDS.length);
	assert.ok(Object.isFrozen(JOIN_KINDS) && JOIN_KINDS.every((k) => Object.isFrozen(k)));
	const want = { term: { role: 'term', screen: true }, console: { role: 'term', screen: false }, cpu: { role: 'cpu', screen: false } };
	for (const k of JOIN_KINDS) {
		assert.ok(JOIN_ROLES.includes(k.role), `${k.id}: a join role`);
		assert.ok(typeof k.label === 'string' && k.label && typeof k.about === 'string' && k.about, `${k.id}: label and about`);
		const f = parseFragment(new URL(joinUrl('http://h:1', { grid: G, key: K, role: k.role, screen: k.screen })).hash);
		assert.equal(f.ok, true, `${k.id}: fragment ok`);
		assert.deepEqual(f.errors, []);
		assert.equal(f.role, want[k.id].role, `${k.id}: role`);
		assert.equal(wantsScreen({ role: /** @type {string} */ (f.role), screen: f.screen }), want[k.id].screen, `${k.id}: wantsScreen`);
	}
	const consoleKind = JOIN_KINDS.find((k) => k.id === 'console');
	const f = parseFragment(new URL(joinUrl('http://h:1', { grid: G, key: K, role: consoleKind.role, screen: consoleKind.screen })).hash);
	assert.equal(f.screen, false);
	/* the join page rewrites its fragment with a name: screen=0 survives */
	const again = parseFragment(toFragment({ grid: f.grid, key: f.key, role: f.role, name: 'term-0001', conf: f.conf, jit: f.jit, screen: f.screen, rawKeys: f.rawKeys, direct: f.direct }));
	assert.equal(again.screen, false);
	assert.equal(again.role, 'term');
	assert.equal(again.name, 'term-0001');
});

test('defaultName', () => {
	assert.equal(defaultName('first'), 'fs');
	assert.equal(defaultName('cpu', () => new Uint8Array([0x1a, 0x2b])), 'cpu-1a2b');
	assert.equal(defaultName('term', () => new Uint8Array([0, 255])), 'term-00ff');
	assert.match(defaultName('term'), /^term-[0-9a-f]{4}$/);
	assert.match(defaultName('cpu'), /^cpu-[0-9a-f]{4}$/);
});

test('describeDevice and deviceSummary', () => {
	const iphone = describeDevice({
		navigator: { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 27_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.0 Mobile/15E148 Safari/604.1', hardwareConcurrency: 6, maxTouchPoints: 5 },
		screen: { width: 390, height: 844 },
	});
	assert.deepEqual(iphone, { platform: 'iOS', browser: 'Safari 27', mobile: true, cores: 6, touch: true, screen: '390x844' });
	assert.equal(deviceSummary(iphone), 'Safari 27 · iOS · 6 cores · touch · 390×844');

	const edge = describeDevice({
		navigator: { userAgent: 'x', hardwareConcurrency: 16, maxTouchPoints: 0,
			userAgentData: { platform: 'Windows', mobile: false, brands: [{ brand: 'Not.A/Brand', version: '99' }, { brand: 'Chromium', version: '140' }, { brand: 'Microsoft Edge', version: '140' }] } },
		screen: { width: 2560, height: 1440 },
	});
	assert.deepEqual(edge, { platform: 'Windows', browser: 'Edge 140', mobile: false, cores: 16, touch: false, screen: '2560x1440' });

	const ff = describeDevice({ navigator: { userAgent: 'Mozilla/5.0 (X11; Linux x86_64; rv:153.0) Gecko/20100101 Firefox/153.0', hardwareConcurrency: 8 } });
	assert.equal(ff.browser, 'Firefox 153');
	assert.equal(ff.platform, 'Linux');
	assert.equal(ff.screen, '');

	const android = describeDevice({ navigator: { userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36' } });
	assert.equal(android.platform, 'Android');
	assert.equal(android.browser, 'Chrome 140');
	assert.equal(android.mobile, true);

	const nothing = describeDevice({});
	assert.deepEqual(nothing, { platform: '', browser: '', mobile: false, cores: 0, touch: false, screen: '' });
	assert.equal(deviceSummary(nothing), '');
	assert.equal(deviceSummary(null), '');
	assert.equal(deviceSummary({ ip: '10.9.0.10', platform: 'Node' }), '10.9.0.10 · Node');
	assert.equal(deviceSummary({ ip: 'not an address' }), '');
	assert.ok(JSON.stringify(iphone).length < 1024);

	/* this Node process */
	const me = describeDevice();
	assert.equal(typeof me.cores, 'number');
});

test('nodeConf', () => {
	assert.equal(nodeConf({ role: 'first', name: 'fs', grid: G, key: K }),
		`console=0\nsysname=fs\nservice=cpu\nuser=glenda\nnobootprompt=host\nnvram=#Z/nvram\ngrid=${G}\ngridrole=first\ngridkey=${K}\n`);
	assert.match(nodeConf({ role: 'cpu', name: 'c', grid: G, key: K }), /^nobootprompt=tls\nnvram=#Z\/nvram\nbootretry=3\nnora6=1$/m);
	assert.match(nodeConf({ role: 'term', name: 't', grid: G, key: K }), /^service=terminal\nuser=glenda\nnobootprompt=tls\n/m);
	assert.match(nodeConf({ role: 'cpu', name: 'cpu-1a2b', grid: G, key: K }), /^service=cpu$/m);
	const t = nodeConf({ role: 'term', name: 'term-1', grid: G, key: K, conf: 'selftest=1\nbad line\n*debug=1' });
	assert.match(t, /^service=terminal$/m);
	assert.match(t, /^gridrole=term$/m);
	assert.ok(t.endsWith('gridkey=' + K + '\nselftest=1\n*debug=1\n'));
	assert.throws(() => nodeConf({ role: 'root', name: 'x', grid: G, key: K }), TypeError);
	assert.throws(() => nodeConf({ role: 'cpu', name: 'a\nb=1', grid: G, key: K }), TypeError);
	assert.throws(() => nodeConf({ role: 'cpu', name: 'x', grid: 'g', key: K }), TypeError);
	assert.throws(() => nodeConf({ role: 'cpu', name: 'x', grid: G, key: 'k' }), TypeError);
	assert.equal(cleanConf('a=b\r\nc=d'), 'a=b\nc=d');
	/* a terminal with a screen: kbdfs on the keyboard, not the uart */
	assert.match(nodeConf({ role: 'term', name: 't', grid: G, key: K }), /^console=0$/m);
	assert.doesNotMatch(nodeConf({ role: 'term', name: 't', grid: G, key: K, screen: true }), /^console=/m);
	assert.throws(() => nodeConf({ role: 'cpu', name: 'c', grid: G, key: K, screen: true }), TypeError);
	assert.equal(wantsScreen({ role: 'term' }), true);
	assert.equal(wantsScreen({ role: 'term', screen: false }), false);
	assert.equal(wantsScreen({ role: 'cpu' }), false);
	assert.equal(wantsScreen({ role: 'first' }), false);
});
