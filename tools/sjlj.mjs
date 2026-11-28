// SPDX-License-Identifier: MIT
// Locals across waserror(): the kernel build's treatment of functions
// that call setjmp (tools/build.mjs; AGENTS.md "Dialect").
//
// waserror() is setjmp.  Plan 9 C keeps locals in memory, and 9front code
// assigns locals after waserror() and reads them in the handler or after
// it; clang -O2 keeps such a local in SSA form, so the handler, which LLVM
// sees as reached only from setjmp's return, reads the value the local had
// when setjmp was called.  The build compiles a kernel C file in two
// steps: clang's unoptimised IR (-O2 -Xclang -disable-llvm-passes, where
// every local and parameter is an alloca or a byval/sret pointer), then
// this transform, then clang -O2 on the IR.  In each function that calls
// a returns_twice function, every such object that could be changed after
// a setjmp call and then observed after a longjmp is *escaped*: its
// address goes to an empty asm statement with a memory clobber at the top
// of the function, so LLVM must assume every later call can read and write
// it.  The object then stays in memory, and every store to it that a call
// (the only place a longjmp can start) may follow is kept; the handler's
// loads read memory.  The rest of the function stays optimised.
//
// An object is escaped (narrowed, mode "escape") when its address is used
// for anything but a plain load or store (directly or through a chain of
// getelementptrs): passed to a call, stored, compared, converted, ...; or
// when one of its stores is reachable from a setjmp call in the CFG, a
// call is reachable from that store, and one of its loads is reachable
// from where a longjmp lands (the non-zero branch of "if(setjmp(...))",
// or anywhere after the setjmp call when its result is used otherwise).
// A longjmp starts only inside a call (the kernel is never preempted), so
// a store with no call after it, or an object never read after a landing,
// cannot show a stale value.  Anything the analysis does not know
// makes the function fall back to optnone (the blunt treatment), with the
// reason in the stats.  Escaped objects lose their lifetime markers, so no
// two of them share a stack slot (Plan 9 compilers never share one).
//
// Modes: "escape" (default), "all" (escape every alloca and byval/sret
// parameter of setjmp functions), "optnone" (every setjmp function is
// compiled unoptimised: optnone noinline), "none" (unchanged).

export const MODES = ["escape", "all", "optnone", "none"];

/** The mode from the environment: SJLJFIX, or NOSJLJFIX=1 for "none". */
export function sjljMode(env = process.env) {
	if (env.NOSJLJFIX) return "none";
	const m = env.SJLJFIX || "escape";
	if (!MODES.includes(m)) throw new Error(`SJLJFIX=${m}: want one of ${MODES.join(", ")}`);
	return m;
}

const NAME = String.raw`%(?:[-a-zA-Z$._0-9]+|"[^"]*")`;
const NAMEG = new RegExp(NAME, "g");
const GLOBAL = String.raw`@(?:[-a-zA-Z$._0-9]+|"[^"]*")`;
const LABEL = /^([-a-zA-Z$._0-9]+|"[^"]*"):/;
/** Setjmp-like functions known by name, besides any returns_twice one. */
const SETJMPS = new Set(["@setjmp", "@_setjmp", "@sigsetjmp", "@__sigsetjmp", "@savectx", "@vfork", "@getcontext", "@llvm.eh.sjlj.setjmp"]);
/** Parameter attributes that let LLVM reason about memory a setjmp function must keep: stripped. */
const STRIP = /\s(?:noalias|dead_on_unwind|writable)\b/g;

const CALLOPS = new Set(["call", "invoke", "callbr"]);
/** Instructions the analysis does not model: the function falls back. */
const UNMODELLED = new Set(["indirectbr", "callbr", "invoke", "resume", "catchswitch", "catchret", "cleanupret", "catchpad", "cleanuppad", "landingpad"]);

/** the opcode of an instruction line ("call" for tail/musttail/notail call) */
function opcode(l) {
	const m = l.match(new RegExp(String.raw`^\s*(?:${NAME}\s*=\s*)?(?:(?:tail|musttail|notail)\s+)?([a-z_]+)`));
	return m ? m[1] : "";
}

/**
 * @typedef {{ name: string, how: "escape"|"optnone", escaped?: string[], byaddr?: number, objects?: number, allocas?: number, why?: string }} FuncStat
 */

/**
 * Apply the treatment to clang's unoptimised IR text.
 * @param {string} ir
 * @param {string} mode one of MODES
 * @returns {{ ir: string, funcs: FuncStat[] }}
 */
export function sjljTransform(ir, mode = "escape") {
	if (mode === "none") return { ir, funcs: [] };
	const lines = ir.split(/\r?\n/);
	// returns_twice: attribute groups, then the functions declared with one
	const rtgroups = new Set();
	for (const l of lines) {
		const m = l.match(/^attributes (#\d+) = \{(.*)\}/);
		if (m && /\breturns_twice\b/.test(m[2])) rtgroups.add(m[1]);
	}
	const rtfuncs = new Set(SETJMPS);
	for (const l of lines) {
		const m = l.match(new RegExp(String.raw`^(?:declare|define)\b[^@]*(${GLOBAL})\(`));
		if (!m) continue;
		const tail = l.slice(l.lastIndexOf(")"));
		if (/\breturns_twice\b/.test(tail) || [...tail.matchAll(/#\d+/g)].some((g) => rtgroups.has(g[0]))) rtfuncs.add(m[1]);
	}
	/** @param {string} l */
	const issetjmp = (l) => {
		if (!CALLOPS.has(opcode(l))) return false;
		const c = l.match(new RegExp(String.raw`\b(?:call|invoke|callbr)\b[^@%]*?(${GLOBAL})\s*\(`));
		if (c && rtfuncs.has(c[1])) return true;
		if (/\breturns_twice\b/.test(l)) return true;
		const tail = l.slice(l.lastIndexOf(")"));
		return [...tail.matchAll(/#\d+/g)].some((g) => rtgroups.has(g[0]));
	};
	/** @type {FuncStat[]} */
	const funcs = [];
	const out = [];
	for (let i = 0; i < lines.length; i++) {
		const l = lines[i];
		if (!l.startsWith("define ") || !l.trimEnd().endsWith("{")) { out.push(l); continue; }
		let j = i + 1;
		while (j < lines.length && lines[j] !== "}") j++;
		if (j >= lines.length) throw new Error(`sjlj: unterminated function at IR line ${i + 1}`);
		const body = lines.slice(i + 1, j);
		const name = (l.match(new RegExp(GLOBAL)) || ["?"])[0].slice(1);
		if (!body.some(issetjmp)) { out.push(l, ...body); i = j - 1; continue; }
		const r = treat(l, body, mode, issetjmp);
		funcs.push({ name, ...r.stat });
		out.push(r.define, ...r.body);
		i = j - 1;
	}
	return { ir: out.join("\n"), funcs };
}

/** optnone noinline in a define line, before its attribute groups and metadata */
function optnone(define) {
	const close = closeParen(define);
	return define.slice(0, close + 1) + " noinline optnone" + define.slice(close + 1);
}

/** index of the ")" closing the parameter list of a define line */
function closeParen(define) {
	const open = define.indexOf("(", define.search(new RegExp(GLOBAL)));
	let depth = 0;
	for (let k = open; k < define.length; k++) {
		if (define[k] === "(") depth++;
		else if (define[k] === ")" && --depth === 0) return k;
	}
	throw new Error(`sjlj: no parameter list in ${define}`);
}

/**
 * One function that calls setjmp.
 * @param {string} define @param {string[]} body @param {string} mode @param {(l: string) => boolean} issetjmp
 */
function treat(define, body, mode, issetjmp) {
	const fallback = (why) => ({ define: optnone(define), body, stat: { how: /** @type {const} */ ("optnone"), why } });
	if (mode === "optnone") return fallback("SJLJFIX=optnone");
	if (/\boptnone\b/.test(define)) return { define, body, stat: { how: "optnone", why: "optnone in the source" } };
	const close = closeParen(define);
	const params = define.slice(define.indexOf("(", define.search(new RegExp(GLOBAL))) + 1, close);
	if (/\b(?:inalloca|preallocated)\b/.test(params)) return fallback("inalloca/preallocated parameter");

	// blocks: the entry block, then one per label line
	/** @type {{ label: string, lines: number[], succ: Set<string> }[]} */
	const blocks = [{ label: "", lines: [], succ: new Set() }];
	for (let k = 0; k < body.length; k++) {
		const t = body[k];
		const m = t.match(LABEL);
		if (m) { blocks.push({ label: "%" + m[1], lines: [], succ: new Set() }); continue; }
		const s = t.trim();
		if (s === "" || s.startsWith(";") || s.startsWith("#dbg_")) continue;
		blocks[blocks.length - 1].lines.push(k);
	}
	const unknown = [];
	for (const b of blocks) {
		for (const k of b.lines) {
			const t = body[k];
			if (UNMODELLED.has(opcode(t)) || /\bblockaddress\s*\(/.test(t))
				unknown.push(t.trim().split(/\s+/).slice(0, 3).join(" "));
			for (const m of t.matchAll(new RegExp(String.raw`\blabel (${NAME})`, "g"))) b.succ.add(m[1]);
		}
	}
	if (unknown.length) return fallback(`control flow the analysis does not model: ${unknown[0]}`);
	const byLabel = new Map(blocks.map((b, n) => [b.label, n]));
	for (const b of blocks) for (const s of b.succ) if (!byLabel.has(s)) return fallback(`branch to unknown block ${s}`);
	// reach[n]: blocks reachable from block n by one or more edges
	const reach = blocks.map((b) => {
		const seen = new Set();
		const work = [...b.succ].map((s) => byLabel.get(s));
		while (work.length) {
			const n = work.pop();
			if (seen.has(n)) continue;
			seen.add(n);
			for (const s of blocks[n].succ) work.push(byLabel.get(s));
		}
		return seen;
	});
	/** position of each body line: [block, index in block] */
	const pos = new Map();
	blocks.forEach((b, n) => b.lines.forEach((k, idx) => pos.set(k, [n, idx])));
	// a call that may longjmp: every call but to an intrinsic
	const iscall = (t) => CALLOPS.has(opcode(t)) && !/\bcall\b[^@%(]*@llvm\./.test(t);
	const setjmps = [], calls = [];
	for (const [k] of pos) {
		if (issetjmp(body[k])) setjmps.push(pos.get(k));
		if (iscall(body[k])) calls.push(pos.get(k));
	}
	/** whether p2 can execute after p1 */
	const after = ([b1, i1], [b2, i2]) => (b1 === b2 && i2 > i1) || reach[b1].has(b2);

	// the objects: allocas (all in the entry block, constant size) and byval/sret parameters
	/** @type {{ name: string, line: number }[]} */
	const objs = [];
	for (let k = 0; k < body.length; k++) {
		const m = body[k].match(new RegExp(String.raw`^\s*(${NAME}) = alloca\b(.*)$`));
		if (!m) continue;
		if (pos.get(k)?.[0] !== 0) return fallback(`alloca outside the entry block: ${m[1]}`);
		if (new RegExp(String.raw`,\s*i\d+\s+${NAME}`).test(m[2])) return fallback(`alloca of variable size: ${m[1]}`);
		objs.push({ name: m[1], line: k });
	}
	const nallocas = objs.length;
	for (const p of params.split(/,(?![^(]*\))/)) {
		const m = p.match(new RegExp(String.raw`\b(?:byval|sret)\b.*?(${NAME})\s*$`));
		if (m) objs.push({ name: m[1], line: -1 });
	}
	// every use of every value name, by line
	const uses = new Map();
	for (let k = 0; k < body.length; k++) {
		if (!pos.has(k)) continue;
		for (const m of body[k].matchAll(NAMEG)) {
			if (!uses.has(m[0])) uses.set(m[0], []);
			const u = uses.get(m[0]);
			if (u[u.length - 1] !== k) u.push(k);
		}
	}
	/*
	 * Where a longjmp can go: setjmp returns non-zero, so when its result
	 * only feeds "if(setjmp(...))" (icmp ne/eq 0, br) the then-successor
	 * and what it reaches; otherwise everything after the setjmp call.
	 */
	const defOf = (k) => body[k].match(new RegExp(String.raw`^\s*(${NAME})\s*=`))?.[1];
	const usesOf = (v) => (uses.get(v) || []).filter((k) => defOf(k) !== v);
	const landings = [];
	for (const [n, b] of blocks.entries())
		for (const k of b.lines) {
			if (!issetjmp(body[k])) continue;
			const r = defOf(k);
			const u = r ? usesOf(r) : [];
			const c = u.length === 1 && pos.get(u[0])[0] === n ? body[u[0]].match(new RegExp(String.raw`^\s*(${NAME}) = icmp (ne|eq) i\d+ (${NAME}), 0\s*(?:,|$)`)) : null;
			const cu = c && c[3] === r ? usesOf(c[1]) : [];
			const br = cu.length === 1 && pos.get(cu[0])[0] === n ? body[cu[0]].match(new RegExp(String.raw`^\s*br i1 (${NAME}), label (${NAME}), label (${NAME})\s*(?:,|$)`)) : null;
			if (br && br[1] === c[1]) landings.push({ block: byLabel.get(c[2] === "ne" ? br[2] : br[3]) });
			else landings.push({ at: pos.get(k) });
		}
	/** whether p can execute after a longjmp to a setjmp of this function */
	const afterjmp = (p) => landings.some((l) => l.at ? after(l.at, p) : p[0] === l.block || reach[l.block].has(p[0]));
	const LOAD = new RegExp(String.raw`^\s*${NAME} = load (?:atomic )?(?:volatile )?[^,]+, ptr (${NAME})(?:,|\s*$)`);
	const STORE = new RegExp(String.raw`^\s*store (?:atomic )?(?:volatile )?(.*), ptr (${NAME})(?:,|\s*$)`);
	const GEP = new RegExp(String.raw`^\s*(${NAME}) = getelementptr (?:inbounds |nuw |nusw |inrange\(\S+\) )*[^,]+, ptr (${NAME})(?:,|\s*$)`);
	const LIFETIME = /\bcall\b[^@]*@llvm\.lifetime\.(?:start|end)\b/;
	const MEMINTR = /\bcall\b[^@]*@llvm\.(?:memcpy|memmove|memset)(?:\.inline)?\.[\w.]*\(/;
	const count = (t, v) => [...t.matchAll(NAMEG)].filter((m) => m[0] === v).length;

	const escaped = [];
	let byaddr = 0;
	const dropLines = new Set();
	for (const o of objs) {
		let esc = mode === "all" ? "all" : null;
		const writes = [], reads = [];
		const lifetimes = [];
		/* the object and the pointers derived from it, each with the line that defines it */
		const work = [[o.name, o.line]], seen = new Set();
		while (work.length && !esc) {
			const [v, def] = work.pop();
			if (seen.has(v)) continue;
			seen.add(v);
			for (const k of uses.get(v) || []) {
				if (k === def) continue;
				const t = body[k];
				let m;
				if (LIFETIME.test(t)) { lifetimes.push(k); continue; }
				if ((m = t.match(LOAD)) && m[1] === v && count(t, v) === 1) { reads.push(pos.get(k)); continue; }
				if ((m = t.match(STORE)) && m[2] === v && count(t, v) === 1) { writes.push(pos.get(k)); continue; }
				if ((m = t.match(GEP)) && m[2] === v && count(t, v) === 1) { work.push([m[1], k]); continue; }
				if (MEMINTR.test(t)) { writes.push(pos.get(k)); reads.push(pos.get(k)); continue; }
				esc = `address used: ${t.trim().slice(0, 60)}`;
				break;
			}
		}
		if (!esc && writes.some((w) => setjmps.some((s) => after(s, w)) && calls.some((c) => after(w, c))) && reads.some(afterjmp))
			esc = "stored after setjmp, read after a longjmp";
		if (!esc) continue;
		escaped.push(o.name);
		if (esc.startsWith("address")) byaddr++;
		if (esc !== "all") for (const k of lifetimes) dropLines.add(k);
		else for (const k of uses.get(o.name) || []) if (LIFETIME.test(body[k])) dropLines.add(k);
	}
	// the escape: after the entry block's last alloca (or at its top)
	let at = -1;
	for (const o of objs) if (o.line > at) at = o.line;
	if (at < 0) at = blocks[0].lines.length ? blocks[0].lines[0] - 1 : -1;
	if (blocks[0].lines.some((k) => k < at && (iscall(body[k]) || issetjmp(body[k]))))
		return fallback("a call before the last alloca");
	const asm = [];
	for (let c = 0; c < escaped.length; c += 16) {
		const part = escaped.slice(c, c + 16);
		asm.push(`  call void asm sideeffect "", "${part.map(() => "r").join(",")},~{memory}"(${part.map((n) => `ptr ${n}`).join(", ")})`);
	}
	const nbody = [];
	if (at < 0) nbody.push(...asm);
	body.forEach((t, k) => {
		if (!dropLines.has(k)) nbody.push(t);
		if (k === at) nbody.push(...asm);
	});
	const ndefine = define.slice(0, define.indexOf("(", define.search(new RegExp(GLOBAL))) + 1) + params.replace(STRIP, "") + define.slice(close);
	return {
		define: ndefine, body: nbody,
		stat: { how: /** @type {const} */ ("escape"), escaped, byaddr, objects: objs.length, allocas: nallocas },
	};
}

/** occurrences of waserror( in C text, not counting comments */
export function countWaserror(t) {
	return (t.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "").match(/\bwaserror\(/g) || []).length;
}

/**
 * The source rule (AGENTS.md "Dialect"): every waserror( is inside a
 * function body that starts with "{" and ends with "}" in column 0.
 * @param {string} text C source @param {string} name for the message
 */
export function checkWaserror(text, name) {
	const total = countWaserror(text);
	if (total === 0) return;
	const lines = text.split("\n");
	let found = 0;
	for (let i = 0; i < lines.length; i++) {
		if (lines[i] !== "{") continue;
		let j = i + 1;
		while (j < lines.length && lines[j] !== "}") j++;
		if (j >= lines.length) throw new Error(`${name}:${i + 1}: unterminated function body`);
		found += countWaserror(lines.slice(i, j + 1).join("\n"));
		i = j;
	}
	if (found !== total) throw new Error(`${name}: ${total - found} waserror( outside a function body`);
}
