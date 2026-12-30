import type { IpcMainInvokeEvent, WebContents } from "electron";
import { isDeepStrictEqual } from "node:util";
import { desktopCalls, wireObject } from "../../boot/desktop-loopback.js";
import { CHANNELS } from "../../contract/app-contract.js";
import type { SessionRepository } from "../../memory/session-repository.js";
import { WindowsSessionRepository } from "../../memory/session-repository-win32.js";
import { joinWindowsBootProbe } from "../../permissions/windows-confinement-evidence.js";
import { getWindowsSandboxSubstrate, isWindowsShellRoutePending, waitForShellRouteSettled } from "../../permissions/sandbox-capability.js";
import { commitUnderAdmission } from "../../shared/admission-commit.js";
import type { SessionSearchUnanswered } from "../../shared/session-search.js";
import { UNAUTHORIZED_FRAME, admitHostRendererSender } from "../gated.js";
import type { MemoryMapScopeResolver } from "./memory-map-entry.js";

export function createSessionsSearchHandler(
  sessions: SessionRepository,
  parseMemoryProjectOptions: MemoryMapScopeResolver,
  watchDocument: (sender: WebContents) => AbortSignal,
) {
  const searches = new WeakMap<WebContents, AbortController>();
  // Keep the ordinary reader behind the core boundary. Only the request's cancellation
  // crosses that boundary, never the renderer identity or a saved permission decision.
  const read = process.platform === "win32" ? undefined : desktopCalls.request("main", "app/invoke", async ({ args }, signal) => {
    const project = parseMemoryProjectOptions(args.opts);
    if (!project.ok || typeof args.query !== "string") return wireObject({ reply: [] });
    const matches = await sessions.searchSessionsIncludingHistory(args.query, project.options, signal);
    const current = parseMemoryProjectOptions(args.opts);
    if (signal.aborted || !current.ok || !isDeepStrictEqual(project.options, current.options)) return wireObject({ reply: { unanswered: "busy" } });
    return wireObject({ reply: matches });
  }, { settleAfterCancel: true });

  return async (e: IpcMainInvokeEvent, query: string, opts?: unknown, intent?: unknown) => {
    if (!e.sender || typeof query !== "string") return [];
    // Different windows can search the same project. Only a later edit in this
    // window supersedes the scan, including an edit after changing projects.
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, watchDocument(e.sender)]);
    const previous = searches.get(e.sender);
    searches.set(e.sender, controller);
    previous?.abort();
    const changed: SessionSearchUnanswered = { unanswered: "busy" };
    const checkSender = () => {
      if (!admitHostRendererSender(e, CHANNELS.memory.sessionsSearch)) return UNAUTHORIZED_FRAME;
      if (signal.aborted) return changed;
    };
    try {
      if (read) {
        const result = await read({
          commandId: CHANNELS.memory.sessionsSearch, deadlineMs: Number.MAX_SAFE_INTEGER, args: wireObject({ query, opts }),
        }, signal);
        return checkSender() ?? (result as { reply: unknown }).reply;
      }
      // The live policy and the reply must be checked together in main.
      if (!(sessions instanceof WindowsSessionRepository)) return [];
      const project = parseMemoryProjectOptions(opts);
      if (!project.ok) return [];
      const checkRequest = () => {
        const refused = checkSender();
        if (refused) return refused;
        const latest = parseMemoryProjectOptions(opts);
        if (!latest.ok) return [];
        if (!isDeepStrictEqual(latest.options, project.options)) return changed;
      };
      let assertReply: (() => void) | undefined;
      // A cold search can arrive while the sandbox route is still pending.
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
        const settled = await waitForShellRouteSettled(signal);
        const refused = checkRequest();
        if (refused) return refused;
        if (!settled) return { unanswered: "unavailable" } as const;
      }
      const matches = await sessions.searchSessionsWithCurrentPolicy(query, project.options, assertLive => { assertReply = assertLive; }, signal, bootQuery);
      const refused = checkRequest();
      if (refused) return refused;
      if (!assertReply) return "unanswered" in matches ? matches : [];
      try { return commitUnderAdmission(assertReply, () => matches); } catch { return changed; }
    } finally {
      if (searches.get(e.sender) === controller) searches.delete(e.sender);
    }
  };
}
