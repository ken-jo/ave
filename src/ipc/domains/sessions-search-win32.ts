import type { IpcMainInvokeEvent } from "electron";
import { isDeepStrictEqual } from "node:util";
import { CHANNELS } from "../../contract/app-contract.js";
import type { SessionRepository } from "../../memory/session-repository.js";
import { WindowsSessionRepository } from "../../memory/session-repository-win32.js";
import { joinWindowsBootProbe } from "../../permissions/windows-confinement-evidence.js";
import { getWindowsSandboxSubstrate, isWindowsShellRoutePending, waitForShellRouteSettled } from "../../permissions/sandbox-capability.js";
import { commitUnderAdmission } from "../../shared/admission-commit.js";
import type { SessionSearchUnanswered } from "../../shared/session-search.js";
import { UNAUTHORIZED_FRAME, admitHostRendererSender } from "../gated.js";
import type { MemoryMapScopeResolver } from "./memory-map-entry.js";

export function createWindowsSessionsSearchHandler(sessions: SessionRepository, parseMemoryProjectOptions: MemoryMapScopeResolver) {
  const searches = new WeakMap<IpcMainInvokeEvent["sender"], AbortController>();
  return async (e: IpcMainInvokeEvent, query: string, opts?: unknown, intent?: unknown) => {
    const project = parseMemoryProjectOptions(opts);
    if (!project.ok) return [];
    if (!(sessions instanceof WindowsSessionRepository)) return [];
    let assertReply: (() => void) | undefined;
    searches.get(e.sender)?.abort();
    const controller = new AbortController();
    searches.set(e.sender, controller);
    const changed: SessionSearchUnanswered = { unanswered: "busy" };
    const checkRequest = () => {
      if (!admitHostRendererSender(e, CHANNELS.memory.sessionsSearch)) return UNAUTHORIZED_FRAME;
      const latest = parseMemoryProjectOptions(opts);
      if (!latest.ok) return [];
      if (controller.signal.aborted || !isDeepStrictEqual(latest.options, project.options)) return changed;
    };
    try {
      // A cold search can arrive while Windows is still deciding its only route.
      // Wake on settlement instead of missing it between renderer retries. This
      // signal never authorizes a read. Only the live native probe can supply proof.
      let bootQuery: symbol | undefined;
      const waitingForBoot = isWindowsShellRoutePending() && getWindowsSandboxSubstrate()?.extensionPlan?.selectedBackend !== "mxc"
        && [...query.trim()].length >= 2;
      // An edit may claim an unfinished check in this turn, never a completed
      // verdict. Otherwise leave its cancellable typing delay in the renderer.
      if (intent === "join" && (waitingForBoot || !sessions.canJoinSearchAdmission())) return { deferred: true } as const;
      if (waitingForBoot) {
        bootQuery = joinWindowsBootProbe();
        const settled = await waitForShellRouteSettled(controller.signal);
        const refused = checkRequest();
        if (refused) return refused;
        if (!settled) return { unanswered: "unavailable" } as const;
      }
      const matches = await sessions.searchSessionsWithCurrentPolicy(query, project.options, assertLive => { assertReply = assertLive; }, controller.signal, bootQuery);
      const refused = checkRequest();
      if (refused) return refused;
      if (!assertReply) return "unanswered" in matches ? matches : [];
      try { return commitUnderAdmission(assertReply, () => matches); } catch { return changed; }
    } finally {
      if (searches.get(e.sender) === controller) searches.delete(e.sender);
    }
  };
}
