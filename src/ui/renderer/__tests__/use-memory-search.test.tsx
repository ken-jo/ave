import "../../../../test/renderer/setup.js";
import { describe, it, expect, vi, afterEach } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { useMemorySearch } from "../hooks/use-memory-search.js";
import type { AveApi } from "../types.js";
import { deferred } from "../../../__tests__/support/deferred.js";

function Harness({ api, ...options }: { api: AveApi } & NonNullable<Parameters<typeof useMemorySearch>[2]>) {
  const { query, setQuery, noteResults, sessionResults, sessionGap, sessionsLoading, retrySessions, loading } = useMemorySearch(api, undefined, options);

  return (
    <div>
      <input aria-label="query" value={query} onChange={(e) => setQuery(e.target.value)} />
      <div data-testid="loading">{String(loading)}</div>
      <div data-testid="sessions-loading">{String(sessionsLoading)}</div>
      <div data-testid="notes">{noteResults.map((note) => note.title).join(",")}</div>
      <div data-testid="gap">{sessionGap}</div>
      {retrySessions && <button type="button" onClick={retrySessions}>again</button>}
      <div data-testid="sessions">{sessionResults.map((session) => session.sessionId).join(",")}</div>
    </div>
  );
}

describe("useMemorySearch", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([true, false])("requests a native start only for the initial visible catalog (visible=%s)", async visible => {
    const list = vi.fn().mockResolvedValue([]);
    const api = {
      onMemorySaveResult: vi.fn(() => () => {}),
      memoryGetSummaries: vi.fn().mockResolvedValue({ ok: true, notes: [], entries: [] }),
      memoryGetIndex: vi.fn().mockResolvedValue(""),
      memoryListSessions: list,
    } as unknown as AveApi;
    vi.stubGlobal("avePlatform", { platform: "win32" });
    try {
      await act(async () => { render(<Harness api={api} sessionsVisible={visible} />); });
      expect(list.mock.calls).toEqual(visible ? [[undefined, "search"]] : [[]]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("ignores an older search that resolves after the query is cleared", async () => {
    vi.useFakeTimers();
    let resolveSearch!: (notes: { title: string; excerpt: string }[]) => void;
    const api = {
      onMemorySaveResult: vi.fn(() => () => {}),
      memoryGetSummaries: vi.fn().mockResolvedValue({ ok: true, notes: [{ title: "Current catalog", content: "Current" }], entries: [] }),
      memoryGetIndex: vi.fn().mockResolvedValue(""),
      memoryListSessions: vi.fn().mockResolvedValue([]),
      memorySearchEntries: vi.fn(() => new Promise((resolve) => { resolveSearch = resolve; })),
      memorySearchSessions: vi.fn().mockResolvedValue([]),
    } as unknown as AveApi;
    render(<Harness api={api} />);
    await act(async () => { await Promise.resolve(); });
    fireEvent.change(screen.getByLabelText("query"), { target: { value: "old" } });
    await act(async () => { vi.advanceTimersByTime(200); });
    fireEvent.change(screen.getByLabelText("query"), { target: { value: "" } });
    await act(async () => { resolveSearch([{ title: "Stale search", excerpt: "Old" }]); });
    expect(screen.getByTestId("notes").textContent).toBe("Current catalog");
  });

  it("keeps the newest catalog when change-event reads complete out of order", async () => {
    let notify!: Parameters<AveApi["onMemorySaveResult"]>[0];
    let resolveInitial!: (value: unknown) => void;
    const api = {
      onMemorySaveResult: vi.fn((handler) => { notify = handler; return () => {}; }),
      memoryGetSummaries: vi.fn().mockImplementationOnce(() => new Promise((resolve) => { resolveInitial = resolve; }))
        .mockResolvedValue({ ok: true, notes: [{ title: "Newest catalog", content: "New" }], entries: [] }),
      memoryGetIndex: vi.fn().mockResolvedValue(""),
      memoryListSessions: vi.fn().mockResolvedValue([]),
    } as unknown as AveApi;
    render(<Harness api={api} />);
    await act(async () => {
      notify({ sessionId: "session", result: { status: "saved", op: "created", entry: { id: "new", filename: "new.md", title: "Event title", scope: "global" } } });
    });
    await act(async () => { resolveInitial({ ok: true, notes: [{ title: "Old catalog", content: "Old" }], entries: [] }); });
    expect(screen.getByTestId("notes").textContent).toBe("Newest catalog");
  });

  it("queries memorySearchEntries for note results after debounce", async () => {
    vi.useFakeTimers();
    const api = {
      onMemorySaveResult: vi.fn(() => () => {}),
      memoryGetSummaries: vi.fn().mockResolvedValue({ ok: true, notes: [], entries: [] }),
      memoryGetIndex: vi.fn().mockResolvedValue("# Ave Memory Index\n\n## Saved Memories\n- indexed 기억"),
      memoryListSessions: vi.fn().mockResolvedValue([]),
      memorySearchEntries: vi.fn().mockResolvedValue([
        { title: "사용자 기억", excerpt: "본문", updatedAt: "2026-04-20T00:00:00Z" },
      ]),
      memorySearchSessions: vi.fn().mockResolvedValue([
        { sessionId: "session-1", matchedMessage: "본문", timestamp: "2026-04-20T00:00:00Z" },
      ]),
      memorySearchNotes: vi.fn(),
    };

    render(<Harness api={api as unknown as AveApi} />);

    // Initial catalog load runs immediately on mount; subsequent query-driven searches are debounced.
    await act(async () => {
      vi.advanceTimersByTime(300);
      await Promise.resolve();
    });

    await act(async () => {
      fireEvent.change(screen.getByLabelText("query"), { target: { value: "기억" } });
    });

    // Advance past the 200 ms search debounce
    await act(async () => {
      vi.advanceTimersByTime(300);
      await Promise.resolve();
    });

    expect(api.memorySearchEntries).toHaveBeenCalledWith("기억");
    expect(api.memorySearchNotes).not.toHaveBeenCalled();
    expect(screen.getByTestId("notes").textContent).toContain("메모리 인덱스");
    expect(screen.getByTestId("notes").textContent).toContain("사용자 기억");
    expect(screen.getByTestId("sessions").textContent).toContain("session-1");
  });

  it("does not call memorySearchEntries before debounce delay elapses", async () => {
    vi.useFakeTimers();
    const api = {
      onMemorySaveResult: vi.fn(() => () => {}),
      memoryGetSummaries: vi.fn().mockResolvedValue({ ok: true, notes: [], entries: [] }),
      memoryGetIndex: vi.fn().mockResolvedValue(""),
      memoryListSessions: vi.fn().mockResolvedValue([]),
      memorySearchEntries: vi.fn().mockResolvedValue([]),
      memorySearchSessions: vi.fn().mockResolvedValue([]),
      memorySearchNotes: vi.fn(),
    } as unknown as AveApi;

    render(<Harness api={api} />);

    await act(async () => {
      fireEvent.change(screen.getByLabelText("query"), { target: { value: "기억" } });
    });

    // Advance only 100 ms — before the 200 ms debounce
    await act(async () => {
      vi.advanceTimersByTime(100);
    });

    expect(api.memorySearchEntries).not.toHaveBeenCalled();
  });

  function searchApi(memorySearchSessions: unknown): AveApi {
    return {
      onMemorySaveResult: vi.fn(() => () => {}),
      memoryGetSummaries: vi.fn().mockResolvedValue({ ok: true, notes: [], entries: [] }),
      memoryGetIndex: vi.fn().mockResolvedValue(""),
      memoryListSessions: vi.fn().mockResolvedValue([]),
      memorySearchEntries: vi.fn().mockResolvedValue([]),
      memorySearchSessions,
    } as unknown as AveApi;
  }
  const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const type = (value: string) => fireEvent.change(screen.getByLabelText("query"), { target: { value } });
  const shown = (id: string) => screen.getByTestId(id).textContent;
  const found = (sessionId: string) => [{ sessionId, matchedMessage: "", timestamp: "2026-04-20T00:00:00Z" }];

  it("starts only the first visible two-code-point query early and debounces later edits", async () => {
    vi.useFakeTimers();
    const search = vi.fn().mockResolvedValue(found("match"));
    const api = searchApi(search);
    const { rerender } = render(<Harness api={api} sessionsVisible />);
    type(" 🔎 ");
    await pass(50);
    expect(search).not.toHaveBeenCalled();
    type("🔎한");
    await pass(0);
    expect(search.mock.calls).toEqual([["🔎한"]]);
    expect(api.memorySearchEntries).not.toHaveBeenCalled();
    expect(shown("sessions")).toBe("");
    rerender(<Harness api={api} sessionsVisible={false} />);
    rerender(<Harness api={api} sessionsVisible />);
    type("🔎");
    type("🔎하");
    type("🔎한국");
    await pass(199);
    expect(search).toHaveBeenCalledTimes(1);
    await pass(1);
    expect(search.mock.calls).toEqual([["🔎한"], ["🔎한국"]]);
    expect(api.memorySearchEntries).toHaveBeenCalledTimes(1);
    expect(shown("sessions")).toBe("match");
    type("");
    type("다시");
    await pass(0);
    expect(search).toHaveBeenLastCalledWith("다시");
  });

  it("lets an edit use a still-running Windows check without waiting for the typing delay", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("avePlatform", { platform: "win32" });
    try {
      const old = deferred<unknown>();
      const search = vi.fn().mockReturnValueOnce(old.promise).mockResolvedValueOnce(found("latest"));
      render(<Harness api={searchApi(search)} />);
      type("fi");
      await pass(0);
      type("first");
      await pass(0);
      expect(search.mock.calls).toEqual([["fi"], ["first", undefined, "join"]]);
      old.resolve(found("old"));
      await pass(200);
      expect(shown("sessions")).toBe("latest");
      expect(search).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("debounces a Windows edit when the proof already finished and cancels it on another edit", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("avePlatform", { platform: "win32" });
    try {
      const old = deferred<unknown>();
      const search = vi.fn().mockReturnValueOnce(old.promise).mockResolvedValueOnce({ deferred: true }).mockResolvedValueOnce(found("latest"));
      render(<Harness api={searchApi(search)} />);
      type("fi");
      await pass(0);
      type("fir");
      await pass(0);
      old.resolve(found("old"));
      await pass(150);
      type("first");
      await pass(199);
      expect(search.mock.calls).toEqual([["fi"], ["fir", undefined, "join"]]);
      expect(shown("sessions")).toBe("");
      await pass(1);
      expect(search.mock.calls.at(-1)).toEqual(["first"]);
      expect(shown("sessions")).toBe("latest");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([true, false])("an edit keeps the original debounce only when no Windows check was claimed (deferred=%s)", async didDefer => {
    vi.useFakeTimers();
    vi.stubGlobal("avePlatform", { platform: "win32" });
    try {
      const old = deferred<unknown>();
      const search = vi.fn().mockReturnValueOnce(old.promise)
        .mockResolvedValueOnce(didDefer ? { deferred: true } : { unanswered: "off" })
        .mockResolvedValueOnce(found("latest"));
      render(<Harness api={searchApi(search)} />);
      type("fi");
      await pass(0);
      type("first");
      await pass(199);
      expect(search).toHaveBeenCalledTimes(2);
      old.resolve(found("old"));
      await pass(1);
      expect(search).toHaveBeenCalledTimes(didDefer ? 3 : 2);
      expect([shown("sessions"), shown("gap")]).toEqual(didDefer ? ["latest", ""] : ["", "off"]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps a hidden first request debounced and cancels pending work on unmount", async () => {
    vi.useFakeTimers();
    const search = vi.fn().mockResolvedValue([]);
    const api = searchApi(search);
    const { rerender, unmount } = render(<Harness api={api} sessionsVisible={false} />);
    type("word");
    await pass(100);
    rerender(<Harness api={api} sessionsVisible />);
    await pass(99);
    expect(search).not.toHaveBeenCalled();
    await pass(1);
    expect(search).toHaveBeenCalledTimes(1);
    type("other");
    unmount();
    await pass(1_000);
    expect(search).toHaveBeenCalledTimes(1);
  });

  it("drops the previous retry when the same query is typed again before the debounce", async () => {
    vi.useFakeTimers();
    const next = deferred<unknown>();
    const search = vi.fn().mockResolvedValueOnce({ unanswered: "busy" }).mockReturnValue(next.promise);
    render(<Harness api={searchApi(search)} />);
    type("first");
    await pass(200);
    expect(shown("gap")).toBe("busy");
    type("second");
    await pass(25);
    type("first");
    expect([shown("gap"), shown("sessions-loading")]).toEqual(["", "true"]);
    await pass(1_500);
    expect(search.mock.calls).toEqual([["first"], ["first"]]);
    next.resolve(found("current"));
    await pass(1);
    expect(shown("sessions")).toBe("current");
  });

  it("does not reuse a prior answer or its notes completion after a quick edit and undo", async () => {
    vi.useFakeTimers();
    const notes = deferred<unknown>();
    const search = vi.fn().mockResolvedValueOnce(found("previous")).mockResolvedValue(found("current"));
    const api = Object.assign(searchApi(search), {
      memorySearchEntries: vi.fn().mockResolvedValueOnce([]).mockReturnValue(notes.promise),
    });
    render(<Harness api={api} keepNotes />);
    await pass(1);
    type("first");
    await pass(200);
    expect(shown("sessions")).toBe("previous");
    vi.mocked(api.onMemorySaveResult).mockClear();
    type("other");
    type("first");
    expect(api.onMemorySaveResult).not.toHaveBeenCalled();
    expect(shown("sessions")).toBe("");
    await pass(200);
    expect([shown("sessions"), shown("sessions-loading")]).toEqual(["", "true"]);
    notes.resolve([]);
    await pass(1);
    expect(shown("sessions")).toBe("current");
  });

  it.each(["success", "failure"])("keeps a unified search intact after a late catalog %s", async outcome => {
    vi.useFakeTimers();
    const catalog = deferred<unknown>();
    const search = vi.fn().mockResolvedValue(found("current"));
    const api = Object.assign(searchApi(search), {
      memoryListSessions: vi.fn(async () => {
        await catalog.promise;
        if (outcome === "failure") throw new Error("catalog unavailable");
        return [];
      }),
      memorySearchEntries: vi.fn().mockResolvedValue([{ title: "answered", excerpt: "" }]),
    });
    render(<Harness api={api} keepNotes />);
    type("query");
    await pass(200);
    expect(shown("notes")).toBe("answered");
    catalog.resolve(undefined);
    await pass(1);
    await pass(300);
    expect(api.memorySearchEntries).toHaveBeenCalledOnce();
    expect(search).toHaveBeenCalledOnce();
    expect([shown("notes"), shown("sessions")]).toEqual(["answered", "current"]);
  });

  it.each(["busy", "unavailable"] as const)("says that conversations are %s and searches again until they can be read", async (unanswered) => {
    vi.useFakeTimers();
    const search = vi.fn().mockResolvedValueOnce({ unanswered }).mockResolvedValueOnce({ unanswered }).mockResolvedValue(found("found"));
    render(<Harness api={searchApi(search)} />);
    type("word");
    await pass(200);
    expect([shown("gap"), shown("sessions-loading")]).toEqual([unanswered, "false"]);
    await pass(2_000);
    expect(shown("gap")).toBe(unanswered);
    await pass(10_000);
    expect([shown("gap"), shown("sessions")]).toEqual(["", "found"]);
    expect(search).toHaveBeenCalledTimes(3);
    await pass(60_000);
    expect(search).toHaveBeenCalledTimes(3);
  });

  it.each(["busy", "unavailable"] as const)("repeats a search that stays %s with growing pauses, then waits for the user", async (unanswered) => {
    vi.useFakeTimers();
    const at: number[] = [];
    const search = vi.fn(async (): Promise<unknown> => { at.push(Date.now()); return { unanswered }; });
    render(<Harness api={searchApi(search)} />);
    type("word");
    await pass(0); // Commit the first answer before advancing the retry clock.
    for (const pause of [1_000, 2_000, 4_000, 8_000, 16_000]) {
      expect(screen.queryByText("again")).toBeNull();
      await pass(pause);
    }
    expect(at.slice(1).map((time, index) => time - (at[index] ?? 0))).toEqual([1_000, 2_000, 4_000, 8_000, 16_000]);
    await pass(600_000);
    expect(search).toHaveBeenCalledTimes(6);

    search.mockResolvedValue(found("found"));
    fireEvent.click(screen.getByText("again"));
    expect(shown("sessions-loading")).toBe("true");
    await pass(200);
    expect([shown("gap"), shown("sessions")]).toEqual(["", "found"]);
    expect(screen.queryByText("again")).toBeNull();
  });

  it("repeats a search only while its conversations are on screen", async () => {
    vi.useFakeTimers();
    const search = vi.fn().mockResolvedValueOnce({ unanswered: "busy" }).mockResolvedValue(found("found"));
    const api = searchApi(search);
    const { rerender } = render(<Harness api={api} sessionsVisible={false} />);
    type("word");
    await pass(200);
    await pass(60_000);
    expect(search).toHaveBeenCalledTimes(1);
    rerender(<Harness api={api} sessionsVisible />);
    await pass(1_000);
    expect(shown("sessions")).toBe("found");
  });

  it("keeps the notes of a running query when a memory is saved, and shows it once the query is cleared", async () => {
    vi.useFakeTimers();
    let notify!: Parameters<AveApi["onMemorySaveResult"]>[0];
    const search = vi.fn().mockResolvedValue([{ title: "note", excerpt: "" }]);
    const api = Object.assign(searchApi(vi.fn().mockResolvedValue(found("found"))), {
      memorySearchEntries: search,
      onMemorySaveResult: vi.fn((handler: typeof notify) => { notify = handler; return () => {}; }),
    });
    render(<Harness api={api} keepNotes />);
    await pass(1);
    type("word");
    await pass(200);
    search.mockResolvedValue([{ title: "new", excerpt: "" }, { title: "note", excerpt: "" }]);
    vi.mocked(api.memoryGetSummaries).mockClear();
    notify({ sessionId: "session", result: { status: "saved", op: "created", entry: { id: "new", filename: "new.md", title: "New", scope: "global" } } });
    await pass(1_000);
    expect(shown("notes")).toBe("note");
    expect(api.memoryGetSummaries).not.toHaveBeenCalled();
    type("");
    await pass(1);
    expect(api.memoryGetSummaries).toHaveBeenCalledTimes(1);
  });

  it("does not present a failed conversation search as one without matches", async () => {
    vi.useFakeTimers();
    render(<Harness api={searchApi(vi.fn().mockRejectedValue(new Error("failed")))} />);
    type("word");
    await pass(200);
    expect(shown("gap")).toBe("unavailable");
  });

  it("does not search again while indexing is turned off", async () => {
    vi.useFakeTimers();
    const search = vi.fn().mockResolvedValue({ unanswered: "off" });
    render(<Harness api={searchApi(search)} />);
    type("word");
    await pass(200);
    await pass(60_000);
    expect(shown("gap")).toBe("off");
    expect(search).toHaveBeenCalledTimes(1);
  });

  it("stops repeating a search when its query changes or the panel goes away", async () => {
    vi.useFakeTimers();
    const search = vi.fn().mockResolvedValue({ unanswered: "busy" });
    const { unmount } = render(<Harness api={searchApi(search)} />);
    type("old");
    await pass(200);
    type("new");
    expect(shown("gap")).toBe("");
    await pass(5_000);
    expect(search.mock.calls.filter(([query]) => query === "old")).toHaveLength(1);
    unmount();
    const calls = search.mock.calls.length;
    await pass(60_000);
    expect(search).toHaveBeenCalledTimes(calls);
  });

  it("shows notes while conversations are still being searched", async () => {
    vi.useFakeTimers();
    const conversations = deferred<unknown>();
    const api = Object.assign(searchApi(vi.fn(() => conversations.promise)), {
      memorySearchEntries: vi.fn().mockResolvedValue([{ title: "note", excerpt: "" }]),
    });
    render(<Harness api={api} />);
    await pass(1);
    type("word");
    await pass(200);
    expect([shown("notes"), shown("loading"), shown("sessions-loading")]).toEqual(["note", "false", "true"]);
    conversations.resolve(found("found"));
    await pass(1);
    expect([shown("sessions"), shown("sessions-loading")]).toEqual(["found", "false"]);
  });

  it("holds conversations back until the notes are answered", async () => {
    vi.useFakeTimers();
    const notes = deferred<unknown>();
    render(<Harness api={Object.assign(searchApi(vi.fn().mockResolvedValue(found("found"))), { memorySearchEntries: vi.fn(() => notes.promise) })} />);
    await pass(1);
    type("word");
    await pass(200);
    expect([shown("sessions"), shown("sessions-loading")]).toEqual(["", "true"]);
    notes.resolve([]);
    await pass(1);
    expect([shown("sessions"), shown("sessions-loading")]).toEqual(["found", "false"]);
  });

  it("drops the conversations of an older query that answer late", async () => {
    vi.useFakeTimers();
    const answers = { old: deferred<unknown>(), new: deferred<unknown>() };
    render(<Harness api={searchApi(vi.fn((query: "old" | "new") => answers[query].promise))} />);
    await pass(1);
    type("old");
    await pass(200);
    type("new");
    await pass(200);
    answers.old.resolve(found("old"));
    await pass(1);
    expect([shown("sessions"), shown("sessions-loading")]).toEqual(["", "true"]);
    answers.new.resolve(found("new"));
    await pass(1);
    expect(shown("sessions")).toBe("new");
  });

  it("keeps the conversations it found when a saved memory reloads the notes", async () => {
    vi.useFakeTimers();
    let notify!: Parameters<AveApi["onMemorySaveResult"]>[0];
    const search = vi.fn().mockResolvedValue(found("found"));
    render(<Harness api={Object.assign(searchApi(search), {
      onMemorySaveResult: vi.fn((handler: typeof notify) => { notify = handler; return () => {}; }),
    })} />);
    await pass(1);
    type("word");
    await pass(200);
    notify({ sessionId: "session", result: { status: "saved", op: "created", entry: { id: "new", filename: "new.md", title: "New", scope: "global" } } });
    await pass(1_000);
    expect([shown("sessions"), shown("sessions-loading")]).toEqual(["found", "false"]);
    expect(search).toHaveBeenCalledTimes(1);
  });
});
