// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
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
