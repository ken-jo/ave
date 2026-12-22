import { lstatSync } from "node:fs";
import { dirname } from "node:path";
import { setImmediate as yieldToHost } from "node:timers/promises";
import type { PlatformConversationTimeline } from "../engine/conversation-platform-protocol.js";
import type { SessionRepository } from "../memory/session-repository.js";
import { Cursors } from "../memory/transcript-cursor.js";
import { accessTranscript, ensureIndex, release, verifySnapshot, type Snapshot } from "../memory/transcript-index.js";
import { check, digest, get, randomId, same, type SourceVersion, sourceVersion, TranscriptIndexError } from "../memory/transcript-index-format.js";
import { pageEnvelope, projectPage, type PageBody, type PageRange } from "../memory/transcript-page-reader.js";
import { isPiiRedactionEnabled } from "../shared/dlp.js";
import { MAX_PENDING_EVENTS, PAGE_BYTES, pageRequests, type PageBinding, type PageChange, type PageFailure, type PageRequests } from "../shared/transcript-pages.js";

const MIB = 1024 * 1024;
const MAX_HANDLES = 128;
const MAX_CURSORS = 512;

export interface PageOwner {
  document: AbortSignal;
  group: string;
  current(): boolean;
  notify(event: PageChange): void;
  admit(request: PageRequests["open"]): {
    repository: SessionRepository;
    active: boolean;
    limit?: number;
    timeline?: PlatformConversationTimeline;
  } | undefined;
}
interface Lease {
  owner: PageOwner;
  open: PageRequests["open"];
  stop: AbortController;
  dispose(): void;
  admitted: NonNullable<ReturnType<PageOwner["admit"]>>;
  pii: boolean;
  snapshot?: Snapshot;
  version: string;
  handle: string;
  watermark: number;
  pendingEvents?: PageBinding["pendingEvents"];
  session: string;
  cursors: Map<string, PageRange>;
  used: Set<string>;
  artifacts: Map<string, SourceVersion>;
}
interface Waiter {
  lease: Lease;
  speculative: boolean;
  requestId: string;
  stop: AbortController;
  delivered: boolean;
}
interface Work {
  waiters: Set<Waiter>;
  promise: Promise<PageBody>;
}

export function pagesEnabled() {
  return process.env.AVE_TRANSCRIPT_PAGES === "1" && process.env.AVE_TRANSCRIPT_INDEX === "1";
}

function failure(error: unknown): PageFailure {
  if (error instanceof TranscriptIndexError) {
    if (error.code === "scope") return { ok: false, error: "unauthorized-frame" };
    return { ok: false, error: error.code === "corrupt" ? "stale" : error.code };
  }
  return { ok: false, error: error instanceof Error && error.name === "AbortError" ? "cancelled" : "unavailable" };
}

export class TranscriptPageService {
  private leases = new Map<string, Lease>();
  private pending = new Set<Waiter>();
  private flights = new Map<string, Work>();
  private pages = new Map<string, { session: string; body: PageBody; bytes: number }>();
  private watch?: ReturnType<typeof setInterval>;

  constructor(private readonly readRange = projectPage) {}

  private end(waiter: Waiter) {
    waiter.stop.abort();
    this.pending.delete(waiter);
  }

  private retire(lease: Lease, notify = true) {
    if (!this.leases.delete(lease.handle)) return;
    const { handle, version, owner, snapshot } = lease;
    lease.stop.abort();
    lease.dispose();
    for (const waiter of this.pending) if (waiter.lease === lease) this.end(waiter);
    for (const [key, cached] of this.pages) if (cached.session === lease.session) this.pages.delete(key);
    if (!this.leases.size) {
      clearInterval(this.watch);
      this.watch = undefined;
    }
    if (snapshot) {
      try { release(snapshot); } catch { /* A lost pin is already unusable. */ }
    }
    try {
      if (notify && owner.current()) owner.notify({ kind: "invalidated", handle, version, chatGroupId: owner.group });
    } catch { /* A closing document can lose its channel after the final ownership check. */ }
  }

  invalidate(document?: AbortSignal, group?: string) {
    for (const lease of this.leases.values()) {
      if ((!document || lease.owner.document === document) && (!group || group === lease.owner.group)) this.retire(lease);
    }
  }

  private verify(lease: Lease, artifacts?: PageBody["artifacts"]) {
    try {
      check(pagesEnabled() && !lease.stop.signal.aborted && lease.owner.current(), "stale");
      const current = lease.owner.admit(lease.open);
      check(current && current.repository === lease.admitted.repository && current.limit === lease.admitted.limit &&
        current.timeline === lease.admitted.timeline && current.active === lease.admitted.active &&
        lease.pii === isPiiRedactionEnabled(), "stale");
      if (lease.snapshot) verifySnapshot(lease.snapshot);
      // Acknowledgement releases transport credit only. Mounted content remains
      // dependent on both the verified bytes and their validation metadata.
      if (artifacts) for (const [path, version] of artifacts) {
        const previous = lease.artifacts.get(path);
        check(!previous || same(previous, version), "stale");
        lease.artifacts.set(path, version);
      }
      check(lease.artifacts.size <= 1024, "resource");
      for (const [path, version] of lease.artifacts) {
        check(lstatSync(dirname(path), { throwIfNoEntry: false })?.isDirectory()
          && same(version, sourceVersion(path)), "stale");
      }
    } catch (error) {
      this.retire(lease);
      throw error;
    }
  }

  private async acquire(owner: PageOwner, open: PageRequests["open"]) {
    const { sessionId, surface, requestId } = open;
    const same = [...this.leases.values()].filter(l => l.owner.document === owner.document);
    check(this.leases.size < MAX_HANDLES && same.length < 16 && same.filter(l => !l.snapshot).length < 2, "resource");
    check(!same.some(l => l.open.requestId === requestId), "cursor");
    const admitted = owner.admit(open);
    check(admitted, "scope");
    const session = sessionId;
    const family = JSON.stringify(surface);
    const lease: Lease = {
      owner, open, admitted, handle: randomId(), version: randomId(), session, pii: isPiiRedactionEnabled(),
      stop: new AbortController(), watermark: 0, cursors: new Map(), used: new Set(), artifacts: new Map(), dispose() {},
    };
    this.leases.set(lease.handle, lease);
    const close = () => this.retire(lease, false);
    try {
      owner.document.addEventListener("abort", close, { once: true });
      // The group receives live payloads. Open and the first foreground receipt
      // split one bounded window of identities without replaying private details.
      const pendingEvents: NonNullable<PageBinding["pendingEvents"]> = [];
      lease.pendingEvents = pendingEvents;
      let sent = 0;
      const sub = admitted.timeline?.subscribe(event => {
        if (event.cursor <= lease.watermark) return;
        if (!lease.pendingEvents) return this.retire(lease);
        if (sent + lease.pendingEvents.length === MAX_PENDING_EVENTS) {
          if (lease.snapshot) return this.retire(lease);
          lease.stop.abort(new TranscriptIndexError("resource"));
          return;
        }
        lease.pendingEvents.push({ cursor: event.cursor, emittedAt: event.emittedAt, kind: event.event.kind });
      }, { conversationId: sessionId, replay: "none" });
      lease.dispose = () => {
        owner.document.removeEventListener("abort", close);
        sub?.unsubscribe();
      };
      lease.watermark = admitted.timeline?.read(sessionId).latestCursor ?? 0;
      const covered = pendingEvents.findLastIndex(({ cursor }) => cursor <= lease.watermark);
      pendingEvents.splice(0, covered + 1);
      this.verify(lease);
      const snapshot = await ensureIndex({ repository: admitted.repository, sessionId, family },
        lease.stop.signal, bytes => {
          this.verify(lease);
          owner.notify({ kind: "building", chatGroupId: owner.group, requestId, bytes });
        });
      if (lease.stop.signal.aborted) {
        release(snapshot);
        lease.stop.signal.throwIfAborted();
      }
      lease.snapshot = snapshot;
      lease.version = digest(Buffer.from(JSON.stringify([session, family, snapshot.generation, snapshot.commit,
        lease.pii, admitted.limit]))).slice(0, 32);
      this.verify(lease);
      // External replacement, deletion and ownership revocation can also happen without a renderer request.
      this.watch ??= setInterval(() => {
        for (const item of this.leases.values()) {
          try { this.verify(item); } catch { /* verify retired the lease */ }
        }
      }, 1000).unref();
      sent = pendingEvents.length;
      return { handle: lease.handle, version: lease.version, watermark: lease.watermark,
        ...(sent ? { pendingEvents: pendingEvents.splice(0) } : {}), state: "ready" as const };
    } catch (error) {
      close();
      throw error;
    }
  }

  private reserve(lease: Lease, requestId: string, speculative = false) {
    check(!lease.used.has(requestId), "cursor");
    check(lease.used.size < 4096, "resource");
    const peers = [...this.pending].filter(w => w.lease.owner.document === lease.owner.document);
    check(peers.filter(w => w.speculative === speculative).length < (speculative ? 1 : 2), "resource");
    if (!speculative && (this.pending.size + 1) * PAGE_BYTES > 16 * MIB) {
      const victim = [...this.pending].find(w => w.speculative);
      if (victim) this.end(victim);
    }
    check((this.pending.size + 1) * PAGE_BYTES <= 16 * MIB, "resource");
    const waiter = { lease, requestId, speculative, stop: new AbortController(), delivered: false };
    this.pending.add(waiter);
    lease.used.add(requestId);
    return waiter;
  }

  private issue(lease: Lease, range: PageRange) {
    if (lease.cursors.size >= MAX_CURSORS) lease.cursors.delete(lease.cursors.keys().next().value ?? "");
    const cursor = randomId();
    lease.cursors.set(cursor, range);
    return cursor;
  }

  private remember(key: string, session: string, body: PageBody) {
    const bytes = body.payload.byteLength + 2048;
    let total = bytes, own = bytes;
    for (const page of this.pages.values()) {
      total += page.bytes;
      if (page.session === session) own += page.bytes;
    }
    if (own > 32 * MIB || total > 96 * MIB) {
      for (const w of this.pending) if (w.speculative) this.end(w);
      for (const [id, page] of this.pages) {
        if (own <= 32 * MIB && total <= 96 * MIB) break;
        if (page.session !== session && total <= 96 * MIB) continue;
        this.pages.delete(id);
        total -= page.bytes;
        if (page.session === session) own -= page.bytes;
      }
    }
    this.pages.set(key, { session, bytes, body });
  }

  private async shared(waiter: Waiter, range: PageRange) {
    const { lease } = waiter;
    const key = JSON.stringify([lease.session, lease.version, lease.admitted.active ? lease.handle : "", range]);
    const hit = this.pages.get(key);
    if (hit) {
      this.pages.delete(key);
      this.pages.set(key, hit);
      return hit.body;
    }
    let flight = this.flights.get(key);
    if (!flight) {
      const waiters = new Set<Waiter>();
      const promise = yieldToHost().then(() => {
        for (const candidate of waiters) {
          if (candidate.stop.signal.aborted) continue;
          const live = candidate.lease;
          try { this.verify(live); } catch { continue; }
          if (!live.snapshot) continue;
          const body = this.readRange(live.snapshot, range,
            live.open.surface.kind === "child" ? live.admitted.repository : undefined);
          this.verify(live);
          if (body.cacheable && !live.admitted.active) this.remember(key, live.session, body);
          return body;
        }
        throw new DOMException("Cancelled", "AbortError");
      }).finally(() => this.flights.delete(key));
      flight = { promise, waiters };
      this.flights.set(key, flight);
    }
    flight.waiters.add(waiter);
    try { return await flight.promise; } finally { flight.waiters.delete(waiter); }
  }

  private async read(lease: Lease, snapshot: Snapshot, request: PageRequests["read"]) {
    const { direction } = request.range;
    const limit = Math.min(lease.admitted.limit ?? snapshot.rows, snapshot.rows);
    const range = request.range.direction === "latest" ? { direction, boundary: limit, limit }
      : lease.cursors.get(request.range.cursor);
    check(range && range.direction === direction, "cursor");
    const waiter = this.reserve(lease, request.requestId, request.speculative);
    try {
      const body = await this.shared(waiter, range);
      waiter.stop.signal.throwIfAborted();
      this.verify(lease, body.artifacts);
      const { start, end } = body.header;
      waiter.delivered = true;
      return pageEnvelope(body, request, lease.admitted.active,
        start || body.header.preceding.schedules ? this.issue(lease, {
          direction: "before", boundary: start, limit, scheduleBoundary: body.header.preceding.schedules,
        }) : undefined,
        end < limit || body.scheduleEnd < body.scheduleLimit ? this.issue(lease, {
          direction: "after", boundary: end, limit, scheduleBoundary: body.scheduleEnd,
        }) : undefined);
    } catch (error) {
      this.end(waiter);
      throw error;
    }
  }

  private async find(lease: Lease, snapshot: Snapshot, request: PageRequests["locate"]) {
    const waiter = this.reserve(lease, request.requestId);
    try {
      const { target } = request;
      const limit = Math.min(lease.admitted.limit ?? snapshot.rows, snapshot.rows);
      const gone = { kind: "gone" as const };
      const address = target.kind === "checkpoint" ? accessTranscript(snapshot, reader => {
        const entry = lease.admitted.repository.loadSessionMetadata(lease.open.sessionId)?.checkpoints
          ?.find(item => item.compactNum === target.compactNum);
        if (!entry || !Number.isSafeInteger(entry.messageCountAtTrigger)) return gone;
        const ordinal = entry.messageCountAtTrigger - 1;
        if (ordinal < 0 || ordinal >= limit) return gone;
        const row = reader.dir.at("rows", ordinal);
        reader.message(row);
        return { kind: "address" as const, turn: get(row, 32), ordinal };
      }) : accessTranscript(snapshot, reader => new Cursors().locate(reader,
        "messageId" in target ? { messageId: target.messageId, occurrence: target.occurrence } : target));
      waiter.stop.signal.throwIfAborted();
      this.verify(lease);
      if (address.kind === "gone" || address.ordinal >= limit) return gone;
      return { ...address, cursor: this.issue(lease, { direction: "around", boundary: address.ordinal, limit }) };
    } finally { this.end(waiter); }
  }

  async dispatch(owner: PageOwner, action: keyof PageRequests, input: unknown) {
    try {
      if (!pagesEnabled()) {
        this.invalidate();
        return { ok: false, error: "disabled" } as const;
      }
      check(owner.current(), "scope");
      const parsed = pageRequests[action].safeParse(input);
      if (!parsed.success) return { ok: false, error: "invalid-request" } as const;
      const data = parsed.data as PageRequests[keyof PageRequests];
      if ("surface" in data) return await this.acquire(owner, data);
      const ok = { ok: true } as const;
      const owns = (l: Lease) => l.owner.document === owner.document && l.owner.group === owner.group;
      if (!("handle" in data)) {
        for (const l of this.leases.values()) if (owns(l) && l.open.requestId === data.requestId) this.retire(l);
        return ok;
      }
      const lease = this.leases.get(data.handle);
      if (!lease && action === "close") return ok;
      check(lease && owns(lease) && lease.version === data.version && lease.snapshot, "stale");
      if (action === "close") {
        this.retire(lease, false);
        return ok;
      }
      this.verify(lease);
      if ("range" in data) return await this.read(lease, lease.snapshot, data);
      if ("target" in data) return await this.find(lease, lease.snapshot, data);
      if ("requestId" in data) {
        const waiter = [...this.pending].find(w => w.lease === lease && w.requestId === data.requestId);
        if (action === "ack") check(waiter?.delivered, "stale");
        if (waiter) this.end(waiter);
        if (action === "ack" && !waiter?.speculative) {
          const pendingEvents = lease.pendingEvents;
          lease.pendingEvents = undefined;
          if (pendingEvents?.length) return { ...ok, pendingEvents };
        }
      }
      return ok;
    } catch (error) { return failure(error); }
  }
}
