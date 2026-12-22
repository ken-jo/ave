import "../../../../test/renderer/setup.js";
import { act, fireEvent, render } from "@testing-library/react";
import { useRef } from "react";
import { describe, expect, it, vi } from "vitest";
import { deferred } from "../../../__tests__/support/deferred.js";
import { TooltipProvider } from "../../../components/ui/tooltip.js";
import { appendUserEntry, applyToolEnd, applyToolStart, applyUserMessageFrame, type ChatEntry } from "../../../lib/chat-stream-state.js";
import { TranscriptRenderer } from "../components/TranscriptRenderer.js";
import { useTranscriptInteractions } from "../hooks/use-transcript-interactions.js";
import { messageTarget, TranscriptView } from "../state/transcript-view.js";

const identity = { tile: "a", scope: "main", lineage: "s" };
const prompt: ChatEntry = { kind: "user", messageId: "u", text: "Read", createdAt: 10 };
const thought: ChatEntry = { kind: "reasoning", text: "Details" };
const answer: ChatEntry = { kind: "assistant", messageId: "a", text: "Reply", phase: "final" };
const group = '[data-testid="work-group"] > button';
const tools = '[data-testid="tool-row-header"] > button';

function element(root: HTMLElement, selector: string) {
  const target = root.querySelector<HTMLElement>(selector);
  if (!target) throw new Error(`Missing control ${selector}`);
  return target;
}

function Timeline({ view, entries, blocked = false, save }: {
  view: TranscriptView; entries: ChatEntry[]; blocked?: boolean; save?: (index: number, text: string) => void;
}) {
  const viewport = useRef<HTMLDivElement>(null);
  useTranscriptInteractions(view, viewport, blocked);
  return <div ref={viewport}><TooltipProvider>
    <TranscriptRenderer view={view} currentSessionId="s" streaming={false} entries={entries} processingDisplayLevel="full"
      edit={save && { editBusy: false, onEditSave: save }} />
  </TooltipProvider></div>;
}

function InteractionSurface({ view }: { view: TranscriptView }) {
  const port = useRef<HTMLDivElement>(null);
  useTranscriptInteractions(view, port, false);
  return <div ref={port}><div data-transcript-row="item"><textarea /><button type="button" aria-haspopup="dialog">Open</button></div></div>;
}

function SelectableRows({ view, show }: { view: TranscriptView; show: boolean }) {
  const port = useRef<HTMLDivElement>(null);
  useTranscriptInteractions(view, port, false);
  return <div ref={port}>
    {show && <p data-transcript-row="first">abcd</p>}
    <p data-transcript-row="last">efgh</p>
  </div>;
}

describe("transcript view ownership", () => {
  it.each([1, 2])("restores expansion down to the selected call in a group of %i", count => {
    const view = new TranscriptView(document, identity);
    let entries = [prompt, thought] as ChatEntry[];
    for (let i = 0; i < count; i++) {
      entries = applyToolStart(entries, { groupId: "g", toolUseId: String(i), name: "read_file" });
    }
    for (let i = 0; i < count; i++) entries = applyToolEnd(entries, { groupId: "g", toolUseId: String(i), result: "ok" });
    entries.push(answer);
    const tree = (rows: ChatEntry[]) => <Timeline entries={rows} view={view} />;
    const { container, rerender } = render(tree(entries));
    fireEvent.click(element(container, group));
    fireEvent.click(element(container, '[data-chat-entry-index="1"] button'));
    if (count > 1) fireEvent.click(element(container, '[data-chat-entry-index="2"] button'));
    fireEvent.click(element(container, tools));
    rerender(tree([]));
    rerender(tree([{ kind: "user", messageId: "earlier", text: "First" }, answer, ...structuredClone(entries)]));
    expect(element(container, group)).toHaveAttribute("aria-expanded", "true");
    expect(container).toHaveTextContent("Details");
    expect([...container.querySelectorAll(tools)].map(button => button.getAttribute("aria-expanded")))
      .toEqual(count === 1 ? ["true"] : ["true", "false"]);
    rerender(tree([{ ...prompt, text: "Rewritten" }, ...entries.slice(1)]));
    expect(element(container, group)).toHaveAttribute("aria-expanded", "false");
  });

  it("keeps an expanded call when a sibling sorts ahead of it and checks the call input on replay", () => {
    const view = new TranscriptView(document, identity);
    const start = (rows: ChatEntry[], toolUseId: string, displayOrder: number, path = "notes") =>
      applyToolStart(rows, { groupId: "g", name: "read_file", toolUseId, displayOrder, input: { path } });
    const initial = start(start([prompt], "first", 2), "second", 3);
    const tree = (rows: ChatEntry[]) => <Timeline entries={[...rows, answer]} view={view} />;
    const { container, rerender } = render(tree(initial));
    const states = () => [...container.querySelectorAll(tools)].map(button => button.getAttribute("aria-expanded"));
    fireEvent.click(element(container, group));
    fireEvent.click(element(container, '[data-chat-entry-index="1"] button'));
    fireEvent.click(element(container, tools));
    expect(states()).toEqual(["true", "false"]);
    const more = start(initial, "earlier", 1);
    rerender(tree(more));
    expect(states()).toEqual(["false", "true", "false"]);
    rerender(tree(start(more, "first", 2, "other")));
    expect(states()).toEqual(["false", "false", "false"]);
  });

  it("settles a hidden live group once and keeps forced display independent", () => {
    const view = new TranscriptView(document, identity);
    const entries: ChatEntry[] = [prompt, { kind: "assistant", text: "Working", phase: "work" }, answer];
    const tree = (rows: ChatEntry[], streaming: boolean, forced = false) => <TooltipProvider>
      <TranscriptRenderer view={view} entries={rows} currentSessionId="s" processingDisplayLevel="full"
        streaming={streaming} workGroupsForceOpen={forced} />
    </TooltipProvider>;
    const { container, rerender } = render(tree(entries, true));
    fireEvent.click(element(container, group));
    rerender(tree([], false));
    rerender(tree(entries, false, true));
    expect(element(container, group)).toHaveAttribute("aria-expanded", "true");
    rerender(tree(entries, false));
    expect(element(container, group)).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(element(container, group));
    rerender(tree([], false));
    rerender(tree(entries, false));
    expect(element(container, group)).toHaveAttribute("aria-expanded", "true");
  });

  it("settles only the prior work when another prompt arrives on a continuous stream", () => {
    const view = new TranscriptView(document, identity);
    const entries: ChatEntry[] = [prompt, { kind: "assistant", phase: "work", text: "Reading" }, answer];
    const tree = (rows: ChatEntry[]) => <TooltipProvider>
      <TranscriptRenderer view={view} entries={rows} currentSessionId="s" processingDisplayLevel="full" streaming />
    </TooltipProvider>;
    const { container, rerender } = render(tree(entries));
    fireEvent.click(element(container, group));
    rerender(tree([]));
    rerender(tree(entries));
    expect(element(container, group)).toHaveAttribute("aria-expanded", "false");
    rerender(tree([...entries, ...structuredClone(entries)]));
    const groups = [...container.querySelectorAll(group)];
    expect(groups.map(button => button.getAttribute("aria-expanded"))).toEqual(["false", "true"]);
    fireEvent.click(element(container, group));
    rerender(tree([...entries, ...structuredClone(entries)]));
    expect(element(container, group)).toHaveAttribute("aria-expanded", "true");
  });

  it("moves the edit target with its row and gives a waiting decision focus priority", async () => {
    const view = new TranscriptView(document, identity);
    const save = vi.fn();
    const tree = (entries: ChatEntry[], blocked = false) => <>
      <button type="button" id="decision">Decision</button>
      <Timeline view={view} entries={entries} blocked={blocked} save={save} />
    </>;
    const { container, rerender } = render(tree([prompt]));
    fireEvent.click(element(container, '[data-testid="user-message-actions"] button[title]'));
    const input = element(container, "textarea");
    input.focus();
    fireEvent.change(input, { target: { value: "new text" } });
    (input as HTMLTextAreaElement).setSelectionRange(1, 5, "backward");
    fireEvent.select(input);
    expect(view.isPinned(view.editing?.key ?? "")).toBe(true);
    rerender(tree([]));
    const moved: ChatEntry[] = [{ kind: "user", text: "Before", messageId: "before" }, answer, prompt];
    await act(async () => rerender(tree(moved)));
    const restored = element(container, "textarea") as HTMLTextAreaElement;
    expect(restored).toHaveValue("new text");
    expect(restored).toHaveFocus();
    expect([restored.selectionStart, restored.selectionEnd, restored.selectionDirection]).toEqual([1, 5, "backward"]);
    rerender(tree([], true));
    const decision = element(container, "#decision");
    decision.focus();
    rerender(tree(moved, true));
    expect(decision).toHaveFocus();
    const waiting = element(container, "textarea") as HTMLTextAreaElement;
    expect([waiting.selectionStart, waiting.selectionEnd, waiting.selectionDirection]).toEqual([1, 5, "backward"]);
    fireEvent.click(element(container, '[data-testid="user-message-editor-save"]'));
    expect(save).toHaveBeenCalledExactlyOnceWith(2, "new text");
  });

  it("keeps the composing textarea through acknowledgement and a prepend, then saves the acknowledged row", () => {
    const view = new TranscriptView(document, identity);
    const save = vi.fn();
    const tree = (entries: ChatEntry[]) => <Timeline view={view} entries={entries} save={save} />;
    const pending = appendUserEntry([], "Original");
    const { container, rerender } = render(tree(pending));
    fireEvent.click(element(container, '[data-testid="user-message-actions"] button'));
    const editor = element(container, "textarea");
    fireEvent.compositionStart(editor);
    fireEvent.change(editor, { target: { value: "Revised" } });
    const saved = applyUserMessageFrame(pending, { text: "Original", messageId: "ack" });
    rerender(tree(saved));
    expect(element(container, "textarea")).toBe(editor);
    rerender(tree([prompt, answer, ...structuredClone(saved)]));
    expect(element(container, "textarea")).toBe(editor);
    fireEvent.compositionEnd(editor);
    expect(editor).toHaveValue("Revised");
    fireEvent.click(element(container, '[data-testid="user-message-editor-save"]'));
    expect(save).toHaveBeenCalledExactlyOnceWith(2, "Revised");
  });

  it.each(["collision", "duplicate"])("does not transfer an edit on replacement by a %s", replacement => {
    const view = new TranscriptView(document, identity);
    const save = vi.fn();
    const tree = (entries: ChatEntry[]) => <Timeline view={view} entries={entries} save={save} />;
    const first = { ...prompt, text: "02z777m" };
    const other = { ...first, text: replacement === "collision" ? "0muarvc" : first.text };
    const { container, rerender } = render(tree(replacement === "collision" ? [first] : [first, answer, other]));
    fireEvent.click(element(container, '[data-testid="user-message-actions"] button'));
    fireEvent.change(element(container, "textarea"), { target: { value: "private" } });
    rerender(tree([other]));
    expect(container.querySelector("textarea")).toBeNull();
    expect(container).toHaveTextContent(other.text);
    expect(save).not.toHaveBeenCalled();
  });

  it("keeps a backward UTF-16 selection across an append and rejects a changed prefix", async () => {
    const view = new TranscriptView(document, identity);
    const tree = (text?: string) => <Timeline view={view} entries={text ? [prompt, { ...answer, text }] : []} />;
    const { container, rerender } = render(tree("A\u{1f600}B"));
    const node = () => {
      const text = element(container, '[data-chat-entry-index="1"] p').firstChild;
      if (!text) throw new Error("Missing displayed text");
      return text;
    };
    const selection = document.getSelection();
    if (!selection) throw new Error("Missing selection");
    selection.setBaseAndExtent(node(), 4, node(), 1);
    fireEvent(document, new Event("selectionchange"));
    rerender(tree());
    await act(async () => rerender(tree("A\u{1f600}BC")));
    expect(selection.anchorNode).toBe(node());
    expect([selection.anchorOffset, selection.focusOffset]).toEqual([4, 1]);
    rerender(tree());
    await act(async () => rerender(tree("altered")));
    expect(selection.isCollapsed).toBe(true);
  });

  it("restores a cross-row range when just one endpoint returns and yields to a new selection", async () => {
    const view = new TranscriptView(document, identity);
    const rows = (show: boolean) => <SelectableRows view={view} show={show} />;
    const { container, rerender } = render(rows(true));
    const text = (key: string) => {
      const node = element(container, `[data-transcript-row="${key}"]`).firstChild;
      if (!node) throw new Error("Missing displayed text");
      return node;
    };
    const last = text("last");
    const selection = document.getSelection();
    if (!selection) throw new Error("Missing selection");
    selection.setBaseAndExtent(last, 3, text("first"), 2);
    fireEvent(document, new Event("selectionchange"));
    rerender(rows(false));
    fireEvent(document, new Event("selectionchange"));
    await act(async () => rerender(rows(true)));
    expect(selection.anchorNode).toBe(last);
    expect(selection.focusNode).toBe(text("first"));
    expect([selection.anchorOffset, selection.focusOffset]).toEqual([3, 2]);
    rerender(rows(false));
    selection.setBaseAndExtent(last, 1, last, 3);
    fireEvent(document, new Event("selectionchange"));
    await act(async () => rerender(rows(true)));
    expect(selection.toString()).toBe("fg");
  });

  it("keeps a schedule action in flight across removal, including its eventual error", async () => {
    const view = new TranscriptView(document, identity);
    const request = deferred<{ ok: boolean }>();
    const run = vi.fn(() => request.promise);
    const records = [{ kind: "schedule-run", id: "record", recordedAt: 20, title: "Daily",
      run: { routineId: "r", firedAt: "2026-12-04T00:00:00.000Z", status: "done" } }] as const;
    const tree = <TooltipProvider><TranscriptRenderer view={view} entries={[prompt, answer]} streaming={false}
      currentSessionId="s" onOpenRoutine={vi.fn()} onRunRoutine={run} runnableRoutineIds={new Set(["r"])}
      scheduleRunRecords={records} /></TooltipProvider>;
    const { container, rerender } = render(tree);
    fireEvent.click(element(container, "#record button"));
    rerender(<div />);
    rerender(tree);
    expect(element(container, "#record button")).toBeDisabled();
    await act(async () => request.resolve({ ok: false }));
    rerender(<div />);
    rerender(tree);
    expect(element(container, "#record [role=alert]")).toBeVisible();
    expect(run).toHaveBeenCalledExactlyOnceWith("r", "s");
  });

  it("pins composing, dragged and modal controls until their interactions end", async () => {
    const view = new TranscriptView(document, identity);
    const { container } = render(<InteractionSurface view={view} />);
    const editor = element(container, "textarea");
    fireEvent.compositionStart(editor);
    expect(view.isPinned("item")).toBe(true);
    fireEvent.compositionEnd(editor);
    expect(view.isPinned("item")).toBe(false);
    fireEvent.dragStart(editor);
    expect(view.isPinned("item")).toBe(true);
    fireEvent.dragEnd(editor);
    expect(view.isPinned("item")).toBe(false);
    fireEvent.click(element(container, "button"));
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    container.append(dialog);
    expect(view.isPinned("item")).toBe(true);
    await act(async () => dialog.remove());
    expect(view.isPinned("item")).toBe(false);
  });

  it("keeps a large draft and independent flags until its tile closes", () => {
    const view = new TranscriptView(document, identity);
    const sibling = new TranscriptView(document, { ...identity, tile: "b" });
    const draft = { target: messageTarget([prompt], prompt), key: "k", text: "a".repeat(2 * 1024 * 1024), focus: false };
    view.edit(draft);
    const finish = view.start("run");
    for (let i = 0; i < 50000; i++) view.toggle(String(i));
    for (let i = 0; i < 50000; i += 2) view.toggle(String(i));
    expect(Array.from({ length: 50000 }, (_, i) => view.mask(String(i)) === BigInt(i % 2)).every(Boolean)).toBe(true);
    expect(view.editing).toBe(draft);
    sibling.toggle("2");
    view.release();
    finish?.("late");
    expect(view.schedule("run")).toBeUndefined();
    expect(view.editing).toBeUndefined();
    expect(view.mask("3")).toBe(0n);
    expect(sibling.mask("2")).toBe(1n);
  });
});
