import "./setup.js";
import { useEffect } from "react";
import { act, fireEvent, render, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "../../src/components/ui/tooltip.js";
import type { ChatEntry } from "../../src/lib/chat-stream-state.js";
import { TranscriptWithView as TranscriptRenderer } from "../../src/__tests__/support/transcript-renderer.js";
import { TranscriptRenderer as BoundTranscript } from "../../src/ui/renderer/components/TranscriptRenderer.js";
import { TranscriptView } from "../../src/ui/renderer/state/transcript-view.js";
import { useChatState } from "../../src/ui/renderer/hooks/use-chat-state.js";
import { useSearch } from "../../src/ui/renderer/hooks/use-search.js";
import type { AveApi } from "../../src/ui/renderer/types.js";
import * as classification from "../../src/ui/renderer/utils/classify-turn-entries.js";
import { makeMockAveApi, makeMockAveNamespace } from "./mock-ave-api.js";

const history: ChatEntry[] = [
  { kind: "user", text: "First question", messageId: "first" },
  { kind: "reasoning", text: "Details" },
  { kind: "assistant", text: "First answer" },
  { kind: "user", text: "Second question", messageId: "second" },
  { kind: "assistant", text: "Second answer" },
  { kind: "user", text: "Live question", messageId: "live" },
];

function Conversation({ api, count, fork }: {
  api: AveApi;
  count: (id: string) => null;
  fork: (entry: ChatEntry | undefined, index: number) => void;
}) {
  const { entries, applyLoadedSession } = useChatState(api, () => {});
  const { open, matches, matchSet, matchIdx, highlight, openOverlay, changeQuery } = useSearch(entries, { streaming: true });
  useEffect(() => {
    applyLoadedSession(history);
    openOverlay();
    changeQuery("question");
  }, [applyLoadedSession, openOverlay, changeQuery]);
  return <TooltipProvider><TranscriptRenderer entries={entries} currentSessionId="s" streaming
    renderAfterUserMessage={count} actions={{ onFork: (idx) => fork(entries.at(-1), idx) }}
    search={{ searchOpen: open, searchMatches: matches, searchMatchSet: matchSet,
      searchIdx: matchIdx, searchHighlight: highlight }} /></TooltipProvider>;
}

describe("native message menu", () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it.each(["message.edit", "message.fork"])("rejects %s after a storage scope change with the same session", command => {
    const { ns, chooseNativeMenuCommand } = makeMockAveNamespace({ nativeContextMenu: true });
    vi.stubGlobal("ave", ns);
    const fork = vi.fn();
    const show = (scope: string) => <TooltipProvider>
      <BoundTranscript view={new TranscriptView(document, { tile: "tile", scope, lineage: "s" })}
        entries={history} currentSessionId="s" streaming={false} actions={{ onFork: fork }}
        edit={{ editBusy: false, onEditSave: vi.fn() }} />
    </TooltipProvider>;
    const rendered = render(show("first"));
    fireEvent.contextMenu(rendered.getAllByTestId("user-message-bubble")[0]);
    rendered.rerender(show("second"));
    act(() => chooseNativeMenuCommand(command));
    expect(fork).not.toHaveBeenCalled();
    expect(rendered.queryByTestId("user-message-editor")).toBeNull();
  });

  it.each(["message.returnHere", "message.fork", "message.edit"])("revalidates the original session and message for %s", (command) => {
    const { ns, chooseNativeMenuCommand } = makeMockAveNamespace({ nativeContextMenu: true });
    vi.stubGlobal("ave", ns);
    const dispatch = vi.fn();
    const show = (entries: ChatEntry[], session = "s") => {
      const select = (action: string) => (index: number | null) => {
        dispatch(action, session, index, index === null ? null : entries[index]);
      };
      return <TooltipProvider><TranscriptRenderer entries={entries} currentSessionId={session} streaming={false}
        actions={{ onReturnHere: select("message.returnHere"), onFork: select("message.fork") }}
        edit={{ editBusy: false, onEditSave: select("message.edit") }} /></TooltipProvider>;
    };
    const target = { kind: "user", text: "Same text", messageId: "original" } as const;
    const replacement = { ...target, messageId: "replacement" };
    const view = render(show([target]));
    const selectAfter = (next: ChatEntry[], session = "s") => {
      view.rerender(show([target]));
      fireEvent.contextMenu(view.getByTestId("user-message-bubble"));
      view.rerender(show(next, session));
      act(() => chooseNativeMenuCommand(command));
    };
    selectAfter([replacement]);
    expect(view.queryByTestId("user-message-editor")).toBeNull();
    expect(dispatch).not.toHaveBeenCalled();
    selectAfter([target], "another");
    expect(view.queryByTestId("user-message-editor")).toBeNull();
    expect(dispatch).not.toHaveBeenCalled();
    selectAfter([replacement, { ...target }]);
    if (command === "message.edit") fireEvent.click(view.getByTestId("user-message-editor-save"));
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(command, "s", 1, target);
  });
});

describe("transcript streaming", () => {
  it("renders neither completed turn across 100 reasoning and 100 text publications with search open", () => {
    const classify = vi.spyOn(classification, "classifyTurnEntries");
    vi.useFakeTimers();
    try {
      const { api, emitChatStream } = makeMockAveApi();
      const count = vi.fn((_id: string) => null);
      const fork = vi.fn();
      const view = render(<Conversation api={api as unknown as AveApi} count={count} fork={fork} />);
      const button = within(view.getAllByTestId("work-group")[0]).getByRole("button");
      fireEvent.click(button);
      expect(button).toHaveAttribute("aria-expanded", "true");
      expect(count.mock.calls.flat()).toEqual(["first", "second", "live"]);
      count.mockClear();
      classify.mockClear();
      for (const type of ["reasoning_delta", "text_delta"] as const) {
        for (let i = 0; i < 100; i++) {
          act(() => {
            emitChatStream({ type, streamId: 1, text: "question " });
            vi.advanceTimersByTime(32);
          });
        }
      }
      expect(count.mock.calls.filter(([id]) => id === "live")).toHaveLength(200);
      expect(count.mock.calls.filter(([id]) => id === "first")).toHaveLength(0);
      expect(count.mock.calls.filter(([id]) => id === "second")).toHaveLength(0);
      expect(classify.mock.calls.length).toBeGreaterThan(0);
      expect(classify.mock.calls.every(([entries]) => entries[0] === history[5])).toBe(true);
      expect(button).toHaveAttribute("aria-expanded", "true");
      expect(view.container.querySelectorAll("mark")).toHaveLength(3);
      fireEvent.click(within(view.getAllByTestId("user-message-actions")[1]).getByRole("button"));
      expect(fork).toHaveBeenCalledWith(expect.objectContaining({ text: "question ".repeat(100) }), 3);
    } finally {
      classify.mockRestore();
      vi.useRealTimers();
    }
  });

  it("matches the text and DOM structure of the unpartitioned transcript after replacement and truncation", () => {
    const show = (entries: ChatEntry[]) => <TooltipProvider><TranscriptRenderer entries={entries}
      currentSessionId="s" streaming workGroupsForceOpen processingDisplayLevel="full" /></TooltipProvider>;
    const view = render(show(history));
    const changed: ChatEntry[] = [...history.slice(0, 4), { kind: "assistant", text: "Changed answer" },
      history[5], { kind: "assistant", text: "Draft", streaming: true }];
    view.rerender(show([...changed, { kind: "user", text: "Discard" }]));
    view.rerender(show(changed));
    // Captured with the unpartitioned renderer. Ignore generated ids, but preserve order, nesting and styling.
    const structure = Array.from(view.container.querySelectorAll("*"), (node) =>
      [node.tagName, node.childElementCount, node.getAttribute("data-chat-entry-index"), node.getAttribute("class")].join("|"));
    expect({ text: view.container.textContent, structure }).toMatchSnapshot();
    expect(Array.from(view.container.querySelectorAll("[data-chat-entry-index]"), node => node.getAttribute("data-chat-entry-index")))
      .toEqual(["0", "1", "2", "3", "4", "5", "6"]);
    expect(view.container.textContent).toContain("Changed answer");
  });
});
