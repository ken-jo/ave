import { refreshRemoteControllerBoundToSession, isRemoteControllerBoundToSession } from "../shared/chat-origin.js";
import { currentEffectGateContext } from "../permissions/effect-enforcement.js";
import type { HostShellExecutionPlan } from "../permissions/host-shell-execution-plan.js";
import { assertIssuedConversationShellRoute, ConversationShellRouteChangedError } from "../permissions/host-shell-execution-plan-issuance.js";
import type { ChildProcess } from "node:child_process";
import type { Duplex } from "node:stream";
import { withHostShellExecutionHandoff, type HostShellSpawnAuthorization } from "../permissions/host-shell-execution-permit.js";

/**
 * The host's final, serialized check before a waiting child runs user code, bound to the caller's remote-controller
 * authority now. With a permit it is the permit's execution handoff; `grant` is called synchronously inside it, with
 * nothing awaited after the last check, and reports whether the grant went out.
 */
export function hostShellGrantAuthorizer(
  authorization: HostShellSpawnAuthorization | undefined,
  plan?: HostShellExecutionPlan,
): (grant: () => boolean) => Promise<boolean> {
  const gate = currentEffectGateContext();
  const authority = gate?.permissionContext?.remoteControllerAuthority;
  const sessionId = gate?.sessionId;
  return async (grant) => {
    const refresh = async (): Promise<void> => {
      if (!await refreshRemoteControllerBoundToSession(authority, sessionId)) throw new Error("remote-controller-revoked");
    };
    const grantCurrent = (): boolean => {
      assertIssuedConversationShellRoute(plan);
      return isRemoteControllerBoundToSession(authority, sessionId) && grant();
    };
    if (authorization === undefined) {
      await refresh();
      return grantCurrent();
    }
    const granted = await withHostShellExecutionHandoff(authorization, grantCurrent, refresh);
    if (granted !== true) assertIssuedConversationShellRoute(plan);
    return granted === true;
  };
}

/** Private fd 3 belongs to the prelude and is closed before user code runs. */
export function attachHostShellControlChannel(
  child: ChildProcess,
  authorization: HostShellSpawnAuthorization,
  signal?: AbortSignal,
  plan?: HostShellExecutionPlan,
): { readonly rejected: boolean; readonly routeChange?: ConversationShellRouteChangedError; readonly ready: Promise<boolean>; dispose(): void } {
  const authorize = hostShellGrantAuthorizer(authorization, plan);
  let routeChange: ConversationShellRouteChangedError | undefined;
  const channel = child.stdio[3] as Duplex | null | undefined;
  let state: "waiting" | "validating" | "granted" | "rejected" = "waiting";
  let finish!: (granted: boolean) => void;
  const ready = new Promise<boolean>((resolve) => { finish = resolve; });
  const reject = (): void => {
    if (state === "granted" || state === "rejected") return;
    state = "rejected";
    signal?.removeEventListener("abort", reject);
    finish(false);
    if (channel !== null && channel !== undefined && !channel.destroyed && channel.writable) channel.end("D");
  };
  if (channel === null || channel === undefined) {
    reject();
  } else {
    signal?.addEventListener("abort", reject, { once: true });
    if (signal?.aborted) reject();
    channel.on("data", (data: Buffer) => {
      if (state !== "waiting" || data.toString("ascii") !== "R") {
        reject();
        return;
      }
      state = "validating";
      void authorize(() => {
        if (state !== "validating" || channel.destroyed || !channel.writable || child.exitCode !== null) return false;
        channel.end("G");
        state = "granted";
        signal?.removeEventListener("abort", reject);
        finish(true);
        return true;
      }).then((granted) => { if (!granted) reject(); }, (error: unknown) => {
        if (error instanceof ConversationShellRouteChangedError) routeChange = error;
        reject();
      });
    });
    channel.on("end", reject);
    channel.on("error", reject);
    child.once("close", reject);
  }
  return {
    get rejected() { return state !== "granted"; },
    get routeChange() { return routeChange; },
    ready,
    dispose() {
      reject();
      channel?.destroy();
    },
  };
}
