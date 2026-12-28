// @vitest-environment jsdom
import "../../../../../test/renderer/setup.ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MessageQueuePanel } from "../MessageQueuePanel.js";
import { ConversationInputQueue, type ConversationInputClaim } from "../../../../engine/conversation-input-queue.js";
import type { MessageQueueItem, MessageQueueView } from "../../state/message-queue-store.js";
import { t } from "../../../../i18n/runtime.js";
import { setLocale } from "../../../../i18n/runtime.js";

function renderQueuePanel(hold = false, texts = ["first queued message", "second queued message"], running = false) {
  const queue = new ConversationInputQueue();
  for (const text of texts) queue.add(text, "steer");
  const listeners = new Set<() => void>();
  const display = (): readonly MessageQueueItem[] => queue.snapshot().rows.map(row => ({
    ...row,
    ...(row.delivery.state === "reserved" ? { handoffReservationId: row.delivery.requestId } : {}),
    ...(row.delivery.state === "handed-off" ? { handedOffAs: row.delivery.handoffId } : {}),
  }));
  let items = display();
  const update = (action: () => void) => {
    action();
    items = display();
    for (const listener of listeners) listener();
  };
  const store: MessageQueueView = {
    subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    getItems: () => items,
    update: async (id, text) => { update(() => queue.edit(id, text)); return true; },
    remove: id => update(() => queue.remove(id)),
    move: async (id, direction) => { update(() => queue.move(id, direction)); return items; },
    toggleSelect: id => update(() => queue.select(id, !items.find(row => row.id === id)?.selected)),
  };
  const reserve = (ids?: ReadonlySet<string>): ConversationInputClaim => {
    let claim: ConversationInputClaim | undefined;
    update(() => queue.tryClaim(row => { claim = row; return true; }, { ids, turnId: "active-turn" }));
    if (!claim) throw new Error("Queue claim was refused");
    return claim;
  };
  const onSendNow = vi.fn();
  render(<MessageQueuePanel store={store} onSendNow={onSendNow} heldByApproval={hold} running={running} />);
  return { store, onSendNow, reserve, queue, update };
}

describe("MessageQueuePanel keyboard navigation", () => {
  it("labels the waiting row without changing the submitted text, then clears just the suffix", () => {
    const { queue, update } = renderQueuePanel(false, [], true);
    act(() => update(() => { queue.add("read the file", "steer", undefined, true); }));
    const row = screen.getByTestId("message-queue-row-text");
    expect(row).toHaveTextContent(t("messageQueuePanel.terminalWaiting"));
    const [waiting] = queue.snapshot().rows;
    expect(waiting.text).toBe("read the file");
    act(() => update(() => queue.releaseTerminalRows(new Set([waiting.id]))));
    expect(row.textContent).toBe("read the file");
  });

  it("shares the action track with delivery status and compacts Send now in narrow rails", () => {
    const { queue, reserve, update } = renderQueuePanel();
    const claim = reserve(new Set(queue.snapshot().rows.slice(0, 1).map(row => row.id)));
    act(() => update(() => queue.handOff(claim.requestId, "delivering")));
    const panel = screen.getByTestId("message-queue-panel");
    const [locked, pending] = within(panel).getAllByTestId("message-queue-row");
    expect(panel).toHaveClass("@container");
    expect(within(panel).getByTestId("message-queue-list")).toHaveClass("grid-cols-[auto_minmax(0,1fr)_auto_auto]");
    expect(locked).toHaveClass("col-span-4", "grid-cols-subgrid");
    expect(within(locked).getByTestId("message-queue-row-text")).toHaveClass("min-w-0");
    expect(within(locked).getByTestId("message-queue-row-mode")).toHaveClass("col-start-3");
    expect(within(locked).getByTestId("message-queue-row-handed-off").parentElement).toHaveClass("col-start-4");
    expect(within(locked).queryByRole("button")).toBeNull();
    const send = within(pending).getByTestId("message-queue-row-send-now-button");
    expect(send.closest(".col-start-4")).toBeTruthy();
    expect(send).toHaveClass("@max-[560px]:w-5");
    expect(send).toHaveAccessibleName("지금 보내기: second queued message");
    expect(send).toHaveAttribute("title", "지금 보내기: second queued message");
    expect(send.querySelector("svg.lucide-send")).toHaveAttribute("aria-hidden", "true");
    expect(send.lastElementChild).toHaveClass("@max-[560px]:hidden");
  });

  it("keeps focus on the disclosure when expanding the queue", async () => {
    renderQueuePanel();
    const disclosure = within(screen.getByTestId("message-queue-panel")).getByRole("button", { expanded: true });
    disclosure.focus();
    fireEvent.click(disclosure);
    fireEvent.click(disclosure);
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));

    expect(disclosure).toHaveAttribute("aria-expanded", "true");
    expect(document.activeElement).toBe(disclosure);
  });

  it("moves focus between queue rows with ArrowUp and ArrowDown", () => {
    renderQueuePanel();
    const rows = screen.getAllByTestId("message-queue-row");

    rows[0].focus();
    fireEvent.keyDown(rows[0], { key: "ArrowDown" });
    expect(document.activeElement).toBe(rows[1]);

    fireEvent.keyDown(rows[1], { key: "ArrowUp" });
    expect(document.activeElement).toBe(rows[0]);
  });

  it("names the list and controls, and keeps a single row in the tab order", () => {
    renderQueuePanel(false, ["first queued message", "second queued message"], true);
    const list = screen.getByRole("list", { name: "대기열" });
    const first = within(list).getByRole("listitem", { name: "first queued message" });
    const second = within(list).getByRole("listitem", { name: "second queued message" });
    expect(first).toHaveAttribute("tabindex", "0");
    expect(second).toHaveAttribute("tabindex", "-1");
    expect(within(first).getByRole("button", { name: "선택: first queued message", pressed: false })).toHaveAttribute("tabindex", "-1");
    expect(within(first).getByRole("button", { name: "지금 보내기 (진행 중인 응답 중지): first queued message" })).toHaveAttribute("tabindex", "-1");
    first.focus();
    fireEvent.keyDown(first, { key: "ArrowDown" });
    expect(second).toHaveAttribute("tabindex", "0");
    expect(first).toHaveAttribute("tabindex", "-1");
    fireEvent.keyDown(second, { key: "ArrowRight" });
    expect(within(second).getByRole("button", { name: "선택: second queued message" })).toHaveFocus();
  });

  it("toggles the focused queue row with Space", async () => {
    renderQueuePanel();
    const row = screen.getAllByTestId("message-queue-row")[0];

    row.focus();
    fireEvent.keyDown(row, { key: " " });

    await waitFor(() => {
      expect(screen.getAllByTestId("message-queue-row")[0]).toHaveAttribute("data-selected", "true");
    });
  });

  it("reorders with labelled buttons and keeps focus on the moved row", async () => {
    const { store } = renderQueuePanel();
    const firstRow = screen.getAllByTestId("message-queue-row")[0];
    const up = screen.getAllByTestId("message-queue-row-move-up");
    const down = screen.getAllByTestId("message-queue-row-move-down");
    expect(up[0]).toBeDisabled();
    expect(down[1]).toBeDisabled();
    expect(down[0].getAttribute("aria-label")).toBeTruthy();

    down[0].focus();
    await act(async () => { fireEvent.click(down[0]); });

    expect(store.getItems().map((item) => item.text)).toEqual(["second queued message", "first queued message"]);
    expect(document.activeElement).toBe(firstRow);
    expect(firstRow).toHaveAttribute("aria-posinset", "2");
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("first queued message"));
  });

  it("reorders with Alt and arrow keys while ordinary arrows only navigate", async () => {
    const { store } = renderQueuePanel();
    const rows = screen.getAllByTestId("message-queue-row");
    rows[0].focus();

    await act(async () => { fireEvent.keyDown(rows[0], { key: "ArrowDown", altKey: true }); });

    expect(store.getItems().map((item) => item.text)).toEqual(["second queued message", "first queued message"]);
    expect(document.activeElement).toBe(rows[0]);
    await act(async () => { fireEvent.keyDown(rows[0], { key: "ArrowUp", altKey: true }); });
    expect(store.getItems().map((item) => item.text)).toEqual(["first queued message", "second queued message"]);
  });

  it("names a pasted text instead of printing it and keeps its line breaks through an edit", async () => {
    const message = "Why?\n\n----- Pasted text #1 (2 lines) -----\nfirst\n\tsecond\n----- end Pasted text #1 -----";
    const { store } = renderQueuePanel(false, [message]);
    expect(screen.getByTestId("message-queue-row-text").textContent).toBe("Why? [Pasted text #1 +2 lines]");
    fireEvent.click(screen.getByTestId("message-queue-row-edit-button"));
    const input = screen.getByTestId("message-queue-row-edit");
    fireEvent.change(input, { target: { value: message.replace("Why?", "How?") } });
    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    await act(async () => { fireEvent.keyDown(input, { key: "Enter" }); });
    expect(store.getItems().map(item => item.text)).toEqual([message.replace("Why?", "How?")]);
  });

  it("keeps delivering rows fixed and does not reorder while editing", () => {
    const { store, queue, reserve, update } = renderQueuePanel();
    act(() => {
      const claim = reserve(new Set([store.getItems()[0].id]));
      update(() => queue.handOff(claim.requestId, claim.requestId));
    });
    expect(screen.getAllByTestId("message-queue-row-move-up")).toHaveLength(1);
    expect(screen.getByTestId("message-queue-row-move-up")).toBeDisabled();
    fireEvent.click(screen.getByTestId("message-queue-row-edit-button"));
    const input = screen.getByTestId("message-queue-row-edit");
    // The edit field is an input, so it is the recessed input primitive (docs/DESIGN.md, Depth), not a bordered box.
    expect(input.getAttribute("data-depth")).toBe("sink");
    fireEvent.keyDown(input, { key: "ArrowUp", altKey: true });
    expect(store.getItems().map((item) => item.text)).toEqual(["first queued message", "second queued message"]);
  });
});

describe("MessageQueuePanel colour contract", () => {
  it("uses the control outline token on an empty enabled selector", () => {
    renderQueuePanel(false, ["queued message"]);
    expect(screen.getByTestId("message-queue-panel")).toHaveClass("bg-input-bar");
    const selector = screen.getByRole("button", { name: "선택: queued message", pressed: false });
    expect(selector).toBeEnabled();
    expect(selector).toHaveClass("border-ui-line");
  });

  // Accent is a light surface tint; queue text and selected borders need foreground tokens.
  it("never paints a foreground or border with the accent surface token", async () => {
    const { store } = renderQueuePanel();
    const first = store.getItems()[0];
    expect(first).toBeDefined();
    store.toggleSelect(first!.id);
    await waitFor(() => {
      expect(screen.getAllByTestId("message-queue-row")[0]).toHaveAttribute("data-selected", "true");
    });

    const panel = screen.getByTestId("message-queue-panel");
    for (const el of [panel, ...panel.querySelectorAll<HTMLElement>("*")]) {
      const classes = typeof el.className === "string" ? el.className : "";
      expect(classes).not.toMatch(/(?:^|\s)text-accent(?:\/|\s|$)/);
      expect(classes).not.toMatch(/(?:^|\s)border-accent(?:\/|\s|$)/);
      expect(classes).not.toMatch(/(?:^|\s)bg-accent(?:\/|\s|$)/);
    }
  });

  it("keeps the per-row inject action rendered, labelled and wired", () => {
    const { onSendNow } = renderQueuePanel();
    const injectButtons = screen.getAllByTestId("message-queue-row-send-now-button");
    expect(injectButtons).toHaveLength(2);
    expect(injectButtons[0]!.getAttribute("aria-label")).toBeTruthy();

    fireEvent.click(injectButtons[0]!);
    expect(onSendNow).toHaveBeenCalledTimes(1);
  });

  it("disables send-now while a pending approval holds the queue", () => {
    const { onSendNow } = renderQueuePanel(true, ["held message"]);
    const sendNow = screen.getByTestId("message-queue-row-send-now-button") as HTMLButtonElement;
    expect(sendNow.disabled).toBe(true);
    fireEvent.click(sendNow);
    expect(onSendNow).not.toHaveBeenCalled();
  });

  // Hover is a cue of its own: a line and the stronger hover surface, since actions are always shown in wide panels.
  it("draws a visible hover line on an editable row, and none on a delivering one", () => {
    const { queue, reserve, update } = renderQueuePanel();
    const claim = reserve(new Set(queue.snapshot().rows.slice(0, 1).map(row => row.id)));
    act(() => update(() => queue.handOff(claim.requestId, "delivering")));
    const [locked, pending] = screen.getAllByTestId("message-queue-row");
    expect(pending).toHaveClass("border", "border-transparent", "hover:border-ui-line", "hover:bg-accent");
    expect(pending).not.toHaveClass("hover:bg-muted");
    expect(locked!.className).not.toMatch(/hover:/);
  });
});

describe("MessageQueuePanel Send now while a response runs", () => {
  it("keeps Send as the mark mid-turn and adds a stop badge in its corner, with the stop wording in its name", () => {
    renderQueuePanel(false, ["queued message"], true);
    const send = screen.getByTestId("message-queue-row-send-now-button");
    // Send stays the primary mark in both the labelled and the icon-only form, so the row never shows a bare Stop.
    expect(send.querySelector("svg.lucide-square")).toBeNull();
    const mark = within(send).getByTestId("message-queue-row-send-now-mark");
    expect(send.firstElementChild).toBe(mark);
    expect(mark).toHaveAttribute("aria-hidden", "true");
    // The badge sits inside the 14px icon box (no negative offset into the label gap), in both forms.
    expect(mark).toHaveClass("relative", "size-3.5");
    const glyph = mark.querySelector("svg.lucide-send");
    expect(glyph).not.toBeNull();
    const badge = within(send).getByTestId("message-queue-row-send-now-stop-badge");
    expect(mark).toContainElement(badge);
    expect(badge).toHaveClass("absolute", "right-0", "bottom-0", "size-1.5", "bg-current");
    expect(badge.className).not.toMatch(/-right-|-bottom-/);
    // Forced colors (Windows high contrast) repaint backgrounds as Canvas; the badge stays visible as CanvasText.
    expect(badge).toHaveClass("forced-colors:bg-[CanvasText]");
    // No ring repeats a ground colour: the glyph is notched under the badge, so it reads on any row state.
    expect(badge.className).not.toMatch(/(?:^|\s)ring-/);
    expect(glyph).toHaveClass("ave-glyph-notch-br");
    expect(send).toHaveAccessibleName("지금 보내기 (진행 중인 응답 중지): queued message");
    expect(send).toHaveAttribute("title", "지금 보내기 (진행 중인 응답 중지): queued message");
  });

  it("shows Send without the stop badge when idle", () => {
    renderQueuePanel(false, ["queued message"], false);
    const send = screen.getByTestId("message-queue-row-send-now-button");
    expect(within(send).queryByTestId("message-queue-row-send-now-stop-badge")).toBeNull();
    expect(send.querySelector("svg.lucide-send")).not.toBeNull();
    expect(send.querySelector("svg.lucide-send")).not.toHaveClass("ave-glyph-notch-br");
    expect(send).toHaveAccessibleName("지금 보내기: queued message");
  });
});

describe("MessageQueuePanel guide reservation", () => {
  it("shows progress before acceptance and prevents pointer and keyboard mutation", () => {
    const { store, onSendNow, reserve, queue, update } = renderQueuePanel();
    let reservation!: ConversationInputClaim;
    act(() => { reservation = reserve(); });
    const rows = screen.getAllByTestId("message-queue-row");
    expect(screen.getAllByTestId("message-queue-row-handoff-in-progress")).toHaveLength(2);
    expect(screen.queryByTestId("message-queue-row-handed-off")).toBeNull();
    expect(screen.queryByTestId("message-queue-row-send-now-button")).toBeNull();
    expect(screen.queryByTestId("message-queue-row-move-up")).toBeNull();
    expect(rows[0]).toHaveAttribute("aria-busy", "true");
    fireEvent.keyDown(rows[0], { key: "ArrowDown", altKey: true });
    fireEvent.keyDown(rows[0], { key: "Delete" });
    fireEvent.keyDown(rows[0], { key: " " });
    fireEvent.doubleClick(screen.getAllByTestId("message-queue-row-text")[0]);
    expect(screen.queryByTestId("message-queue-row-edit")).toBeNull();
    expect(store.getItems().map((item) => item.text)).toEqual(["first queued message", "second queued message"]);
    expect(store.getItems().some(item => item.selected)).toBe(false);
    expect(onSendNow).not.toHaveBeenCalled();
    act(() => update(() => queue.refuse(reservation.requestId)));
    expect(screen.queryByTestId("message-queue-row-handoff-in-progress")).toBeNull();
    expect(screen.getAllByTestId("message-queue-row-send-now-button")).toHaveLength(2);
  });

  it("keeps a pending neighbour from crossing a reservation and changes the badge only after acceptance", () => {
    const { store, reserve, queue, update } = renderQueuePanel();
    let reservation!: ConversationInputClaim;
    act(() => { reservation = reserve(new Set([store.getItems()[0].id])); });
    expect(screen.getByTestId("message-queue-row-move-up")).toBeDisabled();
    act(() => update(() => queue.handOff(reservation.requestId, reservation.requestId)));
    expect(screen.queryByTestId("message-queue-row-handoff-in-progress")).toBeNull();
    expect(screen.getByTestId("message-queue-row-handed-off")).toBeVisible();
  });

  it("removes the selector and selection styling while the row is locked", () => {
    const { store, reserve, queue, update } = renderQueuePanel();
    const [lockedRow, pendingRow] = screen.getAllByRole("listitem");
    const firstId = store.getItems()[0].id;
    fireEvent.click(within(lockedRow).getByRole("button", { name: "선택: first queued message" }));
    let reservation!: ConversationInputClaim;
    act(() => { reservation = reserve(new Set([firstId])); });
    expect(lockedRow).toHaveAttribute("aria-disabled", "true");
    expect(lockedRow).not.toHaveAttribute("aria-selected");
    expect(lockedRow).toHaveAttribute("data-selected", "false");
    expect(within(lockedRow).queryByRole("button")).toBeNull();
    expect(lockedRow.firstElementChild).toHaveAttribute("aria-hidden", "true");
    expect(lockedRow.firstElementChild).toHaveClass("size-3.5", "shrink-0");
    expect(within(pendingRow).getByRole("button", { name: "선택: second queued message" })).toBeEnabled();
    act(() => update(() => queue.handOff(reservation.requestId, reservation.requestId)));
    expect(lockedRow).toHaveAttribute("aria-disabled", "true");
    expect(within(lockedRow).queryByRole("button")).toBeNull();
    expect(lockedRow).not.toHaveAttribute("tabindex");
    lockedRow.focus();
    expect(lockedRow).not.toHaveFocus();
    fireEvent.keyDown(lockedRow, { key: "Enter" });
    fireEvent.keyDown(lockedRow, { key: " " });
    expect(store.getItems().find(row => row.id === firstId)?.selected).toBe(false);
  });
});

describe("MessageQueuePanel row modes and pause", () => {
  afterEach(() => { setLocale("ko"); });

  it.each(["edit", "remove"] as const)("announces a stale %s even when the admitted row disappears", async action => {
    const row = { id: "pending", text: "original", selected: false, createdAt: 0, expiresAt: 1 };
    const rows = [row];
    const empty: MessageQueueItem[] = [];
    const change = vi.fn<(onStale?: () => void) => void>();
    const store: MessageQueueView = {
      getItems: () => rows,
      subscribe: () => () => {},
      update: async (_id, _text, onStale?: () => void) => { change(onStale); return false; },
      remove: (_id, onStale?: () => void) => change(onStale),
      move: async () => [row],
      toggleSelect: () => {},
    };
    const onSendNow = vi.fn();
    const panel = render(<MessageQueuePanel store={store} onSendNow={onSendNow} heldByApproval={false} />);
    fireEvent.click(screen.getByRole("button", { name: action === "edit" ? "수정: original" : "제거: original" }));
    if (action === "edit") {
      const input = screen.getByRole("textbox", { name: "대기열 메시지 수정: original" });
      fireEvent.change(input, { target: { value: "changed" } });
      fireEvent.keyDown(input, { key: "Enter" });
    }
    expect(change).toHaveBeenCalledOnce();
    panel.rerender(<MessageQueuePanel store={{ ...store, getItems: () => empty }} onSendNow={onSendNow} heldByApproval={false} />);
    act(() => { change.mock.calls[0]?.[0]?.(); });
    expect(await screen.findByRole("status")).toHaveTextContent("이 메시지는 대기열에서 더 이상 수정하거나 제거할 수 없습니다.");
  });

  function renderModes(options: { paused?: boolean; hold?: boolean } = {}) {
    const queue = new ConversationInputQueue();
    queue.add("steer this turn", "steer");
    queue.add("send after the turn", "queue");
    if (options.paused) queue.pause();
    const listeners = new Set<() => void>();
    const display = (): readonly MessageQueueItem[] => queue.snapshot().rows.map(row => ({
      ...row, paused: queue.snapshot().paused || row.delivery.state === "paused",
    }));
    let items = display();
    const update = (action: () => void) => {
      action();
      items = display();
      for (const listener of listeners) listener();
    };
    const store: MessageQueueView = {
      subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
      getItems: () => items,
      update: async (id, text) => { update(() => queue.edit(id, text)); return true; },
      remove: id => update(() => queue.remove(id)),
      move: async (id, direction) => { update(() => queue.move(id, direction)); return items; },
      toggleSelect: id => update(() => queue.select(id, !items.find(row => row.id === id)?.selected)),
    };
    const onSendNow = vi.fn();
    const onResume = vi.fn();
    const view = render(<MessageQueuePanel store={store} onSendNow={onSendNow} heldByApproval={options.hold ?? false}
      paused={queue.snapshot().paused} onResume={onResume} />);
    onResume.mockImplementation(() => {
      update(() => queue.resume());
      view.rerender(<MessageQueuePanel store={store} onSendNow={onSendNow} heldByApproval={false}
        paused={queue.snapshot().paused} onResume={onResume} />);
    });
    return { store, queue, onSendNow, onResume, update };
  }

  it("labels each row with the mode it will be delivered in", () => {
    renderModes();
    const modes = screen.getAllByTestId("message-queue-row-mode");
    expect(modes.map(mode => [mode.getAttribute("data-mode"), mode.textContent])).toEqual([["steer", "반영"], ["queue", "끝난 뒤"]]);
    expect(modes[0]).toHaveAttribute("title", "진행 중인 응답에 반영됩니다.");
    // Below the narrow threshold the chip yields width to the row text: a glyph shows, and the name stays for assistive tech.
    for (const mode of modes) {
      expect(within(mode).getByTestId("message-queue-row-mode-icon")).toHaveClass("hidden", "@max-[360px]:block");
      expect(within(mode).getByTestId("message-queue-row-mode-icon")).toHaveAttribute("aria-hidden", "true");
      expect(mode.querySelector("span")).toHaveClass("@max-[360px]:sr-only");
    }
    expect(screen.queryByTestId("message-queue-paused-notice")).toBeNull();
  });

  it("edits, removes and sends a row now from its own actions", () => {
    const { queue, onSendNow } = renderModes();
    const [first] = screen.getAllByTestId("message-queue-row");
    fireEvent.click(within(first).getByRole("button", { name: "수정: steer this turn" }));
    const input = screen.getByRole("textbox", { name: "대기열 메시지 수정: steer this turn" });
    fireEvent.change(input, { target: { value: "steer differently" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(queue.snapshot().rows[0]?.text).toBe("steer differently");

    const second = screen.getAllByTestId("message-queue-row")[1];
    fireEvent.click(within(second).getByRole("button", { name: "지금 보내기: send after the turn" }));
    expect(onSendNow).toHaveBeenCalledWith(expect.objectContaining({ text: "send after the turn", mode: "queue" }));

    fireEvent.click(within(second).getByRole("button", { name: "제거: send after the turn" }));
    expect(queue.snapshot().rows.map(row => row.text)).toEqual(["steer differently"]);
  });

  it("reopens the row editor with the typed text when the edit is refused", async () => {
    const { store } = renderModes();
    vi.spyOn(store, "update").mockResolvedValue(false);
    const [first] = screen.getAllByTestId("message-queue-row");
    fireEvent.click(within(first).getByRole("button", { name: "수정: steer this turn" }));
    const input = screen.getByTestId("message-queue-row-edit");
    fireEvent.change(input, { target: { value: "a longer text the queue has no room for" } });
    await act(async () => { fireEvent.keyDown(input, { key: "Enter" }); });
    expect(screen.getByTestId("message-queue-row-edit")).toHaveValue("a longer text the queue has no room for");
  });

  it("shows a paused queue with a resume action that clears the pause", () => {
    const { queue, onResume } = renderModes({ paused: true });
    expect(within(screen.getByTestId("message-queue-notice")).getByRole("status")).toContainElement(screen.getByTestId("message-queue-paused-notice"));
    expect(screen.queryByTestId("message-queue-row-paused")).toBeNull();
    const resume = screen.getByRole("button", { name: "대기 중인 메시지 계속 보내기" });
    fireEvent.click(resume);
    expect(onResume).toHaveBeenCalledOnce();
    expect(queue.snapshot().paused).toBe(false);
    expect(screen.queryByTestId("message-queue-paused-notice")).toBeNull();
    expect(screen.queryByTestId("message-queue-row-paused")).toBeNull();
  });

  it.each([
    ["en", "Queue paused. Resume automatic sending or choose Send now for a message."],
    ["ko", "대기열이 일시 중지됐습니다. 계속 보내거나 메시지에서 지금 보내기를 선택하세요."],
  ])("explains automatic and manual sending in %s while paused", (locale, notice) => {
    setLocale(locale);
    const { onSendNow } = renderModes({ paused: true });
    expect(screen.getByTestId("message-queue-paused-notice")).toHaveTextContent(notice);
    const [sendNow] = screen.getAllByTestId("message-queue-row-send-now-button");
    expect(sendNow).toBeEnabled();
    fireEvent.click(sendNow);
    expect(onSendNow).toHaveBeenCalledOnce();
    expect(onSendNow).toHaveBeenCalledWith(expect.objectContaining({ text: "steer this turn" }));
  });

  it("offers resume for a single paused row while the queue itself runs", () => {
    const { update, queue } = renderModes();
    act(() => update(() => queue.tryClaim(claim => { queue.refuse(claim.requestId, "provider-error"); return true; })));
    expect(screen.getAllByTestId("message-queue-row-paused")).toHaveLength(1);
    expect(screen.queryByTestId("message-queue-paused-notice")).toBeNull();
    expect(screen.getByTestId("message-queue-row-refusal-notice")).toHaveTextContent("보내지 못한 메시지가 있습니다. 다른 메시지는 계속 전송됩니다.");
    expect(screen.getByRole("button", { name: "대기 중인 메시지 계속 보내기" })).toBeEnabled();
  });

  it("keeps resume disabled while an approval holds the queue", () => {
    renderModes({ paused: true, hold: true });
    expect(screen.getByRole("button", { name: "대기 중인 메시지 계속 보내기" })).toBeDisabled();
  });
});
