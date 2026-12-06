/** Explicit sandbox activation fails closed; settings-based activation may degrade. */
import { describe, expect, it } from "vitest";
import { describeShellSandboxStatus } from "../../shared/sandbox-capability-info.js";
import {
  decidePosixContainerGate,
  decideSandboxGate,
  shouldWarnHostClassifyInterlock,
} from "../steps/sandbox-gate.js";

describe.each(["darwin", "linux"] as const)("POSIX container gate on %s", (platform) => {
  const available = { state: "available" } as const;
  const shellFailed = { state: "unavailable", reason: "shell-start-failed" } as const;
  const holderFailed = { state: "unavailable", reason: "holder-start-failed" } as const;
  const missingBwrap = { state: "unavailable", reason: "tools-missing", detail: ["bwrap"] } as const;
  const probeCause = platform === "linux" ? "linux-runtime-probe-failed" : "init-failed";

  it.each([
    { caseName: "shell available", shell: available, holder: undefined, shellExplicit: false, action: "activate", causes: [] },
    { caseName: "forced shell canary failed", shell: shellFailed, holder: undefined, shellExplicit: true, action: "abort", causes: [probeCause] },
    { caseName: "shell canary failed", shell: shellFailed, holder: undefined, shellExplicit: false, action: "degrade", causes: [probeCause] },
    { caseName: "shell prerequisite missing", shell: missingBwrap, holder: undefined, shellExplicit: false, action: "degrade", causes: ["missing-bwrap"] },
    { caseName: "holder available alone", shell: undefined, holder: available, shellExplicit: false, action: "activate", causes: [] },
    { caseName: "holder unavailable alone", shell: undefined, holder: holderFailed, shellExplicit: false, action: "degrade", causes: [probeCause] },
    { caseName: "only the shell available", shell: available, holder: holderFailed, shellExplicit: false, action: "activate", causes: [] },
    { caseName: "only the holder available", shell: shellFailed, holder: available, shellExplicit: false, action: "activate", causes: [] },
    { caseName: "forced shell unavailable with holder available", shell: shellFailed, holder: available, shellExplicit: true, action: "abort", causes: [probeCause] },
    { caseName: "both unavailable", shell: shellFailed, holder: holderFailed, shellExplicit: false, action: "degrade", causes: [probeCause] },
    { caseName: "both unavailable with forced shell", shell: shellFailed, holder: holderFailed, shellExplicit: true, action: "abort", causes: [probeCause] },
  ])("$caseName produces a consistent Settings state", ({ shell, holder, shellExplicit, action, causes }) => {
    const shellRequested = shell !== undefined;
    const decision = decidePosixContainerGate({
      platform, shellRequested, workerRequested: holder !== undefined, shellExplicit,
      shellProof: shell, holderProof: holder,
    });
    const reason = action === "activate" ? "deps-present"
      : causes.some(cause => cause === "linux-runtime-probe-failed") ? `${action}-linux-runtime-probe-failed`
      : action === "abort" ? "abort-explicit-cannot-activate" : "degrade-default-cannot-activate";
    expect(decision).toMatchObject({ action, causes, reason });
    expect(decision.dependencyErrors).toHaveLength(action === "activate" ? 0 : !shellExplicit && shell === shellFailed && holder === holderFailed ? 2 : 1);

    const shellReady = shell === available;
    const fallback = action === "activate" ? "active-sandbox-not-shell-contained" : "requested-sandbox-unavailable";
    const status = describeShellSandboxStatus({
      platformSupported: true, setting: shellRequested, envForced: shellExplicit, requestedAtBoot: shellRequested,
      boot: { ...decision, onSignal: shellExplicit ? "explicit-env" : "default-settings" },
      shellPlanMode: shellReady ? "os-sandbox" : "plain",
      shellPlanFallback: shellReady ? "none" : fallback,
    });
    expect(status.state).toBe(shellRequested ? shellReady ? "on" : "unavailable" : "off");
  });
});

describe("decideSandboxGate", () => {
  it("skips when neither the setting nor the env opt-in is on", () => {
    for (const platform of ["darwin", "linux", "win32"] as const) {
      expect(
        decideSandboxGate({ settingOn: false, explicitEnv: false, platform, depsOk: true }),
      ).toEqual({ action: "skip", reason: "gate-off" });
    }
  });

  it("activates when opted in (default OR explicit) and deps are present", () => {
    for (const platform of ["darwin", "linux", "win32"] as const) {
      expect(
        decideSandboxGate({ settingOn: true, explicitEnv: false, platform, depsOk: true }),
      ).toEqual({ action: "activate", reason: "deps-present" });
      expect(
        decideSandboxGate({ settingOn: false, explicitEnv: true, platform, depsOk: true }),
      ).toEqual({ action: "activate", reason: "deps-present" });
    }
  });

  it("DEGRADES (non-bricking) on the DEFAULT/settings-on path when mac/linux deps are missing", () => {
    for (const platform of ["darwin", "linux"] as const) {
      const decision = decideSandboxGate({
        settingOn: true,
        explicitEnv: false,
        platform,
        depsOk: false,
      });
      expect(decision).toEqual({
        action: "degrade",
        reason: "degrade-default-cannot-activate",
      });
    }
  });

  it("ABORTS (fail-closed) on the EXPLICIT env opt-in when mac/linux deps are missing", () => {
    for (const platform of ["darwin", "linux"] as const) {
      const decision = decideSandboxGate({
        settingOn: false,
        explicitEnv: true,
        platform,
        depsOk: false,
      });
      expect(decision).toEqual({
        action: "abort",
        reason: "abort-explicit-cannot-activate",
      });
    }
  });

  it("EXPLICIT wins over the default: env opt-in still aborts even when the setting is also on", () => {
    expect(
      decideSandboxGate({ settingOn: true, explicitEnv: true, platform: "linux", depsOk: false }),
    ).toEqual({ action: "abort", reason: "abort-explicit-cannot-activate" });
  });

  it("Windows deps-missing always DEGRADES (non-bricking) — even for the explicit env opt-in", () => {
    // Windows must reach the consent UI before sandbox setup; aborting would block first run.
    expect(
      decideSandboxGate({ settingOn: true, explicitEnv: false, platform: "win32", depsOk: false }),
    ).toEqual({ action: "degrade", reason: "degrade-windows-not-installed" });
    expect(
      decideSandboxGate({ settingOn: false, explicitEnv: true, platform: "win32", depsOk: false }),
    ).toEqual({ action: "degrade", reason: "degrade-windows-not-installed" });
  });
});

describe("shouldWarnHostClassifyInterlock", () => {
  it("fires only when the sandbox is not active", () => {
    expect(
      shouldWarnHostClassifyInterlock({ sandboxActive: false }),
    ).toBe(true);
    expect(
      shouldWarnHostClassifyInterlock({ sandboxActive: true }),
    ).toBe(false);
  });

  it("fires in the DEGRADED state (gate ON by default + sandbox could not activate)", () => {
    // A degraded sandbox must still trigger the host-classification warning.
    const decision = decideSandboxGate({
      settingOn: true,
      explicitEnv: false,
      platform: "linux",
      depsOk: false,
    });
    expect(decision.action).toBe("degrade");
    const sandboxActive = decision.action === "activate";
    expect(
      shouldWarnHostClassifyInterlock({ sandboxActive }),
    ).toBe(true);
  });
});
