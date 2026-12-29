import { act, renderHook } from "@testing-library/react";
import { assert, describe, expect, it, onTestFinished, vi } from "vitest";
import type { ChatEntry } from "../../../../lib/chat-stream-state.js";
import { useSearch, type TranscriptEntriesSource } from "../use-search.js";
import * as search from "../../state/transcript-find.js";
import * as payload from "../../utils/tool-payload-format.js";

describe("progressive conversation search", () => {
  const history = () => Array.from({ length: 390 }, (_, i): ChatEntry => ({
    kind: "user", text: i === 1 || i === 270 ? "Needle" : "other", messageId: String(i),
  }));

  function open(rows: ChatEntry[]) {
    const frames = vi.spyOn(window, "requestAnimationFrame").mockReturnValue(1);
    onTestFinished(() => frames.mockRestore());
    const hook = renderHook((entries: ChatEntry[]) => useSearch(entries), { initialProps: rows });
    act(() => hook.result.current.changeQuery("needle"));
    const next = () => {
      const frame = frames.mock.calls.at(-1);
      assert.exists(frame);
      act(() => frame[0](0));
    };
    return { ...hook, next };
  }

  it("searches each turn once and keeps published results immutable across frames", () => {
    const makeFinder = search.transcriptFinder;
    const visited = vi.fn();
    const spy = vi.spyOn(search, "transcriptFinder").mockImplementation((...args) => {
      const find = makeFinder(...args);
      return turn => { visited(); return find(turn); };
    });
    onTestFinished(() => spy.mockRestore());
    const { result, next } = open(history());
    const { matches, matchSet } = result.current;
    expect(matches).toEqual([1]);
    expect(result.current.progress).toBe(32);
    next();
    expect(result.current.matches).toBe(matches);
    expect(result.current.matchSet).toBe(matchSet);
    next();
    expect(result.current.matches).toEqual([1, 270]);
    expect(matches).toEqual([1]);
    expect(matchSet).toEqual(new Set([1]));
    next();
    expect(result.current.progress).toBeUndefined();
    expect(visited).toHaveBeenCalledTimes(390);
  });

  it("rechecks earlier hits on edits, prepend, rewind, case changes and session switches", () => {
    const rows = history();
    const { result, rerender, next } = open(rows);
    next();
    const edited = rows.slice();
    edited[1] = { kind: "user", text: "gone" };
    edited[3] = { kind: "user", text: "needle" };
    rerender(edited);
    expect(result.current.matches).toEqual([3]);
    next();
    expect(result.current.matches).toEqual([3, 270]);
    act(() => result.current.toggleCase());
    expect(result.current.matches).toEqual([3]);
    rerender([{ kind: "user", text: "needle" }, ...edited]);
    expect(result.current.matches).toEqual([0, 4]);
    rerender(edited.slice(0, 2));
    expect(result.current.matches).toEqual([]);
    rerender([{ kind: "user", text: "new session needle" }]);
    expect(result.current.matchSet).toEqual(new Set([0]));
  });

  it.each(["close", "clear", "switch"])("drops the old page before navigating a short search after %s", action => {
    const { result, rerender, next } = open(history());
    next();
    next();
    expect(result.current.matches).toEqual([1, 270]);
    expect(result.current.progress).toBeDefined();
    act(() => result.current.jumpToMatch(1));
    if (action === "close") act(() => result.current.closeOverlay());
    if (action === "clear") act(() => result.current.changeQuery(""));
    rerender([{ kind: "user", text: "needle" }, { kind: "assistant", text: "another needle" }]);
    if (action !== "switch") {
      expect(result.current.matches).toEqual([]);
      act(() => result.current.changeQuery("needle"));
    }
    expect(result.current.progress).toBeUndefined();
    expect(result.current.matches).toEqual([0, 1]);
    expect(result.current.matchIdx).toBe(action === "switch" ? 1 : 0);
    act(() => result.current.nextMatch());
    expect(result.current.matchIdx).toBe(action === "switch" ? 0 : 1);
    act(() => result.current.prevMatch());
    expect(result.current.matchIdx).toBe(action === "switch" ? 1 : 0);
    rerender(history());
    expect(result.current.matches).toEqual([1]);
    expect(result.current.progress).toBe(32);
  });

  it("releases the old page when a replacement search has no hits across a session switch", () => {
    const { result, rerender, next } = open(history());
    next();
    act(() => result.current.changeQuery("elsewhere"));
    expect(result.current.matches).toEqual([]);
    rerender([{ kind: "user", text: "new conversation" }]);
    expect(result.current.progress).toBeUndefined();
    expect(result.current.matchSet.size).toBe(0);
    act(() => result.current.nextMatch());
    expect(result.current.matchIdx).toBe(0);
    rerender([{ kind: "user", text: "elsewhere" }]);
    expect(result.current.matches).toEqual([0]);
  });
});

describe("useSearch processing visibility", () => {
  it("reuses tool hits and misses during streaming while rechecking replacements and search options", () => {
    const format = vi.spyOn(payload, "formatToolPayloadValue");
    onTestFinished(() => format.mockRestore());
    const group = (id: string, result: string, status: "running" | "done" = "done"): ChatEntry => ({
      kind: "tool_group", groupId: id, groupIds: [id], status,
      tools: [{ toolUseId: id, name: "inspect", displayOrder: 0, status, result }],
    });
    const user: ChatEntry = { kind: "user", text: "inspect" };
    const answer = (text: string): ChatEntry => ({ kind: "assistant", phase: "final", text, streaming: true });
    const hit = group("a", '{"key":"Needle"}');
    const miss = group("b", "other");
    const running = group("c", "needle", "running");
    const { result, rerender } = renderHook(
      (rows: ChatEntry[]) => useSearch(rows, { streaming: true }),
      { initialProps: [user, hit, miss, running, answer("first")] },
    );
    act(() => result.current.changeQuery("needle"));
    expect(format).not.toHaveBeenCalled();
    act(() => result.current.toggleExtended());
    expect(result.current.matches).toEqual([1]);
    expect(format).toHaveBeenCalledTimes(2);

    rerender([user, miss, hit, running, answer("needle")]);
    expect(result.current.matches).toEqual([2, 4]);
    expect(format).toHaveBeenCalledTimes(2);

    rerender([user, miss, hit, group("c", "needle"), answer("updated")]);
    expect(result.current.matches).toEqual([2, 3]);
    expect(format).toHaveBeenCalledTimes(3);
    act(() => result.current.toggleCase());
    expect(result.current.matches).toEqual([3]);
    act(() => result.current.changeQuery("other"));
    expect(result.current.matches).toEqual([1]);
    act(() => result.current.toggleExtended());
    expect(result.current.matches).toEqual([]);
  });

  const entries: ChatEntry[] = [
    { kind: "user", text: "visibility needle user" },
    { kind: "assistant", text: "visibility needle intermediate" },
    { kind: "reasoning", text: "visibility needle reasoning" },
    {
      kind: "tool_group",
      groupId: "search-tool",
      groupIds: ["search-tool"],
      status: "done",
      tools: [{ toolUseId: "search-tool", name: "inspect", displayOrder: 0, status: "done" }],
    },
    { kind: "assistant", text: "visibility needle final" },
  ];

  it("indexes only the processing rows visible at each detail level without changing their indices", () => {
    const originalEntries = structuredClone(entries);
    for (const entry of entries) Object.freeze(entry);
    Object.freeze(entries);

    const { result, rerender } = renderHook(
      ({ level }: { level: "tools" | "reasoning" | "full" }) => useSearch(entries, {
        processingDisplayLevel: level,
        streaming: false,
      }),
      { initialProps: { level: "tools" } as { level: "tools" | "reasoning" | "full" } },
    );

    act(() => result.current.changeQuery("visibility needle"));
    expect(result.current.matches).toEqual([0, 4]);

    rerender({ level: "reasoning" });
    expect(result.current.matches).toEqual([0, 2, 4]);

    rerender({ level: "full" });
    expect(result.current.matches).toEqual([0, 1, 2, 4]);
    expect(entries).toEqual(originalEntries);
  });

  it.each(["tools", "reasoning", "full"] as const)(
    "keeps status, system, interrupted, and final assistant rows searchable at %s detail",
    (processingDisplayLevel) => {
      const retainedEntries: ChatEntry[] = [
        { kind: "user", text: "question" },
        { kind: "assistant", text: "retry status", phase: "status" },
        { kind: "assistant", text: "stream error", phase: "work", systemNotice: "stream-error" },
        { kind: "assistant", text: "interrupted response", phase: "work", interrupted: true },
        { kind: "assistant", text: "final answer", phase: "final" },
      ];
      for (const entry of retainedEntries) Object.freeze(entry);
      Object.freeze(retainedEntries);

      const { result } = renderHook(() => useSearch(retainedEntries, {
        processingDisplayLevel,
        streaming: false,
      }));

      for (const [query, index] of [
        ["retry status", 1],
        ["stream error", 2],
        ["interrupted response", 3],
        ["final answer", 4],
      ] as const) {
        act(() => result.current.changeQuery(query));
        expect(result.current.matches).toEqual([index]);
      }
    },
  );

  it("does not index active reasoning or the header-only provider status", () => {
    const activeEntries: ChatEntry[] = [
      { kind: "user", text: "question" },
      { kind: "assistant", text: "retry status", phase: "status", streaming: true },
      { kind: "reasoning", text: "hidden active thought", streaming: true },
    ];
    const { result } = renderHook(() => useSearch(activeEntries, {
      processingDisplayLevel: "full",
      streaming: true,
    }));

    act(() => result.current.changeQuery("status"));
    expect(result.current.matches).toEqual([]);
    act(() => result.current.changeQuery("thought"));
    expect(result.current.matches).toEqual([]);
  });
});

describe("useSearch lazy transcript subscription", () => {
  function createEntriesSource(initial: readonly ChatEntry[] = []) {
    let current = initial;
    const listeners = new Set<() => void>();
    const subscribe = vi.fn((listener: () => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    });
    const source: TranscriptEntriesSource = {
      subscribe,
      read: () => current,
    };
    const push = (next: readonly ChatEntry[]) => {
      current = next;
      for (const listener of listeners) listener();
    };
    return { source, subscribe, push, listenerCount: () => listeners.size };
  }

  it("does not subscribe or re-render on streamed updates while query is empty, then tracks live deltas once searching", () => {
    const stream = createEntriesSource([{ kind: "user", text: "prompt" }]);
    let renders = 0;
    const { result } = renderHook(() => {
      renders += 1;
      return useSearch(stream.source, { streaming: true });
    });

    const rendersBeforeStream = renders;
    expect(stream.subscribe).not.toHaveBeenCalled();
    expect(stream.listenerCount()).toBe(0);

    // Stream deltas while search is closed — host must not re-render.
    act(() => {
      for (let i = 1; i <= 20; i++) {
        stream.push([{ kind: "user", text: "prompt" }, { kind: "assistant", text: `chunk-${i}`, streaming: true }]);
      }
    });
    expect(renders).toBe(rendersBeforeStream);
    expect(stream.subscribe).not.toHaveBeenCalled();

    // Opening the overlay with an empty query still avoids per-token renders.
    act(() => result.current.openOverlay());
    const rendersWhenOpenEmpty = renders;
    act(() => {
      stream.push([{ kind: "user", text: "prompt" }, { kind: "assistant", text: "still empty query", streaming: true }]);
    });
    expect(renders).toBe(rendersWhenOpenEmpty);
    expect(stream.listenerCount()).toBe(0);

    // Entering a query subscribes immediately and follows live streaming deltas.
    act(() => result.current.changeQuery("needle"));
    expect(stream.listenerCount()).toBe(1);
    expect(result.current.matches).toEqual([]);

    const matchedEntries: ChatEntry[] = [
      { kind: "user", text: "prompt" },
      { kind: "assistant", text: "found needle here", streaming: true },
    ];
    act(() => stream.push(matchedEntries));
    expect(result.current.matches).toEqual([1]);
    expect(result.current.entries).toBe(matchedEntries);

    // Closing search clears the query and detaches the streaming subscription.
    act(() => result.current.closeOverlay());
    expect(stream.listenerCount()).toBe(0);
    const rendersAfterClose = renders;
    act(() => {
      stream.push([{ kind: "user", text: "prompt" }, { kind: "assistant", text: "post-close delta", streaming: true }]);
    });
    expect(renders).toBe(rendersAfterClose);
  });
});
