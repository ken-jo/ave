#!/usr/bin/env node
// Drive the packaged `ave` command against an isolated packaged app on Windows: the bundled CLI under run-as-node, the exe's own
// argv fallback, `ave mcp`, the generated shim, and one approval answered in the app window. Never writes the user PATH, the real
// shim folder or the registry (the ave:// handler is only read, before and after); every file lives under --work-root and is
// removed at the end.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { prepareElectronLaunchArgs, prepareElectronLaunchEnv } from "./lib/electron-launch-options.mjs";
import { findPackagedExecutable } from "./lib/packaged-executable-selection.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const READY_TIMEOUT_MS = 60_000;
const APPROVAL_TIMEOUT_MS = 60_000;

function usage() {
  return [
    "Usage: node scripts/smoke-packaged-cli.mjs --work-root <dir> [--release-dir <dir>]",
    "",
    "  --work-root <dir>    parent for the temporary app home and profile (required)",
    "  --release-dir <dir>  electron-builder output directory (default: release)",
  ].join("\n");
}

function parseArgs(argv) {
  let workRoot = null;
  let releaseDir = resolve(root, "release");
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      process.stdout.write(`${usage()}\n`);
      process.exit(0);
    } else if (arg === "--work-root" && argv[i + 1]) {
      workRoot = resolve(argv[++i]);
    } else if (arg === "--release-dir" && argv[i + 1]) {
      releaseDir = resolve(argv[++i]);
    } else {
      throw new Error(`unknown argument: ${arg}\n${usage()}`);
    }
  }
  if (workRoot === null) throw new Error(`--work-root is required\n${usage()}`);
  return { workRoot, releaseDir };
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}

function log(message) {
  process.stdout.write(`[packaged-cli-smoke] ${message}\n`);
}

function freePort() {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolvePort(port));
    });
  });
}

async function waitFor(label, timeoutMs, probe) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((done) => setTimeout(done, 250));
  }
}

function readInfoFile(home) {
  try {
    const info = JSON.parse(readFileSync(join(home, "local-api", "server.json"), "utf8"));
    return Number.isInteger(info.port) && info.port > 0 && typeof info.secret === "string" && info.secret ? info : null;
  } catch {
    return null;
  }
}

function runCli(command, args, env, timeoutMs) {
  return new Promise((resolveRun) => {
    const child = spawn(command, args, { env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolveRun({ code, stdout, stderr });
    });
  });
}

function expectJson(label, result) {
  if (result.code !== 0) throw new Error(`${label} exited ${result.code}: ${result.stderr.trim()}`);
  try {
    return JSON.parse(result.stdout);
  } catch {
    throw new Error(`${label} printed no JSON: ${result.stdout.slice(0, 400)}`);
  }
}

async function cdpPage(port) {
  const targets = await waitFor("the app window", READY_TIMEOUT_MS, async () => {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      // The main window loads the bundled index.html; the boot splash is a data: page.
      return list.find((target) => target.type === "page" && target.url.startsWith("file:") && target.url.endsWith("/index.html")) ?? null;
    } catch {
      return null;
    }
  });
  const socket = new WebSocket(targets.webSocketDebuggerUrl);
  await new Promise((opened, failed) => {
    socket.addEventListener("open", opened, { once: true });
    socket.addEventListener("error", failed, { once: true });
  });
  let nextId = 0;
  const pending = new Map();
  socket.addEventListener("message", (event) => {
    const message = JSON.parse(String(event.data));
    const waiter = pending.get(message.id);
    if (!waiter) return;
    pending.delete(message.id);
    if (message.error) waiter.reject(new Error(message.error.message));
    else waiter.resolve(message.result);
  });
  const send = (method, params = {}) => new Promise((resolveCall, reject) => {
    const id = ++nextId;
    pending.set(id, { resolve: resolveCall, reject });
    socket.send(JSON.stringify({ id, method, params }));
  });
  return { send, close: () => socket.close() };
}

// Native-input click at the element's centre: the host accepts an approval only from real input in its own window.
async function clickTestId(page, testId) {
  const box = await waitFor(testId, APPROVAL_TIMEOUT_MS, async () => {
    const { result } = await page.send("Runtime.evaluate", {
      returnByValue: true,
      expression: `(() => { const el = document.querySelector('[data-testid="${testId}"]'); if (!el) return null;
        const r = el.getBoundingClientRect(); return r.width > 0 ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null; })()`,
    });
    return result.value ?? null;
  });
  await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: box.x, y: box.y });
  for (const type of ["mousePressed", "mouseReleased"]) {
    await page.send("Input.dispatchMouseEvent", { type, x: box.x, y: box.y, button: "left", clickCount: 1 });
  }
}

const WINDOWS_POWERSHELL = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
const PROTOCOL_COMMAND_KEY = "HKCU\\Software\\Classes\\ave\\shell\\open\\command";

// Read-only: the ave:// open command in the user's registry, or null when there is none. Never deletes or writes.
function protocolClaim() {
  const result = spawnSync(WINDOWS_POWERSHELL, ["-NoProfile", "-NonInteractive", "-Command",
    "& reg.exe query $env:AVE_SMOKE_KEY /ve 2>$null; exit $LASTEXITCODE"], {
    encoding: "utf8", windowsHide: true, env: { ...process.env, AVE_SMOKE_KEY: PROTOCOL_COMMAND_KEY },
  });
  if (result.status !== 0) return null;
  const line = result.stdout.split(/\r?\n/u).find((entry) => /\bREG_(?:EXPAND_)?SZ\b/u.test(entry));
  return line ? line.replace(/^.*?\bREG_(?:EXPAND_)?SZ\s+/u, "").trim() : "";
}

function claimedBy(claim, executable) {
  return claim?.toLowerCase().includes(executable.toLowerCase()) === true;
}

function protocolProblem(before, after, executable) {
  if (claimedBy(after, executable)) return `ave:// is claimed by the smoke build: ${after}`;
  if (after !== before) return `ave:// handler changed during the smoke: ${before ?? "(none)"} -> ${after ?? "(none)"}`;
  return null;
}

// `ave mcp` over stdio: initialize, list tools, then close stdin and expect a clean exit.
function runMcp(command, args, env, timeoutMs) {
  return new Promise((resolveRun, reject) => {
    const child = spawn(command, args, { env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("ave mcp did not answer in time"));
    }, timeoutMs);
    const replies = new Map();
    let buffered = "";
    let stderr = "";
    const send = (message) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.stdout.on("data", (chunk) => {
      buffered += chunk;
      for (let newline = buffered.indexOf("\n"); newline >= 0; newline = buffered.indexOf("\n")) {
        const line = buffered.slice(0, newline).trim();
        buffered = buffered.slice(newline + 1);
        if (!line) continue;
        const message = JSON.parse(line);
        if (message.id === undefined) continue;
        replies.set(message.id, message);
        if (message.id === 1) {
          send({ method: "notifications/initialized" });
          send({ id: 2, method: "tools/list", params: {} });
        } else if (message.id === 2) {
          child.stdin.end();
        }
      }
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolveRun({ code, stderr, initialize: replies.get(1), tools: replies.get(2) });
    });
    send({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "packaged-cli-smoke", version: "1" } } });
  });
}

// The marker travels in the environment, not the command line, so the scan never matches its own PowerShell.
function instancePids(marker) {
  const script = "Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -and $_.CommandLine.Contains($env:AVE_SMOKE_MARKER) } | ForEach-Object { $_.ProcessId }";
  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    encoding: "utf8", windowsHide: true, env: { ...process.env, AVE_SMOKE_MARKER: marker },
  });
  return result.stdout.split(/\s+/u).filter(Boolean).map(Number).filter((pid) => pid !== process.pid);
}

// Kills only this run's instance (matched by its own profile path) and returns what could not be cleaned up.
function cleanUp(child, marker, work, executable, protocolBefore) {
  if (child.pid) spawnSync("taskkill", ["/pid", String(child.pid), "/t", "/f"], { windowsHide: true });
  for (const pid of instancePids(marker)) spawnSync("taskkill", ["/pid", String(pid), "/t", "/f"], { windowsHide: true });
  const problems = [];
  const left = instancePids(marker);
  if (left.length > 0) problems.push(`processes left after the smoke: ${left.join(", ")}`);
  try {
    rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
  } catch (error) {
    problems.push(`temporary folder not removed: ${messageOf(error)}`);
  }
  if (existsSync(work)) problems.push(`temporary folder left behind: ${work}`);
  const protocol = protocolProblem(protocolBefore, protocolClaim(), executable);
  if (protocol !== null) problems.push(protocol);
  return problems;
}

async function main() {
  if (process.platform !== "win32") throw new Error("this smoke drives the Windows shim; run it on Windows");
  const { workRoot, releaseDir } = parseArgs(process.argv.slice(2));
  const executable = findPackagedExecutable("win", releaseDir);
  const cliEntry = join(dirname(executable), "resources", "app.asar", "dist", "src", "main", "ave-cli.js");
  mkdirSync(workRoot, { recursive: true });
  const work = mkdtempSync(join(workRoot, "ave-packaged-cli-"));
  const home = join(work, "home");
  const userData = join(work, "profile");
  const shimDir = join(work, "bin");
  const temp = join(work, "temp");
  mkdirSync(home);
  mkdirSync(shimDir);
  mkdirSync(temp);

  const appEnv = prepareElectronLaunchEnv({ ...process.env, AVE_HOME: home, AVE_USER_DATA_DIR: userData, AVE_LOCAL_API: "1", AVE_DEV_CONSOLE: "0", TEMP: temp, TMP: temp });
  const cdpPort = await freePort();
  const args = prepareElectronLaunchArgs([`--user-data-dir=${userData}`, `--remote-debugging-port=${cdpPort}`], appEnv, { profileName: "Ave", platform: "win32" });
  log(`launching ${executable}`);
  const protocolBefore = protocolClaim();
  if (claimedBy(protocolBefore, executable)) {
    throw new Error(`ave:// is already claimed by the smoke build: ${protocolBefore}`);
  }
  const app = spawn(executable, args, { env: appEnv, stdio: "ignore", windowsHide: true });
  let page = null;
  let problems = [];
  try {
    await waitFor("the local API info file", READY_TIMEOUT_MS, () => readInfoFile(home));
    const cliEnv = { ...process.env, AVE_HOME: home, ELECTRON_RUN_AS_NODE: "1", TEMP: temp, TMP: temp };
    delete cliEnv.AVE_USER_DATA_DIR;

    const listed = expectJson("run-as-node conversation list", await runCli(executable, [cliEntry, "conversation", "list"], cliEnv, 30_000));
    log(`run-as-node CLI listed ${Array.isArray(listed) ? listed.length : "?"} conversations`);

    // The exe itself, without run-as-node: app-entry must hand an `ave` command word to the CLI before the desktop app loads.
    // Isolated like the app launch, so a regressed entry boots a throwaway profile instead of the real one or a running Ave.
    const plainEnv = { ...process.env, AVE_HOME: home, AVE_USER_DATA_DIR: userData, TEMP: temp, TMP: temp };
    delete plainEnv.ELECTRON_RUN_AS_NODE;
    const fallbackArgs = [`--user-data-dir=${userData}`, "conversation", "list"];
    expectJson("argv fallback conversation list", await runCli(executable, fallbackArgs, plainEnv, 30_000));
    log("the exe's argv fallback ran the CLI");

    const mcp = await runMcp(executable, [cliEntry, "mcp"], cliEnv, 30_000);
    if (mcp.code !== 0) throw new Error(`ave mcp exited ${mcp.code}: ${mcp.stderr.trim()}`);
    if (!mcp.initialize?.result) throw new Error(`ave mcp did not initialize: ${JSON.stringify(mcp.initialize)}`);
    const tools = mcp.tools?.result?.tools;
    if (!Array.isArray(tools) || tools.length === 0) throw new Error(`ave mcp listed no tools: ${JSON.stringify(mcp.tools)}`);
    log(`ave mcp listed ${tools.length} tools and exited on stdin close`);

    const { windowsCliShim } = await import(pathToFileURL(join(root, "src", "main", "cli-command-shim.ts")).href);
    const shim = join(shimDir, "ave.cmd");
    writeFileSync(shim, windowsCliShim(executable, cliEntry));
    const shimEnv = { ...process.env, AVE_HOME: home, TEMP: temp, TMP: temp };
    delete shimEnv.ELECTRON_RUN_AS_NODE;
    expectJson("shim conversation list", await runCli("cmd.exe", ["/d", "/c", shim, "conversation", "list"], shimEnv, 30_000));
    log("shim ran the bundled CLI");

    page = await cdpPage(cdpPort);
    const pendingCall = runCli(executable, [cliEntry, "permission", "set-mode", "strict"], cliEnv, APPROVAL_TIMEOUT_MS + 30_000);
    await clickTestId(page, "approval-choice-allow-once");
    const answered = expectJson("approved permission set-mode", await pendingCall);
    if (answered.ok !== true) throw new Error(`approval did not resolve the call: ${JSON.stringify(answered)}`);
    log("approval answered in the app window resolved the CLI call");
  } finally {
    page?.close();
    problems = cleanUp(app, userData, work, executable, protocolBefore);
    for (const problem of problems) log(problem);
  }
  if (problems.length > 0) throw new Error(problems.join("; "));
  log("passed");
}

main().catch((error) => {
  process.stderr.write(`[packaged-cli-smoke] ${messageOf(error)}\n`);
  process.exit(1);
});
