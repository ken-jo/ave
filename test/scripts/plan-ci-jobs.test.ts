import { describe, expect, it } from "vitest";
import { TEST_ONLY_REASON } from "../../scripts/lib/ci-test-only-selection.mjs";
import { planCiJobs, windowsNativeCaptureUiSelected } from "../../scripts/plan-ci-jobs.mjs";

const UNRELATED_TEST = "src/engine/__tests__/auto-compact.test.ts";
const affected = (tests: string[] = [UNRELATED_TEST], tracedEvent: unknown = "pull_request") => ({
  mode: "affected",
  reason: "traced",
  tests,
  tracedEvent,
});
const full = { mode: "full", reason: "full", tests: [] };

const pr = (
  changedPaths: string[] | null,
  options: { plan?: unknown; platformChecks?: boolean; windowsTierTests?: boolean; baseRef?: string } = {},
) => planCiJobs({
  eventName: "pull_request",
  baseRef: options.baseRef ?? "main",
  plan: options.plan ?? affected(),
  changedPaths,
  platformChecks: options.platformChecks ?? true,
  windowsTierTests: options.windowsTierTests ?? false,
});

describe("CI job path selection", () => {
  it("runs all enabled jobs on non-PR events", () => {
    for (const eventName of ["push", "schedule", "workflow_dispatch"]) {
      expect(planCiJobs({
        eventName,
        plan: affected(),
        changedPaths: ["src/engine/auto-compact.ts"],
        platformChecks: true,
        windowsTierTests: true,
      })).toMatchObject({
        windows_arm64_path_kind: true,
        windows_payload_packaging: true,
        windows_nsis_smoke: true,
        windows_script_tests: true,
        windows_dev_boot: true,
        background_ui: true,
        linux_confinement_x64: true,
        packaged_smoke_linux: true,
      });
    }
  });

  it("fails closed on unresolved diffs, best-effort plans, integration bases, and global infra", () => {
    const allTrue = {
      windows_arm64_path_kind: true,
      windows_payload_packaging: true,
      windows_nsis_smoke: true,
      windows_script_tests: true,
      windows_dev_boot: true,
      background_ui: true,
      linux_confinement_x64: true,
      packaged_smoke_linux: true,
    };
    expect(pr(null)).toMatchObject(allTrue);
    expect(pr([])).toMatchObject(allTrue);
    expect(pr(["package.json", "src/engine/auto-compact.ts"], { plan: full })).toMatchObject(allTrue);
    expect(pr(["src/engine/auto-compact.ts"], { plan: affected([UNRELATED_TEST], null) })).toMatchObject(allTrue);
    expect(pr(["src/engine/auto-compact.ts"], { baseRef: "integration/core" })).toMatchObject(allTrue);
    for (const path of [".github/workflows/ci.yml", "package.json", "bun.lock", "scripts/plan-ci-jobs.mjs"]) {
      expect(pr([path]), path).toMatchObject(allTrue);
    }
  });

  it("selects the Windows jobs of a full plan by changed path and keeps the others", () => {
    const others = { background_ui: true, linux_confinement_x64: true, packaged_smoke_linux: true };
    expect(pr(["src/engine/auto-compact.ts"], { plan: full })).toMatchObject({
      windows_arm64_path_kind: false,
      windows_payload_packaging: false,
      windows_nsis_smoke: false,
      windows_script_tests: false,
      windows_dev_boot: false,
      ...others,
    });
    for (const path of ["src/app-entry.ts", "src/main.ts", "src/desktop-boot.ts", "src/boot.ts", "src/boot/dev-flags.ts", "src/main/cli-entry.ts"]) {
      expect(pr([path], { plan: full }), path).toMatchObject({
        windows_nsis_smoke: true,
        windows_dev_boot: true,
        windows_script_tests: false,
        ...others,
      });
      expect(pr([path]), path).toMatchObject({ windows_nsis_smoke: true, windows_dev_boot: true });
    }
  });

  it("checks the Windows core for changes to either side of its protocol", () => {
    for (const path of ["native/ave-core/src/policy.rs", "src/core-protocol/core-session.ts", "src/permissions/decision-pipeline.ts", "scripts/lib/windows-policy-check.ts"]) {
      expect(pr([path]).windows_dev_boot, path).toBe(true);
    }
  });

  it("skips unaffected optional jobs on an isolated engine PR", () => {
    expect(pr(["src/engine/auto-compact.ts"])).toMatchObject({
      windows_arm64_path_kind: false,
      windows_payload_packaging: false,
      windows_nsis_smoke: false,
      windows_script_tests: false,
      windows_dev_boot: false,
      background_ui: false,
      linux_confinement_x64: false,
      packaged_smoke_linux: true,
    });
  });

  it("skips the package only for a verified test-only PR plan", () => {
    const plan = {
      ...affected(),
      reason: TEST_ONLY_REASON,
      testOnlyFiles: [UNRELATED_TEST],
      testOnlyChanges: [{ path: UNRELATED_TEST, status: "M", oldMode: "100644", newMode: "100644" }],
    };
    expect(pr([UNRELATED_TEST], { plan }).packaged_smoke_linux).toBe(false);
    expect(pr([UNRELATED_TEST, "scripts/build-installers.mjs"], { plan }).packaged_smoke_linux).toBe(true);
    expect(pr(["scripts/build-installers.mjs"], { plan }).packaged_smoke_linux).toBe(true);
    expect(pr([UNRELATED_TEST], {
      plan: {
        ...plan,
        testOnlyFiles: [],
        testOnlyChanges: [{ path: UNRELATED_TEST, status: "D", oldMode: "100644", newMode: "000000" }],
      },
    }).packaged_smoke_linux).toBe(false);
    expect(pr([UNRELATED_TEST], { plan: { ...plan, testOnlyChanges: [] } }).packaged_smoke_linux).toBe(true);
    expect(pr(["src/ui/renderer/components/Composer.tsx"], { platformChecks: false }).packaged_smoke_linux).toBe(true);
    expect(pr(["scripts/build-installers.mjs"]).packaged_smoke_linux).toBe(true);
  });

  it("selects only the affected jobs for targeted PR changes", () => {
    expect(pr(["native/windows-path-kind/src/main.rs"])).toMatchObject({
      windows_arm64_path_kind: true,
      windows_payload_packaging: false,
      windows_script_tests: true,
      windows_dev_boot: false,
      background_ui: false,
      linux_confinement_x64: true,
    });
    expect(pr(["src/permissions/mxc-launcher-pins.json"])).toMatchObject({
      windows_arm64_path_kind: false,
      windows_payload_packaging: true,
      windows_script_tests: false,
      windows_dev_boot: true,
      background_ui: true,
      linux_confinement_x64: true,
    });
    expect(pr(["src/ui/renderer/components/Composer.tsx"], { platformChecks: false })).toMatchObject({
      windows_arm64_path_kind: false,
      windows_payload_packaging: false,
      windows_script_tests: false,
      windows_dev_boot: false,
      background_ui: true,
      linux_confinement_x64: false,
    });
    expect(pr(["src/contract/app-contract.ts"])).toMatchObject({
      windows_arm64_path_kind: false,
      windows_payload_packaging: false,
      windows_script_tests: false,
      windows_dev_boot: false,
      background_ui: true,
      linux_confinement_x64: false,
    });
    expect(pr(["src/shared/container-platform.ts"])).toMatchObject({
      windows_arm64_path_kind: false,
      windows_payload_packaging: false,
      windows_script_tests: false,
      windows_dev_boot: true,
      background_ui: false,
      linux_confinement_x64: true,
    });
    expect(pr(["scripts/perf/bench-mxc-start.ts"])).toMatchObject({
      windows_arm64_path_kind: false,
      windows_payload_packaging: false,
      windows_nsis_smoke: false,
      windows_script_tests: true,
      windows_dev_boot: false,
      background_ui: false,
      linux_confinement_x64: false,
    });
    expect(pr(["test/scripts/plan-windows-tests.test.ts"])).toMatchObject({
      windows_arm64_path_kind: false,
      windows_payload_packaging: false,
      windows_script_tests: true,
      windows_dev_boot: false,
      background_ui: false,
      linux_confinement_x64: false,
    });
  });

  it("runs the permission specs of the background UI job for the code they guard", () => {
    for (const path of ["src/permissions/permission-manager.ts", "src/permissions/egress-ask.ts",
      "src/tools/invocation-authorization.ts", "src/tools/pipeline/turn-denials.ts"]) {
      expect(pr([path]).background_ui, path).toBe(true);
    }
    expect(pr(["src/engine/auto-compact.ts"]).background_ui).toBe(false);
  });

  it("selects the hosted installer smoke for packaging and native changes without Windows preparation", () => {
    for (const path of [
      "build/installer.nsh",
      "scripts/build-installers.mjs",
      "scripts/electron-after-pack.cjs",
      "scripts/lib/windows-uninstall-dialog-tools.mjs",
      "scripts/smoke-windows-nsis-installer.mjs",
      "native/windows-path-kind/src/main.rs",
      "resources/licenses/mxc/LICENSE",
    ]) {
      expect(pr([path], { platformChecks: false }), path).toMatchObject({
        windows_nsis_smoke: true,
        windows_payload_packaging: false,
      });
    }
  });

  it("checks both the path helper transport and its shared protocol across architectures", () => {
    for (const path of ["src/main/windows-paths/path-facts-job.ts", "src/shared/windows-paths/protocol.ts"]) {
      expect(pr([path]), path).toMatchObject({ windows_arm64_path_kind: true, windows_nsis_smoke: true });
      expect(pr([path], { platformChecks: false }), path).toMatchObject({
        windows_arm64_path_kind: false,
        windows_nsis_smoke: true,
      });
    }
  });

  it("selects the hosted installer smoke for the packaged desktop startup path", () => {
    for (const path of [
      "src/app-entry.ts",
      "src/main.ts",
      "src/main/startup-dependencies.ts",
      "src/desktop-boot.ts",
      "src/boot.ts",
      "src/boot/desktop-host-runtime.ts",
      "src/lib/logger.ts",
      "src/shared/ave-home.ts",
      "src/shared/windows-boot-path-facts.ts",
    ]) {
      expect(pr([path], { platformChecks: false }).windows_nsis_smoke, path).toBe(true);
    }
  });

  it("never enables preparation-dependent jobs when preparation is disabled", () => {
    expect(pr(["src/permissions/mxc-launcher-pins.json", "scripts/check-mxc-pins.mjs"], {
      platformChecks: false,
      windowsTierTests: false,
    })).toMatchObject({
      windows_arm64_path_kind: false,
      windows_payload_packaging: false,
      windows_script_tests: false,
      windows_dev_boot: false,
      linux_confinement_x64: false,
    });
  });

  it("runs the Windows native-capture UI job nightly, on dispatch and on its paths only, never on pushes or other pull requests", () => {
    const select = (eventName: string, changedPaths: string[] | null) => windowsNativeCaptureUiSelected({ eventName, changedPaths });
    for (const eventName of ["schedule", "workflow_dispatch"]) expect(select(eventName, [])).toBe(true);
    expect(select("push", ["test/e2e/ui/browser-ui-layer.spec.ts"])).toBe(false);
    for (const path of ["test/e2e/ui/native-window-capture-win32.ts", "test/e2e/ui/browser-ui-toast.spec.ts", "native/windows-window-capture/src/main.rs",
      "scripts/build-windows-window-capture.mjs", "src/main/browser/browser-capture.ts"]) {
      expect(select("pull_request", [path]), path).toBe(true);
    }
    // The fail-closed fallbacks that run every other job (global infra, unresolved diffs) do not select it.
    for (const changedPaths of [["package.json"], [".github/workflows/ci.yml"], ["src/engine/auto-compact.ts"], [], null]) {
      expect(select("pull_request", changedPaths), String(changedPaths)).toBe(false);
    }
  });

  it("selects the native-capture UI job for renderer-only browser UI changes and leaves other renderer changes as they were", () => {
    const browser = "src/ui/renderer/components/BrowserWorkspacePanel.tsx";
    const preview = "src/ui/renderer/preview/PreviewPane.tsx";
    const unrelated = "src/ui/renderer/components/Composer.tsx";
    // Renderer-only diffs run no platform checks; the capture selection alone prepares the native helpers it restores.
    for (const path of [browser, preview]) {
      expect(windowsNativeCaptureUiSelected({ eventName: "pull_request", changedPaths: [path] }), path).toBe(true);
      expect(pr([path], { platformChecks: false }), path).toEqual(pr([unrelated], { platformChecks: false }));
    }
    expect(windowsNativeCaptureUiSelected({ eventName: "pull_request", changedPaths: [unrelated] })).toBe(false);
    expect(pr([unrelated], { platformChecks: false })).toMatchObject({
      windows_arm64_path_kind: false,
      windows_payload_packaging: false,
      windows_script_tests: false,
      windows_dev_boot: false,
      linux_confinement_x64: false,
    });
  });
});
