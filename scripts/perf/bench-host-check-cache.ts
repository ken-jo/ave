#!/usr/bin/env bun
/**
 * Per-call cost of the host checks a read_file call makes, on fixed synthetic inputs.
 *
 *   sensitive  The read_file path guard: `assertReadableFilePath` plus the file tool's secret and admission patterns
 *              (`isSensitivePath`, `isAdmissionDeniedPath`) for one project file.
 *   rules      The rule-file currency checks one call repeats (`isPersistedPolicyVersionCurrent` on the user rules file
 *              six times and on the project rules file twice) and one saved-approval lookup that misses the session
 *              store and so consults the approvals file.
 *
 * Counted proxies per call: realpath calls and lstat calls through the local-path layer, JSON.parse calls, and bytes
 * allocated by Buffer.alloc (the home-input verifier allocates one buffer of the file's size per read).
 *
 * The home trust gate is booted, as in production, so covered files go through the verifier rather than a plain read.
 * Fixture files are written, then the bench waits past the former racy-timestamp window before measuring.
 *
 * Usage: bun scripts/perf/bench-host-check-cache.ts [--json] [--iterations 7] [--calls 40]
 * Set BENCH_TMP to choose where the fixture lives (default: the OS temp directory).
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const argv = process.argv.slice(2);
const json = argv.includes("--json");
const option = (name: string, fallback: number): number => {
  const index = argv.indexOf(name);
  return index >= 0 ? Number(argv[index + 1]) : fallback;
};
const iterations = option("--iterations", 7);
const calls = option("--calls", 40);
const WARMUP = 1;

// Fixed seed for the synthetic approvals file.
let seed = 0x5eed1234;
const random = (): number => {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  return seed / 0x100000000;
};

const scratch = mkdtempSync(join(resolve(process.env.BENCH_TMP ?? tmpdir()), "bench-host-check-"));
const userHome = join(scratch, "home");
const ave = join(userHome, ".ave");
const project = join(userHome, "work", "project");
process.env.HOME = userHome;
process.env.AVE_HOME = ave;

function put(path: string, body: string): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, body);
}

// A project of ordinary files, and an Ave home holding a few of its protected rows.
const files: string[] = [];
for (let index = 0; index < calls; index++) {
  const file = join(project, "src", `module-${String(index).padStart(3, "0")}`, "index.ts");
  put(file, `export const value${index} = ${index};\n`);
  files.push(file);
}
mkdirSync(join(ave, "secrets"), { recursive: true, mode: 0o700 });
mkdirSync(join(ave, "skills", "example"), { recursive: true });
mkdirSync(join(ave, "permissions", "project-rules"), { recursive: true });

const { configureHostResources } = await import("../../src/main/host-resources.js");
const { setAveHomeConfigurationOwner } = await import("../../src/shared/ave-home-configuration-access.js");
const { ensureAveHomePrivate } = await import("../../src/shared/ave-home.js");
const { migrateAveHomeConfiguration } = await import("../../src/shared/ave-home-configuration.js");
const { evaluateAveHomeTrustAtBoot, readAveHomeInputSync } = await import("../../src/shared/ave-home-trust.js");
const { writeAuthorityFileAtomicAtPath } = await import("../../src/main/storage/feature-namespace.js");
const { localFs } = await import("../../src/shared/local-path-io.js");
const { assertReadableFilePath } = await import("../../src/tools/file-read-core.js");
const { admissionDeniedFilePattern, sensitiveFilePattern } = await import("../../src/tools/file-access-policy.js");
const { capturePersistedPolicyVersion, isPersistedPolicyVersionCurrent } = await import("../../src/permissions/persisted-policy-version.js");
const { lookupUserDecision, userApprovalFilePath } = await import("../../src/permissions/user-approval-store.js");
const { permissionsFilePath } = await import("../../src/permissions/permissions-store.js");

configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
setAveHomeConfigurationOwner({ hasSingleInstanceLock: () => true });
const privacy = ensureAveHomePrivate(ave);
migrateAveHomeConfiguration(ave, privacy);
evaluateAveHomeTrustAtBoot(ave);

// Covered files written through Ave's own writer, so the trust gate vouches for them.
const rules = { version: 1, mode: "strict", updatedAt: "2026-01-01T00:00:00.000Z", rules: [
  { pattern: "Bash(git status)", action: "allow" },
  { pattern: "Bash(rm -rf *)", action: "deny" },
] };
const projectRulesPath = join(ave, "permissions", "project-rules", "bench.json");
const approvals: Record<string, unknown> = {};
for (let index = 0; index < 200; index++) {
  const key = `builtin:file_write:${Math.floor(random() * 1e9).toString(16)}:${index}`;
  approvals[key] = {
    toolName: "file_write", args: "{}", source: "builtin", decision: "allow", scope: "persistent",
    createdAt: "2026-01-01T00:00:00.000Z", revokedAt: null, verdictAtApproval: "medium", nlJustification: null,
  };
}
await writeAuthorityFileAtomicAtPath(permissionsFilePath(), `${JSON.stringify(rules, null, 2)}\n`);
await writeAuthorityFileAtomicAtPath(projectRulesPath, `${JSON.stringify({ version: 1, rules: [] }, null, 2)}\n`);
await writeAuthorityFileAtomicAtPath(userApprovalFilePath(), `${JSON.stringify({ approvals }, null, 2)}\n`);
for (const path of [permissionsFilePath(), projectRulesPath, userApprovalFilePath()]) {
  const status = readAveHomeInputSync(path, { requireRegularFile: true }).status;
  if (status !== "trusted") throw new Error(`bench fixture ${path} reads ${status}, not trusted`);
}
const userVersion = capturePersistedPolicyVersion(permissionsFilePath());
const projectVersion = capturePersistedPolicyVersion(projectRulesPath);
if (userVersion === undefined || projectVersion === undefined) throw new Error("bench fixture policy versions did not capture");

// Past the 2 s racy-timestamp window the identity-keyed reuse of #1071 needed, so a run against that base compares fairly;
// the current reader compares bytes on every read and needs no wait.
await new Promise((done) => setTimeout(done, 2100));

const counts = { realpath: 0, lstat: 0, parse: 0, allocBytes: 0 };
const wrap = <K extends keyof typeof localFs>(name: K, counter: "realpath" | "lstat"): void => {
  const original = localFs[name] as (...args: unknown[]) => unknown;
  (localFs as Record<string, unknown>)[name] = (...args: unknown[]) => { counts[counter]++; return original(...args); };
};
wrap("realpath", "realpath");
wrap("realpathNative", "realpath");
wrap("lstat", "lstat");
wrap("lstatBigint", "lstat");
const parse = JSON.parse;
JSON.parse = ((...args: Parameters<typeof JSON.parse>) => { counts.parse++; return parse(...args); }) as typeof JSON.parse;
const alloc = Buffer.alloc;
Buffer.alloc = ((size: number, ...rest: unknown[]) => { counts.allocBytes += size; return (alloc as (...a: unknown[]) => Buffer)(size, ...rest); }) as typeof Buffer.alloc;

type Scenario = { name: string; run: (index: number) => Promise<void> | void };
const scenarios: Scenario[] = [
  {
    name: "sensitive",
    run: (index) => {
      const file = files[index % files.length] ?? files[0] ?? "";
      const verdict = assertReadableFilePath(file, project, []);
      if (!verdict.ok) throw new Error(`bench read of ${file} refused: ${verdict.error}`);
      if (sensitiveFilePattern(file) !== null || admissionDeniedFilePattern(file) !== null) throw new Error("bench file judged sensitive");
    },
  },
  {
    name: "rules",
    run: async (index) => {
      for (let check = 0; check < 6; check++) if (!isPersistedPolicyVersionCurrent(userVersion)) throw new Error("user rules not current");
      for (let check = 0; check < 2; check++) if (!isPersistedPolicyVersionCurrent(projectVersion)) throw new Error("project rules not current");
      const hit = await lookupUserDecision("file_write", JSON.stringify({ path: `/bench/miss-${index}` }), "builtin");
      if (hit !== null) throw new Error("bench approval lookup unexpectedly matched");
    },
  },
];

const quantile = (values: number[], q: number): number => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)] ?? Number.NaN;
};

const results: Record<string, unknown> = {};
for (const scenario of scenarios) {
  const perCallMs: number[] = [];
  let perCall = { realpath: 0, lstat: 0, parse: 0, allocBytes: 0 };
  for (let iteration = 0; iteration < WARMUP + iterations; iteration++) {
    Object.assign(counts, { realpath: 0, lstat: 0, parse: 0, allocBytes: 0 });
    const started = performance.now();
    for (let index = 0; index < calls; index++) await scenario.run(index);
    const elapsed = performance.now() - started;
    if (iteration < WARMUP) continue;
    perCallMs.push(elapsed / calls);
    perCall = {
      realpath: counts.realpath / calls, lstat: counts.lstat / calls, parse: counts.parse / calls, allocBytes: counts.allocBytes / calls,
    };
  }
  results[scenario.name] = {
    perCallMs: { median: Number(quantile(perCallMs, 0.5).toFixed(4)), p90: Number(quantile(perCallMs, 0.9).toFixed(4)) },
    perCall,
  };
}

JSON.parse = parse;
Buffer.alloc = alloc;
rmSync(scratch, { recursive: true, force: true });

const report = { bench: "host-check-cache", platform: process.platform, iterations, warmup: WARMUP, calls, results };
if (json) console.log(JSON.stringify(report, null, 2));
else {
  for (const [name, result] of Object.entries(results)) {
    const { perCallMs, perCall } = result as { perCallMs: { median: number; p90: number }; perCall: Record<string, number> };
    console.log(`${name}: ${perCallMs.median} ms/call (p90 ${perCallMs.p90}); per call ${JSON.stringify(perCall)}`);
  }
}
