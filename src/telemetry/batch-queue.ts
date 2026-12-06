import type { createLogger } from "../lib/logger.js";

export class TelemetryBatchQueue<Event extends { name: string }> {
  readonly events: Event[] = [];
  private timer: NodeJS.Timeout | undefined;
  private inFlight: AbortController | undefined;

  constructor(
    private readonly eventAllowed: (name: Event["name"]) => boolean,
    private readonly fetchImpl: typeof fetch,
    private readonly log: ReturnType<typeof createLogger>,
  ) {}

  prune(): void {
    const retained = this.events.filter((event) => this.eventAllowed(event.name));
    this.events.splice(0, this.events.length, ...retained);
  }

  settingsChanged(): void {
    this.prune();
    this.inFlight?.abort();
  }

  start(flush: () => Promise<void>, intervalMs: number): void {
    if (this.timer) return;
    this.timer = setInterval(() => void flush(), intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  async send(endpoint: string): Promise<void> {
    const events = this.events.slice();
    const controller = new AbortController();
    this.inFlight = controller;
    try {
      const response = await this.fetchImpl(endpoint, {
        signal: controller.signal,
        method: "POST",
        // Callers check the endpoint; a redirect would carry the batch to an unchecked host.
        redirect: "error",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ events }),
      });
      if (!response.ok) {
        this.log.warn(`flush non-ok HTTP ${response.status}; re-queued ${events.length} event(s)`);
        return;
      }
      if (!controller.signal.aborted) this.events.splice(0, events.length);
    } catch (err) {
      if (!controller.signal.aborted) this.log.warn("flush failed (re-queued): %s", (err as Error).message);
    } finally {
      if (this.inFlight === controller) this.inFlight = undefined;
    }
  }
}
