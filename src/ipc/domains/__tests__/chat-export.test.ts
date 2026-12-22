import { installNativeChatWindow, invokeNativeChatHandler } from "../../../__tests__/support/native-chat-window.js";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SaveDialogOptions } from "electron";
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { CHANNELS } from "../../../contract/app-contract.js";

const handlers = new Map<string, (...args: unknown[]) => unknown>();
const showSaveDialog = vi.hoisted(() => vi.fn<(options: SaveDialogOptions) => Promise<{ canceled: boolean; filePath: string }>>());

vi.mock("electron", () => ({
  ipcMain: { handle: (channel: string, handler: (...args: unknown[]) => unknown) => { handlers.set(channel, handler); } },
  dialog: { showSaveDialog },
}));

const SAVED = "498de11f-b804-4018-9843-0371a35faec9";
const MESSAGES = [
  { role: "user", content: "Saved question", meta: { messageId: "m1" } },
  { role: "assistant", content: "Saved answer" },
];
function tempDir(): string {
  const directory = mkdtempSync(join(tmpdir(), "ave-chat-export-"));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}
const loadSession = vi.fn((sessionId: string) => sessionId === SAVED ? MESSAGES : null);
const exportChat = (sessionId: string) => invokeNativeChatHandler<Promise<unknown>>(handlers, CHANNELS.chat.export, "json", sessionId);

beforeEach(async () => {
  handlers.clear();
  showSaveDialog.mockReset();
  const { registerChatHandlers } = await import("../chat.js");
  const deps = {
    // Another conversation is loaded; its text must not reach the file.
    conversationLoop: {
      getSessionId: () => "active", listSessions: () => [], getHistory: () => ({ getMessages: () => [{ role: "user", content: "Loaded text" }] }),
    },
    settingsService: { get: () => ({}) },
    memoryManager: { sessions: { loadSession } },
    getMainWindow: () => null,
  };
  await installNativeChatWindow(deps.getMainWindow());
  registerChatHandlers(deps as never);
});

it("exports the named saved session as JSON to the chosen file", async () => {
  const filePath = join(tempDir(), "chat.json");
  showSaveDialog.mockResolvedValue({ canceled: false, filePath });

  expect(await exportChat(SAVED)).toEqual({ ok: true, filePath });

  expect(JSON.parse(readFileSync(filePath, "utf8"))).toEqual({ sessionId: SAVED, exportedAt: expect.any(String), messages: MESSAGES });
  expect(showSaveDialog.mock.calls[0]?.at(-1)).toMatchObject({ defaultPath: expect.stringMatching(/^ave-chat-498de11f-.*\.json$/u) });
});

it("writes nothing when the save dialog is cancelled", async () => {
  const directory = tempDir();
  // Even a path left in the reply is not written.
  showSaveDialog.mockResolvedValue({ canceled: true, filePath: join(directory, "chat.json") });

  expect(await exportChat(SAVED)).toEqual({ ok: false, canceled: true });

  expect(showSaveDialog).toHaveBeenCalledOnce();
  expect(readdirSync(directory)).toEqual([]);
});

it("refuses a session that is not stored, before it asks where to save", async () => {
  expect(await exportChat("5f711b23-ee4f-4cbb-88e0-53b872bbda82")).toEqual({ ok: false, error: "not-found" });
  expect(showSaveDialog).not.toHaveBeenCalled();
});
