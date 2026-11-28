// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Trimmed from unkernel's build.zig for 9back: only kwemu (the library
// objects), its test harnesses, the upstream A64 test guests and the A64
// unit tests. tools/build-emu.mjs drives it; see emu/CHANGES.md.
const std = @import("std");

/// AArch64 guests (static aarch64-linux-musl C, test/guest/a64/), run under the
/// harness by test/a64-test.mjs.
const a64_guests = [_][]const u8{
    "hello",
    "inttest",
    "simdmovetest",
    "cryptotest",
    "atomictest",
    "lsetest",
    "simdtest",
    "fptest",
    "simdfptest",
    "bench",
};
const a64_ports = [_][2][]const u8{
    .{ "kbench", "test/guest/kbench.c" },
};

pub fn build(b: *std.Build) void {
    const optimize = b.option(std.builtin.OptimizeMode, "optimize", "Optimization mode for the native library and harness (default: ReleaseFast)") orelse .fast;
    const native = b.standardTargetOptions(.{});
    const lib_optimize = b.option(std.builtin.OptimizeMode, "lib-optimize", "Optimization mode for libkwemu (default: ReleaseFast)") orelse .fast;
    const stats = b.option(bool, "kwemu-stats", "kwemu: block-cache counters (default: false)") orelse false;
    const jit_threshold = b.option(u32, "kwemu-jit-threshold", "kwemu: retired instructions in a block before it is compiled (default: 131072)") orelse 1 << 17;
    const jit_grow = b.option(u32, "kwemu-jit-grow", "kwemu: exits per KiB of a region before a block joins it (default: 32768; 0 = never)") orelse 32768;
    const a64_fuzz = b.option(u32, "kwemu-a64-fuzz", "kwemu: programs in the A64 tier-vs-reference block fuzz (default: 0 = 300)") orelse 0;
    const a64_fuzz_seed = b.option(u64, "kwemu-a64-fuzz-seed", "kwemu: first seed of the A64 block fuzz (default: 1)") orelse 1;
    const opts = kwOptions(b, stats, false, jit_threshold, jit_grow, a64_fuzz, a64_fuzz_seed);
    const opts_jit = kwOptions(b, stats, true, jit_threshold, jit_grow, a64_fuzz, a64_fuzz_seed);

    // wasm64, cpu mvp + what 9back's C objects (zig cc) need anyway: bulk
    // memory, sign-ext, nontrapping-fptoint, mutable globals. No atomics
    // (one CPU), no exception handling (kwemu throws nothing).
    const wasm64 = b.resolveTargetQuery(.{
        .cpu_arch = .wasm64,
        .os_tag = .freestanding,
        .cpu_model = .{ .explicit = &std.Target.wasm.cpu.mvp },
        .cpu_features_add = std.Target.wasm.featureSet(&.{ .bulk_memory, .sign_ext, .nontrapping_fptoint, .mutable_globals }),
    });
    const kw_h_wasm = kwHeader(b, wasm64, lib_optimize);
    // The wasm64 unit tests: wasi only because Zig 0.17 std.testing.allocator
    // (SafeAllocator) needs Thread.getCpuCount, a compile error on
    // freestanding; the module imports nothing from WASI (checked by
    // test/kwemu-unit-wasm.mjs, which provides no WASI imports).
    const wasm64_test = b.resolveTargetQuery(.{
        .cpu_arch = .wasm64,
        .os_tag = .wasi,
        .cpu_model = .{ .explicit = &std.Target.wasm.cpu.mvp },
        .cpu_features_add = std.Target.wasm.featureSet(&.{ .bulk_memory, .sign_ext, .nontrapping_fptoint, .mutable_globals }),
    });
    const kw_h_native = kwHeader(b, native, optimize);

    // lib/kwemu.o: interpreter + decoded-op tier; lib/kwemu-jit.o: with the JIT tier.
    const lib_mod = kwemuModule(b, wasm64, lib_optimize, kw_h_wasm, opts);
    const lib_jit_mod = kwemuModule(b, wasm64, lib_optimize, kw_h_wasm, opts_jit);
    const obj = b.addObject(.{ .name = "kwemu", .root_module = lib_mod });
    b.getInstallStep().dependOn(&b.addInstallLibFile(obj.getEmittedBin(), "kwemu.o").step);
    const obj_jit = b.addObject(.{ .name = "kwemu-jit", .root_module = lib_jit_mod });
    b.getInstallStep().dependOn(&b.addInstallLibFile(obj_jit.getEmittedBin(), "kwemu-jit.o").step);
    b.getInstallStep().dependOn(&b.addInstallHeaderFile(b.path("include/kw_emu.h"), "kw_emu.h").step);
    const lib = b.addLibrary(.{ .name = "kwemu", .linkage = .static, .root_module = lib_mod });
    const lib_jit = b.addLibrary(.{ .name = "kwemu-jit", .linkage = .static, .root_module = lib_jit_mod });
    const lib_native = b.addLibrary(.{ .name = "kwemu", .linkage = .static, .root_module = kwemuModule(b, native, optimize, kw_h_native, opts) });

    // Upstream's test harness (static aarch64 Linux ELF guests), native and wasm64.
    const harness_native = b.addExecutable(.{
        .name = "kwemu-harness",
        .root_module = b.createModule(.{
            .root_source_file = b.path("src/emu/harness_native.zig"),
            .target = native,
            .optimize = optimize,
            .imports = &.{ .{ .name = "kw_h", .module = kw_h_native }, .{ .name = "kwemu_options", .module = opts } },
        }),
    });
    harness_native.root_module.linkLibrary(lib_native);
    b.installArtifact(harness_native);
    inline for (.{ .{ "kwemu-harness", lib, opts, false }, .{ "kwemu-harness-jit", lib_jit, opts_jit, true } }) |h| {
        const exe = b.addExecutable(.{
            .name = h[0],
            .root_module = b.createModule(.{
                .root_source_file = b.path("src/emu/harness_wasm.zig"),
                .target = wasm64,
                .optimize = lib_optimize,
                .strip = lib_optimize != .debug,
                .imports = &.{ .{ .name = "kw_h", .module = kw_h_wasm }, .{ .name = "kwemu_options", .module = h[2] } },
            }),
        });
        exe.entry = .disabled;
        exe.rdynamic = true;
        exe.export_table = h[3];
        exe.root_module.linkLibrary(h[1]);
        b.installArtifact(exe);
    }

    // A64 guests: ARMv8.0-A (generic cpu), static musl.
    const a64_target = b.resolveTargetQuery(.{
        .cpu_arch = .aarch64,
        .os_tag = .linux,
        .abi = .musl,
        .cpu_model = .{ .explicit = &std.Target.aarch64.cpu.generic },
    });
    for (a64_guests) |name| addA64Guest(b, a64_target, name, b.fmt("test/guest/a64/{s}.c", .{name}));
    for (a64_ports) |p| addA64Guest(b, a64_target, p[0], p[1]);

    // ---- tests: `zig build test` ------------------------------------------------
    const unit_a64 = b.addTest(.{
        .name = "a64-unit",
        .root_module = b.createModule(.{
            .root_source_file = b.path("src/tests_a64.zig"),
            .target = native,
            .optimize = .safe,
            .imports = &.{ .{ .name = "kw_h", .module = kw_h_native }, .{ .name = "kwemu_options", .module = opts } },
        }),
    });
    const unit_a64_wasm = b.addTest(.{
        .name = "a64-unit-jit",
        .root_module = b.createModule(.{
            .root_source_file = b.path("src/tests_a64_wasm.zig"),
            .target = wasm64_test,
            .optimize = .safe,
            .single_threaded = true,
            .imports = &.{ .{ .name = "kw_h", .module = kw_h_wasm }, .{ .name = "kwemu_options", .module = opts_jit } },
        }),
        .test_runner = .{ .path = b.path("src/test_runner_wasm.zig"), .mode = .simple },
        .filters = &.{ "a64 tier", "a64 jit" },
    });
    unit_a64_wasm.entry = .disabled;
    unit_a64_wasm.rdynamic = true;
    unit_a64_wasm.export_table = true;
    b.getInstallStep().dependOn(&b.addInstallArtifact(unit_a64_wasm, .{ .dest_dir = .{ .override = .bin } }).step);
    const unit_wasm_run = b.addSystemCommand(&.{"node"});
    unit_wasm_run.addFileArg(b.path("test/kwemu-unit-wasm.mjs"));
    unit_wasm_run.addFileArg(unit_a64_wasm.getEmittedBin());
    unit_wasm_run.addArgs(&.{ "--name", "a64" });
    unit_wasm_run.has_side_effects = true;
    const unit_wasm_nosimd = b.addSystemCommand(&.{"node"});
    unit_wasm_nosimd.addFileArg(b.path("test/kwemu-unit-wasm.mjs"));
    unit_wasm_nosimd.addFileArg(unit_a64_wasm.getEmittedBin());
    unit_wasm_nosimd.addArgs(&.{ "--name", "a64-nosimd" });
    unit_wasm_nosimd.setEnvironmentVariable("KWEMU_JIT_SIMD", "0");
    unit_wasm_nosimd.has_side_effects = true;
    const test_step = b.step("test", "A64 unit tests (native; wasm64 with the JIT, SIMD and not) (the guests: node test/a64-test.mjs <prefix>, run by test/emu.test.mjs)");
    test_step.dependOn(&b.addRunArtifact(unit_a64).step);
    test_step.dependOn(&unit_wasm_run.step);
    test_step.dependOn(&unit_wasm_nosimd.step);
}

fn kwOptions(b: *std.Build, stats: bool, jit: bool, jit_threshold: u32, jit_grow: u32, a64_fuzz: u32, a64_fuzz_seed: u64) *std.Build.Module {
    const o = b.addOptions();
    o.addOption(bool, "a64_ref", false);
    o.addOption(u32, "a64_fuzz", a64_fuzz);
    o.addOption(u64, "a64_fuzz_seed", a64_fuzz_seed);
    o.addOption(bool, "stats", stats);
    o.addOption(bool, "jit", jit);
    o.addOption(u32, "jit_threshold", jit_threshold);
    o.addOption(u32, "jit_grow", jit_grow);
    return o.createModule();
}

fn kwHeader(b: *std.Build, target: std.Build.ResolvedTarget, optimize: std.builtin.OptimizeMode) *std.Build.Module {
    const tc = b.addTranslateC(.{
        .root_source_file = b.path("include/kw_emu.h"),
        .target = target,
        .optimize = optimize,
        .link_libc = false,
    });
    return tc.createModule();
}

fn kwemuModule(b: *std.Build, target: std.Build.ResolvedTarget, optimize: std.builtin.OptimizeMode, kw_h: *std.Build.Module, opts: *std.Build.Module) *std.Build.Module {
    return b.createModule(.{
        .root_source_file = b.path("src/libkwemu.zig"),
        .target = target,
        .optimize = optimize,
        .single_threaded = true,
        .stack_protector = false,
        .strip = optimize != .debug,
        .imports = &.{ .{ .name = "kw_h", .module = kw_h }, .{ .name = "kwemu_options", .module = opts } },
    });
}

fn addA64Guest(b: *std.Build, target: std.Build.ResolvedTarget, name: []const u8, src: []const u8) void {
    const mod = b.createModule(.{ .target = target, .optimize = .fast, .link_libc = true });
    mod.addCSourceFile(.{ .file = b.path(src), .flags = &.{ "-std=gnu11", "-Wall", "-fno-vectorize", "-fno-slp-vectorize" } });
    mod.linkSystemLibrary("m", .{});
    const exe = b.addExecutable(.{ .name = b.fmt("a64-{s}", .{name}), .root_module = mod, .linkage = .static });
    const inst = b.addInstallArtifact(exe, .{
        .dest_dir = .{ .override = .{ .custom = "guest" } },
        .dest_sub_path = b.fmt("a64/{s}.elf", .{name}),
    });
    b.getInstallStep().dependOn(&inst.step);
}
