import { AsyncLocalStorage } from "node:async_hooks";

interface StageWriters {
  accepting: boolean;
  pending: Set<symbol>;
}

const stageWriters = new AsyncLocalStorage<StageWriters>();

/** One stage turn and its descendants share the same admission and termination evidence. */
export function createStageWriters() {
  const writers: StageWriters = { accepting: true, pending: new Set() };
  return {
    run: <T>(work: () => T): T => stageWriters.run(writers, work),
    close: (): boolean => {
      writers.accepting = false;
      return writers.pending.size === 0;
    },
  };
}

/** Take before starting a workload. Release only after proving that it never ran or that its process tree stopped. */
export function holdStageWriter(): (() => void) | undefined {
  const writers = stageWriters.getStore();
  if (writers === undefined) return undefined;
  if (!writers.accepting) throw new Error("Stage writer admission is closed");
  const token = Symbol();
  writers.pending.add(token);
  return () => { writers.pending.delete(token); };
}

/** A process group can lose descendants. Starting an uncontained child leaves termination unverified. */
export function startUncontainedStageWriter<T extends { pid?: number }>(start: () => T): T {
  const release = holdStageWriter();
  let child: T | undefined;
  try {
    child = start();
    return child;
  } finally {
    if (child?.pid === undefined) release?.();
  }
}
