import { triggerIntersection } from "../../../../../test/renderer/setup.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { UnifiedSearchPanel, type UnifiedSearchPanelProps } from "../UnifiedSearchPanel.js";
import { makeMockAveApi, type MockAveApi } from "../../../../../test/renderer/mock-ave-api.js";
import type { AveApi } from "../../types.js";
import { useSearch } from "../../hooks/use-search.js";
import { SESSION_SEARCH_LIMIT } from "../../../../shared/session-search.js";
import { deferred } from "../../../../__tests__/support/deferred.js";

function asApi(mock: MockAveApi): AveApi {
  return mock as unknown as AveApi;
}

function defaultProps(overrides: Partial<UnifiedSearchPanelProps> = {}): UnifiedSearchPanelProps {
  const { api } = makeMockAveApi({
    sessions: [{ id: "sess-1", title: "검색 세션", modifiedAt: "2026-05-11T00:00:00.000Z" }],
    starred: [{ id: "star-1", sessionId: "sess-1", messageIndex: 2, role: "assistant", text: "중요 즐겨찾기", starredAt: "2026-05-11T00:00:00.000Z" }],
  });
  (api.listRoutines as ReturnType<typeof vi.fn>).mockResolvedValue({ invalid: [], routines: [
    {
      id: "routine-1",
      trigger: "schedule",
      execution: "llm-session",
      title: "뉴스 검색 루틴",
      prePrompt: "아침 뉴스 검색",
      createdAt: "2026-05-11T00:00:00.000Z",
    },
  ] });

  api.memoryGetSummaries.mockResolvedValue({ ok: true, notes: [
    { filename: "memory.md", title: "검색 메모리", content: "메모리 본문", updatedAt: "2026-05-11T00:00:00.000Z" },
  ], entries: [], scopeCounts: { project: 0, global: 1, defaultProject: 0, defaultProjectApplicable: false } });
  (api.memoryListSessions as ReturnType<typeof vi.fn>).mockResolvedValue([
    { sessionId: "sess-2", matchedMessage: "대화 본문 검색", timestamp: "2026-05-11T00:00:00.000Z" },
  ]);
  (api.memorySearchEntries as ReturnType<typeof vi.fn>).mockResolvedValue([
    { title: "검색 메모리", excerpt: "메모리 본문", updatedAt: "2026-05-11T00:00:00.000Z" },
  ]);
  (api.memorySearchSessions as ReturnType<typeof vi.fn>).mockResolvedValue([
    { sessionId: "sess-2", matchedMessage: "대화 본문 검색", timestamp: "2026-05-11T00:00:00.000Z" },
  ]);
  return {
    api: asApi(api),
    open: true,
    query: "검색",
    caseSensitive: false,
    onToggleExtended: vi.fn(),
    entries: [
      { kind: "user", text: "검색 질문" },
      { kind: "assistant", text: "검색 답변" },
    ],
    conversationMatches: [0, 1],
    currentConversationMatch: 0,
    sessions: [{ id: "sess-1", title: "검색 세션", sessionKind: "main", family: "main", modifiedAt: "2026-05-11T00:00:00.000Z" }],
    starred: [{ id: "star-1", sessionId: "sess-1", messageIndex: 2, role: "assistant", text: "중요 즐겨찾기 검색", starredAt: "2026-05-11T00:00:00.000Z" }],
    onChangeQuery: vi.fn(),
    onToggleCase: vi.fn(),
    onNextConversationMatch: vi.fn(),
    onPrevConversationMatch: vi.fn(),
    onJumpToConversationMatch: vi.fn(),
    onOpen: vi.fn(),
    onClose: vi.fn(),
    onLoadSession: vi.fn(),
    onOpenMemoryView: vi.fn(),
    onOpenRoutinesView: vi.fn(),
    ...overrides,
  };
}

describe("UnifiedSearchPanel", () => {
  afterEach(() => { vi.useRealTimers(); });

  it("stops reading titles after eight matches and keeps catalog order and casing rules", async () => {
    const props = defaultProps();
    const trailing = vi.fn(() => "Target last");
    const sessions = Array.from({ length: 10 }, (_, i) => ({
      ...props.sessions[0], id: `session-${i}`,
      get title() { return i === 9 ? trailing() : i === 0 ? "Other" : `Target ${i}`; },
    }));
    const panel = (caseSensitive: boolean) =>
      <UnifiedSearchPanel {...props} sessions={sessions} query=" target " caseSensitive={caseSensitive} />;
    const view = render(panel(false));
    const results = screen.getByTestId("unified-search-results");
    await waitFor(() => expect(results.textContent).toContain("Target 8"));
    expect(results.textContent?.indexOf("Target 1")).toBeLessThan(results.textContent?.indexOf("Target 8") ?? 0);
    expect(trailing).not.toHaveBeenCalled();
    view.rerender(panel(true));
    expect(results.textContent).not.toContain("Target 1");
    expect(trailing).toHaveBeenCalled();
  });

  it("combines conversation, session, starred, routine, and memory results", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    render(<UnifiedSearchPanel {...defaultProps()} />);

    const panel = screen.getByTestId("unified-search-panel");
    expect(panel.getAttribute("role")).toBe("dialog");
    expect(panel.getAttribute("aria-modal")).toBe("false");
    expect(panel.className).toContain("absolute");
    expect(panel.className).toContain("left-1/2");
    expect(screen.getByTestId("unified-search-input")).toBeTruthy();
    expect(screen.getByText("현재 대화")).toBeTruthy();
    expect(screen.getByText("대화 기록")).toBeTruthy();
    expect(screen.getByText("핀")).toBeTruthy();
    expect(screen.queryByLabelText("날짜 선택")).toBeNull();

    // Conversation results can precede the debounced memory search.
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(screen.getByText("루틴")).toBeTruthy();
    expect(screen.getByText("메모리")).toBeTruthy();
    expect(screen.getAllByText(/뉴스/).length).toBeGreaterThan(0);
    expect(screen.getByText("검색 메모리")).toBeTruthy();
  });

  it("keeps Cmd/Ctrl+F conversation navigation wired through the same panel", () => {
    const onNextConversationMatch = vi.fn();
    const onPrevConversationMatch = vi.fn();
    render(<UnifiedSearchPanel {...defaultProps({ onNextConversationMatch, onPrevConversationMatch })} />);

    const input = screen.getByTestId("unified-search-input");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onNextConversationMatch).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    expect(onPrevConversationMatch).toHaveBeenCalledTimes(1);
  });

  it("shows the masked hit during a partial scan and leaves composition keys to the input", () => {
    const props = defaultProps({
      query: "찾기", extended: true, onToggleExtended: vi.fn(), progress: 60,
      entries: [{ kind: "tool_group", groupId: "g", groupIds: ["g"], status: "done",
        tools: [{ name: "read", toolUseId: "t", displayOrder: 0, status: "done", result: `${"x".repeat(3000)}찾기 [masked]` }] }],
      conversationMatches: [0],
    });
    render(<UnifiedSearchPanel {...props} />);
    const input = screen.getByTestId("unified-search-input");
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    fireEvent.keyDown(input, { key: "Escape", isComposing: true });
    expect(props.onNextConversationMatch).not.toHaveBeenCalled();
    expect(props.onClose).not.toHaveBeenCalled();
    expect(screen.getByRole("progressbar").getAttribute("value")).toBe("60");
    fireEvent.click(screen.getByText(/\[masked\]/));
    expect(props.onJumpToConversationMatch).toHaveBeenCalledWith(0);
    fireEvent.click(screen.getByRole("checkbox"));
    expect(props.onToggleExtended).toHaveBeenCalledOnce();
  });

  it("keeps unchanged excerpts through progress updates and rereads a replaced message", () => {
    const read = vi.fn(() => "a Needle in the first row");
    const props = defaultProps({
      query: "needle", progress: 20, conversationMatches: [0],
      entries: [{ kind: "assistant", get text() { return read(); } }],
    });
    const { rerender } = render(<UnifiedSearchPanel {...props} />);
    expect(screen.getByText("Needle", { selector: "mark" })).toBeTruthy();
    read.mockClear();
    const jump = vi.fn();
    rerender(<UnifiedSearchPanel {...props} progress={80} onJumpToConversationMatch={jump}
      entries={[...props.entries, { kind: "user", text: "next needle" }]} conversationMatches={[0, 1]} />);
    expect(read).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("Needle", { selector: "mark" }));
    expect(jump).toHaveBeenCalledWith(0);
    expect(props.onJumpToConversationMatch).not.toHaveBeenCalled();
    rerender(<UnifiedSearchPanel {...props} entries={[{ kind: "assistant", text: "updated NEEDLE" }]} />);
    expect(screen.getByText("NEEDLE", { selector: "mark" })).toBeTruthy();
  });

  it("reuses a bounded search excerpt without formatting the tool again", () => {
    const read = vi.fn(() => `${"x".repeat(2000)}Needle${"y".repeat(2000)}`);
    const props = defaultProps({
      query: "needle", extended: true,
      entries: [{ kind: "tool_group", groupId: "g", groupIds: ["g"], status: "done", tools: [
        { name: "read", toolUseId: "a", displayOrder: 0, status: "done", get result() { return read(); } },
      ] }],
    });
    const { result } = renderHook(() => useSearch(props.entries));
    act(() => {
      result.current.toggleExtended();
      result.current.changeQuery(props.query);
    });
    expect(result.current.matches).toEqual([0]);
    const hit = result.current.excerpts?.get(props.entries[0]);
    expect(hit?.before.length).toBeLessThanOrEqual(61);
    expect(hit?.after.length).toBeLessThan(120);
    read.mockClear();
    render(<UnifiedSearchPanel {...props} conversationMatches={result.current.matches} toolExcerpts={result.current.excerpts} />);
    expect(screen.getByText("Needle", { selector: "mark" })).toBeTruthy();
    expect(read).not.toHaveBeenCalled();
    act(() => result.current.toggleCase());
    expect(result.current.matches).toEqual([]);
  });

  it("matches the full tool query again on case and whitespace changes, not on progress alone", () => {
    const read = vi.fn(() => "Needle first");
    const props = defaultProps({
      query: "needle", extended: true, progress: 20, conversationMatches: [0],
      entries: [{ kind: "tool_group", groupId: "g", groupIds: ["g"], status: "done", tools: [
        { name: "read", toolUseId: "a", displayOrder: 0, status: "done", get result() { return read(); } },
        { name: "read", toolUseId: "b", displayOrder: 1, status: "done", result: "needle second" },
        { name: "read", toolUseId: "c", displayOrder: 2, status: "done", result: "a needle third" },
      ] }],
    });
    const { rerender } = render(<UnifiedSearchPanel {...props} />);
    expect(screen.getByText(/first/)).toBeTruthy();
    read.mockClear();
    rerender(<UnifiedSearchPanel {...props} progress={40} conversationMatches={[0]} />);
    expect(read).not.toHaveBeenCalled();
    rerender(<UnifiedSearchPanel {...props} caseSensitive />);
    expect(screen.getByText(/second/)).toBeTruthy();
    rerender(<UnifiedSearchPanel {...props} caseSensitive query=" needle " />);
    expect(screen.getByText(/third/)).toBeTruthy();
    expect(screen.getByText("needle", { selector: "mark" })).toBeTruthy();
  });

  it("shows a reasoning match and preserves its navigation position", () => {
    const onJumpToConversationMatch = vi.fn();
    render(
      <UnifiedSearchPanel
        {...defaultProps({
          query: "reasoning",
          entries: [
            { kind: "user", text: "question" },
            { kind: "assistant", text: "answer" },
            { kind: "reasoning", text: "reasoning result", streaming: true },
          ],
          conversationMatches: [2],
          currentConversationMatch: 0,
          onJumpToConversationMatch,
        })}
      />,
    );

    expect(screen.getByText("생각 중... · #3")).toBeTruthy();
    const result = screen.getByText("reasoning").closest("button");
    expect(result).toBeTruthy();
    fireEvent.click(result!);
    expect(onJumpToConversationMatch).toHaveBeenCalledWith(0);
  });

  it("loads a selected session result and closes the panel", async () => {
    const onLoadSession = vi.fn();
    const onClose = vi.fn();
    render(<UnifiedSearchPanel {...defaultProps({ onLoadSession, onClose })} />);

    await waitFor(() => expect(screen.getByText("세션 제목")).toBeTruthy());
    const sessionButton = screen.getByText("세션 제목").closest("button");
    expect(sessionButton).toBeTruthy();
    fireEvent.click(sessionButton!);

    expect(onLoadSession).toHaveBeenCalledWith("sess-1");
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it("keeps the panel open when loading a selected session fails", async () => {
    const onLoadSession = vi.fn(async () => false);
    const onClose = vi.fn();
    render(<UnifiedSearchPanel {...defaultProps({ onLoadSession, onClose })} />);

    await waitFor(() => expect(screen.getByText("세션 제목")).toBeTruthy());
    const sessionButton = screen.getByText("세션 제목").closest("button");
    expect(sessionButton).toBeTruthy();
    fireEvent.click(sessionButton!);

    await waitFor(() => expect(onLoadSession).toHaveBeenCalledWith("sess-1"));
    expect(onClose).not.toHaveBeenCalled();
  });

  it.each([["busy", /저장하는 중/], ["unavailable", /지금은 대화를 검색할 수 없습니다/], ["off", /색인이 꺼져/]] as const)(
    "says why conversations cannot be searched (%s) instead of finding nothing", async (unanswered, text) => {
      const props = defaultProps({ query: "nothing else matches", conversationMatches: [], sessions: [], starred: [] });
      vi.mocked(props.api.memorySearchEntries).mockResolvedValue([]);
      vi.mocked(props.api.memorySearchSessions).mockResolvedValue({ unanswered });
      render(<UnifiedSearchPanel {...props} />);
      await waitFor(() => expect(screen.getByRole("status").textContent).toMatch(text));
      expect(screen.getByTestId("unified-search-results").contains(screen.getByRole("status"))).toBe(false);
      expect(screen.queryByText("검색 결과가 없습니다.")).toBeNull();
    });

  it("offers to search again once it no longer does so by itself, and keeps the keyboard there", async () => {
    vi.useFakeTimers();
    try {
      const props = defaultProps();
      vi.mocked(props.api.memorySearchSessions).mockResolvedValue({ unanswered: "busy" });
      render(<UnifiedSearchPanel {...props} />);
      for (const pause of [200, 1_000, 2_000, 4_000, 8_000, 16_000]) await act(async () => { await vi.advanceTimersByTimeAsync(pause); });
      expect(screen.getByRole("status").textContent).toBe("대화를 검색하지 못해 대화 결과가 빠져 있습니다.");
      const retry = screen.getByRole("button", { name: "다시 시도" });
      retry.focus();
      fireEvent.click(retry);
      const status = screen.getByRole("status");
      expect(status.textContent).toBe("대화를 아직 검색하고 있습니다.");
      expect(document.activeElement).toBe(status.parentElement);
    } finally {
      vi.useRealTimers();
    }
  });

  it("publishes the first conversation before the notes debounce and appends late notes below the focused result", async () => {
    vi.useFakeTimers();
    const props = defaultProps();
    const index = deferred<string>();
    vi.mocked(props.api.memoryGetIndex).mockResolvedValueOnce("").mockReturnValueOnce(index.promise);
    vi.mocked(props.api.memorySearchSessions).mockResolvedValue([
      { sessionId: "early", matchedMessage: "빠른 대화", timestamp: "2026-05-11T00:00:00.000Z" },
    ]);
    render(<UnifiedSearchPanel {...props} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(props.api.memorySearchEntries).not.toHaveBeenCalled();
    const first = screen.getByText("빠른 대화").closest("button");
    if (!first) throw new Error("Missing conversation result");
    first.focus();
    const results = within(screen.getByTestId("unified-search-results"));
    const before = results.getAllByRole("button");
    expect(screen.queryByText("검색 메모리")).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(props.api.memorySearchEntries).toHaveBeenCalledOnce();
    expect(screen.queryByText("검색 메모리")).toBeNull();
    await act(async () => { index.resolve(""); });
    expect(document.activeElement).toBe(first);
    expect(results.getAllByRole("button")).toEqual([...before, screen.getByText("검색 메모리").closest("button")]);
    expect(props.api.memorySearchSessions).toHaveBeenCalledOnce();
  });

  it("waits for IME commit and cancels pending work when closed", async () => {
    vi.useFakeTimers();
    const props = defaultProps({ query: "" });
    const { rerender } = render(<UnifiedSearchPanel {...props} />);
    const input = screen.getByTestId("unified-search-input");
    fireEvent.compositionStart(input);
    rerender(<UnifiedSearchPanel {...props} query="한ㄱ" />);
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(props.api.memorySearchSessions).not.toHaveBeenCalled();
    expect(props.api.memorySearchEntries).not.toHaveBeenCalled();
    rerender(<UnifiedSearchPanel {...props} query="한국" />);
    fireEvent.compositionEnd(input);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(props.api.memorySearchSessions).toHaveBeenCalledExactlyOnceWith("한국");
    rerender(<UnifiedSearchPanel {...props} query="한국어" />);
    rerender(<UnifiedSearchPanel {...props} query="한국어" open={false} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(props.api.memorySearchSessions).toHaveBeenCalledOnce();
    expect(props.api.memorySearchEntries).not.toHaveBeenCalled();
  });

  it("withdraws old previews on a project change and ignores an obsolete reply after undo", async () => {
    vi.useFakeTimers();
    const props = defaultProps();
    const late = deferred<Awaited<ReturnType<AveApi["memorySearchSessions"]>>>();
    const result = (matchedMessage: string) => [{ sessionId: "same", matchedMessage, timestamp: "2026-05-11T00:00:00.000Z" }];
    vi.mocked(props.api.memorySearchSessions).mockResolvedValueOnce(result("처음 대화"))
      .mockReturnValueOnce(late.promise).mockResolvedValueOnce(result("새로운 대화"));
    const { rerender } = render(<UnifiedSearchPanel {...props} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(screen.getByText("처음 대화")).toBeTruthy();
    const project = { projectRoot: "/other", projectName: "other" };
    rerender(<UnifiedSearchPanel {...props} project={project} />);
    expect(screen.queryByText("처음 대화")).toBeNull();
    expect(screen.queryByText("검색 메모리")).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(props.api.memorySearchSessions).toHaveBeenLastCalledWith(props.query, { ...project, includeUnscoped: false });
    rerender(<UnifiedSearchPanel {...props} project={project} query="다른 검색" />);
    rerender(<UnifiedSearchPanel {...props} project={project} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    await act(async () => { late.resolve(result("잘못된 대화")); });
    expect(screen.getByText("새로운 대화")).toBeTruthy();
    expect(screen.queryByText("잘못된 대화")).toBeNull();
  });

  it("removes the old catalog while the next project's empty search opens", async () => {
    const props = defaultProps({ query: "" });
    const { rerender } = render(<UnifiedSearchPanel {...props} />);
    expect(await screen.findByText("대화 본문 검색")).toBeTruthy();
    expect(screen.getByText("검색 메모리")).toBeTruthy();
    const next = deferred<Awaited<ReturnType<AveApi["memoryListSessions"]>>>();
    vi.mocked(props.api.memoryListSessions).mockReturnValue(next.promise);
    rerender(<UnifiedSearchPanel {...props} project={{ projectRoot: "/next", projectName: "next" }} />);
    expect(screen.queryByText("대화 본문 검색")).toBeNull();
    expect(screen.queryByText("검색 메모리")).toBeNull();
    rerender(<UnifiedSearchPanel {...props} />);
    expect(screen.queryByText("대화 본문 검색")).toBeNull();
    expect(screen.queryByText("검색 메모리")).toBeNull();
    await act(async () => { next.resolve([]); });
    expect(screen.queryByText("대화 본문 검색")).toBeNull();
  });

  it("marks a slow outstanding search once without a retry or a guessed failure", async () => {
    vi.useFakeTimers();
    const props = defaultProps();
    const request = deferred<Awaited<ReturnType<AveApi["memorySearchSessions"]>>>();
    vi.mocked(props.api.memorySearchSessions).mockReturnValue(request.promise);
    render(<UnifiedSearchPanel {...props} />);
    const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    await pass(999);
    const status = screen.getByRole("status");
    expect(status.textContent).toBe("대화를 아직 검색하고 있습니다.");
    await pass(1);
    expect(status.textContent).toContain("대화 검색이 길어지고 있습니다");
    expect(status.parentElement?.querySelector("[data-loader]")).toBeTruthy();
    await pass(37_000);
    expect(props.api.memorySearchSessions).toHaveBeenCalledOnce();
    expect(status.textContent).toContain("대화 검색이 길어지고 있습니다");
    await act(async () => { request.resolve([{ sessionId: "late", matchedMessage: "뒤늦은 결과", timestamp: "2026-05-11T00:00:00.000Z" }]); });
    expect(status.textContent).toBe("찾은 대화: 1개");
    expect(status.parentElement?.querySelector("[data-loader]")).toBeNull();
    expect(screen.getByText("뒤늦은 결과")).toBeTruthy();
  });

  it("withdraws a delayed status on edits and preserves the replacement's actual refusal", async () => {
    vi.useFakeTimers();
    const props = defaultProps();
    const old = deferred<Awaited<ReturnType<AveApi["memorySearchSessions"]>>>();
    vi.mocked(props.api.memorySearchSessions).mockReturnValueOnce(old.promise).mockResolvedValueOnce({ unanswered: "off" });
    const { rerender } = render(<UnifiedSearchPanel {...props} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(screen.getByRole("status").textContent).toContain("대화 검색이 길어지고 있습니다");
    rerender(<UnifiedSearchPanel {...props} query="다른 검색" />);
    expect(screen.getByRole("status").textContent).toBe("대화를 아직 검색하고 있습니다.");
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    await act(async () => { old.resolve([]); await vi.advanceTimersByTimeAsync(38_000); });
    expect(screen.getByRole("status").textContent).toContain("색인이 꺼져");
    expect(props.api.memorySearchSessions).toHaveBeenCalledTimes(2);
  });

  it("adds late conversations below everything else, keeping the focused result and its place", async () => {
    const props = defaultProps();
    const conversations = deferred<Awaited<ReturnType<AveApi["memorySearchSessions"]>>>();
    vi.mocked(props.api.memorySearchSessions).mockReturnValue(conversations.promise);
    render(<UnifiedSearchPanel {...props} />);
    const note = (await screen.findByText("검색 메모리")).closest("button");
    if (!note) throw new Error("Missing note result");
    await waitFor(() => expect(props.api.memorySearchSessions).toHaveBeenCalled());
    expect(screen.getByRole("status").textContent).toBe("대화를 아직 검색하고 있습니다.");
    expect(within(screen.getByTestId("unified-search-section-대화 내용")).getByText("검색 중")).toBeTruthy();
    triggerIntersection(screen.getByTestId("unified-search-section-대화 내용"));
    note.focus();
    const before = screen.getAllByRole("button");

    conversations.resolve([{ sessionId: "sess-2", matchedMessage: "늦은 대화", timestamp: "2026-05-11T00:00:00.000Z" }]);
    const late = (await screen.findByText("늦은 대화")).closest("button");
    expect(document.activeElement).toBe(note);
    expect(screen.getAllByRole("button")).toEqual([...before, late]);
    expect(screen.getByRole("status").textContent).toBe("찾은 대화: 1개");
    fireEvent.click(note);
    expect(props.onOpenMemoryView).toHaveBeenCalledOnce();
    expect(props.onLoadSession).not.toHaveBeenCalled();
  });

  it("leads to the found conversations while none of them is in view, without changing the height of the line", async () => {
    const props = defaultProps();
    const conversations = deferred<Awaited<ReturnType<AveApi["memorySearchSessions"]>>>();
    vi.mocked(props.api.memorySearchSessions).mockReturnValue(conversations.promise);
    const scroll = vi.spyOn(Element.prototype, "scrollIntoView");
    try {
      render(<UnifiedSearchPanel {...props} />);
      await waitFor(() => expect(props.api.memorySearchSessions).toHaveBeenCalled());
      const section = screen.getByTestId("unified-search-section-대화 내용");
      const line = screen.getByRole("status").parentElement;
      const lineClass = line?.className;
      expect(lineClass).toContain("min-h-8");
      expect(screen.queryByRole("button", { name: /찾은 대화로 이동/ })).toBeNull();

      conversations.resolve(["첫", "둘째"].map((name) => ({ sessionId: name, matchedMessage: `${name} 대화`, timestamp: "2026-05-11T00:00:00.000Z" })));
      const lead = await screen.findByRole("button", { name: "찾은 대화로 이동 (2개)" });
      expect(line?.contains(lead)).toBe(true);
      expect(line?.className).toBe(lineClass);

      act(() => { expect(triggerIntersection(section, true, screen.getByTestId("unified-search-results"))).toBe(1); });
      expect(screen.queryByRole("button", { name: /찾은 대화로 이동/ })).toBeNull();
      expect(line?.className).toBe(lineClass);

      act(() => { triggerIntersection(section, false); });
      fireEvent.click(screen.getByRole("button", { name: "찾은 대화로 이동 (2개)" }));
      expect(scroll.mock.contexts).toEqual([section]);
      expect(document.activeElement).toBe(screen.getByText("첫 대화").closest("button"));

      const again = screen.getByRole("button", { name: "찾은 대화로 이동 (2개)" });
      again.focus();
      act(() => { triggerIntersection(section, true); });
      expect(document.activeElement).toBe(line);
    } finally {
      scroll.mockRestore();
    }
  });

  it.each([[SESSION_SEARCH_LIMIT - 1, "49개"], [SESSION_SEARCH_LIMIT, "50개 이상"]])("says that there may be more when a search returned as many as it can (%i)", async (count, said) => {
    const props = defaultProps();
    vi.mocked(props.api.memorySearchSessions).mockResolvedValue(Array.from({ length: count }, (_, index) => ({ sessionId: `sess-${index}`, matchedMessage: "대화", timestamp: "2026-05-11T00:00:00.000Z" })));
    render(<UnifiedSearchPanel {...props} />);
    expect(await screen.findByRole("button", { name: `찾은 대화로 이동 (${said})` })).toBeTruthy();
    expect(screen.getByRole("status").textContent).toBe(`찾은 대화: ${said}`);
  });

  it("stops watching the conversations when a new search starts and when the panel closes", async () => {
    const props = defaultProps();
    const { rerender } = render(<UnifiedSearchPanel {...props} />);
    const section = () => screen.getByTestId("unified-search-section-대화 내용");
    const lead = { name: "찾은 대화로 이동 (1개)" };
    await screen.findByRole("button", lead);
    const next = deferred<Awaited<ReturnType<AveApi["memorySearchSessions"]>>>();
    vi.mocked(props.api.memorySearchSessions).mockReturnValue(next.promise);
    rerender(<UnifiedSearchPanel {...props} query="검색 둘" />);
    await waitFor(() => expect(screen.queryByRole("button", lead)).toBeNull());
    expect(triggerIntersection(section(), false)).toBe(0);

    next.resolve([{ sessionId: "sess-3", matchedMessage: "다음", timestamp: "2026-05-11T00:00:00.000Z" }]);
    await screen.findByRole("button", lead);
    const last = section();
    act(() => { expect(triggerIntersection(last, false)).toBe(1); });
    rerender(<UnifiedSearchPanel {...props} query="검색 둘" open={false} />);
    expect(triggerIntersection(last, false)).toBe(0);
  });

  it("does not claim that nothing was found while conversations are still being searched", async () => {
    const props = defaultProps({ query: "nothing else matches", conversationMatches: [], sessions: [], starred: [] });
    const conversations = deferred<Awaited<ReturnType<AveApi["memorySearchSessions"]>>>();
    vi.mocked(props.api.memorySearchEntries).mockResolvedValue([]);
    vi.mocked(props.api.memorySearchSessions).mockReturnValue(conversations.promise);
    render(<UnifiedSearchPanel {...props} />);
    await waitFor(() => expect(props.api.memorySearchSessions).toHaveBeenCalled());
    expect(screen.queryByText("검색 결과가 없습니다.")).toBeNull();
    conversations.resolve([]);
    expect(await screen.findByText("검색 결과가 없습니다.")).toBeTruthy();
  });
});
