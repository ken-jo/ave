#!/usr/bin/env node
// esbuild main-process bundler. Replaces the per-file tsc emit so the
// runtime dependency tree (`ai`, `@ai-sdk/*`, `zod`, `ajv`, `undici`,
// `adm-zip`, `proper-lockfile`) inlines into a split ESM graph. Externals
// stay outside the bundle because they either ship native bindings, are
// provided by Electron at runtime, must share a singleton across plugins, or
// need real node_modules paths at runtime.
import { build, context } from "esbuild";
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { dirname, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  MAIN_BUNDLE_BUDGETS,
  accountWorstPlatformPinBanner,
  analyzeMainBundleMetafile,
  mainBundlePlatformPinBanner,
  worstMainBundlePlatformPinBannerBytes,
  assertMainBundleBudget,
  createMainBundleManifest,
  formatMainBundleBudget,
  formatMainBundleSummary,
} from "./lib/main-bundle-budget.mjs";
import { assertHeadlessBundleBoundary, HEADLESS_CHILD_ENTRY_POINTS } from "./lib/headless-bundle-boundary.mjs";
import { MAIN_ENTRY_POINTS } from "./lib/main-entry-points.mjs";
import { assertCliBundleBoundary } from "./lib/cli-bundle-boundary.mjs";
import { readBuildSourceIdentity } from "./lib/build-source-identity.mjs";
import { MAIN_BUNDLE_EXTERNALS } from "./lib/main-bundle-externals.mjs";
import { mxcVerificationBuild, mxcVerificationEntries } from "./lib/mxc-verification-build.mjs";
import { MXC_DEV_HOLDER_PINS_FILE, mxcDevHolderBuild, writeMxcDevHolderPins } from "./lib/mxc-dev-holder-build.mjs";
import { buildSkillScripts } from "./build-skill-scripts.mjs";
import { windowsPathKindCompiler } from "./lib/windows-path-kind-build.mjs";
import { buildWindowsPathKind } from "./build-windows-path-kind.mjs";
import { buildPosixSessionCore } from "./lib/build-posix-session-core.mjs";
import {
  WINDOWS_OWNER_CLAIM_BUNDLE_PIN, WINDOWS_PATH_KIND_BUNDLE_PIN, WINDOWS_PATH_FACTS_BUNDLE_PIN,
  windowsOwnerClaimBundlePinDeclaration, windowsPathKindBundlePinDeclaration, windowsPathFactsBundlePinDeclaration,
} from "./lib/windows-path-kind-package.mjs";
import { pinWindowsJob, WINDOWS_JOB_BUNDLE_PIN, windowsJobBundlePinDeclaration } from "./lib/windows-job-package.mjs";
import { buildMacosDirOps } from "./build-macos-dir-ops.mjs";
import { MACOS_DIR_OPS_BUNDLE_PIN, macosDirOpsBundlePinDeclaration } from "./lib/macos-dir-ops-package.mjs";
import { buildMacosHolderSweep } from "./build-macos-holder-sweep.mjs";
import { MACOS_HOLDER_SWEEP_BUNDLE_PIN, macosHolderSweepBundlePinDeclaration } from "./lib/macos-holder-sweep-package.mjs";
import { assertBundledDocumentInputs, assertPackagedDocumentInputs } from "./lib/document-consumer-guard.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "..");
const outdir = resolve(repoRoot, "dist", "src", "main");
const outfile = resolve(outdir, "main.js");
const chunksDir = resolve(outdir, "chunks");
const manifestPath = resolve(outdir, "bundle-manifest.json");
const watchMode = process.argv.includes("--watch");
// The common switch reuses the existing Windows build and pin.
const buildSessionCore = process.env.AVE_BUILD_SESSION_CORE === "1";
function buildWindowsQueryCore() {
  if (process.platform !== "win32" || (!buildSessionCore && process.env.AVE_BUILD_WINDOWS_CORE !== "1")) return null;
  const target = resolve(repoRoot, "build-evidence/windows-core", process.arch);
  const { cargo, rustc, target: triple } = windowsPathKindCompiler(repoRoot, process.arch);
  execFileSync(cargo, ["build", "--locked", "--release", "--manifest-path", "native/ave-core/Cargo.toml",
    "--target", triple, "--target-dir", target], {
    cwd: repoRoot, windowsHide: true, stdio: "inherit",
    env: { ...process.env, RUSTC: rustc },
  });
  const binary = resolve(target, triple, "release/ave-core.exe");
  return { relativePath: relative(repoRoot, binary), sha256: createHash("sha256").update(readFileSync(binary)).digest("hex") };
}
const windowsQueryCore = buildWindowsQueryCore();
const sessionCore = buildSessionCore ? windowsQueryCore ?? buildPosixSessionCore(repoRoot) : null;
const pathKind = process.platform === "win32" ? buildWindowsPathKind({ root: repoRoot }) : null;
const pathKindSha256 = pathKind?.imageSha256 ?? null;
const pathFactsSha256 = pathKind?.pathFactsImageSha256 ?? null;
const ownerClaimSha256 = pathKind?.ownerClaimImageSha256 ?? null;
const windowsJob = process.platform === "win32" ? pinWindowsJob(repoRoot) : null;
const jobSha256 = windowsJob?.sha256 ?? null;
// The macOS holder label sweep helper: its signing-stable image digest is compiled in, as the Windows path helper's is.
const holderSweepSha256 = process.platform === "darwin" ? buildMacosHolderSweep({ root: repoRoot, ifStale: true }).imageSha256 : null;
const dirOpsSha256 = buildMacosDirOps({ root: repoRoot, ifStale: true })?.imageSha256 ?? null;
// Every platform pin the main bundle can carry: the one list both the banner each output starts with and the
// worst-host budget accounting are built from, so a pin cannot reach the banner without being counted.
const MAIN_BUNDLE_PLATFORM_PINS = Object.freeze([
  { platform: "win32", sha256: pathKindSha256, declaration: windowsPathKindBundlePinDeclaration },
  { platform: "win32", sha256: ownerClaimSha256, declaration: windowsOwnerClaimBundlePinDeclaration },
  { platform: "win32", sha256: pathFactsSha256, declaration: windowsPathFactsBundlePinDeclaration },
  { platform: "win32", sha256: jobSha256, declaration: windowsJobBundlePinDeclaration },
  { platform: "darwin", sha256: holderSweepSha256, declaration: macosHolderSweepBundlePinDeclaration },
  { platform: "darwin", sha256: dirOpsSha256, declaration: macosDirOpsBundlePinDeclaration },
]);
const platformPinBanner = mainBundlePlatformPinBanner(MAIN_BUNDLE_PLATFORM_PINS);
await buildSkillScripts();
if (!mxcVerificationBuild()) rmSync(resolve(outdir, "mxc-packaged-probe.js"), { force: true });
const devHolder = mxcDevHolderBuild() && process.platform === "win32";
rmSync(resolve(outdir, MXC_DEV_HOLDER_PINS_FILE), { force: true });
const writeDevHolderPins = (metafile) => {
  if (!devHolder) return;
  const launcherPins = JSON.parse(readFileSync(resolve(repoRoot, "src", "permissions", "mxc-launcher-pins.json"), "utf8"));
  const written = writeMxcDevHolderPins({ repoRoot, outdir, metafile, arch: process.arch, jobSha256, launcherPins });
  if (!written) process.stderr.write("[esbuild-main] development holder pins skipped: Electron runtime or job helper is missing\n");
};

const buildOptions = {
  // esbuild uses the caller's cwd for the module-label comments it emits. Pin
  // it to this repository so the byte-budget is independent of invocation cwd.
  absWorkingDir: repoRoot,
  entryPoints: {
    ...Object.fromEntries(Object.entries(MAIN_ENTRY_POINTS).map(([name, path]) => [name, resolve(repoRoot, path)])),
    ...mxcVerificationEntries(repoRoot),
  },
  outdir,
  entryNames: "[name]",
  chunkNames: "chunks/[name]-[hash]",
  bundle: true,
  format: "esm",
  splitting: true,
  metafile: true,
  // A worktree may link node_modules to another checkout. Keep the logical
  // import path so generated wrapper labels stay independent of that target.
  preserveSymlinks: true,
  platform: "node",
  target: ["node22"],
  define: {
    __AVE_WINDOWS_QUERY_CORE__: JSON.stringify(windowsQueryCore),
    __AVE_SESSION_CORE__: JSON.stringify(sessionCore),
    __AVE_WINDOWS_PATH_KIND_SHA256__: pathKindSha256 === null ? "null" : WINDOWS_PATH_KIND_BUNDLE_PIN,
    __AVE_WINDOWS_PATH_FACTS_SHA256__: pathFactsSha256 === null ? "null" : WINDOWS_PATH_FACTS_BUNDLE_PIN,
    __AVE_WINDOWS_OWNER_CLAIM_SHA256__: ownerClaimSha256 === null ? "null" : WINDOWS_OWNER_CLAIM_BUNDLE_PIN,
    __AVE_WINDOWS_JOB_SHA256__: jobSha256 === null ? "null" : WINDOWS_JOB_BUNDLE_PIN,
    __AVE_MACOS_DIR_OPS_SHA256__: dirOpsSha256 === null ? "null" : MACOS_DIR_OPS_BUNDLE_PIN,
    __AVE_MACOS_HOLDER_SWEEP_SHA256__: holderSweepSha256 === null ? "null" : MACOS_HOLDER_SWEEP_BUNDLE_PIN,
    __AVE_MXC_DEV_HOLDER__: devHolder ? "true" : "false",
  },
  charset: "utf8",
  legalComments: "none",
  // Keep function/class names stable for runtime diagnostics while allowing
  // esbuild to shorten private local bindings as well as fold equivalent
  // syntax. Export/property names remain unchanged. The main bundle budget
  // measures shipped bytes, so this is a production-safe optimization rather
  // than a budget increase.
  minifySyntax: true,
  minifyWhitespace: true,
  minifyIdentifiers: true,
  keepNames: true,
  external: MAIN_BUNDLE_EXTERNALS,
  logLevel: "info",
  // Inlined CommonJS modules reference CJS-only `require` directly; the ESM
  // bundle doesn't define it, so we shim it from `import.meta.url`. We
  // intentionally do NOT declare `__dirname` / `__filename` here — esbuild
  // hoists `var __dirname = ...` from inlined CJS modules to the bundle's
  // top-level scope, which collides with `const __dirname = ...` from this
  // banner and produces `SyntaxError: Identifier '__dirname' has already
  // been declared` at load time. The inlined CJS modules compute their own
  // `__dirname` / `__filename` locally, so a banner shim is not needed.
  banner: {
    js:
      platformPinBanner +
      `import { createRequire as __aveCreateRequire } from "node:module";\n` +
      `const require = __aveCreateRequire(import.meta.url);\n`,
  },
};

// In one-shot mode, force a clean build by removing the stale output first.
// In watch mode, esbuild atomically overwrites the output — pre-deleting
// would only force the dev launcher to wait an extra round trip for the
// initial build (and momentarily breaks fs.watch on the output).
if (!watchMode) {
  rmSync(outfile, { force: true });
  rmSync(chunksDir, { recursive: true, force: true });
  rmSync(manifestPath, { force: true });
}

if (watchMode) {
  const ctx = await context({ ...buildOptions, plugins: [{ name: "mxc-dev-holder-pins", setup(build) {
    build.onEnd((result) => { if (result.errors.length === 0 && result.metafile) writeDevHolderPins(result.metafile); });
  } }] });
  await ctx.watch();
  process.stdout.write(`[esbuild-main] watching -> ${outfile}\n`);
} else {
  assertPackagedDocumentInputs(JSON.parse(readFileSync(resolve(repoRoot, "package.json"), "utf8")), repoRoot);
  const sourceBeforeBuild = readBuildSourceIdentity(repoRoot);
  const result = await build({ ...buildOptions, write: pathKindSha256 === null });
  assertBundledDocumentInputs(Object.keys(result.metafile.inputs), repoRoot);

  if (result.errors.length > 0) {
    process.stderr.write(`[esbuild-main] failed with ${result.errors.length} errors\n`);
    process.exit(1);
  }

  if (result.warnings.length > 0) {
    for (const warning of result.warnings) {
      process.stderr.write(`[esbuild-main] warning: ${warning.text}\n`);
    }
    if (process.env.AVE_ALLOW_ESBUILD_WARN !== "1") {
      process.stderr.write(
        `[esbuild-main] ${result.warnings.length} warning(s); set AVE_ALLOW_ESBUILD_WARN=1 to bypass\n`,
      );
      process.exit(1);
    }
  }

  // Hash the producer's output buffers before publishing them to the staging tree.
  const bundleSha256 = result.outputFiles && Object.fromEntries(result.outputFiles.map(({ path, contents }) => [
    relative(outdir, path).split(sep).join("/"), createHash("sha256").update(contents).digest("hex"),
  ]));
  for (const { path, contents } of result.outputFiles ?? []) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, contents);
  }

  assertCliBundleBoundary(result.metafile);
  const headlessManifest = assertHeadlessBundleBoundary(result.metafile, "src/headless.ts", Object.values(HEADLESS_CHILD_ENTRY_POINTS));
  headlessManifest.source = readBuildSourceIdentity(repoRoot);
  if (JSON.stringify(sourceBeforeBuild) !== JSON.stringify(headlessManifest.source)) {
    throw new Error("Build source identity changed while the main bundle was emitted");
  }
  headlessManifest.outputs = Object.fromEntries(headlessManifest.files.map(({ path, bytes }) => [path, {
    bytes,
    sha256: createHash("sha256").update(readFileSync(resolve(outdir, path))).digest("hex"),
  }]));
  writeFileSync(resolve(outdir, "headless-manifest.json"), `${JSON.stringify(headlessManifest, null, 2)}\n`, "utf8");

  const bundleMeasurement = accountWorstPlatformPinBanner(analyzeMainBundleMetafile(result.metafile, {
    entryPoint: resolve(repoRoot, "src", "main.ts"),
    requiredAsyncEntryPoint: resolve(repoRoot, "src", "desktop-boot.ts"),
  }), {
    emittedPinBannerBytes: Buffer.byteLength(platformPinBanner),
    worstPinBannerBytes: worstMainBundlePlatformPinBannerBytes(MAIN_BUNDLE_PLATFORM_PINS),
  });
  // CI shows the measurement on the job summary, also when a ceiling is exceeded.
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      formatMainBundleSummary(bundleMeasurement, MAIN_BUNDLE_BUDGETS),
      "utf8",
    );
  }
  assertMainBundleBudget(bundleMeasurement, MAIN_BUNDLE_BUDGETS);
  const bundleManifest = createMainBundleManifest(result.metafile, {
    outdir,
    absWorkingDir: repoRoot,
  });
  bundleManifest.mxcVerificationBuild = mxcVerificationBuild();
  bundleManifest.mxcDevHolder = devHolder;
  writeDevHolderPins(result.metafile);
  writeFileSync(manifestPath, `${JSON.stringify(bundleManifest, null, 2)}\n`, "utf8");
  const receipt = process.env.AVE_WINDOWS_PATH_KIND_BUNDLE_RECEIPT;
  if (receipt && pathKindSha256 !== null) {
    writeFileSync(receipt, JSON.stringify({
      arch: process.arch, imageSha256: pathKindSha256, ownerClaimImageSha256: ownerClaimSha256, pathFactsImageSha256: pathFactsSha256,
      jobSha256, jobSourceSha256: windowsJob.sourceSha256, bundleSha256,
    }), { flag: "wx", mode: 0o600 });
  }
  process.stdout.write(`${formatMainBundleBudget(bundleMeasurement)}\n`);

  process.stdout.write(`[esbuild-main] OK -> ${outfile}\n`);
}
