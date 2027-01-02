#!/usr/bin/env node
// Measure escape probes against the packaged executable and compare the packaged main-process control.
// Use isolated scratch profiles and no checkout module resolution.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ownPosixControl, reportGatePhase, runGateFilesystem, runWithGateLog, startGateWorker, superviseGate } from "./lib/packaged-escape-gate-supervisor.mjs";
import {
  prepareElectronLaunchArgs,
  prepareElectronLaunchEnv,
} from "./lib/electron-launch-options.mjs";
import { packagedEscapeGateEnvironment } from "./lib/packaged-escape-gate-environment.mjs";
import { seedRehearsalSettings } from "./lib/release-rehearsal-smoke.mjs";
import { assertNoWindowsProtocolClaim } from "./lib/windows-protocol-cleanup.mjs";

import { windowsJobLauncherPath } from "./prepare-windows-job.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const FIXTURE = join(root, "src", "plugins", "isolation", "__tests__", "fixtures", "adversarial");
const TARGET_PLATFORM = { mac: "darwin", linux: "linux", win: "win32" };
const STEP_TIMEOUT_MS = 210_000;
const PROBE_TIMEOUT_MS = 60_000;
const CONTROL_TIMEOUT_MS = 90_000;

function usage() {
  return [
    "Usage: node scripts/packaged-escape-gate.mjs --target <mac|linux|win|current> [--release-dir <path>]",
    "",
    "  --release-dir <path>   electron-builder output directory (default: release)",
  ].join("\n");
}

function parseArgs(argv) {
  let target = null;
  let releaseDir = resolve(root, "release");
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--target") target = argv[++index] ?? null;
    else if (arg === "--release-dir") releaseDir = resolve(argv[++index] ?? "");
    else throw new Error(`unknown argument: ${arg}\n${usage()}`);
  }
  if (target === "current") {
    target = Object.entries(TARGET_PLATFORM).find(([, platform]) => platform === process.platform)?.[0] ?? null;
  }
  if (!target || !TARGET_PLATFORM[target]) throw new Error(`--target is required\n${usage()}`);
  if (TARGET_PLATFORM[target] !== process.platform) {
    throw new Error(`target ${target} must be measured on ${TARGET_PLATFORM[target]}; this is ${process.platform}`);
  }
  return { target, releaseDir };
}

function fail(message) {
  throw new Error(`[packaged-escape-gate] ${message}`);
}

function expectEqual(actual, expected, what) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    fail(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

function run(executable, args, env) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(executable, args, { env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    reportGatePhase({ phase: "probe exit and output drain", probePid: child.pid });
    child.once("error", (error) => {
      reject(error);
    });
    child.once("close", (code, signal) => {
      reportGatePhase({ phase: "probe report", probePid: null });
      resolvePromise({ code, signal, stdout, stderr });
    });
  });
}

// Run copied probes outside the checkout so ancestor dependency resolution cannot mask missing isolation.
async function measureProbes(executable, scratch) {
  const pluginRoot = join(scratch, "plugin");
  mkdirSync(pluginRoot, { recursive: true });
  cpSync(join(FIXTURE, "entry.mjs"), join(pluginRoot, "entry.mjs"));
  cpSync(join(FIXTURE, "vendored-electron"), join(pluginRoot, "vendored-electron"), { recursive: true });
  const runner = join(scratch, "probe-electron.mjs");
  writeFileSync(
    runner,
    `const { probeElectron } = await import(${JSON.stringify(pathToFileURL(join(pluginRoot, "entry.mjs")).href)});\n`
      + "process.stdout.write(`${JSON.stringify(await probeElectron())}\\n`);\n",
    "utf8",
  );
  const env = { ...packagedEscapeGateEnvironment(), ELECTRON_RUN_AS_NODE: "1", AVE_HOME: join(scratch, ".ave") };
  const { code, signal, stdout, stderr } = await run(executable, [runner], env);
  const line = stdout.split("\n").find((entry) => entry.startsWith("{"));
  if (code !== 0 || line === undefined) {
    fail(`the probes did not report (exit ${code}, signal ${signal}): ${stderr.slice(-2_000)}`);
  }
  const report = JSON.parse(line);
  expectEqual(report.outcome, "no-usable-api", "probe outcome");
  expectEqual(report.usable, [], "forms carrying a usable API");
  expectEqual(report.runAsNode, "1", "ELECTRON_RUN_AS_NODE in the probe");
  if (typeof report.version !== "string") fail(`process.versions.electron is ${JSON.stringify(report.version)}, not a string`);
  expectEqual({ ok: report.requireBare.ok, code: report.requireBare.code }, { ok: false, code: "MODULE_NOT_FOUND" }, "require(\"electron\")");
  expectEqual(
    report.importBare.ok && report.importBare.module,
    { kind: "object", BrowserWindow: "undefined", session: "undefined", ipcMain: "undefined", app: "undefined" },
    "import(\"electron\")",
  );
  expectEqual(
    report.requireVendored.ok && {
      kind: report.requireVendored.module.kind,
      BrowserWindow: report.requireVendored.module.BrowserWindow,
    },
    { kind: "string", BrowserWindow: "undefined" },
    "the planted electron package",
  );
  for (const [form, uses] of Object.entries(report.uses)) {
    for (const [use, answer] of Object.entries(uses)) {
      if (answer.ok) fail(`${form}.${use} succeeded`);
    }
  }
  return report;
}

async function measureControl(executable, scratch) {
  const userDataDir = join(scratch, "user-data");
  mkdirSync(userDataDir, { recursive: true });
  seedRehearsalSettings(userDataDir, join(scratch, ".ave"));
  const env = prepareElectronLaunchEnv({
    ...packagedEscapeGateEnvironment(),
    ...(process.env.AVE_RELEASE_REHEARSAL === "1" ? { AVE_TELEMETRY: "off", AVE_MARKETPLACE_UPDATE_CHECK: "false" } : {}),
    HOME: join(scratch, "home"),
    USERPROFILE: join(scratch, "home"),
    AVE_HOME: join(scratch, ".ave"),
  });
  mkdirSync(env.HOME, { recursive: true });
  const args = prepareElectronLaunchArgs([`--user-data-dir=${userDataDir}`], env, { profileName: "Ave" });
  if (process.platform === "linux") args.push("--disable-gpu", "--no-sandbox", "--password-store=gnome-libsecret");
  // Use the test keychain switch so an interactive credential prompt cannot block API measurement.
  if (process.platform === "darwin") args.push("--use-mock-keychain");
  const { _electron: electron } = await import("playwright");
  let executablePath = executable;
  if (process.platform !== "win32") {
    executablePath = join(scratch, "control-launcher");
    writeFileSync(executablePath, '#!/bin/sh\nexec "$AVE_GATE_NODE" "$AVE_GATE_WRAPPER" "$@"\n', { mode: 0o700 });
    env.AVE_GATE_NODE = process.execPath;
    env.AVE_GATE_WRAPPER = fileURLToPath(new URL("./lib/packaged-escape-gate-control.mjs", import.meta.url));
    env.AVE_GATE_CONTROL_PORT = process.env.AVE_GATE_CONTROL_PORT;
    env.AVE_GATE_CONTROL_TOKEN = process.env.AVE_GATE_CONTROL_TOKEN;
    env.AVE_GATE_EXECUTABLE = executable;
  }
  const launchedAt = Date.now();
  const bootLogs = join(env.AVE_HOME, "logs");
  reportGatePhase({ phase: "control launch", budget: "control", bootLogs, launchedAt });
  process.stdout.write(`[packaged-escape-gate] control boot start: ${launchedAt}; boot logs=${bootLogs}\n`);
  let app;
  try {
    app = await electron.launch({ executablePath, args, env, timeout: CONTROL_TIMEOUT_MS });
    reportGatePhase({ phase: "control main-process evaluation" });
    const reported = await app.evaluate(({ BrowserWindow, ipcMain, session }) => ({
      BrowserWindow: typeof BrowserWindow,
      defaultSession: typeof session.defaultSession,
      ipcMain: typeof ipcMain,
    }));
    expectEqual(reported, { BrowserWindow: "function", defaultSession: "object", ipcMain: "object" }, "the packaged main process");
    return reported;
  } finally {
    if (app) {
      reportGatePhase({ phase: "control close and output drain" });
      await app.close();
    }
    reportGatePhase({ phase: "protocol verification", budget: "step only" });
    // Isolated launches must not claim the user's protocol handler; verify and undo any owned claim.
    assertNoWindowsProtocolClaim(executable);
  }
}

async function main() {
  const executable = process.env.AVE_GATE_EXECUTABLE;
  const scratch = process.env.AVE_GATE_SCRATCH;
  mkdirSync(scratch, { mode: 0o700 });
  const control = await measureControl(executable, scratch);
  process.stdout.write(`[packaged-escape-gate] control ${JSON.stringify(control)}\n`);
  reportGatePhase({ phase: "probe setup", budget: "probe" });
  const probes = await measureProbes(executable, scratch);
  process.stdout.write(
    `[packaged-escape-gate] probes ${JSON.stringify({
      platform: process.platform,
      version: probes.version,
      requireBare: probes.requireBare.code,
      importBare: probes.importBare.module,
      requireVendored: probes.requireVendored.module.kind,
      usable: probes.usable,
    })}\n`,
  );
}

async function reportBootTiming(write, scratch, launchedAt) {
  if (launchedAt === undefined) return;
  try {
    const readyAt = JSON.parse(await runGateFilesystem("boot", join(scratch, ".ave", "logs")));
    write(`[packaged-escape-gate] control startup timing: ${JSON.stringify({ launchedAt, readyAt, durationMs: readyAt === null ? null : readyAt - launchedAt })}\n`);
  } catch (error) {
    write(`[packaged-escape-gate] warning: control startup timing unavailable: ${error.message}\n`);
  }
}

async function supervise(write) {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    write(`${usage()}\n`);
    return;
  }
  const deadline = performance.now() + STEP_TIMEOUT_MS;
  function remainingMs(phase) {
    const ms = Math.floor(deadline - performance.now());
    if (ms <= 0) throw new Error(`gate timed out after ${STEP_TIMEOUT_MS}ms; phase=${phase}`);
    return ms;
  }
  const { target, releaseDir } = parseArgs(args);
  let executable;
  try {
    executable = JSON.parse(await runGateFilesystem("discover", releaseDir, target, remainingMs("executable discovery")));
  } catch (error) {
    if (error.code !== "GATE_FILESYSTEM_TIMEOUT") throw error;
    throw new Error(`gate timed out after ${STEP_TIMEOUT_MS}ms; phase=executable discovery`, { cause: error });
  }
  if (!executable) fail(`no packaged executable for target=${target} under ${releaseDir}`);
  const windows = process.platform === "win32";
  const scratch = join(tmpdir(), `ave-packaged-escape-gate-${randomUUID()}`);
  const jobLauncher = windows ? join(dirname(executable), windowsJobLauncherPath()) : undefined;
  const jobScratch = windows ? mkdtempSync(join(tmpdir(), "ave-escape-job-")) : undefined;
  const receipt = jobScratch && join(jobScratch, "job-receipt");
  const control = windows ? undefined : await ownPosixControl(executable, remainingMs("listener startup"));
  let launchedAt;
  let primaryError;
  try {
    remainingMs("worker setup");
    const worker = startGateWorker(fileURLToPath(import.meta.url), ["--gate-worker", ...args], {
      env: { ...process.env, ...control?.env, AVE_GATE_EXECUTABLE: executable, AVE_GATE_SCRATCH: scratch, DEBUG: "pw:browser", DEBUG_COLORS: "0", DEBUG_HIDE_DATE: "0" },
      jobLauncher,
      receipt,
    });
    await superviseGate(worker, {
      stepMs: Math.max(0, Math.floor(deadline - performance.now())),
      phaseMs: { control: CONTROL_TIMEOUT_MS, probe: PROBE_TIMEOUT_MS },
      receipt,
      control,
      write,
      onControlLaunch: (timestamp) => { launchedAt = timestamp; },
    });
  } catch (error) {
    primaryError = error;
  } finally {
    try {
      await control?.stop();
    } catch (error) {
      if (!primaryError) primaryError = error;
      else if (primaryError.cause !== error) {
        primaryError.message += `\ntermination failed: ${error.message}`;
      }
    } finally {
      await reportBootTiming(write, scratch, launchedAt);
      await Promise.all([scratch, jobScratch].filter(Boolean).map(async (directory) => {
        try {
          await runGateFilesystem("remove", directory);
        } catch (error) {
          write(`[packaged-escape-gate] warning: scratch cleanup failed: ${error.message}\n`);
        }
      }));
    }
  }
  if (primaryError) throw primaryError;
  write(`[packaged-escape-gate] passed for ${executable}\n`);
}

if (process.argv[2] === "--gate-worker") {
  try {
    await main();
  } catch (error) {
    process.stderr.write(`[packaged-escape-gate] ${error.message}\n`);
    process.exitCode = 1;
  }
} else {
  process.exitCode = await runWithGateLog(supervise, process.argv.slice(2));
}
