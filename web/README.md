<!-- SPDX-License-Identifier: MIT -->
# web/

The 9tab site: static files, plain ESM, no bundler, no dependencies, no
requests outside the page's own origin.

| File | What |
| --- | --- |
| `index.html` | The front door. Without a grid in the fragment: what 9tab is, "Start a grid", which makes a grid id and join key and turns the tab into the grid's first node, and the grids saved in this browser (name, grid id prefix, when last used, saved size) with Resume and Delete (which asks first, and is refused while the grid runs in a tab). With a grid: the node view. |
| `join.html` | What the QR code opens (`/join` on the hub server). Checks the browser, picks a node name and becomes a node at once. |
| `app.mjs` | Both pages: front door, node view (console, status line, grid panel, join panel), tab behaviour. The join panel offers `JOIN_KINDS` (`host/gridconf.mjs`): terminal, console terminal (`role=term&screen=0`) and cpu server, with a line on the chosen one; its link, QR code, Copy and "Open another node in a new tab" all follow the choice. |
| `console.mjs` | The console: a dumb UTF-8 line console with bounded scrollback. On a terminal with a screen it is the kernel log, behind the `log` toggle. |
| `screen.mjs` | A terminal's screen: the canvas (sized to its box at boot, Plan 9 pixels a whole number of device pixels, `fitScreen`), the Plan 9 cursor as its CSS cursor, and input: mouse buttons 1-3 and the wheel (4, 5), keys through `KeyMapper` (`host/screen.mjs`: a key that types a character sends that character as text, other keys their scancode after Shift, Ctrl and Alt are put in step; all keys scancodes with `keys=raw`), text from a hidden textarea (a phone's keyboard, pastes); touch: tap is button 1, drag is a button 1 drag, long press is button 3. |
| `clip.mjs` | The node's snarf (`/dev/snarf`, `#Z/snarf`) and this device's clipboard: the `clipboard` toggle in the bar over the screen or console and its panel (a text box with the node's snarf text; "Give to the node"; "Copy to this device"; "Paste from this device", which turns on reading the device's clipboard). The logic is `ClipSync` in `host/clip.mjs`; see "Copy and paste" below. |
| `node-worker.mjs` | The Web Worker that owns one node: kernel, ether port, root image, the first node's saved tree, and the node's snarf text. |
| `stateidb.mjs` | The grids saved in this browser (IndexedDB `9tab`: `grids`, `files`), the first node's state store (`IdbStore`, AGENTS.md "Persistent root"), the first-node lock (Web Locks `9tab.first.<grid>`). |
| `support.mjs` | The browser check, and the page shown instead of a broken node. |
| `style.css`, `favicon.svg` | Look: rio/acme colours, light and dark. |

Shared with the Node side: `host/gridconf.mjs` (grid ids, the fragment,
join URLs, names, device summary, boot configuration).

## Fragment parameters

A node's parameters are in the fragment, never in the path or query, so
none of them reaches a server (a grid started in this browser is also
saved in its IndexedDB, below):

`#grid=<id>&key=<secret>&role=<first|cpu|term>&name=<sysname>&conf=<text>[&jit=0][&screen=0][&keys=raw][&direct=0]`

- `grid`: 128 random bits, base64url (22 characters or more). Not secret,
  but unguessable; it names the hub's switch (`/ether/<grid>`).
- `key`: 128 random bits, base64url. The grid's secret: it goes to the
  node's own kernel (`gridkey=`) and appears only in the join link and QR
  code. It is never sent to the hub server.
- `role`: `first` (the tab that started the grid), `cpu` or `term`. A join
  link carries `cpu` or `term` only; without a role a node is a `term`.
- `name`: the node's sysname; picked (`fs`, `cpu-xxxx`, `term-xxxx`) and
  written back into the fragment when absent, so a reload keeps it.
- `screen=0`: a terminal stays a text console. Without it a `term` node
  gets a screen and runs rio; `first` and `cpu` nodes never have one.
  The join panel's `console terminal` link carries it.
- `keys=raw`: on a screen, every key goes as its scancode, characters too
  (kbdfs's US layout, whatever the browser's layout; key presses for
  programs that read `/dev/kbd`). Without it a key that types a character
  goes as that character.
- `jit=0`: run user code interpreted.
- `direct=0`: with a hub behind the page, send every frame through the
  hub (the WebSocket port alone), for debugging and measuring. Without
  it the node reaches the other nodes of this browser directly (below,
  "Running it").
- `conf`: extra boot configuration lines, URI-encoded, `\n`-separated.
  `#conf=selftest%3D1` on the front door starts a grid whose first node runs
  the kernel self-test.

Changing the fragment of a running node reloads the page.

## Saved grids

A tab that runs a grid's first node saves the grid in this browser
(`stateidb.mjs`): its id, join key, first node's name and MAC, and the
first node's files as their difference from the root image (AGENTS.md
"Persistent root"), written within about a second of each change and at
once when the page is hidden or closing. Starting a grid asks the
browser to keep this origin's storage (`navigator.storage.persist()`).
Reloading the first node's tab, opening its URL again, or Resume on the
front door boots it again on the same grid id, key, name and MAC: the
join link and QR code still work, and joiners boot again onto the same
files and addresses. Only one tab of a browser runs a grid's first node
(the Web Lock `9tab.first.<grid>`); another one says the grid is already
running. The node view's "files" panel exports the grid's own files (all
that differ from the root image and its manifest, AGENTS.md "Persistent
root") as a `.tar.gz`: not the 9front system itself, and nothing is
fetched from the site for it but a changed file that was never read.
When IndexedDB is unavailable or full, the node runs in
memory and its console says once that the files are not being saved.

## Copy and paste

Every node in a page has `/dev/snarf` (`#Z/snarf`, AGENTS.md "Host
device `#Z`"), its snarf text held by the worker. Rio uses it as
drawterm's rio does: its button-2 snarf and cut write it, its paste
reads it. On a console, `cat /dev/snarf` and `echo -n text >/dev/snarf`
do the same.

- Out of the node: when the node writes its snarf, the page calls
  `navigator.clipboard.writeText` at once. When the browser refuses (a
  page on plain http is not a secure context and gets no clipboard API;
  a page without the focus; the browser's policy), the `clipboard`
  toggle says `text waiting`, and the panel's "Copy to this device"
  copies the text from the click (`document.execCommand('copy')` on the
  selected box where there is no API; failing that the text is left
  selected for the user).
- Into the node: "Paste from this device" reads this device's clipboard
  now (the browser may ask for permission then) and turns on reading it
  again by itself, remembered in this browser (`localStorage`
  `9tab.clipboard.read`), and "Stop" turns that off. While it is on,
  the page reads the clipboard when the screen or the console gets the
  focus or a pointer goes down on it, and when the window gets the
  focus, but only while `navigator.permissions.query({name:
  'clipboard-read'})` says `granted`; where that query is not supported
  (Firefox, Safari) nothing is read but by the control itself. Text new
  on the clipboard becomes the node's snarf, so the next paste in rio
  pastes it. The clipboard is never read before the user used the
  control.
- The panel (over the top of the screen on a terminal, under the bar
  on a console) has a text box that always shows the node's snarf; "Give to the
  node" makes the box the node's snarf. This is the whole path on plain
  http (a phone on `http://<lan-ip>`).

A paste onto the canvas (Ctrl-V) is still typed into the node as text,
as a paste into the console's line is sent as console input.

The snarf text stays in the page, its worker and its kernel: it is
never sent to the hub, put in a URL, or written to the log or console.

## Worker messages

Page to worker:

| Message | Meaning |
| --- | --- |
| `{t:'start', role, name, grid, conf, transport:'hybrid'\|'ws'\|'bc', origin, jit, persist, hello:{name,role,device}, wasmUrl?, jitUrl?, rootUrl?}` | Run the node once (`host/node.mjs`). `persist` (a first node): keep its tree in IndexedDB and take its MAC from the grid's saved record. `conf` is the full boot configuration text (`nodeConf`, which carries the join key). `jit` (false for `#jit=0`): fetch and run the JIT kernel (`jitUrl`, default `build/9tab-jit.wasm`) if this worker can run the JIT, else the interpreter kernel (`wasmUrl`, default `build/9tab.wasm`); only the kernel that runs is fetched (`chooseKernel`), and a fallback is one `note`. A first node's root image is `rootUrl` when given, else the cheaper of `build/root.tar` and `build/root.tar.gz` (`fetchRootImage` in `host/rootfetch.mjs`); its manifest, `root.files.txt` beside it, is fetched at the same time, and the files it lists from `rootfiles/` beside it on first use (AGENTS.md "Root files on first use"). |
| `{t:'input', data}` | Console input, a string or `Uint8Array`. |
| `start`'s `screen: {width, height, canvas?}` | A terminal's screen: its size, and the page canvas's `OffscreenCanvas` (transferred), which the worker draws the kernel's changed rectangles into; without one the worker posts `blit`s. |
| `{t:'mouse', x, y, b}` | The mouse, absolute, in screen pixels; `b`: Plan 9 buttons (1, 2, 4; 8, 16 the wheel). |
| `{t:'key', code, down}` | A key that types no character (or any key, with `keys=raw`), as `KeyboardEvent.code`, going down or up. |
| `{t:'text', text}` | Characters, typed as runes: keys that type one, a phone's keyboard, pastes. |
| `{t:'snarf', text}` | The node's snarf text is now `text` (from this device's clipboard or the clipboard panel); the next read of `/dev/snarf` gives it. |
| `{t:'ack'}` | The last `cons` message is on screen; the next may come. |
| `{t:'hello', hello}` | Update what this node tells the grid (`port.setHello`). |
| `{t:'visible'}` | The page became visible: reconnect the hub socket now. |
| `{t:'flush'}` | The page was hidden: save the first node's changes now. |
| `{t:'export'}` | Send the grid's own files (what differs from the root image: `ownFiles`) as a `.tar.gz` (`export` back). |
| `{t:'close'}` | The page is going away: save the first node's changes, close the port (sends `bye`), stop the kernel. On BroadcastChannel (alone or hybrid) the page also posts the presence `bye` itself. |

Worker to page:

| Message | Meaning |
| --- | --- |
| `{t:'ready'}` | The worker module loaded. |
| `{t:'state', state, message?}` | `loading`, `booting`, `running`, `halted`, `stopped`, `panicked`, `trapped` (the instance crashed) or `failed` (could not start). |
| `{t:'progress', what:'kernel'\|'root', got, total}` | Kernel or root image download progress (decoded bytes; `total` from `X-Decoded-Length`, else an unencoded `Content-Length`). |
| `{t:'kernel', jit}` | Which kernel runs: `jit` true for the JIT kernel. |
| `{t:'cons', data, dropped}` | Console bytes (`Uint8Array`, transferred), at most 32 KiB; at most one in flight until acked. `dropped`: bytes lost before these because the page fell more than 1 MiB behind. |
| `{t:'note', text}` | A message from the host (not the kernel), shown set apart; it comes after all console output sent before it. A kernel's own reboot is the note `the kernel rebooted; booting again`; when the host boots the node again (its root is gone) the console line that says why is all. |
| `{t:'cursor', x, y, clr, set}` | The Plan 9 cursor changed (`/dev/cursor`: offset, 32-byte `clr` and `set`); the page makes it the canvas's CSS cursor. |
| `{t:'blit', x, y, w, h, rgba}` | Only without OffscreenCanvas: changed pixels for the page to draw (`rgba` an `ArrayBuffer`, transferred). |
| `{t:'stats', uptime, kernel, ether}` | Every second: uptime in ms, `kernel.stats` counters (no event log), `port.stats`. |
| `{t:'peers', peers, me}` | The grid: `port.peers`, and this node's MAC. |
| `{t:'net', state, mac, id, direct}` | Ether port state: `connecting` (WebSocket and hybrid: the hub is not connected; BroadcastChannel: hearing the others again after this worker was frozen), `open`, `closed`; `id` is the port's presence id (BroadcastChannel, alone or hybrid), which the page uses to say `bye` for the worker at `pagehide`; `direct` (hybrid, else null) how many nodes of this browser it reaches directly, sent again whenever that changes. |
| `{t:'export', data, files, bytes, gone}` or `{t:'export', error}` | The grid's own files as a `.tar.gz` (`Uint8Array`, transferred; `files` and `bytes` in it, `gone`: the image's paths removed, which a tar cannot hold), or why not. |
| `{t:'snarf', text}` | The kernel wrote `/dev/snarf` (rio's snarf, or a program): the node's new snarf text, for this device's clipboard. |
| `{t:'address', ip}` | The node's IPv4 address, learnt from its own frames (`host/ipwatch.mjs`); it is also in the hello's `device.ip`, so the grid view shows it. |

## Running it

```sh
node server/hub.mjs            # prints http://localhost:8080/ and the LAN addresses
```

Open the printed URL and press "Start a grid". To bring in a phone, open
the page by a LAN address (not `localhost`), so the QR code carries an
address the phone can reach.

With the hub server, nodes on any device that can reach it join over a
WebSocket to its switch, and the grid panel comes from the hub's peers
list. Nodes in tabs of one browser also reach each other directly over
`BroadcastChannel` (the hybrid port, `host/ether.mjs`; AGENTS.md "Grid
and join", Transport): their frames to each other never go to the hub,
and keep flowing while the hub is unreachable; the grid panel's
transport line says how many nodes of this browser a node reaches so,
and the counters under the console split its frames into direct, hub
and both. `#direct=0` turns that off. On any plain static file server (serve the repository root and open
`/web/`), there is no hub: the page notices (`/api/grid/<id>` does not
answer JSON), nodes use `BroadcastChannel`, and only tabs of the same
browser can join; the join link then points at `join.html`. The root's
files beyond the base image are plain files there too
(`build/root.files.txt`, `build/rootfiles/`); a host without them boots
the base system, and the first node's console says the rest is not
available.

The screen wake lock needs a secure context (https or localhost); without
one the node runs anyway and the screen may sleep.
