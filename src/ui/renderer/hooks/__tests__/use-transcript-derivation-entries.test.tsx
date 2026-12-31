import "../../../../../test/renderer/setup.js";
import { renderHook } from "@testing-library/react";
import { expect, it } from "vitest";
import type { ChatEntry } from "../../../../lib/chat-stream-state.js";
import { useTranscriptDerivationEntries } from "../use-transcript-derivation-entries.js";
import { useContextBudget, useContextUsage } from "../use-context-budget.js";

it("checks immutable history once per frame and refreshes a corrected carrier before an unchanged tail", () => {
  const prefix: ChatEntry[] = Array.from({ length: 512 }, () => ({ kind: "assistant", text: "old" }));
  const first: ChatEntry[] = [
    ...prefix, { kind: "context_usage", tokensIn: 42, source: "compact-estimate" },
    { kind: "assistant", streaming: true, text: "a" },
  ];
  const hook = renderHook((entries: ChatEntry[]) => ({
    cost: useContextUsage(entries, true).contextCarrierTokens,
    ring: useContextBudget({ entries, contextWindow: 400_000 }).usedTokens,
    preview: useTranscriptDerivationEntries(entries, ["tool_group"]),
  }), { initialProps: first });
  let reads = 0;
  const next = first.slice();
  next[next.length - 1] = { kind: "assistant", streaming: true, text: "ab" };
  hook.rerender(new Proxy(next, {
    get(target, key, receiver) {
      if (key === "0") reads++;
      return Reflect.get(target, key, receiver);
    },
  }));
  expect(reads).toBe(1);
  expect(hook.result.current.preview).toBe(first);
  expect(hook.result.current.ring).toBe(42);
  const corrected = next.slice();
  corrected[prefix.length] = { kind: "context_usage", tokensIn: 0, source: "compact-estimate" };
  hook.rerender(corrected);
  expect(hook.result.current.ring).toBe(0);
  expect(hook.result.current.cost).toBe(0);
  hook.rerender(prefix);
  expect(hook.result.current.cost).toBeNull();
  hook.unmount();
});

it("releases a discarded history page even when it contained no tracked rows", () => {
  const live: ChatEntry[] = [{ kind: "user", text: "latest" }];
  const complete: ChatEntry[] = [{ kind: "assistant", text: "old answer" }, ...live];
  const hook = renderHook((entries: ChatEntry[]) => useTranscriptDerivationEntries(entries, ["turn_summary"]),
    { initialProps: complete });
  hook.rerender(live);
  expect(hook.result.current).toBe(live);
  const nextPage: ChatEntry[] = [{ kind: "user", text: "another page" }];
  hook.rerender(nextPage);
  expect(hook.result.current).toBe(nextPage);
  hook.unmount();
});

it("drops completed payloads on a same-length swap without a user or any tracked row", () => {
  const resume: ChatEntry = { kind: "assistant", text: "shared header" };
  const original: ChatEntry[] = [resume, { kind: "assistant", text: "x".repeat(256 * 1024) }];
  const hook = renderHook((entries: ChatEntry[]) => useTranscriptDerivationEntries(entries, ["turn_summary"]),
    { initialProps: original });
  const tools: ChatEntry[] = [resume, { kind: "tool_group", status: "done", groupId: "g", groupIds: ["g"], tools: [] }];
  hook.rerender(tools);
  expect(hook.result.current).toBe(tools);
  const replaced: ChatEntry[] = [resume, { kind: "assistant", text: "new page" }];
  hook.rerender(replaced);
  expect(hook.result.current).toBe(replaced);
  hook.unmount();
});

it("compares a streaming edit once, including when later renders use a new list of the same kinds", () => {
  const first: ChatEntry[] = [{ kind: "assistant", streaming: true, text: "a" }];
  let reads = 0;
  const updated = new Proxy<ChatEntry[]>([{ kind: "assistant", streaming: true, text: "ab" }], {
    get(target, key, receiver) {
      if (key === "0") reads++;
      return Reflect.get(target, key, receiver);
    },
  });
  const hook = renderHook(({ rows, kind }: { rows: ChatEntry[]; kind: ChatEntry["kind"] }) =>
    useTranscriptDerivationEntries(rows, [kind]), { initialProps: { rows: first, kind: "user" as ChatEntry["kind"] } });
  hook.rerender({ rows: updated, kind: "user" });
  expect(hook.result.current).toBe(first);
  expect(reads).toBeGreaterThan(0);
  reads = 0;
  hook.rerender({ rows: updated, kind: "user" });
  expect(reads).toBe(0);
  hook.rerender({ rows: updated, kind: "assistant" });
  expect(hook.result.current).toBe(updated);
  const changed: ChatEntry[] = [{ kind: "assistant", streaming: true, text: "abc" }];
  hook.rerender({ rows: changed, kind: "assistant" });
  expect(hook.result.current).toBe(changed);
  hook.unmount();
});
