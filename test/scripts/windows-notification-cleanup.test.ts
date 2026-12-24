import { type SpawnSyncReturns, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { windowsNotificationCleanupFixturePath, windowsPathKindReceiptPath } from "../../scripts/lib/windows-path-kind-build.mjs";
import { prepareNotificationRecoveryPair } from "../../scripts/lib/windows-notification-recovery.mjs";
import { readRepoFile } from "../../src/__tests__/test-helpers.js";

const wrapper = "build/uninstall-windows-notification-artifacts.ps1";
const shortcutEvidence = "fixture shortcut evidence";
const productClsid = "{62FD3EFB-B3D2-4235-9402-6979F52C0286}";
const legacyClsid = "{762333EB-F45E-4825-9E7A-61BBADC1AEE6}";
const lockName = ".ave-notification-cleanup.lock";
const quarantineName = (id: string) => `.Ave.ave-uninstall-${id.repeat(32)}.lnk`;

type RegistryValues = Record<string, string | number>;
type RegistryState = { root: RegistryValues | null; server: RegistryValues | null; foreign: RegistryValues | null };
const roles = ["root", "server", "foreign"] as const;

// The fixture executable stores its in-memory registry as `<role>` key lines and
// `<role>\t<name>\t<sz|dword>\t<text>` value lines. `defaultValue` is the unnamed value.
function toFixtureLines(state: RegistryState) {
  const lines: string[] = [];
  for (const role of roles) {
    const values = state[role];
    if (!values) continue;
    lines.push(role);
    for (const [name, value] of Object.entries(values)) {
      const key = name === "defaultValue" ? "" : name;
      lines.push([role, key, typeof value === "number" ? "dword" : "sz", String(value)].join("\t"));
    }
  }
  return `${lines.join("\n")}\n`;
}

function fromFixtureLines(text: string): RegistryState {
  const state: RegistryState = { root: null, server: null, foreign: null };
  for (const line of text.split(/\r?\n/u).filter(Boolean)) {
    const [role, name, kind, value] = line.split("\t") as [(typeof roles)[number], string?, string?, string?];
    state[role] ??= {};
    const values = state[role];
    if (name === undefined) continue;
    values[name === "" ? "defaultValue" : name] = kind === "dword" ? Number(value) : (value ?? "");
  }
  return state;
}

// Stage the source wrapper beside the receipt-bound fixture executable under the production name and pin.
function stageLauncher(directory: string) {
  const receipt = JSON.parse(readFileSync(windowsPathKindReceiptPath(process.arch), "utf8"));
  mkdirSync(directory);
  const script = join(directory, "uninstall-windows-notification-artifacts.ps1");
  const helper = join(directory, "ave-notification-cleanup.exe");
  writeFileSync(script, readRepoFile(wrapper));
  copyFileSync(windowsNotificationCleanupFixturePath(process.arch), helper);
  const pin = createHash("sha256").update(readFileSync(helper)).digest("hex");
  expect(pin, "fixture executable must come from the recorded build").toBe(receipt.notificationCleanupFixtureSha256);
  return { script, helper, pin };
}

function powerShell() {
  const systemRoot = process.env.SystemRoot ?? process.env.WINDIR;
  if (!systemRoot) throw new Error("SystemRoot/WINDIR is required for cleanup fixtures");
  return join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

/** How long one started launcher may take. */
const LAUNCHER_LIMIT_MS = 30_000;
/** A test starts up to two launchers. Its own limit has to be longer, or theirs never applies. */
const PROCESS_TEST = { timeout: 2 * LAUNCHER_LIMIT_MS + 5_000 };

function prepareRegistryFixture(clsid = legacyClsid) {
  // The space checks that the launcher keeps each argument bounded.
  const root = mkdtempSync(join(tmpdir(), "ave toast registry-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const installDir = join(root, "install");
  mkdirSync(installDir);
  const launcher = stageLauncher(join(root, "launcher"));

  const executable = join(installDir, "Ave.exe");
  const marker = join(installDir, ".ave-nsis-per-machine-v1");
  const shortcut = join(installDir, "Ave.lnk");
  const registry = join(root, "registry.state");
  const overlapResult = join(root, "overlap.json");
  const signal = join(root, "product-start.signal");
  writeFileSync(marker, "");
  writeFileSync(shortcut, shortcutEvidence);

  const cleanupArgs = (overrides: Record<string, string | undefined> = {}, script = launcher.script) => {
    const parameters: Record<string, string | undefined> = {
      InstalledExecutable: executable,
      ShortcutName: "Ave",
      AppUserModelId: "ai.example.toast",
      InstallMarker: marker,
      CleanupSha256: launcher.pin,
      ...overrides,
    };
    return [
      "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script,
      ...Object.entries(parameters).flatMap(([name, value]) => value === undefined ? [] : [`-${name}`, value]),
    ];
  };
  const environment = (scenario: string) => ({
    ...process.env,
    AVE_FIXTURE_DIRECTORY: installDir,
    AVE_FIXTURE_CLSID: clsid,
    AVE_FIXTURE_REGISTRY: registry,
    AVE_FIXTURE_OVERLAP_RESULT: overlapResult,
    AVE_FIXTURE_SIGNAL: signal,
    AVE_FIXTURE_SCENARIO: scenario,
  });

  function run(scenario = "", overrides?: Record<string, string | undefined>, script?: string) {
    return spawnSync(powerShell(), cleanupArgs(overrides, script), {
      env: environment(scenario),
      encoding: "utf8",
      timeout: LAUNCHER_LIMIT_MS,
      windowsHide: true,
    });
  }

  async function waitForPause(scenario: string) {
    const child = spawn(powerShell(), cleanupArgs(), { env: environment(scenario), windowsHide: true });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    const closed = new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) =>
      child.on("close", (status) => resolve({ status, stdout, stderr })),
    );
    const deadline = Date.now() + 20_000;
    // The signal names the paused cleanup executable; the launcher waits for it. The file exists before its text does,
    // and an empty text reads as process 0, which on Windows is the process that sends the kill.
    const pausedPid = () => existsSync(signal) ? Number(readFileSync(signal, "utf8")) : 0;
    let pid = pausedPid();
    while (pid === 0 && child.exitCode === null && child.signalCode === null && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      pid = pausedPid();
    }
    expect(pid, `${stdout}\n${stderr}`).toBeGreaterThan(0);
    onTestFinished(() => {
      try { process.kill(pid); } catch {}
      child.kill();
    });
    return { pid, closed };
  }

  async function runPaused(onPaused: () => "provisioned" | "exited", scenario = "product-start") {
    const { closed } = await waitForPause(scenario);
    writeFileSync(`${signal}.tmp`, onPaused());
    renameSync(`${signal}.tmp`, `${signal}.ack`);
    return closed;
  }

  async function interruptAfterShortcutMove() {
    const { pid, closed } = await waitForPause("interrupt-after-move");
    process.kill(pid);
    expect((await closed).status).not.toBe(0);
  }

  const initialState = {
    root: { defaultValue: "Electron Notification Activator", CustomActivator: 1, ForeignValue: "root data" },
    server: { defaultValue: executable, ForeignValue: "server data" },
    foreign: { defaultValue: "subkey data" },
  };
  writeFileSync(registry, toFixtureLines(initialState));

  return {
    run,
    launcher,
    initialState,
    readState: () => fromFixtureLines(readFileSync(registry, "utf8")),
    writeState: (state: RegistryState) => writeFileSync(registry, toFixtureLines(state)),
    removeShortcut: () => unlinkSync(shortcut),
    root,
    installDir,
    runPaused,
    interruptAfterShortcutMove,
    writeShortcut: (content: string) => writeFileSync(shortcut, content),
    readShortcut: () => readFileSync(shortcut, "utf8"),
    quarantineShortcut: () => {
      writeFileSync(join(installDir, quarantineName("1")), readFileSync(shortcut));
      unlinkSync(shortcut);
    },
    shortcuts: () => readdirSync(installDir).filter((file) => file.endsWith(".lnk")),
    readOverlap: () => JSON.parse(readFileSync(overlapResult, "utf8")),
    expectShortcutPreserved: () => {
      expect(readFileSync(shortcut, "utf8")).toBe(shortcutEvidence);
      expect(readdirSync(installDir).filter((file) => file.endsWith(".lnk"))).toEqual(["Ave.lnk"]);
    },
    // A cleanup that deleted registry values keeps the shortcut in quarantine for the next run.
    expectShortcutQuarantined: () => {
      const files = readdirSync(installDir).filter((file) => file.endsWith(".lnk"));
      expect(files).toHaveLength(1);
      expect(files[0]).toMatch(/^\.Ave\.ave-uninstall-[0-9a-f]{32}\.lnk$/);
      expect(readFileSync(join(installDir, files[0]), "utf8")).toBe(shortcutEvidence);
    },
    expectShortcutRemoved: () => {
      expect(readdirSync(installDir).filter((file) => file.endsWith(".lnk"))).toEqual([]);
    },
  };
}

function expectCleanupFailed(result: SpawnSyncReturns<string>, failureDetail: string) {
  expect(result.error).toBeUndefined();
  expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(1);
  expect(result.stderr).toContain(failureDetail);
  expect(result.stdout).toContain('"status":"contract-failed"');
  expect(result.stdout).not.toContain('"status":"verified-absent","artifact":"toast-registration"');
}

function expectCleanupSucceeded(result: { error?: Error; status: number | null; stdout: string; stderr: string }, status = 0) {
  expect(result.error).toBeUndefined();
  expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(status);
  expect(result.stdout).toContain('"status":"verified-absent","artifact":"toast-registration"');
  expect(result.stdout).not.toContain('"artifact":"notification-artifacts"');
}

function expectLauncherRefused(fixture: ReturnType<typeof prepareRegistryFixture>, result: SpawnSyncReturns<string>, detail: string) {
  expect(result.error).toBeUndefined();
  expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(1);
  expect(result.stdout).toContain('{"component":"ave-notification-cleanup","status":"contract-failed","artifact":"notification-artifacts"');
  expect(result.stderr).toContain(`Ave current-user notification artifact cleanup failed: ${detail}`);
  expect(fixture.readState()).toEqual(fixture.initialState);
  fixture.expectShortcutPreserved();
}

function foreignOnly(state: { root: RegistryValues; server: RegistryValues; foreign: RegistryValues }) {
  return {
    root: { ForeignValue: state.root.ForeignValue },
    server: { ForeignValue: state.server.ForeignValue },
    foreign: state.foreign,
  };
}

describe.runIf(process.platform === "win32")("pinned notification cleanup launcher", PROCESS_TEST, () => {
  it("passes each argument to the pinned executable exactly", () => {
    const fixture = prepareRegistryFixture();
    const appUserModelId = 'ai "quoted" \\ value\\';
    const result = fixture.run("echo-arguments", { AppUserModelId: appUserModelId });
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual([
      join(fixture.installDir, "Ave.exe"), "Ave", appUserModelId, join(fixture.installDir, ".ave-nsis-per-machine-v1"),
    ]);
  });

  it.each([
    ["an uppercase pin", (pin: string) => pin.toUpperCase(), "Ave notification cleanup helper pin is invalid"],
    ["a short pin", (pin: string) => pin.slice(1), "Ave notification cleanup helper pin is invalid"],
    ["a different build's pin", () => "0".repeat(64), "Ave notification cleanup helper hash mismatch"],
  ])("refuses %s before launching cleanup", (_label, pin, detail) => {
    const fixture = prepareRegistryFixture();
    expectLauncherRefused(fixture, fixture.run("", { CleanupSha256: pin(fixture.launcher.pin) }), detail);
  });

  it("requires the pin parameter", () => {
    const fixture = prepareRegistryFixture();
    const result = fixture.run("", { CleanupSha256: undefined });
    expect(result.status).not.toBe(0);
    expect(fixture.readState()).toEqual(fixture.initialState);
    fixture.expectShortcutPreserved();
  });

  it("refuses a helper reached through a reparse point and a missing helper", () => {
    const fixture = prepareRegistryFixture();
    const linked = join(fixture.root, "linked");
    symlinkSync(join(fixture.root, "launcher"), linked, "junction");
    // Remove the link itself before the recursive fixture teardown can follow it.
    onTestFinished(() => { if (existsSync(linked)) unlinkSync(linked); });
    const throughLink = fixture.run("", {}, join(linked, "uninstall-windows-notification-artifacts.ps1"));
    expectLauncherRefused(fixture, throughLink, "Ave notification cleanup helper path contains a reparse point");
    unlinkSync(linked);

    rmSync(fixture.launcher.helper);
    const missing = fixture.run();
    expectLauncherRefused(fixture, missing, "");
    // The framework message is localized; it names the missing helper path.
    expect(missing.stderr).toContain(fixture.launcher.helper);
  });

  it("refuses an installation that does not match the fixed marker contract", () => {
    const fixture = prepareRegistryFixture();
    expectLauncherRefused(
      fixture,
      fixture.run("", { InstallMarker: join(fixture.root, ".ave-nsis-per-machine-v1") }),
      "InstallMarker must be the fixed NSIS marker under the install directory",
    );
  });

  it("reports an unexpected cleanup result as a failure", () => {
    const fixture = prepareRegistryFixture();
    expectLauncherRefused(fixture, fixture.run("unexpected-exit"), "the native notification cleanup returned an unexpected result: 3");
  });
});

describe.runIf(process.platform === "win32")("smoke failure recovery pair", PROCESS_TEST, () => {
  const defaultTarget = process.arch === "arm64" ? "aarch64-pc-windows-msvc" : "x86_64-pc-windows-msvc";
  // Mirrors the rehearsal handoff: the producing receipt and the retained executable with its binding.
  function handedOff(
    fixture: ReturnType<typeof prepareRegistryFixture>,
    receiptDigest: string | undefined,
    bound = receiptDigest,
    target: string | null = defaultTarget,
  ) {
    const receiptDirectory = join(fixture.root, "receipt");
    const recovery = join(fixture.root, "recovery");
    mkdirSync(receiptDirectory);
    mkdirSync(recovery);
    const receipt = join(receiptDirectory, "ave-path-kind.exe.build.json");
    writeFileSync(receipt, JSON.stringify({
      identity: target === null ? undefined : { target },
      notificationCleanup: receiptDigest === undefined ? undefined : { binarySha256: receiptDigest },
    }));
    copyFileSync(fixture.launcher.helper, join(recovery, "ave-notification-cleanup.exe"));
    const receiptSha256 = createHash("sha256").update(readFileSync(receipt)).digest("hex");
    writeFileSync(join(recovery, "binding.json"), JSON.stringify({ receiptSha256, sha256: bound }));
    return {
      AVE_RELEASE_REHEARSAL: "1", AVE_REHEARSAL_WINDOWS_HELPER_RECEIPT: receipt, AVE_REHEARSAL_WINDOWS_NOTIFICATION_RECOVERY: recovery,
    };
  }

  it("runs cleanup through the wrapper beside the producing build's executable", () => {
    const fixture = prepareRegistryFixture();
    const pair = prepareNotificationRecoveryPair({ env: handedOff(fixture, fixture.launcher.pin) });
    onTestFinished(() => rmSync(pair.directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
    expectCleanupSucceeded(fixture.run("", { CleanupSha256: pair.sha256 }, pair.script));
    expect(fixture.readState()).toEqual(foreignOnly(fixture.initialState));
  });

  it.each([
    ["a different executable", "0".repeat(64), undefined, "notification failure recovery executable is not the producing build's output"],
    ["a receipt without the cleanup digest", undefined, undefined, "notification failure recovery has no producing-build digest"],
    ["a binding to another receipt digest", "0".repeat(64), "1".repeat(64), "notification failure recovery executable is not bound to the producing receipt"],
  ])("refuses %s", (_label, digest, bound, message) => {
    const fixture = prepareRegistryFixture();
    expect(() => prepareNotificationRecoveryPair({ env: handedOff(fixture, digest, bound ?? digest) })).toThrow(message);
  });

  it("refuses a missing or conflicting recovery architecture", () => {
    const fixture = prepareRegistryFixture();
    expect(() => prepareNotificationRecoveryPair({ env: handedOff(fixture, fixture.launcher.pin, fixture.launcher.pin, null) }))
      .toThrow("notification failure recovery requires an explicit build arch or receipt target");
    expect(() => prepareNotificationRecoveryPair({ env: {} }))
      .toThrow("notification failure recovery requires an explicit build arch or receipt target");
    const conflict = prepareRegistryFixture();
    const otherArch = process.arch === "arm64" ? "x64" : "arm64";
    expect(() => prepareNotificationRecoveryPair({ arch: otherArch, env: handedOff(conflict, conflict.launcher.pin) }))
      .toThrow("notification failure recovery arch does not match the producing receipt");
  });

  it("requires the producing receipt and executable in the rehearsal", () => {
    expect(() => prepareNotificationRecoveryPair({ env: { AVE_RELEASE_REHEARSAL: "1" } }))
      .toThrow("notification failure recovery requires the producing helper receipt and executable");
  });
});

describe("current-user toast cleanup", PROCESS_TEST, () => {
  it.runIf(process.platform === "win32").each([
    ["value read throws", "read-error", "fixture denied the value read"],
    ["a delete silently leaves a value", "delete-noop", "CustomActivator"],
  ])("fails and keeps the owned shortcut when %s", (_label, scenario, failureDetail) => {
    const fixture = prepareRegistryFixture();
    const result = fixture.run(scenario);
    expect(result.stderr).toContain(`fixture exercised ${scenario}`);
    expectCleanupFailed(result, failureDetail);
    if (scenario === "read-error") fixture.expectShortcutPreserved();
    else fixture.expectShortcutQuarantined();
  });

  it.runIf(process.platform === "win32")("keeps an incomplete legacy registration on retry after a partial registry delete", () => {
    const fixture = prepareRegistryFixture();
    const first = fixture.run("delete-error");
    expect(first.stderr).toContain("fixture exercised delete-error");
    expectCleanupFailed(first, "fixture denied deleting CustomActivator");
    fixture.expectShortcutQuarantined();
    const remaining = {
      ...fixture.initialState,
      server: { ForeignValue: fixture.initialState.server.ForeignValue },
    };
    expect(fixture.readState()).toEqual(remaining);

    expectCleanupFailed(fixture.run(), "incomplete Ave toast registration");
    expect(fixture.readState()).toEqual(remaining);
    fixture.expectShortcutQuarantined();
  });

  it.runIf(process.platform === "win32")("recovers product ownership on retry after a partial delete without a shortcut", () => {
    const fixture = prepareRegistryFixture(productClsid);
    fixture.removeShortcut();
    expectCleanupFailed(fixture.run("delete-error"), "fixture denied deleting CustomActivator");
    expect(fixture.readState()).toEqual({
      ...fixture.initialState,
      server: { ForeignValue: fixture.initialState.server.ForeignValue },
    });

    const retry = fixture.run();
    expect(retry.error).toBeUndefined();
    expect(retry.status, `${retry.stdout}\n${retry.stderr}`).toBe(0);
    expect(fixture.readState()).toEqual(foreignOnly(fixture.initialState));
  });

  it.runIf(process.platform === "win32")("preserves a pre-existing nonempty cleanup lock byte for byte", () => {
    const fixture = prepareRegistryFixture();
    const lock = join(fixture.installDir, lockName);
    const sentinel = Buffer.from([0x00, 0x41, 0xff, 0x0a]);
    writeFileSync(lock, sentinel);

    const result = fixture.run();
    expect(existsSync(lock), "pre-existing lock file was deleted").toBe(true);
    expect(readFileSync(lock)).toEqual(sentinel);
    expectCleanupFailed(result, "notification cleanup lock path is occupied");
    expect(fixture.readState()).toEqual(fixture.initialState);
    fixture.expectShortcutPreserved();
  });

  it.runIf(process.platform === "win32")("retains legacy ownership when another cleanup overlaps quarantine", () => {
    const fixture = prepareRegistryFixture();
    expectCleanupFailed(fixture.run("overlap"), "fixture stopped the first cleanup");
    const overlap = fixture.readOverlap();
    expect(overlap.evidence).toBe(shortcutEvidence);
    expect(overlap.status, overlap.output).toBe(1);
    expect(overlap.output).toContain("notification cleanup lock path is occupied");
    expect(overlap.output).toContain('"status":"contract-failed"');
    expect(overlap.output).not.toContain('"status":"verified-absent","artifact":"toast-registration"');
    expect(fixture.readState()).toEqual({
      ...fixture.initialState,
      server: { ForeignValue: fixture.initialState.server.ForeignValue },
    });
    fixture.expectShortcutQuarantined();
  });

  it.runIf(process.platform === "win32")("resumes a complete legacy registration left with an owned shortcut in quarantine", () => {
    const fixture = prepareRegistryFixture();
    fixture.quarantineShortcut();

    const result = fixture.run();
    expectCleanupSucceeded(result);
    expect(result.stdout).toContain(quarantineName("1"));
    expect(fixture.readState()).toEqual(foreignOnly(fixture.initialState));
    fixture.expectShortcutRemoved();
  });

  it.runIf(process.platform === "win32")("keeps a partial legacy value when cleanup was interrupted immediately after the shortcut move", async () => {
    const fixture = prepareRegistryFixture();
    const state = { root: { CustomActivator: 1 }, server: null, foreign: null };
    fixture.writeState(state);

    await fixture.interruptAfterShortcutMove();
    fixture.expectShortcutQuarantined();
    expect(fixture.readState()).toEqual(state);
    expect(existsSync(join(fixture.installDir, lockName))).toBe(false);

    expectCleanupFailed(fixture.run(), "incomplete Ave toast registration");
    expect(fixture.readState()).toEqual(state);
    fixture.expectShortcutQuarantined();
  });

  it.runIf(process.platform === "win32")("resumes the quarantined shortcut when the product recreated the original", () => {
    const fixture = prepareRegistryFixture();
    fixture.quarantineShortcut();
    fixture.writeShortcut("fixture product shortcut");

    expectCleanupSucceeded(fixture.run());
    expect(fixture.readState()).toEqual(foreignOnly(fixture.initialState));
    fixture.expectShortcutRemoved();
  });

  it.runIf(process.platform === "win32")("resumes the quarantined shortcut and preserves a foreign file at its original path", () => {
    const fixture = prepareRegistryFixture();
    fixture.quarantineShortcut();
    fixture.writeShortcut("fixture foreign shortcut");

    const result = fixture.run();
    expectCleanupSucceeded(result);
    expect(result.stdout).toContain("preserved different-target shortcut");
    expect(fixture.readState()).toEqual(foreignOnly(fixture.initialState));
    expect(fixture.shortcuts()).toEqual(["Ave.lnk"]);
    expect(fixture.readShortcut()).toBe("fixture foreign shortcut");
  });

  it.runIf(process.platform === "win32").each([
    ["changes the contents", "change-shortcut-contents", "fixture foreign shortcut"],
    ["replaces the file with identical contents", "replace-shortcut-file", shortcutEvidence],
  ])("preserves the resumed shortcut when a writer %s after the final ownership read", (_label, scenario, expectedBytes) => {
    const fixture = prepareRegistryFixture();
    fixture.quarantineShortcut();

    const result = fixture.run(scenario);
    expect(result.error).toBeUndefined();
    expect(result.stderr).toContain(`fixture exercised ${scenario}`);
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(1);
    expect(result.stderr).toContain("the quarantined shortcut changed before deletion");
    expect(readFileSync(join(fixture.installDir, quarantineName("1")), "utf8")).toBe(expectedBytes);
    expect(result.stdout).not.toContain('"status":"removed","artifact":"shortcut"');
  });

  it.runIf(process.platform === "win32")("leaves a byte-identical replacement parked on failure before any registry delete", () => {
    const fixture = prepareRegistryFixture();
    const state = foreignOnly(fixture.initialState);
    fixture.writeState(state);

    const result = fixture.run("replace-shortcut-file");
    expect(result.error).toBeUndefined();
    expect(result.stderr).toContain("fixture exercised replace-shortcut-file");
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(1);
    expect(result.stderr).toContain("the quarantined shortcut changed before deletion");
    expect(fixture.readState()).toEqual(state);
    expect(existsSync(join(fixture.installDir, "Ave.lnk"))).toBe(false);
    fixture.expectShortcutQuarantined();
    expect(result.stdout).toContain('"status":"contract-failed","artifact":"shortcut-quarantine"');
    expect(result.stdout).toContain("the quarantined shortcut changed before restoration");
  });

  it.runIf(process.platform === "win32")("reports unattributable quarantine entries without touching them or blocking cleanup", () => {
    const fixture = prepareRegistryFixture();
    const directory = join(fixture.installDir, quarantineName("a"));
    const unreadable = join(fixture.installDir, quarantineName("b"));
    mkdirSync(directory);
    writeFileSync(join(directory, "kept.txt"), "unrelated");
    writeFileSync(unreadable, "not a fixture shortcut");
    const expectEntriesUntouched = () => {
      expect(fixture.shortcuts().sort()).toEqual([quarantineName("a"), quarantineName("b")]);
      expect(readFileSync(join(directory, "kept.txt"), "utf8")).toBe("unrelated");
      expect(readFileSync(unreadable, "utf8")).toBe("not a fixture shortcut");
    };

    for (const result of [fixture.run(), fixture.run()]) {
      expectCleanupSucceeded(result, 2);
      expect(result.stdout.match(/"status":"foreign-preserved","artifact":"shortcut-quarantine"/g)).toHaveLength(2);
      expect(fixture.readState()).toEqual(foreignOnly(fixture.initialState));
      expectEntriesUntouched();
    }

    // A real failure still outranks the report-only exit.
    fixture.writeState(fixture.initialState);
    fixture.writeShortcut(shortcutEvidence);
    expectCleanupFailed(fixture.run("read-error"), "fixture denied the value read");
    expect(fixture.readState()).toEqual(fixture.initialState);
    expect(fixture.readShortcut()).toBe(shortcutEvidence);
  });

  it.runIf(process.platform === "win32")("keeps shortcut evidence when the final registry read fails", () => {
    const fixture = prepareRegistryFixture();
    const result = fixture.run("final-read-error");
    expectCleanupFailed(result, "fixture denied the final scan read");
    expect(result.stderr).toContain("fixture exercised final-read-error");
    fixture.expectShortcutQuarantined();
  });

  it.runIf(process.platform === "win32")("holds a lock that stops an Ave start during the last registry scan from provisioning", async () => {
    const { isWindowsNotificationCleanupInProgress } = await import("../../src/main/windows-notification-cleanup-lock.js");
    const fixture = prepareRegistryFixture();
    expect(isWindowsNotificationCleanupInProgress(fixture.installDir)).toBe(false);

    // The fixture stands in for the provisioning that follows the real startup probe.
    let lockSeen: boolean | undefined;
    const result = await fixture.runPaused(() => {
      lockSeen = isWindowsNotificationCleanupInProgress(fixture.installDir);
      return lockSeen ? "exited" : "provisioned";
    });

    expectCleanupSucceeded(result);
    expect(fixture.readState()).toEqual(foreignOnly(fixture.initialState));
    expect(lockSeen).toBe(true);
    fixture.expectShortcutRemoved();
    expect(isWindowsNotificationCleanupInProgress(fixture.installDir)).toBe(false);
    expect(existsSync(join(fixture.installDir, lockName))).toBe(false);
  });

  it.runIf(process.platform === "win32")("allows startup when an unrelated process holds a foreign lock file exclusively", async () => {
    const { isWindowsNotificationCleanupInProgress } = await import("../../src/main/windows-notification-cleanup-lock.js");
    const fixture = prepareRegistryFixture();
    writeFileSync(join(fixture.installDir, lockName), "foreign file");

    const result = await fixture.runPaused(
      () => isWindowsNotificationCleanupInProgress(fixture.installDir) ? "exited" : "provisioned",
      "unrelated-lock",
    );
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe("provisioned");
  });

  it("uses the lock name that the product startup probes before provisioning", async () => {
    const lock = await import("../../src/main/windows-notification-cleanup-lock.js");
    expect(lock.WINDOWS_NOTIFICATION_CLEANUP_LOCK).toBe(lockName);
    expect(readRepoFile("native/windows-path-kind/src/notification/files.rs"))
      .toContain(`pub const LOCK_NAME: &str = "${lockName}";`);
    const boot = readRepoFile("src/main/early-boot-env.ts");
    const probe = boot.indexOf('isWindowsNotificationCleanupInProgress(app.getPath("appData"))');
    expect(probe).toBeGreaterThan(-1);
    expect(probe).toBeLessThan(boot.indexOf("app.setToastActivatorCLSID("));
  });

  it.runIf(process.platform === "win32").each([
    ["a complete legacy registration", legacyClsid],
    ["a partial product registration without a shortcut", productClsid],
  ])("preserves a foreign value that replaces a slot during deletion of %s", (_label, clsid) => {
    const fixture = prepareRegistryFixture(clsid);
    if (clsid === productClsid) {
      fixture.removeShortcut();
      fixture.writeState({
        ...fixture.initialState,
        root: { CustomActivator: 1, ForeignValue: fixture.initialState.root.ForeignValue },
      });
    }
    const current = fixture.readState();
    const replaced = {
      ...current,
      root: { ...current.root, CustomActivator: "foreign data" },
      server: { ForeignValue: fixture.initialState.server.ForeignValue },
    };

    const result = fixture.run("foreign-replace");
    expect(result.stderr).toContain("fixture exercised foreign-replace");
    expectCleanupFailed(result, "the CustomActivator registration slot changed to a foreign value before deletion");
    expect(fixture.readState()).toEqual(replaced);
    if (clsid === legacyClsid) fixture.expectShortcutQuarantined();

    // A later cleanup never deletes the replacement; beside a remaining owned slot it fails closed.
    const retry = fixture.run();
    if (clsid === legacyClsid) {
      expectCleanupFailed(retry, "contains a foreign value in a registration slot");
      fixture.expectShortcutQuarantined();
    } else {
      expectCleanupSucceeded(retry);
    }
    expect(fixture.readState()).toEqual(replaced);
  });

  it.runIf(process.platform === "win32").each([
    ["invoking user still has an Ave process", "app-running", "Ave is still running"],
    ["Ave process owner cannot be verified", "owner-lookup-error", "could not verify the owner"],
  ])("fails before mutation when the %s", (_label, scenario, detail) => {
    const fixture = prepareRegistryFixture();
    expectCleanupFailed(fixture.run(scenario), detail);
    expect(fixture.readState()).toEqual(fixture.initialState);
    fixture.expectShortcutPreserved();
  });

  it.runIf(process.platform === "win32").each(["root default", "CustomActivator", "server default"])(
    "removes the lone product %s without a shortcut",
    (slot) => {
      const fixture = prepareRegistryFixture(productClsid);
      fixture.removeShortcut();
      const foreign = {
        root: { ForeignValue: fixture.initialState.root.ForeignValue },
        server: slot === "server default" ? { ForeignValue: fixture.initialState.server.ForeignValue } : null,
        foreign: fixture.initialState.foreign,
      };
      fixture.writeState({
        ...foreign,
        root: {
          ...foreign.root,
          ...(slot === "root default" ? { defaultValue: fixture.initialState.root.defaultValue } : {}),
          ...(slot === "CustomActivator" ? { CustomActivator: 1 } : {}),
        },
        server: slot === "server default" ? fixture.initialState.server : null,
      });

      const result = fixture.run();
      expect(result.error).toBeUndefined();
      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
      expect(fixture.readState()).toEqual(foreign);
    },
  );

  it.runIf(process.platform === "win32")("preserves a foreign product slot with the shortcut on failure", () => {
    const fixture = prepareRegistryFixture(productClsid);
    const state = { ...fixture.initialState, root: { ...fixture.initialState.root, CustomActivator: "1" } };
    fixture.writeState(state);
    expectCleanupFailed(fixture.run(), "contains a foreign value in a registration slot");
    expect(fixture.readState()).toEqual(state);
    fixture.expectShortcutPreserved();
  });

  it.runIf(process.platform === "win32").each(["root default", "CustomActivator", "server default"])(
    "fails closed when only the owned %s survives",
    (slot) => {
      const fixture = prepareRegistryFixture();
      const state = {
        root: {
          ForeignValue: fixture.initialState.root.ForeignValue,
          ...(slot === "root default" ? { defaultValue: fixture.initialState.root.defaultValue } : {}),
          ...(slot === "CustomActivator" ? { CustomActivator: 1 } : {}),
        },
        server: slot === "server default" ? fixture.initialState.server : null,
        foreign: fixture.initialState.foreign,
      };
      fixture.writeState(state);

      expectCleanupFailed(fixture.run(), "incomplete Ave toast registration");
      expect(fixture.readState()).toEqual(state);
      fixture.expectShortcutPreserved();
    },
  );

  it.runIf(process.platform === "win32")("preserves foreign values and subkeys after exact cleanup", () => {
    const fixture = prepareRegistryFixture();
    const result = fixture.run("other-user-app");

    expect(result.error).toBeUndefined();
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(result.stdout).toContain('"status":"verified-absent","artifact":"toast-registration"');
    expect(fixture.readState()).toEqual(foreignOnly(fixture.initialState));
    fixture.expectShortcutRemoved();
  });

  it("matches registrations at the product CLSID the app pins", () => {
    const boot = readRepoFile("src/main/early-boot-env.ts");
    const pinnedClsid = boot.match(/const WINDOWS_TOAST_ACTIVATOR_CLSID =\s*"([^"]+)"/)?.[1];
    expect(pinnedClsid).toBe(productClsid);
    expect(readRepoFile("native/windows-path-kind/src/notification/mod.rs"))
      .toContain(`pub const PRODUCT_CLSID: &str = "${pinnedClsid}";`);
  });

  it("allows empty keys in the smoke postcondition", () => {
    const smoke = readRepoFile("scripts/smoke-windows-nsis-installer.mjs");
    expect(smoke).toMatch(
      /if \(\s+rootDefault\.valueExists \|\|\s+customActivator\.valueExists \|\|\s+localServer\.valueExists\s+\) \{\s+registrations\.push/,
    );
  });
});
