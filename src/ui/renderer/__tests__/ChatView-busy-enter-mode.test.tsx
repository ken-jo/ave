import "../../../../test/renderer/setup.js";
import { MAIN_CHAT_GROUP_ID } from "../../../contract/app-contract.js";
import { act, fireEvent, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { renderApp } from "../../../../test/renderer/render-app.js";
import { pasteComposerImage } from "../../../../test/renderer/helpers.js";
import { MOCK_DEFAULT_SESSION_ID, MOCK_DEFAULT_SETTINGS, MOCK_SIDE_CHAT_SESSION_ID } from "../../../../test/renderer/mock-ave-api.js";
import { chatSidePanelLauncherTestId, TEST_IDS, testIdSelector } from "../../../shared/test-ids.js";

import { deferred } from "../../../__tests__/support/deferred.js";
import { deferStopHookRevision } from "../../../__tests__/support/stop-hook-revision.js";
import { discardDeletedSessionDrafts } from "../state/refused-conversation-drafts.js";
import type { AveApi } from "../types.js";
import { t } from "../../../i18n/runtime.js";
import { ConversationInputQueue } from "../../../engine/conversation-input-queue.js";
import { CONVERSATION_INPUT_MAX_CHARS } from "../../../shared/conversation-input-limits.js";

function byTestId<T extends HTMLElement>(root: ParentNode, id: string): T {
  const element = root.querySelector<T>(`[data-testid="${id}"]`);
  if (!element) throw new Error(`${id} not rendered`);
  return element;
}

async function renderBusyChat(busyEnterMode?: "steer" | "queue") {
  const settings = busyEnterMode
    ? { ...MOCK_DEFAULT_SETTINGS, chat: { ...MOCK_DEFAULT_SETTINGS.chat, busyEnterMode } }
    : undefined;
  const app = await renderApp({ hasApiKey: true, sideChat: true, ...(settings ? { settings } : {}) });
  const textarea = await waitFor(() => {
    const field = app.container.querySelector<HTMLTextAreaElement>(testIdSelector(TEST_IDS.composerTextarea));
    if (!field) throw new Error("composer textarea not rendered");
    return field;
  });
  app.api.chatSend.mockImplementation(() => new Promise(() => {}));
  fireEvent.change(textarea, { target: { value: "first" } });
  await act(async () => { fireEvent.click(byTestId(app.container, "composer-send-button")); });
  await act(async () => {
    app.emitChatQueueRunning(MAIN_CHAT_GROUP_ID, true);
    app.emitChatStream({ type: "text_delta", streamId: 1, text: "partial answer" });
  });
  await waitFor(() => byTestId(app.container, "composer-cancel-button"));
  const type = (text: string) => fireEvent.change(textarea, { target: { value: text } });
  const lastAdd = () => app.api.chatQueueInput.mock.calls.map(([command]) => command).filter(command => command.kind === "add").at(-1);
  return { ...app, textarea, type, lastAdd };
}

describe("main chat busy Enter mode", () => {
  it("switches one running turn control between Stop and Send as the draft changes", async () => {
    const app = await renderApp({ hasApiKey: true });
    const textarea = await waitFor(() => byTestId(app.container, TEST_IDS.composerTextarea));

    await act(async () => { app.emitChatQueueRunning(MAIN_CHAT_GROUP_ID, true); });
    const stop = byTestId(app.container, "composer-cancel-button");
    expect(app.container.querySelector('[data-testid="composer-send-button"]')).toBeNull();
    // The composer keeps a single turn control and no separate hint row.
    expect(app.container.querySelector('[data-testid^="composer-busy-enter"]')).toBeNull();
    expect(app.api.chatSend).not.toHaveBeenCalled();
    fireEvent.change(textarea, { target: { value: "Next draft" } });
    expect(app.container.querySelector('[data-testid="composer-cancel-button"]')).toBeNull();
    expect(byTestId(app.container, "composer-send-button")).toBe(stop);
    fireEvent.change(textarea, { target: { value: "  " } });
    expect(byTestId(app.container, "composer-cancel-button")).toBe(stop);

    await act(async () => { app.emitChatQueueRunning(MAIN_CHAT_GROUP_ID, false); });
    expect(app.container.querySelector('[data-testid="composer-cancel-button"]')).toBeNull();
  });


  it("queues both rapid Alt+Enter drafts while only the host reports a running turn", async () => {
    const app = await renderApp({ hasApiKey: true });
    const textarea = await waitFor(() => byTestId<HTMLTextAreaElement>(app.container, TEST_IDS.composerTextarea));
    await act(async () => { app.emitChatQueueRunning(MAIN_CHAT_GROUP_ID, true); });
    const add = app.api.chatQueueInput.getMockImplementation();
    if (!add) throw new Error("Missing queue fixture");
    const accepted = deferred<void>();
    app.api.chatQueueInput.mockImplementation(async command => {
      if (command.kind === "add") await accepted.promise;
      return add(command);
    });
    const typeAndQueue = (text: string) => {
      fireEvent.change(textarea, { target: { value: textarea.value + text } });
      fireEvent.keyDown(textarea, { key: "Enter", altKey: true });
    };

    typeAndQueue("first");
    typeAndQueue("second");
    await act(async () => { accepted.resolve(); });
    const added = app.api.chatQueueInput.mock.calls.flatMap(([command]) => command.kind === "add" ? [command.text] : []);
    expect(added).toEqual(["first", "second"]);
    expect(textarea.value).toBe("");
  });

  it("keeps the answer and older queue on Stop and submits only the new draft once", async () => {
    const app = await renderBusyChat();
    const firstStop = deferred<{ ok: boolean }>();
    const stop = vi.fn().mockReturnValueOnce(firstStop.promise).mockResolvedValue({ ok: true });
    Object.assign(app.api, { chatAbort: stop });
    app.type("older draft");
    await act(async () => { fireEvent.keyDown(app.textarea, { key: "Enter", altKey: true }); });
    const snapshot = await app.api.chatQueueInput({ kind: "snapshot" });
    expect(snapshot.snapshot.rows).toHaveLength(1);
    await act(async () => { fireEvent.click(byTestId(app.container, "composer-cancel-button")); });
    expect(app.textarea).not.toHaveAttribute("readonly");
    app.type("new draft");
    const send = byTestId(app.container, "composer-send-button");
    expect(send).toHaveAccessibleName(t("composerBusyEnter.queueAction"));
    const acceptance = deferred<void>();
    app.api.chatQueueInput.mockImplementationOnce(async () => {
      await acceptance.promise;
      return snapshot;
    });
    await act(async () => {
      fireEvent.keyDown(app.textarea, { key: "Enter" });
      fireEvent.click(send);
    });
    const requests = app.api.chatQueueInput.mock.calls.filter(([cmd]) => cmd.kind === "interrupt");
    expect(requests).toEqual([[
      { kind: "interrupt", generation: snapshot.snapshot.generation, afterStop: true, ids: [], draft: { text: "new draft" } },
      expect.objectContaining({ inputOrigin: "user-keyboard" }),
    ]]);
    await act(async () => { acceptance.resolve(); });
    expect(app.textarea.value).toBe("");
    expect(byTestId(app.container, "message-queue-row-text")).toHaveTextContent("older draft");
    expect(app.container).toHaveTextContent("partial answer");
    await act(async () => { fireEvent.click(byTestId(app.container, "composer-cancel-button")); });
    expect(stop).toHaveBeenCalledTimes(2);
    await act(async () => { firstStop.resolve({ ok: false }); });
    app.type("still editing");
    expect(byTestId(app.container, "composer-send-button")).toHaveAccessibleName(t("composerBusyEnter.queueAction"));
    expect(app.api.chatSend).toHaveBeenCalledOnce();
  });

  it("leaves a refused post-stop draft editable and keeps attachments out of the reservation", async () => {
    const app = await renderBusyChat("queue");
    Object.assign(app.api, { chatAbort: vi.fn(async () => ({ ok: true })) });
    await act(async () => { fireEvent.keyDown(app.textarea, { key: "Escape" }); });
    app.type("still mine");
    app.api.chatQueueInput.mockResolvedValueOnce({ ok: false, error: "queue-blocked" });
    await act(async () => { fireEvent.keyDown(app.textarea, { key: "Enter", altKey: true }); });
    expect(app.api.chatQueueInput.mock.lastCall?.[0]).toMatchObject({ kind: "interrupt", afterStop: true });
    expect(app.textarea.value).toBe("still mine");
    expect(app.container).toHaveTextContent(t("formatIpcError.queueBlocked"));
    const { release } = pasteComposerImage(app.textarea);
    const main = within(byTestId(app.container, "chat-main-column"));
    await main.findByTestId("attachment-chip");
    const original = app.textarea.value;
    const calls = app.api.chatQueueInput.mock.calls.length;
    await act(async () => { fireEvent.keyDown(app.textarea, { key: "Enter" }); });
    expect(app.api.chatQueueInput).toHaveBeenCalledTimes(calls);
    expect(app.textarea.value).toBe(original);
    expect(main.getByTestId("attachment-chip")).toBeVisible();
    expect(release).not.toHaveBeenCalled();
  });

  it("shows a queue-blocked Send Now refusal in main chat", async () => {
    const app = await renderBusyChat("queue");
    app.type("held draft");
    await act(async () => { fireEvent.keyDown(app.textarea, { key: "Enter" }); });
    const main = byTestId(app.container, "chat-main-column");
    await waitFor(() => expect(byTestId(main, "message-queue-row-text").textContent).toBe("held draft"));
    app.api.chatQueueInput.mockResolvedValueOnce({ ok: false, error: "queue-blocked" });
    await act(async () => { fireEvent.click(byTestId(main, "message-queue-row-send-now-button")); });
    expect(app.api.chatQueueInput.mock.lastCall?.[0]).toMatchObject({ kind: "interrupt" });
    expect(main.textContent).toContain(t("formatIpcError.queueBlocked"));
    expect(byTestId(main, "message-queue-row-text").textContent).toBe("held draft");
  });

  it("steers on Enter by default and sends after the turn with Alt+Enter", async () => {
    const app = await renderBusyChat();
    expect(app.textarea.getAttribute("placeholder")).toBe("메시지 작성");

    app.type("nudge");
    const send = byTestId<HTMLButtonElement>(app.container, "composer-send-button");
    expect(send.getAttribute("aria-label")).toBe(t("composerBusyEnter.steerAction"));
    await act(async () => { fireEvent.keyDown(app.textarea, { key: "Enter" }); });
    await waitFor(() => expect(app.lastAdd()).toMatchObject({ kind: "add", mode: "steer", text: "nudge" }));

    app.type("later");
    await act(async () => { fireEvent.keyDown(app.textarea, { key: "Enter", altKey: true }); });
    await waitFor(() => expect(app.lastAdd()).toMatchObject({ kind: "add", mode: "queue", text: "later" }));
    await waitFor(() => expect(app.textarea.value).toBe(""));
  });

  it.each(["Enter", "Alt+Enter"])("sends once with %s while idle even when busy Enter queues", async key => {
    const settings = { ...MOCK_DEFAULT_SETTINGS, chat: { ...MOCK_DEFAULT_SETTINGS.chat, busyEnterMode: "queue" as const } };
    const app = await renderApp({ hasApiKey: true, settings });
    const textarea = await waitFor(() => byTestId<HTMLTextAreaElement>(app.container, TEST_IDS.composerTextarea));
    fireEvent.change(textarea, { target: { value: "fresh message" } });
    const send = byTestId(app.container, "composer-send-button");
    expect(send).toHaveAccessibleName(t("bottomActionRow.sendButton"));
    expect(send).toHaveAttribute("aria-keyshortcuts", "Enter");
    await act(async () => { fireEvent.keyDown(textarea, { key: "Enter", altKey: key === "Alt+Enter" }); });
    await waitFor(() => expect(app.api.chatSend).toHaveBeenCalledOnce());
    expect(app.api.chatSend.mock.calls[0]?.[0]).toBe("fresh message");
    expect(app.api.chatQueueInput.mock.calls.some(([command]) => command.kind === "add")).toBe(false);
  });

  it.each(["steer", "queue"] as const)("applies the busy Enter mode %s to the send button", async mode => {
    const app = await renderBusyChat(mode);
    app.type("button input");
    await act(async () => { fireEvent.click(byTestId(app.container, "composer-send-button")); });
    await waitFor(() => expect(app.lastAdd()).toMatchObject({ kind: "add", mode, text: "button input" }));
    expect(app.api.chatSend).toHaveBeenCalledOnce();
  });

  it("keeps Restore draft in flow even when an unrelated composer toast is visible", async () => {
    const app = await renderBusyChat();
    const main = within(byTestId(app.container, "chat-main-column"));
    app.api.chatQueueInput.mockResolvedValueOnce({ ok: false, error: "invalid-input" });
    app.type("Recoverable draft");
    await act(async () => { fireEvent.keyDown(app.textarea, { key: "Enter", altKey: true }); });
    const notice = main.getByTestId("message-queue-notice");
    const restore = within(notice).getByRole("button", { name: t("messageQueuePanel.restoreDraft") });
    expect(restore).toBeEnabled();
    expect(main.queryByTestId("status-toast")).toBeNull();

    try {
      const image = new File(["image"], "clipboard.png", { type: "image/png" });
      Object.assign(window.ave, { attach: {
        ...window.ave.attach,
        saveClipboardImage: vi.fn(async () => ({ ok: false, error: "clipboard-save-failed" })),
      } });
      fireEvent.paste(app.textarea, {
        clipboardData: { files: [image], items: [{ kind: "file", type: image.type, getAsFile: () => image }] },
      });
      const toast = await main.findByTestId("status-bar-presence");
      expect(toast).not.toHaveClass("absolute");
      expect(notice).not.toContainElement(toast);
      expect(restore).toBeEnabled();
      fireEvent.click(restore);
      expect(app.textarea.value).toBe("Recoverable draft");
    } finally {
      act(() => discardDeletedSessionDrafts(MOCK_DEFAULT_SESSION_ID));
    }
  });

  it("projects the active conversation's host queue into the sidebar", async () => {
    const app = await renderApp({
      hasApiKey: true,
      sessions: [{ id: MOCK_DEFAULT_SESSION_ID, title: "Queue badge chat", modifiedAt: new Date().toISOString() }],
    });
    const textarea = await waitFor(() => byTestId<HTMLTextAreaElement>(app.container, TEST_IDS.composerTextarea));
    await act(async () => { app.emitChatQueueRunning(MAIN_CHAT_GROUP_ID, true); });
    fireEvent.change(textarea, { target: { value: "A queued draft" } });
    await act(async () => { fireEvent.keyDown(textarea, { key: "Enter", altKey: true }); });
    const badgeId = `sidebar-queue-count-${MOCK_DEFAULT_SESSION_ID}`;
    expect(await waitFor(() => byTestId(app.container, badgeId))).toHaveTextContent("1");
    expect(within(app.container).queryByTestId("chat-header-queue-count")).toBeNull();

    const snapshot = await app.api.chatQueueInput({ kind: "snapshot" });
    if (!snapshot.ok) throw new Error("Expected queue snapshot");
    await act(async () => { await app.api.chatQueueInput({ kind: "clear", generation: snapshot.snapshot.generation }); });
    expect(within(app.container).queryByTestId(badgeId)).toBeNull();
  });

  it("shows the first queue count in the chat header before a sidebar row exists", async () => {
    const app = await renderBusyChat("queue");
    app.type("A queued draft");
    await act(async () => { fireEvent.keyDown(app.textarea, { key: "Enter" }); });
    const headerCount = await waitFor(() => byTestId(app.container, "chat-header-queue-count"));
    expect(headerCount).toBeVisible();
    expect(headerCount).toHaveTextContent("1");
    expect(headerCount).toHaveAccessibleName("대기 중인 메시지 1개");
    expect(within(app.container).queryByTestId(`sidebar-queue-count-${MOCK_DEFAULT_SESSION_ID}`)).toBeNull();

    const snapshot = await app.api.chatQueueInput({ kind: "snapshot" });
    if (!snapshot.ok) throw new Error("Expected queue snapshot");
    await act(async () => { await app.api.chatQueueInput({ kind: "clear", generation: snapshot.snapshot.generation }); });
    expect(within(app.container).queryByTestId("chat-header-queue-count")).toBeNull();
  });

  it("keeps a pasted image in the composer and says that it can be sent after the response", async () => {
    const app = await renderApp({ hasApiKey: true });
    const textarea = await waitFor(() => byTestId<HTMLTextAreaElement>(app.container, TEST_IDS.composerTextarea));
    await act(async () => { app.emitChatQueueRunning(MAIN_CHAT_GROUP_ID, true); });
    const main = within(byTestId(app.container, "chat-main-column"));
    const { release, path } = pasteComposerImage(textarea);
    await main.findByTestId("attachment-chip");
    const original = textarea.value;
    await act(async () => { fireEvent.keyDown(textarea, { key: "Enter", altKey: true }); });
    expect(main.getByTestId("message-queue-notice")).toHaveTextContent(t("messageQueuePanel.attachmentAfterResponse"));
    expect(textarea.value).toBe(original);
    expect(main.getByTestId("attachment-chip")).toBeVisible();
    expect(release).not.toHaveBeenCalled();

    await act(async () => { fireEvent.change(textarea, { target: { value: "" } }); });
    expect(release).toHaveBeenCalledExactlyOnceWith([path]);
    expect(main.queryByTestId("message-queue-notice")).toBeNull();
  });

  it("queues on Enter when the setting says so and steers with Alt+Enter", async () => {
    const app = await renderBusyChat("queue");
    app.type("queued");
    await act(async () => { fireEvent.keyDown(app.textarea, { key: "Enter" }); });
    await waitFor(() => expect(app.lastAdd()).toMatchObject({ kind: "add", mode: "queue", text: "queued" }));

    app.type("steer it");
    expect(byTestId(app.container, "composer-send-button").getAttribute("aria-label")).toBe(t("composerBusyEnter.queueAction"));
    await act(async () => { fireEvent.keyDown(app.textarea, { key: "Enter", altKey: true }); });
    await waitFor(() => expect(app.lastAdd()).toMatchObject({ kind: "add", mode: "steer", text: "steer it" }));
  });

  it("claims one busy draft across Enter, Send and the alternate action until the host replies", async () => {
    const app = await renderBusyChat("queue");
    const add = app.api.chatQueueInput.getMockImplementation();
    if (!add) throw new Error("Missing queue fixture");
    const refused = deferred<void>();
    const accepted = deferred<void>();
    app.api.chatQueueInput.mockImplementation(async command => {
      if (command.kind === "add" && command.text === "first draft") {
        await refused.promise;
        return { ok: false, error: "invalid-input" };
      }
      if (command.kind === "add") await accepted.promise;
      return add(command);
    });
    const added = () => app.api.chatQueueInput.mock.calls.map(([command]) => command).filter(command => command.kind === "add");
    const enter = () => fireEvent.keyDown(app.textarea, { key: "Enter" });
    app.type("first draft");
    const send = byTestId(app.container, "composer-send-button");
    await act(async () => {
      enter();
      fireEvent.click(send);
      fireEvent.keyDown(app.textarea, { key: "Enter", altKey: true });
    });
    expect(added()).toHaveLength(1);
    await act(async () => { refused.resolve(); });
    expect(app.textarea.value).toBe("");
    fireEvent.click(within(byTestId(app.container, "chat-main-column")).getByRole("button", { name: t("messageQueuePanel.restoreDraft") }));
    expect(app.textarea.value).toBe("first draft");
    await act(async () => { enter(); });
    expect(added()).toHaveLength(2);

    app.type("second draft");
    await act(async () => { enter(); enter(); });
    app.type("third draft");
    await act(async () => { enter(); });
    expect(added()).toMatchObject([
      { text: "first draft" }, { text: "first draft" }, { text: "second draft" }, { text: "third draft" },
    ]);
    await act(async () => { accepted.resolve(); });
    expect(app.textarea.value).toBe("");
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

  it.each(["tools", "reasoning", "full"] as const)("keeps an interrupted Stop-hook revision after reasoning when the composer receives Escape in %s", async (processingDisplayLevel) => {
    const app = await renderApp({
      hasApiKey: true,
      sideChat: true,
      settings: { ...MOCK_DEFAULT_SETTINGS, chat: { ...MOCK_DEFAULT_SETTINGS.chat, processingDisplayLevel } },
    });
    const pane = await waitFor(() => within(byTestId(app.container, "chat-main-column")));
    const textarea = await pane.findByTestId(TEST_IDS.composerTextarea);
    const hook = deferStopHookRevision("interrupted", 1);
    const abort = new AbortController();
    const chatAbort = vi.fn(async () => {
      abort.abort();
      return { ok: true };
    });
    Object.assign(app.api, { chatAbort });
    app.api.chatSend.mockImplementationOnce(async () => ({
      ok: true,
      result: await hook.run((frame) => {
        app.emitChatStream(frame);
        if (frame.type === "assistant_round" && frame.roundIndex === 1) {
          app.emitChatStream({ type: "text_delta", streamId: 1, roundIndex: 1, text: "Late completed text" });
        }
      }, { streamId: 1, conversationId: MOCK_DEFAULT_SESSION_ID, includeSessionId: true }, abort.signal),
    }));
    try {
      fireEvent.change(textarea, { target: { value: "Question" } });
      await act(async () => {
        fireEvent.click(pane.getByTestId("composer-send-button"));
        // The first round has committed when the Stop hook starts.
        await hook.entered;
      });
      expect(pane.getByText("Draft answer")).toBeVisible();
      await act(async () => {
        app.emitChatQueueRunning(MAIN_CHAT_GROUP_ID, true, MOCK_DEFAULT_SESSION_ID);
        hook.release();
        await hook.revisionStarted;
      });
      fireEvent.keyDown(textarea, { key: "Escape" });
      expect(chatAbort).toHaveBeenCalledOnce();
    } finally {
      await act(async () => {
        hook.release();
        hook.finishRevision();
        await app.api.chatSend.mock.results[0]?.value;
        app.emitChatQueueRunning(MAIN_CHAT_GROUP_ID, false, MOCK_DEFAULT_SESSION_ID);
      });
    }
    expect(pane.getByText("Revised answer")).toBeVisible();
    expect(pane.getByTestId("assistant-interrupted-badge")).toBeVisible();
    for (const group of pane.queryAllByTestId("work-group")) {
      const toggle = within(group).queryByRole("button", { expanded: false });
      if (toggle) fireEvent.click(toggle);
    }
    if (processingDisplayLevel === "full") expect(pane.getByText("Draft answer")).toBeVisible();
    else expect(pane.queryByText("Draft answer")).toBeNull();
  });

  it("shows only the paused notice after shortening an oversized main draft and pressing Escape", async () => {
    const app = await renderApp({ hasApiKey: true, currentSession: "oversized-draft-session" });
    const main = byTestId(app.container, "chat-main-column");
    const textarea = byTestId<HTMLTextAreaElement>(main, TEST_IDS.composerTextarea);
    const type = (value: string) => fireEvent.change(textarea, { target: { value } });
    const sendAfter = () => fireEvent.keyDown(textarea, { key: "Enter", altKey: true });
    await act(async () => { app.emitChatQueueRunning(MAIN_CHAT_GROUP_ID, true); });
    type("send after the turn");
    await act(async () => { sendAfter(); });
    const snapshot = await app.api.chatQueueInput({ kind: "snapshot" });
    if (!snapshot.ok) throw new Error("Expected queue snapshot");
    const listener = app.api.onChatQueueUpdated.mock.lastCall?.[0];
    if (!listener) throw new Error("Expected queue listener");
    const chatAbort = vi.fn(async () => {
      listener({ ...snapshot, running: false, revision: snapshot.revision + 1, snapshot: { ...snapshot.snapshot, paused: true } });
      return { ok: true };
    });
    Object.assign(app.api, { chatAbort });

    const longDraft = "x".repeat(CONVERSATION_INPUT_MAX_CHARS + 1);
    type(longDraft);
    // The live count shows before any send, and the main composer's queue actions are off with it as their tooltip.
    const count = t("messageQueuePanel.tooLongCount", { count: (CONVERSATION_INPUT_MAX_CHARS + 1).toLocaleString("en-US"), max: CONVERSATION_INPUT_MAX_CHARS.toLocaleString("en-US") });
    expect(byTestId(main, "message-queue-notice")).toHaveTextContent(t("messageQueuePanel.tooLong"));
    expect(byTestId(main, "message-queue-notice-count")).toHaveTextContent(t("messageQueuePanel.draftCount", { count: (CONVERSATION_INPUT_MAX_CHARS + 1).toLocaleString("en-US"), max: CONVERSATION_INPUT_MAX_CHARS.toLocaleString("en-US") }));
    expect(byTestId<HTMLButtonElement>(main, "composer-send-button").disabled).toBe(true);
    expect(byTestId(main, "composer-send-button").parentElement?.getAttribute("title")).toBe(count);
    sendAfter();
    expect(byTestId(main, "message-queue-notice")).toHaveTextContent(t("messageQueuePanel.tooLong"));
    expect(byTestId(main, "message-queue-notice-count")).toHaveTextContent(t("messageQueuePanel.draftCount", { count: (CONVERSATION_INPUT_MAX_CHARS + 1).toLocaleString("en-US"), max: CONVERSATION_INPUT_MAX_CHARS.toLocaleString("en-US") }));
    type(longDraft.slice(1));
    expect(byTestId<HTMLButtonElement>(main, "composer-send-button").disabled).toBe(false);
    const noticeAfterTrim = within(main).queryByTestId("message-queue-notice");

    expect(within(main).queryByTestId("composer-cancel-button")).toBeNull();
    await act(async () => { fireEvent.keyDown(textarea, { key: "Escape" }); });
    expect(chatAbort).toHaveBeenCalledOnce();
    expect(textarea.value).toBe(longDraft.slice(1));
    const notice = byTestId(main, "message-queue-notice");
    expect(notice.textContent).toBe(t("messageQueuePanel.pausedNotice") + t("messageQueuePanel.resume"));
    expect(noticeAfterTrim).toBeNull();
  });

});


describe("busy Enter setting across chat surfaces", () => {
  it.each([
    [undefined, "steer", "queue"],
    ["queue", "queue", "steer"],
  ] as const)("uses the same setting (%s) in the main and side composers", async (setting, primary, opposite) => {
    const app = await renderBusyChat(setting);
    const side = app.api.sideChat as unknown as NonNullable<AveApi["sideChat"]>;
    const streams = new Set<Parameters<typeof side.onStream>[0]>();
    vi.mocked(side.onStream).mockImplementation(listener => {
      streams.add(listener);
      return () => { streams.delete(listener); };
    });
    vi.mocked(side.send).mockImplementation(() => new Promise(() => {}));

    const queue = new ConversationInputQueue();
    let revision = 0;
    let running = false;
    const state = () => ({ sessionId: MOCK_SIDE_CHAT_SESSION_ID, snapshot: queue.snapshot(), held: false, running, revision });
    const listeners = new Set<Parameters<typeof side.onQueueUpdated>[0]>();
    const queueInput = vi.fn<NonNullable<AveApi["sideChat"]>["queueInput"]>(async command => {
      if (command.kind === "add") {
        queue.add(command.text, command.mode);
        revision++;
      } else if (command.kind === "interrupt") {
        return { ok: false, error: "queue-blocked" };
      } else if (command.kind === "resume") {
        queue.resume();
        revision++;
      }
      return { ok: true, ...state() };
    });
    const onQueueUpdated: typeof side.onQueueUpdated = listener => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    };
    Object.assign(side, { queueInput, onQueueUpdated });

    await act(async () => { fireEvent.click(byTestId(app.container, TEST_IDS.panePanelToggle)); });
    await act(async () => { fireEvent.click(byTestId(app.container, chatSidePanelLauncherTestId("side-chat"))); });
    const view = byTestId(app.container, "side-chat-view");
    const textarea = byTestId<HTMLTextAreaElement>(view, TEST_IDS.composerTextarea);
    const type = (value: string) => fireEvent.change(textarea, { target: { value } });
    type("first side turn");
    await act(async () => { fireEvent.click(byTestId(view, "composer-send-button")); });
    const request = vi.mocked(side.send).mock.calls[0]?.[3];
    if (!request) throw new Error("Side turn was not submitted");
    await act(async () => {
      running = true;
      revision++;
      for (const listener of listeners) listener(state());
      for (const stream of streams) stream({ type: "user_message", sessionId: MOCK_SIDE_CHAT_SESSION_ID, streamId: 1, sendRequestId: request });
    });

    app.type("main draft");
    type("Enter draft");
    const action = t(primary === "steer" ? "composerBusyEnter.steerAction" : "composerBusyEnter.queueAction");
    expect(byTestId(byTestId(app.container, "chat-main-column"), "composer-send-button")).toHaveAccessibleName(action);
    expect(byTestId(view, "composer-send-button")).toHaveAccessibleName(action);
    fireEvent.keyDown(textarea, { key: "Enter" });
    if (primary === "queue") expect(textarea.value).toBe("");
    await act(async () => {});
    type("shortcut draft");
    fireEvent.keyDown(textarea, { key: "Enter", altKey: true });
    if (opposite === "queue") expect(textarea.value).toBe("");
    await act(async () => {});
    type("button draft");
    await act(async () => { fireEvent.click(byTestId(view, "composer-send-button")); });

    expect(queueInput.mock.calls.map(([command]) => command).filter(command => command.kind === "add"))
      .toMatchObject([
        { mode: primary, text: "Enter draft" },
        { mode: opposite, text: "shortcut draft" },
        { mode: primary, text: "button draft" },
      ]);
    expect(app.textarea.value).toBe("main draft");
    expect(view.querySelectorAll('[data-testid="message-queue-row-mode"]')).toHaveLength(3);
    const sendNow = view.querySelector<HTMLButtonElement>('[data-testid="message-queue-row-send-now-button"]');
    if (!sendNow) throw new Error("Missing Send Now control");
    await act(async () => { fireEvent.click(sendNow); });
    expect(queueInput.mock.lastCall?.[0]).toMatchObject({ kind: "interrupt" });
    expect(view.textContent).toContain(t("formatIpcError.queueBlocked"));
    expect(byTestId(app.container, "chat-main-column").textContent).not.toContain(t("formatIpcError.queueBlocked"));
    expect(view.querySelectorAll('[data-testid="message-queue-row-mode"]')).toHaveLength(3);
    type("x".repeat(CONVERSATION_INPUT_MAX_CHARS + 1));
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(byTestId(view, "message-queue-notice")).toHaveTextContent(t("messageQueuePanel.tooLong"));
    type("");
    const noticeAfterClear = within(view).queryByTestId("message-queue-notice");
    await act(async () => { fireEvent.click(byTestId(view, "composer-cancel-button")); });
    expect(side.abort).toHaveBeenCalledWith(request);

    running = false;
    queue.pause();
    revision++;
    const commandCount = queueInput.mock.calls.length;
    await act(async () => {
      for (const listener of listeners) listener(state());
      for (const stream of streams) stream({ type: "done", streamId: 1 });
    });
    expect(queueInput.mock.calls).toHaveLength(commandCount);
    expect(side.send).toHaveBeenCalledOnce();
    expect(byTestId(view, "message-queue-paused-notice")).toBeTruthy();
    expect(byTestId(view, "message-queue-notice").textContent).toBe(t("messageQueuePanel.pausedNotice") + t("messageQueuePanel.resume"));
    expect(noticeAfterClear).toBeNull();
    await act(async () => { fireEvent.click(byTestId(view, "message-queue-resume")); });
    expect(queueInput.mock.lastCall?.[0]).toMatchObject({ kind: "resume", generation: queue.generation });
  });
});
