// Require a session id; goal controls must not resolve an ambiguous default conversation.
import { wireObject } from "../../boot/desktop-loopback.js";
import { createCoreChannels } from "../core-command.js";
import { CHANNELS } from "../../contract/app-contract.js";
import type { IpcDeps } from "../types.js";
import { announceStateChange } from "../state-changes.js";
import { isValidSessionId } from "../../shared/session-id.js";
import {
  SessionGoalMissingError,
  type SessionGoalStore,
} from "../../main/session-goal-store.js";
import { createLogger } from "../../lib/logger.js";
const log = createLogger("ave");

function namedSession(sessionId: unknown): string | null {
  return isValidSessionId(sessionId) ? sessionId : null;
}

export function registerSessionGoalHandlers(deps: IpcDeps): void {
  const { sessionGoalStore } = deps;
  const { handleCall } = createCoreChannels();

  handleCall(CHANNELS.sessionGoal.get, ["sessionId"], ({ sessionId }: { sessionId?: unknown }) => {
    const sid = namedSession(sessionId);
    if (sid === null) {
      log.warn("session-goal get without a session id");
      return null;
    }
    if (!sessionGoalStore) return null;
    return sessionGoalStore.get(sid);
  });

  const mutate = (
    channel: string,
    apply: (store: SessionGoalStore, sessionId: string) => Promise<unknown>,
  ): void => {
    handleCall(channel, ["sessionId"], async ({ sessionId }: { sessionId?: unknown }) => {
      const sid = namedSession(sessionId);
      if (sid === null) return { ok: false, error: "session-id-required" };
      if (!sessionGoalStore) return { ok: false, error: "no-session-goal-store" };
      try {
        await apply(sessionGoalStore, sid);
        return { ok: true };
      } catch (err) {
        if (err instanceof SessionGoalMissingError) {
          return { ok: false, error: "no-session-goal" };
        }
        throw err;
      }
    });
  };
  mutate(CHANNELS.sessionGoal.pause, (store, sid) => store.pause(sid));
  mutate(CHANNELS.sessionGoal.resume, (store, sid) => store.resume(sid));
  mutate(CHANNELS.sessionGoal.clear, (store, sid) => store.clear(sid));

  sessionGoalStore?.onChange((sessionId, goal) => announceStateChange(deps, { change: "sessionGoal", payload: wireObject({ sessionId, goal }) }));
}
