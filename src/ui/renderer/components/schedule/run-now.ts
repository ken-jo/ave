import { createPendingActions, usePending } from "../../state/pending-actions.js";
import type { AveApi } from "../../types.js";

const runs = createPendingActions();

export function useRunNow() {
  const pending = usePending(runs);
  return {
    pending: (id: string, target?: string) => pending.has(JSON.stringify([id, target])),
    run: (id: string, target: string | undefined, trigger: () => ReturnType<AveApi["triggerRoutineNow"]>) =>
      runs.run(JSON.stringify([id, target]), trigger).catch(() => ({ ok: false, error: undefined })),
  };
}
