import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import { testSurface } from "../../../__tests__/support/approval-surface.js";
import { hostFrameEvent } from "../../../__tests__/test-helpers.js";
import { CHANNELS } from "../../../contract/app-contract.js";
import { securitySettingsGestures } from "../../security-settings-gesture.js";
import { registerOwnComputersHandlers } from "../own-computers.js";

const handlers = new Map<string, (...args: unknown[]) => unknown>();
vi.mock("electron", () => ({
  ipcMain: { handle: vi.fn((channel: string, fn: (...args: unknown[]) => unknown) => handlers.set(channel, fn)) },
}));

const channels = CHANNELS.ownComputers;
const intent = { inputOrigin: "user-keyboard", userActivation: true };

it("opens, pairs over and closes the way over ngrok only for a person at this computer", async () => {
  const tunnel = {
    open: vi.fn(async (time: unknown) => time === 8 ? null : { code: "not-allowed" as const }),
    close: vi.fn(async () => undefined), state: () => ({ state: "closed" }),
    newKey: vi.fn(() => true), dropKey: vi.fn(), noticed: vi.fn(() => true),
  };
  const connect = vi.fn(async () => ({ ok: false, error: "refused" }));
  const contents = Object.assign(new EventEmitter(), { mainFrame: hostFrameEvent().senderFrame, isDestroyed: () => false, send: vi.fn() });
  const window = { isDestroyed: () => false, webContents: contents };
  registerOwnComputersHandlers({ ownComputers: { tunnel, connect, subscribe: () => undefined }, getMainWindow: () => window, getAppWindows: () => [window] } as never);
  testSurface(contents);
  securitySettingsGestures.observe(contents as never);
  const call = async (channel: string, body: object) => handlers.get(channel)?.({ sender: contents, senderFrame: contents.mainFrame }, body);
  const press = (channel: string, body: object = {}) => {
    contents.emit("before-mouse-event", {}, { type: "mouseUp" });
    return call(channel, { ...body, intent });
  };

  await expect(call(channels.openNgrok, { time: 8 })).resolves.toMatchObject({ ok: false });
  await expect(call(channels.connectNgrok, { line: "key host" })).resolves.toMatchObject({ ok: false });
  expect(tunnel.open).not.toHaveBeenCalled();
  expect(connect).not.toHaveBeenCalled();

  await expect(press(channels.openNgrok, { time: 8 })).resolves.toEqual({ ok: true });
  await expect(press(channels.openNgrok, { time: 9 })).resolves.toEqual({ ok: false, error: "own-computers-rejected" });
  await expect(press(channels.newNgrokKey, { folderIds: ["f1"] })).resolves.toEqual({ ok: true });
  expect(tunnel.newKey).toHaveBeenCalledWith(["f1"]);
  await expect(press(channels.dropNgrokKey)).resolves.toEqual({ ok: true });
  await expect(press(channels.connectNgrok, { line: "key host" })).resolves.toEqual({ ok: false, error: "refused" });
  await expect(press(channels.noticedNgrok, { id: "c1" })).resolves.toEqual({ ok: true });
  await expect(press(channels.closeNgrok)).resolves.toEqual({ ok: true });
  expect(tunnel.close).toHaveBeenCalledOnce();
});
