import { expect, it, vi } from "vitest";
import { CHANNELS, isPublicChannel } from "../../../contract/app-contract.js";
import { foreignFrameEvent, isolatedAppFrameEvent } from "../../../__tests__/test-helpers.js";
import { makeAppIpcInvoker } from "./test-helpers.js";

const handlers = new Map<string, (...args: unknown[]) => unknown>();
const showItemInFolder = vi.hoisted(() => vi.fn());
vi.mock("electron", () => ({
  app: { isPackaged: false, getPath: vi.fn(() => "") },
  ipcMain: { handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => handlers.set(channel, handler)) },
  shell: { showItemInFolder },
  webContents: { fromId: vi.fn() },
}));

const channel = CHANNELS.notification.revealFile;
const files = new Map<string, string | null>([["main:1", "/fixture/home/copy.json"], ["main:2", null]]);
const noticeFile = vi.fn((id: string) => files.get(id));

it("shows only the file main keeps for the number, and only to the window of this computer", async () => {
  const { registerPluginsHandlers } = await import("../plugins.js");
  registerPluginsHandlers({
    pluginRuntime: { subscribePluginStateChange: vi.fn(() => () => undefined) }, mcpManager: {}, notificationService: { noticeFile },
  } as unknown as Parameters<typeof registerPluginsHandlers>[0]);
  const invoke = makeAppIpcInvoker(handlers);

  for (const event of [isolatedAppFrameEvent(), foreignFrameEvent("https://phone.example/")]) {
    expect(await handlers.get(channel)?.(event, "main:1")).toMatchObject({ ok: false, error: "unauthorized-frame" });
  }
  expect(isPublicChannel(channel)).toBe(false);
  expect(noticeFile).not.toHaveBeenCalled();
  for (const unknown of ["main:9", "/fixture/home/copy.json", { id: "main:1" }, 1, undefined]) expect(await invoke(channel, unknown)).toBeNull();
  expect(await invoke(channel, "main:2")).toBe("gone");
  expect(showItemInFolder).not.toHaveBeenCalled();
  expect(await invoke(channel, "main:1")).toBe("shown");
  expect(showItemInFolder).toHaveBeenCalledExactlyOnceWith("/fixture/home/copy.json");
});
