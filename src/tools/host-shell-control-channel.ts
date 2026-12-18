import { refreshRemoteControllerBoundToSession, isRemoteControllerBoundToSession } from "../shared/chat-origin.js";
import { currentEffectGateContext } from "../permissions/effect-enforcement.js";
import type { HostShellExecutionPlan } from "../permissions/host-shell-execution-plan.js";
import { isIssuedConversationShellRouteCurrent, issuedHostShellExecutionPlanGeneration } from "../permissions/host-shell-execution-plan-issuance.js";
import type { ChildProcess } from "node:child_process";
import type { Duplex } from "node:stream";
import { HeadlessHostRuleRequiredError, withHostShellExecutionHandoff, type HostShellSpawnAuthorization } from "../permissions/host-shell-execution-permit.js";

/** Check the issued route synchronously at the spawn or grant that releases user code. */
export function authorizeShellStart(plan: HostShellExecutionPlan): "start" | "route-changed" {
  if (issuedHostShellExecutionPlanGeneration(plan) === undefined) throw new Error("Shell start requires a host-issued plan.");
  return isIssuedConversationShellRouteCurrent(plan) ? "start" : "route-changed";
}

type ShellGrantResult = ReturnType<typeof authorizeShellStart> | "refused";

/**
 * The host's final, serialized check before a waiting child runs user code, bound to the caller's remote-controller
 * authority now. With a permit it is the permit's execution handoff; `grant` is called synchronously inside it, with
 * nothing awaited after the last check, and reports whether the grant went out.
 */
export function hostShellGrantAuthorizer(
  authorization: HostShellSpawnAuthorization | undefined,
  plan: HostShellExecutionPlan,
  validateInputs?: () => Promise<boolean>,
): (grant: () => boolean) => Promise<ShellGrantResult> {
  const gate = currentEffectGateContext();
  const authority = gate?.permissionContext?.remoteControllerAuthority;
  const sessionId = gate?.sessionId;
  return async (grant) => {
    const refresh = async (): Promise<void> => {
      if (!await refreshRemoteControllerBoundToSession(authority, sessionId)) throw new Error("remote-controller-revoked");
    };
    const grantCurrent = (): ShellGrantResult => {
      if (!isRemoteControllerBoundToSession(authority, sessionId)) return "refused";
      const start = authorizeShellStart(plan);
      if (start === "route-changed") return start;
      return grant() ? start : "refused";
    };
    if (authorization === undefined) {
      await refresh();
      return grantCurrent();
    }
    const result = await withHostShellExecutionHandoff(authorization, grantCurrent, refresh, validateInputs);
    // A route flip can revoke an allow-rule permit before the queue reaches its callback.
    if (result === undefined && isRemoteControllerBoundToSession(authority, sessionId) &&
        authorizeShellStart(plan) === "route-changed") return "route-changed";
    return result ?? "refused";
  };
}

/** Private fd 3 belongs to the prelude and is closed before user code runs. */
export function attachHostShellControlChannel(
  child: ChildProcess,
  authorization: HostShellSpawnAuthorization,
  plan: HostShellExecutionPlan,
  signal?: AbortSignal,
  validateInputs?: () => Promise<boolean>,
  assertRelease?: () => void,
  onGrantDelivered?: () => void,
): { readonly releaseRefusal: Error | undefined; readonly rejected: boolean; readonly ruleRefusal: HeadlessHostRuleRequiredError | undefined; readonly ready: Promise<ShellGrantResult>; dispose(): void } {
  const authorize = hostShellGrantAuthorizer(authorization, plan, validateInputs);
  const channel = child.stdio[3] as Duplex | null | undefined;
  let state: "waiting" | "validating" | "granted" | "rejected" = "waiting";
  let releaseRefusal: Error | undefined;
  let ruleRefusal: HeadlessHostRuleRequiredError | undefined;
  let finish!: (result: ShellGrantResult) => void;
  const ready = new Promise<ShellGrantResult>((resolve) => { finish = resolve; });
  const reject = (result: "refused" | "route-changed" = "refused"): void => {
    if (state === "granted" || state === "rejected") return;
    state = "rejected";
    signal?.removeEventListener("abort", refuse);
    finish(result);
    if (channel !== null && channel !== undefined && !channel.destroyed && channel.writable) channel.end("D");
  };
  const refuse = () => reject();
  if (channel === null || channel === undefined) {
    reject();
  } else {
    signal?.addEventListener("abort", refuse, { once: true });
    if (signal?.aborted) reject();
    channel.on("data", (data: Buffer) => {
      if (state !== "waiting" || data.toString("ascii") !== "R") {
        reject();
        return;
      }
      state = "validating";
      void authorize(() => {
        if (state !== "validating" || channel.destroyed || !channel.writable || child.exitCode !== null) return false;
        try { assertRelease?.(); }
        catch (error) {
          if (error instanceof Error) releaseRefusal = error;
          throw error;
        }
        if (onGrantDelivered === undefined) channel.end("G");
        else channel.end("G", (error?: Error | null) => { if (!error) onGrantDelivered(); });
        state = "granted";
        signal?.removeEventListener("abort", refuse);
        finish("start");
        return true;
      }).then(result => { if (result !== "start") reject(result); }, (error: unknown) => {
        if (state === "validating" && error instanceof HeadlessHostRuleRequiredError) ruleRefusal = error;
        reject();
      });
    });
    channel.on("end", refuse);
    channel.on("error", refuse);
    child.once("close", refuse);
  }
  return {
    get rejected() { return state !== "granted"; },
    get releaseRefusal() { return releaseRefusal; },
    get ruleRefusal() { return ruleRefusal; },
    ready,
    dispose() {
      reject();
      channel?.destroy();
    },
  };
}
