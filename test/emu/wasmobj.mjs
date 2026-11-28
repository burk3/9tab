// SPDX-License-Identifier: MIT
// Minimal reader of wasm relocatable objects and modules for
// test/emu.test.mjs: imports, the linking section's symbol table (name,
// kind, binding, defined or not) and the target_features section.

const KINDS = ["function", "data", "global", "section", "tag", "table"];

/** @param {Uint8Array} b */
export function readWasm(b) {
  let p = 8;
  const u = () => {
    let r = 0, s = 1, x;
    do { x = b[p++]; r += (x & 127) * s; s *= 128; } while (x & 128);
    return r;
  };
  const str = () => { const n = u(); const s = new TextDecoder().decode(b.subarray(p, p + n)); p += n; return s; };
  const limits = () => { const f = b[p++]; u(); if (f & 1) u(); return f; };
  /** @type {{module: string, name: string, kind: string}[]} */
  const imports = [];
  /** @type {{name: string, kind: string, weak: boolean, local: boolean, hidden: boolean, undefined: boolean}[]} */
  const symbols = [];
  /** @type {string[]} */
  const features = [];
  const nimp = { function: 0, global: 0, tag: 0, table: 0 };
  const impNames = { function: [], global: [], tag: [], table: [] };
  while (p < b.length) {
    const id = b[p++];
    const len = u();
    const end = p + len;
    if (id === 2) {
      const n = u();
      for (let i = 0; i < n; i++) {
        const module = str(), name = str(), k = b[p++];
        const kind = ["function", "table", "memory", "global", "tag"][k];
        if (k === 0) u();
        else if (k === 1) { p++; limits(); }
        else if (k === 2) limits();
        else if (k === 3) p += 2;
        else if (k === 4) { p++; u(); }
        if (kind in nimp) { impNames[kind].push(name); nimp[kind]++; }
        imports.push({ module, name, kind });
      }
    } else if (id === 0) {
      const name = str();
      if (name === "linking") {
        u(); // version
        while (p < end) {
          const sub = b[p++], sl = u(), se = p + sl;
          if (sub === 8) {
            const n = u();
            for (let i = 0; i < n; i++) {
              const kind = KINDS[b[p++]], flags = u();
              const undef = (flags & 0x10) !== 0;
              let sname = "";
              if (kind === "data") { sname = str(); if (!undef) { u(); u(); u(); } }
              else if (kind === "section") u();
              else {
                const idx = u();
                if (!undef || flags & 0x40) sname = str();
                else sname = impNames[kind]?.[idx] ?? "";
              }
              symbols.push({ name: sname, kind, weak: (flags & 1) !== 0, local: (flags & 2) !== 0, hidden: (flags & 4) !== 0, undefined: undef });
            }
          }
          p = se;
        }
      } else if (name === "target_features") {
        const n = u();
        for (let i = 0; i < n; i++) { const pre = String.fromCharCode(b[p++]); features.push(pre + str()); }
      }
    }
    p = end;
  }
  return { imports, symbols, features };
}
