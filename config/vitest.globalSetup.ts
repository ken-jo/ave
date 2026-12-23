import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { readdir, rm } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { TestProject } from "vitest/node";
import { claimRunDir, ensureRunTmpRoot, ensureTestTmpRoot, RUN_OWNER_FILE, runTmpRoot, sweepStaleRunDirs } from "../src/__tests__/support/test-run-dirs.js";
import { configuredTestTmpRoot } from "../src/__tests__/support/test-tmp-root.js";

const HERE = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// Capture before redirecting the inherited environment, including across projects.
const REAL_PROGRAM_DATA = process.platform === "win32" ? process.env.ProgramData ?? "C:\\ProgramData" : null;
const REAL_ACCOUNT_HOME = (() => {
  try {
    return userInfo().homedir;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return homedir();
  }
})();

// Validate every manifest fixture before tests and report all schema failures together.
// A missing host-owned schema fails closed.
async function validateJsonFixtures(): Promise<void> {
  const { buildManifestValidator } = await import("../src/plugins/runtime/manifest-validation.js");
  const validate = await buildManifestValidator();

  const jsonFixtures = await collectJsonFixtures(join(HERE, "src"));

  const failures: string[] = [];
  for (const file of jsonFixtures) {
    let data: unknown;
    try {
      data = JSON.parse(readFileSync(file, "utf-8"));
    } catch {
      failures.push(`${relative(HERE, file)}: not valid JSON`);
      continue;
    }
    if (!validate(data)) {
      failures.push(`${relative(HERE, file)}: ${validate.errors?.map((e) => `${e.instancePath} ${e.message}`).join(", ") ?? "unknown error"}`);
    }
  }
  if (failures.length > 0) {
    throw new Error(`[fixture-validator] ${failures.length} manifest fixture(s) fail schema:\n${failures.join("\n")}`);
  }
}

interface RunDirs {
  sandboxBase: string;
  aveHomeBase: string;
  tmpBase: string;
  pluginChildEntryPath: string;
  windowsPathFactsWorkerEntry: string | undefined;
  explicitTestTmpRoot: string | null;
  users: number;
}

// Share run directories across projects so later setup cannot replace inherited paths.
const RUN_DIRS = Symbol.for("ave.vitest.runDirs");
type RunDirsHolder = { [RUN_DIRS]?: RunDirs };

// Create test-tmp before mkdtemp; its path avoids short-name failures on Windows.
export async function setup(project: TestProject): Promise<() => Promise<void>> {
  // Stores must load after each file sets AVE_HOME; reused module graphs break isolation.
  // VM pools give each file a fresh context regardless of isolate.
  if (project.config.isolate === false && !project.config.pool.startsWith("vm")) {
    throw new Error(
      `${project.name ? `vitest project "${project.name}": ` : ""}isolate: false shares modules between test files, `
        + "so a store would keep the Ave home an earlier file resolved. Run with the default isolate: true.",
    );
  }
  const holder = globalThis as RunDirsHolder;
  const existing = holder[RUN_DIRS];
  if (existing !== undefined) {
    existing.users += 1;
    project.provide("pluginChildEntryPath", existing.pluginChildEntryPath);
    project.provide("windowsPathFactsWorkerEntry", existing.windowsPathFactsWorkerEntry);
    project.provide("realProgramData", REAL_PROGRAM_DATA);
    project.provide("realAccountHome", REAL_ACCOUNT_HOME);
    project.provide("explicitTestTmpRoot", existing.explicitTestTmpRoot);
    return () => releaseRunDirs(holder);
  }

  // An explicit root replaces both defaults; a relative or home-containing one throws rather than falling back.
  let configuredRoot: string | undefined;
  try {
    configuredRoot = configuredTestTmpRoot(REAL_ACCOUNT_HOME);
  } catch (error) {
    // Vite's module runner can fail while source-mapping a setup error's stack and print only its own TypeError.
    console.error(`[vitest setup] ${(error as Error).message}`);
    throw error;
  }
  const testTmp = configuredRoot ?? join(homedir(), ".ave", "test-tmp");
  // Explicit scratch roots retain directory, ownership and link checks without changing the account home.
  if (configuredRoot !== undefined) ensureRunTmpRoot(testTmp);
  else ensureTestTmpRoot(testTmp, (path) => mkdirSync(path, { recursive: true }));
  // Claim the run temp root first; rejected roots must leave no unowned run directories.
  // Teardown reports leaks here, and the sweep removes only directories from dead runs.
  const tmpRoot = runTmpRoot(process.platform, homedir(), configuredRoot);
  ensureRunTmpRoot(tmpRoot);
  const tmpBase = mkdtempSync(join(tmpRoot, "t-"));
  // Confined test processes need a separate private root; app startup clears the app sandbox.
  // Keep paths short for socket limits.
  const sandboxBase = mkdtempSync(join(testTmp, "sbx-"));
  // Override inherited AVE_HOME so default stores stay inside this run.
  // aveHome() rejects real-home paths outside test-tmp.
  const aveHomeBase = mkdtempSync(join(testTmp, "h-"));
  let pluginChildEntryPath: string | undefined;
  let windowsPathFactsWorkerEntry: string | undefined;
  process.env.AVE_TEST_SANDBOX_BASE = sandboxBase;
  process.env.AVE_TEST_RUN_HOME = aveHomeBase;
  process.env.AVE_HOME = aveHomeBase;
  // os.tmpdir() reads TMPDIR on POSIX and TEMP, then TMP, on Windows.
  for (const name of TMP_ENV) process.env[name] = tmpBase;
  if (process.platform === "win32") {
    const localAppData = join(tmpBase, "local-app-data");
    const appData = join(tmpBase, "app-data");
    mkdirSync(join(localAppData, "Temp"), { recursive: true });
    mkdirSync(appData, { recursive: true });
    process.env.LOCALAPPDATA = localAppData;
    process.env.APPDATA = appData;
    const programData = join(tmpBase, "program-data");
    mkdirSync(join(programData, "Ave"), { recursive: true });
    for (const name of ["ProgramData", "PROGRAMDATA", "ALLUSERSPROFILE"]) process.env[name] = programData;
  }
  try {
    // Owner records keep live runs out of another run's sweep.
    claimRunDir(sandboxBase);
    claimRunDir(aveHomeBase);
    claimRunDir(tmpBase);
    // Global setup must resolve the same isolation guard as workers.
    const seam = await import("../src/shared/ave-home-test-guard.js");
    if (!seam.AVE_HOME_ISOLATION_GUARD_ACTIVE) {
      throw new Error(
        "the Ave home isolation guard is not in place: config/vitest.analysis.config.ts must resolve "
          + "src/shared/ave-home-test-guard.ts to src/__tests__/support/ave-home-isolation-guard.ts",
      );
    }
    if (process.platform === "win32") {
      // Windows sandbox HOMEs live under the container runtime root. It is proved, and its HOME parent created, once here; each test file takes both as they stand.
      // The host is spelled out: the default one reads the Ave home through the workers' guard, which has no worker here.
      const { establishMxcSandboxHomesParent } = await import("../src/permissions/mxc-runtime-root.js");
      const { WINDOWS_RUNTIME_HOST } = await import("../src/permissions/mxc-runtime-root-windows.js");
      const { configureHostResources } = await import("../src/main/host-resources.js");
      configureHostResources({ resourcePath: join(HERE, "resources"), isPackaged: false });
      try {
        const root = dirname(establishMxcSandboxHomesParent({
          platform: "win32", cacheHome: join(sandboxBase, "mxc-cache"), uid: undefined, pid: process.pid, aveHome: aveHomeBase,
          processExists: () => true, processStart: () => null, windows: WINDOWS_RUNTIME_HOST,
        }));
        // Workers take only the directory proved here, by its identity.
        const proved = lstatSync(root, { bigint: true });
        process.env.AVE_TEST_MXC_RUNTIME_ROOT = JSON.stringify([root, String(proved.dev), String(proved.ino)]);
      } catch (error) {
        // Without the native path helper nothing is proved here; a test that needs a sandbox HOME then reports it itself.
        console.warn(`[vitest setup] container runtime root not established: ${(error as Error).message}`);
      }
    }
    // Load app modules only after AVE_HOME is set; sweep dead runs and preserve live ones.
    // With an explicit root both roots are one directory; sweep it once.
    const sweeps = [];
    for (const root of new Set([testTmp, tmpRoot])) sweeps.push(await sweepStaleRunDirs(root, removeRunDir));
    const swept = { stranded: sweeps.flatMap((s) => s.stranded), leftAside: sweeps.flatMap((s) => s.leftAside) };
    for (const aside of swept.stranded) {
      console.warn(`[vitest setup] left ${aside} in place: it changed between being judged abandoned and being taken aside`);
    }
    for (const aside of swept.leftAside) {
      console.warn(`[vitest setup] left ${aside} in place: renamed aside for removal, but not removed; look at it, or a later run removes it once its owner is shown gone`);
    }
    await validateJsonFixtures();
    pluginChildEntryPath = await buildRunPluginChildEntry();
    if (process.platform === "win32") windowsPathFactsWorkerEntry = await buildWindowsPathFactsWorker(dirname(pluginChildEntryPath));
  } catch (error) {
    // Failed setup gets no teardown; these unused directories can be removed directly.
    await rm(sandboxBase, { recursive: true, force: true });
    await rm(aveHomeBase, { recursive: true, force: true });
    await rm(tmpBase, { recursive: true, force: true });
    if (pluginChildEntryPath !== undefined) await rm(dirname(pluginChildEntryPath), { recursive: true, force: true });
    throw error;
  }
  project.provide("pluginChildEntryPath", pluginChildEntryPath);
  project.provide("windowsPathFactsWorkerEntry", windowsPathFactsWorkerEntry);
  project.provide("realProgramData", REAL_PROGRAM_DATA);
  project.provide("realAccountHome", REAL_ACCOUNT_HOME);
  // Workers trust only this validated root; re-reading AVE_TEST_TMP_ROOT there would let a test widen the guard.
  project.provide("explicitTestTmpRoot", configuredRoot ?? null);
  holder[RUN_DIRS] = { sandboxBase, aveHomeBase, tmpBase, pluginChildEntryPath, windowsPathFactsWorkerEntry, explicitTestTmpRoot: configuredRoot ?? null, users: 1 };
  return () => releaseRunDirs(holder);
}

async function releaseRunDirs(holder: RunDirsHolder): Promise<void> {
  const dirs = holder[RUN_DIRS];
  if (dirs === undefined) return;
  dirs.users -= 1;
  if (dirs.users > 0) return;
  delete holder[RUN_DIRS];
  await removeRunDir(dirs.sandboxBase);
  await removeRunDir(dirs.aveHomeBase);
  const leaked = leftInTmpBase(dirs.tmpBase);
  if (leaked !== "") {
    console.warn(`[vitest teardown] tests left these in the temp directory without removing them (removed now; fix the test that makes them): ${leaked}`);
  }
  await removeRunDir(dirs.tmpBase);
  await rm(dirname(dirs.pluginChildEntryPath), { recursive: true, force: true });
}

// Unlink junctions before recursive removal so cleanup cannot delete their targets.
// Restore owner access without following links; load app modules only after AVE_HOME is set.
async function removeRunDir(path: string): Promise<void> {
  const { removeLinksUnder } = await import("../src/__tests__/support/tmp-dir-teardown.js");
  const { removeOwnedPluginTree, restoreOwnerAccess } = await import("../src/plugins/installed-entry-fs.js");
  try {
    removeLinksUnder(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" && !existsSync(path)) return;
    if (code !== "ENOENT" && code !== "EACCES" && code !== "EPERM") throw error;
    // Restore owner access without following links, then retry the walk.
    await restoreOwnerAccess(path, "ordinary");
    removeLinksUnder(path);
  }
  await removeOwnedPluginTree(path, "ordinary");
}

const TMP_ENV = ["TMPDIR", "TEMP", "TMP"] as const;

// Fold mkdtemp suffixes into one entry per leaking test.
function leftInTmpBase(tmpBase: string): string {
  const counts = new Map<string, number>();
  for (const name of readdirSync(tmpBase)) {
    if (name === RUN_OWNER_FILE || (process.platform === "win32" && ["program-data", "local-app-data", "app-data"].includes(name))) continue;
    const key = name.replace(/^(.*[-_.])[A-Za-z0-9]{6}$/, "$1*");
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, count]) => (count > 1 ? `${key} x${count}` : key))
    .join(", ");
}

// Source checkouts need a bundled plugin child entry with the shipped build boundary.
// Use a per-run repository cache directory so externals resolve without concurrent rewrites.
async function buildRunPluginChildEntry(): Promise<string> {
  const { buildChildEntry, childBundleDir } = await import("../src/plugins/isolation/__tests__/child-entry-bundle.js");
  const cacheName = "plugin-child-runtime";
  const cacheRoot = childBundleDir(cacheName);
  mkdirSync(cacheRoot, { recursive: true });
  const runDir = mkdtempSync(join(cacheRoot, "run-"));
  try {
    return await buildChildEntry(join(cacheName, basename(runDir)));
  } catch (error) {
    await rm(runDir, { recursive: true, force: true });
    throw error;
  }
}

/** The app's path-facts worker, built beside the plugin child entry and removed with it. */
async function buildWindowsPathFactsWorker(outdir: string): Promise<string> {
  const { buildMainBoundaryBundle } = await import("../src/plugins/isolation/__tests__/child-entry-bundle.js");
  const name = "windows-boot-path-facts-worker";
  await buildMainBoundaryBundle({ entryPoints: { [name]: join(HERE, "src/main", `${name}-main.ts`) }, outdir, splitting: false });
  return join(outdir, `${name}.mjs`);
}

async function collectJsonFixtures(root: string): Promise<string[]> {
  const results: string[] = [];
  async function walk(dir: string): Promise<void> {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true, encoding: "utf8" });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (
        entry.isFile()
        && entry.name.endsWith(".json")
        && dir.includes("__tests__")
        && (
          entry.name.startsWith("manifest")
          || entry.name.startsWith("plugin")
          || entry.name.endsWith("-fixture.json")
        )
      ) {
        results.push(full);
      }
    }
  }
  await walk(root);
  return results;
}
