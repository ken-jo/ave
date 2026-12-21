/** Run with bun scripts/perf/bench-helper-daemon.ts --json after building the native helpers. */
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { windowsPeImageDigest } from "../lib/windows-path-kind-image-digest.mjs";

declare const __AVE_HELPER_DAEMON_SHA256__: string;

const WARMUP = 1;
const ITERATIONS = 7;

function metric(values: number[]) {
  const samples = values.slice(WARMUP);
  const sorted = [...samples].sort((a, b) => a - b);
  return { median: sorted[Math.floor(ITERATIONS / 2)], p90: sorted[Math.ceil(ITERATIONS * 0.9) - 1], samples };
}

// PROCESS_MEMORY_COUNTERS_EX on 64-bit hosts.
async function memoryReader() {
  const { default: koffi } = await import("koffi");
  const kernel = koffi.load("kernel32.dll");
  const open = kernel.func("intptr_t __stdcall OpenProcess(uint32_t, int, uint32_t)");
  const query = kernel.func("int __stdcall K32GetProcessMemoryInfo(intptr_t, void *, uint32_t)");
  const close = kernel.func("int __stdcall CloseHandle(intptr_t)");
  return (pid: number) => {
    const handle = open(0x410, 0, pid);
    if (!handle) throw new Error("Cannot open held helper");
    try {
      const counters = Buffer.alloc(80);
      if (!query(handle, counters, counters.length)) throw new Error("Cannot read helper memory");
      return { rss: Number(counters.readBigUInt64LE(16)), privateBytes: Number(counters.readBigUInt64LE(72)) };
    } finally {
      close(handle);
    }
  };
}

async function measureDaemon() {
  const entry = new URL("./daemon.js", import.meta.url);
  if (!existsSync(entry)) return { daemon: "unavailable on this revision" };
  const { launchHelperDaemon } = await import(entry.href);
  const image = join(process.cwd(), "resources", "ave-core", process.arch, "ave-core");
  const { imageSha256 } = JSON.parse(readFileSync(`${image}.build.json`, "utf8"));
  const initialized = [];
  const rss = [];
  for (let i = 0; i < WARMUP + ITERATIONS; i++) {
    const start = performance.now();
    const session = await launchHelperDaemon(image, imageSha256);
    try {
      initialized.push(performance.now() - start);
      const result = spawnSync("/bin/ps", ["-o", "rss=", "-p", String(session.pid)], { encoding: "utf8" });
      const bytes = Number(result.stdout) * 1024;
      if (result.status !== 0 || !Number.isSafeInteger(bytes) || bytes <= 0) throw new Error("Cannot read daemon memory");
      rss.push(bytes);
    } finally {
      await session.shutdown();
    }
  }
  return { initializeMs: metric(initialized), idleRssBytes: metric(rss) };
}

async function measure(home: string) {
  const project = join(home, "project");
  const path = join(project, "fixed.txt");
  mkdirSync(project);
  writeFileSync(path, "fixed input\n".repeat(200));
  const { createRequire, syncBuiltinESMExports } = await import("node:module");
  const cp = createRequire(import.meta.url)("node:child_process");
  let starts = 0;
  for (const name of ["spawn", "spawnSync", "execFile", "execFileSync"]) {
    const original = cp[name];
    cp[name] = (file: string, ...args: unknown[]) => {
      const result = original(file, ...args);
      // A successful execFileSync returns the output directly, without a process ID.
      if (process.platform !== "win32" || ((name === "execFileSync" || result.pid) && /[\\/]ave-(?:job|path-kind|owner-claim)\.exe$/iu.test(file))) starts++;
      return result;
    };
  }
  syncBuiltinESMExports();
  const { configureHostResources } = await import("../../src/main/host-resources.js");
  configureHostResources({ resourcePath: join(process.cwd(), "resources"), isPackaged: false });
  const { windowsDriveSessionStats } = await import("../../src/shared/windows-boot-path-facts.js");
  const { assertReadableFilePath } = await import("../../src/tools/file-read-core.js");
  const { admissionDeniedFilePattern, sensitiveFilePattern } = await import("../../src/tools/file-access-policy.js");
  const { withWindowsPathKindHelper } = await import("../../src/main/windows-path-kind-launcher.js");
  const memory = process.platform === "win32" ? await memoryReader() : undefined;
  const count = () => starts + windowsDriveSessionStats.starts;
  const rows = [];
  const reads = [];
  for (let i = 0; i < WARMUP + ITERATIONS; i++) {
    const before = count();
    const start = performance.now();
    const verdict = assertReadableFilePath(path, project, []);
    if (!verdict.ok || sensitiveFilePattern(path) !== null || admissionDeniedFilePattern(path) !== null) {
      throw new Error("Fixed read failed admission");
    }
    const readMs = performance.now() - start;
    const readStarts = count() - before;
    reads.push({ readMs, readStarts });
    if (!memory) continue;
    const heldAt = performance.now();
    const child = withWindowsPathKindHelper(file => cp.spawn(file, ["--hold", project], {
      windowsHide: true, stdio: ["pipe", "pipe", "ignore", "pipe"], timeout: 10000,
    }));
    const exited = once(child, "close");
    try {
      let reply = "";
      for await (const chunk of child.stdout) {
        reply += chunk;
        if (reply.includes("\n")) break;
      }
      const holdMs = performance.now() - heldAt;
      if (!JSON.parse(reply)?.length) throw new Error("Missing hold receipt");
      rows.push({ holdMs, holdStarts: count() - before - readStarts, ...memory(child.pid) });
    } finally {
      child.stdin.end();
      await exited;
    }
    const [code] = await exited;
    if (code !== 0) throw new Error(`Hold helper failed with exit ${code}`);
  }
  const shared = {
    host: `${process.platform}-${process.arch} node ${process.versions.node}`, warmup: WARMUP, iterations: ITERATIONS,
    readHostMs: metric(reads.map(row => row.readMs)), readStarts: metric(reads.map(row => row.readStarts)),
  };
  if (!memory) return { ...shared, ...await measureDaemon() };
  return {
    ...shared,
    holdReadyMs: metric(rows.map(row => row.holdMs)), holdStarts: metric(rows.map(row => row.holdStarts)),
    holdRssBytes: metric(rows.map(row => row.rss)), holdPrivateBytes: metric(rows.map(row => row.privateBytes)),
    sandboxStart: "unmeasured: only the pinned working-directory hold runs, without the app or container runtime",
  };
}

async function run() {
  const windows = process.platform === "win32";
  if (process.arch === "ia32" || (!windows && !["darwin", "linux"].includes(process.platform))) throw new Error("Unsupported benchmark platform");
  const repo = fileURLToPath(new URL("../..", import.meta.url));
  const { build } = await import("esbuild");
  const { MAIN_BUNDLE_EXTERNALS } = await import("../lib/main-bundle-externals.mjs");
  const pin = (file: string) => !windows ? "null" : JSON.stringify(windowsPeImageDigest(readFileSync(join(repo, "resources", "windows-path-kind", process.arch, file))));
  mkdirSync(join(repo, "dist"), { recursive: true });
  const outdir = mkdtempSync(join(repo, "dist", "helper-bench-"));
  const scratch = mkdtempSync(join(tmpdir(), "helper-bench-"));
  try {
    const entries: Record<string, string> = { bench: fileURLToPath(import.meta.url) };
    if (windows) entries["windows-boot-path-facts-worker"] = "src/main/windows-boot-path-facts-worker-main.ts";
    else if (existsSync(join(repo, "src/main/helper-daemon.ts"))) entries.daemon = "src/main/helper-daemon.ts";
    await build({
      absWorkingDir: repo, outdir, bundle: true, platform: "node", format: "esm", target: "node22",
      entryPoints: entries,
      external: [...MAIN_BUNDLE_EXTERNALS, "esbuild"],
      define: {
        __AVE_HELPER_DAEMON_SHA256__: windows && process.env.AVE_HELPER_DAEMON === "1"
          ? JSON.stringify(windowsPeImageDigest(readFileSync(join(repo, "resources", "ave-core", process.arch, "ave-core.exe")))) : "null",
        __AVE_WINDOWS_PATH_KIND_SHA256__: pin("ave-path-kind.exe"), __AVE_WINDOWS_OWNER_CLAIM_SHA256__: pin("ave-owner-claim.exe"),
        __AVE_WINDOWS_JOB_SHA256__: "null", __AVE_MACOS_DIR_OPS_SHA256__: "null", __AVE_MACOS_HOLDER_SWEEP_SHA256__: "null",
      },
      banner: { js: 'import { createRequire as makeRequire } from "node:module"; const require = makeRequire(import.meta.url);' },
    });
    const result = join(scratch, "result.json");
    const child = spawnSync("node", [join(outdir, "bench.js"), scratch, result], {
      cwd: repo, encoding: "utf8", windowsHide: true, env: { ...process.env, AVE_HOME: join(scratch, "home"), LOG_LEVEL: "silent" },
    });
    if (child.status !== 0) throw child.error ?? new Error(child.stderr);
    process.stdout.write(readFileSync(result));
  } finally {
    rmSync(outdir, { recursive: true, force: true });
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (process.versions.bun) await run();
else {
  const [, , scratch, result] = process.argv;
  if (!result || !scratch) throw new Error("Missing benchmark scratch directory or output");
  const session = process.platform === "win32" && process.env.AVE_HELPER_DAEMON === "1" ? await (async () => {
    const { launchHelperDaemon } = await import("../../src/main/helper-daemon.js");
    const { attachWindowsHelper } = await import("../../src/shared/windows-native-host.js");
    const image = join(process.cwd(), "resources", "ave-core", process.arch, "ave-core.exe");
    const active = await launchHelperDaemon(image, __AVE_HELPER_DAEMON_SHA256__);
    if (!active.requests) {
      await active.shutdown();
      throw new Error("Missing native helper request channel");
    }
    attachWindowsHelper({ requests: active.requests, closed: active.closed });
    return active;
  })() : undefined;
  try {
    const metrics = await measure(scratch);
    writeFileSync(result, `${JSON.stringify({ ...metrics, requests: session?.requests?.count }, null, 2)}\n`);
  } finally {
    await session?.shutdown();
  }
  process.exit(0);
}
