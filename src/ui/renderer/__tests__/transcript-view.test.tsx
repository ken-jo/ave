import "../../../../test/renderer/setup.js";
import { makeMockAveApi } from "../../../../test/renderer/mock-ave-api.js";
import { act, fireEvent, render, renderHook } from "@testing-library/react";
import { useRef } from "react";
import { describe, expect, it, vi } from "vitest";
import { deferred } from "../../../__tests__/support/deferred.js";
import { TooltipProvider } from "../../../components/ui/tooltip.js";
import { appendUserEntry, applyToolEnd, applyToolStart, applyUserMessageFrame, type ChatEntry } from "../../../lib/chat-stream-state.js";
import { TranscriptRenderer } from "../components/TranscriptRenderer.js";
import { useChatState } from "../hooks/use-chat-state.js";
import type { AveApi } from "../types.js";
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
    rerender(<div />);
    rerender(tree([{ kind: "user", messageId: "earlier", text: "First" }, answer, ...structuredClone(entries)]));
    expect(element(container, group)).toHaveAttribute("aria-expanded", "true");
    expect(container).toHaveTextContent("Details");
    expect([...container.querySelectorAll(tools)].map(button => button.getAttribute("aria-expanded")))
      .toEqual(count === 1 ? ["true"] : ["true", "false"]);
    rerender(tree([{ ...prompt, text: "Rewritten" }, ...entries.slice(1)]));
    expect(element(container, group)).toHaveAttribute("aria-expanded", "false");
  });

  it.each([1, 2])("keeps an expanded call when another source joins a group of %i", count => {
    const view = new TranscriptView(document, identity);
    const start = (rows: ChatEntry[], groupId: string, toolUseId: string) =>
      applyToolStart(rows, { groupId, toolUseId, name: "read_file", input: { path: toolUseId } });
    const first = start([prompt], "g", "first");
    const initial = count === 1 ? first : start(first, "g", "second");
    const tree = (rows: ChatEntry[]) => <Timeline entries={[...rows, answer]} view={view} />;
    const { container, rerender } = render(tree(initial));
    fireEvent.click(element(container, group));
    if (count > 1) fireEvent.click(element(container, '[data-chat-entry-index="1"] button'));
    fireEvent.click(element(container, tools));
    rerender(tree(start(initial, "other", "third")));
    expect([...container.querySelectorAll(tools)].map(button => button.getAttribute("aria-expanded")))
      .toEqual(count === 1 ? ["true", "false"] : ["true", "false", "false"]);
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
    rerender(<div />);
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
    rerender(<div />);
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

  it("saves a draft on the same message after a reload returns its redacted text", () => {
    const view = new TranscriptView(document, identity);
    const save = vi.fn();
    const tree = (entries: ChatEntry[]) => <Timeline view={view} entries={entries} save={save} />;
    const { container, rerender } = render(tree([prompt]));
    fireEvent.click(element(container, '[data-testid="user-message-actions"] button'));
    fireEvent.change(element(container, "textarea"), { target: { value: "Revised" } });
    rerender(tree([{ ...prompt, text: "[redacted]" }]));
    expect(element(container, "textarea")).toHaveValue("Revised");
    fireEvent.click(element(container, '[data-testid="user-message-editor-save"]'));
    expect(save).toHaveBeenCalledExactlyOnceWith(0, "Revised");
  });

  const savedRow = { ...prompt, text: "02z777m" };
  const pendingRow = { kind: "user", text: prompt.text, createdAt: prompt.createdAt, awaitingHostId: true } as const;
  const twin = { ...pendingRow };
  const acknowledged = applyUserMessageFrame([twin], { text: twin.text, messageId: "first" });

  it.each([
    { reason: "empty timeline", row: prompt, interim: [], after: [{ ...prompt }] },
    { reason: "duplicate id", row: savedRow, prefix: [{ ...savedRow }, answer], after: [{ ...savedRow }] },
    { reason: "retired duplicate", row: savedRow, prefix: [{ ...savedRow }, answer], interim: [savedRow], after: [{ ...savedRow }] },
    { reason: "removal", row: savedRow, after: [{ ...prompt, messageId: "other" }] },
    { reason: "pending twin at edit", row: pendingRow, prefix: [twin], after: acknowledged },
    { reason: "saved twin before acknowledgement", row: pendingRow, interim: [prompt, pendingRow], after: acknowledged },
    { reason: "pending twin with acknowledgement", row: pendingRow, after: [...acknowledged, twin] },
  ])("keeps the draft for recovery after a $reason", async ({ row, prefix = [], interim, after }) => {
    const view = new TranscriptView(document, identity);
    const save = vi.fn();
    const tree = (entries: ChatEntry[]) => <Timeline view={view} entries={entries} save={save} />;
    const { container, rerender } = render(tree([...prefix, row]));
    fireEvent.click(element(container, `[data-chat-entry-index="${prefix.length}"] [data-testid="user-message-actions"] button`));
    const input = element(container, "textarea") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "private" } });
    const submit = () => element(container, '[data-testid="user-message-editor-save"]');
    if (interim) {
      rerender(tree(interim));
      expect(element(container, "textarea")).toBe(input);
      if (!interim.length) expect(submit()).toBeDisabled();
    }
    rerender(tree(after));
    expect(element(container, "textarea")).toBe(input);
    expect(input).toHaveValue("private");
    fireEvent.click(submit());
    const { api } = makeMockAveApi();
    const { result } = renderHook(() => useChatState(api as unknown as AveApi, () => {}));
    act(() => result.current.applyLoadedSession(after));
    await act(() => result.current.handleEditSave(0, "private", view));
    expect(save).not.toHaveBeenCalled();
    expect(api.chatEditResend).not.toHaveBeenCalled();
    expect(submit()).toBeDisabled();
    expect(element(container, '[role="status"]')).toBeVisible();
    expect(element(container, '[data-testid="user-message-bubble"]').compareDocumentPosition(input)
      & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(element(container, '[data-testid="user-message-actions"] button'));
    expect(input).toHaveFocus();
    input.select();
    expect(input.value.slice(input.selectionStart, input.selectionEnd)).toBe("private");
    rerender(tree([{ ...row }]));
    expect(submit()).toBeDisabled();
    rerender(tree([row]));
    expect(element(container, "textarea")).toBe(input);
    expect(submit()).toBeEnabled();
    fireEvent.click(element(container, '[data-testid="user-message-editor"] button'));
    fireEvent.click(element(container, '[data-testid="user-message-actions"] button'));
    expect(element(container, "textarea")).toHaveValue(row.text);
  });

  it.each(["unique", "duplicate"])("retains a dragged %s message and its selection through a history prepend", kind => {
    const view = new TranscriptView(document, identity);
    const tree = (entries: ChatEntry[]) => <Timeline view={view} entries={entries} />;
    const earlier = kind === "duplicate" ? { ...prompt } : { ...prompt, messageId: "earlier", text: "Before" };
    const rows = kind === "duplicate" ? [prompt, answer, { ...prompt }, { ...answer }] : [prompt, answer];
    const { container, rerender } = render(tree(rows));
    const bubble = (index: number) => element(container, `[data-chat-entry-index="${index}"] [data-testid="user-message-bubble"]`);
    const source = bubble(0);
    const text = source.querySelector(".select-text")?.firstChild;
    const selection = document.getSelection();
    if (!text || !selection) throw new Error("Missing drag source");
    const reply = element(container, '[data-chat-entry-index="1"] p');
    selection.setBaseAndExtent(text, 1, text, 4);
    fireEvent(document, new Event("selectionchange"));
    fireEvent.dragStart(source);
    rerender(tree([earlier, answer, ...structuredClone(rows)]));
    expect(bubble(2)).toBe(source);
    expect(element(container, '[data-chat-entry-index="3"] p')).toBe(reply);
    expect(selection.anchorNode).toBe(text);
    expect(selection.toString()).toBe("ead");
    fireEvent.dragEnd(source);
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

  it("guards a run across records and reopened views until settlement, without leaking its error", async () => {
    const first = new TranscriptView(document, identity);
    const next = new TranscriptView(document, identity);
    const pending = deferred<{ ok: boolean }>();
    const run = vi.fn(() => pending.promise);
    const records = ["older", "recent"].map((id, i) => ({
      kind: "schedule-run" as const, id, recordedAt: 20 + i, title: "Daily",
      run: { routineId: "r", firedAt: "2026-12-04T00:00:00.000Z", status: "done" as const },
    }));
    const tree = (view: TranscriptView) => <TooltipProvider><TranscriptRenderer view={view}
      entries={[prompt, answer]} streaming={false} currentSessionId="s" onOpenRoutine={vi.fn()}
      onRunRoutine={run} runnableRoutineIds={new Set(["r"])} scheduleRunRecords={records} /></TooltipProvider>;
    const { container, rerender } = render(tree(first));
    fireEvent.click(element(container, "#older button"));
    expect(element(container, "#recent button")).toBeDisabled();
    fireEvent.click(element(container, "#recent button"));
    rerender(<div />);
    first.release();
    rerender(tree(next));
    expect(element(container, "#older button")).toBeDisabled();
    fireEvent.click(element(container, "#recent button"));
    expect(run).toHaveBeenCalledExactlyOnceWith("r", "s");
    await act(async () => pending.resolve({ ok: false }));
    expect(container.querySelector("[role=alert]")).toBeNull();
    expect(element(container, "#recent button")).toBeEnabled();
    await act(async () => { fireEvent.click(element(container, "#recent button")); });
    expect(run).toHaveBeenCalledTimes(2);
    expect(element(container, "#recent [role=alert]")).toBeVisible();
  });

  it("keeps reasoning open for streamed suffixes and retires it on replacement", () => {
    const view = new TranscriptView(document, identity);
    const tree = (text: string, streaming = true) => <Timeline view={view} entries={[{ kind: "reasoning", text, streaming }]} />;
    const { container, rerender } = render(tree("One"));
    fireEvent.click(element(container, "button"));
    rerender(tree("One two"));
    expect(container).toHaveTextContent("One two");
    rerender(tree("One two three", false));
    expect(container).toHaveTextContent("One two three");
    rerender(tree("Other", false));
    expect(element(container, "button")).toHaveAttribute("aria-expanded", "false");
    rerender(tree("One two three", false));
    expect(element(container, "button")).toHaveAttribute("aria-expanded", "false");
  });

  it.each([[1, "1"], ["02z777m", "0muarvc"]])("checks exact tool input when replacing %s", (before, after) => {
    const view = new TranscriptView(document, identity);
    const tree = (limit: string | number) => <Timeline view={view} entries={[
      ...applyToolStart([prompt], { groupId: "g", toolUseId: "t", name: "read_file", input: { limit } }), answer,
    ]} />;
    const { container, rerender } = render(tree(before));
    fireEvent.click(element(container, group));
    fireEvent.click(element(container, tools));
    expect(element(container, tools)).toHaveAttribute("aria-expanded", "true");
    rerender(tree(after));
    expect(element(container, tools)).toHaveAttribute("aria-expanded", "false");
    rerender(tree(before));
    expect(element(container, tools)).toHaveAttribute("aria-expanded", "false");
  });

  it("rejects a replacement selection prefix with the same fingerprint", async () => {
    const view = new TranscriptView(document, identity);
    const tree = (text: string) => <Timeline view={view} entries={[prompt, { ...answer, text }]} />;
    const { container, rerender } = render(tree("02z777m"));
    const node = element(container, '[data-chat-entry-index="1"] p').firstChild;
    if (!node) throw new Error("Missing text");
    const selection = document.getSelection();
    selection?.setBaseAndExtent(node, 0, node, 3);
    fireEvent(document, new Event("selectionchange"));
    rerender(<div />);
    await act(async () => rerender(tree("0muarvc")));
    expect(selection?.isCollapsed).toBe(true);
  });

  it("evicts old exceptions under pressure and prunes retired rows while protecting the current draft", () => {
    const view = new TranscriptView(document, identity);
    const draft = { target: messageTarget([prompt], prompt), key: "k", text: "a".repeat(3 * 1024 * 1024), focus: false };
    view.edit(draft);
    const rows = Array.from({ length: 100 }, (_, i) => ({ view, key: String(i), prompt: "x".repeat(32768) }));
    for (const row of rows) view.toggle(row);
    expect(view.mask(rows[0])).toBe(0n);
    expect(view.mask(rows[99])).toBe(1n);
    expect(rows.filter(row => view.mask(row))).toHaveLength(55);
    view.start("run")("failed");
    expect(view.schedule("run")).toBe("failed");
    view.retain([[rows[98]]]);
    expect(view.mask(rows[98])).toBe(1n);
    expect(view.mask(rows[99])).toBe(0n);
    expect(view.schedule("run")).toBeUndefined();
    expect(view.editing).toBe(draft);
    view.release();
    expect(view.editing).toBeUndefined();
    expect(view.mask(rows[98])).toBe(0n);
  });

  it("keeps a paste larger than the display budget and resends the full visible text", () => {
    const view = new TranscriptView(document, identity);
    const save = vi.fn();
    const { container } = render(<Timeline view={view} entries={[prompt]} save={save} />);
    fireEvent.click(element(container, '[data-testid="user-message-actions"] button'));
    const editor = element(container, "textarea");
    fireEvent.change(editor, { target: { value: "Keep" } });
    const pasted = `Keep ${"b".repeat(2 * 1024 * 1024)} end `;
    fireEvent.change(editor, { target: { value: pasted } });
    expect(editor).toHaveValue(pasted);
    fireEvent.click(element(container, '[data-testid="user-message-editor-save"]'));
    expect(save).toHaveBeenCalledExactlyOnceWith(0, pasted);
  });
});
