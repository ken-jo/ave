// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { deferred } from "../../../../__tests__/support/deferred.js";
import type { PageChange, PageRequests, TranscriptPages } from "../../../../shared/transcript-pages.js";
import { TranscriptStore } from "../../state/transcript-store.js";
import { useTranscriptPages } from "../use-transcript-pages.js";

vi.mock("../../../../i18n/react.js", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

const selection = { sessionId: "aaaaaaaa-1111-4222-8333-444444444444", surface: { kind: "saved" as const } };
const binding = { handle: "1".repeat(32), version: "2".repeat(32) };

function emptyPage({ handle, version, requestId }: PageRequests["read"], active = false) {
  const page = { handle, version, requestId, start: 0, end: 0, entries: [], active, schedules: [],
    preceding: { entries: 0, users: 0, answers: 0, stars: 0, schedules: 0 },
    previousAnswer: false, continuesTurn: false, continuesAfter: false };
  return new Uint8Array(new TextEncoder().encode(JSON.stringify(page)));
}

function pageBytes(request: PageRequests["read"], start: number, options: { schedulesBefore?: number; scheduleOnly?: boolean; active?: boolean } = {}) {
  const { handle, version, requestId, range } = request;
  const rank = options.schedulesBefore ?? 0;
  const entries = options.scheduleOnly ? [] : [{
    kind: "message", ordinal: start, turn: start, order: 0, dependencies: [],
    message: { index: start, messageId: String(start), role: "user", content: `question ${start}` },
  }];
  const schedules = options.scheduleOnly ? [{ ordinal: start, recordedAt: rank, kind: "large-block" }] : [];
  return new Uint8Array(new TextEncoder().encode(JSON.stringify({
    handle, version, requestId, start, end: start + entries.length, entries, schedules, active: !!options.active,
    before: start || rank ? "a".repeat(32) : undefined,
    after: range.direction === "before" ? "b".repeat(32) : undefined,
    preceding: { entries: start, users: start, answers: 0, stars: start, schedules: rank },
    previousAnswer: false, continuesTurn: false, continuesAfter: false,
  })));
}

function savedApi(read: TranscriptPages["read"]) {
  const api: TranscriptPages = {
    onChanged: () => () => {},
    async open() { return { ...binding, watermark: 0, state: "ready" }; },
    read,
    async ack() { return { ok: true }; },
    async locate() { return { kind: "gone" }; },
    async cancel() { return { ok: true }; },
    async close() { return { ok: true }; },
  };
  return api;
}

function pageWindow(view: ReturnType<typeof useTranscriptPages>) {
  if (view?.state !== "ready" || !view.window) throw new Error("Missing read-only page window");
  return view.window;
}

it("shares deeply frozen rows without sharing per-view state", async () => {
  const api = savedApi(async request => pageBytes(request, 0));
  const views = [new TranscriptStore(api, document, () => {}), new TranscriptStore(api, document, () => {})];
  try {
    for (const view of views) await view.open(selection);
    const [first, second] = await Promise.all(views.map(view => view.read({ direction: "latest" })));
    if ("error" in first || "error" in second) throw new Error("Expected two pages");
    expect(first.entries).toBe(second.entries);
    expect(first.preceding).not.toBe(second.preceding);
    const entry = second.entries[0];
    if (entry.kind !== "message") throw new Error("Expected a message");
    for (const part of [second, second.entries, entry, entry.message, entry.dependencies, second.preceding, second.schedules]) {
      expect(Object.isFrozen(part)).toBe(true);
    }
  } finally {
    for (const view of views) view.close();
  }
});

it("reads only on opt-in, serializes edge requests and releases and revisits the opposite edge", async () => {
  const read = vi.fn(async (request: PageRequests["read"]) => pageBytes(request, request.range.direction === "before" ? 0 : 1));
  const api = savedApi(read);
  const hook = renderHook((enabled: boolean) => useTranscriptPages(api, enabled ? selection : undefined), { initialProps: false });
  expect(read).not.toHaveBeenCalled();
  hook.rerender(true);
  await waitFor(() => expect(hook.result.current?.state).toBe("ready"));
  const latest = pageWindow(hook.result.current);
  await act(async () => { await Promise.all([latest.load("before"), latest.load("before")]); });
  const joined = pageWindow(hook.result.current);
  expect(joined.pages.map(page => page.start)).toEqual([0, 1]);
  expect(joined.pages[1]).toBe(latest.pages[0]);
  act(() => joined.retain(joined.pages[0], joined.pages[0]));
  const earlier = pageWindow(hook.result.current);
  expect(earlier.pages).toEqual([joined.pages[0]]);
  await act(async () => { await earlier.load("before"); await earlier.load("after"); });
  expect(pageWindow(hook.result.current).pages.map(page => page.start)).toEqual([0, 1]);
  expect(read.mock.calls.map(([request]) => request.range)).toEqual([
    { direction: "latest" }, { direction: "before", cursor: "a".repeat(32) }, { direction: "after", cursor: "b".repeat(32) },
  ]);
  hook.unmount();
  await latest.load("before");
  expect(read).toHaveBeenCalledTimes(3);
});

it("uses absolute schedule ranks when several deliveries have the same message boundary", async () => {
  let remaining = 2;
  const api = savedApi(async request => pageBytes(request, 0, {
    schedulesBefore: remaining--, scheduleOnly: request.range.direction === "before",
  }));
  const hook = renderHook(() => useTranscriptPages(api, selection));
  await waitFor(() => expect(hook.result.current?.state).toBe("ready"));
  await act(async () => { await pageWindow(hook.result.current).load("before"); });
  await act(async () => { await pageWindow(hook.result.current).load("before"); });
  expect(pageWindow(hook.result.current).pages.map(page => page.preceding.schedules)).toEqual([0, 1, 2]);
  hook.unmount();
});

it.each(["messages", "schedules"])("retires a non-contiguous %s range instead of displaying a partial join", async gap => {
  const api = savedApi(async request => request.range.direction === "latest" ? pageBytes(request, 2)
    : pageBytes(request, gap === "messages" ? 0 : 1, { schedulesBefore: gap === "schedules" ? 1 : 0 }));
  const close = vi.spyOn(api, "close");
  const hook = renderHook(() => useTranscriptPages(api, selection));
  await waitFor(() => expect(hook.result.current?.state).toBe("ready"));
  await act(async () => { await pageWindow(hook.result.current).load("before"); });
  expect(hook.result.current?.state).toBe("unavailable");
  expect(close).toHaveBeenCalledExactlyOnceWith(binding);
  hook.unmount();
});

it("fills a visible viewport within the initial delivery budget and loads more only on demand", async () => {
  let start = 4;
  const read = vi.fn(async (request: PageRequests["read"]) => pageBytes(request, start--));
  const api = savedApi(read);
  const root = document.createElement("div");
  const viewport = { current: root };
  let height = 400;
  Object.defineProperties(root, { clientHeight: { value: 400 }, scrollHeight: { get: () => height } });
  const hook = renderHook(() => useTranscriptPages(api, selection, viewport));
  await waitFor(() => expect(pageWindow(hook.result.current).pages).toHaveLength(3));
  expect(read).toHaveBeenCalledTimes(3);
  await act(async () => { root.dispatchEvent(new WheelEvent("wheel", { deltaY: -10 })); });
  expect(pageWindow(hook.result.current).pages.map(page => page.start)).toEqual([1, 2, 3, 4]);
  height = 1_600;
  root.scrollTop = 600;
  await act(async () => { root.dispatchEvent(new Event("scroll")); });
  expect(read).toHaveBeenCalledTimes(4);
  root.scrollTop = 30;
  await act(async () => { root.dispatchEvent(new Event("scroll")); });
  expect(pageWindow(hook.result.current).pages[0].start).toBe(0);
  hook.unmount();
});

it("cancels an earlier read and discards the whole window when its revision is invalidated", async () => {
  const earlier = deferred<Uint8Array>();
  let invalidate: () => void = () => { throw new Error("No subscription"); };
  const api = savedApi(async request => request.range.direction === "latest" ? pageBytes(request, 1) : earlier.promise);
  api.onChanged = listener => {
    invalidate = () => listener({ ...binding, kind: "invalidated", chatGroupId: "main" });
    return () => {};
  };
  const cancel = vi.spyOn(api, "cancel");
  const close = vi.spyOn(api, "close");
  const hook = renderHook(() => useTranscriptPages(api, selection));
  await waitFor(() => expect(hook.result.current?.state).toBe("ready"));
  const window = pageWindow(hook.result.current);
  await act(async () => {
    const pending = window.load("before");
    invalidate();
    earlier.resolve(new Uint8Array(0));
    await pending;
  });
  expect(hook.result.current?.state).toBe("unavailable");
  expect(cancel).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledExactlyOnceWith(binding);
  hook.unmount();
});

it("keeps verified pages on pressure and never requests another page for a live binding", async () => {
  const api = savedApi(async request => request.range.direction === "latest" ? pageBytes(request, 1)
    : { ok: false, error: "resource" });
  const hook = renderHook(() => useTranscriptPages(api, selection));
  await waitFor(() => expect(hook.result.current?.state).toBe("ready"));
  const latest = pageWindow(hook.result.current);
  await act(async () => { await latest.load("before"); });
  expect(pageWindow(hook.result.current)).toMatchObject({ pages: latest.pages, limited: true });
  hook.unmount();
  const active = savedApi(async request => pageBytes(request, 1, { active: true }));
  const current = renderHook(() => useTranscriptPages(active, selection));
  await waitFor(() => expect(current.result.current?.state).toBe("ready"));
  expect(current.result.current).not.toHaveProperty("window");
  current.unmount();
});

it("cancels a building request and closes a late binding without reading its latest page", async () => {
  const read = vi.fn(async (request: PageRequests["read"]) => emptyPage(request));
  const api = savedApi(read);
  const opening = deferred<Awaited<ReturnType<TranscriptPages["open"]>>>();
  api.open = () => opening.promise;
  const cancel = vi.spyOn(api, "cancel");
  const close = vi.spyOn(api, "close");
  const hook = renderHook(() => useTranscriptPages(api, selection));
  const view = hook.result.current;
  if (view?.state !== "building") throw new Error("Missing progress");
  act(() => view.cancel());
  await act(async () => { opening.resolve({ ...binding, watermark: 0, state: "ready" }); await opening.promise; });
  expect(hook.result.current?.state).toBe("cancelled");
  expect(cancel).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledExactlyOnceWith(binding);
  expect(read).not.toHaveBeenCalled();
  hook.unmount();
});

it("subscribes before open, validates and acknowledges receipt, and drops a retired view", async () => {
  const order: string[] = [];
  const pendingEvents = [{ cursor: 8, emittedAt: 100, kind: "assistant.text.delta" }];
  const duringRead = [{ cursor: 9, emittedAt: 101, kind: "assistant.reasoning.delta" }];
  let send: (change: PageChange) => void = () => {};
  const close = vi.fn(async () => ({ ok: true as const }));
  const api: TranscriptPages = {
    onChanged(listener) { order.push("subscribe"); send = listener; return () => order.push("unsubscribe"); },
    async open() { order.push("open"); return { ...binding, watermark: 7, pendingEvents, state: "ready" }; },
    async read(request) {
      order.push("read");
      return emptyPage(request);
    },
    async ack() { order.push("ack"); return { ok: true, pendingEvents: duringRead }; },
    async locate() { return { kind: "gone" }; },
    cancel: vi.fn(async () => ({ ok: true as const })), close,
  };
  const hook = renderHook(() => useTranscriptPages(api, selection));
  await waitFor(() => expect(hook.result.current?.state).toBe("ready"));
  expect(order).toEqual(["subscribe", "open", "read", "ack"]);
  expect(hook.result.current).toMatchObject({ watermark: 7, pendingEvents: [...pendingEvents, ...duringRead] });
  act(() => send({ ...binding, kind: "invalidated", chatGroupId: "main" }));
  expect(hook.result.current).toEqual({ state: "unavailable", message: "app.sessionLoadFailed" });
  expect(order.at(-1)).toBe("unsubscribe");
  hook.unmount();
  expect(close).toHaveBeenCalledExactlyOnceWith(binding);
});

it("retires a live binding when a read is cancelled after acknowledgement drains its events", async () => {
  const controller = new AbortController();
  const invalidated = vi.fn();
  const close = vi.fn(async () => ({ ok: true as const }));
  const live = { ...selection, surface: { kind: "live" as const } };
  const fresh = { ...binding, handle: "3".repeat(32) };
  const events = [{ cursor: 8, emittedAt: 100, kind: "assistant.text.delta" }];
  const api: TranscriptPages = {
    onChanged: () => () => {},
    async open() {
      return events.length ? { ...binding, watermark: 7, state: "ready" } : { ...fresh, watermark: 8, state: "ready" };
    },
    async read(request) { return emptyPage(request, true); },
    async ack() {
      const pendingEvents = events.splice(0);
      if (pendingEvents.length) controller.abort();
      return { ok: true, pendingEvents };
    },
    async locate() { return { kind: "gone" }; },
    async cancel() { return { ok: true }; },
    close,
  };
  const store = new TranscriptStore(api, document, invalidated);
  const retry = new TranscriptStore(api, document, invalidated);
  try {
    await store.open(live);
    const range = { direction: "latest" as const };
    expect(await store.read(range, { signal: controller.signal })).toEqual({ ok: false, error: "stale" });
    expect(invalidated).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledExactlyOnceWith(binding);
    expect(await store.read(range)).toEqual({ ok: false, error: "stale" });
    expect(await retry.open(live)).toMatchObject({ ...fresh, watermark: 8 });
    expect(await retry.read(range)).toMatchObject(fresh);
  } finally {
    store.close();
    retry.close();
  }
});

it.each(["child", "live"] as const)("charges mounted %s pages until release or close", async kind => {
  const active = kind === "live";
  const surface = active ? { kind: "live" as const }
    : { kind: "child" as const, scope: "sidebar" as const, originSessionId: "aaaaaaaa-1111-4222-8333-555555555555" };
  const ack = vi.fn(async () => ({ ok: true as const }));
  const cancel = vi.fn(async () => ({ ok: true as const }));
  let sequence = 0;
  const api: TranscriptPages = {
    onChanged: () => () => {},
    async open() { return { ...binding, handle: String(++sequence).repeat(32), watermark: 0, state: "ready" }; },
    async read({ handle, version, requestId }) {
      const page = { handle, version, requestId, active, start: 0, end: 1, schedules: [],
        entries: [{ ordinal: 0, turn: 0, order: 0, kind: "message", dependencies: [],
          message: { role: "user", index: 0, messageId: "q", content: "x".repeat(500 * 1024) } }],
        preceding: { entries: 0, users: 0, answers: 0, stars: 0, schedules: 0 },
        previousAnswer: false, continuesTurn: false, continuesAfter: false };
      return new Uint8Array(new TextEncoder().encode(JSON.stringify(page)));
    },
    async locate() { return { kind: "gone" }; },
    async close() { return { ok: true }; },
    ack, cancel,
  };
  const views = Array.from({ length: 4 }, () => new TranscriptStore(api, document, () => {}));
  const read = (i: number) => views[i].read({ direction: "latest" });
  try {
    for (const view of views) await view.open({ sessionId: selection.sessionId, surface });
    const first = await read(0);
    if ("error" in first) throw new Error(first.error);
    for (const i of [1, 2]) expect(await read(i)).toMatchObject({ active });
    expect(await read(3)).toEqual({ ok: false, error: "resource" });
    expect(ack).toHaveBeenCalledTimes(3);
    expect(cancel).toHaveBeenCalledTimes(1);
    views[0].release(first);
    expect(await read(3)).toMatchObject({ active });
    views[1].close();
    expect(await read(0)).toMatchObject({ active });
  } finally {
    for (const view of views) view.close();
  }
});
