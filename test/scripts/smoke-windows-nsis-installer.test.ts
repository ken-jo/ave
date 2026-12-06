import { spawnSync } from "node:child_process";
import { windowsPowerShellEnv } from "../../src/shared/windows-powershell-env.js";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  realpathSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { describe, expect, it, type TestContext, vi } from "vitest";
import { assertIsolatedWindowsJobProfile } from "../../.github/scripts/isolate-job-home.mjs";
import { readRepoFile } from "../../src/__tests__/test-helpers.js";

import {
  LEGACY_SANDBOX_STATE_SCRIPT,
  assertDisposableSmokeGate,
  assertLimitedUninstallResult,
  assertUninstallDialogReport,
  assertRuntimeNotificationArtifactsRemoved,
  FOREIGN_PROTOCOL_FIXTURE_SCRIPT,
  buildPowerShellScript,
  captureOutputChunk,
  isExactProtocolCommand,
  isExactProtocolIcon,
  isOwnedRuntimeShortcut,
  MAX_OUTPUT_CHARS,
  normalizeToastActivatorClsid,
  OWNED_PROTOCOL_FIXTURE_SCRIPT,
  parseExecutableFromCommand,
  parseJsonProcessResult,
  REGISTRY_KEY_DELETED_ERROR,
  REGISTRY_PENDING_DELETION_SETTLE_MS,
  REGISTRY_QUERY_SCRIPT,
  REPLACE_TOAST_SERVER_DEFAULT_SCRIPT,
  settleRegistryPendingDeletion,
  validateRegistryQueryResult,
  waitForExactUninstallRegistrationRemoved,
} from "../../scripts/smoke-windows-nsis-installer.mjs";

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    lstatSync: vi.fn(fs.lstatSync),
    realpathSync: Object.assign(fs.realpathSync.bind(fs), { native: vi.fn(fs.realpathSync.native) }),
  };
});

describe("uninstall dialog observations", () => {
  const confirmation = { kind: "confirmation", visible: true, topmost: true };

  it("accepts GUI confirmation with no data question", () => {
    expect(() => assertUninstallDialogReport({ dialogs: [confirmation] }, { gui: true })).not.toThrow();
  });

  it("accepts silent uninstall without any dialogs", () => {
    expect(() => assertUninstallDialogReport({ dialogs: [] }, { gui: false })).not.toThrow();
  });

  it.each([true, false])("rejects any data question when GUI=%s", gui => {
    expect(() => assertUninstallDialogReport({ dialogs: [confirmation, { kind: "data" }] }, { gui })).toThrow(/unexpected data prompt/);
  });

  it("requires the GUI confirmation", () => {
    expect(() => assertUninstallDialogReport({ dialogs: [] }, { gui: true })).toThrow(/unexpected uninstall dialogs/);
  });

  it("rejects dialogs in silent mode", () => {
    expect(() => assertUninstallDialogReport({ dialogs: [confirmation] }, { gui: false })).toThrow(/unexpected uninstall dialogs/);
  });

  it.each([{ topmost: false }, { visible: false }])("rejects hidden confirmation evidence %j", change => {
    expect(() => assertUninstallDialogReport({ dialogs: [{ ...confirmation, ...change }] }, { gui: true })).toThrow(/visible and topmost/);
  });

  it("propagates observer failures", () => {
    expect(() => assertUninstallDialogReport({ error: "hook failed", dialogs: [] }, { gui: true })).toThrow(/hook failed/);
  });

  it("observes GUI and silent paths and checks preserved data", () => {
    const smoke = readRepoFile("scripts/smoke-windows-nsis-installer.mjs");
    expect(smoke).toContain('await runLimitedUninstaller(machineInstall, args.filter((arg) => arg !== "/S"), timeoutMs, true)');
    expect(smoke).toContain('await runLimitedUninstaller(machineInstall, args, timeoutMs)');
    expect(smoke).toContain("assertUninstallDialogReport(observed.report, { gui: gui === true })");
    expect(smoke).toMatch(/assertUserDataTargetsExist\(\);\s+assertUninstallDialogReport/);
    expect(smoke).toContain("dataState");
    expect(smoke).not.toContain("guiReply");
    const observer = readRepoFile("scripts/lib/windows-uninstall-dialog-observer.cs");
    expect(observer).toContain("SetWinEventHook");
    expect(observer).toContain("QueryFullProcessImageName");
    expect(observer).toContain("identity.User.Value == ownerSid");
    expect(observer).toContain('answer = data ? "No" : "OK"');
    expect(observer).toContain('IsWindowVisible(child)');
    expect(observer).toContain('IsWindowEnabled(button)');
    expect(observer).not.toContain("Thread.Sleep");
  });
});

const WINDOWS_UNINSTALL_REGISTRY_PATH =
  "SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall";

function runWithIsolatedInstallerProfile(
  run: () => void,
  env: NodeJS.ProcessEnv,
  skip: (note: string) => void,
) {
  if (env.CI === undefined && env.GITHUB_ACTIONS === undefined && env.AVE_LIVE_REGISTRY_TESTS === undefined) {
    return skip("Live installer tests only run in the Windows CI shard");
  }
  assertIsolatedWindowsJobProfile(env);
  // The opt-in prevents accidental local runs. Deliberate spoofing is outside this guard.
  if (env.AVE_LIVE_REGISTRY_TESTS === undefined) {
    return skip("Live installer tests require opt-in from the Windows CI shard");
  }
  if (env.AVE_LIVE_REGISTRY_TESTS !== "1") {
    throw new Error("Live installer tests require AVE_LIVE_REGISTRY_TESTS=1 from the Windows CI shard");
  }
  run();
}

function isolatedWindowsInstallerTest(
  name: string,
  run: (context: TestContext) => void,
  timeout?: number,
) {
  it.runIf(process.platform === "win32")(
    name,
    (context) => runWithIsolatedInstallerProfile(() => run(context), process.env, context.skip),
    timeout,
  );
}

const ISOLATED_PROFILE_ENV = {
  GITHUB_ACTIONS: "true",
  RUNNER_ENVIRONMENT: "github-hosted",
  RUNNER_OS: "Windows",
  SystemRoot: "C:\\Windows",
  AVE_CI_JOB_ROOT: "C:\\ave-ci-abc123",
  AVE_CI_JOB_ROOT_IDENTITY: "1:2:3",
  USERPROFILE: "C:\\ave-ci-abc123\\home",
  HOME: "C:\\ave-ci-abc123\\home",
  APPDATA: "C:\\ave-ci-abc123\\home\\app-data",
  LOCALAPPDATA: "C:\\ave-ci-abc123\\home\\local-app-data",
};

it.each([
  ["RUNNER_ENVIRONMENT", "self-hosted", /require a hosted Windows CI runner/],
  ["AVE_CI_JOB_ROOT_IDENTITY", undefined, /AVE_CI_JOB_ROOT_IDENTITY/],
  ["AVE_CI_JOB_ROOT_IDENTITY", "unknown", /AVE_CI_JOB_ROOT_IDENTITY/],
  ["USERPROFILE", "C:\\Users\\alice", /require USERPROFILE inside/],
  ["HOME", "C:\\ave-ci-abc123-other\\home", /require HOME inside/],
  ["APPDATA", "C:\\ave-ci-abc123\\..\\outside", /require APPDATA inside/],
  ["LOCALAPPDATA", "D:\\outside", /require LOCALAPPDATA inside/],
] as const)("installer profile guard refuses invalid %s (%s) before launch", (field, value, message) => {
  let launches = 0;
  expect(() => runWithIsolatedInstallerProfile(
    () => { launches++; },
    { ...ISOLATED_PROFILE_ENV, [field]: value },
    vi.fn(),
  )).toThrow(message);
  expect(launches).toBe(0);
});

it.each([
  ["without opt-in", {}, "skip"],
  ["with opt-in", { AVE_LIVE_REGISTRY_TESTS: "1" }, "run"],
  ["with empty opt-in", { AVE_LIVE_REGISTRY_TESTS: "" }, "fail"],
  ["with malformed opt-in", { AVE_LIVE_REGISTRY_TESTS: " 1 " }, "fail"],
] as const)("installer profile guard checks a matching identity %s", async (_name, optIn, outcome) => {
  const fs = await vi.importActual<typeof import("node:fs")>("node:fs");
  const directory = tmpdir();
  const entry = fs.lstatSync(directory, { bigint: true });
  const statFixture = new Proxy(fs.lstatSync, {
    apply(target, _receiver, [, options]) {
      return Reflect.apply(target, fs, [directory, options]);
    },
  });
  const env = {
    ...ISOLATED_PROFILE_ENV,
    ...optIn,
    AVE_CI_JOB_ROOT_IDENTITY: `${entry.dev}:${entry.ino}:${entry.birthtimeNs}`,
  };
  const run = vi.fn();
  const skip = vi.fn();
  vi.mocked(lstatSync).withImplementation(statFixture, () => {
    vi.mocked(realpathSync.native).withImplementation((path) => String(path), () => {
      expect(() => assertIsolatedWindowsJobProfile(env)).not.toThrow();
      if (outcome === "fail") {
        expect(() => runWithIsolatedInstallerProfile(run, env, skip)).toThrow(/AVE_LIVE_REGISTRY_TESTS=1/);
      } else {
        runWithIsolatedInstallerProfile(run, env, skip);
      }
    });
  });
  expect(run).toHaveBeenCalledTimes(outcome === "run" ? 1 : 0);
  if (outcome === "skip") {
    expect(skip).toHaveBeenCalledExactlyOnceWith(
      "Live installer tests require opt-in from the Windows CI shard",
    );
  } else {
    expect(skip).not.toHaveBeenCalled();
  }
});

it("installer profile guard explicitly skips ordinary local runs", () => {
  const run = vi.fn();
  const skip = vi.fn();
  runWithIsolatedInstallerProfile(run, {}, skip);
  expect(skip).toHaveBeenCalledExactlyOnceWith("Live installer tests only run in the Windows CI shard");
  expect(run).not.toHaveBeenCalled();
});

it.each([
  [{ CI: "1" }, /require a hosted Windows CI runner/],
  [{ GITHUB_ACTIONS: "false" }, /require a hosted Windows CI runner/],
  [{ GITHUB_ACTIONS: "" }, /require a hosted Windows CI runner/],
  [{ AVE_LIVE_REGISTRY_TESTS: "1" }, /require a hosted Windows CI runner/],
  [{ AVE_LIVE_REGISTRY_TESTS: "0" }, /require a hosted Windows CI runner/],
  [
    { ...ISOLATED_PROFILE_ENV, AVE_LIVE_REGISTRY_TESTS: "1", AVE_CI_JOB_ROOT: "C:\\outside" },
    /requires an isolated job root/,
  ],
] as const)("installer profile guard fails CI intent with invalid metadata %j", (env, message) => {
  const run = vi.fn();
  const skip = vi.fn();
  expect(() => runWithIsolatedInstallerProfile(run, env, skip)).toThrow(message);
  expect(skip).not.toHaveBeenCalled();
  expect(run).not.toHaveBeenCalled();
});

function buildShortcutCleanupFixture(cleanup: string) {
  const programsLookup = /\[Environment\]::GetFolderPath\(\s*\[Environment\+SpecialFolder\]::Programs,\s*\[Environment\+SpecialFolderOption\]::DoNotVerify\s*\)/;
  const lockLookup = /\[Environment\]::GetFolderPath\(\[Environment\+SpecialFolder\]::ApplicationData\)/;
  const registryOpen = /\[ToastRegistryKey\]::OpenCurrentUser\(/g;
  const fixtureAnchor = "$shortcutMoved = $false";

  if (!programsLookup.test(cleanup)) throw new Error("Missing Programs lookup in shortcut cleanup");
  if (!lockLookup.test(cleanup)) throw new Error("Missing lock lookup in shortcut cleanup");
  if (cleanup.match(registryOpen)?.length !== 2 || !cleanup.includes(fixtureAnchor)) {
    throw new Error("Could not replace shortcut cleanup registry opens");
  }

  // The shortcut fixture has no notification registration in either registry view.
  const fixtureRegistry = [
    "class FixtureRegistryKey {",
    "  static [object] MissingRegistration([string]$path, [Microsoft.Win32.RegistryView]$view, [bool]$writable) {",
    "    return $null",
    "  }",
    "}",
  ].join("\n");
  const fixture = cleanup
    .replace(programsLookup, "$env:AVE_FIXTURE_DIRECTORY")
    .replace(lockLookup, "$env:AVE_FIXTURE_DIRECTORY")
    .replace(registryOpen, "[FixtureRegistryKey]::MissingRegistration(")
    .replace(fixtureAnchor, () => `${fixtureRegistry}\n${fixtureAnchor}`);
  const liveLookups = [
    /\bGetFolderPath\b|\bSpecialFolder\s*\]?\s*(?::\s*:|\.)\s*(?:Programs|ApplicationData)\b/i,
    /\[\s*ToastRegistryKey\s*\]\s*:\s*:|(?:\.\s*|:\s*:\s*)OpenCurrentUser\b|\bOpenBaseKey\b/i,
    /\bRegistry\s*:\s*:\s*(?:CurrentUser|HKEY_CURRENT_USER)\b|\bHKCU\s*:|\b(?:HKCU|HKEY_CURRENT_USER)\s*\\/i,
    /\bMicrosoft\s*\.\s*Win32\s*\.\s*Registry\b/i,
  ];
  if (liveLookups.some((lookup) => lookup.test(fixture))) {
    throw new Error("Shortcut cleanup fixture still contains a live lookup");
  }
  return fixture;
}

it("installer profile guard redirects the shortcut cleanup's external lookups", () => {
  const cleanup = readRepoFile("build/uninstall-windows-notification-artifacts.ps1");
  const fixture = buildShortcutCleanupFixture(cleanup);
  expect(fixture.match(/\[FixtureRegistryKey\]::MissingRegistration\(/g)).toHaveLength(2);
  expect(fixture.match(/\$env:AVE_FIXTURE_DIRECTORY/g)).toHaveLength(2);
  expect(fixture).not.toMatch(/\[ToastRegistryKey\]::|::GetFolderPath\(/);
  expect(() => buildShortcutCleanupFixture(cleanup.replace("::ApplicationData)", "::LocalApplicationData)"))).toThrow(/lock lookup/);
});

it.each([
  "[Environment]::getfolderpath([Environment+SpecialFolder]::Programs)",
  "[Environment] :: GetFolderPath ( [Environment+SpecialFolder] :: ApplicationData )",
  "[Environment+specialfolder] :: programs",
  "[Environment+SpecialFolder] :: applicationdata",
  "[toastregistrykey] :: opencurrentuser ('Software\\Fixture', $view, $true)",
  "[RegistryKey] :: openbasekey ('CurrentUser', $view)",
  "Get-Item 'registry :: currentuser\\Software\\Fixture'",
  "Get-Item 'Registry::HKEY_CURRENT_USER\\Software\\Fixture'",
  "Get-Item 'hkcu :\\Software\\Fixture'",
  "rEg.ExE\tAdD\t hKcU\\Software\\Fixture",
  "REG.EXE  DELETE  'hKeY_cUrReNt_UsEr\\Software\\Fixture'",
  "[microsoft . win32 . registry] :: CurrentUser",
])("installer profile guard rejects a residual shortcut lookup before launch: %s", (lookup) => {
  const cleanup = readRepoFile("build/uninstall-windows-notification-artifacts.ps1");
  const sourceWithExtraLookup = cleanup.replace(
    "$shortcutMoved = $false",
    () => `${lookup}\n$shortcutMoved = $false`,
  );
  expect(() => buildShortcutCleanupFixture(sourceWithExtraLookup)).toThrow(/still contains a live lookup/);
});

function runRegistryQueryScript(overrides: Record<string, string>) {
  const systemRoot = process.env.SystemRoot ?? process.env.WINDIR;
  if (!systemRoot) {
    throw new Error("SystemRoot/WINDIR is required for Windows registry tests");
  }
  const env = { ...process.env };
  delete env.AVE_REGISTRY_DISPLAY_NAME_FILTER;
  Object.assign(env, overrides);
  return spawnSync(
    join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-Command",
      REGISTRY_QUERY_SCRIPT,
    ],
    { encoding: "utf8", env: windowsPowerShellEnv(env), timeout: 30_000, windowsHide: true },
  );
}

function runPowerShellParser(source: string) {
  const systemRoot = process.env.SystemRoot ?? process.env.WINDIR;
  if (!systemRoot) {
    throw new Error(
      "SystemRoot/WINDIR is required for PowerShell parser tests",
    );
  }
  const parserScript = [
    "$source = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:AVE_POWERSHELL_SOURCE_BASE64))",
    "$tokens = $null",
    "$parseErrors = $null",
    "[System.Management.Automation.Language.Parser]::ParseInput($source, [ref]$tokens, [ref]$parseErrors) | Out-Null",
    "if ($parseErrors.Count -gt 0) {",
    "  $parseErrors | ForEach-Object { [Console]::Error.WriteLine($_.Message) }",
    "  exit 1",
    "}",
  ].join("\n");
  return spawnSync(
    join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-Command",
      parserScript,
    ],
    {
      encoding: "utf8",
      env: windowsPowerShellEnv({
        ...process.env,
        AVE_POWERSHELL_SOURCE_BASE64: Buffer.from(source, "utf8").toString(
          "base64",
        ),
      }),
      timeout: 30_000,
      windowsHide: true,
    },
  );
}

describe("Windows NSIS installer smoke contracts", () => {
  it("requires the actual hosted platform metadata after account switching", () => {
    const env = { GITHUB_ACTIONS: "true", RUNNER_OS: "Windows", AVE_ALLOW_DISPOSABLE_WINDOWS_INSTALLER_SMOKE: "1" };
    expect(() => assertDisposableSmokeGate(env)).not.toThrow();
    for (const runnerOs of [undefined, "Linux"]) {
      expect(() => assertDisposableSmokeGate({ ...env, RUNNER_OS: runnerOs })).toThrow("requires RUNNER_OS=Windows");
    }
    expect(() => assertDisposableSmokeGate({ ...env, AVE_ALLOW_DISPOSABLE_WINDOWS_INSTALLER_SMOKE: undefined })).toThrow("=1 is required");
  });
  it("rejects elevated launchers, wrong integrity and failed uninstall exits", () => {
    const result = { administrator: false, mediumIntegrity: true, userSid: "S-1-5-21-123", exitCode: 0 };
    expect(() => assertLimitedUninstallResult(result)).not.toThrow();
    for (const patch of [{ administrator: true }, { mediumIntegrity: false }, { exitCode: 1 }, { exitCode: null }, { userSid: "" }]) {
      expect(() => assertLimitedUninstallResult({ ...result, ...patch })).toThrow("limited uninstall did not complete successfully");
    }
    expect(() => assertLimitedUninstallResult(null)).toThrow();
  });

  it("waits for the result-bearing copied worker in failed-pass teardown", () => {
    const smoke = readRepoFile("scripts/smoke-windows-nsis-installer.mjs");
    const copy = smoke.slice(smoke.indexOf("async function runCopiedUninstaller("), smoke.indexOf("function runLimitedUninstaller("));
    expect(copy).toMatch(/copyFileSync\(machineInstall.uninstaller, worker\)[\s\S]*await runProcess\(worker, workerArgs,[\s\S]*windowsVerbatimArguments: true[\s\S]*requireUninstallerExit\(result, expectedExit/);
    expect(smoke).toContain("await runCopiedUninstaller(state.machineInstall, args, timeoutMs)");
    expect(smoke).not.toContain("runProcess(state.machineInstall.uninstaller");
  });

  it("compares the exact toast default before changing it and verifies restoration", () => {
    const smoke = readRepoFile("scripts/smoke-windows-nsis-installer.mjs");
    const probe = smoke.slice(smoke.indexOf("async function probeForeignToastUninstall("), smoke.indexOf("async function cleanupOwnedRuntimeNotificationArtifacts("));
    expect(REPLACE_TOAST_SERVER_DEFAULT_SCRIPT).toContain("RegistryHive]::CurrentUser");
    expect(REPLACE_TOAST_SERVER_DEFAULT_SCRIPT).toContain("RegistryView]::Registry64");
    expect(REPLACE_TOAST_SERVER_DEFAULT_SCRIPT).toContain("$env:AVE_WINDOWS_SMOKE_OWNER_SID");
    expect(REPLACE_TOAST_SERVER_DEFAULT_SCRIPT).toMatch(/OpenSubKey\('LocalServer32', \$true\)[\s\S]*if \(\$null -eq \$key\) \{ throw/);
    expect(REPLACE_TOAST_SERVER_DEFAULT_SCRIPT).toMatch(/GetValueKind\(''\).*String.*throw[\s\S]*AVE_TOAST_SERVER_REPLACEMENT.*Ordinal[\s\S]*return[\s\S]*AVE_TOAST_SERVER_EXPECTED.*Ordinal.*throw/);
    expect(REPLACE_TOAST_SERVER_DEFAULT_SCRIPT).toMatch(/elseif \(.*-not \$restore.*AVE_TOAST_ROOT_DEFAULT.*GetValueKind\('CustomActivator'\).*DWord.*GetValue\('CustomActivator'\) -ne 1[\s\S]*throw[\s\S]*SetValue\('',/);
    expect(REPLACE_TOAST_SERVER_DEFAULT_SCRIPT).not.toMatch(/CreateSubKey|DeleteSubKey|DeleteValue/);
    expect(probe).toMatch(/const userData = snapshotUserData\(\);[\s\S]*replaceToastServerDefault\(toastClsid, original.value, foreign, \{ processState: writer \}\)[\s\S]*await launch\(1\);\s*deepStrictEqual\(snapshotUserData\(\), userData[\s\S]*deepStrictEqual\(await snapshotRefusedUninstallSurface\(machineInstall\), surface[\s\S]*deepStrictEqual\(await toastActivatorRegistrations\(toastClsid\), planted/);
    const userData = smoke.slice(smoke.indexOf("function snapshotUserData("), smoke.indexOf("function userDataSentinel("));
    expect(userData).toContain("userDataTargets()");
    expect(userData).toContain("recursive: true");
    expect(userData).toMatch(/entry.isDirectory\(\).*return \{ name \}[\s\S]*readFileSync\(path\)[\s\S]*name, size: data.length, hash: createHash\("sha256"\)/);
    expect(probe).toContain("assertOwnedMachineProtocol(surface.machineProtocol, machineInstall.installedExe)");
    expect(probe).toMatch(/if \(writer.started && !writer.exited\) throw[\s\S]*if \(state.workerLifecycle.mayBeRunning\) throw[\s\S]*await replaceToastServerDefault\(toastClsid, foreign, original.value, \{ originalRegistration \}\);\s*deepStrictEqual\(await toastActivatorRegistrations\(toastClsid\), before\);[\s\S]*catch \(error\) \{\s*state.discardRunner = true/);

    const snapshot = smoke.slice(smoke.indexOf("async function snapshotRefusedUninstallSurface("), smoke.indexOf("async function probeForeignToastUninstall("));
    expect(snapshot).toContain('productUninstallEntries("HKCU")');
    expect(snapshot).toContain("userUninstallEntries,");
    expect(snapshot).toContain("existsSync(localAppDataInstallDir())");
    expect(snapshot).toContain("existsSync(userDesktopShortcutPath(userProfile, shortcutName))");
    expect(snapshot).toContain('protocolRegistrations("HKLM")');
    expect(snapshot).toContain('protocolRegistrations("HKCU")');
    expect(snapshot).toMatch(/return \{[\s\S]*machineProtocol,\s*userProtocol,/);
  });

  it("pairs each owner refusal with a restored-default control on the same route", () => {
    const smoke = readRepoFile("scripts/smoke-windows-nsis-installer.mjs");
    const pass = smoke.slice(smoke.indexOf("async function runInstallerPass("), smoke.indexOf("async function main("));
    const removal = smoke.slice(smoke.indexOf("async function uninstallAndVerify("), smoke.indexOf("export function assertLimitedUninstallResult("));
    expect(smoke.slice(smoke.indexOf("async function main("))).toMatch(/RUNNER_ENVIRONMENT === "github-hosted"[\s\S]*hosted \? \["elevated", "filtered"\]/);
    expect(pass).toMatch(/await seedOwnedCurrentUserProtocol[\s\S]*launchToastControl = \(expectedExit\) => runCopiedUninstaller\(machineInstall, args, timeoutMs, \{\s*filtered: toastRefusalRoute === "filtered", expectedExit, lifecycle, workerDirectory,[\s\S]*await probeForeignToastUninstall\(state, launchToastControl, timeoutMs,[\s\S]*await uninstallAndVerify\([\s\S]*launchToastControl,/);
    expect(removal).toMatch(/await launchToastControl\(0\)[\s\S]*await assertRuntimeNotificationArtifactsRemoved\(machineInstall\)[\s\S]*await assertUninstalledSurface\(machineInstall\)/);
    expect(pass).toMatch(/if \(state.discardRunner\) throw error;[\s\S]*if \(state.workerLifecycle.mayBeRunning\)[\s\S]*const report = await cleanupFailedInstallerPass/);
  });

  it("requires process exit evidence before restoring the foreign toast fixture", () => {
    const smoke = readRepoFile("scripts/smoke-windows-nsis-installer.mjs");
    const launcher = readRepoFile("scripts/lib/run-limited-windows-process.ps1");
    const owner = readRepoFile("scripts/lib/run-windows-installer-owner.ps1");
    expect(smoke).toMatch(/child.once\("spawn"[\s\S]*processState.started = true[\s\S]*child.on\("exit"[\s\S]*processState.exited = true;\s*processState.exitedNormally = !timedOut/);
    expect(smoke).toMatch(
      /child\.on\("exit"[\s\S]*processState\.exitedNormally = [^\n]+\n\s*}\n\s*if \(timedOut\) return;[^\n]*\n[^\n]*\n\s*clearTimeout\(timer\);\s*drainTimer = setTimeout\(\(\) => \{[\s\S]*?finish\(code, signal\);\s*}, 5_000\);\s*}\);\s*const finish = \(code, signal\) => \{[\s\S]*settle\(resolvePromise, result\)[\s\S]*child\.on\("close", finish\);/,
    );
    expect(smoke).toContain("env: windowsPowerShellEnv({ ...process.env, ...env }), processState");
    expect(smoke).toContain("AVE_TOAST_SERVER_REPLACEMENT: replacement,\n  }, processState);");
    const copy = smoke.slice(smoke.indexOf("async function runCopiedUninstaller("), smoke.indexOf("function runLimitedUninstaller("));
    expect(copy).toMatch(/if \(!filtered\)[\s\S]*workerExited = processState.exitedNormally;\s*requireUninstallerExit/);
    expect(copy).toMatch(
      /const launch = async [^\n]+\n\s*const reportPath = join\(reportRoot, `result-\$\{randomUUID\(\)\}\.json`\);[\s\S]*"-ReportPath", reportPath/,
    );
    expect(copy).toMatch(
      /parseJsonProcessResult\(result, "limited uninstall"\);\s*} catch \(error\) \{[\s\S]*JSON\.parse\(readFileSync\(reportPath, "utf8"\)[\s\S]*report\?\.userSid !== process\.env\.AVE_WINDOWS_SMOKE_OWNER_SID[\s\S]*!Number\.isInteger\(report\?\.exitCode\)[\s\S]*assertLimitedUninstallResult\(report, report\.exitCode\);\s*workerExited = launchError !== undefined \|\| processState\.exitedNormally;[\s\S]*assertLimitedUninstallResult\(report, result\.code\);\s*requireUninstallerExit[\s\S]*finally \{\s*if \(lifecycle\) lifecycle\.mayBeRunning = processState\.started === true && !workerExited/,
    );
    expect(owner).toMatch(/try \{\s*\$request = Get-Content -LiteralPath \$file.FullName -Raw \| ConvertFrom-Json\s*Remove-Item -LiteralPath \$file.FullName[\s\S]*WaitForExit\(\$remaining\)[\s\S]*throw 'The filtered owner child exceeded its deadline'[\s\S]*\$report.exitCode = \$process.ExitCode[\s\S]*catch \{ \$report.error/);
    expect(launcher).toMatch(/if \(\$report.error\) \{ throw \$report.error \}[\s\S]*exit \$report.exitCode/);
  });

  it("preserves NSIS install metadata on refusal and removes it on success", () => {
    const smoke = readRepoFile("scripts/smoke-windows-nsis-installer.mjs");
    const refusal = smoke.slice(
      smoke.indexOf("async function snapshotRefusedUninstallSurface("),
      smoke.indexOf("async function cleanupOwnedRuntimeNotificationArtifacts("),
    );
    const removal = smoke.slice(smoke.indexOf("async function assertUninstalledSurface("));
    expect(smoke).toContain(
      'const appGuid = packageJson.build?.nsis?.guid || registryPath.split("\\\\").at(-1);',
    );
    expect(smoke).toContain("installMetadataPath: `Software\\\\$" + "{appGuid}`");
    expect(refusal).toMatch(
      /InstallLocation: installDir,\s*KeepShortcuts: "true",\s*ShortcutName: shortcutName,\s*MenuDirectory: undefined/,
    );
    expect(refusal).toMatch(
      /REGISTRY_VIEWS\.map\(\(view\) => Promise\.all\(\s*Object\.entries\(expectedMetadata\)\.map[\s\S]*queryRegistryValue\("HKLM", installMetadataPath, view, name\)[\s\S]*view === machineInstall\.entry\.view[\s\S]*value\.valueKind !== "String" \|\| value\.value !== expected[\s\S]*exactUninstallKeys,\s*installMetadata,[\s\S]*deepStrictEqual\(await snapshotRefusedUninstallSurface\(machineInstall\), surface,/,
    );
    expect(removal).toMatch(
      /for \(const view of REGISTRY_VIEWS\) \{[\s\S]*if \(\(await queryRegistryDefault\("HKLM", installMetadataPath, view\)\)\.keyExists\) \{\s*throw new Error/,
    );
  });

  it("budgets both hosted refusal probes and reserves time before planting the fixture", () => {
    const packaged = readRepoFile("scripts/smoke-packaged-app.mjs");
    const owner = readRepoFile("scripts/lib/run-windows-installer-owner.ps1");
    const smoke = readRepoFile("scripts/smoke-windows-nsis-installer.mjs");
    expect(packaged).toContain("180_000 + 2 * 120_000 + 30_000 + timeoutMs");
    expect(packaged).toContain("Date.now() + existingOwnerBudgetMs + addedPassBudgetMs + 2 * TOAST_PROBE_OVERHEAD_MS");
    expect(owner).toContain("$env:AVE_WINDOWS_SMOKE_OWNER_DEADLINE_UNIX_MS = $DeadlineUnixMs");
    expect(smoke).toContain("const requiredBudgetMs = 2 * timeoutMs + TOAST_PROBE_OVERHEAD_MS");
    expect(smoke).toMatch(/ownerDeadline - Date.now\(\) < requiredBudgetMs[\s\S]*await replaceToastServerDefault\(toastClsid, original.value, foreign, \{ processState: writer \}\)/);
  });

  it("runs genuine uninstall from the retained filtered owner process", () => {
    const smoke = readRepoFile("scripts/smoke-windows-nsis-installer.mjs");
    const body = smoke.slice(smoke.indexOf("async function uninstallAndVerify("), smoke.indexOf("export function assertLimitedUninstallResult("));
    expect(body).toContain("await runLimitedUninstaller(machineInstall, args, timeoutMs)");
    expect(body).toContain("await assertUninstalledSurface(machineInstall)");
    expect(body).not.toContain("await runProcess(machineInstall.uninstaller");
    const launcher = readRepoFile("scripts/lib/run-limited-windows-process.ps1");
    expect(launcher).toContain("$env:AVE_WINDOWS_SMOKE_OWNER_DIRECTORY");
    expect(launcher).toContain("if ($null -eq $report.exitCode) { throw");
    expect(launcher).toContain("exit $report.exitCode");
    expect(smoke).toContain("copyFileSync(machineInstall.uninstaller, worker)");
    expect(smoke).toMatch(/const workerArgs = \[\.\.\.args, `_\?=\$\{machineInstall\.installDir\}`\]/);
    expect(smoke).toContain('"-FilePath", worker');
    expect(smoke).toContain("Buffer.from(JSON.stringify(workerArgs))");
    const owner = readRepoFile("scripts/lib/run-windows-installer-owner.ps1");
    expect(owner).toContain("if ($OwnerBootstrap) { Invoke-OwnerRequests }");
    expect(owner).toContain("if ($admin -or $request.userSid -ne $identity.User.Value) { throw");
    expect(owner).toContain("if (-not $report.mediumIntegrity) { throw");
    expect(owner).toContain("$start.UseShellExecute = $false");
    expect(owner).toContain("$report.exitCode = $process.ExitCode");
    expect(owner).toContain("$env:RUNNER_ENVIRONMENT -ne 'github-hosted'");
    expect(owner).toContain("New-LocalUser -Name $name");
    expect(owner).toContain("-Credential $credential -LoadUserProfile");
    expect(owner).toContain("if ($admin) { throw 'The owner bootstrap did not receive a filtered token' }");
    expect(owner).toContain("-Verb RunAs");
    expect(owner).toContain("finally {");
    expect(owner).toContain("Remove-LocalUser -SID $user.SID");
    expect(owner).toContain("profile storage ends with the hosted VM");
    expect(owner).toContain("-Value $saved[$name]");
    expect(owner).toMatch(/\/grant "\*\$\{sid\}:\(OI\)\(CI\)F"/);
    const workflow = readRepoFile(".github/workflows/build-installers.yml");
    const preflight = workflow.indexOf("name: Verify native owner token flow");
    expect(preflight).toBeGreaterThanOrEqual(0);
    expect(preflight).toBeLessThan(workflow.indexOf("name: Install dependencies"));
    expect(workflow).toContain("run: node test/scripts/probes/windows-owner-flow.mjs");
  });

  it("checks owned keys in both hives without fixture cleanup masking an empty root", () => {
    const smoke = readRepoFile("scripts/smoke-windows-nsis-installer.mjs");
    const pass = smoke.slice(smoke.indexOf("async function runInstallerPass("), smoke.indexOf("async function main("));
    expect(pass).toContain("await seedOwnedCurrentUserProtocol(state.machineInstall)");
    expect(pass).toMatch(/if \(!keepAppData\) \{\s+state\.foreignProtocolFixture = createForeignProtocolFixture\(keepAppData\);\s+await seedForeignProtocolFixture\(state\.foreignProtocolFixture\);\s+\}/);
    expect(pass.indexOf("await seedOwnedCurrentUserProtocol")).toBeLessThan(pass.indexOf("await uninstallAndVerify"));
    expect(pass).toContain("launchError ??= error");
    expect(pass).toContain("if (launchError) throw launchError");
    expect(pass.indexOf("if (launchError) throw launchError")).toBeGreaterThan(pass.indexOf("await uninstallAndVerify"));
    expect(pass.indexOf("createUserDataSentinels()")).toBeGreaterThan(pass.indexOf("await assertRuntimeNotificationArtifacts"));
    expect(pass.indexOf("createUserDataSentinels()")).toBeLessThan(pass.indexOf("await uninstallAndVerify"));
    expect(smoke.slice(smoke.indexOf("async function main("))).not.toContain("createUserDataSentinels()");
  });

  it("extracts quoted and unquoted executable paths from registry commands", () => {
    expect(
      parseExecutableFromCommand(
        '"C:\\Program Files\\Ave\\Uninstall Ave.exe" /S /allusers',
      ),
    ).toBe("C:\\Program Files\\Ave\\Uninstall Ave.exe");
    expect(
      parseExecutableFromCommand('C:\\Program Files\\Ave\\Ave.exe "%1"'),
    ).toBe("C:\\Program Files\\Ave\\Ave.exe");
  });

  it("accepts only the full quoted ave command, case-insensitively", () => {
    const executable = "C:\\Program Files\\Ave\\Ave.exe";
    expect(
      isExactProtocolCommand(
        '"c:\\PROGRAM FILES\\ave\\AVE.EXE" "%1"',
        executable,
      ),
    ).toBe(true);
    expect(isExactProtocolCommand(executable + ' "%1"', executable)).toBe(
      false,
    );
    expect(
      isExactProtocolCommand('"C:\\Program Files\\Ave\\Ave.exe"', executable),
    ).toBe(false);
    expect(
      isExactProtocolCommand(
        '"C:\\Program Files\\Ave\\Ave.exe" "%1" --extra',
        executable,
      ),
    ).toBe(false);

    expect(
      isExactProtocolIcon('"c:\\PROGRAM FILES\\ave\\AVE.EXE",0', executable),
    ).toBe(true);
    expect(isExactProtocolIcon(`"${executable}"`, executable)).toBe(false);
    expect(isExactProtocolIcon(`"${executable}",1`, executable)).toBe(false);

    expect(
      validateRegistryQueryResult(
        {
          keyExists: true,
          valueExists: true,
          value: "",
          valueKind: "String",
          entries: [],
        },
        {
          hive: "HKLM",
          path: "SOFTWARE\\Classes\\ave",
          view: "64",
          mode: "value",
        },
      ),
    ).toMatchObject({ valueExists: true, value: "", valueKind: "String" });
  });

  it("accepts only exact Electron-owned runtime shortcut fields", () => {
    const expected = {
      installedExe: "C:\\Program Files\\Ave\\Ave.exe",
      installDir: "C:\\Program Files\\Ave",
      description: "Ave",
      appUserModelId: "ai.agent-connector.ave",
    };
    const owned = {
      target: "c:\\PROGRAM FILES\\ave\\Ave.exe",
      workingDirectory: "c:\\PROGRAM FILES\\ave",
      arguments: "",
      description: "Ave",
      appUserModelId: "ai.agent-connector.ave",
      toastClsid: "{62fd3efb-b3d2-4235-9402-6979f52c0286}",
    };

    expect(normalizeToastActivatorClsid(owned.toastClsid)).toBe(
      "{62FD3EFB-B3D2-4235-9402-6979F52C0286}",
    );
    expect(
      normalizeToastActivatorClsid("62fd3efb-b3d2-4235-9402-6979f52c0286"),
    ).toBe("{62FD3EFB-B3D2-4235-9402-6979F52C0286}");
    expect(
      normalizeToastActivatorClsid("{62fd3efb-b3d2-4235-9402-6979f52c0286"),
    ).toBeNull();
    expect(
      normalizeToastActivatorClsid("62fd3efb-b3d2-4235-9402-6979f52c0286}"),
    ).toBeNull();
    expect(normalizeToastActivatorClsid("not-a-guid")).toBeNull();

    expect(isOwnedRuntimeShortcut(owned, expected)).toBe(true);
    expect(
      isOwnedRuntimeShortcut(
        { ...owned, target: "C:\\Foreign\\Ave.exe" },
        expected,
      ),
    ).toBe(false);
    expect(
      isOwnedRuntimeShortcut(
        { ...owned, workingDirectory: "C:\\Foreign" },
        expected,
      ),
    ).toBe(false);
    expect(
      isOwnedRuntimeShortcut({ ...owned, arguments: "--foreign" }, expected),
    ).toBe(false);
    expect(
      isOwnedRuntimeShortcut({ ...owned, description: "Foreign" }, expected),
    ).toBe(false);
    expect(
      isOwnedRuntimeShortcut(
        { ...owned, appUserModelId: "foreign.app" },
        expected,
      ),
    ).toBe(false);
    expect(
      isOwnedRuntimeShortcut({ ...owned, toastClsid: "invalid" }, expected),
    ).toBe(false);
    expect(isOwnedRuntimeShortcut(null, expected)).toBe(false);
    expect(
      isOwnedRuntimeShortcut({ ...owned, target: null }, expected),
    ).toBe(false);
  });

  it("waits for both exact uninstall registry views to disappear", async () => {
    const machineInstall = {
      registryPath:
        "SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Ave-Test",
      entry: {
        view: "64",
        key: "HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Ave-Test",
      },
    };
    const states: Array<Record<string, boolean>> = [
      { "64": true, "32": false },
      { "64": false, "32": true },
      { "64": false, "32": false },
    ];
    const calls: Array<{
      hive: string;
      path: string;
      view: string;
      mode: string;
    }> = [];
    let elapsedMs = 0;
    let round = 0;

    await waitForExactUninstallRegistrationRemoved(machineInstall, 2_000, {
      now: () => elapsedMs,
      queryRegistry: async (hive, path, view, mode) => {
        calls.push({ hive, path, view, mode });
        return { keyExists: states[round]?.[view] ?? false };
      },
      delay: async (delayMs) => {
        expect(delayMs).toBe(500);
        elapsedMs += delayMs;
        round += 1;
      },
    });

    expect(calls.map(({ view }) => view)).toEqual([
      "64",
      "32",
      "64",
      "32",
      "64",
      "32",
    ]);
    for (const call of calls) {
      expect(call).toMatchObject({
        hive: "HKLM",
        path: machineInstall.registryPath,
        mode: "default",
      });
    }
    expect(elapsedMs).toBe(1_000);
  });

  it("fails closed for uninstall registry timeout and invalid queries", async () => {
    const machineInstall = {
      registryPath:
        "SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Ave-Test",
      entry: {
        view: "64",
        key: "HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Ave-Test",
      },
    };
    const views: string[] = [];
    let elapsedMs = 0;
    let timeoutMessage = "";
    try {
      await waitForExactUninstallRegistrationRemoved(machineInstall, 1_000, {
        now: () => elapsedMs,
        queryRegistry: async (_hive, _path, view) => {
          views.push(view);
          return { keyExists: view === "32" };
        },
        delay: async (delayMs) => {
          elapsedMs += delayMs;
        },
      });
      throw new Error("expected the uninstall registration wait to time out");
    } catch (error) {
      timeoutMessage = error instanceof Error ? error.message : String(error);
    }
    expect(views).toEqual(["64", "32", "64", "32"]);
    expect(timeoutMessage).toContain(machineInstall.registryPath);
    expect(timeoutMessage).toContain("key survived in registry views: 32");
    expect(timeoutMessage).toContain(
      `discovered 64-bit key ${machineInstall.entry.key}`,
    );

    await expect(
      waitForExactUninstallRegistrationRemoved(machineInstall, 1_000, {
        now: () => 0,
        queryRegistry: async () => ({}),
        delay: async () => {},
      }),
    ).rejects.toThrow(
      "invalid exact HKLM uninstall registration query contract for 64-bit view",
    );

    const queryFailure = new Error("registry probe failed");
    await expect(
      waitForExactUninstallRegistrationRemoved(machineInstall, 1_000, {
        now: () => 0,
        queryRegistry: async () => {
          throw queryFailure;
        },
        delay: async () => {},
      }),
    ).rejects.toBe(queryFailure);
    await expect(
      waitForExactUninstallRegistrationRemoved(machineInstall, 0),
    ).rejects.toThrow("uninstall registration wait timeout must be positive");
  });

  it("preserves PowerShell block boundaries with newlines instead of semicolon joins", () => {
    const blockScript = buildPowerShellScript([
      "switch ($value) {",
      "  'ok' { return $true }",
      "}",
    ]);

    for (const script of [
      blockScript,
      REGISTRY_QUERY_SCRIPT,
      LEGACY_SANDBOX_STATE_SCRIPT,
      FOREIGN_PROTOCOL_FIXTURE_SCRIPT,
    ]) {
      expect(script).toContain("\n");
      expect(script).not.toMatch(/\{\s*;/);
      expect(script).not.toMatch(/;\s*\}/);
    }
    expect(REGISTRY_QUERY_SCRIPT).toContain(
      "$hive = switch ($env:AVE_REGISTRY_HIVE) {\n",
    );
    expect(REGISTRY_QUERY_SCRIPT).toContain("\ntry {\n");
    expect(() => buildPowerShellScript([])).toThrow(/non-empty string array/);
  });

  it.runIf(process.platform === "win32")(
    "parses every generated PowerShell program with the Windows AST parser",
    () => {
      for (const [label, script] of Object.entries({
        registry: REGISTRY_QUERY_SCRIPT,
        legacySandboxState: LEGACY_SANDBOX_STATE_SCRIPT,
        foreignProtocolFixture: FOREIGN_PROTOCOL_FIXTURE_SCRIPT,
        replaceToastServerDefault: REPLACE_TOAST_SERVER_DEFAULT_SCRIPT,
        ownedProtocolFixture: OWNED_PROTOCOL_FIXTURE_SCRIPT,
        limitedProcessLauncher: readRepoFile("scripts/lib/run-limited-windows-process.ps1"),
        ownerProfileLauncher: readRepoFile("scripts/lib/run-windows-installer-owner.ps1"),
        notificationCleanup: readRepoFile(
          "build/uninstall-windows-notification-artifacts.ps1",
        ),
      })) {
        const result = runPowerShellParser(script);
        expect(result.error, label).toBeUndefined();
        expect(
          result.status,
          `${label}: ${result.stdout}\n${result.stderr}`,
        ).toBe(0);
      }
    },
  );
  it.runIf(process.platform === "win32")(
    "preserves a real same-target partial-owned shortcut without aborting",
    () => {
      // The fixture avoids live HKCU writes and write-access opens. Read-only COM class lookup is out of scope.
      const cleanup = buildShortcutCleanupFixture(
        readRepoFile("build/uninstall-windows-notification-artifacts.ps1"),
      );
      const systemRoot = process.env.SystemRoot ?? process.env.WINDIR;
      if (!systemRoot) {
        throw new Error("SystemRoot/WINDIR is required for shortcut tests");
      }
      const powerShell = join(
        systemRoot,
        "System32",
        "WindowsPowerShell",
        "v1.0",
        "powershell.exe",
      );
      const installDir = mkdtempSync(
        join(tmpdir(), "ave-notification-cleanup-"),
      );
      const installedExe = join(installDir, `ave-shortcut-fixture-${randomUUID()}.exe`);
      const installMarker = join(
        installDir,
        ".ave-nsis-per-machine-v1",
      );
      const shortcutName = `Ave-test-${randomUUID()}`;
      const appUserModelId = `ai.agent-connector.ave.test.${randomUUID()}`;
      const shortcutPath = join(installDir, `${shortcutName}.lnk`);
      const cleanupScript = join(installDir, "cleanup.ps1");

      try {
        writeFileSync(installedExe, "test executable");
        writeFileSync(installMarker, "");
        writeFileSync(cleanupScript, cleanup);
        expect(existsSync(shortcutPath)).toBe(false);

        const createShortcutScript = buildPowerShellScript([
          "$shortcutPath = $env:AVE_FIXTURE_SHORTCUT_PATH",
          "if ([string]::IsNullOrWhiteSpace($shortcutPath) -or -not [IO.Path]::IsPathRooted($shortcutPath)) { throw 'shortcut fixture path is invalid' }",
          "if (Test-Path -LiteralPath $shortcutPath) { throw 'shortcut fixture already exists' }",
          "$wscript = $null",
          "$shortcut = $null",
          "try {",
          "  $wscript = New-Object -ComObject WScript.Shell",
          "  $shortcut = $wscript.CreateShortcut($shortcutPath)",
          "  $shortcut.TargetPath = $env:AVE_FIXTURE_EXE",
          "  $shortcut.WorkingDirectory = $env:AVE_FIXTURE_INSTALL_DIR",
          "  $shortcut.Arguments = ''",
          "  $shortcut.Description = $env:AVE_FIXTURE_DESCRIPTION",
          "  $shortcut.Save()",
          "}",
          "finally {",
          "  if ($null -ne $shortcut -and [Runtime.InteropServices.Marshal]::IsComObject($shortcut)) { [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($shortcut) }",
          "  if ($null -ne $wscript -and [Runtime.InteropServices.Marshal]::IsComObject($wscript)) { [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($wscript) }",
          "}",
          "[PSCustomObject]@{ path = $shortcutPath } | ConvertTo-Json -Compress",
        ]);
        const createResult = spawnSync(
          powerShell,
          [
            "-NoLogo",
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-Command",
            createShortcutScript,
          ],
          {
            encoding: "utf8",
            env: windowsPowerShellEnv({
              ...process.env,
              AVE_FIXTURE_SHORTCUT_PATH: shortcutPath,
              AVE_FIXTURE_EXE: installedExe,
              AVE_FIXTURE_INSTALL_DIR: installDir,
              AVE_FIXTURE_DESCRIPTION: `${shortcutName}-foreign`,
            }),
            timeout: 30_000,
            windowsHide: true,
          },
        );
        expect(createResult.error).toBeUndefined();
        expect(
          createResult.status,
          `${createResult.stdout}\n${createResult.stderr}`,
        ).toBe(0);
        const created = JSON.parse(createResult.stdout.trim()) as {
          path?: unknown;
        };
        expect(created.path).toBe(shortcutPath);
        expect(shortcutPath.endsWith(`${sep}${shortcutName}.lnk`)).toBe(true);
        expect(existsSync(shortcutPath)).toBe(true);
        const before = readFileSync(shortcutPath);

        const cleanupResult = spawnSync(
          powerShell,
          [
            "-NoLogo",
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
            cleanupScript,
            "-InstalledExecutable",
            installedExe,
            "-ShortcutName",
            shortcutName,
            "-AppUserModelId",
            appUserModelId,
            "-InstallMarker",
            installMarker,
          ],
          {
            encoding: "utf8",
            timeout: 60_000,
            windowsHide: true,
            env: windowsPowerShellEnv({ ...process.env, AVE_FIXTURE_DIRECTORY: installDir }),
          },
        );
        expect(cleanupResult.error).toBeUndefined();
        expect(
          cleanupResult.status,
          `${cleanupResult.stdout}\n${cleanupResult.stderr}`,
        ).toBe(0);
        expect(cleanupResult.stderr.trim()).toBe("");
        const events = cleanupResult.stdout
          .split(/\r?\n/)
          .filter((line) => line.trim().length > 0)
          .map(
            (line) =>
              JSON.parse(line) as {
                component?: string;
                status?: string;
                artifact?: string;
                detail?: string;
              },
          );
        const preserved = events.find(
          (event) =>
            event.component === "ave-notification-cleanup" &&
            event.status === "foreign-preserved" &&
            event.artifact === "shortcut" &&
            event.detail?.includes(
              "preserved same-target partial-owned shortcut; mismatched fields:",
            ),
        );
        expect(preserved?.detail).toContain("description");
        expect(
          events.some(
            (event) =>
              event.artifact === "shortcut" && event.status === "removed",
          ),
        ).toBe(false);
        expect(
          events.some((event) => event.status === "contract-failed"),
        ).toBe(false);
        expect(existsSync(shortcutPath)).toBe(true);
        expect(readFileSync(shortcutPath)).toEqual(before);
      } finally {
        const resolvedTemp = resolve(tmpdir()).toLowerCase();
        const resolvedFixture = resolve(installDir).toLowerCase();
        if (!resolvedFixture.startsWith(`${resolvedTemp}${sep}`)) {
          throw new Error(
            `refusing to remove fixture outside temp: ${installDir}`,
          );
        }
        rmSync(installDir, { recursive: true, force: true });
      }
    },
    90_000,
  );

  it("pre-filters registry trees by an exact display name before enumerating values", () => {
    const smoke = readRepoFile("scripts/smoke-windows-nsis-installer.mjs");
    const filterRequired = REGISTRY_QUERY_SCRIPT.indexOf(
      "IsNullOrWhiteSpace($env:AVE_REGISTRY_DISPLAY_NAME_FILTER)",
    );
    const displayNameRead = REGISTRY_QUERY_SCRIPT.indexOf(
      "$displayName = $child.GetValue('DisplayName'",
    );
    const exactComparison = REGISTRY_QUERY_SCRIPT.indexOf(
      "[System.StringComparison]::Ordinal",
    );
    const valueEnumeration = REGISTRY_QUERY_SCRIPT.indexOf(
      "$child.GetValueNames()",
    );

    expect(MAX_OUTPUT_CHARS).toBe(16_000);
    expect(filterRequired).toBeGreaterThanOrEqual(0);
    expect(displayNameRead).toBeGreaterThan(filterRequired);
    expect(exactComparison).toBeGreaterThan(displayNameRead);
    expect(valueEnumeration).toBeGreaterThan(exactComparison);
    expect(REGISTRY_QUERY_SCRIPT).toContain(
      "[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames",
    );
    expect(smoke).toContain(
      "env.AVE_REGISTRY_DISPLAY_NAME_FILTER = displayNameFilter",
    );
    expect(smoke).toContain("entry.values.DisplayName === displayName");
  });

  it("retains the 16K output tail but reports truncation and rejects unsafe JSON", () => {
    const atLimit = captureOutputChunk("", "x".repeat(MAX_OUTPUT_CHARS));
    expect(atLimit).toEqual({
      output: "x".repeat(MAX_OUTPUT_CHARS),
      truncated: false,
    });

    const truncated = captureOutputChunk(atLimit.output, "tail");
    expect(truncated.output).toHaveLength(MAX_OUTPUT_CHARS);
    expect(truncated.output.endsWith("tail")).toBe(true);
    expect(truncated.truncated).toBe(true);

    const validResult = {
      stdout: '{"ok":true}',
      stderr: "",
      stdoutTruncated: false,
      stderrTruncated: false,
    };
    expect(parseJsonProcessResult(validResult, "test process")).toEqual({
      ok: true,
    });
    expect(() =>
      parseJsonProcessResult(
        { ...validResult, stdoutTruncated: true },
        "test process",
      ),
    ).toThrow(/stdout exceeded the 16000-character capture limit/);
    expect(() =>
      parseJsonProcessResult(
        { ...validResult, stderrTruncated: true },
        "test process",
      ),
    ).toThrow(/stderr exceeded the 16000-character capture limit/);
    expect(() =>
      parseJsonProcessResult({ ...validResult, stdout: "   " }, "test process"),
    ).toThrow(/empty JSON output/);
    expect(() =>
      parseJsonProcessResult(
        { ...validResult, stdout: "not json" },
        "test process",
      ),
    ).toThrow(/malformed JSON/);
    expect(() =>
      parseJsonProcessResult(
        { stdout: '{"ok":true}', stderr: "" },
        "test process",
      ),
    ).toThrow(/invalid process output contract/);
  });

  it("enforces registry query state semantics by mode", () => {
    const treeContext = {
      hive: "HKLM",
      path: WINDOWS_UNINSTALL_REGISTRY_PATH,
      view: "64",
      mode: "tree",
    };
    const defaultContext = {
      ...treeContext,
      path: "SOFTWARE\\Classes\\ave\\shell\\open\\command",
      mode: "default",
    };
    const validEntry = {
      key: `HKEY_LOCAL_MACHINE\\${WINDOWS_UNINSTALL_REGISTRY_PATH}\\Ave`,
      view: "64",
      values: { DisplayName: "Ave" },
    };
    const validTree = {
      keyExists: true,
      valueExists: false,
      value: null,
      valueKind: null,
      entries: [validEntry],
    };
    const missingKey = {
      keyExists: false,
      valueExists: false,
      value: null,
      valueKind: null,
      entries: [],
    };

    const validCases = [
      {
        name: "missing tree key",
        context: treeContext,
        result: missingKey,
      },
      {
        name: "missing default key",
        context: defaultContext,
        result: missingKey,
      },
      { name: "tree result", context: treeContext, result: validTree },
      {
        name: "default value absent",
        context: defaultContext,
        result: {
          keyExists: true,
          valueExists: false,
          value: null,
          valueKind: null,
          entries: [],
        },
      },
      {
        name: "default value present",
        context: defaultContext,
        result: {
          keyExists: true,
          valueExists: true,
          value: '"C:\\Program Files\\Ave\\Ave.exe" "%1"',
          valueKind: "String",
          entries: [],
        },
      },
      {
        name: "default empty string present",
        context: defaultContext,
        result: {
          keyExists: true,
          valueExists: true,
          value: "",
          valueKind: "String",
          entries: [],
        },
      },
    ];
    for (const testCase of validCases) {
      expect(
        validateRegistryQueryResult(testCase.result, testCase.context),
        testCase.name,
      ).toBe(testCase.result);
    }

    const invalidCases = [
      {
        name: "unknown mode",
        context: { ...treeContext, mode: "values" },
        result: validTree,
        error: /unsupported registry query validation mode/,
      },
      {
        name: "missing key with an entry",
        context: treeContext,
        result: { ...missingKey, entries: [validEntry] },
        error: /invalid missing-key state/,
      },
      {
        name: "missing key with valueExists and a value",
        context: defaultContext,
        result: { ...missingKey, valueExists: true, value: "command" },
        error: /invalid missing-key state/,
      },
      {
        name: "missing key with a non-null value",
        context: defaultContext,
        result: { ...missingKey, value: "command" },
        error: /invalid missing-key state/,
      },
      {
        name: "tree with valueExists",
        context: treeContext,
        result: { ...validTree, valueExists: true, value: "command" },
        error: /tree query returned an invalid state/,
      },
      {
        name: "tree with a non-null value",
        context: treeContext,
        result: { ...validTree, value: "command" },
        error: /tree query returned an invalid state/,
      },
      {
        name: "default with entries",
        context: defaultContext,
        result: { ...missingKey, keyExists: true, entries: [validEntry] },
        error: /default query returned an invalid state/,
      },
      {
        name: "default absent value with non-null payload",
        context: defaultContext,
        result: { ...missingKey, keyExists: true, value: "command" },
        error: /default query returned an invalid state/,
      },
      {
        name: "default present value with non-string payload",
        context: defaultContext,
        result: {
          ...missingKey,
          keyExists: true,
          valueExists: true,
          value: 7,
        },
        error: /default query returned an invalid state/,
      },
      {
        name: "missing valueKind contract",
        context: defaultContext,
        result: {
          keyExists: true,
          valueExists: false,
          value: null,
          entries: [],
        },
        error: /invalid contract/,
      },
      {
        name: "non-string valueKind contract",
        context: defaultContext,
        result: { ...missingKey, valueKind: 7 },
        error: /invalid contract/,
      },
      {
        name: "missing key with a value kind",
        context: defaultContext,
        result: { ...missingKey, valueKind: "String" },
        error: /invalid missing-key state/,
      },
      {
        name: "tree with a value kind",
        context: treeContext,
        result: { ...validTree, valueKind: "String" },
        error: /tree query returned an invalid state/,
      },
      {
        name: "default absent value with a kind",
        context: defaultContext,
        result: { ...missingKey, keyExists: true, valueKind: "String" },
        error: /default query returned an invalid state/,
      },
      {
        name: "default present value with a null kind",
        context: defaultContext,
        result: {
          ...missingKey,
          keyExists: true,
          valueExists: true,
          value: "command",
        },
        error: /default query returned an invalid state/,
      },
      {
        name: "non-array entries contract",
        context: treeContext,
        result: { ...validTree, entries: "not-an-array" },
        error: /invalid contract/,
      },
    ];
    for (const testCase of invalidCases) {
      expect(
        () => validateRegistryQueryResult(testCase.result, testCase.context),
        testCase.name,
      ).toThrow(testCase.error);
    }
  });

  it("rejects malformed registry tree entry shapes before absence checks", () => {
    const context = {
      hive: "HKLM",
      path: WINDOWS_UNINSTALL_REGISTRY_PATH,
      view: "64",
      mode: "tree",
    };
    const validEntry = {
      key: `HKEY_LOCAL_MACHINE\\${WINDOWS_UNINSTALL_REGISTRY_PATH}\\Ave`,
      view: "64",
      values: { DisplayName: "Ave" },
    };
    const validResult = {
      keyExists: true,
      valueExists: false,
      value: null,
      valueKind: null,
      entries: [validEntry],
    };

    for (const malformedEntry of [
      null,
      [],
      { ...validEntry, key: "" },
      { ...validEntry, view: "32" },
      { ...validEntry, values: null },
      { ...validEntry, values: [] },
      { ...validEntry, values: { DisplayName: 7 } },
    ]) {
      expect(() =>
        validateRegistryQueryResult(
          { ...validResult, entries: [malformedEntry] },
          context,
        ),
      ).toThrow(/malformed entry/);
    }
  });

  isolatedWindowsInstallerTest(
    "queries the real uninstall tree with a nonexistent exact filter and keeps JSON small",
    () => {
      const displayNameFilter = `AVE-NOT-PRESENT-${randomUUID()}-${randomUUID()}`;
      const keyExistence: boolean[] = [];

      for (const view of ["64", "32"]) {
        const result = runRegistryQueryScript({
          AVE_REGISTRY_HIVE: "HKLM",
          AVE_REGISTRY_PATH: WINDOWS_UNINSTALL_REGISTRY_PATH,
          AVE_REGISTRY_VIEW: view,
          AVE_REGISTRY_MODE: "tree",
          AVE_REGISTRY_DISPLAY_NAME_FILTER: displayNameFilter,
        });
        expect(result.error).toBeUndefined();
        expect(result.status).toBe(0);
        expect(result.stdout.length).toBeLessThan(2_000);
        const parsed = parseJsonProcessResult(
          {
            stdout: result.stdout,
            stderr: result.stderr,
            stdoutTruncated: false,
            stderrTruncated: false,
          },
          `PowerShell registry ${view}-bit query`,
        );
        expect(parsed.entries).toEqual([]);
        keyExistence.push(parsed.keyExists);
      }
      expect(keyExistence).toContain(true);

      const missingFilter = runRegistryQueryScript({
        AVE_REGISTRY_HIVE: "HKLM",
        AVE_REGISTRY_PATH: WINDOWS_UNINSTALL_REGISTRY_PATH,
        AVE_REGISTRY_VIEW: "64",
        AVE_REGISTRY_MODE: "tree",
      });
      expect(missingFilter.status).not.toBe(0);
      expect(`${missingFilter.stdout}\n${missingFilter.stderr}`).toContain(
        "AVE_REGISTRY_DISPLAY_NAME_FILTER is required for tree mode",
      );

      const defaultMode = runRegistryQueryScript({
        AVE_REGISTRY_HIVE: "HKCU",
        AVE_REGISTRY_PATH: "SOFTWARE\\Classes\\ave\\shell\\open\\command",
        AVE_REGISTRY_VIEW: "64",
        AVE_REGISTRY_MODE: "default",
      });
      expect(defaultMode.error).toBeUndefined();
      expect(defaultMode.status).toBe(0);
      const parsedDefault = JSON.parse(defaultMode.stdout.trim());
      expect(typeof parsedDefault.keyExists).toBe("boolean");
      expect(parsedDefault.entries).toEqual([]);
      expect(
        validateRegistryQueryResult(parsedDefault, {
          hive: "HKCU",
          path: "SOFTWARE\\Classes\\ave\\shell\\open\\command",
          view: "64",
          mode: "default",
        }),
      ).toBe(parsedDefault);
    },
  );

  it("uses fail-closed .NET registry views and cross-checks machine uninstall commands", () => {
    const smoke = readRepoFile("scripts/smoke-windows-nsis-installer.mjs");

    expect(smoke).toContain('const REGISTRY_VIEWS = ["64", "32"]');
    expect(smoke).toContain("[Microsoft.Win32.RegistryHive]::LocalMachine");
    expect(smoke).toContain("[Microsoft.Win32.RegistryHive]::CurrentUser");
    expect(smoke).toContain("[Microsoft.Win32.RegistryView]::Registry64");
    expect(smoke).toContain("[Microsoft.Win32.RegistryView]::Registry32");
    expect(smoke).toContain("$ErrorActionPreference = 'Stop'");
    expect(smoke).toContain("$baseKey.OpenSubKey");
    expect(smoke).toContain('typeof result.keyExists !== "boolean"');
    expect(smoke).not.toContain("registryExecutable");
    expect(smoke).not.toContain("reg.exe");
    expect(smoke).toContain('productUninstallEntries("HKLM")');
    expect(smoke).toContain('productUninstallEntries("HKCU")');
    expect(smoke).toContain("entry.values.InstallLocation");
    expect(smoke).toContain("entry.values.UninstallString");
    expect(smoke).toContain("entry.values.QuietUninstallString");
    expect(smoke).toContain("const exactEntry = await registryQuery(");
    expect(smoke).toMatch(
      /for \(const view of REGISTRY_VIEWS\)[\s\S]+registryPath,\s+view,\s+"default"/,
    );
    expect(smoke).toContain(
      "uninstall left exact HKLM ${view}-bit key (discovered in ${entry.view}-bit view)",
    );
    expect(smoke).toContain("await assertUninstalledSurface(machineInstall)");
    expect(smoke).toContain(
      "await assertUninstalledSurface(state.machineInstall)",
    );
    expect(smoke).not.toContain(
      "assertUninstalledSurface(machineInstall.installDir)",
    );
    expect(smoke).toContain("machineUninstallExecutable(");
    expect(smoke).toContain("/allusers");
    expect(smoke).toContain("/currentuser");
    expect(smoke).toContain('["/S", "/allusers"]');
    expect(smoke).not.toContain('["/S", "/currentuser"]');
    expect(smoke).toContain(
      "pathToFileURL(resolve(process.argv[1])).href === import.meta.url",
    );
    expect(smoke).toContain("if (isEntrypoint) main().catch(failSmoke)");
  });

  it("verifies the complete machine protocol contract and owner-only cleanup", () => {
    const smoke = readRepoFile("scripts/smoke-windows-nsis-installer.mjs");
    const installer = readRepoFile("build/installer.nsh");

    expect(installer).toContain(
      'WriteRegStr SHELL_CONTEXT "Software\\Classes\\ave" "" "URL:ave"',
    );
    expect(installer).toContain(
      'WriteRegStr SHELL_CONTEXT "Software\\Classes\\ave" "URL Protocol" ""',
    );
    const expectedProtocolCommand =
      "'\"" + "$INSTDIR\\${APP_EXECUTABLE_FILENAME}" + '" "%1"\'';
    expect(installer).toContain(
      'WriteRegStr SHELL_CONTEXT "Software\\Classes\\ave\\shell\\open\\command" "" ' +
        expectedProtocolCommand,
    );
    expect(installer).toContain(
      'WriteRegStr SHELL_CONTEXT "Software\\Classes\\ave\\DefaultIcon" ""',
    );

    const cleanupStart = installer.indexOf("ave_remove_files_done:");
    const cleanupEnd = installer.indexOf("ave_protocol_cleanup_done:");
    const cleanup = installer.slice(cleanupStart, cleanupEnd);
    expect(cleanupStart).toBeGreaterThan(
      installer.indexOf('RMDir /r "$INSTDIR"'),
    );
    expect(cleanupEnd).toBeGreaterThan(cleanupStart);
    expect(cleanup).toContain("${if} ${isUpdated}");
    expect(cleanup).toContain('${GetOptions} $R0 "--updated" $R1');
    const firstOwnerRead = cleanup.indexOf("ReadRegStr $R1 SHELL_CONTEXT");
    expect(
      cleanup
        .slice(0, firstOwnerRead)
        .match(/Goto ave_protocol_cleanup_done/g),
    ).toHaveLength(2);
    expect(cleanup).toContain(
      'ReadRegStr $R1 SHELL_CONTEXT "Software\\Classes\\ave\\shell\\open\\command" ""',
    );
    expect(cleanup).toContain(
      'ReadRegStr $R1 HKEY_CURRENT_USER "Software\\Classes\\ave\\shell\\open\\command" ""',
    );
    expect(cleanup).toContain("StrCmp $R1 $R2");
    expect(cleanup).toContain(
      "StrCpy $R0 '\"$INSTDIR\\${APP_EXECUTABLE_FILENAME}\",0'",
    );
    expect(cleanup).not.toContain(
      "StrCpy $R0 '$INSTDIR\\${APP_EXECUTABLE_FILENAME}",
    );
    expect(
      cleanup.match(
        /ReadRegStr \$R1 (?:SHELL_CONTEXT|HKEY_CURRENT_USER) "Software\\Classes\\ave\\DefaultIcon" ""/g,
      ),
    ).toHaveLength(2);
    expect(cleanup.match(/StrCmpS \$R1 "URL:ave"/g)).toHaveLength(2);
    expect(cleanup).toContain(
      'DeleteRegValue SHELL_CONTEXT "Software\\Classes\\ave" "URL Protocol"',
    );
    expect(cleanup).toContain(
      'DeleteRegValue HKEY_CURRENT_USER "Software\\Classes\\ave" "URL Protocol"',
    );
    expect(installer).toContain(
      "!macro aveDeleteExactEmptyRegistryKey _root _parent _child",
    );
    expect(installer).toContain("advapi32::RegOpenKeyExW");
    expect(installer).toContain("shlwapi::SHDeleteEmptyKeyW");
    expect(installer).toContain(
      "IntOp $0 $0 | ${AVE_KEY_WOW64_64KEY}",
    );
    expect(installer).toContain(
      "IntOp $0 $0 | ${AVE_KEY_WOW64_32KEY}",
    );
    expect(
      cleanup.match(
        /!insertmacro aveDeleteExactEmptyRegistryKey 0x8000000[12] "Software\\Classes/g,
      ),
    ).toHaveLength(10);
    expect(
      cleanup.match(/!insertmacro aveDeleteExactEmptyRegistryKey 0x80000002/g),
    ).toHaveLength(5);
    expect(
      cleanup.match(/!insertmacro aveDeleteExactEmptyRegistryKey 0x80000001/g),
    ).toHaveLength(5);
    expect(installer).not.toContain(
      "!macro aveDeleteRegKeyIfNoValuesOrSubkeys",
    );
    expect(cleanup).not.toMatch(
      /^\s*DeleteRegKey .*Software\\Classes\\ave/m,
    );

    expect(smoke).toContain("AVE_REGISTRY_VALUE_NAME");
    expect(smoke).toContain('registration.rootDefault !== "URL:ave"');
    expect(smoke).toContain('registration.urlProtocol !== ""');
    expect(smoke).toContain('registration.urlProtocolKind !== "String"');
    expect(smoke).toContain("urlProtocolKind: urlProtocol.valueKind");
    expect(smoke).toContain(
      "isExactProtocolCommand(registration.command, installedExe)",
    );
    const appStop = smoke.indexOf("await state.runningApp.stop()");
    const hkcuAfterStop = smoke.indexOf(
      'await assertNoCurrentUserProtocolHandlers("installed app launch")',
    );
    const postLaunchProbe = smoke.indexOf('await assertLegacySandboxStateAbsent("after first launch"');
    expect(hkcuAfterStop).toBeGreaterThan(appStop);
    expect(hkcuAfterStop).toBeLessThan(postLaunchProbe);

    expect(installer).toContain(
      "!macro aveIsExactEmptyUrlProtocolRegSz _root _out",
    );
    expect(installer).toContain("advapi32::RegGetValueW");
    expect(installer).toContain("${AVE_RRF_RT_REG_SZ}");
    expect(installer).toContain("${AVE_RRF_NOEXPAND}");
    expect(installer).toContain("${AVE_RRF_ZEROONFAILURE}");
    expect(installer).toContain("${AVE_RRF_SUBKEY_WOW6464KEY}");
    expect(installer).toContain("${AVE_RRF_SUBKEY_WOW6432KEY}");
    expect(installer).toContain("System::Call '*(&i2 65535) p .r2'");
    expect(installer).toContain("${AndIf} $3 = 1");
    expect(installer).toContain("${AndIf} $4 = 2");
    expect(installer).toContain("System::Call '*$2(&i2 .r6)'");
    expect(installer).toContain("${If} $6 = 0");
    expect(cleanup).toContain(
      "!insertmacro aveIsExactEmptyUrlProtocolRegSz 0x80000002 $R1",
    );
    expect(cleanup).toContain(
      "!insertmacro aveIsExactEmptyUrlProtocolRegSz 0x80000001 $R1",
    );
    expect(cleanup).not.toMatch(
      /ReadRegStr \$R1 .* "Software\\Classes\\ave" "URL Protocol"/,
    );
    expect(
      cleanup.match(/!insertmacro aveIsExactEmptyUrlProtocolRegSz/g),
    ).toHaveLength(2);
    expect(cleanup.match(/StrCmp \$R1 "1" 0 \+2/g)).toHaveLength(2);

    expect(smoke).toContain("PROTOCOL_ICON_REGISTRY_PATH");
    expect(smoke).toContain("defaultIcon:");
    expect(smoke).toContain(
      "isExactProtocolIcon(registration.defaultIcon, installedExe)",
    );
    expect(smoke).not.toContain("protocolCommands(");
    expect(FOREIGN_PROTOCOL_FIXTURE_SCRIPT).toContain(
      "[Microsoft.Win32.RegistryValueKind]::Binary",
    );
    expect(FOREIGN_PROTOCOL_FIXTURE_SCRIPT).toContain(
      "[Microsoft.Win32.RegistryValueKind]::ExpandString",
    );
    expect(smoke).toContain('kind: keepAppData ? "ExpandString" : "Binary"');
    expect(smoke).toContain("AVE_FOREIGN_PROTOCOL_KIND: fixture.kind");
    expect(FOREIGN_PROTOCOL_FIXTURE_SCRIPT).not.toContain(
      "AVE_REGISTRY_VIEW -eq '64'",
    );
    expect(FOREIGN_PROTOCOL_FIXTURE_SCRIPT).toContain(
      "function Remove-EmptyFixtureKey",
    );
    expect(REGISTRY_QUERY_SCRIPT).not.toContain(
      "function Remove-EmptyFixtureKey",
    );
    expect(FOREIGN_PROTOCOL_FIXTURE_SCRIPT).toContain(
      "if (([byte[]]$rootKey.GetValue('URL Protocol')).Length -ne 0)",
    );
    expect(FOREIGN_PROTOCOL_FIXTURE_SCRIPT).not.toContain("::DWord");
    expect(FOREIGN_PROTOCOL_FIXTURE_SCRIPT).not.toContain("$fixtureDword");
    expect(FOREIGN_PROTOCOL_FIXTURE_SCRIPT).toContain(
      "foreign named command value was removed",
    );
    expect(FOREIGN_PROTOCOL_FIXTURE_SCRIPT).toContain("'assert-preserved'");
    expect(FOREIGN_PROTOCOL_FIXTURE_SCRIPT).toContain("'cleanup'");

    const uninstallFlow = smoke.slice(
      smoke.indexOf("async function uninstallAndVerify"),
      smoke.indexOf("async function cleanupFailedInstallerPass"),
    );
    const processExit = uninstallFlow.indexOf("await runLimitedUninstaller");
    const uninstallRegistrationBarrier = uninstallFlow.indexOf(
      "await waitForExactUninstallRegistrationRemoved",
    );
    const installedExeRemoval = uninstallFlow.indexOf(
      "await waitForFileRemoved",
    );
    const notificationPostcondition = uninstallFlow.indexOf(
      "await assertRuntimeNotificationArtifactsRemoved(machineInstall)",
    );
    const foreignProtocolPostcondition = uninstallFlow.indexOf(
      "await assertForeignProtocolFixturePreserved",
    );
    for (const index of [
      processExit,
      uninstallRegistrationBarrier,
      installedExeRemoval,
      notificationPostcondition,
      foreignProtocolPostcondition,
    ]) {
      expect(index).toBeGreaterThanOrEqual(0);
    }
    expect(uninstallRegistrationBarrier).toBeGreaterThan(processExit);
    expect(installedExeRemoval).toBeGreaterThan(uninstallRegistrationBarrier);
    expect(notificationPostcondition).toBeGreaterThan(installedExeRemoval);
    expect(foreignProtocolPostcondition).toBeGreaterThan(
      notificationPostcondition,
    );
    expect(
      uninstallFlow.indexOf("await assertForeignProtocolFixturePreserved"),
    ).toBeLessThan(
      uninstallFlow.indexOf("await cleanupForeignProtocolFixture"),
    );
    expect(
      uninstallFlow.indexOf("await cleanupForeignProtocolFixture"),
    ).toBeLessThan(uninstallFlow.indexOf("await assertUninstalledSurface"));
    const fixtureAttachIndex = smoke.indexOf(
      "state.foreignProtocolFixture = createForeignProtocolFixture(keepAppData)",
    );
    const fixtureSeedIndex = smoke.indexOf(
      "await seedForeignProtocolFixture(state.foreignProtocolFixture)",
    );
    expect(fixtureAttachIndex).toBeGreaterThanOrEqual(0);
    expect(fixtureSeedIndex).toBeGreaterThan(fixtureAttachIndex);
    expect(smoke).toContain("foreignProtocolFixture: null");
  });

  it("enforces notification residue only for exact owned provenance", async () => {
    const unexpectedPathProbe = () => {
      throw new Error("path probe must not run");
    };
    const unexpectedToastProbe = async () => {
      throw new Error("toast probe must not run");
    };
    await expect(
      assertRuntimeNotificationArtifactsRemoved(
        { runtimeShortcutProvenance: null },
        {
          pathExists: unexpectedPathProbe,
          findToastRegistrations: unexpectedToastProbe,
        },
      ),
    ).resolves.toBeUndefined();

    await expect(
      assertRuntimeNotificationArtifactsRemoved(
        {
          runtimeShortcutProvenance: {
            ownedBeforeUninstall: true,
            path: "",
            toastClsid: null,
          },
        },
        {
          pathExists: unexpectedPathProbe,
          findToastRegistrations: unexpectedToastProbe,
        },
      ),
    ).rejects.toThrow("requires owned shortcut path and toast CLSID provenance");

    const owned = {
      runtimeShortcutProvenance: {
        ownedBeforeUninstall: true,
        path: "C:\\Users\\runner\\Programs\\Ave.lnk",
        toastClsid: "{62FD3EFB-B3D2-4235-9402-6979F52C0286}",
      },
    };
    await expect(
      assertRuntimeNotificationArtifactsRemoved(owned, {
        pathExists: () => true,
        findToastRegistrations: async () => [],
      }),
    ).rejects.toThrow("notification shortcut residue");

    await expect(
      assertRuntimeNotificationArtifactsRemoved(owned, {
        pathExists: () => false,
        findToastRegistrations: async () => [{ view: 64 }],
      }),
    ).rejects.toThrow("notification toast residue in HKCU views 64");

    await expect(
      assertRuntimeNotificationArtifactsRemoved(owned, {
        pathExists: () => false,
        findToastRegistrations: async () => [],
      }),
    ).resolves.toBeUndefined();
  });

  it("requires the genuine uninstaller to clean exact current-user notification artifacts", () => {
    const smoke = readRepoFile("scripts/smoke-windows-nsis-installer.mjs");
    const installer = readRepoFile("build/installer.nsh");
    const cleanup = readRepoFile(
      "build/uninstall-windows-notification-artifacts.ps1",
    );
    const earlyBoot = readRepoFile("src/main/early-boot-env.ts");

    const runPassStart = smoke.indexOf("async function runInstallerPass");
    const runPassEnd = smoke.indexOf("async function main", runPassStart);
    const runPass = smoke.slice(runPassStart, runPassEnd);
    const appStop = runPass.indexOf("await state.runningApp.stop()");
    const hkcuAfterStop = runPass.indexOf(
      'await assertNoCurrentUserProtocolHandlers("installed app launch")',
    );
    const ownershipAssertion = runPass.indexOf(
      "await assertRuntimeNotificationArtifacts(state.machineInstall)",
    );
    const normalUninstall = runPass.indexOf("await uninstallAndVerify(");

    expect(hkcuAfterStop).toBeGreaterThan(appStop);
    expect(ownershipAssertion).toBeGreaterThan(hkcuAfterStop);
    expect(normalUninstall).toBeGreaterThan(ownershipAssertion);
    expect(runPass).not.toContain(
      "cleanupOwnedRuntimeNotificationArtifacts(state.machineInstall)",
    );

    const failureStart = smoke.indexOf(
      "async function cleanupFailedInstallerPass",
    );
    const failureEnd = smoke.indexOf(
      "async function runInstallerPass",
      failureStart,
    );
    const failureCleanup = smoke.slice(failureStart, failureEnd);
    const failureOwnerCleanup = failureCleanup.indexOf(
      "await cleanupOwnedRuntimeNotificationArtifacts(state.machineInstall)",
    );
    const failureUninstaller = failureCleanup.indexOf(
      "uninstaller process exit",
      failureOwnerCleanup,
    );
    expect(failureOwnerCleanup).toBeGreaterThanOrEqual(0);
    expect(failureUninstaller).toBeGreaterThan(failureOwnerCleanup);

    expect(smoke).toContain("System.AppUserModel.ID");
    expect(smoke).toContain("System.AppUserModel.ToastActivatorCLSID");
    expect(smoke).toContain("toastActivatorRegistrations(toastClsid)");
    expect(smoke).toContain(
      "uninstall left current-user toast CLSID residue",
    );
    expect(smoke).not.toContain("unlinkSync(");

    const customUninstallStart = installer.indexOf("!macro customUnInstall");
    const updaterGate = installer.indexOf(
      '${GetOptions} $R0 "--updated" $R2',
      customUninstallStart,
    );
    const cleanupExitSentinel = installer.indexOf(
      'StrCpy $R4 "1"',
      updaterGate,
    );
    const cleanupFailureSentinel = installer.indexOf(
      'StrCpy $R5 "Ave notification cleanup did not run"',
      cleanupExitSentinel,
    );
    const productCleanup = installer.indexOf(
      "UAC_AsUser_Call Function un.aveCleanupCurrentUserNotificationArtifacts",
      cleanupFailureSentinel,
    );
    const cleanupFunctionStart = installer.indexOf(
      "Function un.aveCleanupCurrentUserNotificationArtifacts",
    );
    const cleanupFunctionEnd = installer.indexOf(
      "FunctionEnd",
      cleanupFunctionStart,
    );
    const cleanupFunction = installer.slice(
      cleanupFunctionStart,
      cleanupFunctionEnd,
    );
    const cleanupEnd = installer.indexOf("ave_skip_genuine_uninstall:");
    expect(cleanupExitSentinel).toBeGreaterThan(updaterGate);
    expect(cleanupFailureSentinel).toBeGreaterThan(cleanupExitSentinel);
    expect(productCleanup).toBeGreaterThan(cleanupFailureSentinel);
    expect(cleanupEnd).toBeGreaterThan(productCleanup);
    expect(installer).toContain("${UAC_SYNCREGISTERS}");
    expect(installer).toContain("${if} $R4 != 0");

    expect(cleanupFunction).toContain(
      'StrCpy $R6 "$SYSDIR\\WindowsPowerShell\\v1.0\\powershell.exe"',
    );
    expect(cleanupFunction).toContain(
      "kernel32::IsWow64Process2(p -1, *i .R7, *i .R8) i .R9",
    );
    expect(cleanupFunction).not.toContain("*i .r7");
    expect(cleanupFunction).toContain(
      "IntCmp $R8 0x014c ave_notification_powershell_path_ready",
    );
    expect(cleanupFunction).toContain(
      "IntCmp $R8 0x8664 ave_notification_use_sysnative",
    );
    expect(cleanupFunction).toContain(
      "IntCmp $R8 0xaa64 ave_notification_use_sysnative",
    );
    expect(cleanupFunction).toContain(
      'StrCpy $R6 "$WINDIR\\Sysnative\\WindowsPowerShell\\v1.0\\powershell.exe"',
    );
    expect(cleanupFunction).toContain("IfErrors ave_notification_arch_probe_failed");
    expect(cleanupFunction).toContain('IfFileExists "$R6"');
    expect(cleanupFunction).toContain('StrCmp $R4 "error"');
    const clearModulePath = cleanupFunction.indexOf('SetEnvironmentVariableW(w "PSModulePath", p 0)');
    const spawnCleanup = cleanupFunction.indexOf("nsExec::ExecToStack");
    const restoreModulePath = cleanupFunction.indexOf('SetEnvironmentVariableW(w "PSModulePath", p R7)');
    expect(cleanupFunction).toContain('GetEnvironmentVariableW(w "PSModulePath", p 0, i 0)');
    expect(cleanupFunction).toContain('GetEnvironmentVariableW(w "PSModulePath", p R7, i R8)');
    expect(cleanupFunction).toContain("System::Alloc $R9");
    expect(cleanupFunction).not.toContain('ReadEnvStr $R7 "PSModulePath"');
    expect(clearModulePath).toBeGreaterThan(0);
    expect(spawnCleanup).toBeGreaterThan(clearModulePath);
    expect(restoreModulePath).toBeGreaterThan(spawnCleanup);
    expect(cleanupFunction).toContain("IntCmp $R8 0 ave_notification_module_env_failed");
    expect(cleanupFunction).toContain("IntCmp $R8 0 ave_notification_module_env_restore_failed");
    for (const label of ["ave_notification_module_env_failed:", "ave_notification_module_env_restore_failed:"]) {
      const branch = cleanupFunction.slice(cleanupFunction.indexOf(label));
      expect(branch.slice(0, branch.search(/\n\s*(Return|FunctionEnd)/))).toContain('StrCpy $R4 "1"');
    }
    expect(cleanupFunction).toContain("PSModulePath could not be restored after cleanup (cleanup exit $R4)");
    expect(cleanupFunction).toContain(
      "PowerShell executable is missing at $R6",
    );
    expect(cleanupFunction).toContain(
      "Windows native architecture detection failed",
    );
    expect(installer).toContain("Push $R6");
    expect(installer).toContain("Pop $R6");
    expect(installer).toContain("Push $R7");
    expect(installer).toContain("Pop $R7");
    expect(installer).toContain("Push $R8");
    expect(installer).toContain("Pop $R8");
    expect(installer).toContain("Push $R9");
    expect(installer).toContain("Pop $R9");

    const uninstallFlow = smoke.slice(
      smoke.indexOf("async function uninstallAndVerify"),
      smoke.indexOf("async function cleanupFailedInstallerPass"),
    );
    const processExit = uninstallFlow.indexOf("await runLimitedUninstaller");
    const uninstallRegistrationBarrier = uninstallFlow.indexOf(
      "await waitForExactUninstallRegistrationRemoved",
    );
    const installedExeRemoval = uninstallFlow.indexOf(
      "await waitForFileRemoved",
    );
    const notificationPostcondition = uninstallFlow.indexOf(
      "await assertRuntimeNotificationArtifactsRemoved(machineInstall)",
    );
    const foreignProtocolPostcondition = uninstallFlow.indexOf(
      "await assertForeignProtocolFixturePreserved",
    );
    for (const index of [
      processExit,
      uninstallRegistrationBarrier,
      installedExeRemoval,
      notificationPostcondition,
      foreignProtocolPostcondition,
    ]) {
      expect(index).toBeGreaterThanOrEqual(0);
    }
    expect(uninstallRegistrationBarrier).toBeGreaterThan(processExit);
    expect(installedExeRemoval).toBeGreaterThan(uninstallRegistrationBarrier);
    expect(notificationPostcondition).toBeGreaterThan(installedExeRemoval);
    expect(notificationPostcondition).toBeLessThan(
      foreignProtocolPostcondition,
    );
    expect(uninstallFlow).toContain(
      "await waitForExactUninstallRegistrationRemoved(machineInstall, timeoutMs);",
    );
    expect(uninstallFlow).toContain(
      "await waitForFileRemoved(machineInstall.installedExe, timeoutMs);",
    );
    expect(smoke).toContain("machineInstall.registryPath");
    expect(smoke).toContain("key survived in registry views:");

    expect(cleanup).toContain("RegistryView]::Registry64");
    expect(cleanup).toContain("RegistryView]::Registry32");
    expect(cleanup).toContain("System.AppUserModel.ID");
    expect(cleanup).toContain("System.AppUserModel.ToastActivatorCLSID");
    expect(cleanup).toContain('ReadSlot("CustomActivator", [Microsoft.Win32.RegistryValueKind]::DWord)');
    expect(cleanup).toContain("RegQueryValueExW(handle, name");
    expect(cleanup).toContain("SetFileInformationByHandle(stream.SafeFileHandle, FileRenameInfo");
    expect(cleanup).toContain("SetFileInformationByHandle(stream.SafeFileHandle, FileDispositionInfo");
    expect(cleanup).toContain("$restoreFile.RenameTo($shortcutPath)");
    expect(cleanup).toContain(".ave-nsis-per-machine-v1");
    expect(cleanup).toContain(
      'ValidateSet("removed", "foreign-preserved", "verified-absent", "contract-failed")',
    );
    expect(cleanup).toContain(
      'throw "the exact zero-byte regular NSIS marker contract is unavailable:',
    );
    expect(cleanup).not.toContain(
      "Preserved notification artifacts because the exact NSIS marker contract is unavailable.",
    );
    expect(cleanup).toContain("Get-ShortcutOwnershipMismatches");
    expect(cleanup).toContain(
      "if (-not (Test-SamePath $record.Target $installedExe))",
    );
    expect(cleanup).toContain(
      "preserved same-target partial-owned shortcut; mismatched fields:",
    );
    expect(cleanup).toContain(
      "preserved same-target partial-owned shortcut at final postcondition; mismatched fields:",
    );
    expect(cleanup).not.toContain(
      "same-target shortcut has partial Ave ownership; mismatched fields:",
    );
    expect(cleanup).not.toContain(
      "a same-target partial-owned shortcut survived; mismatched fields:",
    );
    const mismatchCheck = cleanup.indexOf("if ($mismatches.Count -ne 0)");
    const partialPreserve = cleanup.indexOf(
      "preserved same-target partial-owned shortcut;",
      mismatchCheck,
    );
    const exactOwnedElse = cleanup.indexOf("else {", partialPreserve);
    const quarantineMove = cleanup.indexOf(
      "$parkFile.RenameTo($quarantinePath)",
      exactOwnedElse,
    );
    expect(mismatchCheck).toBeGreaterThanOrEqual(0);
    expect(partialPreserve).toBeGreaterThan(mismatchCheck);
    expect(exactOwnedElse).toBeGreaterThan(partialPreserve);
    expect(quarantineMove).toBeGreaterThan(exactOwnedElse);
    expect(cleanup.slice(mismatchCheck, exactOwnedElse)).not.toContain("throw");
    expect(cleanup).toContain(
      "the exact owned shortcut survived the final cleanup postcondition",
    );
    expect(cleanup).toContain(
      'Write-CleanupEvent "contract-failed" "notification-artifacts"',
    );
    expect(cleanup).toContain(
      'Write-CleanupEvent "foreign-preserved" "shortcut"',
    );
    const finalToastCheck = cleanup.indexOf(
      "Confirm-ToastRegistrationsAbsent $installedExe $candidateClsids",
    );
    const finalShortcutCheck = cleanup.lastIndexOf(
      "$shortcutResidue = Get-ShortcutAttributes $shortcutPath",
    );
    expect(finalShortcutCheck).toBeGreaterThanOrEqual(0);
    expect(finalToastCheck).toBeGreaterThan(finalShortcutCheck);
    const quarantineIdentityCheck = cleanup.indexOf("$deleteFile.Matches($verifiedFile, $digest)");
    expect(quarantineIdentityCheck).toBeGreaterThan(finalToastCheck);
    expect(cleanup.indexOf("$deleteFile.Delete()")).toBeGreaterThan(quarantineIdentityCheck);

    expect(earlyBoot).toContain(
      '"{62FD3EFB-B3D2-4235-9402-6979F52C0286}"',
    );
    expect(earlyBoot).toContain("app.setToastActivatorCLSID(");
  });

  it("checks for legacy sandbox state at every fresh-install checkpoint", () => {
    const smoke = readRepoFile("scripts/smoke-windows-nsis-installer.mjs");

    for (const phase of [
      "before install",
      "after install",
      "after first launch",
      "after genuine uninstall",
      "after failed-pass cleanup",
    ]) {
      expect(smoke).toContain(`assertLegacySandboxStateAbsent("${phase}"`);
    }
    expect(smoke).toContain('queryRegistryDefault("HKLM", sandboxKey, view)');
    expect(smoke).toContain('queryRegistryValue("HKLM", userListKey, view, "srt-sandbox")');
  });

  it("queries machine state and install ACLs without the legacy helper", () => {
    for (const check of [
      "Get-LocalUser",
      "Get-LocalGroup",
      "$env:ProgramData",
      "$env:LOCALAPPDATA",
      "netsh.exe wfp show state",
      "2c5d0ad6-5f3b-4d4e-9b8f-1a3e7c9d0b21",
      "filterKey",
      "resources/app.asar.unpacked/node_modules/@anthropic-ai/sandbox-runtime",
      "Test-Path -LiteralPath $legacyPackage",
      "icacls.exe $env:AVE_NSIS_INSTALL_DIR",
    ]) {
      expect(LEGACY_SANDBOX_STATE_SCRIPT).toContain(check);
    }
    expect(LEGACY_SANDBOX_STATE_SCRIPT).toContain("WFP export is missing sublayer or filter state");
    expect(readRepoFile("scripts/smoke-windows-nsis-installer.mjs")).not.toContain("srt-win.exe");
  });

  it("exercises the legacy deletion flag with every GUI and compatibility-flag combination", () => {
    const smoke = readRepoFile("scripts/smoke-windows-nsis-installer.mjs");
    const removal = smoke.slice(smoke.indexOf("async function uninstallAndVerify("), smoke.indexOf("export function assertLimitedUninstallResult("));
    expect(removal).toContain('if (deleteAppData) args.push("--delete-app-data")');
    expect(removal).toContain('args.filter((arg) => arg !== "/S")');
    expect(removal).toContain("await runLimitedUninstaller(machineInstall, args, timeoutMs)");
    const main = smoke.slice(smoke.indexOf("async function main("));
    for (const gui of [true, false]) {
      for (const keepAppData of [true, false]) {
        expect(main).toContain(`{ gui: ${gui}, keepAppData: ${keepAppData} }`);
      }
    }
    expect(main).toContain("gui, keepAppData, deleteAppData: true, launchInstalledApp: false");
    expect(smoke).toContain("const workerArgs = [...args,");
    expect(smoke).toContain("assertUserDataTargetsExist()");
  });

  it("preserves every deduped sentinel in all uninstall modes", () => {
    const smoke = readRepoFile("scripts/smoke-windows-nsis-installer.mjs");

    expect(smoke).toContain(
      'requiredPackageString(packageJson.build?.productName, "build.productName")',
    );
    expect(smoke).toContain('requiredPackageString(packageJson.name, "name")');
    expect(smoke).toContain("USER_DATA_SENTINEL_CONTENT");
    expect(smoke).toContain("hasExpectedUserDataSentinel(target)");
    expect(smoke).toContain("assertUserDataTargetsExist()");
    expect(smoke).not.toContain("assertUserDataTargetsRemoved");
  });

  it("skips per-user notification cleanup only during updater uninstall", () => {
    const installer = readRepoFile("build/installer.nsh");
    const updatedGuard = installer.indexOf("${if} ${isUpdated}");
    const updatedArg = installer.indexOf('${GetOptions} $R0 "--updated"');
    const cleanup = installer.indexOf("UAC_AsUser_Call Function un.aveCleanupCurrentUserNotificationArtifacts");

    expect(updatedGuard).toBeGreaterThanOrEqual(0);
    expect(updatedArg).toBeGreaterThan(updatedGuard);
    expect(cleanup).toBeGreaterThan(updatedArg);
    expect(installer.slice(updatedGuard, updatedArg)).toContain("Goto ave_skip_genuine_uninstall");
    expect(installer.slice(updatedArg, cleanup)).toContain("Goto ave_skip_genuine_uninstall");
    expect(installer).not.toMatch(/\$\{GetOptions\} \$R0 "\/KEEP_APP_DATA"/);
    expect(installer).not.toMatch(/srt-win|srt-sandbox|sandbox-runtime|acl recover|--proxy-port-range/i);
    expect(installer).toContain(
      'WriteRegStr SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" "InstallLocation" "$INSTDIR"',
    );

    const packageJson = JSON.parse(readRepoFile("package.json")) as {
      dependencies?: Record<string, string>;
      build?: { nsis?: { deleteAppDataOnUninstall?: boolean } };
    };
    expect(packageJson.dependencies?.["@anthropic-ai/sandbox-runtime"]).toBeUndefined();
    expect(packageJson.build?.nsis?.deleteAppDataOnUninstall).toBe(false);
  });

  it("hard-stops timed-out trees and reports pass-specific failure cleanup", () => {
    const smoke = readRepoFile("scripts/smoke-windows-nsis-installer.mjs");

    expect(smoke).toContain('"taskkill.exe"');
    expect(smoke).toContain('["/PID", String(child.pid), "/T", "/F"]');
    expect(smoke).toContain("did not exit within the 5s termination grace");
    expect(smoke).toContain("async function cleanupFailedInstallerPass");
    expect(smoke).toContain('...(state.keepAppData ? ["/KEEP_APP_DATA"] : [])');
    expect(smoke).toContain("[windows-installer-smoke] cleanup report");
    expect(smoke).toContain("user-data sentinel content preserved");
    expect(smoke).not.toContain("DELETE userData absent");
  });

  it("attests completed NSIS installs with a final installer-only marker", () => {
    const markerName = ".ave-nsis-per-machine-v1";
    const installer = readRepoFile("build/installer.nsh");
    const smoke = readRepoFile("scripts/smoke-windows-nsis-installer.mjs");

    expect(installer).toContain(
      `!define AVE_NSIS_PER_MACHINE_MARKER "${markerName}"`,
    );
    expect(installer.split(markerName)).toHaveLength(2);
    expect(smoke).toContain(
      `const NSIS_PER_MACHINE_MARKER_NAME = "${markerName}"`,
    );

    const installStart = installer.indexOf("!macro customInstall");
    const installEnd = installer.indexOf("!macroend", installStart);
    const customInstall = installer.slice(installStart, installEnd);
    const uninstallStart = installer.indexOf("!macro customUnInstall");
    const uninstallEnd = installer.indexOf("!macroend", uninstallStart);
    const customUninstall = installer.slice(uninstallStart, uninstallEnd);
    const removeStart = installer.indexOf("!macro customRemoveFiles");
    const removeEnd = installer.indexOf("!macroend", removeStart);
    const customRemoveFiles = installer.slice(removeStart, removeEnd);

    const staleDelete = customInstall.indexOf(
      'Delete "$INSTDIR\\${AVE_NSIS_PER_MACHINE_MARKER}"',
    );
    const protocolWrite = customInstall.indexOf(
      'WriteRegStr SHELL_CONTEXT "Software\\Classes\\ave" "" "URL:ave"',
    );
    const installLocationWrite = customInstall.indexOf(
      'WriteRegStr SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" "InstallLocation" "$INSTDIR"',
    );
    const stickyWriteCheck = customInstall.indexOf(
      'StrCpy $R3 "could not write the per-machine registry contract"',
    );
    const urlTypeReadback = customInstall.indexOf(
      "!insertmacro aveIsExactEmptyUrlProtocolRegSz 0x80000002 $R1",
    );
    const installLocationReadback = customInstall.indexOf(
      'ReadRegStr $R1 SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" "InstallLocation"',
    );
    const markerCreate = customInstall.indexOf(
      'FileOpen $R1 "$INSTDIR\\${AVE_NSIS_PER_MACHINE_MARKER}" w',
    );

    expect(staleDelete).toBeGreaterThanOrEqual(0);
    expect(protocolWrite).toBeGreaterThan(staleDelete);
    expect(stickyWriteCheck).toBeGreaterThan(installLocationWrite);
    expect(customInstall.slice(protocolWrite, stickyWriteCheck)).not.toContain(
      "ClearErrors",
    );
    expect(urlTypeReadback).toBeGreaterThan(stickyWriteCheck);
    expect(installLocationReadback).toBeGreaterThan(urlTypeReadback);
    expect(markerCreate).toBeGreaterThan(installLocationReadback);
    expect(customInstall.lastIndexOf("WriteRegStr")).toBeLessThan(markerCreate);
    expect(customInstall).toContain(
      'FileOpen $R1 "$INSTDIR\\${AVE_NSIS_PER_MACHINE_MARKER}" r',
    );
    expect(customInstall).toContain("FileSeek $R1 0 END $R2");
    expect(customInstall).toContain(
      'Abort "Ave install failed: $R3; the incomplete marker could not be removed"',
    );
    expect(customInstall.match(/Push \$R[123]/g)).toHaveLength(3);
    expect(customInstall.match(/Pop \$R[123]/g)).toHaveLength(3);
    expect(customUninstall).toContain(
      'StrCpy $R3 "$INSTDIR\\${AVE_NSIS_PER_MACHINE_MARKER}"',
    );
    expect(customUninstall).not.toContain(
      'FileOpen $R1 "$INSTDIR\\${AVE_NSIS_PER_MACHINE_MARKER}"',
    );
    expect(customUninstall).not.toContain(
      'Delete "$INSTDIR\\${AVE_NSIS_PER_MACHINE_MARKER}"',
    );
    expect(customRemoveFiles).not.toContain("AVE_NSIS_PER_MACHINE_MARKER");

    expect(smoke).toContain(
      "markerPath: join(installLocation, NSIS_PER_MACHINE_MARKER_NAME)",
    );
    expect(smoke).toContain("const marker = statSync(markerPath)");
    expect(smoke).toContain("!marker.isFile() || marker.size !== 0");
    expect(smoke).toContain("uninstall left NSIS per-machine marker");
    expect(smoke).not.toContain("readFileSync(markerPath");
    expect(smoke).not.toContain("writeFileSync(markerPath");
    const discover = smoke.indexOf(
      "state.machineInstall = await installAndDiscover",
    );
    const installedLaunch = smoke.indexOf(
      "state.runningApp = await startInstalledApp",
    );
    expect(installedLaunch).toBeGreaterThan(discover);
    const installAndDiscoverStart = smoke.indexOf(
      "async function installAndDiscover",
    );
    const installAndDiscoverEnd = smoke.indexOf(
      "async function uninstallAndVerify",
      installAndDiscoverStart,
    );
    const installAndDiscover = smoke.slice(
      installAndDiscoverStart,
      installAndDiscoverEnd,
    );
    expect(
      installAndDiscover.indexOf("await assertInstalledSurface"),
    ).toBeLessThan(installAndDiscover.indexOf("return machineInstall"));
    const failureLabel = customInstall.indexOf(
      "ave_machine_install_contract_failed:",
    );
    expect(failureLabel).toBeGreaterThan(markerCreate);
    expect(
      customInstall.indexOf(
        'Delete "$INSTDIR\\${AVE_NSIS_PER_MACHINE_MARKER}"',
        failureLabel,
      ),
    ).toBeGreaterThan(failureLabel);
  });

  it("enables the installer smoke only on disposable Windows CI", () => {
    const workflow = readRepoFile(".github/workflows/build-installers.yml");
    // The gate opens only for the disposable Windows matrix entry.
    expect(workflow).toContain(
      "AVE_ALLOW_DISPOSABLE_WINDOWS_INSTALLER_SMOKE: ${{ matrix.target == 'win' && '1' || '' }}",
    );
    expect(workflow).not.toContain("AVE_ALLOW_DESTRUCTIVE_UNINSTALL_SMOKE");
    expect(workflow).not.toContain("--skip-windows-installer-smoke");
    expect(workflow.match(/^ {6}AVE_ALLOW_(DISPOSABLE_WINDOWS_INSTALLER|DESTRUCTIVE_UNINSTALL)_SMOKE: .*$/gmu)).toHaveLength(1);
    expect(workflow).toMatch(/name: Verify native owner token flow\n\s+if: matrix\.target == 'win' && github\.event_name == 'workflow_dispatch'\n\s+run: node test\/scripts\/probes\/windows-owner-flow\.mjs/);

    const smoke = readRepoFile("scripts/smoke-windows-nsis-installer.mjs");
    expect(smoke).toContain('"AVE_ALLOW_DISPOSABLE_WINDOWS_INSTALLER_SMOKE"');
    expect(smoke).toContain("assertDisposableSmokeGate()");
  });
});

describe("registry keys marked for deletion", () => {
  const pending = {
    keyExists: false,
    pendingDeletion: true,
    valueExists: false,
    value: null,
    valueKind: null,
    entries: [],
  };
  const absent = {
    keyExists: false,
    valueExists: false,
    value: null,
    valueKind: null,
    entries: [],
  };
  const context = {
    hive: "HKLM",
    path: `${WINDOWS_UNINSTALL_REGISTRY_PATH}\\Ave`,
    view: "64",
    mode: "default",
  };

  function fakeClock() {
    let current = 0;
    const delays: number[] = [];
    return {
      delays,
      now: () => current,
      delay: async (ms: number) => {
        delays.push(ms);
        current += ms;
      },
    };
  }

  it("names Win32 ERROR_KEY_DELETED by the code RegistryKey reports", () => {
    expect(REGISTRY_KEY_DELETED_ERROR).toBe(1018);
    expect(REGISTRY_PENDING_DELETION_SETTLE_MS).toBe(10_000);
  });

  it("reports only ERROR_KEY_DELETED as pending and rethrows every other error", () => {
    const catchBlock = REGISTRY_QUERY_SCRIPT.slice(
      REGISTRY_QUERY_SCRIPT.indexOf("\n} catch {\n"),
      REGISTRY_QUERY_SCRIPT.indexOf("\n} finally {\n"),
    );
    expect(catchBlock).toContain("[System.IO.IOException]");
    expect(catchBlock).toContain(
      `$keyDeleted.HResult -ne ${REGISTRY_KEY_DELETED_ERROR}) { throw }`,
    );
    expect(catchBlock).toContain("pendingDeletion = $true");
    expect(catchBlock.indexOf("{ throw }")).toBeLessThan(
      catchBlock.indexOf("pendingDeletion = $true"),
    );
  });

  it("accepts the pending state only in its absent shape", () => {
    expect(validateRegistryQueryResult(pending, context)).toBe(pending);
    expect(() =>
      validateRegistryQueryResult({ ...pending, keyExists: true }, context),
    ).toThrow(/invalid pending-deletion state/);
    expect(() =>
      validateRegistryQueryResult(
        { ...pending, valueExists: true, value: "x", valueKind: "String" },
        context,
      ),
    ).toThrow(/invalid pending-deletion state/);
    expect(() =>
      validateRegistryQueryResult({ ...absent, pendingDeletion: "yes" }, context),
    ).toThrow(/invalid contract/);
  });

  it("re-queries a pending key until its deletion settles and returns the settled state", async () => {
    const clock = fakeClock();
    const results = [pending, pending, absent];
    let calls = 0;
    const settled = await settleRegistryPendingDeletion(
      async () => results[calls++],
      "HKLM 64-bit test",
      { now: clock.now, delay: clock.delay, pollMs: 250 },
    );
    expect(settled).toBe(absent);
    expect(calls).toBe(3);
    expect(clock.delays).toEqual([250, 250]);
  });

  it("settles every registry query the smoke makes", () => {
    const smoke = readRepoFile("scripts/smoke-windows-nsis-installer.mjs");
    const body = smoke.slice(
      smoke.indexOf("async function registryQuery("),
      smoke.indexOf("export async function settleRegistryPendingDeletion("),
    );
    expect(body).toContain("return await settleRegistryPendingDeletion(");
    expect(body).toContain("await runPowerShellJson(REGISTRY_QUERY_SCRIPT, env)");
    expect(body.match(/runPowerShellJson\(/g)).toHaveLength(1);
  });

  it("returns a settled state without waiting", async () => {
    const clock = fakeClock();
    const present = { ...absent, keyExists: true };
    const settled = await settleRegistryPendingDeletion(
      async () => present,
      "HKLM 64-bit test",
      { now: clock.now, delay: clock.delay },
    );
    expect(settled).toBe(present);
    expect(clock.delays).toEqual([]);
  });

  it("fails with the observed state when the key never settles", async () => {
    const clock = fakeClock();
    let calls = 0;
    await expect(
      settleRegistryPendingDeletion(
        async () => {
          calls += 1;
          return pending;
        },
        "HKLM 64-bit test",
        { now: clock.now, delay: clock.delay, timeoutMs: 1_000, pollMs: 250 },
      ),
    ).rejects.toThrow(
      /stayed marked for deletion for 1000 ms: HKLM 64-bit test; last state .*"pendingDeletion":true/,
    );
    expect(calls).toBe(5);
  });

  isolatedWindowsInstallerTest(
    "observes ERROR_KEY_DELETED on a real key deleted under an open handle",
    () => {
      const systemRoot = process.env.SystemRoot ?? process.env.WINDIR;
      if (!systemRoot) throw new Error("SystemRoot/WINDIR is required");
      const keyPath = `SOFTWARE\\Ave-smoke-key-deleted-${randomUUID()}`;
      const script = buildPowerShellScript([
        "$ErrorActionPreference = 'Stop'",
        "$base = [Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::CurrentUser, [Microsoft.Win32.RegistryView]::Registry64)",
        "$created = $base.CreateSubKey($env:AVE_TEST_KEY)",
        "$created.SetValue('probe', 'x')",
        "$created.Dispose()",
        "$open = $base.OpenSubKey($env:AVE_TEST_KEY, $false)",
        "$base.DeleteSubKeyTree($env:AVE_TEST_KEY)",
        "try {",
        "  $null = $open.GetValueNames()",
        "  'no-error'",
        "} catch {",
        "  $e = $_.Exception",
        "  while ($null -ne $e -and -not ($e -is [System.IO.IOException])) { $e = $e.InnerException }",
        "  if ($null -eq $e) { 'not-io' } else { [string]$e.HResult }",
        "} finally {",
        "  $open.Dispose()",
        "  $base.Dispose()",
        "}",
      ]);
      const result = spawnSync(
        join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
        ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
        {
          encoding: "utf8",
          env: windowsPowerShellEnv({ ...process.env, AVE_TEST_KEY: keyPath }),
          timeout: 30_000,
          windowsHide: true,
        },
      );
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout.trim()).toBe(String(REGISTRY_KEY_DELETED_ERROR));
    },
  );
});

describe("NSIS app-running prompt", () => {
  it("asks a question that matches OK/Cancel instead of the stock appRunning text", () => {
    const installer = readRepoFile("build/installer.nsh");
    const macroStart = installer.indexOf("!macro customCheckAppRunning");
    const macroEnd = installer.indexOf("!macroend", macroStart);
    expect(macroStart).toBeGreaterThanOrEqual(0);
    const macro = installer.slice(macroStart, macroEnd);

    expect(installer).toContain('!include "getProcessInfo.nsh"');
    expect(installer).toMatch(/^Var pid$/m);
    expect(macro).toContain('"${PRODUCT_NAME}가 실행 중입니다. 종료하고 계속할까요?"');
    expect(macro).toContain('"${PRODUCT_NAME} is running. Close it and continue?"');
    expect(macro).toContain("${if} $LANGUAGE == 1042");
    expect(macro).toContain(
      'MessageBox MB_OKCANCEL|MB_ICONQUESTION|MB_TOPMOST|MB_SETFOREGROUND "$R2" /SD IDOK IDOK ave_app_running_confirmed',
    );
    expect(macro).not.toContain("$(appRunning)");
    expect(macro).toContain('"$(appCannotBeClosed)" /SD IDCANCEL IDRETRY ave_app_running_loop');
    expect(installer).not.toMatch(/^\s*LangString\s+appRunning\b/m);
  });
});

describe("NSIS app-running macro parity", () => {
  const normalize = (source: string) =>
    source
      .split(/\r?\n/)
      .map((line) => line.replace(/\s+#\s.*$/, "").trim())
      .filter((line) => line !== "" && !line.startsWith(";") && !line.startsWith("#"));

  const macroBody = (source: string, name: string) => {
    const start = source.indexOf(`!macro ${name}`);
    expect(start).toBeGreaterThanOrEqual(0);
    const end = source.indexOf("!macroend", start);
    expect(end).toBeGreaterThan(start);
    return normalize(source.slice(source.indexOf("\n", start) + 1, end));
  };

  it("matches the pinned template except for the question dialog", () => {
    const template = macroBody(
      readRepoFile("node_modules/app-builder-lib/templates/nsis/include/allowOnlyOneInstallerInstance.nsh"),
      "_CHECK_APP_RUNNING",
    );
    const labels: Record<string, string> = {
      doStopProcess: "ave_app_running_stop",
      loop: "ave_app_running_loop",
      not_running: "ave_app_running_done",
    };
    const relabeled = template.map((line) =>
      line.replace(/\b(doStopProcess|loop|not_running)\b/g, (label) => labels[label] ?? label),
    );
    const stockDialog = [
      'MessageBox MB_OKCANCEL|MB_ICONEXCLAMATION "$(appRunning)" /SD IDOK IDOK ave_app_running_stop',
      "Quit",
      "ave_app_running_stop:",
    ];
    const dialogAt = relabeled.indexOf(stockDialog[0]);
    expect(relabeled.slice(dialogAt, dialogAt + stockDialog.length)).toEqual(stockDialog);
    const questionDialog = [
      "Push $R2",
      `\${if} $LANGUAGE == 1042`,
      `StrCpy $R2 "\${PRODUCT_NAME}가 실행 중입니다. 종료하고 계속할까요?"`,
      `\${else}`,
      `StrCpy $R2 "\${PRODUCT_NAME} is running. Close it and continue?"`,
      `\${endIf}`,
      'MessageBox MB_OKCANCEL|MB_ICONQUESTION|MB_TOPMOST|MB_SETFOREGROUND "$R2" /SD IDOK IDOK ave_app_running_confirmed',
      "Pop $R2",
      "Quit",
      "ave_app_running_confirmed:",
      "Pop $R2",
      "ave_app_running_stop:",
    ];
    const expected = [
      "!insertmacro IS_POWERSHELL_AVAILABLE",
      ...relabeled.slice(0, dialogAt),
      ...questionDialog,
      ...relabeled.slice(dialogAt + stockDialog.length),
    ];
    expect(macroBody(readRepoFile("build/installer.nsh"), "customCheckAppRunning")).toEqual(expected);
  });
});
