import "../../../../test/renderer/setup.js";
import { describe, it, expect, vi, afterEach } from "vitest";
import { act, fireEvent, waitFor } from "@testing-library/react";
import { renderApp } from "../../../../test/renderer/render-app.js";
import { requestNewChatDraft } from "../chat-draft-request.js";
import { TEST_IDS, testIdSelector } from "../../../shared/test-ids.js";

describe("App new-chat draft requests", () => {
  afterEach(() => vi.restoreAllMocks());

  const composers = (container: HTMLElement) => [...container.querySelectorAll<HTMLTextAreaElement>(testIdSelector(TEST_IDS.composerTextarea))];
  const PREPARED = "Migrate the Ave extension \"Meeting\" (meeting) to host protocol 5.";
  /** The pane takes a new chat in place only once it shows its first conversation. */
  const firstConversationShown = async (api: Awaited<ReturnType<typeof renderApp>>["api"]) => {
    await waitFor(() => expect(api.chatGetHistory.mock.settledResults.some(({ type }) => type === "fulfilled")).toBe(true));
    await act(async () => {});
  };

  it.each([["in the pane on screen", true, 1], ["beside a pane that still loads its first conversation", false, 2]] as const)(
    "opens a new conversation %s with the prepared draft in its composer, unsent", async (_name, loaded, panes) => {
      const { container, api } = await renderApp({ hasApiKey: true });
      if (loaded) await firstConversationShown(api);

      await act(async () => {
        api.chatGetHistory.mockResolvedValueOnce({ sessionId: "sess-prepared-draft", messages: [] });
        requestNewChatDraft(PREPARED);
      });

      await waitFor(() => expect((document.activeElement as HTMLTextAreaElement).value).toBe(PREPARED));
      expect(composers(container).map(({ value }) => value)).toEqual(panes === 1 ? [PREPARED] : ["", PREPARED]);
      expect(api.chatSend).not.toHaveBeenCalled();
    });

  it("keeps the prepared draft when the person's focus moves while the new conversation starts", async () => {
    const { container, api } = await renderApp({ hasApiKey: true });
    await firstConversationShown(api);
    const start = api.chatNew.getMockImplementation();
    if (!start) throw new Error("Expected the harness to start conversations");
    let release = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    api.chatNew.mockImplementationOnce(async (...args) => { await held; return start(...args); });
    await act(async () => {
      api.chatGetHistory.mockResolvedValueOnce({ sessionId: "sess-prepared-draft", messages: [] });
      requestNewChatDraft(PREPARED);
    });
    await waitFor(() => expect(api.chatNew).toHaveBeenCalledOnce());
    const elsewhere = [...container.querySelectorAll("button")].at(-1);
    await act(async () => { elsewhere?.focus(); });
    expect(document.activeElement).toBe(elsewhere);

    await act(async () => { release(); });
    await waitFor(() => expect(composers(container).map(({ value }) => value)).toEqual([PREPARED]));
    expect(document.activeElement).toBe(elsewhere);
  });

  it("leaves the conversation on screen and its unsent text alone when main refuses the new chat", async () => {
    const { container, api } = await renderApp({ hasApiKey: true });
    await waitFor(() => expect(api.getSettings).toHaveBeenCalled());
    const textarea = () => container.querySelector(testIdSelector(TEST_IDS.composerTextarea)) as HTMLTextAreaElement;
    await act(async () => {
      fireEvent.change(textarea(), { target: { value: "my unsent question" } });
    });
    api.chatNew.mockResolvedValueOnce({ ok: false, error: "project-not-allowed" } as never);

    await act(async () => {
      requestNewChatDraft("Migrate the Ave extension.");
    });

    await waitFor(() => expect(api.chatNew).toHaveBeenCalled());
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    expect(textarea().value).toBe("my unsent question");
  });
});
