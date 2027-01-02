import { isDeepStrictEqual } from "node:util";
import type { SessionRepository } from "../../memory/session-repository.js";
import { WindowsSessionRepository } from "../../memory/session-repository-win32.js";
import { joinWindowsBootProbe } from "../../permissions/windows-confinement-evidence.js";
import { getWindowsSandboxSubstrate, isWindowsShellRoutePending, waitForShellRouteSettled } from "../../permissions/sandbox-capability.js";
import { commitUnderAdmission } from "../../shared/admission-commit.js";
import type { SessionSearchUnanswered } from "../../shared/session-search.js";
import type { MemoryMapScopeResolver } from "./memory-map-entry.js";
import type { SessionSearchReader } from "./sessions-search.js";

export function createWindowsSessionSearchReader(
  sessions: SessionRepository,
  parseMemoryProjectOptions: MemoryMapScopeResolver,
): SessionSearchReader {
  return async ({ query, opts, intent, signal, checkSender }) => {
    // The live policy and the reply must be checked together in main.
    if (!(sessions instanceof WindowsSessionRepository)) return [];
    const project = parseMemoryProjectOptions(opts);
    if (!project.ok) return [];
    const changed: SessionSearchUnanswered = { unanswered: "busy" };
    const checkScope = (): [] | SessionSearchUnanswered | undefined => {
      const latest = parseMemoryProjectOptions(opts);
      if (!latest.ok) return [];
      if (!isDeepStrictEqual(latest.options, project.options)) return changed;
    };
    let assertReply: (() => void) | undefined;
    // A cold search can arrive while the sandbox route is still pending.
    // Wake on settlement instead of missing it between renderer retries. This
    // signal never authorizes a read. Only the live native probe can supply proof.
    const waitingForBoot = isWindowsShellRoutePending() && getWindowsSandboxSubstrate()?.extensionPlan?.selectedBackend !== "mxc"
      && [...query.trim()].length >= 2;
    // A replacement cancels the old waiter's query. Join the live boot check
    // in this turn so a typing delay cannot miss its publication.
    const bootQuery = waitingForBoot ? joinWindowsBootProbe() : undefined;
    if (intent === "join" && (waitingForBoot ? !bootQuery : !sessions.canJoinSearchAdmission())) return { deferred: true } as const;
    if (waitingForBoot) {
      const settled = await waitForShellRouteSettled(signal);
      const refused = checkSender() ?? checkScope();
      if (refused) return refused;
      if (!settled) return { unanswered: "unavailable" } as const;
    }
    const matches = await sessions.searchSessionsWithCurrentPolicy(query, project.options, assertLive => { assertReply = assertLive; },
      signal, bootQuery, () => !checkSender() && !checkScope());
    return () => {
      const refused = checkScope();
      if (refused) return refused;
      if (!assertReply) return "unanswered" in matches ? matches : [];
      try { return commitUnderAdmission(assertReply, () => matches); } catch { return changed; }
    };
  };
}
