// Artifacts come from the same workflow run and contain the prebuilt helpers
// from this checkout. The path helper and job launcher must match the producing
// build's job outputs before they are moved into place. Normalize times for the
// local stale-build check.
import { appendFileSync, mkdirSync, readdirSync, renameSync, statSync, utimesSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  assertWindowsPathKindArtifactDigests, verifyWindowsPathKindReceipt, windowsArgvEchoFixturePath,
  windowsGitArchPath, windowsJobRootProbeFixturePath, windowsJobRootProbePath, windowsMxcKernelObjectsProbePath,
  windowsNativeTestFixturePath,
  windowsNotificationCleanupFixturePath, windowsNotificationCleanupPath, windowsOwnerClaimFixturePath,
  windowsPathFactsPath, windowsOwnerClaimPath, windowsOwnerFlowProbeFixturePath, windowsPathKindHoldFixturePath,
  windowsPathKindPath, windowsPathKindReceiptPath,
  windowsUninstallDialogObserverFixturePath, windowsUninstallDialogProbeFixturePath,
} from "../../scripts/lib/windows-path-kind-build.mjs";
import { windowsJobLauncherPath } from "../../scripts/prepare-windows-job.mjs";
import { assertWindowsJobArtifactDigests, verifyWindowsJobReceipt } from "../../scripts/lib/windows-job-build.mjs";
import { windowsJobBuildReceiptPath } from "../../scripts/lib/windows-job-package.mjs";

const { RUNNER_TEMP: temp, GITHUB_ENV: env } = process.env;
if (!temp || !env) throw new Error("Windows artifact restore requires runner paths");
const launcher = windowsJobLauncherPath();
const policyReaderFixture = windowsJobLauncherPath(process.arch, true);
const helpers = [
  launcher,
  windowsJobBuildReceiptPath(),
  join(dirname(launcher), "ave-job-query-failure.exe"),
  policyReaderFixture,
  windowsPathKindPath(process.arch),
  windowsPathKindReceiptPath(process.arch),
  windowsPathKindHoldFixturePath(process.arch),
  windowsOwnerClaimPath(process.arch),
  windowsPathFactsPath(process.arch),
  windowsGitArchPath(process.arch),
  windowsNotificationCleanupPath(process.arch),
  windowsNotificationCleanupFixturePath(process.arch),
  windowsOwnerClaimFixturePath(process.arch),
  windowsUninstallDialogObserverFixturePath(process.arch),
  windowsOwnerFlowProbeFixturePath(process.arch),
  windowsUninstallDialogProbeFixturePath(process.arch),
  windowsNativeTestFixturePath(process.arch),
  windowsArgvEchoFixturePath(process.arch),
  windowsMxcKernelObjectsProbePath(process.arch),
  windowsJobRootProbePath(process.arch),
  windowsJobRootProbeFixturePath(process.arch),
];
assertWindowsPathKindArtifactDigests(".windows-native-inputs", process.arch, {
  binarySha256: process.env.AVE_WINDOWS_PATH_KIND_SHA256,
  receiptSha256: process.env.AVE_WINDOWS_PATH_KIND_RECEIPT_SHA256,
  gitArch: true,
  holdFixtureSha256: process.env.AVE_WINDOWS_PATH_KIND_HOLD_FIXTURE_SHA256,
});
assertWindowsJobArtifactDigests(".windows-native-inputs", process.arch, {
  jobSha256: process.env.AVE_WINDOWS_JOB_SHA256,
  receiptSha256: process.env.AVE_WINDOWS_JOB_RECEIPT_SHA256,
});
verifyWindowsJobReceipt(process.cwd(), process.arch, { launcher: resolve(".windows-native-inputs", launcher), uploadedFixtures: true });
for (const file of helpers) {
  const source = join(".windows-native-inputs", file);
  const stat = statSync(source);
  if (!stat.isFile() || stat.size === 0) throw new Error(`Invalid native helper artifact: ${file}`);
  mkdirSync(dirname(file), { recursive: true });
  // Replacing files breaks hardlinks to the package-manager archive cache.
  renameSync(source, file);
}
verifyWindowsPathKindReceipt(process.cwd(), process.arch, { gitArch: true, uninstallDialogFixtures: true, fixture: true });
verifyWindowsJobReceipt(process.cwd(), process.arch, { uploadedFixtures: true });
const now = new Date();
utimesSync(launcher, now, now);
utimesSync(policyReaderFixture, now, now);
const mirror = join(temp, "python-release-mirror");
if (!readdirSync(mirror, { withFileTypes: true, recursive: true }).some(file => file.isFile() && file.name.endsWith(".tar.gz"))) {
  throw new Error("Managed interpreter archive is missing");
}
appendFileSync(env, `AVE_PYTHON_DOWNLOAD_MIRROR=${pathToFileURL(mirror).href}\n`);
