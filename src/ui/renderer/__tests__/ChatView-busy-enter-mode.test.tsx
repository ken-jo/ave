import "../../../../test/renderer/setup.js";
import { act, fireEvent, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { renderApp } from "../../../../test/renderer/render-app.js";
import { MOCK_DEFAULT_SETTINGS } from "../../../../test/renderer/mock-ave-api.js";
import { TEST_IDS, testIdSelector } from "../../../shared/test-ids.js";

function byTestId<T extends HTMLElement>(root: ParentNode, id: string): T {
  const element = root.querySelector<T>(`[data-testid="${id}"]`);
  if (!element) throw new Error(`${id} not rendered`);
  return element;
}

async function renderBusyChat(busyEnterMode?: "steer" | "queue") {
  const settings = busyEnterMode
    ? { ...MOCK_DEFAULT_SETTINGS, chat: { ...MOCK_DEFAULT_SETTINGS.chat, busyEnterMode } }
    : undefined;
  const app = await renderApp({ hasApiKey: true, ...(settings ? { settings } : {}) });
  const textarea = await waitFor(() => {
    const field = app.container.querySelector<HTMLTextAreaElement>(testIdSelector(TEST_IDS.composerTextarea));
    if (!field) throw new Error("composer textarea not rendered");
    return field;
  });
  app.api.chatSend.mockImplementation(() => new Promise(() => {}));
  fireEvent.change(textarea, { target: { value: "first" } });
  await act(async () => { fireEvent.click(byTestId(app.container, "composer-send-button")); });
  await act(async () => { app.emitChatStream({ type: "text_delta", streamId: 1, text: "partial answer" }); });
  const row = await waitFor(() => {
    const element = app.container.querySelector<HTMLElement>('[data-testid="composer-busy-enter-row"]');
    if (!element) throw new Error("busy Enter row not rendered");
    return element;
  });
  const type = (text: string) => fireEvent.change(textarea, { target: { value: text } });
  const lastAdd = () => app.api.chatQueueInput.mock.calls.map(([command]) => command).filter(command => command.kind === "add").at(-1);
  return { ...app, textarea, row, type, lastAdd };
}

describe("main chat busy Enter mode", () => {
  it("steers on Enter by default and offers sending after the turn", async () => {
    const app = await renderBusyChat();
    expect(app.row.getAttribute("data-busy-enter-mode")).toBe("steer");
    expect(app.row.textContent).toContain("Enter: 진행 중인 응답에 바로 반영");
    expect(app.textarea.getAttribute("placeholder")).toBe("Enter: 응답에 바로 반영 · Alt+Enter: 끝난 뒤 보내기 · Ctrl+Enter: 중단하고 보내기");

    const other = byTestId<HTMLButtonElement>(app.container, "composer-busy-enter-other");
    expect(other.getAttribute("aria-label")).toBe("응답이 끝난 뒤 보내기 (Alt+Enter)");
    expect(other.getAttribute("aria-keyshortcuts")).toBe("Alt+Enter");
    expect(other.disabled).toBe(true);

    app.type("nudge");
    const send = byTestId<HTMLButtonElement>(app.container, "composer-send-button");
    expect(send.getAttribute("aria-label")).toBe("진행 중인 응답에 지금 반영 (Enter)");
    await act(async () => { fireEvent.keyDown(app.textarea, { key: "Enter" }); });
    await waitFor(() => expect(app.lastAdd()).toMatchObject({ kind: "add", mode: "steer", text: "nudge" }));

    app.type("later");
    expect(other.disabled).toBe(false);
    await act(async () => { fireEvent.click(other); });
    await waitFor(() => expect(app.lastAdd()).toMatchObject({ kind: "add", mode: "queue", text: "later" }));
    await waitFor(() => expect(app.textarea.value).toBe(""));
  });

  it("sends the opposite mode with Alt+Enter", async () => {
    const app = await renderBusyChat();
    app.type("after this");
    await act(async () => { fireEvent.keyDown(app.textarea, { key: "Enter", altKey: true }); });
    await waitFor(() => expect(app.lastAdd()).toMatchObject({ kind: "add", mode: "queue", text: "after this" }));
  });

  it("queues on Enter when the setting says so and offers steering instead", async () => {
    const app = await renderBusyChat("queue");
    expect(app.row.getAttribute("data-busy-enter-mode")).toBe("queue");
    expect(app.row.textContent).toContain("Enter: 응답이 끝난 뒤 보내기");
    app.type("queued");
    await act(async () => { fireEvent.keyDown(app.textarea, { key: "Enter" }); });
    await waitFor(() => expect(app.lastAdd()).toMatchObject({ kind: "add", mode: "queue", text: "queued" }));

    app.type("steer it");
    const other = byTestId<HTMLButtonElement>(app.container, "composer-busy-enter-other");
    expect(other.getAttribute("aria-label")).toBe("진행 중인 응답에 지금 반영 (Alt+Enter)");
    await act(async () => { fireEvent.click(other); });
    await waitFor(() => expect(app.lastAdd()).toMatchObject({ kind: "add", mode: "steer", text: "steer it" }));
  });
  it.each(["Stop", "Escape"] as const)("keeps after-turn rows queued when %s cancels", async (action) => {
    const app = await renderBusyChat("queue");
    app.type("send after the turn");
    await act(async () => { fireEvent.keyDown(app.textarea, { key: "Enter" }); });
    await waitFor(() => expect(app.textarea.value).toBe(""));
    const chatAbort = vi.fn(async () => ({ ok: true }));
    Object.assign(app.api, { chatAbort });
    const beforeCancel = app.api.chatQueueInput.mock.calls.length;

    await act(async () => {
      if (action === "Stop") fireEvent.click(byTestId(app.container, "composer-cancel-button"));
      else fireEvent.keyDown(app.textarea, { key: "Escape" });
    });

    expect(chatAbort).toHaveBeenCalledOnce();
    expect(app.api.chatQueueInput.mock.calls.slice(beforeCancel).map(([command]) => command.kind)).toEqual([]);
    expect(byTestId(app.container, "message-queue-row-text").textContent).toBe("send after the turn");
    expect(app.api.chatSend).toHaveBeenCalledOnce();
  });

});
