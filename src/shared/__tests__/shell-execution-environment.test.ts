import { describe, expect, it } from "vitest";
import { getLocale, setLocale, t } from "../../i18n/runtime.js";
import { buildHostShellExecutionPlan, getHostShellExecutionPlanAuditProjection, HOME_PRIVACY_HELPER_UNAVAILABLE_SHELL_DENIAL } from "../../permissions/host-shell-execution-plan.js";
import { commandRouteBackendDetail, commandRouteLabel, preStartCommandRouteOf, shellExecutionEnvironmentFacts, shellExecutionEnvironmentLines, shellExecutionEnvironmentPrompt } from "../shell-execution-environment.js";

function helperUnavailablePlan() {
  return buildHostShellExecutionPlan({ platform: "win32", requestedSandbox: false,
    activeCapability: { reason: "Fixture", kind: "none", confidence: "verified", platform: "win32" }, unconfinedShellDenied: true });
}

function plan(sandbox: boolean) {
  return buildHostShellExecutionPlan({
    platform: "darwin",
    requestedSandbox: sandbox,
    activeCapability: {
      reason: "Fixture execution environment",
      kind: sandbox ? "os-sandbox" : "none",
      confidence: "verified",
      platform: "darwin",
      confines: { filesystem: sandbox, process: sandbox, network: sandbox },
    },
  });
}

function environmentPrompt(defaultPlan: ReturnType<typeof plan>, interactive: boolean, hostPlan = defaultPlan) {
  return shellExecutionEnvironmentPrompt(defaultPlan, interactive, hostPlan);
}

describe("shell execution environment", () => {
  it("displays why the Git Bash command used the host or was refused before launch", () => {
    const route = { kind: "host", reason: "git-bash-host" } as const;
    expect(commandRouteLabel(route, t)).toContain(t("commandRoute.reason.git-bash-host"));
    expect(commandRouteLabel({ ...route, authorization: "approved-once" }, t))
      .toContain(t("commandRoute.authorization.approved-once"));
    expect(commandRouteLabel({ ...route, authorization: "saved-project-rule" }, t))
      .toContain(t("commandRoute.authorization.saved-project-rule"));
    expect(commandRouteLabel(preStartCommandRouteOf(route, "denied"), t))
      .toContain(t("commandRoute.reason.denied"));
  });

  it.each([
    ["approval denial", "denied"],
    ["approval cancellation", "cancelled-before-start"],
    ["refusal before start", "container-refused"],
    ["unsupported launch", "container-refused"],
    ["launch admission failure", "container-refused"],
  ] as const)("retains the approval card route in the command block after %s", (_outcome, reason) => {
    const cardPlan = getHostShellExecutionPlanAuditProjection(buildHostShellExecutionPlan({
      platform: "win32",
      requestedSandbox: true,
      activeCapability: {
        kind: "os-sandbox", platform: "win32", confidence: "verified", reason: "Fixture",
        confines: { filesystem: true, process: true, network: true },
      },
    }));
    const blockRoute = preStartCommandRouteOf(cardPlan.route, reason);

    expect(cardPlan.route).toEqual({ kind: "contained", backend: "process-container" });
    expect(blockRoute).toEqual({ kind: "not-run", reason, selectedRoute: cardPlan.route });
    expect(commandRouteLabel(cardPlan.route, t)).toBe(t("terminalObservation.isolatedLabel"));
    expect(commandRouteBackendDetail(blockRoute, t)).toBe(t("commandRoute.backend", { backend: "process-container" }));
    expect(commandRouteLabel(blockRoute, t)).toBe(
      `${commandRouteLabel(cardPlan.route, t)} / ${t("commandRoute.not-run")} · ${t(`commandRoute.reason.${reason}`)}`,
    );
  });

  it("reports a blocked plan without inventing a selected execution route", () => {
    const blockedPlan = getHostShellExecutionPlanAuditProjection(helperUnavailablePlan());
    expect(preStartCommandRouteOf(blockedPlan.route, "denied")).toEqual({ kind: "not-run", reason: "denied" });
  });

  it("tells the model that a helper-unavailable boot denies shells until a restart", () => {
    const denied = buildHostShellExecutionPlan({ platform: "win32", requestedSandbox: false,
      activeCapability: { reason: "Fixture", kind: "none", confidence: "verified", platform: "win32" }, unconfinedShellDenied: true });
    expect(shellExecutionEnvironmentLines(denied)).toEqual([t("shellExecution.homePrivacyHelperUnavailable")]);
  });

  it.each([
    ["en", "Shell commands and hooks are off: Ave could not check its home folder privacy at startup. Restart Ave; if it persists, reinstall Ave."],
    ["ko", "시작할 때 Ave가 홈 폴더 보호를 확인하지 못해 셸 명령과 훅이 꺼져 있습니다. Ave를 다시 시작하세요. 문제가 계속되면 Ave를 다시 설치하세요."],
  ] as const)("words the helper-unavailable line in %s, and the denial reason is the English line", (locale, line) => {
    const previous = getLocale();
    setLocale(locale);
    try {
      expect(shellExecutionEnvironmentLines(helperUnavailablePlan())).toEqual([line]);
    } finally {
      setLocale(previous);
    }
    if (locale === "en") expect(HOME_PRIVACY_HELPER_UNAVAILABLE_SHELL_DENIAL.reason).toBe(line);
  });

  it("offers no host-execution request while the helper-unavailable plan blocks every shell", () => {
    const prompt = environmentPrompt(helperUnavailablePlan(), true);
    expect(prompt).toContain(t("shellExecution.homePrivacyHelperUnavailable"));
    expect(prompt).not.toContain(t("shellExecution.hostRequest"));
    expect(environmentPrompt(plan(false), true)).toContain(t("shellExecution.hostRequest"));
  });

  it.each(["en", "ko"] as const)("describes an explicit host request on the floor in %s", (locale) => {
    const previous = getLocale();
    setLocale(locale);
    try {
      const input = {
        platform: "win32", requestedSandbox: true, executionMode: "host",
        activeCapability: {
          kind: "os-sandbox", platform: "win32", confidence: "verified", reason: "Fixture",
          confines: { filesystem: true, process: false, network: true },
        },
      } as const;
      const partial = buildHostShellExecutionPlan(input);
      const partialVerified = buildHostShellExecutionPlan({ ...input, homePrivacyVerified: true });
      const uncontainedDefault = buildHostShellExecutionPlan({ ...input, executionMode: "default" });
      expect(shellExecutionEnvironmentLines(uncontainedDefault, { sessionOffered: true })[0]).toBe(t("shellExecution.shellNotContainedAsk"));
      expect(shellExecutionEnvironmentLines(uncontainedDefault, { sessionOffered: false })[0]).toBe(t("shellExecution.shellNotContainedOneTime"));
      const privacy = buildHostShellExecutionPlan({ ...input, requestedSandbox: false, unavailableSandboxRequiresAsk: true });
      const missingInput = { ...input, activeCapability: { ...input.activeCapability, kind: "none" as const } };
      const missing = buildHostShellExecutionPlan({ ...missingInput, homePrivacyVerified: true });
      const missingAndPrivacyUnverified = buildHostShellExecutionPlan({ ...missingInput, unavailableSandboxRequiresAsk: true });

      for (const hostPlan of [partial, partialVerified, privacy, missing, missingAndPrivacyUnverified]) {
        const prompt = environmentPrompt(plan(true), true, hostPlan);
        expect(prompt).toContain(t("shellExecution.hostRequestFloor"));
        expect(prompt).not.toContain(t("shellExecution.hostRequest"));
        expect(prompt.includes(t("shellExecution.hostRequestExactRule"))).toBe(hostPlan === missing || hostPlan === partialVerified);
        expect(environmentPrompt(plan(true), false, hostPlan)).not.toContain(t("shellExecution.hostRequestFloor"));
      }
    } finally {
      setLocale(previous);
    }
  });

  it("separates the host location from the temporary home and authentication boundary", () => {
    const lines = shellExecutionEnvironmentLines(plan(true));
    expect(lines).toContain(t("shellExecution.location", { platform: "darwin" }));
    expect(lines).toContain(t("shellExecution.temporaryHome"));
    expect(lines).toContain(t("shellExecution.isolatedAuthentication"));
    expect(lines).not.toContain(t("shellExecution.hostHome"));
  });

  it.each([
    ["contained", () => plan(true), "shellExecution.locationIsolated"],
    ["host", () => plan(false), "shellExecution.locationThisComputer"],
    ["explicit host", () => buildHostShellExecutionPlan({ platform: "darwin", requestedSandbox: true, executionMode: "host", activeCapability: { reason: "Fixture execution environment", kind: "os-sandbox", confidence: "verified", platform: "darwin", confines: { filesystem: true, process: true, network: true } } }), "shellExecution.locationThisComputer"],
    ["degraded", () => buildHostShellExecutionPlan({ platform: "darwin", requestedSandbox: true,
      activeCapability: { reason: "Fixture sandbox unavailable", kind: "none", confidence: "verified", platform: "darwin" } }), "shellExecution.locationThisComputer"],
  ] as const)("names the %s route's location on the card from its route, without the platform id", (_route, build, key) => {
    const routePlan = build();
    expect(routePlan.mode === "os-sandbox").toBe(key === "shellExecution.locationIsolated");
    const facts = shellExecutionEnvironmentFacts(routePlan);
    expect(facts[0]).toBe(t(key));
    expect(facts.join("\n")).not.toContain("darwin");
    expect(shellExecutionEnvironmentLines(routePlan)).toContain(t("shellExecution.location", { platform: "darwin" }));
  });

  it("describes the actual plain child even when a sandbox was requested", () => {
    const fallback = buildHostShellExecutionPlan({
      platform: "linux", requestedSandbox: true,
      activeCapability: { reason: "Fixture sandbox unavailable", kind: "none", confidence: "verified", platform: "linux" },
    });
    expect(shellExecutionEnvironmentLines(fallback)).toContain(t("shellExecution.hostHome"));
    expect(shellExecutionEnvironmentLines(fallback)).toContain(t("shellExecution.hostAuthentication"));
    expect(shellExecutionEnvironmentLines(fallback)).not.toContain(t("shellExecution.temporaryHome"));
  });

  it("warns that a requested sandbox is unavailable, and only then", () => {
    const fallback = buildHostShellExecutionPlan({
      platform: "linux", requestedSandbox: true,
      activeCapability: { reason: "Fixture sandbox unavailable", kind: "none", confidence: "verified", platform: "linux" },
    });
    expect(shellExecutionEnvironmentLines(fallback)[0]).toBe(t("shellExecution.sandboxUnavailableAsk"));
    expect(environmentPrompt(fallback, true)).toContain(t("shellExecution.sandboxUnavailableAsk"));
    expect(shellExecutionEnvironmentLines(plan(false))).not.toContain(t("shellExecution.sandboxUnavailableAsk"));
    expect(shellExecutionEnvironmentLines(plan(true))).not.toContain(t("shellExecution.sandboxUnavailableAsk"));
  });

  it("names what to install right after the unavailable notice, only when an install restores the sandbox", () => {
    const unavailable = (unavailableCauses: Parameters<typeof buildHostShellExecutionPlan>[0]["unavailableCauses"]) => buildHostShellExecutionPlan({
      platform: "linux", requestedSandbox: true, unavailableCauses,
      activeCapability: { reason: "Fixture sandbox unavailable", kind: "none", confidence: "verified", platform: "linux" },
    });
    const hint = t("shellExecution.sandboxInstallHint", { packages: "bubblewrap (bwrap)" });
    expect(hint).toContain("bubblewrap (bwrap)");
    expect(hint).not.toContain("{packages}");
    const hinted = unavailable(["missing-bwrap", "dependency-check-failed"]);
    expect(shellExecutionEnvironmentLines(hinted).slice(0, 2)).toEqual([t("shellExecution.sandboxUnavailableAsk"), hint]);
    expect(environmentPrompt(hinted, true)).toContain(hint);
    expect(shellExecutionEnvironmentLines(unavailable(["linux-runtime-probe-failed"]))[1]).toBe(t("shellExecution.location", { platform: "linux" }));
    expect(shellExecutionEnvironmentLines(unavailable([]))[1]).toBe(t("shellExecution.location", { platform: "linux" }));
  });

  it("does not promise an interactive approval surface to a headless turn", () => {
    const prompt = environmentPrompt(plan(true), false);
    expect(prompt).toContain(t("shellExecution.noInteractiveApproval"));
    expect(prompt).not.toContain(t("shellExecution.hostRequest"));
    expect(prompt).toContain(t("shellExecution.pipelineStatus"));
  });

  it.each([false, true])("keeps unattended shell guidance aligned with verified home privacy (%s)", (homePrivacyVerified) => {
    const fallback = buildHostShellExecutionPlan({
      platform: "darwin", requestedSandbox: true, homePrivacyVerified,
      activeCapability: { reason: "Fixture sandbox unavailable", kind: "none", confidence: "verified", platform: "darwin" },
    });
    const prompt = environmentPrompt(fallback, false);
    expect(prompt).not.toContain(t("shellExecution.sandboxUnavailableAsk"));
    expect(prompt).toContain(t("shellExecution.noInteractiveApproval"));
    expect(prompt).toContain(t("shellExecution.headlessShellFloor"));
    expect(prompt.includes(t("shellExecution.hostRequestExactRule"))).toBe(homePrivacyVerified);
    expect(environmentPrompt(fallback, true)).toContain(t("shellExecution.sandboxUnavailableAsk"));
    expect(environmentPrompt(plan(true), false)).not.toContain(t("shellExecution.headlessShellFloor"));
    expect(environmentPrompt(plan(false), false)).not.toContain(t("shellExecution.headlessShellFloor"));
    expect(environmentPrompt(helperUnavailablePlan(), false)).toContain(t("shellExecution.homePrivacyHelperUnavailable"));
  });

  it("does not project arbitrary host environment values", () => {
    const projected = environmentPrompt({
      ...plan(false),
      ...{ environment: { HOME: "/private-user-home", GH_TOKEN: "private-test-value" } },
    }, true);
    expect(projected).not.toContain("/private-user-home");
    expect(projected).not.toContain("private-test-value");
    expect(projected).toContain(t("shellExecution.currentUser"));
  });

  it("tells the model Bash is unavailable when shells run in Windows MXC containers, and only then", () => {
    const mxc = buildHostShellExecutionPlan({
      platform: "win32",
      requestedSandbox: true,
      shellSubstrate: "mxc",
      activeCapability: {
        reason: "Fixture MXC",
        kind: "os-sandbox",
        confidence: "verified",
        platform: "win32",
        confines: { filesystem: true, process: true, network: true },
      },
    });
    expect(environmentPrompt(mxc, true)).toContain(t("shellExecution.mxcBashUnavailable"));
    expect(environmentPrompt(plan(true), true)).not.toContain(t("shellExecution.mxcBashUnavailable"));
    expect(environmentPrompt(plan(false), true)).not.toContain(t("shellExecution.mxcBashUnavailable"));
  });
});
