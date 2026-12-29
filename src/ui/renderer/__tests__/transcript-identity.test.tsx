import "../../../../test/renderer/setup.js";
import { makeMockAveNamespace } from "../../../../test/renderer/mock-ave-api.js";
import { act, fireEvent, render } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { TranscriptStreamingContext } from "../components/TurnActionBar.js";
import { TooltipProvider } from "../../../components/ui/tooltip.js";
import {
  appendUserEntry, applyReasoningDelta, applyToolEnd, applyToolStart, applyUserMessageFrame,
  type ChatEntry, commitAssistantRound, upsertPermissionReview, upsertStreamingAssistant,
} from "../../../lib/chat-stream-state.js";
import { serializeHistoryMessage } from "../../../shared/chat-history.js";
import { formatFileMentionReference } from "../../../shared/file-mention-reference.js";
import type { ScheduleRunRecord } from "../../../shared/routines-types.js";
import { type SharedTranscriptProps, TranscriptRenderer } from "../components/TranscriptRenderer.js";
import { TranscriptView } from "../state/transcript-view.js";
import { historyToEntries } from "../utils/history.js";
import { TranscriptRenderer as Reference } from "./transcript-renderer-reference.js";

// Keys are absent from markup. Walk the committed tree from the root, since a DOM
// node's own fiber can point at the previous commit after a keyed move.
interface Fiber {
  key: string | null;
  index: number;
  type: string | { name?: string; displayName?: string } | null;
  tag: number;
  stateNode: unknown;
  child: Fiber | null;
  sibling: Fiber | null;
}

function snapshot(container: HTMLElement, target: HTMLElement | undefined, previous: WeakSet<Node>) {
  const rootKey = Object.keys(container).find(key => key.startsWith("__reactContainer$"));
  if (!rootKey) throw new Error("Missing renderer root");
  const root = Reflect.get(container, rootKey) as { stateNode: { current: Fiber } };
  const paths = new Map<Node, string>();
  function visit(fiber: Fiber, parent: string) {
    const type = typeof fiber.type === "string" ? fiber.type : fiber.type?.displayName ?? fiber.type?.name ?? fiber.tag;
    const path = fiber.type === TranscriptStreamingContext ? parent : `${parent}/${type}[${fiber.key === null ? `#${fiber.index}` : JSON.stringify(fiber.key)}]`;
    // The reference renders notices and actions inline. Normalize just the extra
    // context and leaf wrappers, preserving message keys, button slots and DOM survival.
    if (fiber.stateNode instanceof Node) {
      paths.set(fiber.stateNode, path
        .replace("/EnterScope[#0]/10[#0]/10[#0]/10[#0]/", "/EnterScope[#0]/10[#0]/10[#0]/")
        .replace(/\/AfterUserMessage\[("after-\d+")\]\/div\[#0\]/, "/div[$1]")
        .replace(/\/UserMessageAction\[(#\d+)\]\/Button\[#0\]/, "/Button[$1]"));
    }
    for (let child = fiber.child; child; child = child.sibling) visit(child, path);
  }
  visit(root.stateNode.current, "");
  // Compare each independent leaf at its public boundary. The header and
  // the work body stay separate, so a remount of either remains observable.
  const leaves = new Set<Element>(container.querySelectorAll(
    '[data-testid="work-group"] > button,[data-testid="schedule-run-record"],[data-testid="user-message-editor"],[data-testid="permission-review-status-card"]',
  ));
  for (const row of container.querySelectorAll('[data-testid="tool-row-header"]')) {
    if (row.parentElement) leaves.add(row.parentElement);
  }
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_ALL, {
    acceptNode: node => node.parentElement && leaves.has(node.parentElement) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
  });
  const nodes: string[] = [];
  const survivors: boolean[] = [];
  let focused = -1;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    // Plain text children can be set directly on a host element without a text fiber.
    const path = paths.get(node) ?? (node.nodeType === Node.TEXT_NODE && node.parentNode && paths.get(node.parentNode));
    if (!path) throw new Error(`Missing path for ${node.nodeName}`);
    if (node === document.activeElement) focused = nodes.length;
    survivors.push(previous.has(node));
    previous.add(node);
    // Verdict keys now include the source group. Compare their physical
    // owner and node survival independently of the expanded key.
    nodes.push(node instanceof HTMLElement && node.dataset.testid === "permission-review-status-card"
      ? "verdict" : `${path}:${node.nodeName}`);
    if (node instanceof HTMLElement && node.matches('[data-testid="work-group"] > button')) {
      nodes.push(String(node.getAttribute("aria-expanded")));
    }
  }
  const reviewCards = [...container.querySelectorAll<HTMLElement>('[data-testid="permission-review-status-card"]')];
  const reviews = reviewCards.map(card => [card.dataset.variant, card.dataset.status]);
  const owners = reviewCards.map(card => card.closest("[data-chat-entry-index]")?.getAttribute("data-chat-entry-index"));
  return { nodes, survivors, reviews, reviewCards, owners, focused, retained: !!target && document.activeElement === target };
}

interface Step extends Partial<Omit<SharedTranscriptProps, "view">> {
  label: string;
  entries: ChatEntry[];
  focus?: string;
  toggle?: string;
  menu?: "open" | "fork";
}

function compare(steps: Step[]) {
  function trace(Renderer: React.ComponentType<SharedTranscriptProps>) {
    const { ns, chooseNativeMenuCommand } = makeMockAveNamespace({ nativeContextMenu: true });
    vi.stubGlobal("ave", ns);
    const forks: number[] = [];
    let state: TranscriptView | undefined;
    const view = render(null);
    let target: HTMLElement | undefined;
    const previous = new WeakSet<Node>();
    try {
      return steps.map(({ label, focus, toggle, menu, ...props }) => {
        const lineage = props.currentSessionId ?? "s";
        if (state?.identity.lineage !== lineage) {
          state?.release();
          state = new TranscriptView(document, { tile: "left", scope: "main", lineage });
        }
        view.rerender(<TooltipProvider>
          <Renderer view={state} currentSessionId={lineage} streaming={false} processingDisplayLevel="full"
            actions={menu && { onFork: index => { forks.push(index); } }}
            onOpenRoutine={openRoutine} onPreviewTarget={preview} renderAfterUserMessage={afterPrompt} {...props} />
        </TooltipProvider>);
        if (menu === "open") fireEvent.contextMenu(view.getByTestId("user-message-bubble"));
        if (menu === "fork") act(() => chooseNativeMenuCommand("message.fork"));
        if (toggle) fireEvent.click(view.container.querySelector<HTMLButtonElement>(toggle) ?? failTarget(label));
        if (focus) {
          target = view.container.querySelector<HTMLElement>(focus) ?? failTarget(label);
          target.focus();
          expect(target, label).toHaveFocus();
        }
        return { ...snapshot(view.container, target, previous), forks: [...forks] };
      });
    } finally {
      view.unmount();
      vi.unstubAllGlobals();
      state?.release();
    }
  }
  const expected = trace(Reference);
  const actual = trace(TranscriptRenderer);
  steps.forEach(({ label }, i) => {
    expect.soft(actual[i].retained, `${label} kept the focused element`).toBe(expected[i].retained);
    expect.soft(actual[i].focused, `${label} focused node`).toBe(expected[i].focused);
    expect.soft(actual[i].forks, `${label} returned command`).toEqual(expected[i].forks);
    expect.soft(actual[i].owners, `${label} verdict owners`).toEqual(expected[i].owners);
    expect.soft(actual[i].reviews, `${label} verdicts`).toEqual(expected[i].reviews);
    expect.soft(actual[i].survivors, `${label} surviving nodes`).toEqual(expected[i].survivors);
    expect.soft(actual[i].nodes, `${label} key paths`).toEqual(expected[i].nodes);
  });
  return actual;
}

function failTarget(label: string): never {
  throw new Error(`Missing target in ${label}`);
}
const openRoutine = () => {};
const preview = () => {};
const afterPrompt = (id: string) => <button type="button" data-after-prompt={id}>{id}</button>;
const header = '[data-testid="work-group"] > button';
const file = '[data-testid="user-message-bubble"] button';
const prompt: ChatEntry = { kind: "user", text: "Read", messageId: "prompt", createdAt: 100 };
const answer: ChatEntry = { kind: "assistant", text: "[Reply](https://example.org)", phase: "final", createdAt: 400 };
const call = { groupId: "group", toolUseId: "read" };
const records: ScheduleRunRecord[] = [{
  kind: "schedule-run", id: "digest", title: "Daily digest", recordedAt: 200,
  run: { routineId: "digest", firedAt: "2026-12-04T00:00:00.000Z", status: "done" },
}];

describe("transcript key paths and focus", () => {
  it("opens a cached prompt's menu with current rewind availability", () => {
    const { ns, chooseNativeMenuCommand } = makeMockAveNamespace({ nativeContextMenu: true });
    vi.stubGlobal("ave", ns);
    const state = new TranscriptView(document, { tile: "left", scope: "main", lineage: "s" });
    const entries: ChatEntry[] = [prompt, answer, { kind: "user", text: "Continue", messageId: "next" }];
    const onReturnHere = vi.fn();
    const view = render(null);
    try {
      for (const streaming of [false, true, false]) {
        view.rerender(<TooltipProvider><TranscriptRenderer view={state} currentSessionId="s"
          entries={entries} streaming={streaming} actions={{ onReturnHere }} /></TooltipProvider>);
        fireEvent.contextMenu(view.getAllByTestId("user-message-bubble")[0]);
        expect(ns.ui?.showNativeContextMenu).toHaveBeenLastCalledWith(expect.objectContaining({
          commands: streaming ? ["message.copy"] : ["message.copy", "message.returnHere"],
        }));
      }
      act(() => chooseNativeMenuCommand("message.returnHere"));
      expect(onReturnHere).toHaveBeenCalledExactlyOnceWith(0);
    } finally {
      view.unmount();
      state.release();
      vi.unstubAllGlobals();
    }
  });

  it.each(["text", "reasoning"])("matches a %s-first round through tool and final commits", first => {
    const thought = first === "reasoning" ? "Looking" : "";
    const start = thought ? applyReasoningDelta([prompt], thought) : [prompt];
    const live = upsertStreamingAssistant(start, "Reading");
    const updated = upsertStreamingAssistant(live, "Reading files");
    const committed = commitAssistantRound(updated, {
      type: "assistant_round", text: "Reading files", hasToolCalls: true, messageId: "work",
    }, thought);
    const running = applyToolStart(committed, { ...call, name: "read_file" });
    const done = applyToolEnd(running, { ...call, result: "ok" });
    const reply = upsertStreamingAssistant(done, "Result");
    const final = commitAssistantRound(reply, {
      type: "assistant_round", text: "Result", stopReason: "end_turn", messageId: "final",
    }, "");
    compare([
      { label: "start", entries: start, streaming: true },
      { label: "draft", entries: live, streaming: true, focus: header },
      { label: "delta", entries: updated, streaming: true },
      { label: "tool commit", entries: committed, streaming: true },
      { label: "tool start", entries: running, streaming: true },
      { label: "tool end", entries: done, streaming: true },
      { label: "reply", entries: reply, streaming: true },
      { label: "final commit", entries: final, streaming: true },
      { label: "settled", entries: final },
    ]);
  });

  it("resolves a returned menu command after a prepend", () => {
    const [, returned] = compare([
      { label: "open", entries: [prompt], menu: "open" },
      { label: "fork", entries: [{ kind: "user", messageId: "before", text: "Earlier" }, answer, { ...prompt }], menu: "fork" },
    ]);
    expect(returned.forks).toEqual([2]);
  });

  it("keeps expansion on re-entry while a component-local choice resets", () => {
    const entries: ChatEntry[] = [prompt, { kind: "reasoning", text: "Details" }, answer];
    for (const Renderer of [Reference, TranscriptRenderer]) {
      const view = new TranscriptView(document, { tile: "left", scope: "main", lineage: "s" });
      const tree = <TooltipProvider><Renderer view={view} entries={entries} currentSessionId="s"
        processingDisplayLevel="full" streaming={false} /></TooltipProvider>;
      const rendered = render(tree);
      fireEvent.click(rendered.container.querySelector(header) ?? failTarget("header"));
      rendered.rerender(null);
      rendered.rerender(tree);
      expect(rendered.container.querySelector(header)).toHaveAttribute("aria-expanded", String(Renderer === TranscriptRenderer));
      rendered.unmount();
      view.release();
    }
  });

  it("matches acknowledgement and same-session history replay", () => {
    const text = formatFileMentionReference(1, { path: "src/example.ts", startLine: 3, endLine: 5, turnId: "source", hunkId: "change" });
    const pending = appendUserEntry([], text);
    const saved = applyUserMessageFrame(pending, { text, messageId: "saved" });
    const replay = () => historyToEntries([serializeHistoryMessage({
      role: "user", content: text, meta: { messageId: "saved", createdAt: 100 },
    }, 0)]);
    compare([
      { label: "optimistic prompt", entries: pending, streaming: true, focus: file },
      { label: "acknowledgement", entries: saved, streaming: true },
      { label: "replay", entries: replay() },
      { label: "anchored control", entries: replay(), focus: '[data-after-prompt="saved"]' },
      { label: "repeated replay", entries: replay() },
    ]);
  });

  it.each(["saved", undefined])("matches staged card replay with message id %s", messageId => {
    const replay = () => historyToEntries([serializeHistoryMessage({
      role: "user", content: "Trigger", meta: { messageId, importedTrigger: {
        sessionId: "source", source: "overlay:notes", prompt: "Trigger", summary: "From notes",
        toolCallCount: 0, importedAt: "2026-05-20T00:00:00.000Z",
      } },
    }, 0)]);
    const staged = replay();
    expect(staged[0]?.kind).toBe("imported_trigger");
    expect(staged[0]?.kind === "imported_trigger" && staged[0].messageId).toBe(messageId);
    compare([
      { label: "staged", entries: staged },
      { label: "restored", entries: replay() },
      { label: "shifted", entries: [prompt, answer, ...replay()] },
    ]);
  });

  it("keeps the reference provenance keys even when staged messages share a source", () => {
    const card = {
      kind: "imported_trigger", sessionId: "shared", source: "overlay:notes", prompt: "Trigger",
      summary: "Notes", toolCallCount: 0, importedAt: "2026-05-20T00:00:00.000Z",
    } as const;
    // The reference produces a duplicate key here. Keep the diagnostic local to this fixture.
    const report = console.error;
    const errors = vi.spyOn(console, "error").mockImplementation((message, ...args) => {
      if (!String(message).includes("same key")) report(message, ...args);
    });
    try {
      compare([{ label: "shared source", entries: [{ ...card, messageId: "first" }, { ...card, messageId: "second" }] }]);
    } finally {
      errors.mockRestore();
    }
  });

  it("matches legacy rows before a prompt and inside an expanded group", () => {
    const question: ChatEntry = { kind: "ask_user_answer", sourceToolUseId: "ask", rows: [{ label: "Q", value: "A" }] };
    const history: ChatEntry[] = [
      { kind: "system", text: "Notice" }, { kind: "checkpoint", removedMessages: 2, freedTokens: 10 },
      { kind: "session_resume", preambleChars: 50 }, question, { kind: "assistant", text: "Old" },
    ];
    const work: ChatEntry = { kind: "assistant", text: "[Progress](https://example.org)", phase: "work" };
    const entries = [...history, prompt, work, question, answer];
    const replaced = entries.map(entry => entry.kind === "assistant" || entry.kind === "user"
      ? { ...entry, messageId: entry.text } : entry);
    compare([
      { label: "legacy", entries: history },
      { label: "inline answer", entries, toggle: header, focus: '[data-testid="work-group"] a' },
      { label: "replacement ids", entries: replaced, workGroupsForceOpen: true },
      { label: "previous turn", entries: appendUserEntry(replaced, "Next"), streaming: true, workGroupsForceOpen: true },
    ]);
  });

  it("matches schedule movement, hidden groups, new prompts, session changes and rewind", () => {
    const entries: ChatEntry[] = [prompt, { kind: "assistant", text: "Work", phase: "work", createdAt: 300 },
      { kind: "reasoning", text: "Details" }, answer];
    const next = appendUserEntry(entries, "Next");
    const earlier: ChatEntry[] = [{ kind: "user", text: "Earlier" }, answer, ...entries];
    compare([
      { label: "expanded", entries, toggle: header, focus: "a" },
      { label: "insert", entries, scheduleRunRecords: records },
      { label: "remove", entries },
      { label: "reasoning", entries, processingDisplayLevel: "reasoning" },
      { label: "empty", entries, processingDisplayLevel: "tools" },
      { label: "visible", entries, processingDisplayLevel: "reasoning", workGroupsForceOpen: true },
      { label: "active empty", entries, streaming: true, processingDisplayLevel: "tools" },
      { label: "new prompt", entries: next, streaming: true, processingDisplayLevel: "tools" },
      { label: "session switch", entries: next, currentSessionId: "other" },
      { label: "shift", entries: earlier },
      { label: "rewind", entries, focus: "a" },
      { label: "truncate", entries: entries.slice(0, 2) },
      { label: "empty timeline", entries: [] },
    ]);
  });

  it("matches shifted turn boundaries and filtered work across schedule and display changes", () => {
    const tool = applyToolEnd(applyToolStart([prompt], { ...call, name: "read_file" }), call);
    const rows: ChatEntry[] = [...tool, answer, { kind: "user", text: "Explain", createdAt: 500 },
      { kind: "reasoning", text: "Details" }, answer];
    const hidden: ChatEntry[] = [{ kind: "assistant", text: "Planning", phase: "work" },
      { kind: "context_usage", tokensIn: 100, source: "compact-estimate" }];
    const steps: Step[] = [{ label: "expanded", entries: rows, toggle: header, focus: header }];
    for (const entries of [rows, [prompt, answer, ...rows], [prompt, ...hidden, ...rows.slice(1)]]) {
      for (const processingDisplayLevel of ["tools", "reasoning"] as const) {
        for (const scheduleRunRecords of [records, undefined]) {
          for (const streaming of [true, false]) {
            steps.push({ label: `transition ${steps.length}`, entries, streaming, processingDisplayLevel, scheduleRunRecords });
          }
        }
      }
    }
    compare(steps);
  });

  it("keeps sibling paths through prepends, middle jumps, hidden groups and tied records", () => {
    const first = applyToolEnd(applyToolStart([prompt], { ...call, name: "read_file" }), call);
    const next: ChatEntry = { kind: "user", messageId: "next", text: "Next", createdAt: 400 };
    const middle: ChatEntry[] = [next, { kind: "reasoning", text: "Inspecting" }, answer];
    const full = [...first, answer, ...middle];
    const tied = records.map(record => ({ ...record, recordedAt: 400 }));
    compare([
      { label: "middle", entries: middle },
      { label: "prepend", entries: full, focus: header },
      { label: "tie", entries: full, scheduleRunRecords: tied },
      { label: "hide", entries: full, scheduleRunRecords: tied, processingDisplayLevel: "tools" },
      { label: "show", entries: full },
      { label: "jump", entries: middle },
      { label: "return", entries: full },
    ]);
  });

  it("attaches a late verdict only to the verified call when an id is reused", () => {
    const review = { ...call, toolName: "read_file" };
    const pending = upsertPermissionReview([prompt], { ...review, status: "reviewing" });
    const second: ChatEntry = { kind: "user", messageId: "second", text: "Again" };
    const started = [...applyToolStart([...pending, answer, second], { ...call, name: "read_file" }), answer];
    const duplicate = [...applyToolStart([...started, prompt], { ...call, groupId: "later", name: "read_file" }), answer];
    const late = upsertPermissionReview(duplicate, { ...review, status: "auto_approved", verdictLevel: "low" });
    const view = new TranscriptView(document, { tile: "left", scope: "main", lineage: "s" });
    const tree = (entries: ChatEntry[]) => <TooltipProvider><TranscriptRenderer view={view}
      entries={entries} streaming={false} currentSessionId="s" workGroupsForceOpen /></TooltipProvider>;
    const rendered = render(tree(pending));
    const chip = () => rendered.getByTestId("permission-review-status-card");
    expect(chip()).toHaveAttribute("data-variant", "standalone");
    rendered.rerender(tree(started));
    expect(chip().closest("[data-chat-entry-index]")).toHaveAttribute("data-chat-entry-index", "4");
    rendered.rerender(tree(duplicate));
    expect(chip()).toHaveAttribute("data-status", "reviewing");
    rendered.rerender(tree(late));
    expect(chip()).toHaveAttribute("data-status", "auto_approved");
    expect(chip().closest("[data-chat-entry-index]")).toHaveAttribute("data-chat-entry-index", "4");
    rendered.rerender(tree(late.slice(0, 3)));
    expect(chip()).toHaveAttribute("data-variant", "standalone");
  });

  it("updates the same completed tool card when its review changes in another turn", () => {
    const review = { ...call, toolName: "read_file" };
    const pending = upsertPermissionReview([prompt], { ...review, status: "reviewing" });
    const second = appendUserEntry([...pending, answer], "Again");
    const done = applyToolEnd(applyToolStart(second, { ...call, name: "read_file" }), call);
    const entries = appendUserEntry([...done, answer], "Next");
    const approved = upsertPermissionReview(entries, { ...review, status: "auto_approved", verdictLevel: "low" });
    const verdict = { label: "late verdict", entries: approved, workGroupsForceOpen: true };
    const [before, after] = compare([
      { label: "completed", entries, workGroupsForceOpen: true },
      verdict,
    ]);
    const [fresh] = compare([verdict]);
    expect(before.reviews).toEqual([["attached", "reviewing"]]);
    expect(after.reviews).toEqual([["attached", "auto_approved"]]);
    expect(after.reviewCards[0]).toBe(before.reviewCards[0]);
    expect(after.reviews).toEqual(fresh.reviews);
    expect(after.nodes).toEqual(fresh.nodes);
  });

  it("matches a late verdict on a completed tool call", () => {
    const review = { ...call, toolName: "read_file" };
    const pending = upsertPermissionReview([prompt], { ...review, status: "reviewing" });
    const done = applyToolEnd(applyToolStart(pending, { ...call, name: "read_file" }), call);
    const entries = appendUserEntry([...done, answer], "Next");
    const approved = upsertPermissionReview(entries, { ...review, status: "auto_approved", verdictLevel: "low" });
    compare([
      { label: "pending", entries: pending, streaming: true },
      { label: "completed", entries, focus: header },
      { label: "late verdict", entries: approved },
    ]);
  });
});
