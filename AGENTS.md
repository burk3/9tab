# 9tab

9tab is 9front built the unkernel way: the real 9front kernel compiled to
one WebAssembly module, with user space emulated. Unmodified 9front arm64
binaries run on kwemu (unkernel's aarch64 CPU, Zig), linked into the kernel.
Each browser tab (or Node process/worker) is one Plan 9 node; nodes share a
virtual ethernet and form a grid (auth/fs server, cpu servers, terminals)
using 9front's own IP stack, 9P, factotum and rcpu.

`reference/` (gitignored, read-only, never edit) holds the two upstreams:
`reference/9front` (a copy of 9front's source tree, no binaries; 9front's
repository is `gits://git.9front.org/plan9front/9front`, and the copy
records no revision) and `reference/unkernel`
(<https://github.com/pithings/unkernel>, at the commit `emu/CHANGES.md`
names; read its `AGENTS.md`, `.agents/kernel.md`, `.agents/kwemu.md`,
`include/kw_emu.h` before touching the emulator boundary).

This file is the contract between everyone working here. If you change
something it states, change the statement in the same piece of work.

## Layout

| Path | What |
| --- | --- |
| `sys/` | Forked 9front sources that we build, at their 9front paths (`sys/src/9/port`, `sys/src/9/ip`, `sys/src/libc`, `sys/include`, ...). Copy a file from `reference/9front` only when the build needs it, then edit in place. |
| `sys/src/9/wasm/` | The new architecture (the analogue of `sys/src/9/arm64`): `main.c`, `mmu.c`, `trap.c`, `clock.c`, device glue, `mem.h`, `dat.h`, `fns.h`, kernel config. |
| `wasm/include/` | `u.h`, `ureg.h` for building the kernel with clang (objtype `wasm`). |
| `wasm/rt/` | The clang/wasm runtime the kernel links: SjLj support (`__wasm_setjmp`/`__wasm_longjmp`, the `__c_longjmp` tag), `__stack_pointer` access and `proc_entry` (`stack.S`), compiler-rt bits. |
| `emu/` | kwemu, copied from `reference/unkernel` (`src/`, `include/kw_emu.h`, a trimmed `build.zig`). Keep changes minimal and listed in `emu/CHANGES.md`. |
| `host/` | The JavaScript runtime: plain ESM `.mjs`, no build step, no dependencies, runs unchanged in Node and browsers. |
| `web/` | The browser page(s). Static files, no bundler. |
| `server/` | The hub server (static site + per-grid ethernet switch over WebSocket). Node `.mjs`, no dependencies. `server/switch.mjs`: one grid's switch without sockets (frames, MAC ownership, the control protocol, the limits), shared by `server/hub.mjs` and the Cloudflare hub. |
| `cf/` | Cloudflare configuration and code (see "Hosting on Cloudflare"): `cf/hub/` the public hub (`worker.mjs`, the Durable Object `grid.mjs`, `wrangler.jsonc`), `cf/site/wrangler.jsonc` the public site. Plain ESM, no dependencies. |
| `tools/` | Build and image tools, Node `.mjs` scripts. |
| `root/` | The root image overlay: files 9tab adds to or replaces in the seed, at their root paths (see "Building and running"). |
| `test/` | Tests, `node --test`. `test/guest/`: arm64 test programs (C), their binaries in `bin/` (built in the 9front VM by `test/guest/build.mjs`, with each one's output on real 9front as `bin/NAME.9front`). |
| `site/` | The public site, `https://9tab.us/`: static HTML and one stylesheet, no scripts, no external requests (`index.html`, `play.html`: what to do with a grid, the demos and stock things to try, `faq.html`, `404.html`, `style.css`), uploaded to Cloudflare as the directory is. |
| `README.md`, `LICENSE`, `LICENSES/` | What the repository's visitor reads first; which parts are under which licence and the licence texts. |
| `vendor/` | Gitignored: downloaded toolchains, the 9front arm64 userland seed, anything fetched. |
| `build/` | Gitignored: all build outputs (the kernels `build/9tab.wasm` and `build/9tab-jit.wasm`, memory32, served and booted, lowered from the linker's wasm64 `build/9tab64.wasm` and `build/9tab64-jit.wasm`, the base root image `build/root.tar.gz` and `build/root.tar`, its manifest `build/root.files.txt` and the contents it names, `build/rootfiles/<2 hex>/<hash>`, `build/seedfs/`: files extracted from the seed by `tools/seedget.mjs`, `build/cf/hub/`: the Cloudflare hub's static assets, staged by `tools/mkcf.mjs`). |

## Architecture decisions (fixed; do not relitigate, raise problems instead)

1. **Target**: `wasm64-freestanding` (memory64): 9front kernel C (compiled
   with `zig cc`) + `libkwemu` (Zig), linked into one wasm64 module
   (`build/9tab64.wasm`), which Binaryen's `wasm-opt` then lowers to a
   32-bit memory and table (`build/9tab.wasm`). The lowered module is the
   one served to every browser and booted everywhere, so engines without
   memory64 run it; pointers stay `i64` in its code, and every address is
   wrapped to `i32`, which is exact because RAM stays below 4 GiB. The
   wasm64 module stays bootable, for comparison. Host imports and exports
   use only `i32`/`f64` values (pointers cross the boundary as `u32`),
   never `i64`, so JS needs no BigInt.
2. **Type model**: Plan 9's, not clang's LP64: `long`/`ulong` are 32 bits,
   `vlong` 64, `uintptr` and pointers 64 (the same as 9front arm64, so
   kernel/user shared layouts such as `Tos`, `Ureg`, `Dir` encodings match).
   `wasm/include/u.h` arranges this (drawterm-style `#define long int` after
   the `vlong` typedefs, or equivalent).
3. **Dialect**: fix Plan 9 C for clang in the forked source, not with a
   patched compiler. `-fms-extensions` gives anonymous typedef'd struct
   members; implicit outer-to-embedded pointer conversions get explicit
   member access. **Indirect calls must match signatures exactly** (a
   mismatch traps in wasm at run time): build with
   `-Werror=incompatible-function-pointer-types -Werror=cast-function-type-strict`
   (or stronger) and fix every site rather than casting.
4. **Errors**: `waserror()/nexterror()/error()` are setjmp/longjmp on wasm
   exception handling (LLVM wasm SjLj). They never cross a kernel stack.
5. **Kernel stacks**: every Proc (and the boot/scheduler context) runs on
   its own JSPI stack. All switching goes through one suspending import;
   new stacks start through one promising export. The linear-memory shadow
   stack pointer is saved/restored per Proc. One CPU, no kernel preemption;
   `splhi/spllo` only track a flag.
6. **User mode**: a Proc in user mode sits in a loop on its own kernel
   stack calling `kw_run()`; `KW_EV_SYSCALL` -> `dosyscall`, `KW_EV_FAULT`
   -> `fault()`, budget/interrupt -> clock and device polling, maybe
   `sched()`. User ABI is 9front arm64's, bit for bit (syscall number in
   R0, arguments on the stack, `Ureg`, notes, `Tos`, a.out header, `UTZERO`,
   `USTKTOP`).
7. **MMU**: `mmu.c` keeps per-Proc page tables in kwemu's format (Sv48
   layout, see `kw_emu.h`); `putmmu`/`flushmmu`/`mmuswitch` drive
   `kw_set_pgd`/`kw_flush_tlb_*`. Kernel virtual = physical = linear address
   (`KZERO` 0). The first 64 KiB of linear memory are never used.
8. **User memory from the kernel**: the kernel can never dereference a user
   address. All access goes through software copy routines that walk the
   Proc's segments and fault pages in (`copyin`/`copyout`-style, built on
   the `fixfault`+`kmap` pattern of `procctlmemio`). System calls bounce:
   strings and buffers are copied into kernel memory before the portable
   code sees them, and results copied out after. No kernel code may keep a
   translated user pointer across a sleep.
9. **Time and interrupts**: the host owns the clock. Devices raise
   interrupts by setting bits in one `u32` word in linear memory (kwemu
   polls it); the kernel dispatches them at slice ends and in idle. Idle is
   a suspending import with a timeout.
10. **Root file system**: served by the host over 9P2000 through a kernel
    channel device, from an in-memory tree loaded from a root image whose
    manifest lists the rest of the system's files, fetched over plain
    HTTP from the site on first use (see "Root files on first use"). The
    kernel's own `#/` carries only what is needed to mount it. A grid's
    first node keeps its tree: the host saves the tree's difference from
    the image in a state store and applies it on top of the image at the
    next load (see "Persistent root").
11. **Network**: a virtual ethernet device per node; the host forwards
    raw frames through an *ether port* (`send(frame)`, `onframe`, `mac`,
    `close()`), and the kernel never knows which transport is behind it.
    Two transports implement the port: `BroadcastChannel` (tabs and
    workers of one browser, no server at all) and a WebSocket to the hub
    server's learning switch (any device that can open the page); a
    page with a hub behind it composes them into one *hybrid* port
    (frames between nodes of the same browser over `BroadcastChannel`,
    the rest over the WebSocket, the hub the authority on who is in the
    grid; `host/ether.mjs`). The grid
    runs 9front's real IP stack and protocols on top; addresses come from
    9front's own DHCP server on the grid's first node, not from the host.
12. **Userland**: unmodified 9front arm64 binaries, taken from an official
    9front release (the seed in `vendor/`), later rebuildable inside 9tab.

## Grid and join

"Open a page, become a node", the Plan 9 way: the cluster is in the tabs.
`host/node.mjs` (`runNode`) runs one node, as a tab's worker and the CLI
(`node host/cli.mjs --hub URL --grid ID --key K --role R`, a first node
`[--state DIR]`) do.

- **Transport** (`web/app.mjs`): a page with a hub behind it runs the
  hybrid port (`host/ether.mjs`): every node keeps its WebSocket and its
  hello on the hub, whose peers list is the grid view, the source of
  `/lib/ndb/grid` and what `host/follow.mjs` follows; the port's state
  is the WebSocket's. Its `BroadcastChannel` side (`9tab.ether.<grid>`,
  presence on `9tab.grid.<grid>`) knows the other nodes of this browser
  by their presence: a MAC is *local* from its first announce until its
  bye or expiry. A unicast frame to a local MAC goes over
  `BroadcastChannel` only, one to a MAC in the hub's list through the hub
  only, any other (and broadcast, multicast) both ways; the hub's copy of
  a local node's broadcast or multicast frame is dropped, and unicast
  from the hub is always delivered (a local sender used the hub only
  because it did not know this node as local), so nothing is lost for
  stale knowledge but frames to a node that is gone or frozen, for at
  most the presence expiry (15 s), and only a unicast frame to a MAC
  neither side knows yet comes twice. The page fragment `direct=0`
  sends every frame through the hub (WebSocket only). A page with no hub:
  `BroadcastChannel` only. The CLI: WebSocket only (Node's
  `BroadcastChannel` reaches only its own process). A hub page and a
  no-hub page of one origin and grid share the channel names on
  purpose: a tab that did not find the hub still reaches the nodes of
  its browser, and they it. The grid view's transport line says which
  of the three a node runs and how many nodes of this browser it reaches
  directly; its counters split the frames by path (direct, hub, both).

- **Kernel**: a node runs user code with kwemu's JIT
  (`build/9tab-jit.wasm`) unless the page fragment says `jit=0` or the
  CLI `--no-jit`. Both kernels are the lowered, memory32 modules, the same
  for every browser. `chooseKernel` (`host/node.mjs`) first checks that the
  environment can run the JIT (`jitUnusable` in `host/jit.mjs`:
  synchronous compile and instantiate of a small module that imports a
  32-bit memory and table of another module's, as the JIT's modules
  import the lowered kernel's; for a wasm64 kernel, loaded with the CLI's
  `-w`, it checks again with a 64-bit memory and table), then fetches
  only the kernel it will run; when the JIT cannot run, the JIT kernel
  does not load, or it does not boot, the node runs the interpreter
  kernel (`build/9tab.wasm`) and its console (page note, CLI stderr) gets
  one line saying why. The host learns a module's kind from the module
  itself (`moduleIsMemory64` in `host/jit.mjs`: the linker's
  `target_features` section, from which the lowering drops `memory64`),
  never from its name, and tells the JIT host, so both kinds boot with
  and without the JIT.

- **A grid** has a random id, a join key and one *first node*, the tab
  that created it. Its network is 10.9.0.0/24, authdom `9tab`, user
  `glenda` everywhere. The first node (10.9.0.1) is the only node with a
  root image: it is the file, auth, DHCP and cpu server.
- **Who gets a screen**: in the browser a `term` node gets one (a canvas,
  `web/screen.mjs`; see "Screen" under "Host interface") and boots into
  rio, unless the page fragment says `screen=0` (`wantsScreen` in
  `host/gridconf.mjs`; the join panel's `console terminal` link says
  so); the first node and `cpu` nodes never have one,
  nor does a node under the Node CLI. The page shows the screen, with the
  kernel's uart text as a log behind a toggle; a tap is button 1, a long
  press button 3, and a button brings up a phone's keyboard. Keys
  (`KeyMapper` in `host/screen.mjs`): a key whose event types a character
  (`key` is one character; no Ctrl, Alt or Meta, AltGr aside) goes as that
  character, as text, so the browser's layout, Shift, Caps Lock and dead
  keys decide it; every other key (Enter, Backspace, Tab, Escape, Delete,
  arrows, Home/End/PgUp/PgDn, Insert, function keys, the modifiers,
  Ctrl-letter) goes as a scancode, by `code`, or by `key` or `keyCode`
  when the event has none, after Shift, Ctrl and Alt are put in step with
  the event's `shiftKey`/`ctrlKey`/`altKey`; everything held is released
  when the canvas loses the focus or the page is hidden. The fragment
  `keys=raw` sends every key as its scancode by `code` instead, characters
  too (kbdfs's US layout; programs reading `/dev/kbd` see every key's
  press and release).
  Copy and paste: in the browser every node, with a screen or not, has
  `#Z/snarf` as `/dev/snarf` (see "Host device `#Z`"), so rio's snarf
  and paste (and `cat /dev/snarf`, `echo -n text >/dev/snarf` on a
  console) use the page's clipboard; under the Node CLI there is none.
  The worker holds the snarf text; the page (`web/clip.mjs`, logic
  `ClipSync` in `host/clip.mjs`; details in `web/README.md` "Copy and
  paste") writes the node's new text to the host clipboard at once, and
  reads the host clipboard into the node on focus or a pointer down
  only after the user turned that on with its "Paste from this device"
  control and only while `clipboard-read` is `granted`. The `clipboard`
  toggle's panel (a text box with the node's snarf, Give and Copy) is the
  fallback and the whole path on plain http; the toggle says `text
  waiting` when a write to the host clipboard was refused. The snarf
  text never leaves the page, its worker and its kernel (no hub, URL,
  log or console). A paste onto the canvas or the console's line is
  still typed into the node as text.
- **Boot keys** (`host/gridconf.mjs` `nodeConf`): every node gets
  `console=0 sysname= service= user=glenda` (a node with a screen: no
  `console=0`, so its kbdfs reads the keyboard, not the uart) and `nvram=#Z/nvram`, an nvram
  from the join key (`gridSecrets(key, {authdom:'9tab'}).nvram`;
  factotum -S loads its dp9ik key, on terminals too). The first node:
  `nobootprompt=host service=cpu`. Joiners (`cpu`, `term`):
  `nobootprompt=tls bootretry=3 nora6=1`: DHCP (net.rc), then the root
  from `tcp!$fs!17020` with srvtls, authenticated by dp9ik and encrypted.
- **Files the host writes** into the first node's tree (`host/grid.mjs`):
  `/adm/keys` (`keysFile()`, for auth/keyfs), `/cfg/<first>/cpustart`
  (`ip/dhcpd 10.9.0.100 100`; with `fstcp=1`, also an unauthenticated 9fs
  on tcp564 as none, for `nobootprompt=tcp` debugging) and
  `/lib/ndb/grid`: the first node's static entry (`sys= dom= ether=
  ip=10.9.0.1 role=first`), and a `sys= ip= role=` entry (no `dom=`, no
  `ether=`) for every other node in the peers list that dhcpd has given
  an address: dhcpd sends an entry's `dom=` as the client's host name,
  which ipconfig would put in the node's `/net/ndb` over its own, so
  without it dhcpd names nobody and a joiner's own name is always its
  boot `sysname=`, whatever its entry says and whenever it takes or
  renews its lease. `role=cpu` for a node whose hello says `cpu`, else
  `role=term` (ndb/cs, dhcpd and `ipconfig -N` ignore the attribute; the
  `grid` program shows it). Addresses come
  only from dhcpd's pool: the host reads dhcpd's own lease records
  (`/lib/ndb/dhcp/<ip>`: lease end, client id `id01<mac>`) as dhcpd writes
  them, and falls back to a peer's `device.ip` only for an address no
  record names. So a joiner's hello may come before or after its DHCP;
  dhcpd binds an address to the client id, so a node that reboots (same
  port, same MAC) gets the same one; a node that leaves the peers list is
  dropped; one address is never listed twice, nor one node twice. Names
  (`names()` in `host/grid.mjs`): the first node has its own; any other
  node has its hello's name unless a node earlier in the peers list (by
  `since`) has it, in which case it is listed as `<name>-<last 4 hex of
  its MAC>` and its host prints `9tab: another node of the grid has the
  name N; the grid's ndb calls this node N-xxxx` on its console (and
  `... calls this node N again` when the name is free again). On that
  node itself its own name still means itself (`/net/ndb` comes first in
  cs's database). ndb/cs on every node sees a changed `/lib/ndb/grid` by
  itself (libndb re-opens a database file whose qid changed before each
  search): nobody writes `refresh`. Static configuration is in the overlay: `/lib/ndb/local`
  (the ipnet with fs, auth, authdom; `file=/lib/ndb/grid`),
  `/rc/bin/service/tcp17020` (`tlssrv -a /bin/exportfs -r /root`: the
  root, served to the authenticated user), `cpurc.local`/`termrc.local`
  (timesync from `#r/rtc`, a ramfs `/tmp` on joiners).
- **Services, all stock**: cpurc configures the first node from ndb
  (`ipconfig -N`), finds it is the auth server (ndb `auth=`), runs keyfs
  and authsrv (tcp567) and the listeners; every cpu node serves rcpu
  (tcp17019) and tcp17020; terminals serve neither. ndb/cs on every node resolves the names (the
  shared `/lib/ndb/grid`). All nodes share one writable root (the first
  node's tree, as glenda); `/tmp` is per node.
- **The first node's files persist** (see "Persistent root"): in a tab, in
  this browser's IndexedDB; on the CLI, in `--state <dir>`. Closing or
  reloading the first node's tab, or quitting or killing its CLI, loses
  at most the last second of writes; starting it again on the same state
  (same grid id, key, name and MAC) brings every file back, dhcpd's
  leases included, so joiners boot again onto the same files with the
  same addresses. The files the host writes at every boot (`/adm/keys`,
  `/lib/ndb/grid`, `/cfg/<first>/cpustart`: `hostFiles` in
  `host/grid.mjs`) are not saved: they derive from the key, the name and
  the peers, and are written afresh.
- **Saved grids in a browser** (`web/stateidb.mjs`, `web/app.mjs`):
  starting a grid saves its id, join key, first node's name and MAC in
  this origin's IndexedDB (the key stays in the browser, as the fragment
  does; it is never logged or sent to the hub) and asks for durable
  storage (`navigator.storage.persist()`). The front door lists the saved
  grids (name, id prefix, when last used, saved size) with Resume (boots
  the first node again on the same fragment) and Delete (asks first;
  refused while the grid runs). Opening a first node's URL again resumes
  it too. One first node per grid per browser: the page holds the Web
  Lock `9tab.first.<grid>`, and a second tab says the grid is already
  running instead of booting. The first node's page can export the
  grid's own files (everything in the tree that differs from the image
  and its manifest: `ownFiles` in `host/rootstate.mjs`) as a `.tar.gz`;
  the system's own files are not in it, and nothing unchanged is fetched
  for it.
- **Failure**: a joiner whose key is wrong prints tlsclient's
  `auth_proxy ... bad key` three times, then `bootrc: tls boot failed 3
  times; powering off` and halts. A joiner's host follows the first
  node and its own link (`host/follow.mjs`). When the first node leaves
  the grid while the joiner is connected (it may only be unreachable:
  its own link dropped, its tab was frozen), the joiner's console says
  so (`the first node has left the grid: programs that use the root will
  wait ...`), and its programs that use the root wait; when the joiner's
  hybrid port still reaches the first node directly (its hub link
  dropped, as both of a browser's tabs' do when its network goes, and
  the joiner was back first), it says `the hub server no longer lists the
  first node, but this node still reaches it directly in this browser:
  carrying on ...` instead, and its programs go on. When a first
  node is back with the `boot` the joiner knew, it is the same kernel
  with its connections: `the first node is back: carrying on`, and the
  joiner carries on (a root connection that died meanwhile is found by
  its reset, below). A first node back with another `boot`, or none
  yet, is a new one (a resumed first node is a new kernel): `the first
  node is back: booting again`, and the joiner boots again. When the joiner's own link goes (its
  WebSocket drops; its BroadcastChannel presence finds its worker was
  frozen) its console says `this node has lost its connection to the
  grid: reconnecting` (a hybrid port that still reaches nodes of its
  browser: `this node has lost its connection to the hub server:
  reconnecting; the nodes in this browser are still reached directly`,
  and frames to them keep flowing), and `this node is connected to the grid again`
  once it is back; meanwhile it says nothing about the first node, and
  it does not reboot: 9front's TCP keeps the root connection through
  a short outage (the first node's side, accepted by aux/listen, has
  keepalive on and gives up after 3 unanswered probes 2 minutes apart:
  6 to 8 minutes of silence; one with data in flight also after its
  longest backoff, 9 minutes). Back on the grid, a first node
  missing from the view is gone, as above. The joiner boots again onto
  the root, after a line saying why, when the root it booted from is
  dead: the first node's hello has a `boot` other than the one the
  joiner knew (`the first node has booted again: this node's root is
  gone; booting again`: a new kernel has no connections from before),
  or the root connection (the latest one to the first node's tcp17020
  that it accepted, not ended by a FIN) is reset by either end, seen
  in the joiner's frames (`the first node has dropped this node's
  connection to the root: booting again`); that reset comes when the
  joiner next sends on the connection (its next use of the root, or an
  interrupt of a program still waiting on it). A kernel reboot boots
  again on the same tree, nvram and port.
- **Joining** is opening the join URL, which the grid page's QR code
  encodes: `<origin>/join#grid=<id>&key=<secret>&role=<cpu|term>`
  (`&screen=0`: a terminal without a screen; `&keys=raw`: every key a
  scancode; `&direct=0`: every frame through the hub). The join panel
  offers three kinds (`JOIN_KINDS` in `host/gridconf.mjs`, each with a
  line saying what it is): `terminal` (the default, `role=term`),
  `console terminal` (`role=term&screen=0`) and `cpu server`
  (`role=cpu`); `joinUrl` adds `screen=0` only to a terminal's link.
  A console terminal is a terminal everywhere else (its hello, its
  `/lib/ndb/grid` entry).
  Everything after `#` stays in the browser; the key leaves the node only
  as dp9ik inside 9front's protocols.
- **The hub server** is deliberately dumb: it serves the static site
  (`web/`, `host/`, `build/`) and runs one learning ethernet switch per
  grid id over WebSocket. It holds no cluster state beyond who is
  connected. There are two, with the same URLs and wire protocol, so the
  page, the worker and `host/cli.mjs --hub` do not know which is behind
  them: `server/hub.mjs` (Node, no dependencies; development and LAN
  use) and the public one on Cloudflare (`cf/hub/`, see "Hosting on
  Cloudflare"). Both switch through `server/switch.mjs`. With no hub
  server (the site on any static host), grids still work between tabs
  of one browser over `BroadcastChannel`.
- **Serving files** (the Node hub; the Cloudflare hub's are under
  "Hosting on Cloudflare"): every file is `Cache-Control: no-cache` (each use
  revalidates, so a rebuilt kernel is fetched at once) with an `ETag`
  (size and mtime) and `Last-Modified`; `If-None-Match` and
  `If-Modified-Since` give 304. Compressible types (`COMPRESSIBLE` in
  `server/hub.mjs`: wasm, JS, HTML, CSS, SVG, JSON, text, plain `.tar`)
  go brotli where `Accept-Encoding` allows, else gzip, else as they are
  (`Vary: Accept-Encoding`, each encoding its own ETag,
  `X-Decoded-Length` the unencoded size for download progress); `.gz`,
  images and the like go as they are. Each file version is compressed
  once and kept in memory: a file of 256 KiB or more gets a fast brotli
  pass (quality 5) at once and the best one (11) in the background, one
  best pass at a time, and the CLI hub prepares all of `build/`, `web/`
  and `host/` at start-up (every file's gzip and fast pass before any
  best pass). The brotli window is 22 bits up to 4 MiB, then the
  file's size, at most 24 (`brWindow`). The passes run on zlib's thread
  pool, so the event loop (the switch) never waits for them; a file's
  bytes are held only while a pass uses them. The encodings kept are
  bounded (`maxCache`, 256 MiB): beyond it the least recently used
  files' are dropped and made again when asked for. A Range request gets
  a range of the unencoded file. The root's contents
  (`build/rootfiles/`, `CONTENT_PREFIX`) are compressible whatever their
  names (a fast brotli pass first for all but those under 16 KiB), are
  never prepared at start-up, and are `Cache-Control: public,
  max-age=31536000, immutable` (a name is its content's hash), 304s
  included. Chrome and Firefox offer brotli only to
  secure origins (https, localhost), so a phone on `http://<lan-ip>`
  gets gzip.
  The node worker hands the kernel's own fetch Response to
  `WebAssembly.compileStreaming` (progress is counted on a clone) and
  starts the kernel and root image downloads before `host/node.mjs`
  loads. The first node's root image is `build/root.tar` or
  `build/root.tar.gz`, whichever is cheaper (`fetchRootImage` in
  `host/rootfetch.mjs`): it asks for both with HEAD at once and
  downloads the tar only when it comes encoded with a known length at
  most 0.9 of the `.gz`'s (`chooseRoot`), else the `.gz`; outside a
  secure context (no brotli offered) it downloads the `.gz` without
  asking. So a static host without the tar, or serving it as it is,
  costs two HEADs and the `.gz`, and a phone on `http://<lan-ip>` makes
  the one request it always made. Both images are the same tar, so the
  tree, and the persistent state over it, does not depend on which one
  was loaded. Progress (`progress`, `what` `kernel` or `root`) counts
  decoded bytes against `X-Decoded-Length`, else an unencoded
  `Content-Length`. The image's manifest, `build/root.files.txt`, is
  fetched at the same time as the image (`fetchManifest`), and the
  files it lists one by one on first use (see "Root files on first
  use").
- **Hub protocol** (`GET /ether/<grid>`, WebSocket): a binary message is
  one ethernet frame (14..1514 bytes), switched by destination MAC, flooded
  when unknown, broadcast or multicast, never echoed to its sender. A text
  message is JSON control: the node sends `{"t":"hello","mac","name","role","device":{...},"boot"}`
  after connecting and whenever those change (`boot`: a random id its
  host draws for each kernel boot, `host/node.mjs`); the hub sends every node
  `{"t":"peers","peers":[{id,mac,name,role,device,boot,since}]}` on every change.
  Keepalive: the node sends `{"t":"ping"}` (exactly that text) every 10 s
  and the hub answers `{"t":"pong"}`; a node that hears nothing from the
  hub for 30 s takes its socket for dead and connects again
  (`host/ether.mjs`, `PINGMS`, `DEADMS`). The Node hub also pings every
  5 s (RFC 6455) and drops a socket that misses 15 s; the Cloudflare hub
  drops one it has not heard from for 40 s (below). Limits, in
  `server/switch.mjs`: frames 14..1514 bytes (others dropped), a
  WebSocket message at most 64 KiB (else close 1009), a control message
  at most 4096 characters (else ignored), hello fields name 64, role 16,
  boot 32 characters and device a JSON object of at most 1024, 8 MACs a
  socket, grid ids `GRID_RE` (`[A-Za-z0-9_-]{1,64}`, else HTTP 400), at
  most 64 sockets a grid on the Node hub (32 on Cloudflare) and 32 from
  one address across grids on the Node hub. A connection the hub
  refuses is accepted and closed at once with a code from
  `server/switch.mjs` `CLOSE` and a reason: 4001 the grid is full, 4002
  too many from this address, 4003 another site's page (Cloudflare),
  4004 silent too long (Cloudflare); the port calls `onrefused` and the
  page's console and the CLI's stderr say `the hub server refused this
  node: <reason>` (once per reason); the port retries with its backoff.
  `GET /api/grid/<grid>` returns the same peers list as JSON. `/join/`
  redirects to `/join`.
- **Node pages** behave like good tabs: screen wake lock while visible,
  rejoin with backoff when the socket drops or the page becomes visible
  again, a `bye` on `pagehide` (on BroadcastChannel, alone or hybrid,
  the page posts the presence `bye` itself). Every node page shows its own console and the shared grid view
  (who is here, role, address, device), fed by the peers list (hub) or a
  presence channel (`BroadcastChannel`); a node's address is learnt from
  its own frames (`host/ipwatch.mjs`) and published as `device.ip`. A
  presence port whose own timer ran more than its expiry late (its
  worker was frozen) forgets nobody for that: it is `connecting`, hears
  the others again for one announce interval, then drops only those it
  did not hear. The console shows the host's lines and notes in the
  order they happened; a reboot the host makes is explained by its
  console line, a kernel's own reboot by the note `the kernel rebooted;
  booting again`.

## Host interface

Wasm import module name: `9tab`. Owned by `host/kernel.mjs` (the core
runtime: instantiate, JSPI, clock, console, IRQ word). Each import and
export is listed here with its exact signature once it exists.

Imports (module `9tab`; all pointers `u32`, `ptr,len` name bytes in kernel memory):

| Import | Suspending | Signature | Does |
| --- | --- | --- | --- |
| `host_log` | no | `(ptr, len)` | Console/kernel-print bytes (the uart TX path and early `print`). |
| `host_panic` | no | `(ptr, len)` | Fatal message; host records it and the instance stops at its next suspension. |
| `host_exit` | no | `(code)` | Halt/reboot request (0 halt, 2 reboot); `exited` resolves with reason `"halt"` or `"reboot"`. After it the kernel parks in `host_idle`. `exit()` (`/dev/reboot`, `reboot`, `fshalt -r`) is a reboot, as a 9front machine resets; `power off` on `#Z/pmctl` (`fshalt`, via `scram`) is a halt. |
| `host_now` | no | `() -> f64` | Monotonic time in nanoseconds since boot (integer-valued f64). |
| `host_wallclock` | no | `() -> f64` | Unix time in nanoseconds: the boot wall clock (`todset`) and `#r/rtc`. |
| `host_random` | no | `(ptr, len)` | Cryptographically random bytes. |
| `host_cons_read` | no | `(ptr, len) -> i32` | Take up to `len` pending console input bytes; 0 if none. |
| `host_idle` | **yes** | `(timeout_ms: f64)` | Park until the IRQ word is non-zero or the timeout passes (`<0`: no timeout). |
| `host_yield` | **yes** | `() -> i32` | Called at every slice end: when the host's event loop has had no turn for `TURNMS`, give it one (one host task) and return 1; else return 0 at once, without suspending. |
| `host_switch` | **yes** | `(from: i32, to: i32)` | Suspend stack `from`, resume stack `to`; an unstarted `to` is entered through `proc_entry`. |
| `host_stack_free` | no | `(id: i32)` | Stack `id` will never run again; the host forgets it. |
| `host_conf` | no | `(ptr, len) -> i32` | Copy the boot configuration (plan9.ini-style `key=value\n` text) into the buffer; returns its full length. |
| `host_9p_open` | no | `() -> i32` | New connection to the host's 9P server (`fs.connection()` of `boot({ fs })`); returns its id (>= 0), or -1 when the host has no file server. |
| `host_9p_write` | no | `(conn, ptr, len) -> i32` | Hand one complete T-message (copied once) to `conn`'s `request`. A reply returned at once is queued before this returns; a promised reply is queued when it settles, then IRQ bit 1 is raised; `null` queues nothing. Returns 0, or -1 for a closed or unknown `conn`. |
| `host_9p_read` | no | `(conn, ptr, len) -> i32` | Move the oldest queued R-message into the buffer and return its length; 0 when none is queued; -1 for a closed or unknown `conn`. A reply longer than `len` is handed out in successive reads (`len` bytes each, then the rest), never merged with the next one. |
| `host_9p_close` | no | `(conn)` | Drop the connection; replies still to come for it are discarded. |
| `host_nvram_size` | no | `() -> i32` | Length of the nvram blob (`boot({ nvram: Uint8Array })`), or -1 when the host supplied none. |
| `host_nvram_read` | no | `(off: f64, ptr, len) -> i32` | Copy up to `len` bytes of the blob from offset `off` into the buffer; returns the count (0 at or past the end), -1 without a blob. |
| `host_nvram_write` | no | `(off: f64, ptr, len) -> i32` | Copy up to `len` bytes from the buffer into the blob at `off` (never past its end; the blob does not grow); returns the count, -1 without a blob. The host's `Uint8Array` is changed in place. |
| `host_snarf_size` | no | `() -> i32` | Length in bytes of the host's snarf text as UTF-8 now (`boot({ snarf })`), or -1 when the host supplied no snarf. |
| `host_snarf_read` | no | `(off: f64, ptr, len) -> i32` | Copy up to `len` bytes of the snarf text (UTF-8) from offset `off` into the buffer; returns the count (0 at or past the end), -1 without a snarf. A read at offset 0 takes a new snapshot of the host's text (`snarf.get()`), and reads at other offsets copy from the latest snapshot, so one pass over the file from 0 is consistent. |
| `host_snarf_write` | no | `(ptr, len) -> i32` | The buffer's `len` bytes are the new snarf text, whole (UTF-8; the host decodes it, a bad sequence becomes U+FFFD, and calls `snarf.set(text)`); returns 0, -1 without a snarf. |

Exports:

| Export | Promising | Signature | Does |
| --- | --- | --- | --- |
| `memory` | | | Linear memory (declared by the module, fixed size chosen at link time unless stated otherwise). |
| `kmain` | yes | `()` | Boot. Runs on stack id 0. Never returns in normal operation. |
| `proc_entry` | yes | `(id: i32)` | First entry of a new kernel stack. |
| `hostirq` | | `() -> u32` | Address of the IRQ word (constant). |

IRQ bits: 0 console input. Later devices take the next free bit and add a row here.
IRQ bit 1: host 9P, a promised reply was queued on some connection (`#Z` wakes its readers).
IRQ bit 2: ethernet, received frames are queued (below).
IRQ bit 3: screen input, mouse events, scancodes or text are queued (below).

Host device `#Z` (`sys/src/9/wasm/devhost9p.c`, decision 10):
`#Z/9p`: each open is a new connection (`host_9p_open`), a write
is exactly one well-framed T-message, a read returns one R-message
(sleeping, interruptibly, until one is queued), close drops the
connection. It is a 9P transport for `devmnt` like a pipe to a server.
`#Z/nvram` (only when the host supplied a blob, mode 0660, the host
owner's): reads and writes at any offset within the blob
(`host_nvram_*`); boot with `nvram=#Z/nvram` and `factotum -S` takes the
machine key from it. `#Z/pmctl` (write-only, the host owner's): `power off`
halts (`host_exit(0)`); the root image's `cpurc.local`/`termrc.local` bind
`#Z` after `/dev`, so stock `scram` (run by `fshalt`) finds `/dev/pmctl`.
`#Z/snarf` (only when the host supplied a snarf, `boot({ snarf })`: a
`SnarfLike` `{ get() -> string, set(text) }`; mode 0666, the host owner's)
is the host's clipboard as `/dev/snarf`, as drawterm gives one: stock rio
finds it there at start, writes its snarf buffer to it on its button-2
snarf and cut, reads it back before every paste, and serves no
`/dev/snarf` of its own, so a program in a window reads and writes
`#Z/snarf` itself. A read at an offset returns the host's text (UTF-8) from
that offset (`host_snarf_read`; a read at 0 takes the host's snapshot);
its length in a stat is the text's now. What is written between an open
for writing and its close is gathered in the kernel, at the offsets
written, at most `Snarfmax` (1 MiB; a write past it fails with `read or
write too large`, and that open then changes nothing), and handed to the
host as one text at the close (`host_snarf_write`); an open for writing
with no write changes nothing. Nothing sleeps: the host's text is always
there, so `#Z/snarf` has no IRQ bit.

Ethernet (`#l0`, `sys/src/9/wasm/etherwasm.c`; host side `boot({ ether })`
in `host/kernel.mjs`, where `ether` is any ether port). IRQ bit 2: received
frames are queued. The host queue holds at most 8192 frames (`ETHERQ`; one
TCP window of 9front's 8 MB is about 5800 frames); beyond that it drops and
counts (`stats.ether`).

| Import | Suspending | Signature | Does |
| --- | --- | --- | --- |
| `host_ether_mac` | no | `(ptr) -> i32` | Copy the port's 6-byte MAC address to `ptr`; 1, or 0 when the host has no ether port (the kernel then has no `#l0`). |
| `host_ether_send` | no | `(ptr, len)` | Send one frame (14..1514 bytes, no FCS) to the port. |
| `host_ether_recv` | no | `(ptr, max) -> i32` | Take the oldest queued received frame into the buffer (cut to `max` bytes); returns its length, 0 when the queue is empty. |

Screen (only when the host supplies one: `boot({ screen })` in
`host/kernel.mjs`, a `ScreenLike` `{ width, height, flush(x, y, w, h, rgba),
cursor?(c) }`; as `#l0` without an ether port, without a screen the kernel
has no framebuffer, `conf.monitor` is 0 and `#i`, `#m` and `#b` do not
attach). `sys/src/9/wasm/screen.c` keeps the framebuffer in kernel memory
(`xalloc`), `XBGR32`: each pixel's bytes are R, G, B, x, a canvas's order,
so the host copies rows and sets alpha to 255. Its size is the host's,
fixed at boot (64..4096 pixels a side). devdraw runs as a soft screen:
every change it makes is reported by rectangle (`flushmemscreen`); the
host merges them and hands the screen the pixels from a macrotask, and
once more as the kernel exits, so a last message stays visible. Kernel
text (`screenputs`, the boot's prints and bootrc's questions) is drawn in
a console window, as on a 9front PC, until the first `attachscreen` (a
client of `#i`, rio); from then on it goes only to the uart, which every
node keeps. There is no software cursor: `setcursor` hands the host the
current `/dev/cursor` image, which the page shows as the canvas's CSS
cursor. Input is pulled: the host queues it, raises IRQ bit 3, and the
interrupt takes mouse events into devmouse (`absmousetrack`, absolute)
and scancodes and text into `#b` (`sys/src/9/wasm/devkbd.c`). `#b/scancode`
gives PS/2 set 1 scancodes, which stock kbdfs reads as on a PC
(`host/screen.mjs` maps `KeyboardEvent.code` to them; `#b/leds` takes
writes and does nothing). `#b/kbdtext` gives the characters (keys that
type one, a phone's keyboard, a paste) as kbd(3) messages, `r` and `R`
(press, release) for each rune; bootrc copies them into kbdfs's `kbdin`
(kbdfs(8)). Scancodes and text are one stream in the order the host got
them: one host queue, one ring in `#b`, from which each reader takes only
a run of its own kind at the head, and only once the reader of the run
before it has come back for more (its run is then in kbdfs's keychan,
where both kinds meet; a reader away for 2 s is not waited for). So a
rune before Return is never overtaken. kbdfs drops a rune when rio is 128
messages behind, so the host paces input: per 10 ms at most 24 scancode
bytes or 8 text bytes (a rune costs kbdfs three messages). A kind nobody
has open is dropped. A mouse move replaces a queued
move with the same buttons; a button change is never merged away.

| Import | Suspending | Signature | Does |
| --- | --- | --- | --- |
| `host_screen_size` | no | `(ptr) -> i32` | Store the screen's width and height (two `u32`) at `ptr`; 1, or 0 when the host has no screen. |
| `host_screen_init` | no | `(ptr, width: i32, height: i32, stride: i32)` | The framebuffer is at `ptr`: `height` rows of `stride` bytes, 4 bytes a pixel (R, G, B, x). Called once, at boot. |
| `host_screen_flush` | no | `(x0: i32, y0: i32, x1: i32, y1: i32)` | The kernel changed the pixels of this rectangle (`max` exclusive). |
| `host_cursor` | no | `(ptr)` | The cursor is now the Plan 9 `Cursor` at `ptr`, 72 bytes: offset x, y (`i32`, the image's top left relative to the hot spot), then `clr` and `set`, 32 bytes each (16x16 bits, two bytes a row, most significant bit leftmost; set bits black, clr bits white). |
| `host_mouse_read` | no | `(ptr) -> i32` | Take the oldest queued mouse event: x, y, buttons (three `i32`; buttons 1, 2, 4 for buttons 1-3, 8 and 16 the wheel); 1, or 0 when none is queued. |
| `host_kbd_read` | no | `(ptr, len) -> i32` | Take up to `len` scancode bytes from the head of the key stream; returns the count, 0 when the head is text, the stream is empty, or until the next pacing step. |
| `host_kbd_text` | no | `(ptr, len) -> i32` | Take up to `len` bytes of text (UTF-8, whole runes only) from the head of the key stream; returns the count, 0 when the head is scancodes, the stream is empty, or until the next pacing step. |

Switches resolve promises, so a kernel that never idles would run on
microtasks alone, and what the host receives meanwhile (frames, 9P
replies, keys) waits for the event loop. The host keeps the time of
the event loop's turns: once `TURNMS` (1 ms, `host/kernel.mjs`) has
passed since the last, the next switch resumes its stack from a host
task, and `host_yield` (called at every slice end) suspends for one.
A host task is cheap and never a timer: `setImmediate` under Node
(after the I/O poll), in a browser a background-priority
`scheduler.postTask` task (it runs once the tasks already waiting, the
frames that came in, have run), else a `MessageChannel` message; a turn
costs about 1 us under Node and 2 to 3 us in a Chromium worker (a JSPI
suspension and resumption with the task), so a busy kernel spends
about 1% of its time in turns. The kernel takes interrupts and timers
on every pass through the scheduler stack (after the stopped Proc is
off `up`) and in idle. User code runs in slices of kwemu's budget
(`sys/src/9/wasm/trap.c`): a slice is the CPU's next `budget`
instructions of user code, whichever processes run them and however
many system calls come between (`kwcpu->budget` carries over), so a
loop of system calls ends slices too; after each slice the budget is
scaled (at most 4 times up or down, 5000 to 8M instructions) so that
a busy slice takes `Slicens` (0.5 ms) of busy time (time idle is not
counted: `slicewake`). Each slice end polls the IRQ word and the clock,
calls `host_yield`, and may reschedule. So a busy node takes what came
in within about 1.5 ms. The host also hands the screen its changed
pixels from a host task, at most every `FLUSHMS` (4 ms; closer flushes
wait on a timer). `boot({ jit: true })` with
`build/9tab-jit.wasm` provides the JIT host below (`createJitHost`).

JIT host (only when the kernel links `build/kwemu-jit.o`; import module
`unkernel`, kwemu's name for it; owned by `host/jit.mjs`, `createJitHost`;
contract in `emu/KERNEL.md`). The module must then also export its
function table as `__indirect_function_table` (`wasm-ld --export-table`),
whose 1024 kwemu stub entries are the JIT's slots; the table never grows.
Exception to the no-`i64` rule: `ptr` and `len` here are wasm64 pointers
and sizes, `i64`, so JS receives BigInt; the lowering leaves them `i64`
at the boundary. The host tells kwemu the kernel's memory kind (caps bit
1, from `moduleIsMemory64`), and kwemu emits modules of that kind: for
the lowered kernel they import a 32-bit `env.memory` and `env.table` and
wrap each address to `i32`; for the wasm64 kernel, 64-bit ones.

| Import | Suspending | Signature | Does |
| --- | --- | --- | --- |
| `kw_host_jit_caps` | no | `() -> i32` | Capability bits, asked by `kw_cpu_init`: 0 JIT available, 1 32-bit memory and table (the lowered kernel), 2 eager (tests only), 3 shared memory, 4 the table is offered to modules as `env.table`, 5 the engine compiles fixed-width SIMD. 0: kwemu only interprets. |
| `kw_host_jit_compile` | no | `(ptr: i64, len: i64, slot: i32, flags: i32) -> i32` | Compile the `len`-byte wasm module at `ptr` (imports `env.memory`, `env.table`, of the kernel's kind; exports `f`), install `f` in table slot `slot`; flags bit 0: call `f(0n,0n,0n,0n)` once first. 0 installed, -1 failed (slot untouched); never throws. |
| `kw_host_jit_free` | no | `(slot: i32)` | Put back the stub the slot held before its first compile. |

Later tables (more devices) are added by the work that introduces them,
in this section, before the code is written.

## Persistent root

`host/rootstate.mjs` (`openState(tree, store, { exclude, onLine })`)
makes a tree loaded from a root image persistent. The saved state is the
difference from the image, one record per path:
`{ path, kind: 'file', mode, uid, gid, muid, mtime, data }` (the whole
content), `{ path, kind: 'dir', mode, uid, gid, muid, mtime, fresh }`
(`fresh`: not the image's directory, so the image's entries under it do
not show through) or `{ path, kind: 'gone' }` (a tombstone). A path with
no record shows the image's current version (a rebuilt image shows
through); a path with one keeps the user's version. Loading applies the
records in path order onto the freshly loaded image, before anything
else writes the tree. The tree's change events mark paths (a directory
rename marks both subtrees); a flush computes each marked path's record
against the image snapshot taken at load (none when it is the image's
again) and commits them as one batch. Write-behind: a change is flushed
at most `FLUSHMS` (1 s) after it, and at once when the kernel halts,
reboots or is stopped (`runNode`, the CLI), when the page is hidden or
closing (worker messages `flush`, `close`). A failing store (unavailable,
full, failing) is not fatal: the node runs on in memory and its console
gets one line, `9tab: the grid's files are not being saved (<why>);
they live in this node's memory only`; flushes are retried every 30 s
and a success says `... being saved again`.

The image includes its manifest's files (below): they are the image's
too. Loading one (on first use) is no change and writes no record, nor
does dropping it again under the budget; a manifest file whose content
and attributes are the image's has no record without being loaded (the
snapshot knows its source). Changing one (its content or its
attributes) saves it whole, so it is loaded for the flush (held while it
is; one that cannot be fetched now stays marked and is retried with the
store's retries); removing one leaves a tombstone. A path without a
record shows the image's current version, so a rebuilt image (a new
hash in its manifest) shows through.

The storage interface, `StateStore`:

| Method | Does |
| --- | --- |
| `load() -> Promise<StateRecord[]>` | Every saved record. |
| `commit({ put, del }) -> Promise<void>` | One atomic batch: records to write (replacing the path's record) and paths whose record goes. All or nothing. |
| `clear() -> Promise<void>` | Forget the state. |

Implementations: `MemoryStore` (`host/rootstate.mjs`, tests);
`DirStore` (`host/statedir.mjs`, Node-only, loaded only by `host/cli.mjs`
and tests: numbered batch files written to `.tmp`, fsynced, renamed, the
directory fsynced; replayed from the newest base batch; compacted into a
new base batch when the batches hold over twice the live data; plus
`meta.json`, the CLI first node's grid, name and MAC); `IdbStore`
(`web/stateidb.mjs`, window and Worker: database `9tab`, stores `grids`
and `files` keyed `[grid, path]`; a commit is one transaction).

## Root files on first use

The root holds the whole system root (the seed with the overlay applied,
then the sources below, `tools/rootsrc.mjs`), but a first node downloads only the base image up
front, `build/root.tar.gz` (or `build/root.tar`, above): every directory,
every file of the overlay `root/`, and the files `tools/root.proto`
chooses: what a boot to a prompt opens on a first node, a `cpu` joiner
and a `term` joiner with a screen into rio (measured by `node
tools/rootuse.mjs`: it boots the three on a root whose files are all
fetched on first use and lists what they open; with `--proto
tools/root.proto` the list is empty, and `test/rootboot.test.mjs`
checks that the three boots fetch nothing), plus what must work when the
site is unreachable after boot (rc and the ordinary shell tools, the
network and auth programs, the listeners and their services, rcpu, rio's
pieces). Every other file is in the manifest beside the image,
`build/root.files.txt` (`host/rootfiles.mjs`): a line `9tab root files
1`, then per file `<hash> <length> <mode> <mtime> <uid> <gid> <path>`
(mode octal, path the rest of the line), sorted by path; `hash` is the
first 24 hex digits of the content's SHA-256 and the content is
`build/rootfiles/<hash[0:2]>/<hash>`, once per distinct content.
`tools/mkseedroot.mjs` writes all three, the contents incrementally (one
already there with its length is not written again); the base image
with its manifest is exactly the tree `--full` gives
(`test/rootfiles.test.mjs` compares them path by path).

A manifest file is a lazy file of the tree (`host/rootfs.mjs`, `refetch`:
its length and attributes are there at once, so stat and directory reads
load nothing; `addManifest` in `host/rootimage.mjs`) whose source, on
first open or read, is `siteFiles` (`host/rootfetch.mjs`) in the page:
it fetches the content by its hash from the site (relative to the
manifest), checks its length, and its SHA-256 where `crypto.subtle`
exists (not outside a secure context, e.g. `http://<lan-ip>`: length
only), and fails when nothing comes for `IDLEMS` (30 s). Files with one
content share a request. A failure is the opening program's error
(`cannot fetch it from the site: <why>`), the file stays lazy so the
next access tries again, and the console gets one line the first time,
`9tab: cannot fetch <path> from the site (<why>)`, and one when a fetch
works again, `9tab: files are fetched from the site again`. A site with
no manifest (an older build, a bare static host) boots on the base
image with one line: `9tab: the site has no list of the root's other
files (build/root.files.txt); only the base system is here, the rest of
the 9front system is not available`. The CLI and the tests read the
contents from `build/rootfiles/` beside the image instead
(`host/rootdisk.mjs`, Node only: `diskFiles`, `loadRootImageFile`;
`host/cli.mjs --root` and a `--hub` first node find the manifest beside
the image by themselves), with the same checks.

The root carries the sources of the overlay's own programs, so they
are edited and rebuilt in the grid with the compilers the seed has:
`SOURCES` in `tools/rootsrc.mjs` lists them as paths of this
repository's `sys/`, each at the same path in the root (`_aux` is
`aux`): `/sys/src/cmd/mandel`, `/sys/src/cmd/grid`,
`/sys/src/cmd/aux/kbdfs`, and what their mkfiles include that the seed
lacks, the forks `/sys/src/cmd/mkone` and `/sys/src/mkfile.proto`. They
are manifest files (new files 0664 and directories 0775, their parent's
owner and group, the seed's newest mtime), not in the base image but for
their directories. Each program has one recipe, its mkfile: in the grid,
`cd /sys/src/cmd/mandel; mk install` installs over `/arm64/bin/mandel`;
`tools/mkarm64.mjs` runs the same `mk` in the 9front VM, in the
sources bound at those paths with the forks bound over the VM's, so a
build in the grid from unchanged sources gives the checked-in binary
byte for byte (the linker's symbol table records the source's
directory). `#/boot`'s `boot` (`sys/src/9/boot/boot.c`) belongs to the
kernel image and is not in the root. `test/rootsrc.test.mjs` checks that
every source `sys/src/9/boot/BINARIES` lists for an overlay binary is
in the root with its hash, and that the three builds give those binaries.

Fetched contents live in the tab, within a budget: `LAZY_BUDGET`
(64 MiB, `host/rootfs.mjs`) of loaded manifest contents; beyond it the
least recently used that no fid has open (`Node.opens`; a connection
that closes clunks its fids) go back to lazy, to be fetched again (the
browser's HTTP cache has them). A manifest file that is written,
truncated or replaced is the grid's own from then on and is never
dropped.

## Hosting on Cloudflare

The public hub is `https://grid.9tab.us/` (Worker `9tab-hub`,
`cf/hub/wrangler.jsonc`), the public site `https://9tab.us/` (Worker
`9tab-site`, assets only, `cf/site/wrangler.jsonc`: `site/` as it is,
`not_found_handling: 404-page`). Neither config holds an account id.

- **Static assets.** `node tools/mkcf.mjs` stages the hub's tree in
  `build/cf/hub/` as the URLs are: `web/*` at `/`, `host/` at `/host/`,
  and of `build/` the two kernels, `root.tar.gz`, `root.files.txt` and
  `rootfiles/` (copies, incremental by size and mtime; files no source
  has any more are removed; it prints the count and size and refuses a
  file over 25 MiB or more than 100,000 files). `root.tar` is left out
  (`--tar` stages it): Cloudflare does not compress `application/x-tar`,
  so `chooseRoot` would take the `.gz` anyway, and without the tar its
  HEAD is a 404 and the `.gz` is taken. A generated `_headers` gives
  every asset COOP/COEP/CORP and `nosniff` (as the Node hub),
  `build/rootfiles/*` `Cache-Control: public, max-age=31536000,
  immutable`, and the kernels and the root image `X-Decoded-Length`
  (Cloudflare sends `application/wasm` brotli or gzip without a length,
  so this is what the page's download progress counts against).
  Assets are served without running the Worker, `Cache-Control:
  public, max-age=0, must-revalidate` with an `ETag` (the Node hub's
  `no-cache` in effect), `/join` from `join.html` and `/join/` and
  `/join.html` redirected to `/join` (`html_handling:
  auto-trailing-slash`). Cloudflare ignores Range on assets; nothing in
  `host/` or `web/` sends one. A path no asset has goes to the Worker,
  which answers 404. Cloudflare compresses a response (brotli or gzip,
  as `Accept-Encoding` allows) only when its content type is on its
  list, and `build/rootfiles/` contents have no extension, so wrangler
  gives them no type: `_headers` gives `build/rootfiles/*` `Content-Type:
  text/plain` (`CONTENT_TYPE` in `tools/mkcf.mjs`; no charset), the
  inert type on that list (`application/octet-stream` is not on it),
  so they go compressed (216 MiB in all, 84 MiB as brotli). The page reads them only as bytes, checked by
  decoded length and hash; the Node hub sends them as
  `application/octet-stream`, compressed by itself.
- **The Worker** (`cf/hub/worker.mjs`) runs only for `/ether/*` and
  `/api/*` (`run_worker_first`). It checks the grid id, answers a plain
  GET of `/ether/<grid>` with 426, refuses an upgrade whose `Origin` is
  neither the hub's own origin nor absent (the Node CLI sends none) with
  close code 4003, and hands the request to the grid's Durable Object
  (`GRIDS.idFromName(<grid>)`, class `GridHub`, SQLite-backed).
- **The Durable Object** (`cf/hub/grid.mjs`) is one grid's
  `server/switch.mjs` over the WebSocket Hibernation API
  (`ctx.acceptWebSocket`). Each socket's attachment is its port's record
  (`Switch#record`: id, join time, address, hello fields, owned MACs;
  under 2 KiB, the limit is 16 KiB), written at join and on every change;
  the constructor rebuilds the switch from `getWebSockets()` and the
  attachments (`Switch#restore`) after any eviction, telling nobody. No
  timers or pending promises, so an idle grid hibernates; the runtime
  answers `{"t":"ping"}` itself (`setWebSocketAutoResponse`) without
  waking it.
- **Liveness.** A closed tab or an ended process closes its socket and
  leaves the peers list at once (`webSocketClose`). A node that
  vanishes without closing stops pinging: each wake of the object (a
  message, at most every 5 s; a close; an API request; the alarm) drops
  the ports with no ping answered and no message for 40 s (close 4004),
  and while the grid has a port an alarm wakes it every 20 s. So a
  vanished node stays in the list at most 60 s; the cost is three alarm
  invocations a minute per grid with nodes, a few milliseconds each. An
  empty grid sets no alarm and costs nothing.

```sh
node tools/mkcf.mjs                                            # stage build/cf/hub/ (after build.mjs and mkseedroot.mjs)
WRANGLER_SEND_METRICS=false npx wrangler@4.169.1 dev --config cf/hub/wrangler.jsonc --port 8890 --local   # the hub, locally
WRANGLER_SEND_METRICS=false npx wrangler@4.169.1 deploy --config cf/hub/wrangler.jsonc    # the hub (--dry-run to check)
WRANGLER_SEND_METRICS=false npx wrangler@4.169.1 deploy --config cf/site/wrangler.jsonc   # the site
```

`WRANGLER_SEND_METRICS=false` keeps wrangler from sending usage
telemetry; in PowerShell set it with `$env:WRANGLER_SEND_METRICS =
'false'` first. Wrangler's local state goes to `.wrangler/` (ignored).

## Building and running

```sh
node tools/getbinaryen.mjs      # once: Binaryen (wasm-opt), the pinned release for this platform -> vendor/binaryen
node tools/build.mjs            # everything that is stale -> build/9tab64.wasm, build/9tab64-jit.wasm (linked), lowered to build/9tab.wasm, build/9tab-jit.wasm
node host/cli.mjs [--jit]       # boot it under Node (Ctrl-] quits); --hub mode: JIT unless --no-jit; -w build/9tab64-jit.wasm: the wasm64 module
node tools/mkseedroot.mjs       # base root image from the seed (tools/root.proto) -> build/root.tar.gz and the same tar plain, build/root.tar (for the hub to compress), the manifest of the rest build/root.files.txt and its contents build/rootfiles/; --full: everything in one image, no manifest
node tools/rootuse.mjs          # which files the three kinds of boot open (the base set); --proto tools/root.proto: must be none
node host/cli.mjs --root build/root.tar.gz   # boot the stock way onto that tree and its manifest (behind #Z) [--service cpu] [--key k] [--state dir]
node tools/mkarm64.mjs          # rebuild the checked-in arm64 binaries in the 9front VM (QEMU): #/boot's boot, kbdfs, grid, mandel (the programs by their mkfiles, at their root paths)
node --test test/               # tests
```

`SEED` (environment variable) names the seed tar (default `vendor/seed/9front-arm64.tar`, else the main checkout's), for every tool that reads it. `tools/p9vm.mjs` (the 9front VM) takes its image and kernel from this tree's `vendor/`, else from the main checkout's (`git rev-parse --git-common-dir`), read-only (`snapshot=on`). `ZIG` (environment variable) names the zig binary; default: `vendor/zig/zig`
if it exists, else `zig` on PATH. `WASM_OPT` names Binaryen's `wasm-opt`
(it must have `--table64-lowering`); default: this tree's
`vendor/binaryen`, else the main checkout's, else `wasm-opt` on PATH
(`findWasmOpt` in `tools/getbinaryen.mjs`). `node tools/getbinaryen.mjs
[--dest dir]` downloads Binaryen 133, the release unkernel pins, for
Windows, Linux or macOS (x86_64, arm64) from Binaryen's GitHub releases,
checks it against the SHA-256 pinned in the tool (the release's own
checksum files) and unpacks it, with Node's built-ins only, into a new
directory that becomes `vendor/binaryen`. Without a `wasm-opt` the
build fails with one line saying how to get one, and removes a lowered
module older than its input, so the wasm64 module is never served under
the lowered name. The build's last line gives the lowering's time and
both kinds' sizes. The build must work on Windows (Git Bash
or PowerShell), Linux and macOS: no `make`, no shell-only scripts, no
symlinks, LF line endings everywhere. No path component in the repository (or a tool's output tree) may be a Windows reserved name (CON, PRN, AUX, NUL, COM1-9, LPT1-9, any case, any extension): where a tree mirrors Plan 9 paths (`root/`, `sys/`, `build/seedfs`) such a component is stored with one more leading underscore (`aux` -> `_aux`, `_aux` -> `__aux`), and `tools/hostpath.mjs` maps it back; `test/paths.test.mjs` enforces it.

The kernel configuration is `sys/src/9/wasm/9tab` (9front `mkdevc`
syntax); `tools/build.mjs` generates `build/gen/conf.c`, `errstr.h` and
`systab.h` from it and from the forked sources. Adding a device is one line
under `dev` plus its `devX.c`. Its `bootdir` section lists the files of
`#/boot` (host path or `seed:/path` in the userland seed tar, then the
name; `dir/*`), linked into the kernel image. kwemu is `build/kwemu.o`
(`build/kwemu-jit.o` in `9tab64-jit.wasm`, linked `--export-table`), built
by `tools/build-emu.mjs`, which build.mjs runs. The last step lowers
each linked module (`lower` in `tools/build.mjs`): `wasm-opt -g
--mvp-features`, an `--enable-...` for exactly each feature in the
module's `target_features` (exception handling among them), then
`--memory64-lowering --table64-lowering -O2`; `-g` keeps the name
section, so traps still name their functions. A module is lowered again
only when its input, the flags or `wasm-opt`'s version changed (the key
in `<module>.cmd`). In V8 (`node tools/bench.mjs`, medians of 5
interleaved runs) the lowered modules are faster than the wasm64 ones
on every benchmark, JIT and interpreter; the lowering alone gains 2 to
20%, `-O2` after it 5 to 24% (system calls with the JIT 24%, TCP 10 to
16%, the TLS root 5%) and makes the modules 4% smaller; `-O3` is no
faster. `LOWEROPT` in the environment replaces `-O2`
(wasm-opt flags; empty: lowering only); with `WASMDEBUG=1` the lowering
does not optimise, so the DWARF still matches. Extra compiler flags:
`CFLAGS` in the environment (words split at whitespace). `SJLJFIX` in
the environment picks the treatment of functions that call setjmp
("Dialect", locals across `waserror()`): `escape` (the default), `all`
(every local and parameter of such a function escaped), `optnone` (each
such function compiled unoptimised) or `none` (untreated, unsafe;
`NOSJLJFIX=1` is the same), for bisecting a suspected miscompile.
`node tools/bench.mjs` compares kernel builds (system calls, TCP between
two kernels, a grid joiner's TLS root); it is not part of `node --test`.
The modules are linked `--strip-debug`
(no DWARF; the name section stays, so traps name their functions);
`WASMDEBUG=1` in the environment keeps the DWARF. `node
tools/wasmsections.mjs [module...]` lists a module's sections, raw and
compressed, and the `#/boot` files in its data.
Toolchain: zig 0.17.1 (clang 22). The
devices include 9front's `draw` (with `wasm/screen.c`) and `mouse`
(`port/devdraw.c`, `port/devmouse.c`) and the arch's `kbd`
(`wasm/devkbd.c`); the kernel links the forked `sys/src/libmemlayer`,
`sys/src/libmemdraw` and the part of `sys/src/libdraw` they use
(archives, so only what is called is linked).

The boot is 9front's. `#/boot` holds what the arm64 qemu kernel's
`bootdir` holds: `boot` (`sys/src/9/wasm/boot`, 9front's boot.c built in
the VM by `tools/mkarm64.mjs`; provenance in `sys/src/9/boot/BINARIES`),
`paqfs`, `factotum` (from the seed; build.mjs strips executables as
mkrootall does) and `bootfs.paq`. `tools/build.mjs` makes
`build/bootfs.paq` with `tools/mkpaqfs.mjs` (a host writer of paqfs(4)
images) from `sys/src/9/boot/bootfs.proto` and `disk.proto` over the
system root (`tools/rootsrc.mjs`: the seed with the overlay `root/`
applied). `sys/src/9/boot/` holds bootrc and its method scripts forked
from 9front; `host.rc` adds the method `host`: `nobootprompt=host` posts
`#Z/9p` as `/srv/boot`, and everything after that (`/lib/namespace`,
`/arm64/init`, cpurc/termrc) is stock. bootrc differs from 9front in four
places: `host` in its question; factotum gets `-S` whenever `$nvram`
is set (so a terminal with an nvram gets its key; without one, `-u` and
`user=glenda` ask nothing); with `bootretry=n` it tries `nobootprompt`
n times, then prints `bootrc: <method> boot failed n times; powering off`
and writes `power off` to `#Z/pmctl` instead of asking; when there is a
`/dev/kbdtext` (a screen's `#b`) it runs `cat /dev/kbdtext >/dev/kbdin &`
after starting kbdfs. `host/rootimage.mjs` (`bootConf`) gives the
keys an unattended boot needs: `console=0 nobootprompt=host
service=terminal|cpu user=glenda` and `nvram=#Z/nvram` with an nvram
(`bootConf({ screen: true })`: no `console=0`);
the host refuses `service=cpu` without an nvram (`checkBootConf`),
since factotum -S would otherwise ask on the console. The console is the
uart behind kbdfs (bootrc's `aux/kbdfs -q -s cons /dev/eia0`), on cpu
servers and terminals alike; the kernel sets `console=0` itself when the
configuration has no `console`, unless the host gives it a screen. A node
with a screen boots as a 9front terminal with a display: no `console`,
so kbdfs reads `#b/scancode` (and runes from `kbdin`), boot messages and
questions are drawn on the screen and copied to the uart, and glenda's
profile starts rio. Other configuration keys: `selftest=1` (the
kernel self-test before proc 0 enters user mode), `kstackreport=1` (print
every new kernel-stack high-water mark). Without a root and
`nobootprompt`, bootrc asks for the method, as 9front does.

The overlay `root/` holds files 9tab adds to or replaces in the root
image (and the bootfs takes binaries from): a patched kbdfs
(`sys/src/cmd/_aux/kbdfs`, built by `tools/mkarm64.mjs`), `/arm64/bin/grid`
(`sys/src/cmd/grid`, built by `tools/mkarm64.mjs`: a rio program
listing the nodes of `/lib/ndb/grid`, re-read when its qid or mtime
changes, polled every second; one row each with name, role and address
(the address, then the role, left out when the window is too narrow), a
mark on its own node's row (by address, else by sysname); button 1 on a
`first` or `cpu` row, released on it, opens a window with `rcpu -h
<name>` through `/dev/wctl` `new -r ...`, button 3 there a menu of
`shell` and `stats` (`stats -lmisce <name>`, which rimports that node);
`term` rows are grey and do nothing),
`/arm64/bin/mandel` (`sys/src/cmd/mandel`, built by `tools/mkarm64.mjs`:
the grid's Mandelbrot farm, run in a terminal's rio window; it feeds
tiles to a local `mandel -w` and, over `rcpu -h <node> -c 'mandel -w'`,
to every cpu server in `/lib/ndb/grid` except `role=term` entries,
re-read every 1.5 s (while it is local only, `-l` or its menu, it
starts no worker on another node and leaves those running unused); a worker that dies or stalls is dropped and its
tiles go back on the queue; a worker computes below normal priority
and sends its tiles' counts packed, the replies waiting written at once;
protocol in the source), `/rc/bin/chat` (`chat [name]`, any node's
shell: each line typed, at most 1000 characters, is one write of
`name: text`, `$sysname` by default, to `/usr/glenda/lib/chat` on the
shared root, made append-only (DMAPPEND) on first use; it shows the
file's last 20 lines, then what the others append, reading the file
again once a second on one open descriptor, with copies of cat and
sleep in a ramfs of its own; its own lines are not shown again; end of
input or Delete ends it and its follower), `/rc/bin/gridps` and `/rc/bin/gridstats` (rc;
their nodes are this one, the first node and the cpu servers of
`/lib/ndb/grid`, the first node's first; both import a node's `/`
through `/rc/lib/grid/rimport`, an `rimport` whose connection is kept
in `/srv/grid.<node>`, with its TCP ctl in `/srv/grid.<node>.ctl` to
hang it up, since nothing else ends a mount on a node that has gone:
`gridps [-anpr]` runs the local `ps` on every node's `/proc` at once,
each line prefixed with the node's name, a node that does not answer (5
s on a kept connection or to establish a new one, 30 s in all) is one
line `gridps: <node>: not answering` and is hung up, and connections to
nodes no longer listed are dropped; `gridstats [-statsflags]` (default
`-l`) runs `stats` on the nodes in its rio window, re-reads the list
every second and on a change starts `stats` again on the new list,
hanging up the nodes that left; Delete, `q` or an interrupt ends it,
and without a screen it says so), glenda's
profile (rio when there is a screen, `#i` and `#m`; else it stays on the
console; the prompt is `$sysname% `, on a terminal and in an rcpu
session alike, with a function of that name so a pasted prompt line runs)
and riostart (its windows made through wctl one after the other,
so the shell's window has the focus: stats, `grid` beside it, cut to the
screen's width from `/dev/draw/new`, then the shell below both), a quiet screenrc,
`cpurc.local`/`termrc.local` (bind `#Z` after `/dev`) and GMT as
`/adm/timezone/local`. Attributes: `tools/rootsrc.mjs`. The host serves
the image with `host/rootimage.mjs`: group membership from the image's
`/adm/users`, attaches as the user the kernel names, permission checks on.

## Dialect

Plan 9 C changes made in the forked sources so that clang builds them
(apply the same patterns to new files):

- **Embedded structs.** clang (`-fms-extensions`) has anonymous members but
  neither Plan 9's outer-to-embedded pointer conversion nor naming the
  member by its type. Locks are named members, `Lock Lock;` (also `QLock`,
  `RWLock`, `Rendez`), passed as `lock(&x->Lock)`, `&x.QLock`. Embeddings
  whose fields are also used directly keep both views:
  `union { Ref; Ref Ref; };` (also `Timer`, `Chachastate`, `Link`, `Ent`,
  pool's `Bhdr`, libsec's `AESGCMstate.AESstate`, devmouse's `Mouseinfo.Mousestate`), so `c->ref` and `incref(&c->Ref)` both work. Field names
  that collided through two anonymous levels get an explicit field
  (`Proc.pc`, which Plan 9 C resolved to the Timer's lock pc).
- **No indirect-call mismatches.** Never cast a function pointer; make the
  function's type match (`_proctrace` takes `int`, not `Tevent`), or
  call through a trampoline (`addclock0link`'s `void(void)` function is
  `Timer.ta`, called by `clock0link`).
- **long literals.** `L`/`UL` suffixes are dropped (`~0UL` is 64 bits
  to clang, so `ulong x != ~0UL` was always true); `LL` stays.
- **Pointers and integers.** Casts between pointers and 32-bit types go
  through `uintptr`: `(void*)(uintptr)n`, `(ulong)(uintptr)p`.
- **Integer promotion.** A `uchar` or `ushort` shifted into bit 31 is a
  negative `int`; cast it to `ulong` first when the result is reduced with
  `%` or indexes a table (`iphash` in `ip/ipaux.c`).
- **Header definitions.** No tentative definitions in headers (wasm has
  no common symbols): `extern` there, one definition in a `.c`
  (`kmesg`, `swapalloc`, `screenputs`, ...).
- **Absolute includes** become relative (`"../../libc/9syscall/sys.h"`);
  generated headers come from `build/gen` (`"systab.h"`).
- **Labels.** `waserror()` is `setjmp` on `Proc.errlab[i].jb` (macros in
  `fns.h`, so the label is in the caller's frame); `Label` has no sp/pc.
  `setlabel`/`gotolabel` exist only for that.
- **sizeof in print.** `sizeof`/`nelem` are 64 bits: cast to `int` for
  `%d` (`-Wno-format` hides the mismatch).
- **libc in the kernel.** What the forked libraries call from libc and
  the kernel's libc subset lacks is given by the arch: libmemdraw's
  `_tas` is `tas` (`wasm/lock.c`).
- **abort** (`libc/9sys/abort.c`) traps (`__builtin_trap`): a nil load
  does not fault.
- **Image symbols.** `etext`/`edata`/`end` do not exist; use wasm-ld's
  `__data_end` and `__heap_base`. `getcallerpc` returns 0.
- **No preemption.** Code that waits for a clock interrupt to stop a
  loop must not spin (random.c takes its seed from `hwrandbuf`); a
  contended `lock`/`ilock` can never be released, so it panics.
  Kprocs end with `pexit("", 1)`: returning leaves them `Broken`
  (as on 9front). A nil store does not fault. A kproc woken by another
  runs only after the waker sleeps, so a producer can fill a queue in one
  burst: drop before acknowledging, by `qfull` (`ip/il.c`), not after a
  failed `qpass`. Interrupts and timers run on the scheduler stack with
  `up == nil` (`schedinit` puts the stopped Proc away first). The host's
  timers are coarse (15.6 ms on Windows) and `timerintr` runs `hzclock`
  once per pass, so `clockpoll` sets `m->ticks` from `fastticks`; code
  that measures from tick 0 sees a kernel that is milliseconds old, not
  seconds (`ip/ethermedium.c` sends the first ARP request at once).
- **Locals across `waserror()`.** Plan 9 compilers keep locals in
  memory, and 9front code assigns locals and parameters after
  `waserror()` and reads them in the handler or after it; at clang -O2
  such a local is an SSA value, and the handler, which LLVM sees reached
  only from setjmp's return, reads the value from the time of the setjmp
  (`panic: cclose 0x0` out of `namec`). `tools/build.mjs` compiles every
  kernel C file through clang's unoptimised IR and `tools/sjlj.mjs`: in
  each function that calls a `returns_twice` function, every local or
  parameter (alloca, byval/sret argument) whose address is used for more
  than a plain load or store, or which is stored after a setjmp call with
  a call reachable after the store and is loaded somewhere a longjmp can
  reach (from setjmp's non-zero branch on), has its address passed to an empty
  `asm` with a memory clobber at the function's entry and loses its
  lifetime markers: it stays in memory, in a slot of its own, and every
  store a longjmp could observe is kept; the rest of the function stays
  optimised. A function the analysis does not model (indirect branches,
  `invoke`, dynamic allocas, inalloca) is compiled unoptimised instead
  (`optnone`); `node tools/build.mjs -v` prints the counts, and
  `test/sjlj.test.mjs` and the self-test's `stale` line check the
  result. Kernel code needs no `volatile` for this (those in `namec`
  and `devtls.c` are redundant). What remains: every `waserror(` is
  inside a function body that starts with `{` and ends with `}` in
  column 0 (the build fails otherwise), and `waserror`/`setjmp` are
  never hidden in a new macro.
- **User memory.** No kernel code dereferences a user address (decision 8;
  KZERO is 0, so nothing could tell one from a kernel address): system
  calls take their arguments with `uarg(list, T)` (8-byte slots copied
  from the user stack; `T` may not be a pointer type), user addresses are
  `uintptr`, and every access goes through `port/uaccess.c`: `copyin`,
  `copyout`, `uzero`, `uptrin`/`uptrout`, `ustrlen`/`ustrdup`,
  `ustring` and `systmp` (kernel copies freed when the system call
  returns), and `uaddr`/`uaddrn` (a kernel pointer to user bytes within
  one page, valid until the next sleep). `namec` and friends take kernel
  strings only.
- **Variadic sizes.** `-Wno-format` hides it: a `sizeof`, `nelem` or
  `usize` passed to `%d` or `%.*s` is 64 bits read as 32; cast to `int`.

## Rules for workers

- Stay inside the directories your task names. Never edit `reference/`.
- Do not commit, push, or create branches; the conductor commits verified work.
- Do not download or install anything unless your brief says the user approved it.
- Never claim something works without running it; paste the command and
  its output in your report. Report failures and unknowns plainly.
- If a fixed decision above looks wrong once you are in the code, stop and
  report the evidence instead of working around it.
- Keep 9front code in 9front style (tabs, its naming). New JS is plain ESM
  with JSDoc types. New files carry an SPDX line: MIT for `host/`, `web/`,
  `tools/`, `test/` and code derived from 9front; GPL-2.0-or-later for
  `emu/` and anything derived from unkernel's kernel side.
- Documentation states the present design only: no history, no status logs.

## Licenses

9front is MIT (see `reference/9front/lib/legal`). kwemu is
GPL-2.0-or-later, so the linked `9tab.wasm` is GPL-2.0-or-later. `host/`
and `web/` are MIT.
