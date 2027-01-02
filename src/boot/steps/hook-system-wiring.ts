import { deliverNotice, postNotice } from "../desktop-loopback.js";
import { t } from "../../i18n/index.js";
import { logPermissionEvent } from "../../lib/permission-log.js";
/** Hook trust contract: docs/architecture/permission-policy-design.md, Layer 6. */
import { ScriptHookManager } from "../../hooks/script-hook-manager.js";
import {
  runHookTrustWorkflow,
  type RunHookTrustResult,
  type TrustPromptDispatcher,
} from "../../hooks/hook-trust-prompt.js";
import { HOOKS_CONFIG_FILENAME } from "../../hooks/hook-config-trust.js";
import { createLogger } from "../../lib/logger.js";

import type { HookCommandAuthorizer } from "../../hooks/hook-command-policy.js";
import { collectHookMatcherDiagnostics } from "../../hooks/hook-matcher-diagnostics.js";
import type { NotificationService } from "../../main/notification-service.js";
import { isEntryMissing } from "../../lib/entry-state.js";
import { dirname, join } from "node:path";
import { defaultHooksDir, defaultLockfilePath, setHookTrustListener } from "../../hooks/hook-discovery.js";
import { getAdminPolicyPath } from "../../permissions/policy-store.js";
import { loadHookRuntimePolicy, type HookRuntimePolicy } from "../../hooks/hook-source-policy.js";
import { registerHookSourceController, type HookSourceLocation } from "../../hooks/hook-source-controller.js";

const log = createLogger("hook-system-wiring");

export interface WireHookSystemDeps {
  policy?: HookRuntimePolicy;
  systemHooksDir?: string;
  notificationService?: Pick<NotificationService, "deliver">;
  authorizeCommand?: HookCommandAuthorizer;
  hooksDir?: string;
  lockfilePath?: string;
  disabledDir?: string;
  /** Tests may inject trust decisions; production quarantines all new or changed hooks. */
  promptDispatcher?: TrustPromptDispatcher;
}

export interface HookSystemBootResult {
  policy: HookRuntimePolicy;
  manager: ScriptHookManager;
  trust: RunHookTrustResult;
}

/** A notice shows at most 80 characters of its title: a long name gives way, the sentence does not. */
function shortHookName(name: string): string {
  const points = [...name];
  return points.length <= 40 ? name : `${points.slice(0, 24).join("")}…${points.slice(-15).join("")}`;
}

/** Production never prompts at boot: new or changed scripts and hooks.json are quarantined. */
export async function wireHookSystem(
  deps: WireHookSystemDeps = {},
): Promise<HookSystemBootResult> {
  const policy = deps.policy ?? await loadHookRuntimePolicy();
  const { notificationService } = deps;
  const diagnostics = collectHookMatcherDiagnostics(deps.hooksDir, deps.disabledDir);
  // A faulty hook that this start also switches off gets one notice, not two that contradict each other.
  const faulty = new Set(diagnostics.faults.filter(({ effect }) => effect !== "part").map(({ fileName }) => fileName));
  const switchedOff = new Set<string>();
  let starting = true;
  setHookTrustListener(notificationService && ((event) => {
    if (starting && event.kind === "switched-off") {
      if (faulty.has(event.fileName)) return;
      switchedOff.add(event.fileName);
    }
    void postNotice(notificationService, {
      kind: "system", sticky: true, bypassFocusGate: true,
      ...(event.kind === "unconfirmed"
        ? { title: t("be_hooks.unconfirmedTitle"), body: t("be_hooks.unconfirmedBody") }
        : event.kind === "extension-switched-off"
        ? { title: t("be_hooks.extensionSwitchedOffTitle", { name: event.extension }), body: t("be_hooks.extensionSwitchedOffBody", {
          hooks: event.hooks.map((hook) => hook.name ? shortHookName(hook.name) : t("hookEvent.named", { when: t(`hookEvent.${hook.event}`) })).join(", "),
          version: event.version,
        }) }
        : { title: t("be_hooks.switchedOffTitle", { name: shortHookName(event.fileName) }), body: t("be_hooks.switchedOffBody") }),
    });
  }));
  if (notificationService && policy.unreadable) void postNotice(notificationService, {
    kind: "system", sticky: true, bypassFocusGate: true, title: t("be_hooks.administratorUnreadableTitle"), body: policy.unreadable,
  });
  if (notificationService && policy.leftOut) void postNotice(notificationService, {
    kind: "system", sticky: true, bypassFocusGate: true, title: t("be_hooks.administratorLeftOutTitle"), body: policy.leftOut.join(", "),
  });
  const trust = await runHookTrustWorkflow({
    hooksDir: deps.hooksDir,
    lockfilePath: deps.lockfilePath,
    disabledDir: deps.disabledDir,
    promptDispatcher: deps.promptDispatcher,
  });
  starting = false;
  const manager = new ScriptHookManager();
  manager.setCommandAuthorizer(deps.authorizeCommand ?? (async () => ({
    decision: "deny", reason: "hook command policy is not wired",
  })));
  // Only trusted config contributes commands; the synthetic hooks.json trust unit is not a runnable script.
  const shHooks = trust.trustedHooks.filter((h) => h.fileName !== HOOKS_CONFIG_FILENAME);
  manager.setTrustedSourceRegistry("managed", [], policy.managedHooks);
  manager.setHookPolicy({ allowManagedHooksOnly: policy.allowManagedHooksOnly, disableAllHooks: false });
  const userDir = deps.hooksDir ?? defaultHooksDir();
  const sources: HookSourceLocation[] = [{ id: "user", kind: "user", hooksDir: userDir,
    disabledDir: deps.disabledDir ?? join(userDir, ".disabled") }];
  const systemDir = deps.systemHooksDir ?? join(dirname(getAdminPolicyPath()), "hooks");
  if (!isEntryMissing(systemDir)) {
    const systemDisabled = join(userDir, ".disabled", "system");
    await runHookTrustWorkflow({ hooksDir: systemDir, disabledDir: systemDisabled,
      lockfilePath: deps.lockfilePath ?? defaultLockfilePath(), sourceId: "system", promptDispatcher: deps.promptDispatcher });
    sources.push({ id: "system", kind: "system", hooksDir: systemDir, disabledDir: systemDisabled });
  }
  const { userHooksOff } = registerHookSourceController(manager, policy, sources, deps.lockfilePath ?? defaultLockfilePath());
  manager.setMatcherGuards(diagnostics.guards);
  // The log has the exact fault; the person reads what it means for them.
  for (const notice of diagnostics.notices) log.warn("%s", notice);
  if (notificationService) for (const { fileName, effect } of diagnostics.faults) {
    if (effect === "part" && switchedOff.has(fileName)) continue;
    const name = shortHookName(fileName);
    // While all of the person's own hooks are off, none of them refuses a call or runs in part.
    const does = userHooksOff ? "off" : effect;
    await deliverNotice(notificationService, {
      kind: "system", sticky: true,
      title: does === "refuses" ? t("be_hooks.faultyRefusesTitle", { name }) : does === "part" ? t("be_hooks.faultyPartTitle", { name }) : t("be_hooks.faultyOffTitle", { name }),
      body: does === "refuses" ? t("be_hooks.faultyRefusesBody") : t("be_hooks.faultyBody"),
    });
  }
  log.info(
    "boot: hook system ready (sh=%d, config-entries=%d, disabled=%d)",
    shHooks.length,
    trust.trustedConfigEntries.length,
    trust.disabledHooks.length,
  );
  emitHookQuarantines(trust);
  return { manager, trust, policy };
}

function emitHookQuarantines(trust: RunHookTrustResult): void {
  const disabled = new Set(trust.disabledHooks.map((hook) => hook.fileName));
  for (const entry of trust.diff) {
    if (entry.state !== "new" && entry.state !== "changed") continue;
    if (!disabled.has(entry.hook.fileName)) continue;
    logPermissionEvent("hook_quarantined", { hookType: entry.hook.hookType, state: entry.state }, "warn");
  }
}
