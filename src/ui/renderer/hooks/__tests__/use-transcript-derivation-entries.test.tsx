import "../../../../../test/renderer/setup.js";
import { renderHook } from "@testing-library/react";
import { expect, it } from "vitest";
import type { ChatEntry } from "../../../../lib/chat-stream-state.js";
import { useTranscriptDerivationEntries } from "../use-transcript-derivation-entries.js";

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
