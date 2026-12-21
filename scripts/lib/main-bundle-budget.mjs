import { isAbsolute, normalize, posix, relative, resolve } from "node:path";
import { HEADLESS_CHILD_ENTRY_POINTS } from "./headless-bundle-boundary.mjs";

const LEGACY_SINGLE_MAIN_BUNDLE_BYTES = 10_828_547;
// Root-level main-process outputs are executable entrypoints. Keep this list
// explicit so package-footprint validation does not accidentally permit an
// arbitrary extra root JavaScript file in app.asar.
export const MAIN_BUNDLE_ROOT_FILES = Object.freeze([
  "app-entry.js",
  "main.js",
  "headless.js",
  "ave-cli.js",
  ...Object.keys(HEADLESS_CHILD_ENTRY_POINTS).map((name) => `${name}.js`),
  "subscription-grok-tool-policy-hook.js",
  "subscription-tool-mcp-server.js",
  // Confined plugin child entry — its OWN root entrypoint because a different
  // process executes it (`spawnConfinedPluginChild` runs it directly; a module
  // buried inside main.js has no path to be run from). See build-main-esbuild.
  "plugin-child-main.js",
  "preview-document-child-main.js",
  "memory-map-child.js",
  "transcript-index-worker.js",
  "memory-map-worker.js",
  "windows-boot-path-facts-worker.js",
  // Per-capture tile composition child (browser-capture-stitch-process.ts).
  "browser-capture-stitch-child.js",
  // Confined browser code-mode AST sandbox child (browser-code-sandbox-process.ts).
  "browser-code-sandbox-child.js",
  // Resident worker thread for verified-shell repository evidence (git-repository-inspection-client.ts).
  "git-repository-inspection-worker.js",
  // Windows installation DACL proof worker (windows-installation-proof-client.ts).
  "windows-installation-proof-worker.js",
  "mxc-extension-supervisor.js",
  "mxc-shell-supervisor.js",
  "mxc-packaged-probe.js",
]);

const MAIN_BUNDLE_CHUNK_PATH = /^chunks\/[a-zA-Z0-9_-]+\.js$/;

export function isMainBundleRootScriptPath(path) {
  return typeof path === "string"
    && !path.includes("/")
    && !path.includes("\\")
    && path.toLowerCase().endsWith(".js");
}

export function findUnexpectedMainBundleRootScripts(paths, manifestPaths) {
  const manifestPathSet = new Set(manifestPaths);
  return paths
    .filter(isMainBundleRootScriptPath)
    .filter((path) => !manifestPathSet.has(path));
}

export function isSafeMainBundleManifestPath(path) {
  return typeof path === "string" && (
    MAIN_BUNDLE_ROOT_FILES.includes(path) || MAIN_BUNDLE_CHUNK_PATH.test(path)
  );
}

/**
 * Tripwires, not a ratchet. `entryBytes` and `initialBytes` are what the user pays for at
 * launch; `totalBytes` bounds every emitted main output, lazy chunks included. They sit far
 * above the measurement on purpose so that ordinary feature growth never moves them; they
 * fire on a bundling mistake (a boot split undone, a dependency inlined twice), not on a
 * feature. The structural boot-boundary checks in `assertMainBundleBudget` are the
 * contract and stay exact. Do not record measurements here: the build prints them, and CI
 * writes them with each ceiling's headroom to the job summary.
 *
 * Total is derived from the entry and initial budgets plus a fixed lazy allowance.
 * The 10_300_000-byte allowance sets a 20_000_000-byte tripwire; it is additive budget
 * headroom, not a separate cap on measured lazy bytes.
 * Initial already includes entry: this formula reserves an extra entry budget for
 * deferred and child-process outputs. Measurements still count every output once.
 * See docs/development/main-process-bundle.md for the accounting contract.
 */
export const MAIN_BUNDLE_BUDGETS = createMainBundleBudgets({
  entryBytes: 1_700_000,
  initialBytes: 8_000_000,
  // Owner ruling 2026-11-25: total tripwire 20 MB (was 14.25 MB), headroom for the MXC conversion.
  lazyAllowanceBytes: 10_300_000,
});

export function createMainBundleBudgets({ entryBytes, initialBytes, lazyAllowanceBytes }) {
  const inputs = { entryBytes, initialBytes, lazyAllowanceBytes };
  for (const [key, value] of Object.entries(inputs)) {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new Error(`budget ${key} is not a positive integer`);
    }
  }
  const totalBytes = entryBytes + initialBytes + lazyAllowanceBytes;
  if (!Number.isSafeInteger(totalBytes)) {
    throw new Error("budget totalBytes is not a positive integer");
  }
  return Object.freeze({ ...inputs, totalBytes });
}

const MAIN_BUNDLE_BUDGET_KEYS = Object.freeze(["entryBytes", "initialBytes", "totalBytes"]);
const MAIN_BUNDLE_BUDGET_SOURCE = "scripts/lib/main-bundle-budget.mjs";

function normalizedPath(path) {
  return normalize(path).replaceAll("\\", "/");
}

function resolveOutputImport(outputPath, importPath, outputKeys) {
  const normalizedImportPath = normalizedPath(importPath);
  const normalizedOutputPath = normalizedPath(outputPath);
  const candidates = [normalizedImportPath];
  if (!isAbsolute(normalizedImportPath)) {
    candidates.push(posix.join(posix.dirname(normalizedOutputPath), normalizedImportPath));
  }
  for (const candidate of candidates) {
    if (outputKeys.has(candidate)) return candidate;
  }
  return null;
}

function outputForEntryPoint(outputs, entryPoint) {
  const normalizedEntryPoint = normalizedPath(entryPoint);
  return [...outputs.entries()].find(([, output]) => {
    if (typeof output.entryPoint !== "string") return false;
    const candidate = normalizedPath(output.entryPoint);
    return candidate === normalizedEntryPoint
      || (!isAbsolute(candidate) && normalizedEntryPoint.endsWith(`/${candidate}`));
  });
}

function outputContainsInput(output, inputPath) {
  const normalizedInputPath = normalizedPath(inputPath);
  return Object.keys(output?.inputs ?? {}).some((path) => {
    const candidate = normalizedPath(path);
    return candidate === normalizedInputPath
      || (!isAbsolute(candidate) && normalizedInputPath.endsWith(`/${candidate}`));
  });
}

export function analyzeMainBundleMetafile(metafile, { entryPoint, requiredAsyncEntryPoint }) {
  if (!metafile || typeof metafile !== "object" || !metafile.outputs) {
    throw new Error("main bundle metafile is missing outputs");
  }

  const outputs = new Map(
    Object.entries(metafile.outputs).map(([path, value]) => [normalizedPath(path), value]),
  );
  const entry = outputForEntryPoint(outputs, entryPoint);
  if (!entry) throw new Error(`main bundle entry output not found for ${entryPoint}`);
  const requiredAsyncEntry = outputForEntryPoint(outputs, requiredAsyncEntryPoint);
  if (!requiredAsyncEntry) {
    throw new Error(`required async entry output not found for ${requiredAsyncEntryPoint}`);
  }

  const outputKeys = new Set(outputs.keys());
  const initial = new Set();
  const pending = [entry[0]];
  let hasRequiredAsyncBoundary = false;
  while (pending.length > 0) {
    const outputPath = pending.pop();
    if (!outputPath || initial.has(outputPath)) continue;
    initial.add(outputPath);
    const output = outputs.get(outputPath);
    for (const imported of output?.imports ?? []) {
      if (imported.external === true) continue;
      const dependency = resolveOutputImport(outputPath, imported.path, outputKeys);
      if (!dependency && (imported.kind === "dynamic-import" || imported.kind === "import-statement")) {
        throw new Error(
          `main bundle import '${imported.path}' from '${outputPath}' has no emitted output`,
        );
      }
      if (dependency === requiredAsyncEntry[0] && imported.kind === "dynamic-import") {
        hasRequiredAsyncBoundary = true;
      }
      if (imported.kind !== "import-statement") continue;
      pending.push(dependency);
    }
  }

  const entryBytes = entry[1].bytes;
  const initialBytes = [...initial]
    .reduce((sum, outputPath) => sum + outputs.get(outputPath).bytes, 0);
  const totalBytes = [...outputs.values()].reduce((sum, output) => sum + output.bytes, 0);
  return {
    entryBytes,
    initialBytes,
    totalBytes,
    asyncBytes: totalBytes - initialBytes,
    initialFiles: initial.size,
    totalFiles: outputs.size,
    hasRequiredAsyncBoundary,
    requiredAsyncEntryIsInitial: initial.has(requiredAsyncEntry[0])
      || [...initial].some((outputPath) => (
        outputContainsInput(outputs.get(outputPath), requiredAsyncEntryPoint)
      )),
    legacyInitialReduction: 1 - (initialBytes / LEGACY_SINGLE_MAIN_BUNDLE_BYTES),
  };
}

const PIN_SHA256 = /^[a-f0-9]{64}$/u;
const SAMPLE_PIN_SHA256 = "0".repeat(64);

/**
 * The banner every emitted main output starts with: one declaration line per platform pin this host built (`sha256`
 * not null). `pins` is the build's single list of `{ platform, sha256, declaration }`.
 */
export function mainBundlePlatformPinBanner(pins) {
  // A pin compiled directly into its consumer is already counted in the output bytes.
  return pins.filter((pin) => !pin.inline && pin.sha256 !== null).map((pin) => {
    if (typeof pin.sha256 !== "string" || !PIN_SHA256.test(pin.sha256)) {
      throw new Error(`platform pin for ${pin.platform} is not a SHA-256`);
    }
    return `${pin.declaration(pin.sha256)}\n`;
  }).join("");
}

/** The longest banner any build host emits from the same list: per platform, the sum of its pins' declaration lines. */
export function worstMainBundlePlatformPinBannerBytes(pins) {
  const byPlatform = new Map();
  for (const pin of pins) {
    if (pin.inline) continue;
    const line = Buffer.byteLength(`${pin.declaration(SAMPLE_PIN_SHA256)}\n`);
    byPlatform.set(pin.platform, (byPlatform.get(pin.platform) ?? 0) + line);
  }
  if (byPlatform.size === 0) throw new Error("no main bundle platform pins");
  return Math.max(...byPlatform.values());
}

/**
 * Every emitted main output starts with the build host's platform pin banner (build-main-esbuild.mjs): the Windows
 * path helper's digest on Windows, the macOS holder helper's on macOS, none on Linux. The line repeats in each file,
 * so one commit measures about 25 KB apart across build hosts, and a pass on a Linux runner would not protect the
 * Windows and macOS builds that ship. Every host therefore reports the worst host: the banner this host emitted is
 * swapped, per output file, for the longest banner any host emits. The raw host measurement stays in `host`.
 * The pins' define also keeps or drops a few dozen bytes of platform-gated helper code; that residual is not
 * modelled here (docs/development/main-process-bundle.md).
 */
export function accountWorstPlatformPinBanner(measurement, { emittedPinBannerBytes, worstPinBannerBytes }) {
  for (const [key, value] of Object.entries({ emittedPinBannerBytes, worstPinBannerBytes })) {
    if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${key} is not a non-negative integer`);
  }
  if (emittedPinBannerBytes > worstPinBannerBytes) {
    throw new Error(`emitted pin banner ${emittedPinBannerBytes} exceeds the worst platform pin banner ${worstPinBannerBytes}`);
  }
  const perFile = worstPinBannerBytes - emittedPinBannerBytes;
  const entryBytes = measurement.entryBytes + perFile;
  const initialBytes = measurement.initialBytes + (perFile * measurement.initialFiles);
  const totalBytes = measurement.totalBytes + (perFile * measurement.totalFiles);
  return {
    ...measurement,
    entryBytes,
    initialBytes,
    totalBytes,
    asyncBytes: totalBytes - initialBytes,
    legacyInitialReduction: 1 - (initialBytes / LEGACY_SINGLE_MAIN_BUNDLE_BYTES),
    host: {
      entryBytes: measurement.entryBytes,
      initialBytes: measurement.initialBytes,
      totalBytes: measurement.totalBytes,
      pinBannerBytesPerFile: emittedPinBannerBytes,
    },
    worstPinBannerBytesPerFile: worstPinBannerBytes,
  };
}

export function assertMainBundleBudget(measurement, budgets) {
  const failures = [];
  if (!measurement.hasRequiredAsyncBoundary) {
    failures.push("required boot entry has no async bundle boundary");
  }
  if (measurement.requiredAsyncEntryIsInitial) {
    failures.push("required boot entry remains statically reachable from main");
  }
  let exceeded = false;
  for (const key of MAIN_BUNDLE_BUDGET_KEYS) {
    if (!Number.isSafeInteger(budgets?.[key]) || budgets[key] <= 0) {
      failures.push(`budget ${key} is not a positive integer`);
    } else if (!Number.isFinite(measurement[key]) || measurement[key] < 0) {
      failures.push(`${key} is not a non-negative finite number`);
    } else if (measurement[key] > budgets[key]) {
      failures.push(`${key} ${measurement[key]} exceeds ${budgets[key]}`);
      if (key === "totalBytes") {
        failures.push(
          `emitted output shares: entry=${measurement.entryBytes}, `
            + `initial shared=${measurement.initialBytes - measurement.entryBytes}, `
            + `lazy/other=${measurement.totalBytes - measurement.initialBytes}`,
        );
      }
      exceeded = true;
    }
  }
  if (exceeded) {
    failures.push(
      "these ceilings are tripwires far above normal growth: first look for a module that "
        + "belongs behind a dynamic import (startup code) or a dependency bundled twice; "
        + `if the growth is intended, raise the ceiling in ${MAIN_BUNDLE_BUDGET_SOURCE} `
        + "with the owner's approval; keep content under its owning cap and never move files just to evade it",
    );
  }
  if (failures.length > 0) {
    throw new Error(`main bundle budget failed:\n${failures.map((failure) => `- ${failure}`).join("\n")}`);
  }
}

/**
 * The job-summary table CI shows for every main build: measurement, ceiling and headroom
 * per ceiling, plus the lazy (async) share that has no ceiling of its own.
 */
export function formatMainBundleSummary(measurement, budgets) {
  const bytes = (value) => (Number.isFinite(value) ? value.toLocaleString("en-US") : "invalid");
  const rows = MAIN_BUNDLE_BUDGET_KEYS.map((key) => {
    const ceiling = budgets?.[key];
    const headroom = Number.isSafeInteger(ceiling) && ceiling > 0
      ? `${((1 - (measurement[key] / ceiling)) * 100).toFixed(1)}%`
      : "invalid";
    return `| ${key.replace(/Bytes$/, "")} | ${bytes(measurement[key])} | ${bytes(ceiling)} | ${headroom} |`;
  });
  return [
    "### Main bundle budget",
    "",
    "| Part | Measured bytes | Ceiling | Headroom |",
    "|---|---:|---:|---:|",
    ...rows,
    `| async (lazy) | ${bytes(measurement.asyncBytes)} | — | — |`,
    "",
    ...(measurement.host ? [
      `Measured as the worst build host: each output's ${bytes(measurement.host.pinBannerBytesPerFile)}-byte platform pin banner is counted as ${bytes(measurement.worstPinBannerBytesPerFile)} bytes. `
        + `This host emitted entry ${bytes(measurement.host.entryBytes)}, initial ${bytes(measurement.host.initialBytes)}, total ${bytes(measurement.host.totalBytes)}.`,
      "",
    ] : []),
    ...(Number.isSafeInteger(budgets?.lazyAllowanceBytes) ? [
      `Total ceiling = entry budget (${bytes(budgets.entryBytes)}) + initial budget (${bytes(budgets.initialBytes)}) + lazy allowance (${bytes(budgets.lazyAllowanceBytes)}).`,
      "Initial includes entry; the extra entry budget and lazy allowance reserve headroom for non-initial outputs.",
      "",
    ] : []),
  ].join("\n");
}

export function formatMainBundleBudget(measurement) {
  const reduction = (measurement.legacyInitialReduction * 100).toFixed(1);
  return [
    "[main-bundle-budget] passed",
    `entry=${measurement.entryBytes}`,
    `initial=${measurement.initialBytes}`,
    `async=${measurement.asyncBytes}`,
    `total=${measurement.totalBytes}`,
    `files=${measurement.initialFiles}/${measurement.totalFiles}`,
    `legacy-initial-reduction=${reduction}%`,
    ...(measurement.host ? [
      `host-entry=${measurement.host.entryBytes}`,
      `host-initial=${measurement.host.initialBytes}`,
      `host-total=${measurement.host.totalBytes}`,
      `pin-banner=${measurement.host.pinBannerBytesPerFile}->${measurement.worstPinBannerBytesPerFile}`,
    ] : []),
  ].join(" ");
}

export function createMainBundleManifest(metafile, { outdir, absWorkingDir = outdir }) {
  const normalizedOutdir = normalizedPath(outdir);
  const normalizedWorkingDir = normalizedPath(absWorkingDir);
  const files = Object.entries(metafile.outputs)
    .map(([path, output]) => ({
      path: normalizedPath(relative(
        normalizedOutdir,
        isAbsolute(path)
          ? normalizedPath(path)
          : normalizedPath(resolve(normalizedWorkingDir, path)),
      )),
      bytes: output.bytes,
    }))
    .filter((entry) => entry.path !== ".." && !entry.path.startsWith("../"))
    .sort((left, right) => left.path.localeCompare(right.path, "en"));
  if (!files.some((entry) => entry.path === "main.js")) {
    throw new Error("main bundle manifest does not contain main.js");
  }
  return {
    schemaVersion: 1,
    entry: "main.js",
    files,
  };
}
