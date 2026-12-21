// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { PageChange, TranscriptPages } from "../../../../shared/transcript-pages.js";
import { useTranscriptPages } from "../use-transcript-pages.js";

vi.mock("../../../../i18n/react.js", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

const selection = { sessionId: "aaaaaaaa-1111-4222-8333-444444444444", surface: { kind: "saved" as const } };
const binding = { handle: "1".repeat(32), version: "2".repeat(32) };

it("subscribes before open, validates and acknowledges receipt, and drops a retired view", async () => {
  const order: string[] = [];
  const pendingEvents = [{ cursor: 8, emittedAt: 100, kind: "assistant.text.delta" }];
  let send: (change: PageChange) => void = () => {};
  const close = vi.fn(async () => ({ ok: true as const }));
  const api: TranscriptPages = {
    onChanged(listener) { order.push("subscribe"); send = listener; return () => order.push("unsubscribe"); },
    async open() { order.push("open"); return { ...binding, watermark: 7, pendingEvents, state: "ready" }; },
    async read({ requestId }) {
      order.push("read");
      const page = { ...binding, requestId, start: 0, end: 0, entries: [], active: false, schedules: [],
        preceding: { entries: 0, users: 0, answers: 0, stars: 0, schedules: 0 },
        previousAnswer: false, continuesTurn: false, continuesAfter: false };
      return new Uint8Array(new TextEncoder().encode(JSON.stringify(page)));
    },
    async ack() { order.push("ack"); return { ok: true }; },
    async locate() { return { kind: "gone" }; },
    cancel: vi.fn(async () => ({ ok: true as const })), close,
  };
  const hook = renderHook(() => useTranscriptPages(api, selection));
  await waitFor(() => expect(hook.result.current?.state).toBe("ready"));
  expect(order).toEqual(["subscribe", "open", "read", "ack"]);
  expect(hook.result.current).toMatchObject({ watermark: 7, pendingEvents });
  act(() => send({ ...binding, kind: "invalidated", chatGroupId: "main" }));
  expect(hook.result.current).toEqual({ state: "unavailable", message: "app.sessionLoadFailed" });
  expect(order.at(-1)).toBe("unsubscribe");
  hook.unmount();
  expect(close).toHaveBeenCalledExactlyOnceWith(binding);
});
