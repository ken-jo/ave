import { createPendingActions, usePending } from "../../state/pending-actions.js";
import type { AveApi } from "../../types.js";

const runs = createPendingActions();

export function useRunNow() {
  return {
    pending: usePending(runs),
    run: (id: string, trigger: () => ReturnType<AveApi["triggerRoutineNow"]>) =>
      runs.run(id, trigger).catch(() => ({ ok: false, error: undefined })),
  };
}
