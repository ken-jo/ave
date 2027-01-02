#!/usr/bin/env node
import { verifyMxcSupervisorRuntime } from "./lib/mxc-sdk-integrity.mjs";
import { assertPackagedMxcSdk } from "./lib/mxc-sdk-packaging.mjs";
// Launch the unpacked artifact to catch production dependency pruning failures before publication.
import { execFile, spawn, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  prepareElectronLaunchArgs,
  prepareElectronLaunchEnv,
} from "./lib/electron-launch-options.mjs";
import { findPackagedExecutable } from "./lib/packaged-executable-selection.mjs";
import {
  macKeychainArgs,
  readMacAppSignatureInfo,
} from "./lib/macos-keychain-args.mjs";
import { assertNoWindowsProtocolClaim } from "./lib/windows-protocol-cleanup.mjs";
import { assertWindowsPathKindForSmoke } from "./lib/windows-path-kind-package.mjs";
import { windowsPowerShellEnv } from "./lib/windows-powershell-env.mjs";
import { TOAST_PROBE_OVERHEAD_MS } from "./smoke-windows-nsis-installer.mjs";
import {
  bootReadinessPid,
  bootReadinessTimestamp,
  interfaceDrawnTimestamp,
  launchSucceeded,
  readProductionLogsSince,
  reachedBootReadiness,
  snapshotProductionLogs,
  undrawnInterfaceFailure,
} from "./lib/packaged-smoke-readiness.mjs";
import { seedRehearsalSettings } from "./lib/release-rehearsal-smoke.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, "..");
const DEFAULT_TIMEOUT_MS = 12_000;
const MAX_OUTPUT_CHARS = 64_000;
const MODULE_LOAD_FAILURE =
  /(ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|Cannot find package|Cannot find module)/i;

const WINDOWS_NSIS_PER_MACHINE_MARKER_FILENAME =
  ".ave-nsis-per-machine-v1";

const TARGET_PLATFORM = {
  mac: "darwin",
  linux: "linux",
  win: "win32",
};

function usage() {
  return [
    "Usage: node scripts/smoke-packaged-app.mjs --target <mac|linux|win|current> [options]",
    "",
    "Options:",
    "  --release-dir <path>   electron-builder output directory (default: release)",
    "  --installed-linux <dir>  verified installed DEB layout directory",
    "  --appimage <path>     Linux AppImage to launch after checking its extracted layout",
    "  --timeout-ms <number>  launch window before treating a still-running app as healthy",
  ].join("\n");
}

function parseArgs(argv) {
  let target = null;
  let appImage;
  let installedLinux;
  let releaseDir = resolve(root, "release");
  let timeoutMs = DEFAULT_TIMEOUT_MS;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      process.stdout.write(`${usage()}\n`);
      process.exit(0);
    }
    if (arg === "--installed-linux") {
      const value = argv[++i];
      if (!value || value.startsWith("--")) throw new Error("--installed-linux requires a directory");
      installedLinux = resolve(value);
      continue;
    }
    if (arg === "--appimage") {
      const value = argv[++i];
      if (!value || value.startsWith("--")) throw new Error("--appimage requires a path");
      appImage = resolve(value);
      continue;
    }
    if (arg === "--target") {
      const value = argv[i + 1];
      if (!value || value.startsWith("--")) throw new Error("--target requires mac, linux, or win");
      target = value;
      i += 1;
      continue;
    }
    if (arg.startsWith("--target=")) {
      target = arg.slice("--target=".length);
      continue;
    }
    if (arg === "--release-dir") {
      const value = argv[i + 1];
      if (!value || value.startsWith("--")) throw new Error("--release-dir requires a path");
      releaseDir = resolve(value);
      i += 1;
      continue;
    }
    if (arg.startsWith("--release-dir=")) {
      releaseDir = resolve(arg.slice("--release-dir=".length));
      continue;
    }
    if (arg === "--timeout-ms") {
      const value = Number(argv[i + 1]);
      if (!Number.isFinite(value) || value <= 0) throw new Error("--timeout-ms requires a positive number");
      timeoutMs = value;
      i += 1;
      continue;
    }
    if (arg.startsWith("--timeout-ms=")) {
      const value = Number(arg.slice("--timeout-ms=".length));
      if (!Number.isFinite(value) || value <= 0) throw new Error("--timeout-ms requires a positive number");
      timeoutMs = value;
      continue;
    }
    throw new Error(`Unknown argument: ${arg}\n\n${usage()}`);
  }

  if (target === "current") {
    target = Object.entries(TARGET_PLATFORM).find(([, platform]) => platform === process.platform)?.[0] ?? null;
  }
  if (!target || !TARGET_PLATFORM[target]) {
    throw new Error(`--target is required and must be one of: ${[...Object.keys(TARGET_PLATFORM), "current"].join(", ")}`);
  }

  if (appImage && target !== "linux") throw new Error("--appimage requires the Linux target");
  if (installedLinux && (target !== "linux" || appImage)) throw new Error("--installed-linux requires Linux without --appimage");
  return { target, releaseDir, timeoutMs, appImage, installedLinux };
}

function resourcesDirForExecutable(target, executable) {
  if (target === "mac") {
    return join(dirname(dirname(executable)), "Resources");
  }
  return join(dirname(executable), "resources");
}

function assertPackagedFootprint(target, executable) {
  if (target === "win") {
    assertWindowsPathKindForSmoke(dirname(executable), process.arch, root);
    assertPackagedMxcSdk(resourcesDirForExecutable(target, executable), process.arch);
    verifyMxcSupervisorRuntime(executable, resourcesDirForExecutable(target, executable), process.arch);
  }
  const asarPath = join(resourcesDirForExecutable(target, executable), "app.asar");
  if (!existsSync(asarPath)) {
    throw new Error(`packaged app.asar missing: ${asarPath}`);
  }

  const script = resolve(root, "scripts", "check-package-footprint.mjs");
  const result = spawnSync(process.execPath, [script, asarPath], {
    cwd: root,
    encoding: "utf8",
    windowsHide: true,
  });
  if (result.status !== 0) {
    const output = [result.stdout, result.stderr].filter(Boolean).join("\n").trim();
    throw new Error(`packaged footprint check failed for ${asarPath}:\n${output}`);
  }
  process.stdout.write(`[packaged-smoke] app.asar footprint passed: ${asarPath}\n`);
}

function smokeArgs(platform, env, macSignatureInfo) {
  const args = [`--user-data-dir=${env.AVE_USER_DATA_DIR}`];
  if (platform === "linux") {
    // Use a deterministic virtual display on Linux; this smoke measures startup rather than display isolation.
    args.push("--disable-gpu", "--no-sandbox", "--password-store=gnome-libsecret");
  }
  if (platform === "darwin") {
    args.push(...macKeychainArgs(macSignatureInfo));
  }
  if (platform === "win32") {
    return prepareElectronLaunchArgs(args, env, {
      profileName: "Ave",
      platform,
    });
  }
  return [...new Set(prepareElectronLaunchArgs(args, env, { platform }))];
}

function appendOutput(current, chunk) {
  const next = current + chunk.toString("utf8");
  return next.length > MAX_OUTPUT_CHARS ? next.slice(next.length - MAX_OUTPUT_CHARS) : next;
}

function removeTempDirBestEffort(dir) {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch (err) {
    process.stderr.write(`[packaged-smoke] warning: could not remove temp dir ${dir}: ${err.message}\n`);
  }
}

function assertSeededMarkdownDir(homeDir, subdir) {
  const target = join(homeDir, subdir);
  if (!existsSync(target)) {
    throw new Error(`AVE_HOME seed missing directory: ${target}`);
  }
  const markdownFiles = readdirSync(target).filter((entry) => entry.toLowerCase().endsWith(".md"));
  if (markdownFiles.length === 0) {
    throw new Error(`AVE_HOME seed directory has no markdown files: ${target}`);
  }
}

function expectedSeededMarkdownFiles() {
  const files = ["AGENTS.md"];
  for (const subdir of ["agents", "skills", "prompts"]) {
    for (const entry of readdirSync(join(root, "resources", subdir))) {
      if (entry.toLowerCase().endsWith(".md")) {
        files.push(join(subdir, entry));
      }
    }
  }
  return files.sort((a, b) => a.localeCompare(b));
}

function assertPackagedFirstLaunchSeed(homeDir) {
  const agents = join(homeDir, "AGENTS.md");
  if (!existsSync(agents)) {
    throw new Error(`AVE_HOME seed missing AGENTS.md: ${agents}`);
  }
  const agentsContent = readFileSync(agents, "utf8");
  if (!agentsContent.includes("# Ave Runtime Assistant Contract")) {
    throw new Error(`AVE_HOME seed AGENTS.md does not look like Ave guidance: ${agents}`);
  }
  assertSeededMarkdownDir(homeDir, "agents");
  assertSeededMarkdownDir(homeDir, "skills");
  assertSeededMarkdownDir(homeDir, "prompts");
  for (const rel of expectedSeededMarkdownFiles()) {
    const target = join(homeDir, rel);
    if (!existsSync(target)) {
      throw new Error(`AVE_HOME seed missing bundled file: ${target}`);
    }
  }
}

// Packaged apps have no console; verify the production file sink wrote a readable log.
function assertProductionLogFile(homeDir) {
  const logsDir = join(homeDir, "logs");
  if (!existsSync(logsDir)) {
    throw new Error(`production log sink did not create logs dir: ${logsDir}`);
  }
  const logFiles = readdirSync(logsDir).filter((f) => /^ave-\d{4}-\d{2}-\d{2}(?:\.\d+)?\.log$/.test(f));
  if (logFiles.length === 0) {
    throw new Error(`production log sink created no ave-<date>.log file in ${logsDir}`);
  }
  const nonEmpty = logFiles.some((f) => {
    try {
      return statSync(join(logsDir, f)).size > 0;
    } catch {
      return false;
    }
  });
  if (!nonEmpty) {
    throw new Error(`production log file(s) are all empty in ${logsDir}`);
  }
}

function prepareUpgradeProbe(homeDir) {
  const rel = join("skills", "report-writing.md");
  const target = join(homeDir, rel);
  const upgradeTarget = `${target}.new`;
  const packagedContent = readFileSync(target, "utf8");
  const userContent = `${packagedContent}\n\nUSER CUSTOMIZATION FROM PACKAGED SMOKE\n`;
  writeFileSync(target, userContent, "utf8");
  rmSync(upgradeTarget, { force: true });
  return { rel, target, upgradeTarget, packagedContent, userContent };
}

function assertUpgradeProbe(probe) {
  const current = readFileSync(probe.target, "utf8");
  if (current !== probe.userContent) {
    throw new Error(`AVE_HOME upgrade overwrote user-edited file: ${probe.target}`);
  }
  if (!existsSync(probe.upgradeTarget)) {
    throw new Error(`AVE_HOME upgrade did not create .new marker for ${probe.rel}`);
  }
  const offered = readFileSync(probe.upgradeTarget, "utf8");
  if (offered !== probe.packagedContent) {
    throw new Error(`AVE_HOME upgrade .new marker does not match packaged content: ${probe.upgradeTarget}`);
  }
}

const TERMINATION_WINDOW_MS = 2_000;
const PROCESS_POLL_INTERVAL_MS = 25;
const execFileAsync = promisify(execFile);

function signalProcess(pid, signal) {
  try {
    process.kill(pid, signal);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") return false;
    // A denied probe still means the process exists. A denied signal leaves it
    // for the drain checks.
    if (error.code === "EPERM") return signal === 0;
    throw error;
  }
}

async function waitForExit(hasExited, deadline) {
  while (!hasExited()) {
    const remaining = deadline - performance.now();
    if (remaining <= 0) return false;
    await delay(Math.min(PROCESS_POLL_INTERVAL_MS, remaining));
  }
  return true;
}

function processGroupMembers(pgid) {
  const table = spawnSync("ps", ["-ax", "-o", "pid=,ppid=,pgid=,stat=,comm="], {
    encoding: "utf8",
    timeout: TERMINATION_WINDOW_MS,
    killSignal: "SIGKILL",
  });
  if (table.status !== 0) {
    process.stderr.write(`[packaged-smoke] could not inspect AppImage process group ${pgid}: ${table.error?.message ?? table.stderr.trim()}\n`);
    return null;
  }
  return table.stdout.split("\n").flatMap((line) => {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/u.exec(line);
    if (!match || Number(match[3]) !== pgid) return [];
    return [{ pid: Number(match[1]), ppid: Number(match[2]), comm: match[5], state: match[4] }];
  });
}

async function belongsToProcessGroup(pid, pgid) {
  try {
    const { stdout } = await execFileAsync("ps", ["-p", String(pid), "-o", "pgid="], {
      timeout: TERMINATION_WINDOW_MS,
      killSignal: "SIGKILL",
    });
    return Number(stdout.trim()) === pgid;
  } catch {
    return false;
  }
}

async function stopAppImageGroup(child, appPid, label, exitedEarly) {
  const pgid = child.pid;
  const deadline = performance.now() + TERMINATION_WINDOW_MS;
  const groupExited = () => !signalProcess(-pgid, 0);
  const launcherExited = () => child.exitCode !== null || child.signalCode !== null;
  const groupDrained = () => groupExited() && launcherExited();
  // This CI-only smoke accepts the residual PID-reuse window. Group membership
  // is rechecked immediately before the signal, and Node has no pidfd signalling.
  const appSignaled = !exitedEarly && appPid !== null && await belongsToProcessGroup(appPid, pgid) && signalProcess(appPid, "SIGTERM");
  // Give the launcher time to collect the app's exit status before signaling
  // helpers. If that window expires, escalate directly to SIGKILL.
  if (appSignaled) {
    await waitForExit(launcherExited, deadline);
  }
  if ((!appSignaled || launcherExited()) && (!exitedEarly || !groupExited())) {
    signalProcess(-pgid, "SIGTERM");
  }
  if (!await waitForExit(groupDrained, deadline)) {
    signalProcess(-pgid, "SIGKILL");
    const drained = await waitForExit(groupDrained, performance.now() + TERMINATION_WINDOW_MS);
    const groupSurvived = !drained && !groupExited();
    const survivors = processGroupMembers(pgid);
    process.stderr.write(`[packaged-smoke] AppImage SIGKILL escalation (${label}): ${JSON.stringify({ pgid, appPid, survivors })}\n`);
    if (groupSurvived) {
      throw new Error(`AppImage process group still present after SIGKILL (${label})`);
    }
  }
  if (!launcherExited() || appPid === null || (!exitedEarly && !appSignaled)) {
    throw new Error(`AppImage app exit status unavailable (${label}); appPid=${appPid ?? "unknown"}`);
  }
  const exit = { code: child.exitCode, signal: child.signalCode };
  process.stdout.write(`[packaged-smoke] AppImage group drained (${label}): ${JSON.stringify({ pgid, appPid, ...exit })}\n`);
  return exit;
}

export async function runPackagedAppOnce(executable, timeoutMs, env, label, macSignatureInfo, ownsProcessGroup = false, requireInterface = false) {
  const args = smokeArgs(process.platform, env, macSignatureInfo);
  const logSnapshot = snapshotProductionLogs(env.AVE_HOME);
  process.stdout.write(`[packaged-smoke] launching ${label}: ${executable} ${args.join(" ")}\n`);

  return await new Promise((resolvePromise, reject) => {
    let output = "";
    let timedOut = false;
    let killTimer = null;
    const launchedAt = Date.now();
    const child = spawn(executable, args, {
      env,
      ...(ownsProcessGroup ? { detached: true } : {}),
      stdio: ["ignore", "pipe", "pipe"],
    });

    let appPid = null;
    let readinessCheck;
    let appImageStopping = false;
    const readinessPoll = ownsProcessGroup
      ? setInterval(observeAppImageReadiness, PROCESS_POLL_INTERVAL_MS)
      : null;
    const outputClosed = ownsProcessGroup
      ? new Promise((resolveClose) => child.once("close", resolveClose))
      : null;

    const timer = setTimeout(() => {
      if (appImageStopping) {
        destroyOutput();
        return;
      }
      timedOut = true;
      if (ownsProcessGroup) {
        observeAppImageReadiness();
        stopAppImage(false);
        return;
      }
      child.kill("SIGTERM");
      killTimer = setTimeout(() => child.kill("SIGKILL"), TERMINATION_WINDOW_MS);
    }, timeoutMs);

    child.stdout?.on("data", (chunk) => {
      output = appendOutput(output, chunk);
      process.stdout.write(chunk);
    });
    child.stderr?.on("data", (chunk) => {
      output = appendOutput(output, chunk);
      process.stderr.write(chunk);
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      clearInterval(readinessPoll);
      if (killTimer) clearTimeout(killTimer);
      reject(err);
    });
    if (ownsProcessGroup) {
      child.on("exit", () => {
        if (!timedOut) stopAppImage(true);
      });
    } else {
      child.on("exit", finish);
    }

    function observeAppImageReadiness() {
      if (!child.pid || child.exitCode !== null || child.signalCode !== null || readinessCheck) return;
      let candidate;
      try {
        candidate = bootReadinessPid(readProductionLogsSince(env.AVE_HOME, logSnapshot), launchedAt, child.pid);
      } catch (error) {
        if (error.code !== "ENOENT") {
          clearInterval(readinessPoll);
          process.stderr.write(`[packaged-smoke] could not read AppImage readiness (${label}): ${error.message}\n`);
        }
        return;
      }
      if (candidate === null) return;
      clearInterval(readinessPoll);
      readinessCheck = belongsToProcessGroup(candidate, child.pid).then((member) => {
        if (member && child.exitCode === null && child.signalCode === null) appPid = candidate;
      });
    }

    function stopAppImage(exitedEarly) {
      appImageStopping = true;
      clearInterval(readinessPoll);
      void (async () => {
        await readinessCheck;
        const { code, signal } = await stopAppImageGroup(child, appPid, label, exitedEarly);
        if (exitedEarly) await outputClosed;
        finish(code, signal);
      })().catch(reject).finally(() => {
        clearTimeout(timer);
        destroyOutput();
      });
    }

    function destroyOutput() {
      child.stdout.destroy();
      child.stderr.destroy();
    }

    function finish(code, signal) {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);

      const launchLog = readProductionLogsSince(env.AVE_HOME, logSnapshot);
      const ready = ownsProcessGroup ? appPid !== null : reachedBootReadiness(launchLog);
      const readyAt = bootReadinessTimestamp(launchLog);
      const drawnAt = interfaceDrawnTimestamp(launchLog);
      process.stdout.write(`[packaged-smoke] startup timing (${label}): ${JSON.stringify({ launchedAt, readyAt, drawnAt, durationMs: readyAt === null ? null : readyAt - launchedAt, budgetMs: timeoutMs })}\n`);
      const logTail = launchLog.slice(-4_000) || "(no production log entries from this launch)";
      if (MODULE_LOAD_FAILURE.test(output)) {
        reject(new Error(`packaged app emitted module load failure (${label}):\n${output}\nproduction log tail:\n${logTail}`));
        return;
      }
      if (!launchSucceeded({ ready, timedOut, code, signal })) {
        reject(new Error(`packaged app did not boot successfully (${label}); ready=${ready} code=${code} signal=${signal ?? "none"}:\n${output}\nproduction log tail:\n${logTail}`));
        return;
      }
      process.stdout.write(`[packaged-smoke] boot readiness confirmed (${label})\n`);
      const undrawn = requireInterface ? undrawnInterfaceFailure(launchLog) : null;
      if (undrawn) {
        reject(new Error(`packaged app is ready but ${undrawn} (${label}):\n${output}\nproduction log tail:\n${logTail}`));
        return;
      }
      if (timedOut) {
        process.stdout.write(`[packaged-smoke] app stayed up for ${timeoutMs}ms (${label})\n`);
        resolvePromise();
        return;
      }
      process.stdout.write(`[packaged-smoke] app exited cleanly (${label})\n`);
      resolvePromise();
    }
  });
}

function assertWindowsPerMachineMarkerAbsent(executable) {
  if (process.platform !== "win32") return;

  const markerPath = join(
    dirname(executable),
    WINDOWS_NSIS_PER_MACHINE_MARKER_FILENAME,
  );
  const marker = lstatSync(markerPath, { throwIfNoEntry: false });
  if (marker !== undefined) {
    throw new Error(
      "win-unpacked must not contain the NSIS per-machine marker before launch",
    );
  }
}

async function launchSmoke(executable, timeoutMs, ownsProcessGroup) {
  assertWindowsPerMachineMarkerAbsent(executable);
  const smokeTempRoot = process.platform === "win32" ? tmpdir() : "/tmp";
  const userDataDir = mkdtempSync(join(smokeTempRoot, "ave-packaged-smoke-"));
  const aveHomeDir = mkdtempSync(join(smokeTempRoot, "ave-packaged-home-"));
  const env = prepareElectronLaunchEnv({
    ...process.env,
    ...(process.platform === "darwin" ? { HOME: userDataDir } : {}),
    ELECTRON_ENABLE_LOGGING: "1",
    AVE_DEV_CONSOLE: "0",
    AVE_USER_DATA_DIR: userDataDir,
    AVE_HOME: aveHomeDir,
  });
  const macSignatureInfo = process.platform === "darwin"
    ? readMacAppSignatureInfo(resolve(dirname(executable), "..", ".."))
    : "";
  if (process.platform === "darwin") {
    const keychainMode = macKeychainArgs(macSignatureInfo).length === 0 ? "real" : "mock";
    process.stdout.write(`[packaged-smoke] secure-storage keychain mode: ${keychainMode}\n`);
  }

  // A published app can predate the "main interface drawn" record.
  const requireInterface = process.env.AVE_PUBLISHED_BOOT_ONLY !== "1";
  try {
    seedRehearsalSettings(userDataDir, aveHomeDir);
    await runPackagedAppOnce(executable, timeoutMs, env, "first launch", macSignatureInfo, ownsProcessGroup, requireInterface);
    assertProductionLogFile(aveHomeDir);
    if (process.env.AVE_PUBLISHED_BOOT_ONLY === "1") return;
    assertPackagedFirstLaunchSeed(aveHomeDir);
    const probe = prepareUpgradeProbe(aveHomeDir);
    await runPackagedAppOnce(executable, timeoutMs, env, "upgrade probe", macSignatureInfo, ownsProcessGroup, requireInterface);
    assertUpgradeProbe(probe);
    process.stdout.write("[packaged-smoke] first-launch seed and upgrade .new smoke passed\n");
  } finally {
    removeTempDirBestEffort(userDataDir);
    removeTempDirBestEffort(aveHomeDir);
    assertNoWindowsProtocolClaim(executable);
  }
}

async function runWindowsInstallerSmoke(releaseDir, timeoutMs) {
  const script = resolve(root, "scripts", "smoke-windows-nsis-installer.mjs");
  process.stdout.write("[packaged-smoke] running Windows NSIS setup smoke\n");
  const smokeArgs = [script, "--release-dir", releaseDir, "--launch-timeout-ms", String(timeoutMs)];
  const hosted = process.env.GITHUB_ACTIONS === "true";
  const command = hosted
    ? join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
    : process.execPath;
  const existingOwnerBudgetMs = 2 * (180_000 + 120_000 + 30_000) + timeoutMs;
  const addedPassBudgetMs = 180_000 + 2 * 120_000 + 30_000 + timeoutMs;
  const args = hosted ? [
    "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
    "-File", resolve(root, "scripts", "lib", "run-windows-installer-owner.ps1"),
    "-NodeExecutable", process.execPath,
    "-ArgumentsBase64", Buffer.from(JSON.stringify(smokeArgs)).toString("base64"),
    "-WorkingDirectory", root,
    "-DeadlineUnixMs", String(Date.now() + existingOwnerBudgetMs + addedPassBudgetMs + 2 * TOAST_PROBE_OVERHEAD_MS),
  ] : smokeArgs;

  return await new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, {
      stdio: "inherit",
      windowsHide: true,
      env: hosted ? windowsPowerShellEnv() : process.env,
    });
    child.on("error", reject);
    child.on("exit", (code, signal) => {
      if (code === 0) {
        resolvePromise();
        return;
      }
      reject(new Error(`Windows NSIS setup smoke failed with code=${code} signal=${signal ?? "none"}`));
    });
  });
}

async function main() {
  const { target, releaseDir, timeoutMs, appImage, installedLinux } = parseArgs(process.argv.slice(2));
  const expectedPlatform = TARGET_PLATFORM[target];
  if (process.platform !== expectedPlatform) {
    throw new Error(`target ${target} must be smoke-tested on ${expectedPlatform}; current platform is ${process.platform}`);
  }

  const executable = installedLinux
    ? ["Ave", "ave"].map((name) => join(installedLinux, name)).find(existsSync)
    : findPackagedExecutable(target, releaseDir);
  if (!executable) {
    throw new Error(`could not find packaged executable for target=${target} under ${releaseDir}`);
  }

  if (process.env.AVE_PUBLISHED_BOOT_ONLY !== "1") assertPackagedFootprint(target, executable);
  const installerSmokeEnabled = process.env.GITHUB_ACTIONS !== "true"
    || process.env.AVE_ALLOW_DISPOSABLE_WINDOWS_INSTALLER_SMOKE === "1";
  if (target === "win" && installerSmokeEnabled) {
    await runWindowsInstallerSmoke(releaseDir, timeoutMs);
  }
  const ownsProcessGroup = Boolean(appImage) && process.env.AVE_RELEASE_REHEARSAL === "1";
  await launchSmoke(appImage ?? executable, timeoutMs, ownsProcessGroup);
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main().catch((err) => {
    process.stderr.write(`[packaged-smoke] FAILED: ${err.message}\n`);
    process.exit(1);
  });
}
