import { createLogger } from "../lib/logger.js";
import type { RoutinesStore } from "../main/routines-store.js";
import type { SessionRepository } from "../memory/session-repository.js";

const log = createLogger("ave");

// Keep normal reconciliation ordered before startup. Only an actual lock
// conflict can release the desktop early. The durable reservation, per-chat
// queue and pending deletion guard stay in effect until settlement.
export function startChatDeletionRecovery(
  store: RoutinesStore,
  sessions: SessionRepository,
  desktop?: { reportFailure(): Promise<void> },
): { ready: Promise<void>; settled: Promise<void> } {
  let onContention!: () => void;
  const waiting = new Promise<void>((resolve) => { onContention = resolve; });
  const settled = (async () => {
    const failed = await store.recoverChatDeletions(
      (id, reserve) => sessions.recoverSessionDeletion(id, { reserve, onContention: desktop ? onContention : undefined }),
      (id) => sessions.hasSessionTranscript(id),
    ).catch((error) => {
      log.warn("boot: conversation deletion records could not be read: %s", String(error));
      return 0;
    });
    await store.pruneChatDeletionMarkers((referenced) => sessions.pruneSessionDeletionMarkers(referenced));
    if (failed > 0) await desktop?.reportFailure();
  })();
  return { ready: desktop ? Promise.race([settled, waiting]) : settled, settled };
}
