/**
 * Portions adapted from microsoft/vscode src/vs/platform/agentHost/node/agentHostWorktreeCleanupService.ts and agentHostWorktreeRemovalDatabase.ts @ 0b25cc730fb3ae93e9a3d113634217fe28e4bafd, Copyright (c) Microsoft Corporation, MIT License.
 */
const INITIAL_DELAY_MS = 30_000;
const MAX_DELAY_MS = 60 * 60 * 1_000;
const DEBOUNCE_MS = 3_000;

interface RemovalJob {
  work: () => Promise<boolean>;
  bound: boolean;
  due: number;
  delay: number;
}

/** A job returns true once its persisted removal no longer needs a retry. */
export function createStageRemovalRetry() {
  const jobs = new Map<string, RemovalJob>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let debounceUntil = 0;
  let running = false;
  let disposed = false;

  function arm(): void {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    if (disposed || running || jobs.size === 0) return;
    let next = Infinity;
    for (const job of jobs.values()) next = Math.min(next, job.due);
    timer = setTimeout(() => void retryDue(), Math.max(0, Math.max(next, debounceUntil) - Date.now()));
    timer.unref();
  }

  async function retryDue(): Promise<void> {
    running = true;
    const now = Date.now();
    const due = [...jobs].filter(([, job]) => job.due <= now);
    await Promise.all(due.map(async ([key, job]) => {
      if (disposed) return;
      if (await job.work()) {
        jobs.delete(key);
      } else {
        job.delay = Math.min(job.delay * 2, MAX_DELAY_MS);
        job.due = Date.now() + job.delay;
      }
    }));
    running = false;
    arm();
  }

  return {
    schedule(key: string, work: RemovalJob["work"], bound = false): void {
      if (disposed) return;
      const existing = jobs.get(key);
      if (existing !== undefined) {
        if (bound || !existing.bound) {
          existing.work = work;
          existing.bound = bound;
        }
        return;
      }
      const now = Date.now();
      jobs.set(key, { work, bound, due: now + INITIAL_DELAY_MS, delay: INITIAL_DELAY_MS });
      debounceUntil = now + DEBOUNCE_MS;
      arm();
    },
    dispose(): void {
      disposed = true;
      jobs.clear();
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
    },
  };
}
