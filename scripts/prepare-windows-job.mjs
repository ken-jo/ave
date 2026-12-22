// Prepare the native helpers and hold fixture for tests.
import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildWindowsJob } from "./build-windows-job.mjs";
import { buildWindowsPathKind } from "./build-windows-path-kind.mjs";
import { assertWindowsJobArtifactDigests, verifyWindowsJobReceipt, windowsJobSourceFiles } from "./lib/windows-job-build.mjs";
import { assertWindowsPathKindArtifactDigests, verifyWindowsPathKindReceipt, windowsPathKindPath } from "./lib/windows-path-kind-build.mjs";

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BUILD_COMMAND = "bun run build:windows-job";
const PATH_KIND_BUILD_COMMAND = "bun run build:windows-path-kind --fixture";

export function windowsJobLauncherPath(arch = process.arch, policyReaderFixture = false) {
  return path.join("resources", "windows-job", arch, policyReaderFixture ? "ave-job-policy-reader-test.exe" : "ave-job.exe");
}

export function windowsJobSources(root) {
  return windowsJobSourceFiles(root).map(file => path.join(file));
}

export function windowsJobLauncherState(root, { platform = process.platform, arch = process.arch, policyReaderFixture = false } = {}) {
  const launcher = windowsJobLauncherPath(arch, policyReaderFixture);
  if (platform !== "win32") return { state: "skip", launcher };
  if (!existsSync(path.join(root, launcher))) return { state: "missing", launcher };
  const built = statSync(path.join(root, launcher)).mtimeMs;
  const newer = windowsJobSources(root).find((source) => statSync(path.join(root, source)).mtimeMs > built);
  return newer ? { state: "stale", launcher, newer } : { state: "fresh", launcher };
}

export function prepareWindowsJob({
  root = PROJECT_ROOT,
  platform = process.platform,
  arch = process.arch,
  env = {},
  buildJob = buildWindowsJob,
  buildPathKind = buildWindowsPathKind,
  log = (line) => console.log(line),
} = {}) {
  const job = windowsJobLauncherState(root, { platform, arch });
  if (job.state === "skip") return job;
  if (env.AVE_WINDOWS_TEST_PLAN !== undefined) {
    assertWindowsJobArtifactDigests(root, arch, {
      jobSha256: env.AVE_WINDOWS_JOB_SHA256,
      receiptSha256: env.AVE_WINDOWS_JOB_RECEIPT_SHA256,
    });
    verifyWindowsJobReceipt(root, arch, { uploadedFixtures: true });
    log(`[windows-job] verified producing build: ${job.launcher}`);
  } else {
    const prepareLauncher = (artifact, policyReaderFixture) => {
      if (artifact.state === "fresh") {
        log(`[windows-job] up to date: ${artifact.launcher}`);
        return;
      }
      const reason = artifact.state === "stale" ? `older than ${artifact.newer}` : "missing";
      log(`[windows-job] building ${artifact.launcher} (${reason})`);
      try {
        buildJob({ root, arch, policyReaderFixture });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`Windows job launcher ${artifact.launcher} build failed: ${message}. To build manually, run: ${BUILD_COMMAND}`, { cause: error });
      }
      if (windowsJobLauncherState(root, { platform, arch, policyReaderFixture }).state !== "fresh") {
        throw new Error(`${BUILD_COMMAND} did not produce an up-to-date ${artifact.launcher}`);
      }
    };
    prepareLauncher(job, false);
    prepareLauncher(windowsJobLauncherState(root, { platform, arch, policyReaderFixture: true }), true);
  }

  const launcher = windowsPathKindPath(arch);
  if (env.AVE_WINDOWS_TEST_PLAN !== undefined) {
    assertWindowsPathKindArtifactDigests(root, arch, {
      binarySha256: env.AVE_WINDOWS_PATH_KIND_SHA256,
      receiptSha256: env.AVE_WINDOWS_PATH_KIND_RECEIPT_SHA256,
      holdFixtureSha256: env.AVE_WINDOWS_PATH_KIND_HOLD_FIXTURE_SHA256,
    });
    verifyWindowsPathKindReceipt(root, arch);
    log(`[windows-path-kind] verified producing build: ${launcher}`);
    return job;
  }
  log(`[windows-path-kind] building ${launcher} (fresh build)`);
  try {
    buildPathKind({ root, arch, fixture: true });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Windows path helper ${launcher} build failed: ${message}. To build manually, run: ${PATH_KIND_BUILD_COMMAND}`, { cause: error });
  }
  return job;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    prepareWindowsJob({ env: process.env });
  } catch (err) {
    console.error(`[windows-job] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
