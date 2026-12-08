/**
 * Portions adapted from microsoft/vscode src/vs/platform/agentHost/node/agentHostWorktreeCleanupService.ts and agentHostWorktreeRemovalDatabase.ts @ 0b25cc730fb3ae93e9a3d113634217fe28e4bafd, Copyright (c) Microsoft Corporation, MIT License.
 */
const INITIAL_DELAY_MS = 30_000;
const MAX_DELAY_MS = 60 * 60 * 1_000;
const DEBOUNCE_MS = 3_000;
const MAX_ATTEMPTS = 8;

interface RemovalJob {
  work: () => Promise<boolean>;
  due: number;
  delay: number;
  attempts: number;
}

/** A job returns true once its persisted removal no longer needs a retry. It runs until then or for `MAX_ATTEMPTS` attempts, and its
 * key is not taken again until the next start. */
export function createStageRemovalRetry() {
  const jobs = new Map<string, RemovalJob>();
  const spent = new Set<string>();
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
      if (await job.work() || ++job.attempts >= MAX_ATTEMPTS) {
        jobs.delete(key);
        spent.add(key);
      } else {
        job.delay = Math.min(job.delay * 2, MAX_DELAY_MS);
        job.due = Date.now() + job.delay;
      }
    }));
    running = false;
    arm();
  }

  return {
    schedule(key: string, work: RemovalJob["work"]): void {
      if (disposed || jobs.has(key) || spent.has(key)) return;
      const now = Date.now();
      jobs.set(key, { work, due: now + INITIAL_DELAY_MS, delay: INITIAL_DELAY_MS, attempts: 0 });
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
