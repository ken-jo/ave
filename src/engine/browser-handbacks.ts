import { loopbackNotice } from "../core-protocol/loopback-method.js";

interface Handback {
  readonly id: string;
  readonly tabId: string;
}

/** Resume pushes one replacement per tab. Only the core consumes and retires notices. */
export class BrowserHandbacks {
  private readonly sessions = new Map<string, Map<string, Handback>>();
  private delivery: Promise<void> | undefined;
  private delivered?: () => void;
  private queued = 0;
  private readonly push = loopbackNotice("main", "browser/handback", ({ notices }) => {
    if (--this.queued === 0) {
      this.delivered?.();
      this.delivered = undefined;
      this.delivery = undefined;
    }
    if (notices.length === 0) this.sessions.clear();
    for (const { sessionId, id, tabId } of notices) {
      if (typeof sessionId !== "string" || typeof id !== "string" || typeof tabId !== "string") {
        throw new Error("Invalid browser handback");
      }
      const pending = this.sessions.get(sessionId) ?? new Map<string, Handback>();
      pending.set(tabId, { id, tabId });
      this.sessions.set(sessionId, pending);
    }
  });

  resume(sessionId: string, tabId: string, id: string): void {
    this.push({ notices: [{ sessionId, id, tabId }] });
    this.trackDelivery();
  }

  clear(): void {
    this.push({ notices: [] });
    this.trackDelivery();
  }

  private trackDelivery(): void {
    this.delivery ??= new Promise<void>(resolve => { this.delivered = resolve; });
    this.queued++;
  }

  // A provider continuation may already be queued when Resume posts its notice.
  get deliveryPending(): Promise<void> | undefined { return this.delivery; }

  pending(sessionId: string): Handback[] {
    return [...(this.sessions.get(sessionId)?.values() ?? [])];
  }

  acknowledge(sessionId: string, notices: readonly Handback[]): void {
    const pending = this.sessions.get(sessionId);
    if (!pending) return;
    for (const { id, tabId } of notices) {
      if (pending.get(tabId)?.id === id) pending.delete(tabId);
    }
    if (pending.size === 0) this.sessions.delete(sessionId);
  }
}

export const browserHandbacks = new BrowserHandbacks();
