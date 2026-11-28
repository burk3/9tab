<!-- SPDX-License-Identifier: MIT -->
# p9vm: scripted 9front arm64 VM

`tools/p9vm.mjs` boots the official 9front 12175 arm64 image under
`qemu-system-aarch64` (TCG), runs an rc script as glenda on the serial
console, and moves files in and out through raw disks. No U-Boot or EFI
firmware is needed.

## How it boots

The image (`vendor/9front-12175.arm64.qcow2.gz`) is an MBR disk: a FAT
partition with `boot.scr`, `plan9.ini` and the kernel `9qemu.u` (a U-Boot
uImage: raw arm64 image, load = entry = 0x40100000, OS type Plan 9), then the
Plan 9 partition (hjfs root). There is no EFI loader in it, so the shipped
edk2 firmware cannot boot it, and U-Boot is not installed.

QEMU's `-kernel` loads the uImage itself and starts the kernel at its entry
in EL1 with PSCI over HVC, which is what the kernel's `l.s` and `mpinit`
expect. QEMU does not hand a non-Linux kernel a device tree at 0x40000000,
so the configuration U-Boot would provide is injected as `plan9.ini` text at
`CONFADDR` (0x40010000, see `sys/src/9/arm64/mem.h`, read by
`bootargsinit`) with `-device loader`:

```
console=0
*maxmem=0x140000000      # 4 GiB; without a DTB the default is 128 MiB
*ncpu=4                  # likewise, the default is 1
nobootprompt=local!/dev/sdF0/fs
user=glenda
```

This answers both boot questions, so nothing is typed during boot and the
base image is never modified.

`prepare` (run automatically) decompresses the image once to
`vendor/work/9front-12175.arm64.qcow2` and extracts `vendor/work/9qemu.u`
from the FAT partition with `7z`. Each run uses the image with
`snapshot=on` (writes go to a temporary file QEMU discards), or with
`--persist` an overlay `vendor/work/persist.qcow2` that keeps changes across
runs (delete it to start over).

The command line (temporary paths and ports vary):

```
qemu-system-aarch64 -M virt-2.12,gic-version=3 -cpu cortex-a72 -m 4G -smp 4
  -accel tcg,thread=multi -kernel vendor/work/9qemu.u
  -device loader,file=<tmp>/plan9.ini,addr=0x40010000,force-raw=on
  -drive file=vendor/work/9front-12175.arm64.qcow2,if=none,id=d0,format=qcow2,snapshot=on
  -device virtio-blk-pci-non-transitional,drive=d0
  -drive file=<tmp>/ctl.tar,if=none,id=d1,format=raw,readonly=on -device virtio-blk-pci-non-transitional,drive=d1
  -drive file=<in.tar>,if=none,id=d2,format=raw,readonly=on      -device virtio-blk-pci-non-transitional,drive=d2
  -drive file=<tmp>/out.raw,if=none,id=d3,format=raw              -device virtio-blk-pci-non-transitional,drive=d3
  -display none -nodefaults
  -chardev socket,id=s0,host=127.0.0.1,port=<p>,server=on,wait=on -serial chardev:s0
  -monitor tcp:127.0.0.1:<q>,server=on,wait=off
```

Each virtio disk is its own controller in the guest: `sdF0` system, `sdG0`
control tar (p9vm's own `run.rc` and the script), `sdH0` input, `sdI0`
output.

After `init: starting /bin/rc` the tool sets `prompt=('p9vm'^'> ' ...)`
(its echo cannot match `p9vm> `), then types one line that unpacks the
control tar and runs `run.rc`. `run.rc` unpacks the input tar, runs the
script, packs `$p9outdir` onto the output disk if the script left anything
there, and prints `P9VM-RESULT<status>` (not typed, so never echoed). The
tool then quits QEMU through the monitor, truncates the output disk to the
tar's real length (by walking its headers) and copies it to `--out`.

## Running a script

```
node tools/p9vm.mjs run --script build.rc [--in in.tar] [--out out.tar]
    [--out-size MiB] [--timeout secs] [--log vm.log] [--persist] [--quiet]
```

In the guest the script runs under rc as glenda (hostowner), cwd `$p9vm/in`
with the `--in` tar unpacked there. Variables: `$p9in` / `$p9out` (raw input
and output disks), `$p9outdir` (an empty directory; its contents become the
output tar). A script may instead write a tar to `$p9out` itself
(`tar c ... >$p9out`), leaving `$p9outdir` empty. The output disk is
`--out-size` MiB (default 1024).

Exit status: 0 when the script's status is empty, 1 when it is not (the
status is printed), 124 on timeout (QEMU is killed), 3 on other failures
(boot question asked, panic, QEMU gone). The whole serial transcript goes to
`--log`. Library: `await runVm({ script, input, outputPath, onConsole,
timeoutMs, logPath, persist, outSizeMiB })`.

Helper scripts in `tools/p9vm/`: `seed.rc` (userland seed), `buildseed.rc`
+ `buildseed.mjs` (initcode/boot/bootfs.paq/hello from our source),
`manifest.mjs` (manifest and size summary of a 9front tar), `aout.mjs`
(Plan 9 a.out header facts), `probe.rc` (system facts).

```
node tools/p9vm.mjs run --script tools/p9vm/seed.rc --out vendor/seed/9front-arm64.tar --out-size 2048
node tools/p9vm/manifest.mjs vendor/seed/9front-arm64.tar vendor/seed/MANIFEST.txt > vendor/seed/SUMMARY.txt
node tools/p9vm/buildseed.mjs
```

## Timings on this machine (TCG, 4 vCPUs)

- `prepare` from scratch: about 3 s (gunzip and 7z).
- Boot to the p9vm prompt: 5 to 7 s. A trivial script end to end: 7 to 8 s.
- Seed extraction (240 MiB tar): about 80 s.
- initcode + boot + bootfs.paq + hello build: about 20 s.

## Known quirks

- The image's glenda profile tries to start rio, fails on the missing
  `#i`/`#m` devices and init restarts rc; the tool waits through this.
- Messages from hjfs (`hjfs: ...`) and other programs' stderr go to the
  same console and interleave with script output.
- With `--persist` the tool asks hjfs to `sync` and waits for its `hjfs:
  sync` console line before quitting QEMU.
- Reading `/srv/hjfs.cmd` blocks forever; only write to it.
- No network device is attached, so no IP interface is configured in the
  guest (`/net/ipifc` is empty).
