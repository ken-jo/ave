// Select PR-skippable CI jobs from the diff and suite plan. Unresolved diffs
// and non-PR events run every job that docs-impact/platform selection enables.
import { appendFileSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { matchesSchedulingPlan } from "./lib/ci-scheduling.mjs";
import { pathToFileURL } from "node:url";
import { pullRequestChangedPaths } from "./plan-vitest-tiers.mjs";
import { BENCHMARK_DIRECTORY, readPlanFile } from "./run-ci-suite.mjs";

const GLOBAL_JOB_INFRASTRUCTURE = [
  ".github/",
  "package.json",
  "bun.lock",
  "patches/",
  "scripts/plan-ci-jobs.mjs",
  "scripts/run-ci-suite.mjs",
];

const ARM64_PATH_KIND_TRIGGERS = [
  "src/main/windows-paths/",
  "src/shared/windows-paths/",
  "native/",
  "rust-toolchain.toml",
  "scripts/build-windows-path-kind",
  "scripts/test-windows-path-kind",
  "scripts/build-windows-job",
];
const ARM64_PATH_KIND_NAME = /path-kind|windows-job/iu;

const PAYLOAD_PACKAGING_TRIGGERS = [
  "resources/licenses/mxc/",
  "src/permissions/mxc-launcher-pins.json",
  "scripts/fetch-mxc",
  "scripts/check-mxc",
  "scripts/update-mxc",
];
const PAYLOAD_PACKAGING_NAME = /mxc-launcher-pins|check-mxc|fetch-mxc/iu;

const DESKTOP_BOOT_TRIGGERS = [
  "src/app-entry.ts",
  "src/main.ts",
  "src/main/",
  "src/desktop-boot.ts",
  "src/boot.ts",
  "src/boot/",
];

const NSIS_SMOKE_TRIGGERS = [
  ...ARM64_PATH_KIND_TRIGGERS,
  ...PAYLOAD_PACKAGING_TRIGGERS,
  "build/",
  "resources/",
  ...DESKTOP_BOOT_TRIGGERS,
  "src/lib/logger",
  "src/shared/ave-home",
  "src/shared/windows-boot-path-facts",
  "scripts/build-",
  "scripts/check-package-",
  "scripts/electron-",
  "scripts/lib/packaged-",
  "scripts/lib/windows-job-package.mjs",
  "scripts/lib/electron-launch-options.mjs",
  "scripts/lib/assert-windows-nsis-install-acl.ps1",
  "scripts/lib/windows-uninstall-dialog-tools.mjs",
  "scripts/smoke-windows-nsis-installer.mjs",
  "scripts/fetch-uv.mjs",
  "scripts/uv-targets.mjs",
  "webpack.config.cjs",
  "tsconfig",
];

const SCRIPT_TEST_TRIGGERS = [
  "scripts/",
  "test/scripts/",
  "config/",
  "native/",
  "rust-toolchain.toml",
  "CHANGELOG.md",
];

const DEV_BOOT_TRIGGERS = [
  ...DESKTOP_BOOT_TRIGGERS,
  "native/ave-core/",
  "src/core-protocol/",
  "src/preload/",
  "src/shared/",
  "src/ipc/",
  "src/data/",
  "src/permissions/",
  "src/sandbox/",
  "src/plugins/",
  "resources/",
  "scripts/",
  "webpack.config.cjs",
];

const BACKGROUND_UI_TRIGGERS = [
  "src/ui/",
  "src/components/",
  "src/contract/",
  "src/main/",
  "src/preload/",
  "src/ipc/",
  "src/boot/",
  "src/permissions/",
  "src/tools/",
  "src/shared/test-ids.ts",
  "src/shared/permissions-events.ts",
  "test/e2e/",
  "webpack.config.cjs",
];

// The Windows native-capture UI job (Windows.Graphics.Capture on a hosted runner): the capture fixture and helper, the
// browser UI specs and fixtures, and the browser UI source they exercise. Pull requests run it only on these paths, never
// through the fail-closed fallbacks; nightly and manual runs always run it, and pushes never do. Its selection also runs
// windows-native-preparation, whose verified helpers it restores, including for renderer-only browser UI changes.
const WINDOWS_NATIVE_CAPTURE_UI_TRIGGERS = [
  "test/e2e/ui/native-window-capture",
  "test/e2e/ui/browser-ui-",
  "native/windows-window-capture/",
  "scripts/build-windows-window-capture",
  "rust-toolchain.toml",
  "src/main/browser/",
  "src/main/side-browser-webview.ts",
  "src/shared/side-browser",
  "src/shared/browser-",
  "src/ui/renderer/components/Browser",
  "src/ui/renderer/preview/",
];

/** Selection for the Windows native-capture UI job; see {@link WINDOWS_NATIVE_CAPTURE_UI_TRIGGERS}. */
export function windowsNativeCaptureUiSelected({ eventName, changedPaths }) {
  if (eventName === "schedule" || eventName === "workflow_dispatch") return true;
  return eventName === "pull_request" && Array.isArray(changedPaths)
    && changedPaths.some(path => startsWithAny(path, WINDOWS_NATIVE_CAPTURE_UI_TRIGGERS));
}

const LINUX_X64_TRIGGERS = [
  "src/permissions/",
  "src/sandbox/",
  "src/plugins/isolation/",
  "src/shared/",
  "src/tools/",
  "src/observation/",
  "src/boot/",
  "native/",
  "scripts/",
];
const LINUX_X64_NAME = /mxc|sandbox|confinement|container-platform/iu;

const startsWithAny = (path, prefixes) => prefixes.some(prefix => path === prefix || path.startsWith(prefix));

function decodePlan(plan) {
  try {
    return readPlanFile(JSON.stringify(plan));
  } catch {
    return null;
  }
}

/**
 * Compute boolean selection flags for PR-skippable CI jobs.
 * Non-PR events, unresolved diffs, untraced affected plans and integration-base PRs
 * run every enabled job. A full suite plan still selects Windows jobs by path.
 */
export function planCiJobs({ eventName, baseRef, plan, changedPaths, platformChecks, windowsTierTests }) {
  const preparation = platformChecks || windowsTierTests;
  const allEnabled = (reason) => ({
    windows_arm64_path_kind: platformChecks,
    windows_payload_packaging: preparation,
    windows_nsis_smoke: true,
    windows_script_tests: preparation,
    windows_dev_boot: preparation,
    background_ui: true,
    linux_confinement_x64: platformChecks,
    packaged_smoke_linux: true,
    reason,
  });

  if (eventName !== "pull_request") return allEnabled(`${eventName} runs all enabled jobs`);
  if (baseRef?.startsWith("integration/")) return allEnabled("integration-base pull request runs all enabled jobs");
  if (!Array.isArray(changedPaths) || changedPaths.length === 0) return allEnabled("the diff is unresolved");

  const decoded = decodePlan(plan);
  if (decoded === null) return allEnabled("the suite plan is unreadable");
  const full = decoded.mode === "full";
  const testOnlyChanges = decoded.testOnlyChanges;
  if (!full && testOnlyChanges === undefined && decoded.tracedEvent !== "pull_request") return allEnabled("the affected plan is best-effort");

  if (decoded.schedulingOnly) {
    if (!matchesSchedulingPlan(decoded, changedPaths, baseRef)) return allEnabled("the scheduling plan does not match the diff");
    return {
      windows_arm64_path_kind: false, windows_payload_packaging: false, windows_nsis_smoke: false,
      windows_script_tests: false, windows_dev_boot: false, background_ui: false,
      linux_confinement_x64: false, packaged_smoke_linux: false, reason: decoded.reason,
    };
  }
  const globalInfra = changedPaths.find(path => startsWithAny(path, GLOBAL_JOB_INFRASTRUCTURE));
  if (globalInfra) return allEnabled(`${globalInfra} affects all CI jobs`);

  // No job builds or starts a benchmark; the script tests still run for one.
  const jobPaths = changedPaths.filter(path => !path.startsWith(BENCHMARK_DIRECTORY));
  const anyMatch = (prefixes, regex, paths = jobPaths) => paths.some(path =>
    startsWithAny(path, prefixes) || regex?.test(path) === true);
  const changedPathSet = new Set(changedPaths);
  const diffIsTestOnly = testOnlyChanges?.length === changedPathSet.size
    && testOnlyChanges.every(({ path }) => changedPathSet.has(path));

  // A suite plan is full when the tests a change reaches are unknown or too many. The Windows jobs
  // below build, package and start the app, and the changed paths alone say whether they apply.
  const windowsJobs = {
    windows_arm64_path_kind: platformChecks && anyMatch(ARM64_PATH_KIND_TRIGGERS, ARM64_PATH_KIND_NAME),
    windows_payload_packaging: preparation && anyMatch(PAYLOAD_PACKAGING_TRIGGERS, PAYLOAD_PACKAGING_NAME),
    windows_nsis_smoke: anyMatch(NSIS_SMOKE_TRIGGERS),
    windows_script_tests: preparation && anyMatch(SCRIPT_TEST_TRIGGERS, undefined, changedPaths),
    windows_dev_boot: preparation && anyMatch(DEV_BOOT_TRIGGERS),
  };
  if (full) return { ...allEnabled("the full plan runs all enabled jobs, Windows jobs by changed path"), ...windowsJobs };

  return {
    ...windowsJobs,
    background_ui: anyMatch(BACKGROUND_UI_TRIGGERS),
    linux_confinement_x64: platformChecks && anyMatch(LINUX_X64_TRIGGERS, LINUX_X64_NAME),
    packaged_smoke_linux: !diffIsTestOnly,
    reason: `path-filtered pull request (${changedPaths.length} changed file(s))`,
  };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const [planFile] = process.argv.slice(2);
  const eventName = process.env.GITHUB_EVENT_NAME;
  if (!planFile || !eventName) throw new Error("Usage: GITHUB_EVENT_NAME=<event> node scripts/plan-ci-jobs.mjs <ci-plan.json>");
  const plan = readPlanFile(readFileSync(planFile, "utf8"), process.cwd());
  const platformChecks = process.env.AVE_CI_PLATFORM_CHECKS === "true";
  const windowsTierTests = process.env.AVE_CI_WINDOWS_TIER_TESTS === "true";
  const changedPaths = eventName === "pull_request" ? pullRequestChangedPaths() : [];
  const selection = {
    ...planCiJobs({
      eventName,
      baseRef: process.env.GITHUB_BASE_REF,
      plan,
      changedPaths,
      platformChecks,
      windowsTierTests,
    }),
    windows_native_capture_ui: windowsNativeCaptureUiSelected({ eventName, changedPaths }),
  };
  const { reason, ...flags } = selection;
  const lines = Object.entries(flags).map(([key, value]) => `${key}=${String(value)}`);
  console.log(`[ci-jobs] ${lines.join(" ")}: ${reason}`);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${lines.join("\n")}\n`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `\n### CI job selection\n\n${lines.map(line => `- ${line}`).join("\n")}\n\n${reason}.\n`);
  }
}
