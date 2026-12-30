import type { HostShellExecutionPlan, HostShellExecutionPlanAuditProjection } from "../permissions/host-shell-execution-plan.js";
import type { CommandRoute } from "./agent-observation.js";
import { containerPlatform, isWindowsContainerShell } from "./container-platform.js";
import { t } from "../i18n/runtime.js";
import { exactRulePassesUnsandboxedShellAsk, requiresUnsandboxedShellAsk } from "./unsandboxed-shell-ask.js";

type ShellEnvironmentPlan = Pick<HostShellExecutionPlanAuditProjection,
  "platform" | "mode" | "substrate" | "capability" | "requiresExplicitUserApproval" | "fallbackReason" | "installHints">;

type CommandRoutePlan = Pick<HostShellExecutionPlanAuditProjection,
  "platform" | "mode" | "executionRequest" | "fallbackReason">;

/** Describe the route selected by the shell plan. */
export function commandRouteOf(projection: CommandRoutePlan): CommandRoute {
  if (projection.mode === "blocked") return { kind: "not-run", reason: "denied" };
  if (projection.mode === "os-sandbox") {
    const platform = containerPlatform(projection.platform);
    if (platform === undefined) throw new Error("Contained shell platform has no backend.");
    return { kind: "contained", backend: platform.backend };
  }
  if (projection.fallbackReason === "git-bash-host") return {
    kind: "host", reason: "git-bash-host",
    ...(projection.executionRequest === "host" ? { explicitHostRequest: true } : {}),
  };
  if (projection.executionRequest === "host") return { kind: "host", reason: "explicit-host" };
  switch (projection.fallbackReason) {
    case "disabled-for-conversation": return { kind: "host", reason: "conversation-off" };
    case "disabled-by-setting": return { kind: "host", reason: "sandbox-off" };
    case "platform-unsupported": return { kind: "host", reason: "platform-unsupported" };
    case "active-sandbox-not-shell-contained":
    case "requested-sandbox-unavailable": return { kind: "host", reason: "no-confinement" };
    default: throw new Error("Host shell route has no reason.");
  }
}

type PreStartCommandRoute = Extract<CommandRoute, { kind: "not-run" }>;

/** Keep the approval card's route when the command ends before launch. */
export function preStartCommandRouteOf(
  route: CommandRoute | undefined,
  reason: PreStartCommandRoute["reason"],
): PreStartCommandRoute {
  return route === undefined || route.kind === "not-run"
    ? { kind: "not-run", reason }
    : { kind: "not-run", reason, selectedRoute: route };
}

export function commandRouteLabel(route: CommandRoute, translate: typeof t, options?: { approvalDetail: boolean }): string {
  if (route.kind === "contained") return translate("terminalObservation.isolatedLabel");
  if (route.kind === "disposable") return translate(route.authority === "workload-broker" ? "commandRoute.disposableGuest" : "commandRoute.disposableContainer");
  const label = translate(`commandRoute.${route.kind}`);
  const approval = route.kind === "host" && route.authorization !== undefined ? ` · ${translate(`commandRoute.authorization.${route.authorization}`)}` : "";
  const request = route.kind === "host" && route.explicitHostRequest ? ` · ${translate("commandRoute.reason.explicit-host")}` : "";
  const reason = options?.approvalDetail && route.kind === "host" && route.reason === "git-bash-host"
    ? translate("commandRoute.approvalReason.git-bash-host")
    : translate(`commandRoute.reason.${route.reason}`);
  const outcome = `${label}${request} · ${reason}`;
  return route.kind === "not-run" && route.selectedRoute !== undefined
    ? `${commandRouteLabel(route.selectedRoute, translate, options)} / ${outcome}`
    : outcome + approval;
}

export function commandRouteBackendDetail(route: CommandRoute, translate: typeof t): string | undefined {
  const selected = route.kind === "not-run" ? route.selectedRoute : route;
  return selected?.kind === "contained" ? translate("commandRoute.backend", { backend: selected.backend }) : undefined;
}

const INSTALL_HINT_NAMES = { bubblewrap: "bubblewrap (bwrap)" } as const;

/** Public descriptions of the selected child, never the host's environment values. */
export function shellExecutionEnvironmentLines(plan: ShellEnvironmentPlan, options?: { sessionOffered: boolean }): readonly string[] {
  if (plan.fallbackReason === "git-bash-host" || plan.mode === "blocked") return shellExecutionEnvironmentNotices(plan, options);
  return [...shellExecutionEnvironmentNotices(plan, options), ...environmentFacts(plan, t("shellExecution.location", { platform: plan.platform }))];
}

/** What the person must know before answering: why this command leaves the sandbox or cannot run. A card shows these in its default view. */
export function shellExecutionEnvironmentNotices(plan: ShellEnvironmentPlan, options?: { sessionOffered: boolean }): readonly string[] {
  if (plan.fallbackReason === "git-bash-host") return [t("shellExecution.gitBashHostApproval"), t("shellExecution.currentUser")];
  if (plan.mode === "blocked") {
    return [t(plan.fallbackReason === "home-privacy-helper-unavailable" ? "shellExecution.homePrivacyHelperUnavailable"
      : plan.fallbackReason === "sandbox-start-pending" ? "shellExecution.sandboxStartPending" : "shellExecution.blocked")];
  }
  return [
    // When requested confinement is unavailable, report the unsandboxed route wherever the plan is shown.
    ...(plan.fallbackReason === "requested-sandbox-unavailable"
      ? [t(options?.sessionOffered === false ? "shellExecution.sandboxUnavailableOneTime" : "shellExecution.sandboxUnavailableAsk"),
        ...(plan.installHints?.length
          ? [t("shellExecution.sandboxInstallHint", { packages: plan.installHints.map((hint) => INSTALL_HINT_NAMES[hint]).join(", ") })] : [])]
      // A shell-scope-off plan requires approval only while boot cannot establish Ave home privacy (any category but helper-unavailable, whose plan is blocked).
      : plan.requiresExplicitUserApproval && (plan.fallbackReason === "disabled-by-setting" || plan.fallbackReason === "disabled-for-conversation" || plan.fallbackReason === "platform-unsupported")
        ? [t(options?.sessionOffered === false ? "shellExecution.boundaryUnverifiedOneTime" : "shellExecution.boundaryUnverifiedAsk")]
        : plan.fallbackReason === "active-sandbox-not-shell-contained"
          ? [t(options?.sessionOffered === false ? "shellExecution.shellNotContainedOneTime" : "shellExecution.shellNotContainedAsk")] : []),
    ...(plan.fallbackReason === "disabled-for-conversation" ? [t("shellExecution.conversationHostEgress")] : []),
  ];
}

/** Where and as whom the command runs (platform, HOME, sign-ins, account). Technical detail: a card keeps it behind its details disclosure. */
export function shellExecutionEnvironmentFacts(plan: ShellEnvironmentPlan): readonly string[] {
  return environmentFacts(plan, t(plan.mode === "os-sandbox" ? "shellExecution.locationIsolated" : "shellExecution.locationThisComputer"));
}

function environmentFacts(plan: ShellEnvironmentPlan, location: string): readonly string[] {
  if (plan.fallbackReason === "git-bash-host" || plan.mode === "blocked") return [];
  return [
    location,
    plan.mode === "os-sandbox" ? t("shellExecution.temporaryHome") : t("shellExecution.hostHome"),
    plan.mode === "os-sandbox" ? t("shellExecution.isolatedAuthentication") : t("shellExecution.hostAuthentication"),
    t("shellExecution.currentUser"),
  ];
}

/** Describe the default route; the final per-call plan remains authoritative. */
export function shellExecutionEnvironmentPrompt(plan: HostShellExecutionPlan, interactive: boolean, hostPlan: HostShellExecutionPlan): string {
  if (!interactive && requiresUnsandboxedShellAsk(plan) && plan.fallbackReason !== "git-bash-host") {
    return [
      "<shell-execution-environment>",
      t("shellExecution.noInteractiveApproval"),
      t("shellExecution.headlessShellFloor"),
      ...(exactRulePassesUnsandboxedShellAsk(plan) ? [t("shellExecution.hostRequestExactRule")] : []),
      t("shellExecution.pipelineStatus"),
      "</shell-execution-environment>",
    ].join("\n");
  }
  const confines = plan.capability.confines;
  const confinement = confines === undefined
    ? t("shellExecution.confinementUnspecified")
    : t("shellExecution.confinement", {
      filesystem: String(confines.filesystem),
      process: String(confines.process),
      network: String(confines.network),
    });
  return [
    "<shell-execution-environment>",
    ...shellExecutionEnvironmentLines(plan),
    confinement,
    t("shellExecution.defaultRoute"),
    // Windows Bash is planned separately from the container route used by PowerShell.
    ...(plan.mode === "os-sandbox" && isWindowsContainerShell(plan) ? [t("shellExecution.mxcBashUnavailable")] : []),
    // A blocked plan blocks the host route too, so no host request is offered.
    ...(!interactive ? [t("shellExecution.noInteractiveApproval")]
      : hostPlan.mode === "blocked" ? []
        : requiresUnsandboxedShellAsk(hostPlan)
          ? [t("shellExecution.hostRequestFloor"),
            ...(exactRulePassesUnsandboxedShellAsk(hostPlan) ? [t("shellExecution.hostRequestExactRule")] : [])]
          : [t("shellExecution.hostRequest")]),
    t("shellExecution.pipelineStatus"),
    "</shell-execution-environment>",
  ].join("\n");
}
