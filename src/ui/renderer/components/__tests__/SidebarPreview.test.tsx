// @vitest-environment jsdom
import { memo } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SidebarPreviewCard, SidebarPreviewProvider, SidebarPreviewTrigger, sidebarPreviewRowProps, useSidebarPreview, type SidebarPreviewData, type SidebarPreviewHandle } from "../SidebarPreview.js";

const CountedRow = memo(function CountedRow({ rowId, load, renders }: { renders: Map<string, number>; rowId: string; load?: () => Promise<SidebarPreviewData> }) {
  renders.set(rowId, (renders.get(rowId) ?? 0) + 1);
  const handle = useSidebarPreview({ kind: "terminal", title: `Terminal ${rowId}` }, load);
  return <button type="button" data-testid={`preview-row-${rowId}`} {...sidebarPreviewRowProps(handle)}>Terminal {rowId}</button>;
});

function ObservedRow({ title, message, handles }: { handles: Array<SidebarPreviewHandle | null>; title: string; message: string }) {
  const handle = useSidebarPreview({ kind: "conversation", title, message, modifiedAt: 1000 });
  handles.push(handle);
  return <button type="button" data-testid="row" {...sidebarPreviewRowProps(handle)}>{title}</button>;
}

function DelayedRow({ message }: { message: string }) {
  const handle = useSidebarPreview({ kind: "conversation", title: "Live chat", message, modifiedAt: 1000 });
  return (
    <button
      type="button"
      data-testid="delayed-row"
      onPointerEnter={(event) => handle?.show(event.currentTarget, false)}
    >
      {message}
    </button>
  );
}

const conversation = { kind: "conversation" as const, title: "Build review", message: "Updated the build target and verified its output.", modifiedAt: Date.now(), running: true };
function entries(loadPreview?: () => Promise<typeof conversation>) {
  return render(<SidebarPreviewProvider><aside>
    <SidebarPreviewTrigger preview={conversation} loadPreview={loadPreview}><button>Conversation</button></SidebarPreviewTrigger>
    <SidebarPreviewTrigger preview={{ kind: "terminal", title: "Terminal 1 · zsh", command: "make build" }}><button>Terminal</button></SidebarPreviewTrigger>
  </aside></SidebarPreviewProvider>);
}
afterEach(() => { cleanup(); vi.useRealTimers(); });

describe("sidebar preview cards", () => {
  it("does not update the open card again when a row that reads the preview re-renders with the same data built inline", () => {
    let renders = 0;
    // Like a tree row: it reads the preview context and builds its data inline, so each render passes a fresh object.
    function Row({ title }: { title: string }) {
      renders += 1;
      if (renders > 50) throw new Error("preview row re-rendered without end");
      const handle = useSidebarPreview({ kind: "terminal", title });
      return <div tabIndex={0} data-testid="row" {...sidebarPreviewRowProps(handle)}>{title}</div>;
    }
    const { rerender } = render(<SidebarPreviewProvider><Row title="Terminal 1" /></SidebarPreviewProvider>);
    act(() => { screen.getByTestId("row").focus(); });
    expect(screen.getByRole("tooltip").textContent).toBe("Terminal 1");
    const settled = renders;
    rerender(<SidebarPreviewProvider><Row title="Terminal 1" /></SidebarPreviewProvider>);
    // The re-render itself, and at most one more from a single update of the open card.
    expect(renders - settled).toBeLessThanOrEqual(2);
    expect(screen.getByRole("tooltip").textContent).toBe("Terminal 1");
  });
  it("renders a browser frame and domain without rendering page text", () => {
    render(<SidebarPreviewCard id="frame" preview={{ kind: "browser", title: "Build guide", url: "https://example.test/guide", imageDataUrl: "data:image/png;base64,AA==" }} />);
    expect(screen.getByRole("tooltip").textContent).toBe("Build guideexample.test");
    expect(document.querySelector("img")?.getAttribute("src")).toBe("data:image/png;base64,AA==");
  });
  it("renders a local file card without an image when no frame exists", () => {
    render(<SidebarPreviewCard id="local" preview={{ kind: "browser", title: "Guide", url: "file:///workspace/guide.html" }} />);
    expect(screen.getByRole("tooltip").textContent).toMatch(/Local file|로컬 파일/);
    expect(document.querySelector("img")).toBeNull();
  });
  it("renders an invalid browser URL without a domain or render failure", () => {
    render(<SidebarPreviewCard id="invalid" preview={{ kind: "browser", title: "Unresolved page", url: "http://[invalid" }} />);
    expect(screen.getByRole("tooltip").textContent).toBe("Unresolved page");
  });
  it("renders conversation summary, relative activity and running state in one card", () => {
    render(<SidebarPreviewCard id="conversation" preview={conversation} />);
    expect(screen.getByRole("tooltip").textContent).toContain(conversation.message);
    expect(screen.getByRole("tooltip").textContent).toMatch(/Agent responding|에이전트 응답/);
    expect(screen.getByText(conversation.message).className).toContain("line-clamp-2");
    expect(document.querySelector("img")).toBeNull();
  });
  it("names a waiting answer in the card — the tooltip the row's pointer-transparent badge does not take", () => {
    const { rerender } = render(<SidebarPreviewCard id="conversation" preview={{ ...conversation, waiting: true }} />);
    const pill = screen.getByTestId("sidebar-preview-waiting");
    expect(pill.textContent).toMatch(/Awaiting your answer|답변 대기 중/);
    expect(pill.className.split(" ")).toEqual(expect.arrayContaining(["bg-signal-wash", "text-foreground"]));
    expect(pill.getAttribute("data-signal")).toBe("answer");
    expect(pill.querySelector("[aria-hidden=true]")?.classList.contains("shadow-(--signal-dot-ring)")).toBe(true);
    rerender(<SidebarPreviewCard id="conversation" preview={conversation} />);
    expect(screen.queryByTestId("sidebar-preview-waiting")).toBeNull();
  });
  it("renders only the command and title for a terminal, and title alone without a command", () => {
    const { rerender } = render(<SidebarPreviewCard id="terminal" preview={{ kind: "terminal", title: "Terminal 1 · zsh", command: "make build" }} />);
    expect(screen.getByRole("tooltip").textContent).toBe("❯ make buildTerminal 1 · zsh");
    rerender(<SidebarPreviewCard id="terminal" preview={{ kind: "terminal", title: "Terminal 1 · zsh" }} />);
    expect(screen.getByRole("tooltip").textContent).toBe("Terminal 1 · zsh");
  });
  it("waits 500ms, then switches immediately across adjacent entries", () => {
    vi.useFakeTimers(); entries();
    fireEvent.pointerEnter(screen.getByText("Conversation"));
    act(() => vi.advanceTimersByTime(499));
    expect(screen.queryByRole("tooltip")).toBeNull();
    act(() => vi.advanceTimersByTime(1));
    expect(screen.getByRole("tooltip").textContent).toContain("Build review");
    fireEvent.pointerLeave(screen.getByText("Conversation"));
    fireEvent.pointerEnter(screen.getByText("Terminal"));
    expect(screen.getByRole("tooltip").textContent).toContain("make build");
  });
  it("keeps a newly focused preview when the previous hovered entry leaves", () => {
    vi.useFakeTimers(); entries();
    const terminal = screen.getByText("Terminal");
    const entry = screen.getByText("Conversation");
    fireEvent.pointerEnter(terminal);
    act(() => vi.advanceTimersByTime(500));
    fireEvent.focus(entry);
    fireEvent.pointerLeave(terminal);
    expect(screen.getByRole("tooltip").textContent).toContain(conversation.message);
    expect(entry.getAttribute("aria-describedby")).toBe(screen.getByRole("tooltip").id);
  });
  it("cancels a pending hover on an idle wheel burst and still opens on the next hover", () => {
    vi.useFakeTimers(); entries();
    const entry = screen.getByText("Conversation");
    fireEvent.pointerEnter(entry);
    for (let step = 0; step < 16; step++) fireEvent.wheel(window);
    act(() => vi.advanceTimersByTime(600));
    expect(screen.queryByRole("tooltip")).toBeNull();
    fireEvent.pointerLeave(entry);
    fireEvent.pointerEnter(entry);
    act(() => vi.advanceTimersByTime(600));
    expect(screen.getByRole("tooltip").textContent).toContain("Build review");
  });
  it("keeps a focused preview during unrelated programmatic scroll and hides on user wheel", () => {
    entries();
    const activity = render(<div data-testid="unrelated-scroll" />);
    fireEvent.focus(screen.getByText("Conversation"));
    fireEvent.scroll(activity.getByTestId("unrelated-scroll"));
    expect(screen.getByRole("tooltip").textContent).toContain(conversation.message);
    fireEvent.wheel(window);
    expect(screen.queryByRole("tooltip")).toBeNull();
  });
  it("shows focus immediately and associates the summary with the entry", () => {
    entries();
    const entry = screen.getByText("Conversation");
    act(() => entry.focus());
    expect(document.activeElement).toBe(entry);
    expect(entry.getAttribute("aria-describedby")).toBe(screen.getByRole("tooltip").id);
    fireEvent.blur(entry);
    expect(screen.queryByRole("tooltip")).toBeNull();
    expect(entry.hasAttribute("aria-describedby")).toBe(false);
  });
  it("hides an open card and cancels pending hover when its entry unmounts", () => {
    vi.useFakeTimers();
    const content = (shown: boolean) => <SidebarPreviewProvider>{shown && <SidebarPreviewTrigger preview={conversation}><button>Conversation</button></SidebarPreviewTrigger>}</SidebarPreviewProvider>;
    const { rerender } = render(content(true));
    fireEvent.focus(screen.getByText("Conversation"));
    expect(screen.getByRole("tooltip")).not.toBeNull();
    rerender(content(false));
    expect(screen.queryByRole("tooltip")).toBeNull();
    rerender(content(true));
    fireEvent.pointerEnter(screen.getByText("Conversation"));
    rerender(content(false));
    act(() => vi.advanceTimersByTime(500));
    expect(screen.queryByRole("tooltip")).toBeNull();
  });
  it("updates an open conversation's last message and running pill", () => {
    const content = (message: string, running: boolean) => <SidebarPreviewProvider><SidebarPreviewTrigger preview={{ ...conversation, message, running }}><button>Conversation</button></SidebarPreviewTrigger></SidebarPreviewProvider>;
    const { rerender } = render(content("Working", true));
    fireEvent.focus(screen.getByText("Conversation"));
    expect(screen.getByRole("tooltip").textContent).toMatch(/Agent responding|에이전트 응답/);
    rerender(content("Completed", false));
    expect(screen.getByRole("tooltip").textContent).toContain("Completed");
    expect(screen.getByRole("tooltip").textContent).not.toContain("Working");
    expect(screen.getByRole("tooltip").textContent).not.toMatch(/Agent responding|에이전트 응답/);
  });
  it("retains a loaded terminal command across display prop refreshes", async () => {
    const loadPreview = async () => ({ kind: "terminal" as const, title: "Terminal 1", command: "make build" });
    const content = (title: string) => <SidebarPreviewProvider><SidebarPreviewTrigger preview={{ kind: "terminal", title }} loadPreview={loadPreview}><button>Terminal</button></SidebarPreviewTrigger></SidebarPreviewProvider>;
    const { rerender } = render(content("Terminal 1"));
    await act(async () => fireEvent.focus(screen.getByText("Terminal")));
    expect(screen.getByRole("tooltip").textContent).toContain("make build");
    rerender(content("Terminal 1"));
    expect(screen.getByRole("tooltip").textContent).toContain("make build");
    rerender(content("Terminal 2"));
    expect(screen.getByRole("tooltip").textContent).not.toContain("make build");
  });
  it("moves the native tooltip into its description without replacing the content name", () => {
    render(<SidebarPreviewProvider><SidebarPreviewTrigger preview={conversation}><button title="Build review" aria-description="Conversation entry">Conversation</button></SidebarPreviewTrigger></SidebarPreviewProvider>);
    const entry = screen.getByRole("button", { name: "Conversation" });
    expect(entry.hasAttribute("title")).toBe(false);
    expect(entry.getAttribute("aria-description")).toBe("Conversation entry Build review");
    fireEvent.focus(entry);
    expect(entry.getAttribute("aria-describedby")).toBe(screen.getByRole("tooltip").id);
  });
  it.each(["click", "scroll", "leave", "escape"])("hides on %s and cancels pending hover", (action) => {
    vi.useFakeTimers(); entries();
    const entry = screen.getByText("Conversation");
    fireEvent.focus(entry);
    if (action === "click") fireEvent.click(entry);
    if (action === "scroll") fireEvent.scroll(window);
    if (action === "leave") fireEvent.pointerLeave(entry);
    if (action === "escape") fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("tooltip")).toBeNull();
    fireEvent.pointerEnter(entry);
    fireEvent.keyDown(window, { key: "Escape" });
    act(() => vi.advanceTimersByTime(600));
    expect(screen.queryByRole("tooltip")).toBeNull();
  });
  it("loads only after reveal and ignores a late response after moving to another entry", async () => {
    vi.useFakeTimers();
    let resolve!: (value: typeof conversation) => void;
    const load = vi.fn(() => new Promise<typeof conversation>((done) => { resolve = done; }));
    entries(load);
    fireEvent.pointerEnter(screen.getByText("Conversation"));
    expect(load).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(500));
    expect(load).toHaveBeenCalledTimes(1);
    fireEvent.pointerEnter(screen.getByText("Terminal"));
    await act(async () => resolve({ ...conversation, title: "Late title" }));
    expect(screen.getByRole("tooltip").textContent).toContain("make build");
    expect(screen.queryByText("Late title")).toBeNull();
  });
  it("re-renders only the affected rows when opening, switching, loading, or closing a preview", async () => {
    const renders = new Map<string, number>();
    let resolveLoad!: (value: SidebarPreviewData) => void;
    const loadPreview = vi.fn(() => new Promise<SidebarPreviewData>((done) => { resolveLoad = done; }));
    const rowIds = Array.from({ length: 12 }, (_, index) => `item-${index}`);
    render(
      <SidebarPreviewProvider>
        {rowIds.map((rowId) => (
          <CountedRow renders={renders} key={rowId} rowId={rowId} load={rowId === "item-0" ? loadPreview : undefined} />
        ))}
      </SidebarPreviewProvider>,
    );
    for (const rowId of rowIds) expect(renders.get(rowId)).toBe(1);

    // Opening item-0 notifies only item-0, not sibling rows.
    act(() => { screen.getByTestId("preview-row-item-0").focus(); });
    expect(screen.getByRole("tooltip").textContent).toBe("Terminal item-0");
    expect(renders.get("item-0")).toBe(2);
    for (const rowId of rowIds.slice(1)) expect(renders.get(rowId)).toBe(1);

    // Resolving async preview data updates the card without re-rendering any row.
    await act(async () => { resolveLoad({ kind: "terminal", title: "Terminal item-0", command: "bun test" }); });
    expect(screen.getByRole("tooltip").textContent).toContain("bun test");
    expect(renders.get("item-0")).toBe(2);
    for (const rowId of rowIds.slice(1)) expect(renders.get(rowId)).toBe(1);

    // Switching to item-1 notifies only item-0 and item-1.
    act(() => { screen.getByTestId("preview-row-item-1").focus(); });
    expect(screen.getByRole("tooltip").textContent).toBe("Terminal item-1");
    expect(renders.get("item-0")).toBe(3);
    expect(renders.get("item-1")).toBe(2);
    for (const rowId of rowIds.slice(2)) expect(renders.get(rowId)).toBe(1);

    // Dismissing notifies only item-1.
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("tooltip")).toBeNull();
    expect(renders.get("item-0")).toBe(3);
    expect(renders.get("item-1")).toBe(3);
    for (const rowId of rowIds.slice(2)) expect(renders.get(rowId)).toBe(1);
  });
  it("skips JSON serialization and preserves handle identity for inactive rows across re-renders", () => {
    const handles: Array<SidebarPreviewHandle | null> = [];
    const stringifySpy = vi.spyOn(JSON, "stringify");
    try {
      const { rerender } = render(<SidebarPreviewProvider><ObservedRow handles={handles} title="Chat 1" message="First" /></SidebarPreviewProvider>);
      rerender(<SidebarPreviewProvider><ObservedRow handles={handles} title="Chat 1" message="Second" /></SidebarPreviewProvider>);
      rerender(<SidebarPreviewProvider><ObservedRow handles={handles} title="Chat 2" message="Third" /></SidebarPreviewProvider>);
      expect(stringifySpy).not.toHaveBeenCalled();
      expect(handles).toHaveLength(3);
      expect(handles[0]).not.toBeNull();
      expect(handles[1]).toBe(handles[0]);
      expect(handles[2]).toBe(handles[0]);
    } finally {
      stringifySpy.mockRestore();
    }
  });
  it("syncs preview data that changed during a pending hover delay once the card opens", () => {
    vi.useFakeTimers();
    const { rerender } = render(<SidebarPreviewProvider><DelayedRow message="Before reveal" /></SidebarPreviewProvider>);
    fireEvent.pointerEnter(screen.getByTestId("delayed-row"));
    rerender(<SidebarPreviewProvider><DelayedRow message="Updated while waiting" /></SidebarPreviewProvider>);
    act(() => vi.advanceTimersByTime(500));
    expect(screen.getByRole("tooltip").textContent).toContain("Updated while waiting");
  });
});
