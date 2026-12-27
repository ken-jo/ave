import "../../../../test/renderer/setup.js";
import { MAIN_CHAT_GROUP_ID } from "../../../contract/app-contract.js";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { renderApp } from "../../../../test/renderer/render-app.js";
import type { GiveWorkResult, OwnComputersSnapshot } from "../../../shared/own-computers.js";
import { TEST_IDS } from "../../../shared/test-ids.js";
import { rendererShortcutPlatform } from "../hooks/use-shortcuts.js";

const OFFICE: OwnComputersSnapshot["workers"][number] = { computerId: "o1", way: "tailscale", name: "office", state: "connected", folders: [{ id: "f1", name: "shop-api" }] };

/** The message box with the other computer chosen. */
async function chooseOffice() {
  const app = await renderApp({ hasApiKey: true });
  let workers = [OFFICE];
  const giveWork = vi.fn(async (): Promise<GiveWorkResult> => ({ ok: true }));
  const own = app.api.ownComputers as unknown as Record<string, unknown> & { onChanged: ReturnType<typeof vi.fn> };
  Object.assign(own, { snapshot: async () => ({ ok: true, snapshot: { workers, incoming: [] } }), giveWork });
  const changed = () => act(async () => { for (const [handler] of own.onChanged.mock.calls) handler(); });
  await changed();
  const who = () => screen.getByRole("combobox", { name: "누가 합니까" });
  fireEvent.change(who(), { target: { value: "o1" } });
  const textarea = screen.getByTestId<HTMLTextAreaElement>(TEST_IDS.composerTextarea);
  const press = (init: object) => act(async () => { fireEvent.keyDown(textarea, init); });
  return { ...app, giveWork, who, textarea, press, type: (value: string) => fireEvent.change(textarea, { target: { value } }), permit: (next: typeof workers) => { workers = next; return changed(); } };
}

it.each([false, true])("sends a draft for the other computer nowhere once its permission ended (a turn running here: %s)", async (running) => {
  const app = await chooseOffice();
  if (running) await act(async () => { app.emitChatQueueRunning(MAIN_CHAT_GROUP_ID, true); });
  app.type("Run the tests in shop-api");
  await app.permit([]);
  expect(screen.getByTestId("worker-choice")).toHaveTextContent("office에서 더는 일을 받지 않습니다");
  await app.press({ key: "Enter" });
  await app.press({ key: "Enter", altKey: true });
  expect(app.giveWork).not.toHaveBeenCalled();
  expect(app.api.chatSend).not.toHaveBeenCalled();
  expect(app.api.chatQueueInput.mock.calls.filter(([command]) => command.kind === "add")).toEqual([]);
  expect(app.textarea.value).toBe("Run the tests in shop-api");

  fireEvent.change(app.who(), { target: { value: "" } });
  await app.press({ key: "Enter" });
  await waitFor(() => expect(app.textarea.value).toBe(""));
  expect(app.giveWork).not.toHaveBeenCalled();
});

it("does not guide the turn here with a draft for the other computer", async () => {
  const app = await chooseOffice();
  await act(async () => { app.emitChatQueueRunning(MAIN_CHAT_GROUP_ID, true); });
  app.type("Run the tests in shop-api");
  await app.press({ key: "k", code: "KeyK", ...(rendererShortcutPlatform() === "darwin" ? { metaKey: true } : { ctrlKey: true }) });
  expect(app.api.chatGuide).not.toHaveBeenCalled();
  expect(app.textarea.value).toBe("Run the tests in shop-api");
});

it("guides the turn here once this computer is chosen", async () => {
  const app = await chooseOffice();
  await act(async () => { app.emitChatQueueRunning(MAIN_CHAT_GROUP_ID, true); });
  fireEvent.change(app.who(), { target: { value: "" } });
  app.type("Look at the log first");
  await app.press({ key: "k", code: "KeyK", ...(rendererShortcutPlatform() === "darwin" ? { metaKey: true } : { ctrlKey: true }) });
  expect(app.api.chatGuide).toHaveBeenCalledOnce();
});

it("gives an undelivered job anew to the computer that connected again, and never to this one", async () => {
  const app = await chooseOffice();
  const job = { id: "j1", conversationId: "c1", computerId: "o1", computerName: "office", folder: { id: "f1", name: "shop-api" }, text: "Run the tests", createdAt: 0, job: null, reached: true, failure: "not-paired" };
  const closeGivenJob = vi.fn(async () => ({ ok: true }));
  Object.assign(app.api.ownComputers, { givenJobs: async () => [job], closeGivenJob });
  fireEvent.change(app.who(), { target: { value: "" } });
  await app.permit([]);
  expect(await screen.findByTestId("given-job")).toHaveTextContent("office에 맡기지 못했습니다");
  expect(screen.queryByRole("button", { name: "다시 맡기기" })).toBeNull();
  await app.permit([{ ...OFFICE, computerId: "o2", way: "ngrok" }]);
  app.type("And the linter");
  fireEvent.click(await screen.findByRole("button", { name: "다시 맡기기" }));
  await waitFor(() => expect(app.textarea.value).toBe("Run the tests\n\nAnd the linter"));
  expect(app.who()).toHaveValue("o2");
  expect(closeGivenJob).toHaveBeenCalledWith("j1");
  expect(app.giveWork).not.toHaveBeenCalled();
  await app.press({ key: "Enter" });
  await waitFor(() => expect(app.giveWork).toHaveBeenCalledWith(expect.any(String), "o2", "f1", "Run the tests\n\nAnd the linter"));
  expect(app.api.chatSend).not.toHaveBeenCalled();
});
