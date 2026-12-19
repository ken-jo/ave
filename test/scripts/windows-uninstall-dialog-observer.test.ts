import { spawn, spawnSync } from "node:child_process";
import fs, {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import {
  verifyWindowsPathKindReceipt,
  windowsOwnerFlowProbeFixturePath,
  windowsPathKindCrateFiles,
  windowsPathKindReceiptPath,
  windowsUninstallDialogObserverFixturePath,
  windowsUninstallDialogProbeFixturePath,
  windowsUninstallDialogToolsDir,
  windowsUninstallDialogToolsReceiptPath,
} from "../../scripts/lib/windows-path-kind-build.mjs";
import {
  resolveUninstallDialogTool,
  stageFilteredUninstallDialogProbe,
} from "../../scripts/lib/windows-uninstall-dialog-tools.mjs";
import { contentHash as sha256 } from "../../src/__tests__/support/content-hash.js";

const ROOT = resolve(import.meta.dirname, "../..");
const DISPOSABLE_GATE_ERROR = "Dialog automation requires an explicitly authorized disposable hosted runner";
const READY_MARKER = "AVE_UNINSTALL_DIALOG_OBSERVER_READY";
const NULL_AUTHORITY_SID = "S-1-0-0";

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function childEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.AVE_ALLOW_DISPOSABLE_WINDOWS_INSTALLER_SMOKE;
  delete env.GITHUB_ACTIONS;
  delete env.RUNNER_ENVIRONMENT;
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

function disposableChildEnv(): NodeJS.ProcessEnv {
  return childEnv({
    AVE_ALLOW_DISPOSABLE_WINDOWS_INSTALLER_SMOKE: "1",
    GITHUB_ACTIONS: "true",
    RUNNER_ENVIRONMENT: "github-hosted",
  });
}

function runObserverUntilReady(
  observerExe: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  onReady?: () => void,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(observerExe, args, {
      env,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let signalled = false;
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
      if (!signalled && stdout.includes(READY_MARKER)) {
        signalled = true;
        try {
          onReady?.();
        } catch (error) {
          child.kill();
          reject(error);
        }
      }
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.once("error", reject);
    child.once("close", (status) => {
      resolvePromise({ status, stdout, stderr });
    });
  });
}

function stageStandaloneToolsFixture() {
  const fixtureRoot = makeTempDir("ave-uninstall-tools-root-");
  const arch = process.arch;
  for (const file of [
    "rust-toolchain.toml",
    "scripts/build-windows-path-kind.mjs",
    "scripts/lib/windows-path-kind-build.mjs",
    ...windowsPathKindCrateFiles(ROOT),
  ]) {
    const destination = join(fixtureRoot, file);
    mkdirSync(dirname(destination), { recursive: true });
    copyFileSync(join(ROOT, file), destination);
  }
  const sourceReceipt = JSON.parse(readFileSync(join(ROOT, windowsPathKindReceiptPath(arch)), "utf8"));
  const toolsDir = join(fixtureRoot, windowsUninstallDialogToolsDir(arch));
  mkdirSync(toolsDir, { recursive: true });
  for (const relativePath of [
    windowsUninstallDialogObserverFixturePath(arch),
    windowsOwnerFlowProbeFixturePath(arch),
    windowsUninstallDialogProbeFixturePath(arch),
  ]) {
    copyFileSync(join(ROOT, relativePath), join(toolsDir, basename(relativePath)));
  }
  const standaloneReceipt = {
    identity: sourceReceipt.identity,
    targetDir: sourceReceipt.targetDir,
    uninstallDialogObserver: sourceReceipt.uninstallDialogObserver,
    ownerFlowProbe: sourceReceipt.ownerFlowProbe,
    uninstallDialogProbe: sourceReceipt.uninstallDialogProbe,
  };
  const receiptPath = join(fixtureRoot, windowsUninstallDialogToolsReceiptPath(arch));
  const receiptText = `${JSON.stringify(standaloneReceipt)}\n`;
  writeFileSync(receiptPath, receiptText);
  return {
    fixtureRoot,
    arch,
    toolsDir,
    receiptPath,
    receiptSha256: sha256(Buffer.from(receiptText, "utf8")),
    standaloneReceipt,
  };
}

describe.runIf(process.platform === "win32")("Windows uninstall-dialog observer and probes", () => {
  const observerExe = join(ROOT, windowsUninstallDialogObserverFixturePath(process.arch));
  const ownerFlowExe = join(ROOT, windowsOwnerFlowProbeFixturePath(process.arch));
  const dialogProbeExe = join(ROOT, windowsUninstallDialogProbeFixturePath(process.arch));

  it("audits all three compiled fixture executables against the receipt, machine, and user32 import allowlist", () => {
    const verified = verifyWindowsPathKindReceipt(ROOT, process.arch, {
      gitArch: true,
      uninstallDialogFixtures: true,
    });
    expect(sha256(readFileSync(observerExe))).toBe(verified.uninstallDialogObserverSha256);
    expect(sha256(readFileSync(ownerFlowExe))).toBe(verified.ownerFlowProbeSha256);
    expect(sha256(readFileSync(dialogProbeExe))).toBe(verified.uninstallDialogProbeSha256);
  });

  it("refuses observer and dialog probe execution when any disposable gate variable is missing or wrong", () => {
    const dir = makeTempDir("ave-observer-gate-");
    const reportPath = join(dir, "report.json");
    const observerArgs = [
      "--executable", join(dir, "absent.exe"),
      "--owner-sid", NULL_AUTHORITY_SID,
      "--finished-path", join(dir, "finished"),
      "--deadline-unix-ms", String(Date.now() + 10_000),
      "--report-path", reportPath,
    ];
    const invalidEnvs = [
      childEnv(),
      childEnv({ GITHUB_ACTIONS: "true", RUNNER_ENVIRONMENT: "github-hosted" }),
      childEnv({ AVE_ALLOW_DISPOSABLE_WINDOWS_INSTALLER_SMOKE: "1", RUNNER_ENVIRONMENT: "github-hosted" }),
      childEnv({ AVE_ALLOW_DISPOSABLE_WINDOWS_INSTALLER_SMOKE: "1", GITHUB_ACTIONS: "true" }),
      childEnv({ AVE_ALLOW_DISPOSABLE_WINDOWS_INSTALLER_SMOKE: "0", GITHUB_ACTIONS: "true", RUNNER_ENVIRONMENT: "github-hosted" }),
      childEnv({ AVE_ALLOW_DISPOSABLE_WINDOWS_INSTALLER_SMOKE: "1", GITHUB_ACTIONS: "true", RUNNER_ENVIRONMENT: "self-hosted" }),
    ];
    for (const env of invalidEnvs) {
      const obs = spawnSync(observerExe, observerArgs, { env, encoding: "utf8", windowsHide: true });
      expect(obs.status).not.toBe(0);
      expect(obs.stderr).toContain(DISPOSABLE_GATE_ERROR);
      expect(existsSync(reportPath)).toBe(false);

      const probe = spawnSync(dialogProbeExe, ["confirmation-only"], { env, encoding: "utf8", windowsHide: true });
      expect(probe.status).not.toBe(0);
      expect(probe.stderr).toContain(DISPOSABLE_GATE_ERROR);
    }
  });

  it("refuses invalid owner-flow probe arguments before calling Win32", () => {
    for (const args of [[], ["1"], [""], ["0", "7"], ["abc"]]) {
      const result = spawnSync(ownerFlowExe, args, { encoding: "utf8", windowsHide: true });
      expect(result.status).not.toBe(0);
      expect(result.stderr.trim().length).toBeGreaterThan(0);
    }
  });

  it("refuses missing, unknown, duplicate, or expired observer CLI flags", () => {
    const dir = makeTempDir("ave-observer-cli-");
    const base = [
      "--executable", join(dir, "absent.exe"),
      "--owner-sid", NULL_AUTHORITY_SID,
      "--finished-path", join(dir, "finished"),
      "--report-path", join(dir, "report.json"),
    ];
    const badInvocations = [
      [],
      [...base, "--deadline-unix-ms", String(Date.now() - 1000)],
      [...base, "--deadline-unix-ms", "not-a-number"],
      [...base, "--deadline-unix-ms", String(Date.now() + 10_000), "--unknown", "1"],
      [...base, "--deadline-unix-ms", String(Date.now() + 10_000), "--owner-sid", NULL_AUTHORITY_SID],
      base.slice(2).concat(["--deadline-unix-ms", String(Date.now() + 10_000)]),
    ];
    for (const args of badInvocations) {
      const result = spawnSync(observerExe, args, {
        env: disposableChildEnv(),
        encoding: "utf8",
        windowsHide: true,
      });
      expect(result.status).not.toBe(0);
      expect(result.stderr.trim().length).toBeGreaterThan(0);
    }
  });

  it("signals ready, wakes on finishedPath, and clicks or interacts with nothing when the target is absent", async () => {
    const dir = makeTempDir("ave-observer-absent-");
    const nonexistentTarget = join(dir, "never-created-uninstaller.exe");
    const finishedPath = join(dir, "finished");
    const reportPath = join(dir, "report.json");
    expect(existsSync(nonexistentTarget)).toBe(false);

    let readyObserved = false;
    const result = await runObserverUntilReady(
      observerExe,
      [
        "--executable", nonexistentTarget,
        "--owner-sid", NULL_AUTHORITY_SID,
        "--finished-path", finishedPath,
        "--deadline-unix-ms", String(Date.now() + 10_000),
        "--report-path", reportPath,
      ],
      disposableChildEnv(),
      () => {
        readyObserved = true;
        // Let EnumWindows complete on the live desktop before signalling completion.
        setTimeout(() => writeFileSync(finishedPath, "finished"), 150);
      },
    );

    expect(readyObserved).toBe(true);
    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(nonexistentTarget)).toBe(false);
    const report = JSON.parse(readFileSync(reportPath, "utf8"));
    expect(report).toEqual({ dialogs: [], error: null });
  });

  it("exits promptly with an empty report when finishedPath already exists before startup", async () => {
    const dir = makeTempDir("ave-observer-preexisting-");
    const finishedPath = join(dir, "finished");
    const reportPath = join(dir, "report.json");
    writeFileSync(finishedPath, "already-done");

    const result = await runObserverUntilReady(
      observerExe,
      [
        "--executable", join(dir, "absent.exe"),
        "--owner-sid", NULL_AUTHORITY_SID,
        "--finished-path", finishedPath,
        "--deadline-unix-ms", String(Date.now() + 10_000),
        "--report-path", reportPath,
      ],
      disposableChildEnv(),
    );

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(READY_MARKER);
    expect(JSON.parse(readFileSync(reportPath, "utf8"))).toEqual({ dialogs: [], error: null });
  });

  it("stops on the bounded WM_TIMER deadline when finishedPath is never written", async () => {
    const dir = makeTempDir("ave-observer-timer-");
    const finishedPath = join(dir, "finished");
    const reportPath = join(dir, "report.json");

    const result = await runObserverUntilReady(
      observerExe,
      [
        "--executable", join(dir, "absent.exe"),
        "--owner-sid", NULL_AUTHORITY_SID,
        "--finished-path", finishedPath,
        "--deadline-unix-ms", String(Date.now() + 2000),
        "--report-path", reportPath,
      ],
      disposableChildEnv(),
    );

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(READY_MARKER);
    expect(JSON.parse(readFileSync(reportPath, "utf8"))).toEqual({
      dialogs: [],
      error: "Dialog observation exceeded the uninstall deadline",
    });
  });

  it("refuses to overwrite an existing report file", async () => {
    const dir = makeTempDir("ave-observer-noclobber-");
    const finishedPath = join(dir, "finished");
    const reportPath = join(dir, "report.json");
    writeFileSync(finishedPath, "done");
    writeFileSync(reportPath, "pre-existing-sentinel");

    const result = await runObserverUntilReady(
      observerExe,
      [
        "--executable", join(dir, "absent.exe"),
        "--owner-sid", NULL_AUTHORITY_SID,
        "--finished-path", finishedPath,
        "--deadline-unix-ms", String(Date.now() + 10_000),
        "--report-path", reportPath,
      ],
      disposableChildEnv(),
    );

    expect(result.status).not.toBe(0);
    expect(readFileSync(reportPath, "utf8")).toBe("pre-existing-sentinel");
  });

  it("enforces single-snapshot receipt verification, direct non-temp observer resolution, and tamper-checked probe staging", () => {
    const { fixtureRoot, arch, toolsDir, receiptPath, receiptSha256, standaloneReceipt } = stageStandaloneToolsFixture();

    // Missing or mismatched receipt digest refuses fail-closed.
    expect(() => resolveUninstallDialogTool("uninstallDialogObserver", { root: fixtureRoot, arch })).toThrow(/missing or invalid/u);
    expect(() => resolveUninstallDialogTool("uninstallDialogObserver", { root: fixtureRoot, arch, expectedReceiptSha256: "not-hex" })).toThrow(/missing or invalid/u);
    expect(() => resolveUninstallDialogTool("uninstallDialogObserver", { root: fixtureRoot, arch, expectedReceiptSha256: "0".repeat(64) })).toThrow(/does not match the producing build/u);

    // Wrong arch refuses fail-closed.
    const otherArch = arch === "x64" ? "arm64" : "x64";
    expect(() => resolveUninstallDialogTool("uninstallDialogObserver", { root: fixtureRoot, arch: otherArch, expectedReceiptSha256: receiptSha256 })).toThrow();

    // Single-snapshot read: overwriting the receipt after the first read does not affect verification.
    const originalReceiptBytes = readFileSync(receiptPath);
    const originalReadFileSync = fs.readFileSync;
    let receiptReads = 0;
    fs.readFileSync = ((path: fs.PathOrFileDescriptor, options?: unknown) => {
      const result = originalReadFileSync(path, options as never);
      if (path === receiptPath && ++receiptReads === 1) {
        writeFileSync(receiptPath, "{}");
      }
      return result;
    }) as typeof fs.readFileSync;
    syncBuiltinESMExports();
    try {
      const resolved = resolveUninstallDialogTool("uninstallDialogObserver", {
        root: fixtureRoot,
        arch,
        expectedReceiptSha256: receiptSha256,
      });
      expect(resolved.path).toBe(join(toolsDir, "ave-uninstall-dialog-observer-fixture.exe"));
      expect(resolved.binarySha256).toBe(standaloneReceipt.uninstallDialogObserver.binarySha256);
    } finally {
      fs.readFileSync = originalReadFileSync;
      syncBuiltinESMExports();
      writeFileSync(receiptPath, originalReceiptBytes);
    }
    expect(receiptReads).toBe(1);

    // Observer cannot be staged into temp.
    const stageDir = makeTempDir("ave-probe-stage-check-");
    expect(() =>
      stageFilteredUninstallDialogProbe("uninstallDialogObserver" as never, stageDir, {
        root: fixtureRoot,
        arch,
        expectedReceiptSha256: receiptSha256,
      }),
    ).toThrow(/must run directly without staging/u);

    // Probe staging succeeds and refuses pre-existing files (COPYFILE_EXCL).
    const staged = stageFilteredUninstallDialogProbe("ownerFlowProbe", stageDir, {
      root: fixtureRoot,
      arch,
      expectedReceiptSha256: receiptSha256,
    });
    expect(staged.path).toBe(join(stageDir, "ave-owner-flow-probe-fixture.exe"));
    expect(staged.binarySha256).toBe(standaloneReceipt.ownerFlowProbe.binarySha256);
    expect(() =>
      stageFilteredUninstallDialogProbe("ownerFlowProbe", stageDir, {
        root: fixtureRoot,
        arch,
        expectedReceiptSha256: receiptSha256,
      }),
    ).toThrow(/EEXIST/u);

    // Post-copy tampering is detected and cleaned up.
    const tamperDir = makeTempDir("ave-probe-tamper-");
    const originalCopyFileSync = fs.copyFileSync;
    fs.copyFileSync = ((src: fs.PathLike, dest: fs.PathLike, mode?: number) => {
      originalCopyFileSync(src, dest, mode);
      writeFileSync(dest, "tampered-probe-bytes");
    }) as typeof fs.copyFileSync;
    syncBuiltinESMExports();
    try {
      expect(() =>
        stageFilteredUninstallDialogProbe("uninstallDialogProbe", tamperDir, {
          root: fixtureRoot,
          arch,
          expectedReceiptSha256: receiptSha256,
        }),
      ).toThrow(/does not match the producing build/u);
    } finally {
      fs.copyFileSync = originalCopyFileSync;
      syncBuiltinESMExports();
    }
    expect(existsSync(join(tamperDir, "ave-uninstall-dialog-probe-fixture.exe"))).toBe(false);

    // Tampered source binary refuses fail-closed.
    writeFileSync(join(toolsDir, "ave-uninstall-dialog-observer-fixture.exe"), "tampered");
    expect(() =>
      resolveUninstallDialogTool("uninstallDialogObserver", {
        root: fixtureRoot,
        arch,
        expectedReceiptSha256: receiptSha256,
      }),
    ).toThrow();
  });

  it("keeps tool resolution lazy behind the disposable gate and holds a no-share-delete handle for pinned probes", () => {
    const smoke = readFileSync(join(ROOT, "scripts/smoke-windows-nsis-installer.mjs"), "utf8");
    const gate = readFileSync(join(ROOT, "scripts/lib/windows-disposable-smoke-gate.mjs"), "utf8");
    const observeBlock = gate.slice(gate.indexOf("export async function observeUninstallDialogs("));
    expect(observeBlock.indexOf("assertDisposableSmokeGate()")).toBeGreaterThan(-1);
    expect(observeBlock.indexOf('resolveUninstallDialogTool("uninstallDialogObserver"')).toBeGreaterThan(
      observeBlock.indexOf("assertDisposableSmokeGate()"),
    );
    expect(gate.split("resolveUninstallDialogTool(")).toHaveLength(2);
    expect(smoke).not.toContain("resolveUninstallDialogTool(");

    for (const probeFile of [
      "test/scripts/probes/windows-owner-flow.mjs",
      "test/scripts/probes/windows-uninstall-dialogs.mjs",
    ]) {
      const source = readFileSync(join(ROOT, probeFile), "utf8");
      expect(source).not.toContain("Add-Type");
      expect(source.indexOf('process.argv.includes("--owner")')).toBeLessThan(
        source.indexOf("stageFilteredUninstallDialogProbe("),
      );
      expect(source).toContain('"-ExpectedSha256", probe.binarySha256');
    }

    const ownerScript = readFileSync(join(ROOT, "scripts/lib/run-windows-installer-owner.ps1"), "utf8");
    expect(ownerScript).toContain("AVE_WINDOWS_UNINSTALL_DIALOG_TOOLS_RECEIPT_SHA256");
    expect(ownerScript).toContain("SafeCreateFile");
    expect(ownerScript).toContain("[IO.FileShare]::Read");
    expect(ownerScript).toContain("0x00200000");
    expect(ownerScript).toContain("-ilike 'ave-*-probe-fixture.exe'");
    expect(ownerScript).toContain("\\A[0-9a-f]{64}\\z");

    const limitedLauncher = readFileSync(join(ROOT, "scripts/lib/run-limited-windows-process.ps1"), "utf8");
    expect(limitedLauncher).toContain("[string]$ExpectedSha256");
    expect(limitedLauncher).toContain("\\A[0-9a-f]{64}\\z");

    // Verify PowerShell 5.1 syntax of both updated harness scripts without executing them.
    const powershell = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    for (const psFile of [
      join(ROOT, "scripts/lib/run-windows-installer-owner.ps1"),
      join(ROOT, "scripts/lib/run-limited-windows-process.ps1"),
    ]) {
      const parse = spawnSync(
        powershell,
        [
          "-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
          `$errors = $null; [void][System.Management.Automation.Language.Parser]::ParseFile('${psFile.replaceAll("'", "''")}', [ref]$null, [ref]$errors); if ($errors.Count -gt 0) { $errors | ForEach-Object { [Console]::Error.WriteLine($_.Message) }; exit 1 }`,
        ],
        { encoding: "utf8", windowsHide: true },
      );
      expect(parse.status, parse.stderr).toBe(0);
    }
  });

  it("requires every probe request site launching an ave-*-probe-fixture to supply a 64-hex pin", () => {
    const probesDir = join(ROOT, "test/scripts/probes");
    const probeFiles = readdirSync(probesDir, { withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(probesDir, entry.name))
      .sort();
    expect(probeFiles.length).toBeGreaterThanOrEqual(2);

    const requestSites: string[] = [];
    for (const file of probeFiles) {
      const source = readFileSync(file, "utf8");
      const launchesProbeFixture =
        source.includes("stageFilteredUninstallDialogProbe(") ||
        /ave-[a-z0-9-]+-probe-fixture/iu.test(source);
      if (!launchesProbeFixture && !source.includes("run-limited-windows-process.ps1")) continue;
      requestSites.push(basename(file));
      expect(source, `${file} must stage via verified 64-hex binarySha256`).toContain(
        "stageFilteredUninstallDialogProbe(",
      );
      const launchCalls = [
        ...source.matchAll(/"-FilePath"\s*,\s*([^,\n]+),\s*(?:"-ExpectedSha256"\s*,\s*([^,\n]+))?/gu),
      ];
      expect(launchCalls.length, `${file} must contain at least one -FilePath request site`).toBeGreaterThan(0);
      for (const [, filePathArg, pinArg] of launchCalls) {
        expect(filePathArg?.trim(), `${file} -FilePath`).toBe("probe.path");
        expect(pinArg?.trim(), `${file} must pass a 64-hex pin on every probe request site`).toBe("probe.binarySha256");
      }
    }
    expect(requestSites).toEqual(["windows-owner-flow.mjs", "windows-uninstall-dialogs.mjs"]);

    const toolsSource = readFileSync(join(ROOT, "scripts/lib/windows-uninstall-dialog-tools.mjs"), "utf8");
    expect(toolsSource).toContain("const SHA256_RE = /^[0-9a-f]{64}$/u;");
  });
});

describe("Windows installer owner bootstrap command line", () => {
  it("keeps the alternate-credential owner bootstrap command line within the CreateProcessWithLogonW limit", () => {
    // Start-Process -Credential goes through CreateProcessWithLogonW, whose
    // lpCommandLine is capped at 1024 characters (ERROR_INVALID_PARAMETER past it).
    const owner = readFileSync(join(ROOT, "scripts/lib/run-windows-installer-owner.ps1"), "utf8");
    const names = [...(owner.match(/^\$smokeEnvironmentNames = @\(([^)]*)\)$/mu)?.[1] ?? "").matchAll(/'([A-Z0-9_]+)'/gu)].map((m) => m[1]);
    expect(names).toContain("AVE_WINDOWS_UNINSTALL_DIALOG_TOOLS_RECEIPT_SHA256");
    expect(owner).toContain("ConvertTo-Json -InputObject $smokeEnvironment -Compress");
    expect(owner).toContain("if ($receiptIndex -lt 0) { throw");
    expect(owner).toContain("-ArgumentList $command -Credential $credential -LoadUserProfile");

    // Worst-case realistic hosted-runner inputs: the longest caller (smoke-packaged-app),
    // a 10-digit RID, a long Node toolcache version, and every forwarded value set.
    const root = "D:\\a\\ave\\ave";
    const outputDirectory = `C:\\ProgramData\\ave-smoke-owner-${"f".repeat(32)}`;
    const worstValue: Record<string, string> = {
      GITHUB_ACTIONS: "true",
      RUNNER_ENVIRONMENT: "github-hosted",
      RUNNER_OS: "Windows",
      AVE_ALLOW_DISPOSABLE_WINDOWS_INSTALLER_SMOKE: "1",
      AVE_ALLOW_DESTRUCTIVE_UNINSTALL_SMOKE: "1",
      AVE_WINDOWS_UNINSTALL_DIALOG_TOOLS_RECEIPT_SHA256: "f".repeat(64),
    };
    const base64 = (value: string) => Buffer.from(value, "utf8").toString("base64");
    const values: Record<string, string> = {
      $ownerScript: `${outputDirectory}\\owner.ps1`,
      $PSCommandPath: `${outputDirectory}\\owner.ps1`,
      $NodeExecutable: "C:\\hostedtoolcache\\windows\\node\\24.100.100\\x64\\node.exe",
      $ArgumentsBase64: base64(JSON.stringify([
        `${root}\\scripts\\smoke-windows-nsis-installer.mjs`, "--release-dir", `${root}\\release`, "--launch-timeout-ms", "9999999",
      ])),
      $WorkingDirectory: root,
      $OutputDirectory: outputDirectory,
      $sid: "S-1-5-21-4294967295-4294967295-4294967295-4294967295",
      $ExpectedUserSid: "S-1-5-21-4294967295-4294967295-4294967295-4294967295",
      $DeadlineUnixMs: "9999999999999",
      $SmokeEnvironmentBase64: base64(JSON.stringify(names.map((name) => worstValue[name] ?? "x".repeat(64)))),
    };
    const commands = [...owner.matchAll(/^ {2}\$command = '([^']+)' -f (.+)$/gmu)];
    expect(commands).toHaveLength(2);
    const powershell = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
    for (const [, format, argumentList] of commands) {
      const args = argumentList.split(/,\s*/u).map((name) => {
        expect(values, name).toHaveProperty([name]);
        return values[name];
      });
      const command = format.replaceAll(/\{(\d)\}/gu, (_, index: string) => args[Number(index)]);
      expect(command).not.toMatch(/\{\d\}/u);
      expect(`"${powershell}" ${command}`.length, format.slice(0, 120)).toBeLessThanOrEqual(1024);
    }
  });
});
