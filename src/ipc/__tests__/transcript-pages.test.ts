import { createHash } from "node:crypto";
import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { serialize } from "node:v8";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { question, SESSION_ID, transcriptFixture } from "../../__tests__/support/transcript-index.js";
import { createPlatformConversationTimeline } from "../../engine/conversation-platform-protocol.js";
import { projectPage, pageEnvelope } from "../../memory/transcript-page-reader.js";
import { randomId } from "../../memory/transcript-index-format.js";
import { initPiiRedactionPolicy } from "../../shared/dlp.js";
import { scheduleRunKey } from "../../shared/routines-types.js";
import { MAX_PENDING_EVENTS, PAGE_BYTES, pageBinding, pageSchema, type PageRequests } from "../../shared/transcript-pages.js";
import { type PageOwner, TranscriptPageService } from "../transcript-page-service.js";

const fixture = transcriptFixture();
const latest = { direction: "latest" } as const;
const readRange = vi.fn(projectPage);
let service: TranscriptPageService;
beforeEach(() => {
  vi.stubEnv("AVE_TRANSCRIPT_PAGES", "1");
  service = new TranscriptPageService(readRange.mockClear());
});
afterEach(() => {
  service.invalidate();
  initPiiRedactionPolicy(() => false);
});

function client(document = new AbortController(), group = "main") {
  const { sessions } = fixture();
  const notify = vi.fn();
  const owner: PageOwner = {
    document: document.signal, group, current: () => !document.signal.aborted, notify,
    admit: () => ({ repository: sessions, active: false }),
  };
  const invoke = (action: keyof PageRequests, data: unknown) => service.dispatch(owner, action, data);
  const open = async () => {
    const { handle, version } = pageBinding.parse(await invoke("open", {
      sessionId: SESSION_ID, requestId: randomId(), surface: { kind: "saved" },
    }));
    return { handle, version };
  };
  return { invoke, open, owner, document, notify };
}

function decode(value: unknown) {
  expect(value).toBeInstanceOf(Uint8Array);
  if (!(value instanceof Uint8Array)) throw new Error("Missing page");
  expect(value.byteLength).toBe(value.buffer.byteLength);
  expect(serialize(value).length).toBeLessThanOrEqual(PAGE_BYTES);
  return pageSchema.parse(JSON.parse(new TextDecoder().decode(value)));
}

it("isolates document, group, cursor direction and request identity, including cached hits", async () => {
  fixture().write(Array.from({ length: 20 }, (_, i) => question(`m${i}`)));
  const view = client(), other = client(view.document, "other");
  const binding = await view.open();
  const req = { ...binding, range: latest, requestId: randomId() };
  for (const peer of [client(), other]) expect(await peer.invoke("read", req)).toMatchObject({ error: "stale" });
  const page = decode(await view.invoke("read", req));
  expect(page).toMatchObject({ start: 4, end: 20, preceding: { users: 4, entries: 4 } });
  expect(await view.invoke("read", req)).toMatchObject({ error: "cursor" });
  const range = { direction: "before", cursor: page.before };
  expect(await other.invoke("read", { ...await other.open(), range, requestId: randomId() })).toMatchObject({ error: "cursor" });
  expect(await view.invoke("read", { ...binding, range: { ...range, direction: "after" }, requestId: randomId() })).toMatchObject({ error: "cursor" });
  const prev = decode(await view.invoke("read", { ...binding, range, requestId: randomId() }));
  expect([prev.start, prev.end]).toEqual([0, 4]);
  expect(await view.invoke("read", { ...req, requestId: randomId() })).toMatchObject({ error: "resource" });
  expect(await view.invoke("ack", { ...binding, requestId: req.requestId })).toEqual({ ok: true });
  decode(await view.invoke("read", { ...req, requestId: randomId() }));
  expect(readRange).toHaveBeenCalledTimes(2);
  view.document.abort();
  expect(await client().invoke("read", req)).toMatchObject({ error: "stale" });
});

it("carries saved summary counts through the reopened transcript page", async () => {
  await fixture().sessions.saveSession(SESSION_ID, [
    {
      role: "user", content: "recap", meta: {
        compactBoundary: true,
        checkpointMeta: { removedMessages: 7, freedTokens: 100, summaryCounts: { summarized: 4, dropped: 3 } },
      },
    },
    question("continue"),
  ]);
  const view = client();
  const page = decode(await view.invoke("read", { ...await view.open(), range: latest, requestId: randomId() }));
  expect(page.entries).toEqual(expect.arrayContaining([expect.objectContaining({
    message: expect.objectContaining({
      checkpointMeta: expect.objectContaining({ summaryCounts: { summarized: 4, dropped: 3 } }),
    }),
  })]));
});

function liveClient() {
  const { write, sessions } = fixture();
  write([question("q")]);
  const timeline = createPlatformConversationTimeline();
  const publish = () => timeline.publish({ conversationId: SESSION_ID, event: { kind: "assistant.text.delta", text: "live" } });
  const view = client();
  view.owner.admit = () => ({ repository: sessions, active: true, timeline });
  const open = () => view.invoke("open", { sessionId: SESSION_ID, requestId: randomId(), surface: { kind: "live" } });
  return { view, timeline, publish, open };
}

it("reconciles a delta after binding and retires the revision only after acknowledgement", async () => {
  const { view, timeline, publish, open } = liveClient();
  const watermark = publish().cursor;
  const pending = open();
  const pendingEvents = [publish(), timeline.publish({ conversationId: SESSION_ID,
    event: { kind: "assistant.reasoning.delta", ownerDetail: { text: "private" } } })]
    .map(({ cursor, emittedAt, event }) => ({ cursor, emittedAt, kind: event.kind }));
  const opened = pageBinding.parse(await pending);
  expect(opened.watermark).toBe(watermark);
  expect(opened).toHaveProperty("pendingEvents", pendingEvents);
  const { handle, version } = opened;
  const ticket = { handle, version, requestId: randomId() };
  const { cursor, emittedAt, event } = publish();
  expect(decode(await view.invoke("read", { ...ticket, range: latest })).active).toBe(true);
  expect(await view.invoke("ack", ticket)).toEqual({ ok: true, pendingEvents: [{ cursor, emittedAt, kind: event.kind }] });
  publish();
  expect(view.notify).toHaveBeenCalledWith(expect.objectContaining({ kind: "invalidated", handle, version }));
  expect(timeline.subscriberCount()).toBe(0);
});

it("reconciles a steady stream across open, read and receipt within one bounded window", async () => {
  const { view, timeline, publish, open } = liveClient();
  const stream = (count: number) => Array.from({ length: count }, () => {
    const { cursor, emittedAt, event } = publish();
    return { cursor, emittedAt, kind: event.kind };
  });
  const opening = open();
  const early = stream(16);
  const { handle, version, pendingEvents } = pageBinding.parse(await opening);
  expect(pendingEvents).toEqual(early);
  const ticket = { handle, version, requestId: randomId() };
  const later = stream(16);
  const reading = view.invoke("read", { ...ticket, range: latest });
  later.push(...stream(16));
  expect(decode(await reading).active).toBe(true);
  later.push(...stream(MAX_PENDING_EVENTS - early.length - later.length));
  expect(await view.invoke("ack", ticket)).toEqual({ ok: true, pendingEvents: later });
  expect(timeline.subscriberCount()).toBe(1);
  publish();
  expect(timeline.subscriberCount()).toBe(0);
});

it("counts events already sent with the binding against the limit until receipt", async () => {
  const { view, timeline, publish, open } = liveClient();
  const opening = open();
  publish();
  const { handle, version } = pageBinding.parse(await opening);
  const ticket = { handle, version, requestId: randomId() };
  decode(await view.invoke("read", { ...ticket, range: latest }));
  for (let i = 1; i < MAX_PENDING_EVENTS; i++) publish();
  expect(timeline.subscriberCount()).toBe(1);
  publish();
  expect(timeline.subscriberCount()).toBe(0);
  expect(await view.invoke("ack", ticket)).toMatchObject({ error: "stale" });
});

it("rejects a live acquisition that exceeds the bounded event window and releases its subscription", async () => {
  const { timeline, publish, open } = liveClient();
  const pending = open();
  for (let i = 0; i <= MAX_PENDING_EVENTS; i++) publish();
  expect(await pending).toMatchObject({ error: "resource" });
  expect(timeline.subscriberCount()).toBe(0);
});

it("keeps the shared read alive for three waiters after cancellation and bounds speculative credit", async () => {
  fixture().write([question("one")]);
  const views = [client(), client(), client(), client()];
  const leases = await Promise.all(views.map(view => view.open()));
  const requests = leases.map(binding => ({ ...binding, requestId: randomId() }));
  const work = views.map((view, i) => view.invoke("read", { ...requests[i], range: latest }));
  await views[0].invoke("cancel", requests[0]);
  const [first, ...pages] = await Promise.all(work);
  expect(first).toMatchObject({ error: "cancelled" });
  for (const reply of pages) expect(decode(reply).entries).toHaveLength(1);
  expect(readRange).toHaveBeenCalledTimes(1);
  const prefetch = () => views[0].invoke("read", { ...leases[0], requestId: randomId(), range: latest, speculative: true });
  decode(await prefetch());
  expect(await prefetch()).toMatchObject({ error: "resource" });
});

it("retires deliveries on revocation, policy change, replacement and document loss", async () => {
  fixture().write([question("one")]);
  for (const change of ["revoke", "privacy", "replace", "navigate"]) {
    const view = client();
    const binding = await view.open();
    const req = { ...binding, range: latest, requestId: randomId() };
    const work = view.invoke("read", req);
    if (change === "revoke") view.owner.admit = () => undefined;
    if (change === "privacy") initPiiRedactionPolicy(() => true);
    if (change === "replace") fixture().write([question("different")]);
    if (change === "navigate") view.document.abort();
    expect(await work).toMatchObject({ ok: false });
    if (change !== "navigate") expect(view.notify).toHaveBeenCalledWith(expect.objectContaining({ kind: "invalidated", ...binding }));
    expect(await view.invoke("close", binding)).toMatchObject(change === "navigate" ? { ok: false } : { ok: true });
  }
});

it("joins verdict-first, duplicate calls, late verdict and no-start fallback across pages in original order", async () => {
  const review = (messageId: string, status: string, toolUseId = "tool") => ({
    role: "tool_result", toolUseId, content: "done", meta: { messageId, permissionReview: { status } },
  });
  const call = (messageId: string) => ({ role: "assistant", content: "", meta: { messageId },
    toolCalls: [{ name: "read", id: "tool", input: {} }] });
  const gap = (prefix: string) => Array.from({ length: 18 }, (_, i) => question(prefix + i));
  fixture().write([question("q"), review("first", "reviewing"), ...gap("a"), call("start"),
    ...gap("b"), call("again"), ...gap("c"), review("last", "failed"), review("fallback", "needs_approval", "other")]);
  const view = client(), binding = await view.open();
  for (const messageId of ["first", "start", "again", "last", "fallback"]) {
    const position = await view.invoke("locate", { ...binding, requestId: randomId(), target: { kind: "message", messageId } });
    if (!("cursor" in position)) throw new Error("Missing address");
    const requestId = randomId();
    const page = decode(await view.invoke("read", { ...binding, requestId, range: { direction: "around", cursor: position.cursor } }));
    const entry = page.entries[position.ordinal - page.start];
    expect(entry).toMatchObject({ kind: "message", dependencies: [messageId === "fallback"
      ? { toolUseId: "other", hasRow: true, verdict: { status: "needs_approval" } }
      : { toolUseId: "tool", hasRow: true, firstReview: 1, lastReview: 58, verdict: { status: "failed" } }] });
    await view.invoke("ack", { ...binding, requestId });
  }
});

it("keeps a small start and its masked verdict across an oversized result body", async () => {
  const toolUseId = "tool-한";
  const secret = "abcdef0123456789";
  fixture().write([question("q"), { role: "assistant", content: "", meta: { messageId: "start" },
    toolCalls: [{ name: "read", id: toolUseId, input: {} }] },
    { role: "tool_result", content: ('"meta":{}\\').repeat(PAGE_BYTES), toolUseId,
      meta: { messageId: "result", permissionReview: { status: "failed", verdictLevel: "high", reason: `Blocked Bearer ${secret}` } } }]);
  const view = client(), binding = await view.open();
  const result = decode(await view.invoke("read", { ...binding, requestId: randomId(), range: latest }));
  const start = decode(await view.invoke("read", { ...binding, requestId: randomId(),
    range: { direction: "before", cursor: result.before } }));
  const dependencies = [{ toolUseId, hasRow: true, firstReview: 2, lastReview: 2, revision: 2,
    verdict: { status: "failed", verdictLevel: "high", reason: expect.stringContaining("Blocked") } }];
  expect(start.entries.at(-1)).toMatchObject({ kind: "message", message: { messageId: "start" }, dependencies });
  expect(result.entries).toMatchObject([{ kind: "large-block", ordinal: 2, dependencies }]);
  expect(JSON.stringify([start, result])).not.toContain(secret);
});

it.each([false, true])("keeps both calls on an orphaned start beside an oversized result (prior verdict: %s)", async prior => {
  const { dir, write } = fixture();
  const folder = join(dir, "sessions", SESSION_ID);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "turn-inflight.json"), JSON.stringify({ v: 1, startedAt: 42 }));
  const earlier = prior ? [{ role: "tool_result", toolUseId: "pending", content: "",
    meta: { messageId: "review", permissionReview: { status: "needs_approval" } } }] : [];
  write([question("q"), ...earlier, { role: "assistant", content: "", meta: { messageId: "start" },
    toolCalls: ["finished", "pending"].map(id => ({ id, name: "read", input: {} })) },
    { role: "tool_result", toolUseId: "finished", content: "x".repeat(PAGE_BYTES),
      meta: { messageId: "result", permissionReview: { status: "failed" } } }]);
  const view = client(), binding = await view.open();
  const position = await view.invoke("locate", { ...binding, requestId: randomId(), target: { kind: "message", messageId: "start" } });
  if (!("cursor" in position)) throw new Error("Missing start");
  const page = decode(await view.invoke("read", { ...binding, requestId: randomId(),
    range: { direction: "around", cursor: position.cursor } }));
  expect(page.entries[position.ordinal - page.start]).toMatchObject({
    kind: "message", message: { messageId: "start" }, dependencies: [
      { toolUseId: "finished", hasRow: true, revision: position.ordinal + 1, verdict: { status: "failed" } },
      { toolUseId: "pending", hasRow: true, revision: position.ordinal + 2,
        ...(prior ? { firstReview: 1, lastReview: 1, verdict: { status: "needs_approval" } } : {}) },
    ],
  });
});

it("masks whole secrets across source blocks, round-trips Unicode and describes oversized metadata", async () => {
  initPiiRedactionPolicy(() => true);
  const secret = "abcdef0123456789";
  const result = { role: "tool_result", toolUseId: "x", content: "", meta: { messageId: "result" } };
  const lead = JSON.stringify(question("q")).length + 2 + JSON.stringify(result).indexOf('"content":""') + 11;
  result.content = `${" ".repeat(65536 - lead - 10)}Bearer ${secret} 한😀 user@example.org`;
  fixture().write([question("q"), result, { ...question("big"), meta: { messageId: "big", displayText: "a".repeat(PAGE_BYTES) } }]);
  const view = client(), binding = await view.open();
  const page = decode(await view.invoke("read", { ...binding, range: latest, requestId: randomId() }));
  expect(page.entries).toMatchObject([{ kind: "large-block" }]);
  const earlier = decode(await view.invoke("read", { ...binding, requestId: randomId(), range: { direction: "before", cursor: page.before } }));
  const text = JSON.stringify(earlier);
  expect(text).toContain("한😀");
  expect(text).not.toContain(secret);
  expect(text).not.toContain("user@example.org");
});

it("traverses a single oversized turn without skipping an ordinal or losing its display offset", async () => {
  const messages = Array.from({ length: 600 }, (_, i) => ({ role: "assistant", content: "a", meta: { messageId: `a${i}` } }));
  fixture().write([question("first"), ...messages]);
  const view = client(), binding = await view.open();
  let range: PageRequests["read"]["range"] = latest;
  let end = 601;
  do {
    const ticket = { ...binding, requestId: randomId() };
    const page = decode(await view.invoke("read", { ...ticket, range }));
    expect(page.end).toBe(end);
    expect(page.start).toBe(page.preceding.entries);
    expect(page.entries.length).toBeLessThanOrEqual(256);
    expect(page.continuesTurn).toBe(page.start > 0);
    end = page.start;
    await view.invoke("ack", ticket);
    if (!page.before) break;
    range = { direction: "before", cursor: page.before };
  } while (end);
  expect(end).toBe(0);
});

function schedule(title: string) {
  const run = { routineId: "daily", firedAt: "2026-01-01T00:00:00Z", status: "done" };
  return { kind: "schedule-run", id: scheduleRunKey(run.routineId, run.firedAt), recordedAt: 5, title, run };
}

it("budgets a trailing schedule with a full message range and traverses both ways", async () => {
  const messages = Array.from({ length: 255 }, (_, i) => ({ role: "assistant", content: "a", meta: { messageId: `a${i}` } }));
  fixture().write([question("q"), ...messages, schedule("last")]);
  const view = client(), binding = await view.open();
  const read = async (range: unknown) => {
    const ticket = { ...binding, requestId: randomId() };
    const page = decode(await view.invoke("read", { ...ticket, range }));
    expect(await view.invoke("ack", ticket)).toEqual({ ok: true });
    return page;
  };
  const tail = await read(latest);
  expect(tail).toMatchObject({ start: 1, end: 256, schedules: [{ ordinal: 256, title: "last" }] });
  const first = await read({ direction: "before", cursor: tail.before });
  expect(first).toMatchObject({ start: 0, end: 1, schedules: [] });
  const again = await read({ direction: "after", cursor: first.after });
  expect(again.schedules).toEqual(tail.schedules);
  expect(again.entries).toEqual(tail.entries);
});

it("continues through an indivisible schedule and tied schedule-only pages without skipping the locate target", async () => {
  fixture().write([...Array.from({ length: 257 }, (_, i) => schedule(String(i))), schedule("x".repeat(PAGE_BYTES)),
    { ...question("target"), meta: { messageId: "target", createdAt: 10 } }]);
  const view = client(), binding = await view.open();
  const address = await view.invoke("locate", { ...binding, requestId: randomId(), target: { kind: "message", messageId: "target" } });
  if (!("cursor" in address)) throw new Error("Missing address");
  const read = async (direction: string, cursor?: string) => {
    const ticket = { ...binding, requestId: randomId() };
    const page = decode(await view.invoke("read", { ...ticket, range: { direction, cursor } }));
    await view.invoke("ack", ticket);
    return page;
  };
  const target = await read("around", address.cursor);
  expect(target).toMatchObject({ start: 0, end: 1, preceding: { schedules: 258 } });
  const large = await read("before", target.before);
  expect(large).toMatchObject({ start: 0, end: 0, schedules: [{ kind: "large-block", ordinal: 0 }] });
  const middle = await read("before", large.before);
  expect(middle.schedules).toHaveLength(256);
  expect(middle.preceding.schedules).toBe(1);
  const first = await read("before", middle.before);
  expect(first.schedules).toMatchObject([{ title: "0" }]);
  expect((await read("after", first.after)).schedules).toEqual(middle.schedules);
  expect((await read("after", middle.after)).schedules).toEqual(large.schedules);
  expect((await read("after", large.after)).entries).toEqual(target.entries);
});

it.each(["removal", "replacement", "metadata replacement", "removal before acknowledgement"])(
  "retires the first hydrated child delivery on %s", async change => {
  const { write, dir } = fixture();
  const toolUseId = "child-call";
  write([question("q"), { role: "tool_result", toolUseId, content: "[tool_result stripped: sample]",
    meta: { messageId: "child-result" } }]);
  const folder = join(dir, "sessions", SESSION_ID, "tool-results");
  mkdirSync(folder, { recursive: true });
  const hash = (text: string) => createHash("sha256").update(text).digest("hex");
  const key = join(folder, hash(toolUseId).slice(0, 32));
  const content = "sample Bearer abcdef0123456789";
  writeFileSync(`${key}.txt`, content);
  writeFileSync(`${key}.json`, JSON.stringify({ toolUseId, sha256: hash(content),
    truncated: { originalLines: 1, originalTokens: 10, originalBytes: content.length } }));
  const view = client();
  const open = async () => {
    const { handle, version } = pageBinding.parse(await view.invoke("open", { sessionId: SESSION_ID, requestId: randomId(),
      surface: { kind: "child", originSessionId: "aaaaaaaa-1111-4222-8333-555555555555", scope: "sidebar" } }));
    return { handle, version };
  };
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  try {
    const binding = await open();
    const ticket = { ...binding, requestId: randomId() };
    const page = decode(await view.invoke("read", { ...ticket, range: latest }));
    expect(page.entries[1]).toMatchObject({ message: { content: expect.stringContaining("sample") } });
    expect(JSON.stringify(page)).not.toContain("abcdef0123456789");
    const pending = change === "removal before acknowledgement";
    if (!pending) expect(await view.invoke("ack", ticket)).toEqual({ ok: true });
    if (change === "metadata replacement") writeFileSync(`${key}.json`, "{}");
    else if (change === "replacement") writeFileSync(`${key}.txt`, "other");
    else unlinkSync(`${key}.txt`);
    if (pending) expect(await view.invoke("ack", ticket)).toMatchObject({ error: "stale" });
    else vi.advanceTimersByTime(1000);
    expect(view.notify).toHaveBeenCalledWith(expect.objectContaining({ kind: "invalidated", ...binding }));
    expect(await view.invoke("read", { ...binding, range: latest, requestId: randomId() })).toMatchObject({ error: "stale" });
    const fresh = decode(await view.invoke("read", { ...await open(), range: latest, requestId: randomId() }));
    expect(fresh.entries[1]).toMatchObject({ message: { content: "" } });
  } finally {
    service.invalidate();
    vi.useRealTimers();
  }
});

it("rejects a cached delivery credit after policy changes and closes idempotently", async () => {
  fixture().write([question("q")]);
  const view = client(), binding = await view.open();
  const ticket = { ...binding, requestId: randomId() };
  decode(await view.invoke("read", { ...ticket, range: latest }));
  initPiiRedactionPolicy(() => true);
  expect(await view.invoke("ack", ticket)).toMatchObject({ error: "stale" });
  for (let i = 0; i < 2; i++) expect(await view.invoke("close", binding)).toEqual({ ok: true });
});

it("measures the exact byte carrier at the transport limit and one byte on either side", () => {
  const header = { start: 0, end: 0, preceding: { entries: 0, stars: 0, users: 0, answers: 0, schedules: 0 },
    previousAnswer: false, continuesTurn: false, continuesAfter: false };
  const request = { handle: randomId(), version: randomId(), requestId: randomId(), range: latest };
  const carrier = (n: number) => pageEnvelope({ header, cacheable: true, scheduleEnd: 0, scheduleLimit: 0,
    payload: Buffer.from(`,"entries":[],"schedules":[]}${" ".repeat(n)}`) }, request, false);
  const limit = PAGE_BYTES - (serialize(carrier(32000)).length - 32000);
  for (const n of [limit - 1, limit]) expect(serialize(carrier(n)).length).toBe(PAGE_BYTES + n - limit);
  expect(() => carrier(limit + 1)).toThrow();
});
