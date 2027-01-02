import { createLogger } from "../lib/logger.js";
import type { SessionSearchIndexPolicy, SessionSearchIndexPolicySource } from "./session-search-index.js";

const log = createLogger("session-search-admission");
type Policy = () => SessionSearchIndexPolicy;
const inactive: Policy = () => "inactive";
type Refresh = NonNullable<SessionSearchIndexPolicySource["refreshSearchIndexPolicy"]>;
type Read = { bootQuery?: symbol; signal?: AbortSignal };
/** A changed source refuses admission without changing the underlying policy. */
export type SearchIndexWork = (admit: Policy, policy: Policy) => void;

/** One native check can serve concurrent reads of the same revision. Writes and repairs are barriers. */
export class WindowsSearchAdmission {
  private waiting = new Set<SearchIndexWork>();
  private active?: { batch: Set<SearchIndexWork>; revision?: number };
  private draining?: Promise<void>;

  constructor(
    private readonly refresh: Refresh,
    private readonly revision: () => number | undefined,
    private readonly publication?: () => Promise<void> | undefined,
  ) {}

  idle(): Promise<void> {
    return this.draining ?? Promise.resolve();
  }

  close(): void {
    if (this.active) this.deliver(this.active.batch, inactive, inactive);
    this.active = undefined;
    this.deliver(this.waiting, inactive, inactive);
  }

  private readBatch(): Set<SearchIndexWork> {
    const current = this.active;
    return current?.revision !== undefined && !this.waiting.size && current.revision === this.revision()
      ? current.batch : this.waiting;
  }

  canJoinRead(): boolean {
    return this.readBatch() !== this.waiting;
  }

  enqueue(work: SearchIndexWork, read?: Read): void {
    // Removing the last waiter does not cancel a native start or make its eventual
    // answer reusable. A replacement can still join until that start finishes.
    const batch = read ? this.readBatch() : this.waiting;
    const signal = read?.signal;
    if (signal) {
      const cancel = () => {
        if (batch.delete(run)) work(inactive, inactive);
      };
      const run: SearchIndexWork = (admit, policy) => {
        signal.removeEventListener("abort", cancel);
        work(admit, policy);
      };
      batch.add(run);
      if (signal.aborted) {
        cancel();
        return;
      }
      signal.addEventListener("abort", cancel, { once: true });
    } else {
      batch.add(work);
    }
    this.draining ??= this.drain(read?.bootQuery);
  }

  private async check(bootQuery?: symbol): Promise<Policy> {
    try { return await this.refresh(bootQuery); }
    catch { return inactive; }
  }

  private async drain(bootQuery?: symbol): Promise<void> {
    try {
      while (this.waiting.size) {
        // Starting another probe revokes the receipt used to seal the index.
        // Let the transaction settle first. Keep requests cancellable and
        // capture both the revision and the fresh authority only afterwards.
        const publishing = this.publication?.();
        if (publishing) {
          await publishing;
          bootQuery = undefined;
          if (!this.waiting.size) break;
        }
        const batch = this.waiting;
        this.waiting = new Set();
        const revision = this.revision();
        // A boot waiter may already have its answer. Keep that batch closed to later arrivals.
        this.active = { batch, revision: bootQuery === undefined ? revision : undefined };
        const policy = await this.check(bootQuery);
        this.active = undefined;
        bootQuery = undefined;
        this.deliver(batch, () => revision !== undefined && revision === this.revision() ? policy() : "inactive", policy);
      }
    } finally {
      this.draining = undefined;
    }
  }

  private deliver(batch: Set<SearchIndexWork>, admit: Policy, policy: Policy): void {
    for (const work of batch) {
      batch.delete(work);
      try { work(admit, policy); }
      catch (error) { log.warn({ error }, "session search index work failed"); }
    }
  }
}
