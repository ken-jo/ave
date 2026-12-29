import {
  PAGE_BYTES, pageAck, pageAddress, pageBinding, pageChange, pageSchema,
  type DisplayPage, type PageBinding, type PageFailure, type PageRequests, type TranscriptPages,
} from "../../../shared/transcript-pages.js";

import { transcriptBudget, transcriptPageCost } from "./transcript-budget.js";
const documents = new WeakMap<Document, DocumentPages>();
const requestId = () => crypto.randomUUID().replaceAll("-", "");
const stale = { ok: false, error: "stale" } as const;
const unavailable = { ok: false, error: "unavailable" } as const;

// Only parsed JSON enters this store. The only pre-frozen values are arrays
// already published by this store, including all their descendants.
function freeze(value: unknown): void {
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    if (Object.isFrozen(value)) return;
    for (const child of value) freeze(child);
  } else {
    for (const child of Object.values(value)) freeze(child);
  }
  Object.freeze(value);
}

class DocumentPages {
  private pages = new Map<string, { entries: DisplayPage["entries"]; references: number }>();
  private readonly reservations;
  constructor(document: Document) {
    this.reservations = transcriptBudget(document);
  }
  readonly requests = new Map<object, { speculative: boolean; cancel(): void }>();

  reserve(ticket: object, session: string, bytes: number) {
    const cost = transcriptPageCost(bytes);
    const fits = () => cost <= this.reservations.available(ticket, session);
    if (!fits()) {
      for (const [key, job] of this.requests) if (key !== ticket && job.speculative) job.cancel();
      if (!fits()) return false;
    }
    this.reservations.set(ticket, { session, cost });
    return true;
  }

  publish(ticket: object, page: DisplayPage, child: boolean) {
    const reservation = this.reservations.get(ticket);
    if (!reservation) throw new Error("Missing page reservation");
    if (!child && !page.active) {
      const key = JSON.stringify([reservation.session, page.version, page.start, page.end]);
      const shared = this.pages.get(key) ?? { entries: page.entries, references: 0 };
      shared.references++;
      this.pages.set(key, shared);
      reservation.sharedKey = key;
      page.entries = shared.entries;
    }
    // Transfer the charge before releasing request credit. Even shared deliveries
    // have their own decoded schedule, header and view lifetime.
    freeze(page);
    this.reservations.set(page, reservation);
    this.reservations.delete(ticket);
    return page;
  }

  finish(ticket: object) {
    this.requests.delete(ticket);
    this.reservations.delete(ticket);
  }

  release(page: DisplayPage) {
    const key = this.reservations.get(page)?.sharedKey;
    this.reservations.delete(page);
    if (key) {
      const shared = this.pages.get(key);
      if (shared && --shared.references === 0) this.pages.delete(key);
    }
  }
}

/** A view owns an admission and subscriptions. Only settled display entries can be interned across views. */
export class TranscriptStore {
  private cache: DocumentPages;
  private held = new Set<DisplayPage>();
  private session = "";
  private child = false;
  private binding?: PageBinding;
  private opening?: string;
  private closed = false;
  private unsubscribe?: () => void;
  private requests = new Map<string, () => void>();

  constructor(private readonly api: TranscriptPages, document: Document,
    private readonly onInvalidated: () => void, private readonly onProgress?: (bytes: number) => void) {
    this.cache = documents.get(document) ?? new DocumentPages(document);
    documents.set(document, this.cache);
  }

  async open(input: Omit<PageRequests["open"], "requestId">): Promise<PageBinding | PageFailure> {
    if (this.closed || this.opening || this.binding) return stale;
    const id = requestId();
    this.opening = id;
    this.session = input.sessionId;
    this.child = input.surface.kind === "child";
    // Subscribe before acquisition. Retain only revision markers while the open reply is crossing the bridge.
    const invalidations = new Set<string>();
    this.unsubscribe = this.api.onChanged(value => {
      const event = pageChange.safeParse(value);
      if (!event.success || this.closed) return;
      const change = event.data;
      if (change.kind === "building") {
        if (this.opening === change.requestId) this.onProgress?.(change.bytes);
      } else if (this.opening) {
        if (invalidations.size >= 128) this.invalidate();
        else invalidations.add(change.handle);
      } else if (change.handle === this.binding?.handle && change.version === this.binding.version) this.invalidate();
    });
    try {
      const reply = await this.api.open({ ...input, requestId: id });
      this.opening = undefined;
      if ("error" in reply) {
        this.close();
        return reply;
      }
      const parsed = pageBinding.parse(reply);
      const { handle, version } = parsed;
      if (this.closed || invalidations.has(handle)) {
        await this.api.close({ handle, version });
        this.close();
        return stale;
      }
      this.binding = { ...parsed };
      return parsed;
    } catch {
      this.close();
      return unavailable;
    }
  }

  get pendingEvents() {
    return this.binding?.pendingEvents ?? [];
  }

  private invalidate() {
    if (this.closed) return;
    this.close();
    this.onInvalidated();
  }

  async locate(target: PageRequests["locate"]["target"]) {
    const binding = this.binding;
    if (!binding) return stale;
    try {
      const reply = await this.api.locate({ handle: binding.handle, version: binding.version, target, requestId: requestId() });
      if (this.binding !== binding) return stale;
      if ("error" in reply) return reply;
      return pageAddress.parse(reply);
    } catch { return unavailable; }
  }

  async read(range: PageRequests["read"]["range"], options: { signal?: AbortSignal; speculative?: boolean } = {}):
    Promise<DisplayPage | PageFailure> {
    const binding = this.binding;
    const { signal, speculative = false } = options;
    if (!binding || signal?.aborted) return stale;
    const jobs = this.cache.requests;
    if ([...jobs.values()].filter(job => job.speculative === speculative).length >= (speculative ? 1 : 2)) {
      return { ok: false, error: "resource" };
    }
    const ticket = { handle: binding.handle, version: binding.version, requestId: requestId() };
    let acknowledging = false;
    const cancel = () => {
      if (!this.requests.delete(ticket.requestId)) return;
      this.cache.finish(ticket);
      void this.api.cancel(ticket).catch(() => {});
      // A foreground acknowledgement may already have drained the binding's buffered events.
      if (acknowledging && !speculative) this.invalidate();
    };
    this.requests.set(ticket.requestId, cancel);
    jobs.set(ticket, { cancel, speculative });
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      const data = await this.api.read({ ...ticket, range, speculative });
      if (!jobs.has(ticket) || this.binding !== binding) return stale;
      if ("error" in data) {
        if (data.error === "stale" || data.error === "disabled" || data.error === "unauthorized-frame") this.invalidate();
        return data;
      }
      if (!(data instanceof Uint8Array) || data.byteLength !== data.buffer.byteLength || data.byteLength > PAGE_BYTES) {
        this.invalidate();
        return stale;
      }
      if (!this.cache.reserve(ticket, this.session, data.byteLength)) return { ok: false, error: "resource" };
      const parsed = pageSchema.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(data)));
      if (parsed.handle !== ticket.handle || parsed.version !== ticket.version || parsed.requestId !== ticket.requestId) {
        this.invalidate();
        return stale;
      }
      acknowledging = true;
      const ack = await this.api.ack(ticket);
      if (!ack.ok || !jobs.has(ticket) || this.binding !== binding) {
        if (!ack.ok) this.invalidate();
        return stale;
      }
      const { pendingEvents } = pageAck.parse(ack);
      if (pendingEvents?.length) {
        // Validate cursor order and the shared limit across both replies.
        binding.pendingEvents = pageBinding.parse({
          ...binding, pendingEvents: [...this.pendingEvents, ...pendingEvents],
        }).pendingEvents;
      }
      this.requests.delete(ticket.requestId);
      const page = this.cache.publish(ticket, parsed, this.child);
      this.held.add(page);
      return page;
    } catch {
      this.invalidate();
      return unavailable;
    } finally {
      signal?.removeEventListener("abort", cancel);
      cancel();
      this.cache.finish(ticket);
    }
  }

  /** A mounted view releases each delivery when it drops that page. */
  release(page: DisplayPage) {
    if (this.held.delete(page)) this.cache.release(page);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.unsubscribe?.();
    for (const cancel of this.requests.values()) cancel();
    for (const page of this.held) this.release(page);
    if (this.opening) void this.api.cancel({ requestId: this.opening }).catch(() => {});
    if (this.binding) {
      const { handle, version } = this.binding;
      void this.api.close({ handle, version }).catch(() => {});
    }
    this.binding = undefined;
  }
}
