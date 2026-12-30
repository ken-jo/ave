import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  prepareWindowsJob,
  windowsJobLauncherPath,
  windowsJobLauncherState,
  windowsJobSources,
} from "../../scripts/prepare-windows-job.mjs";
import {
  windowsPathKindCompilerCommand, windowsPathKindReceipt, windowsPathKindReceiptPath, verifyWindowsPathKindReceipt,
} from "../../scripts/lib/windows-path-kind-build.mjs";
import { windowsPeImageDigest } from "../../scripts/lib/windows-path-kind-image-digest.mjs";
import { verifyWindowsJobReceipt } from "../../scripts/lib/windows-job-build.mjs";
import { contentHash as sha256 } from "../../src/__tests__/support/content-hash.js";
import { stageWindowsJobCheckout } from "../../src/__tests__/support/windows-job-package-fixture.mjs";
import { pathKindPe } from "../../src/__tests__/support/windows-path-kind-pe.mjs";
import { windowsRustTestIdentity } from "../../src/__tests__/support/windows-rust-test-identity.mjs";

const roots: string[] = [];
const OLD = new Date("2026-01-01T00:00:00Z");
const NEW = new Date("2026-02-01T00:00:00Z");
const LAUNCHER = windowsJobLauncherPath("x64");
const POLICY_READER_FIXTURE = join(dirname(LAUNCHER), "ave-job-policy-reader-test.exe");
const PATH_KIND = join("resources", "windows-path-kind", "x64", "ave-path-kind.exe");
const HOLD_FIXTURE = join("resources", "windows-path-kind", "x64", "ave-path-kind-hold-fixture.exe");
const PATH_FACTS = join(dirname(HOLD_FIXTURE), "ave_path_facts.dll");
const OWNER_CLAIM = join(dirname(HOLD_FIXTURE), "ave-owner-claim.exe");
const GIT_ARCH = join(dirname(HOLD_FIXTURE), "ave-git-arch.exe");
const OWNER_CLAIM_FIXTURE = join(dirname(HOLD_FIXTURE), "ave-owner-claim-fixture.exe");
const NOTIFICATION_CLEANUP = join(dirname(HOLD_FIXTURE), "ave-notification-cleanup.exe");
const NOTIFICATION_CLEANUP_FIXTURE = join(dirname(HOLD_FIXTURE), "ave-notification-cleanup-fixture.exe");
const UNINSTALL_DIALOG_OBSERVER = join(dirname(HOLD_FIXTURE), "ave-uninstall-dialog-observer-fixture.exe");
const OWNER_FLOW_PROBE = join(dirname(HOLD_FIXTURE), "ave-owner-flow-probe-fixture.exe");
const UNINSTALL_DIALOG_PROBE = join(dirname(HOLD_FIXTURE), "ave-uninstall-dialog-probe-fixture.exe");
const NATIVE_TEST_FIXTURE = join(dirname(HOLD_FIXTURE), "ave-native-test-fixture.exe");
const ARGV_ECHO_FIXTURE = join(dirname(HOLD_FIXTURE), "ave-argv-echo-fixture.exe");
const MXC_KERNEL_OBJECTS_PROBE = join(dirname(HOLD_FIXTURE), "ave-mxc-kernel-objects-probe.exe");
const JOB_ROOT_PROBE = join(dirname(HOLD_FIXTURE), "ave-job-root-probe.exe");
const JOB_ROOT_PROBE_FIXTURE = join(dirname(HOLD_FIXTURE), "ave-job-root-probe-fixture.exe");
const RECEIPT = windowsPathKindReceiptPath("x64");
const PIN = 'channel = "1.92.0"\n';
const RUST_INPUTS = ["native/windows-path-kind/src/main.rs", "native/windows-path-kind/Cargo.toml",
  "native/windows-path-kind/Cargo.lock", "scripts/build-windows-path-kind.mjs", "scripts/lib/windows-path-kind-build.mjs"];
const JOB_INPUTS = ["scripts/build-windows-job.mjs", "scripts/lib/windows-job-build.mjs", "native/windows-job/Cargo.toml",
  "native/windows-job/Cargo.lock", "native/windows-job/src/main.rs", "native/windows-job/README.md"];

function stagePathKind(root: string, machine = 0x8664): void {
  const binary = pathKindPe();
  const identity = windowsRustTestIdentity(root);
  const targetDir = "C:\\example\\target";
  const invocation = windowsPathKindCompilerCommand(identity, targetDir, "0123456789abcdef");
  const receipt = windowsPathKindReceipt(root, "x64", { identity, invocation, targetDir }, binary);
  binary.writeUInt16LE(machine, 68);
  mkdirSync(dirname(join(root, PATH_KIND)), { recursive: true });
  writeFileSync(join(root, PATH_KIND), binary);
  const factsInvocation = windowsPathKindCompilerCommand(identity, targetDir, "0123456789abcdef", "ave_path_facts");
  const facts = pathKindPe();
  facts.writeUInt16LE(0x2000, facts.readUInt32LE(60) + 22);
  const pathFacts = windowsPathKindReceipt(root, "x64", { identity, invocation: factsInvocation, targetDir }, facts, "ave_path_facts");
  writeFileSync(join(root, PATH_FACTS), facts);
  const claimInvocation = windowsPathKindCompilerCommand(identity, targetDir, "0123456789abcdef", "ave-owner-claim");
  const ownerClaim = windowsPathKindReceipt(root, "x64", { identity, invocation: claimInvocation, targetDir }, pathKindPe(), "ave-owner-claim");
  const queryInvocation = windowsPathKindCompilerCommand(identity, targetDir, "0123456789abcdef", "ave-git-arch");
  const gitArch = windowsPathKindReceipt(root, "x64", { identity, invocation: queryInvocation, targetDir }, pathKindPe(), "ave-git-arch");
  writeFileSync(join(root, GIT_ARCH), pathKindPe());
  const cleanupInvocation = windowsPathKindCompilerCommand(identity, targetDir, "0123456789abcdef", "ave-notification-cleanup");
  const notificationCleanup = windowsPathKindReceipt(
    root, "x64", { identity, invocation: cleanupInvocation, targetDir }, pathKindPe(), "ave-notification-cleanup",
  );
  writeFileSync(join(root, NOTIFICATION_CLEANUP), pathKindPe());
  writeFileSync(join(root, NOTIFICATION_CLEANUP_FIXTURE), "cleanup fixture");
  const dialogTool = (target: "ave-uninstall-dialog-observer-fixture" | "ave-owner-flow-probe-fixture" | "ave-uninstall-dialog-probe-fixture", path: string) => {
    const toolPe = pathKindPe("user32.dll", false);
    const toolInvocation = windowsPathKindCompilerCommand(identity, targetDir, "0123456789abcdef", target);
    const audited = windowsPathKindReceipt(root, "x64", { identity, invocation: toolInvocation, targetDir }, toolPe, target);
    writeFileSync(join(root, path), toolPe);
    return audited;
  };
  const uninstallDialogObserver = dialogTool("ave-uninstall-dialog-observer-fixture", UNINSTALL_DIALOG_OBSERVER);
  const ownerFlowProbe = dialogTool("ave-owner-flow-probe-fixture", OWNER_FLOW_PROBE);
  const uninstallDialogProbe = dialogTool("ave-uninstall-dialog-probe-fixture", UNINSTALL_DIALOG_PROBE);
  const fixtureTool = (target: "ave-native-test-fixture" | "ave-argv-echo-fixture" | "ave-mxc-kernel-objects-probe"
    | "ave-job-root-probe" | "ave-job-root-probe-fixture", path: string) => {
    const toolPe = pathKindPe();
    const toolInvocation = windowsPathKindCompilerCommand(identity, targetDir, "0123456789abcdef", target);
    const audited = windowsPathKindReceipt(root, "x64", { identity, invocation: toolInvocation, targetDir }, toolPe, target);
    writeFileSync(join(root, path), toolPe);
    return audited;
  };
  const nativeTestFixture = fixtureTool("ave-native-test-fixture", NATIVE_TEST_FIXTURE);
  const argvEchoFixture = fixtureTool("ave-argv-echo-fixture", ARGV_ECHO_FIXTURE);
  const mxcKernelObjectsProbe = fixtureTool("ave-mxc-kernel-objects-probe", MXC_KERNEL_OBJECTS_PROBE);
  const jobRootProbe = fixtureTool("ave-job-root-probe", JOB_ROOT_PROBE);
  const jobRootProbeFixture = fixtureTool("ave-job-root-probe-fixture", JOB_ROOT_PROBE_FIXTURE);
  writeFileSync(join(root, RECEIPT), JSON.stringify({
    ...receipt, ownerClaim, pathFacts, gitArch, notificationCleanup, ownerClaimFixtureSha256: sha256(Buffer.from("claim fixture")),
    notificationCleanupFixtureSha256: sha256(Buffer.from("cleanup fixture")),
    uninstallDialogObserver, ownerFlowProbe, uninstallDialogProbe,
    nativeTestFixture, argvEchoFixture, mxcKernelObjectsProbe, jobRootProbe, jobRootProbeFixture,
  }));
  writeFileSync(join(root, HOLD_FIXTURE), "hold fixture");
  writeFileSync(join(root, OWNER_CLAIM), pathKindPe());
  writeFileSync(join(root, OWNER_CLAIM_FIXTURE), "claim fixture");
}

function write(root: string, relative: string, time: Date): void {
  mkdirSync(dirname(join(root, relative)), { recursive: true });
  writeFileSync(join(root, relative), relative);
  utimesSync(join(root, relative), time, time);
}

function fixtureRoot({ launcher }: { launcher?: Date } = {}): string {
  const root = mkdtempSync(join(tmpdir(), "ave-windows-job-"));
  roots.push(root);
  for (const source of JOB_INPUTS) write(root, source, OLD);
  for (const source of RUST_INPUTS) write(root, source, OLD);
  writeFileSync(join(root, "rust-toolchain.toml"), PIN);
  utimesSync(join(root, "rust-toolchain.toml"), OLD, OLD);
  stagePathKind(root);
  if (launcher) write(root, LAUNCHER, launcher);
  write(root, POLICY_READER_FIXTURE, new Date("2026-04-01T00:00:00Z"));
  return root;
}

function buildStub(root: string, calls: object[]) {
  return (options: { root: string; arch: string; policyReaderFixture: boolean }) => {
    calls.push(options);
    write(root, options.policyReaderFixture ? POLICY_READER_FIXTURE : LAUNCHER, new Date());
  };
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("Windows path helper build", () => {
  it.each([
    ["VCRUNTIME140.dll", false],
    ["api-ms-win-crt-runtime-l1-1-0.dll", true],
    ["ucrtbase", true],
    ["api-ms-win-crt-runtime-l1-1-0", true],
    ["C:/Windows\\System32/ExT-Ms-Win-CrT-Runtime-L1-1-0", true],
    ["C:\\Windows\\System32\\VcRuNtImE140.DlL", false],
    ["C:/Windows/System32/UcRtBaSe.DlL", true],
    ["VCRUNT~1.DLL", true],
    ["KERNEL~1.DLL", false],
    ["unknown.dll", false],
    ["C:/example/KERNEL32.dll", true],
    ["kernel32", true],
    ["kernel32.dll ", true],
  ] as const)("rejects receipt creation and verification for an executable importing %s", (dll, delayed) => {
    const root = fixtureRoot();
    const receipt = JSON.parse(readFileSync(join(root, RECEIPT), "utf8"));
    const binary = pathKindPe(dll, delayed);
    expect.soft(() => windowsPathKindReceipt(root, "x64", receipt, binary)).toThrow(dll);
    receipt.binarySha256 = createHash("sha256").update(binary).digest("hex");
    writeFileSync(join(root, PATH_KIND), binary);
    writeFileSync(join(root, RECEIPT), JSON.stringify(receipt));
    expect(() => verifyWindowsPathKindReceipt(root, "x64")).toThrow(dll);
  });

  it.each([["KERNEL32.dll", false], ["api-ms-win-core-synch-l1-2-0.dll", true]] as const)(
    "accepts the permitted system import %s", (dll, delayed) => {
      const root = fixtureRoot();
      const build = JSON.parse(readFileSync(join(root, RECEIPT), "utf8"));
      const binary = pathKindPe(dll, delayed);
      const receipt = windowsPathKindReceipt(root, "x64", build, binary);
      writeFileSync(join(root, PATH_KIND), binary);
      writeFileSync(join(root, RECEIPT), JSON.stringify({ ...build, ...receipt }));
      verifyWindowsPathKindReceipt(root, "x64");
    },
  );
});

describe("windowsJobLauncherState", () => {
  it("does nothing off Windows, even without a launcher", () => {
    expect(windowsJobLauncherState(fixtureRoot(), { platform: "linux", arch: "x64" }).state).toBe("skip");
  });

  it("reports a missing launcher", () => {
    expect(windowsJobLauncherState(fixtureRoot(), { platform: "win32", arch: "x64" })).toEqual({ state: "missing", launcher: LAUNCHER });
  });

  it("reports a launcher older than a nested crate source or the build recipe as stale", () => {
    const root = fixtureRoot({ launcher: NEW });
    const nested = join("native", "windows-job", "src", "nested", "job.rs");
    write(root, "native/windows-job/src/nested/job.rs", new Date("2026-03-01T00:00:00Z"));
    expect(windowsJobSources(root)).toContain(nested);
    expect(windowsJobLauncherState(root, { platform: "win32", arch: "x64" }))
      .toEqual({ state: "stale", launcher: LAUNCHER, newer: nested });

    for (const recipe of ["scripts/build-windows-job.mjs", "scripts/lib/windows-path-kind-build.mjs", "rust-toolchain.toml"]) {
      const recipeRoot = fixtureRoot({ launcher: NEW });
      utimesSync(join(recipeRoot, recipe), new Date("2026-03-01T00:00:00Z"), new Date("2026-03-01T00:00:00Z"));
      expect(windowsJobLauncherState(recipeRoot, { platform: "win32", arch: "x64" }).state, recipe).toBe("stale");
    }
  });

  it("ignores prose beside the crate", () => {
    const root = fixtureRoot({ launcher: NEW });
    write(root, "native/windows-job/README.md", new Date("2026-03-01T00:00:00Z"));
    expect(windowsJobSources(root)).not.toContain(join("native", "windows-job", "README.md"));
    expect(windowsJobLauncherState(root, { platform: "win32", arch: "x64" }).state).toBe("fresh");
  });

  it("reports a launcher newer than every source as fresh", () => {
    expect(windowsJobLauncherState(fixtureRoot({ launcher: NEW }), { platform: "win32", arch: "x64" }).state).toBe("fresh");
  });

  it("looks for the launcher of the requested architecture", () => {
    const root = fixtureRoot({ launcher: NEW });
    expect(windowsJobLauncherState(root, { platform: "win32", arch: "arm64" }).state).toBe("missing");
  });
});

describe("prepareWindowsJob", () => {
  it.each(["missing", "stale"] as const)("builds a %s policy reader fixture during normal test preparation", (state) => {
    const root = fixtureRoot({ launcher: NEW });
    if (state === "stale") write(root, POLICY_READER_FIXTURE, new Date("2025-12-01T00:00:00Z"));
    else rmSync(join(root, POLICY_READER_FIXTURE));
    const calls: object[] = [];
    prepareWindowsJob({ root, platform: "win32", arch: "x64", buildJob: buildStub(root, calls),
      buildPathKind: () => stagePathKind(root), log: () => {} });
    expect(calls).toEqual([{ root, arch: "x64", policyReaderFixture: true }]);
  });

  it("builds a missing launcher in process for the host architecture", () => {
    const root = fixtureRoot();
    const calls: object[] = [];
    const lines: string[] = [];
    const found = prepareWindowsJob({
      root, platform: "win32", arch: "x64", buildJob: buildStub(root, calls), buildPathKind: () => stagePathKind(root), log: (line) => lines.push(line),
    });
    expect(found.state).toBe("missing");
    expect(calls).toEqual([{ root, arch: "x64", policyReaderFixture: false }]);
    expect(lines).toEqual([`[windows-job] building ${LAUNCHER} (missing)`, `[windows-job] up to date: ${POLICY_READER_FIXTURE}`,
      `[windows-path-kind] building ${PATH_KIND} (fresh build)`]);
  });

  it("rebuilds a stale launcher and names the newer source", () => {
    const root = fixtureRoot({ launcher: OLD });
    write(root, "native/windows-job/src/main.rs", NEW);
    const calls: object[] = [];
    const lines: string[] = [];
    prepareWindowsJob({ root, platform: "win32", arch: "x64", buildJob: buildStub(root, calls), buildPathKind: () => stagePathKind(root), log: (line) => lines.push(line) });
    expect(calls).toHaveLength(1);
    expect(lines).toEqual([`[windows-job] building ${LAUNCHER} (older than ${join("native", "windows-job", "src", "main.rs")})`,
      `[windows-job] up to date: ${POLICY_READER_FIXTURE}`, `[windows-path-kind] building ${PATH_KIND} (fresh build)`]);
  });

  it("skips a fresh launcher without building it", () => {
    const root = fixtureRoot({ launcher: NEW });
    const lines: string[] = [];
    const found = prepareWindowsJob({
      root, platform: "win32", arch: "x64",
      buildJob: () => { throw new Error("must not build"); }, buildPathKind: () => stagePathKind(root), log: (line) => lines.push(line),
    });
    expect(found.state).toBe("fresh");
    expect(lines).toEqual([`[windows-job] up to date: ${LAUNCHER}`, `[windows-job] up to date: ${POLICY_READER_FIXTURE}`,
      `[windows-path-kind] building ${PATH_KIND} (fresh build)`]);
  });

  function shardRoot() {
    const root = fixtureRoot({ launcher: NEW });
    const job = stageWindowsJobCheckout(root);
    const env = {
      AVE_WINDOWS_TEST_PLAN: "windows-plan.json",
      AVE_WINDOWS_JOB_SHA256: job.sha256 as string | undefined,
      AVE_WINDOWS_JOB_RECEIPT_SHA256: job.receiptSha256,
      AVE_WINDOWS_PATH_KIND_SHA256: sha256(readFileSync(join(root, PATH_KIND))) as string | undefined,
      AVE_WINDOWS_PATH_KIND_RECEIPT_SHA256: sha256(readFileSync(join(root, RECEIPT))),
      AVE_WINDOWS_PATH_KIND_HOLD_FIXTURE_SHA256: sha256(readFileSync(join(root, HOLD_FIXTURE))) as string | undefined,
    };
    const prepare = () => prepareWindowsJob({
      root, platform: "win32", arch: "x64", env, log: () => {},
      buildJob: () => { throw new Error("must not build the job launcher"); },
      buildPathKind: () => { throw new Error("must not build the path helper"); },
    });
    return { root, env, prepare };
  }

  it.each(["valid", "missing digest", "substituted binary", "substituted receipt", "missing fixture digest", "substituted fixture", "changed source"] as const)("prepares a shard with a %s path helper input", (input) => {
    const { root, env, prepare } = shardRoot();
    const binary = readFileSync(join(root, PATH_KIND));
    if (input === "missing digest") env.AVE_WINDOWS_PATH_KIND_SHA256 = undefined;
    if (input === "missing fixture digest") env.AVE_WINDOWS_PATH_KIND_HOLD_FIXTURE_SHA256 = undefined;
    if (input === "substituted binary") writeFileSync(join(root, PATH_KIND), Buffer.concat([binary, Buffer.from("changed")]));
    if (input === "substituted receipt") writeFileSync(join(root, RECEIPT), Buffer.concat([readFileSync(join(root, RECEIPT)), Buffer.from("\n")]));
    if (input === "substituted fixture") writeFileSync(join(root, HOLD_FIXTURE), "changed");
    if (input === "changed source") write(root, "native/windows-path-kind/src/extra.rs", OLD);
    const failures = {
      "missing digest": /Missing the producing build's digest/u,
      "substituted binary": /is not the output of the producing build/u,
      "substituted receipt": /is not the output of the producing build/u,
      "missing fixture digest": /Missing the producing build's digest.*ave-path-kind-hold-fixture/u,
      "substituted fixture": /ave-path-kind-hold-fixture.*is not the output of the producing build/u,
      "changed source": /build inputs or binary changed/u,
    };
    if (input === "valid") expect(prepare().state).toBe("fresh");
    else expect(prepare).toThrow(failures[input]);
  });

  it.each(["missing digest", "substituted launcher", "substituted receipt", "substituted fixture", "changed source"] as const)(
    "refuses a shard with a %s job launcher input without Rust", (input) => {
      const { root, env, prepare } = shardRoot();
      if (input === "missing digest") env.AVE_WINDOWS_JOB_SHA256 = undefined;
      if (input === "substituted launcher") writeFileSync(join(root, LAUNCHER), Buffer.concat([readFileSync(join(root, LAUNCHER)), Buffer.from("x")]));
      if (input === "substituted receipt") writeFileSync(join(root, `${LAUNCHER}.build.json`), Buffer.concat([readFileSync(join(root, `${LAUNCHER}.build.json`)), Buffer.from("\n")]));
      if (input === "substituted fixture") writeFileSync(join(root, POLICY_READER_FIXTURE), "changed");
      if (input === "changed source") write(root, "native/windows-job/src/extra.rs", OLD);
      const failures = {
        "missing digest": /Missing the producing build's digest for .*ave-job\.exe/u,
        "substituted launcher": /ave-job\.exe is not the output of the producing build/u,
        "substituted receipt": /ave-job\.exe\.build\.json is not the output of the producing build/u,
        "substituted fixture": /ave-job-policy-reader-test\.exe is not the output of the producing build/u,
        "changed source": /native-source fingerprint does not match this checkout/u,
      };
      expect(prepare).toThrow(failures[input]);
    },
  );

  it("does nothing off Windows", () => {
    const root = fixtureRoot();
    const calls: object[] = [];
    const lines: string[] = [];
    expect(prepareWindowsJob({ root, platform: "darwin", arch: "arm64", buildJob: buildStub(root, calls), buildPathKind: () => stagePathKind(root), log: (line) => lines.push(line) }).state).toBe("skip");
    expect([calls, lines]).toEqual([[], []]);
  });

  it.each(["missing", "missing hold fixture", "old executable", "source", "script", "lockfile", "toolchain", "wrong machine"])("prepares a path classifier with %s changes independently of the job launcher", (change) => {
    const root = fixtureRoot({ launcher: new Date("2026-04-01T00:00:00Z") });
    if (change === "missing") rmSync(join(root, PATH_KIND));
    if (change === "missing hold fixture") rmSync(join(root, HOLD_FIXTURE));
    if (change === "old executable") rmSync(join(root, RECEIPT));
    if (change === "source") write(root, "native/windows-path-kind/src/extra.rs", OLD);
    if (change === "script") writeFileSync(join(root, "scripts/build-windows-path-kind.mjs"), "changed");
    if (change === "lockfile") writeFileSync(join(root, "native/windows-path-kind/Cargo.lock"), "changed");
    if (change === "toolchain") writeFileSync(join(root, "rust-toolchain.toml"), 'channel = "1.92.1"\n');
    if (change === "wrong machine") stagePathKind(root, 0xaa64);
    // The toolchain pin is also a job launcher input; the other changes are path-helper only.
    if (change === "toolchain") utimesSync(join(root, "rust-toolchain.toml"), OLD, OLD);
    const builds: object[] = [];
    prepareWindowsJob({
      root, platform: "win32", arch: "x64", log: () => {},
      buildJob: () => { throw new Error("must not rebuild the job launcher"); },
      buildPathKind: (options) => { builds.push(options); },
    });
    expect(builds).toEqual([{ root, arch: "x64", fixture: true }]);
  });

  it("propagates failure to build the path classifier even with a fresh job launcher", () => {
    const root = fixtureRoot({ launcher: NEW });
    rmSync(join(root, PATH_KIND));
    const options = { root, platform: "win32" as const, arch: "x64", log: () => {} };
    expect(() => prepareWindowsJob({ ...options, buildPathKind: () => { throw new Error("link failed"); } }))
      .toThrow(/link failed.*run: bun run build:windows-path-kind/u);
  });

  it("names the pinned toolchain failure and the manual command when the launcher cannot be built", () => {
    const root = fixtureRoot();
    const run = () => prepareWindowsJob({
      root, platform: "win32", arch: "x64", log: () => {},
      buildJob: () => { throw new Error("Rust 1.92.0 is not installed"); }, buildPathKind: () => stagePathKind(root),
    });
    expect(run).toThrow(`Windows job launcher ${LAUNCHER} build failed: Rust 1.92.0 is not installed. To build manually, run: bun run build:windows-job`);
  });

  it("fails when the build leaves no up-to-date launcher", () => {
    const root = fixtureRoot();
    expect(() => prepareWindowsJob({ root, platform: "win32", arch: "x64", log: () => {}, buildJob: () => {} }))
      .toThrow(`bun run build:windows-job did not produce an up-to-date ${LAUNCHER}`);
  });
});

describe("Windows job launcher preparation wiring", () => {
  it("runs from test:prepare, which every hook test run goes through", () => {
    const scripts = JSON.parse(readFileSync(resolve("package.json"), "utf8")).scripts;
    expect(scripts["test:prepare"]).toContain("node scripts/prepare-windows-job.mjs");
    const runner = readFileSync(resolve("scripts/hooks/run-local-checks.mjs"), "utf8");
    // The hook never calls test:vitest directly; the manual stage runs `test`, whose test:prepare builds it.
    expect(runner).not.toContain('"run", "test:vitest"');
    expect(runner).toContain('runPackageScripts(dir, ["test", "build"]');
  });
});

describe("Windows path helper packaging", () => {
  // Hooks run in one packager process; a child keeps the hooks and their recorded build in one module graph.
  const PACKAGING = [
    "const [lib, digest, hooks, root, bundlePin, archivePin, step, change, jobFixture] = process.argv.slice(1);",
    "const { mkdirSync, readFileSync, writeFileSync } = await import('node:fs');",
    "const { join } = await import('node:path');",
    "const { transformSync } = await import('esbuild');",
    "const { createPackage } = await import('@electron/asar');",
    "const appOutDir = join(root, 'win-unpacked');",
    "const { createHash } = await import('node:crypto');",
    "const { createRequire } = await import('node:module');",
    "const packaging = await import(lib);",
    "const { windowsPeImageDigest } = await import(digest);",
    "const bytes = readFileSync(join(root, 'build.exe'));",
    "const facts = readFileSync(join(root, 'facts.dll'));",
    "const claim = readFileSync(join(root, 'claim.exe'));",
    "const build = { binarySha256: createHash('sha256').update(bytes).digest('hex'), imageSha256: windowsPeImageDigest(bytes), " +
      "pathFactsBinarySha256: createHash('sha256').update(facts).digest('hex'), pathFactsImageSha256: windowsPeImageDigest(facts), " +
      "ownerClaimBinarySha256: createHash('sha256').update(claim).digest('hex'), ownerClaimImageSha256: windowsPeImageDigest(claim) };",
    "const sha256 = text => createHash('sha256').update(text).digest('hex');",
    "const { stageWindowsJobCheckout, windowsJobPe } = await import(jobFixture);",
    "const { sha256: jobSha256, sourceSha256: jobSourceSha256 } = stageWindowsJobCheckout(root, 'x64');",
    "mkdirSync(join(appOutDir, 'resources/windows-job/x64'), { recursive: true });",
    "writeFileSync(join(appOutDir, 'resources/windows-job/x64/ave-job.exe'), windowsJobPe('x64'));",
    "const compile = pin => transformSync('export const runtimePin = __AVE_WINDOWS_PATH_KIND_SHA256__;', { " +
      "format: 'esm', minify: true, define: { __AVE_WINDOWS_PATH_KIND_SHA256__: '__aveWindowsPathKindPin' }, " +
      "banner: [packaging.windowsPathKindBundlePinDeclaration(pin), packaging.windowsOwnerClaimBundlePinDeclaration(build.ownerClaimImageSha256), " +
      "packaging.windowsPathFactsBundlePinDeclaration(build.pathFactsImageSha256), " +
      "'const __aveWindowsJobPin = ' + JSON.stringify(jobSha256) + ';'].join('\\n') }).code;",
    "const bundleDir = join(root, 'dist/src/main');",
    "const bundled = compile(bundlePin); const chunk = compile(bundlePin);",
    "const changeBytes = text => change === 'alter-staging' ? text + '\\nexport const fixture = true;\\n' : text;",
    "const inventory = main => ({ 'main.js': sha256(main), " +
      "...(change === 'omit-chunk' ? {} : { 'chunks/chunk-ABC.js': sha256(chunk) }) });",
    "const pin = { arch: 'x64', imageSha256: windowsPeImageDigest(readFileSync(join(root, 'pin.exe'))), ownerClaimImageSha256: build.ownerClaimImageSha256, pathFactsImageSha256: build.pathFactsImageSha256 };",
    "const receiptPath = join(root, 'receipt.json');",
    "writeFileSync(receiptPath, JSON.stringify({ ...pin, jobSha256, jobSourceSha256, bundleSha256: inventory(bundled) }));",
    "mkdirSync(join(bundleDir, 'chunks'), { recursive: true });",
    "writeFileSync(join(bundleDir, 'main.js'), changeBytes(bundled));",
    "writeFileSync(join(bundleDir, 'chunks/chunk-ABC.js'), chunk);",
    "const manifest = { windowsPathKind: { ...pin, bundleSha256: inventory(changeBytes(bundled)) } };",
    "writeFileSync(join(bundleDir, 'bundle-manifest.json'), JSON.stringify(manifest));",
    "if (change === 'stale-job-source') writeFileSync(join(root, 'native/windows-job/src/main.rs'), 'updated source');",
    "packaging.recordWindowsPathKindPackageBuild({ appOutDir, arch: 'x64', manifest, receiptPath, build, bundleDir, jobRoot: root });",
    "const archiveInput = join(root, 'asar-input');",
    "const archiveBundle = join(archiveInput, 'dist/src/main');",
    "mkdirSync(join(archiveBundle, 'chunks'), { recursive: true });",
    "writeFileSync(join(archiveBundle, 'main.js'), changeBytes(compile(archivePin)));",
    "writeFileSync(join(archiveBundle, 'chunks/chunk-ABC.js'), chunk);",
    "process.noAsar = true;",
    "await createPackage(archiveInput, join(appOutDir, 'resources', 'app.asar'));",
    "const context = { electronPlatformName: 'win32', arch: 1, appOutDir, targets: [], packager: { appInfo: { productFilename: 'Ave' } } };",
    "if (change === 'alter-facts') {",
    "  const different = Buffer.from(facts); different[0x300] ^= 1;",
    "  writeFileSync(join(appOutDir, 'resources/windows-path-kind/x64/ave_path_facts.dll'), different);",
    "}",
    "if (change === 'alter-claim') {",
    "  const different = Buffer.from(claim); different[0x300] ^= 1;",
    "  writeFileSync(join(appOutDir, 'resources/windows-path-kind/x64/ave-owner-claim.exe'), different);",
    "}",
    "if (step === 'pack') packaging.assertPackagedWindowsPathKind(appOutDir, 'x64');",
    "else if (step === 'sign') packaging.assertSignedWindowsPathKind(appOutDir, 'x64');",
    "else if (step === 'smoke' || step === 'rehearsal-smoke') {",
    "  const dir = join(root, 'resources/windows-path-kind/x64');",
    "  mkdirSync(dir, { recursive: true });",
    "  if (step === 'smoke') {",
    "    writeFileSync(join(dir, 'ave-path-kind.exe'), bytes);",
    "    writeFileSync(join(dir, 'ave-owner-claim.exe'), claim);",
    "    writeFileSync(join(dir, 'ave_path_facts.dll'), facts);",
    "  }",
    "  const helperReceipt = join(dir, 'ave-path-kind.exe.build.json');",
    "  writeFileSync(helperReceipt, JSON.stringify({",
    "    binarySha256: build.binarySha256, ownerClaim: { binarySha256: build.ownerClaimBinarySha256 }, pathFacts: { binarySha256: build.pathFactsBinarySha256 }",
    "  }));",
    "  if (step === 'rehearsal-smoke') {",
    "    process.env.AVE_RELEASE_REHEARSAL = '1';",
    "    if (change === 'missing-receipt') delete process.env.AVE_REHEARSAL_WINDOWS_HELPER_RECEIPT;",
    "    else process.env.AVE_REHEARSAL_WINDOWS_HELPER_RECEIPT = helperReceipt;",
    "  }",
    "  packaging.assertWindowsPathKindForSmoke(appOutDir, 'x64', root);",
    "}",
    "else await createRequire(hooks)('./electron-' + step + '.cjs')(context);",
  ].join("\n");

  function signed(image: Buffer): Buffer {
    const result = Buffer.concat([image, Buffer.alloc(16, 0x5a)]);
    result.writeUInt32LE(0x1234, 88 + 64);
    result.writeUInt32LE(image.length, 88 + 112 + 32);
    result.writeUInt32LE(16, 88 + 112 + 36);
    return result;
  }

  function packaging(step: string, {
    packaged, built = pathKindPe(), pin = built, bundlePin = pin, archivePin = bundlePin, change = "",
  }: { packaged: Buffer; built?: Buffer; pin?: Buffer; bundlePin?: Buffer; archivePin?: Buffer; change?: string }) {
    const root = mkdtempSync(join(tmpdir(), "ave-path-kind-package-"));
    roots.push(root);
    const appOutDir = join(root, "win-unpacked");
    const helper = join(appOutDir, "resources", "windows-path-kind", "x64", "ave-path-kind.exe");
    mkdirSync(dirname(helper), { recursive: true });
    writeFileSync(helper, packaged);
    const facts = pathKindPe();
    facts.writeUInt16LE(0x2000, facts.readUInt32LE(60) + 22);
    writeFileSync(join(dirname(helper), "ave_path_facts.dll"), facts);
    writeFileSync(join(root, "facts.dll"), facts);
    const claim = pathKindPe();
    writeFileSync(join(dirname(helper), "ave-owner-claim.exe"), claim);
    writeFileSync(join(root, "claim.exe"), claim);
    writeFileSync(join(root, "build.exe"), built);
    writeFileSync(join(root, "pin.exe"), pin);
    return spawnSync(process.execPath, [
      "--input-type=module", "--eval", PACKAGING,
      pathToFileURL(resolve("scripts/lib/windows-path-kind-package.mjs")).href,
      pathToFileURL(resolve("scripts/lib/windows-path-kind-image-digest.mjs")).href,
      pathToFileURL(resolve("scripts/package.json")).href,
      root, windowsPeImageDigest(bundlePin), windowsPeImageDigest(archivePin), step, change,
      pathToFileURL(resolve("src/__tests__/support/windows-job-package-fixture.mjs")).href,
    ], { encoding: "utf8", windowsHide: true, env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" } });
  }

  const substituted = () => {
    const image = pathKindPe();
    image.write("substituted", 0x300, "ascii");
    return image;
  };

  it("fails the package when a different staged helper reaches the copy after the build", () => {
    const result = packaging("after-pack", { packaged: substituted() });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("The packaged Windows path helper is not the before-pack build");
    const original = packaging("pack", { packaged: pathKindPe() });
    expect(original.status, original.stderr).toBe(0);
  });

  it("accepts the signed build and refuses a signed substitute", () => {
    const accepted = packaging("sign", { packaged: signed(pathKindPe()) });
    expect(accepted.status, accepted.stderr).toBe(0);
    const unsignedChange = packaging("sign", { packaged: substituted() });
    expect(unsignedChange.stderr).toContain("The signed Windows path helper is not the before-pack build");
    const result = packaging("after-sign", { packaged: signed(substituted()) });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("The signed Windows path helper is not the before-pack build");
  });

  it.each(["pack", "sign", "smoke"])("refuses a substituted path library during %s verification", (step) => {
    const result = packaging(step, { packaged: pathKindPe(), change: "alter-facts" });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("Windows path facts library is not the before-pack build");
  });

  it.each(["pack", "sign"])("refuses a substituted owner claim helper during %s verification", (step) => {
    const result = packaging(step, { packaged: pathKindPe(), change: "alter-claim" });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("Windows owner claim helper is not the before-pack build");
  });

  it("checks both helper images before packaged smoke launches", () => {
    const accepted = packaging("smoke", { packaged: signed(pathKindPe()) });
    expect(accepted.status, accepted.stderr).toBe(0);
    const stalePathKind = packaging("smoke", { packaged: substituted() });
    expect(stalePathKind.status).not.toBe(0);
    expect(stalePathKind.stderr).toContain("Windows path helper is not the before-pack build");
    const staleClaim = packaging("smoke", { packaged: pathKindPe(), change: "alter-claim" });
    expect(staleClaim.status).not.toBe(0);
    expect(staleClaim.stderr).toContain("Windows owner claim helper is not the before-pack build");
  });

  it("binds both downloaded unsigned Windows helpers and their bundle pins to the producer receipt", () => {
    const accepted = packaging("rehearsal-smoke", { packaged: pathKindPe() });
    expect(accepted.status, accepted.stderr).toBe(0);
    const missing = packaging("rehearsal-smoke", { packaged: pathKindPe(), change: "missing-receipt" });
    expect(missing.status).not.toBe(0);
    expect(missing.stderr).toContain("Windows rehearsal requires the producing helper receipt");
    for (const options of [
      { packaged: signed(pathKindPe()) },
      { packaged: substituted() },
      { packaged: pathKindPe(), change: "alter-claim" },
    ]) {
      const result = packaging("rehearsal-smoke", options);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("Windows path helpers do not match the producing receipt");
    }
    const unpinned = packaging("rehearsal-smoke", { packaged: pathKindPe(), archivePin: substituted() });
    expect(unpinned.status).not.toBe(0);
    expect(unpinned.stderr).toContain("Archived Windows helper pins do not match the producing receipt");
  });

  it("refuses a fresh build the main bundle does not pin, and a package without a recorded build", () => {
    const unpinned = packaging("pack", { packaged: pathKindPe(), pin: substituted() });
    expect(unpinned.status).not.toBe(0);
    expect(unpinned.stderr).toContain("The main bundle does not pin this x64 Windows path helper build");
    const script = [
      "const { assertPackagedWindowsPathKind } = await import(process.argv[1]);",
      "assertPackagedWindowsPathKind(process.argv[2], 'x64');",
    ].join("\n");
    const unrecorded = spawnSync(process.execPath, ["--input-type=module", "--eval", script,
      pathToFileURL(resolve("scripts/lib/windows-path-kind-package.mjs")).href, join(tmpdir(), "missing-package")],
    { encoding: "utf8", windowsHide: true, env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" } });
    expect(unrecorded.stderr).toContain("No Windows path helper build was recorded for this x64 package");
  });

  it("refuses a stale bundle behind a manifest matching the fresh helper", () => {
    const result = packaging("pack", { packaged: pathKindPe(), bundlePin: substituted() });
    expect(result.stderr).toContain("The main bundle pin does not match the before-pack build");
    expect(result.status).not.toBe(0);
  });

  it("refuses a substituted archived bundle after accepting the build", () => {
    const result = packaging("pack", { packaged: pathKindPe(), archivePin: substituted() });
    expect(result.stderr).toContain("The archived main bundle does not match the before-pack build");
    expect(result.status).not.toBe(0);
  });

  it("refuses staged bundle bytes even when their staged manifest agrees", () => {
    const result = packaging("pack", { packaged: pathKindPe(), change: "alter-staging" });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("The main bundle bytes do not match the producing build");
  });

  it("rejects a previously built bundle after the job helper sources change", () => {
    const result = packaging("pack", { packaged: pathKindPe(), change: "stale-job-source" });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("The Windows job helper native-source fingerprint does not match this checkout");
  });

  it("refuses an archived executable chunk outside the producing build inventory", () => {
    const result = packaging("pack", { packaged: pathKindPe(), change: "omit-chunk" });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("The archived main bundle contains a file missing from the producing build inventory");
  });

  it("wires the packaging hooks to the before-pack build and the producer receipt", () => {
    const beforePack = readFileSync(resolve("scripts/electron-before-pack.cjs"), "utf8");
    expect(beforePack).toContain("const pathKind = buildWindowsPathKind({ root: projectRoot, arch, gitArch });");
    expect(beforePack).toContain("receiptPath: process.env.AVE_WINDOWS_PATH_KIND_BUNDLE_RECEIPT");
    const mainBuild = readFileSync(resolve("scripts/build-main-esbuild.mjs"), "utf8");
    expect(mainBuild).toContain("imageSha256: pathKindSha256, ownerClaimImageSha256: ownerClaimSha256");
    expect(mainBuild).toContain("jobSha256, jobSourceSha256: windowsJob.sourceSha256, bundleSha256");
    expect(mainBuild).toContain('{ flag: "wx", mode: 0o600 }');
  });
});

describe("Windows CI path helper restore", () => {
  const digestNames = ["AVE_WINDOWS_PATH_KIND_SHA256", "AVE_WINDOWS_PATH_KIND_RECEIPT_SHA256",
    "AVE_WINDOWS_PATH_KIND_HOLD_FIXTURE_SHA256", "AVE_WINDOWS_JOB_SHA256", "AVE_WINDOWS_JOB_RECEIPT_SHA256"] as const;
  const queryFailure = join(dirname(LAUNCHER), "ave-job-query-failure.exe");
  const launcherReceipt = `${LAUNCHER}.build.json`;

  function restoreFixture() {
    const root = fixtureRoot();
    const job = stageWindowsJobCheckout(root);
    const inputs = join(root, ".windows-native-inputs");
    const helper = readFileSync(join(root, PATH_KIND));
    const receipt = readFileSync(join(root, RECEIPT));
    const holdFixture = readFileSync(join(root, HOLD_FIXTURE));
    for (const file of [LAUNCHER, launcherReceipt, queryFailure, POLICY_READER_FIXTURE, PATH_KIND, RECEIPT, HOLD_FIXTURE, OWNER_CLAIM, PATH_FACTS, OWNER_CLAIM_FIXTURE, GIT_ARCH,
      NOTIFICATION_CLEANUP, NOTIFICATION_CLEANUP_FIXTURE, UNINSTALL_DIALOG_OBSERVER, OWNER_FLOW_PROBE, UNINSTALL_DIALOG_PROBE,
      NATIVE_TEST_FIXTURE, ARGV_ECHO_FIXTURE, MXC_KERNEL_OBJECTS_PROBE, JOB_ROOT_PROBE, JOB_ROOT_PROBE_FIXTURE]) {
      const target = join(inputs, file);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, file === PATH_KIND ? helper : file === RECEIPT ? receipt : file === HOLD_FIXTURE ? holdFixture
        : readFileSync(join(root, file)));
    }
    for (const file of [PATH_KIND, RECEIPT, HOLD_FIXTURE, LAUNCHER, launcherReceipt, queryFailure, POLICY_READER_FIXTURE]) rmSync(join(root, file));
    const runnerTemp = join(root, "runner-temp");
    const mirror = join(runnerTemp, "python-release-mirror");
    mkdirSync(mirror, { recursive: true });
    writeFileSync(join(mirror, "fixture.tar.gz"), "fixture");
    const restore = (digests: Partial<Record<typeof digestNames[number], string>>) => {
      const env: NodeJS.ProcessEnv = { ...process.env, RUNNER_TEMP: runnerTemp, GITHUB_ENV: join(runnerTemp, "env"), ELECTRON_RUN_AS_NODE: "1", ...digests };
      for (const name of digestNames) if (!(name in digests)) delete env[name];
      return spawnSync(process.execPath, [resolve(".github/scripts/restore-windows-ci-inputs.mjs")], { cwd: root, encoding: "utf8", windowsHide: true, env });
    };
    return { root, inputs, restore, produced: { AVE_WINDOWS_PATH_KIND_SHA256: sha256(helper),
      AVE_WINDOWS_PATH_KIND_RECEIPT_SHA256: sha256(receipt), AVE_WINDOWS_PATH_KIND_HOLD_FIXTURE_SHA256: sha256(holdFixture),
      AVE_WINDOWS_JOB_SHA256: job.sha256, AVE_WINDOWS_JOB_RECEIPT_SHA256: job.receiptSha256 } };
  }

  it.skipIf(process.arch !== "x64")("rejects an independently substituted helper and matching receipt before promoting them", () => {
    const { root, inputs, restore, produced } = restoreFixture();
    const supplied = pathKindPe();
    supplied.write("substituted", 0x300, "ascii");
    const receipt = JSON.parse(readFileSync(join(inputs, RECEIPT), "utf8"));
    writeFileSync(join(inputs, PATH_KIND), supplied);
    writeFileSync(join(inputs, RECEIPT), JSON.stringify({ ...receipt, binarySha256: sha256(supplied) }));
    const result = restore(produced);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("is not the output of the producing build");
    expect(existsSync(join(root, PATH_KIND))).toBe(false);
  });

  it.skipIf(process.arch !== "x64")("refuses a restore without the producing build's digests", () => {
    const { root, restore, produced } = restoreFixture();
    for (const name of digestNames) {
      const result = restore({ ...produced, [name]: "" });
      expect(result.stderr).toContain("Missing the producing build's digest");
    }
    expect(existsSync(join(root, PATH_KIND))).toBe(false);
  });

  it.skipIf(process.arch !== "x64").each([
    ["launcher", LAUNCHER, /ave-job\.exe is not the output of the producing build/u],
    ["query-failure fixture", join(dirname(LAUNCHER), "ave-job-query-failure.exe"), /ave-job-query-failure\.exe is not the output of the producing build/u],
    ["policy reader fixture", POLICY_READER_FIXTURE, /ave-job-policy-reader-test\.exe is not the output of the producing build/u],
  ] as const)("rejects a substituted job %s before promoting any helper", (_name, file, failure) => {
    const { root, inputs, restore, produced } = restoreFixture();
    writeFileSync(join(inputs, file), Buffer.concat([readFileSync(join(inputs, file)), Buffer.from("x")]));
    const result = restore(produced);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(failure);
    expect([existsSync(join(root, PATH_KIND)), existsSync(join(root, LAUNCHER))]).toEqual([false, false]);
  });

  it.skipIf(process.arch !== "x64")("rejects a job launcher whose sources differ from the checkout before promotion", () => {
    const { root, restore, produced } = restoreFixture();
    writeFileSync(join(root, "native/windows-job/src/main.rs"), "changed");
    const result = restore(produced);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("native-source fingerprint does not match this checkout");
    expect(existsSync(join(root, LAUNCHER))).toBe(false);
  });

  it.skipIf(process.arch !== "x64")("rejects a substituted hold fixture before promoting the helper", () => {
    const { root, inputs, restore, produced } = restoreFixture();
    writeFileSync(join(inputs, HOLD_FIXTURE), "substituted fixture");
    const result = restore(produced);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/ave-path-kind-hold-fixture.*is not the output of the producing build/u);
    expect(existsSync(join(root, PATH_KIND))).toBe(false);
  });

  it.skipIf(process.arch !== "x64")("rejects a substituted Git architecture helper before promotion", () => {
    const { root, inputs, restore, produced } = restoreFixture();
    writeFileSync(join(inputs, GIT_ARCH), "substituted helper");
    const result = restore(produced);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("Git architecture helper is not the output of the producing build");
    expect(existsSync(join(root, PATH_KIND))).toBe(false);
  });

  it.skipIf(process.arch !== "x64")("rejects a substituted uninstall dialog observer fixture before promotion", () => {
    const { root, inputs, restore, produced } = restoreFixture();
    writeFileSync(join(inputs, UNINSTALL_DIALOG_OBSERVER), "substituted observer");
    const result = restore(produced);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("uninstall dialog observer fixture is not the output of the producing build");
    expect(existsSync(join(root, PATH_KIND))).toBe(false);
  });

  it.skipIf(process.arch !== "x64").each([
    ["ave-native-test-fixture.exe", NATIVE_TEST_FIXTURE, "Windows native test fixture"],
    ["ave-argv-echo-fixture.exe", ARGV_ECHO_FIXTURE, "Windows argv echo fixture"],
    ["ave-mxc-kernel-objects-probe.exe", MXC_KERNEL_OBJECTS_PROBE, "Windows MXC kernel objects probe"],
    ["ave-job-root-probe.exe", JOB_ROOT_PROBE, "Windows job-root probe"],
    ["ave-job-root-probe-fixture.exe", JOB_ROOT_PROBE_FIXTURE, "Windows job-root probe fixture"],
  ] as const)("rejects a missing or substituted %s before promotion", (_name, file, label) => {
    const substituted = restoreFixture();
    writeFileSync(join(substituted.inputs, file), "substituted fixture");
    const subResult = substituted.restore(substituted.produced);
    expect(subResult.status).not.toBe(0);
    expect(subResult.stderr).toContain(`${label} is not the output of the producing build`);
    expect(existsSync(join(substituted.root, PATH_KIND))).toBe(false);

    const missing = restoreFixture();
    rmSync(join(missing.inputs, file));
    const missResult = missing.restore(missing.produced);
    expect(missResult.status).not.toBe(0);
    expect(existsSync(join(missing.root, PATH_KIND))).toBe(false);
  });

  it.skipIf(process.arch !== "x64")("promotes the original same-run payload", () => {
    const { root, restore, produced } = restoreFixture();
    const result = restore(produced);
    expect(result.status, result.stderr).toBe(0);
    expect(sha256(readFileSync(join(root, PATH_KIND)))).toBe(produced.AVE_WINDOWS_PATH_KIND_SHA256);
    expect(sha256(readFileSync(join(root, HOLD_FIXTURE)))).toBe(produced.AVE_WINDOWS_PATH_KIND_HOLD_FIXTURE_SHA256);
    expect(existsSync(join(root, queryFailure))).toBe(true);
    expect(sha256(readFileSync(join(root, launcherReceipt)))).toBe(produced.AVE_WINDOWS_JOB_RECEIPT_SHA256);
    verifyWindowsPathKindReceipt(root, "x64");
    verifyWindowsJobReceipt(root, "x64", { uploadedFixtures: true });
  });

  it("passes the designated build's digests from the preparation job to both restore steps", () => {
    const workflow = readFileSync(resolve(".github/workflows/ci.yml"), "utf8");
    expect(workflow).toContain("ave/resources/windows-job/x64/ave-job.exe.build.json");
    expect(workflow).toContain(`      path_kind_sha256: \${{ steps.windows-path-kind-build.outputs.binary_sha256 }}`);
    expect(workflow).toContain(`      path_kind_receipt_sha256: \${{ steps.windows-path-kind-build.outputs.receipt_sha256 }}`);
    expect(workflow).toContain(`      path_kind_hold_fixture_sha256: \${{ steps.windows-path-kind-build.outputs.hold_fixture_sha256 }}`);
    expect(workflow).toContain("      - name: Build Windows path helper and fixture\n        id: windows-path-kind-build\n");
    const restore = "        env:\n"
      + `          AVE_WINDOWS_PATH_KIND_SHA256: \${{ needs.windows-native-preparation.outputs.path_kind_sha256 }}\n`
      + `          AVE_WINDOWS_PATH_KIND_RECEIPT_SHA256: \${{ needs.windows-native-preparation.outputs.path_kind_receipt_sha256 }}\n`
      + `          AVE_WINDOWS_PATH_KIND_HOLD_FIXTURE_SHA256: \${{ needs.windows-native-preparation.outputs.path_kind_hold_fixture_sha256 }}\n`
      + `          AVE_WINDOWS_JOB_SHA256: \${{ needs.windows-native-preparation.outputs.job_sha256 }}\n`
      + `          AVE_WINDOWS_JOB_RECEIPT_SHA256: \${{ needs.windows-native-preparation.outputs.job_receipt_sha256 }}\n`
      + "        run: node .github/scripts/restore-windows-ci-inputs.mjs\n";
    expect(workflow.split(restore)).toHaveLength(3);
    expect(workflow).toContain(`      job_sha256: \${{ steps.windows-native-verify.outputs.job_sha256 }}`);
    expect(workflow).toContain(`      job_receipt_sha256: \${{ steps.windows-native-verify.outputs.job_receipt_sha256 }}`);
    const builder = readFileSync(resolve("scripts/build-windows-path-kind.mjs"), "utf8");
    expect(builder).toContain(`binary_sha256=\${binarySha256}\\nreceipt_sha256=\${receiptSha256}\\n`);
    expect(builder).toContain(`hold_fixture_sha256=\${holdFixtureSha256}\\n`);
  });
});

describe("signing-stable Windows helper image digest", () => {
  const SECURITY = 88 + 112 + 32;
  const withTable = (image: Buffer, start = image.length, size = 16, trailing = 0) => {
    const result = Buffer.concat([image, Buffer.alloc(start - image.length), Buffer.alloc(size, 0x5a), Buffer.alloc(trailing)]);
    result.writeUInt32LE(0xbeef, 88 + 64);
    result.writeUInt32LE(start, SECURITY);
    result.writeUInt32LE(size + trailing, SECURITY + 4);
    return result;
  };

  it("keeps the digest across signing and changes it for any image byte", () => {
    const image = pathKindPe();
    const digest = windowsPeImageDigest(image);
    expect(windowsPeImageDigest(withTable(image))).toBe(digest);
    const checksum = Buffer.from(image);
    checksum.writeUInt32LE(7, 88 + 64);
    expect(windowsPeImageDigest(checksum)).toBe(digest);
    for (const offset of [0x208, 72, 0x3ff]) {
      const changed = Buffer.from(image);
      changed[offset] ^= 1;
      expect(windowsPeImageDigest(changed), String(offset)).not.toBe(digest);
    }
    const unaligned = Buffer.concat([image, Buffer.from([1, 2, 3])]);
    expect(windowsPeImageDigest(withTable(unaligned, image.length + 8))).toBe(windowsPeImageDigest(unaligned));
  });

  it("refuses a certificate table that hides image bytes or does not end the file", () => {
    const image = pathKindPe();
    for (const candidate of [
      (() => { const inside = Buffer.from(image); inside.writeUInt32LE(0x200, SECURITY); inside.writeUInt32LE(0x200, SECURITY + 4); return inside; })(), // covers the section
      withTable(image, image.length + 4), // unaligned
      (() => { const extra = withTable(image); extra.writeUInt32LE(8, SECURITY + 4); return extra; })(), // ends before the file
      Buffer.from("MZ not an image"),
    ]) {
      expect(() => windowsPeImageDigest(candidate)).toThrow("not a PE image");
    }
  });
});
