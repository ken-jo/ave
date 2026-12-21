/**
 * bun scripts/perf/bench-core-a5.ts --download-audit --json prints the source audit on any host.
 * bun scripts/perf/bench-core-a5.ts --json includes timings. Save both revisions and compare only matching inputs.
 * Run on macOS arm64 after building the download helper (node scripts/build-macos-dir-ops.mjs --if-stale).
 * Use the host JS runtime for its native zlib and process APIs. No application or window is opened.
 */
import { createHash } from "node:crypto";
import type { HeldFileOperations } from "../../src/main/browser/browser-download-files.js";
import { execFile, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { cpus, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { constants, crc32, inflate, inflateSync } from "node:zlib";
import { BROWSER_CAPTURE_LIMITS } from "../../src/shared/browser-capture.js";
import { TOOL_TIMEOUT_POLICY } from "../../src/shared/tool-timeout-policy.js";

// Source audit of browser-download-files.ts. Bounds on bytes or calls do not bound filesystem latency.
const DOWNLOAD_AUDIT = {
  helpers: {
    scope: "Construction and each dispatch verify the helper synchronously. File operations run in the child.",
    darwin: "Check existence and, when pinned, read and digest the entire image before launch.",
    win32: "Resolve the executable or lock it and verify the pinned image through launch.",
    protocol: "Spawn returns before completion. Parse replies on the main thread, up to 1 MiB per line.",
  },
  linux: {
    shared: "Open, stat and close held directories synchronously. Identity checks and mutations share the held descriptors.",
    fingerprint: "Read and hash up to 64 KiB at each end and recheck metadata.",
    operations: {
      stamp: "Metadata only. Check the named entry without following links.",
      move: "Check source and target identities and rename exclusively with rollback checks.",
      copy: "Bulk reads, writes and flush are async. Destination checks, rename, rollback and cleanup are synchronous. Overwriting an existing file calls writeRecord before and after publishing. Each call synchronously flushes the recovery record file and its directory.",
      remove: "Check identity, move aside, verify and unlink or restore. A mismatch can require a fingerprint.",
      listRecords: "Read and filter the whole directory. Cost scales with entry count.",
      sweep: "Enumerate the whole directory and verify each removal. Cost scales with entry count.",
      readRecord: "Read up to 8 KiB plus an overflow byte. Sweep can fingerprint and remove a rejected record.",
      writeRecord: "Write and hash up to 8 KiB. File and directory flushes can block on storage.",
      removeRecord: "Fingerprint and compare the stamp before verified removal.",
      recover: "Mismatch restoration copies the entire file in 1 MiB chunks and flushes it synchronously. Cost scales with file size.",
      recoverTarget: "Check identities and optional fingerprint before restoring or retiring the displaced entry.",
    } satisfies Record<keyof HeldFileOperations, string>,
  },
};

const indent = process.argv.includes("--json") ? 0 : 2;
if (process.argv.includes("--download-audit")) {
  console.log(JSON.stringify(DOWNLOAD_AUDIT, null, indent));
  process.exit(0);
}
if (process.versions.bun) {
  const run = spawnSync("node", ["--import", "tsx", fileURLToPath(import.meta.url), ...process.argv.slice(2)], { stdio: "inherit" });
  if (run.error) throw run.error;
  process.exit(run.status ?? 1);
}
if (process.platform !== "darwin" || process.arch !== "arm64") throw new Error("This benchmark needs the macOS arm64 system utilities");

const { stripTypeScriptTypes } = await import("node:module");
const { compileFunction } = await import("node:vm");
const ITERATIONS = 11;
const SEED = 0x5eed;
const WIDTH = 1600;
const HEIGHT = 10000;

// Load the same private functions on both revisions without adding a production export or booting the desktop.
// Compile outside the timed interval. Each new signing closure starts with an empty process cache.
function loadSection(file: string, start: string, end: string, name: string, bindings: Record<string, unknown>) {
  const source = readFileSync(new URL(`../../src/main/${file}`, import.meta.url), "utf8");
  const first = source.indexOf(start);
  const last = source.indexOf(end, first);
  if (first < 0 || last < 0) throw new Error(`Cannot locate ${name}`);
  const body = stripTypeScriptTypes(source.slice(first, last));
  const factory = compileFunction(`${body}\nreturn ${name}`, Object.keys(bindings), { filename: file });
  return () => factory(...Object.values(bindings));
}

function distribution(values: number[]) {
  values.sort((a, b) => a - b);
  const quantile = (p: number) => Number(values[Math.ceil(p * values.length) - 1].toFixed(3));
  return { median: quantile(0.5), p90: quantile(0.9), max: quantile(1) };
}

async function measure(prepare: () => () => unknown) {
  const sync: number[] = [];
  const wall: number[] = [];
  const gaps: number[] = [];
  for (let i = 0; i <= ITERATIONS; i++) {
    const call = prepare();
    let last = performance.now();
    let longest = 0;
    const tick = () => {
      const now = performance.now();
      longest = Math.max(longest, now - last);
      last = now;
    };
    const timer = setInterval(tick, 1);
    const start = performance.now();
    last = start;
    try {
      const pending = call();
      const returned = performance.now();
      if (!(await pending)) throw new Error("Unexpected benchmark result");
      tick();
      if (i === 0) continue;
      sync.push(returned - start);
      wall.push(last - start);
      gaps.push(longest);
    } finally {
      clearInterval(timer);
    }
  }
  return { syncReturnMs: distribution(sync), wallMs: distribution(wall), maxTimerGapMs: distribution(gaps) };
}

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "capture-bench-")));
try {
  process.env.AVE_HOME = join(scratch, "home");
  const { default: sharp } = await import("sharp");
  const pixels = Buffer.alloc(WIDTH * HEIGHT * 4);
  let seed = SEED;
  for (let offset = 0; offset < pixels.length; offset += WIDTH * 4) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    pixels.fill(seed >>> 24, offset, offset + WIDTH * 4);
  }
  const png = await sharp(pixels, { raw: { width: WIDTH, height: HEIGHT, channels: 4 } }).png().toBuffer();
  const validate = loadSection("browser/browser-capture-stitch-process.ts", "const PNG_SIGNATURE", "/**\n * Composes", "isValidEncodedPng",
    { BROWSER_CAPTURE_LIMITS, constants, crc32, inflate, inflateSync, promisify })();
  const launches: string[] = [];
  const probe = loadSection("auto-updater.ts", "let _canSelfInstall", "const UPDATE_GUIDE_URL", "canSelfInstall", {
    TOOL_TIMEOUT_POLICY, app: { getPath: () => process.execPath },
    spawnSync: (...args: Parameters<typeof spawnSync>) => { launches.push("sync"); return spawnSync(...args); },
    execFile: (...args: Parameters<typeof execFile>) => { launches.push("async"); return execFile(...args); },
  });
  const resources = fileURLToPath(new URL("../../resources", import.meta.url));
  const helper = join(resources, "macos-dir-ops", process.arch, "ave-dir-ops");
  const receipt = JSON.parse(readFileSync(`${helper}.build.json`, "utf8"));
  Object.assign(globalThis, { __AVE_MACOS_DIR_OPS_SHA256__: receipt.imageSha256 });
  const { heldFileOperations } = await import("../../src/main/browser/browser-download-files.js");
  const files = heldFileOperations(resources);
  const { dev, ino } = statSync(scratch, { bigint: true });
  const folder = { path: scratch, dev, ino };
  writeFileSync(join(scratch, "fixture"), png);
  const capture = await measure(() => () => validate(png, WIDTH, HEIGHT));
  const downloadSetup = await measure(() => () => heldFileOperations(resources));
  const downloadStamp = await measure(() => () => files.stamp(folder, "fixture"));
  const signing = await measure(() => {
    const check = probe();
    return () => {
      const result = check(process.platform);
      // The executable may be signed or unsigned. Count the actual system calls in either case.
      return Promise.resolve(result).then((value) => typeof value === "boolean");
    };
  });
  if (launches.length !== ITERATIONS + 1) throw new Error("Expected one signing probe per sample");
  const result = {
    host: cpus()[0].model, node: process.version, warmup: 1, iterations: ITERATIONS, seed: SEED,
    inputs: {
      width: WIDTH, height: HEIGHT, pngSha256: createHash("sha256").update(png).digest("hex"),
      helperImageSha256: receipt.imageSha256, executableSha256: createHash("sha256").update(readFileSync(process.execPath)).digest("hex"),
    },
    downloadAudit: DOWNLOAD_AUDIT, downloadSetup,
    capture: { ...capture, pngBytes: png.length, scanlineBytes: HEIGHT * (1 + WIDTH * 4) },
    downloadStamp: { ...downloadStamp, helperBytes: statSync(helper).size },
    signing: { ...signing, syncSpawns: launches.slice(1).filter((kind) => kind === "sync").length, spawns: ITERATIONS },
  };
  console.log(JSON.stringify(result, null, indent));
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
