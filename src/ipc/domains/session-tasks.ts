// Require a session id; task reads and clears must not choose among a window's conversations.
import { wireObject } from "../../boot/desktop-loopback.js";
import { createCoreChannels } from "../core-command.js";
import { CHANNELS } from "../../contract/app-contract.js";
import type { IpcDeps } from "../types.js";
import { announceStateChange } from "../state-changes.js";
import { isValidSessionId } from "../../shared/session-id.js";
import { createLogger } from "../../lib/logger.js";
const log = createLogger("ave");

// Malformed or absent ids return a refusal rather than addressing an implicit session sidecar.
function namedSession(sessionId: unknown): string | null {
  return isValidSessionId(sessionId) ? sessionId : null;
}

export function registerSessionTasksHandlers(deps: IpcDeps): void {
  const { sessionTasksStore } = deps;
  const { handleCall } = createCoreChannels();

  handleCall(CHANNELS.sessionTasks.list, ["sessionId"], ({ sessionId }: { sessionId?: unknown }) => {
    const sid = namedSession(sessionId);
    if (sid === null) {
      log.warn("session-tasks list without a session id");
      return [];
    }
    if (!sessionTasksStore) return [];
    return sessionTasksStore.list(sid);
  });
  handleCall(CHANNELS.sessionTasks.clear, ["sessionId"], async ({ sessionId }: { sessionId?: unknown }) => {
    const sid = namedSession(sessionId);
    if (sid === null) {
      log.warn("session-tasks clear without a session id");
      return { ok: false, error: "session-id-required" };
    }
    if (!sessionTasksStore) return { ok: false, error: "no-session-tasks-store" };
    await sessionTasksStore.clear(sid);
    return { ok: true };
  });
  sessionTasksStore?.onChange((sessionId, items) => announceStateChange(deps, { change: "sessionTasks", payload: wireObject({ sessionId, items }) }));
}
