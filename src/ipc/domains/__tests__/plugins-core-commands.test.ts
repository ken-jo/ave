// The plugin channels answer from the core: main checks the sender, names the window and shows what the core announces.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { hostFrameEvent, isolatedAppFrameEvent, untrustedEvent } from "../../../__tests__/test-helpers.js";
import { CHANNELS } from "../../../contract/app-contract.js";
import { expectForeignFramesRefused } from "./test-helpers.js";

const handlers = new Map<string, (...args: unknown[]) => unknown>();
vi.mock("electron", () => ({
  app: { isPackaged: false, getPath: () => "" },
  dialog: {},
  ipcMain: { handle: (channel: string, handler: (...args: unknown[]) => unknown) => { handlers.set(channel, handler); } },
  protocol: { handle: vi.fn() },
  webContents: { fromId: vi.fn() },
}));
const uninstall = vi.hoisted(() => vi.fn());
vi.mock("../../../plugins/uninstall-lifecycle.js", async importOriginal => ({
  ...await importOriginal<object>(), uninstallPluginWithLifecycle: uninstall,
}));

const { desktopCalls } = await import("../../../boot/desktop-loopback.js");
const { registerPluginsHandlers } = await import("../plugins.js");

function window(id: number) {
  let destroyed = false;
  return {
    id, isDestroyed: () => destroyed, close: () => { destroyed = true; },
    webContents: { id, isDestroyed: () => destroyed, send: vi.fn() },
  };
}

function setup() {
  const windows = [window(1), window(2)] as const;
  const card = { id: "com.example.notes", name: "Notes", icon: undefined, loadStatus: "loaded" };
  const extension = { pluginId: "com.example.notes", extension: { id: "main", slot: "sidebar", entry: undefined } };
  const callFromUi = vi.fn(async (..._args: unknown[]): Promise<unknown> => ({ ok: true }));
  const pluginConfig = { site: "https://notes.example.com", token: "old-plain-token" };
  const runtime = {
    subscribePluginStateChange: () => () => {}, getWildcardConfigOverride: () => undefined, resolvePluginId: (id: string) => id,
    getRuntimeGenerationProjection: () => undefined,
    getPluginManifest: () => ({ configSchema: { properties: { site: { type: "string" }, token: { type: "string", format: "secret" } } } }),
    listUiExtensions: () => [extension], listPluginCards: () => [card], callFromUi,
    getPerfStats: () => ({ "com.example.notes": { calls: 2, totalMs: 0.5, lastError: undefined } }),
  };
  registerPluginsHandlers({
    pluginRuntime: runtime, pluginMarketplace: {}, toolRegistry: {},
    settingsService: { get: () => ({}), getPluginConfig: () => ({ ...pluginConfig }) },
    pluginPaths: {}, pluginWindows: {}, listPluginAuthPartitionsService: () => [], forgetPluginAuthPartitionsService: () => {},
    getMainWindow: () => windows[0], getAppWindows: () => [...windows],
  } as never);
  const invokeFrom = (event: object, channel: string, ...args: unknown[]) => Promise.resolve(handlers.get(channel)?.(event, ...args));
  const from = (id: number, query = "") => ({ ...hostFrameEvent(), sender: { id }, senderFrame: { url: `file:///app/index.html${query}` } });
  return { windows, callFromUi, invokeFrom, from };
}

beforeEach(() => { handlers.clear(); uninstall.mockReset(); });

describe("the reads that had no sender check", () => {
  const reads = [
    [CHANNELS.plugins.uiList, [{ pluginId: "com.example.notes", extension: { id: "main", slot: "sidebar" } }]],
    [CHANNELS.plugins.cards, [{ id: "com.example.notes", name: "Notes", loadStatus: "loaded" }]],
  ] as const;

  it.each(reads)("%s answers the first and a further window with the real list", async (channel, expected) => {
    const { invokeFrom, from } = setup();
    await expect(invokeFrom(from(1), channel)).resolves.toEqual(expected);
    await expect(invokeFrom(from(2, "?window=secondary"), channel)).resolves.toEqual(expected);
  });

  it.each(reads)("%s refuses a page that is not the app's, with an error and not an empty list", async (channel) => {
    const { invokeFrom } = setup();
    for (const event of [untrustedEvent(), isolatedAppFrameEvent()]) {
      await expect(invokeFrom(event, channel)).resolves.toEqual({ ok: false, error: "unauthorized-frame" });
    }
  });
});

it("refuses a page that is not the app's on every channel of the domain, before anything reaches the core", async () => {
  setup();
  const { registerMarketplaceContentHandlers } = await import("../marketplace-content.js");
  registerMarketplaceContentHandlers({ settingsService: { onChanged: () => {} } } as never, undefined, async () => { throw new Error("must not load"); });
  await expectForeignFramesRefused(handlers, 50, { [CHANNELS.bootstrap.statusGet]: null });
});

describe("a plugin's own command", () => {
  it("is bound to the window that asked, whatever the page claims", async () => {
    const { callFromUi, invokeFrom, from } = setup();
    const claim = { userAction: true, appSessionId: "plugin-ui:1", operationGrantToken: "grant" };
    await invokeFrom(from(2), CHANNELS.plugins.call, "notes_list", { page: 1 }, claim);
    expect(callFromUi).toHaveBeenCalledExactlyOnceWith("notes_list", { page: 1 },
      { userAction: true, appSessionId: "plugin-ui:2", operationGrantToken: "grant" });
  });

  it("may carry no payload", async () => {
    const { callFromUi, invokeFrom, from } = setup();
    await invokeFrom(from(1), CHANNELS.plugins.call, "notes_status");
    expect(callFromUi).toHaveBeenCalledExactlyOnceWith("notes_status", undefined, { userAction: false, appSessionId: "plugin-ui:1" });
  });

  it("may answer with more than one bounded frame holds", async () => {
    const { callFromUi, invokeFrom, from } = setup();
    const text = "x".repeat(17 * 1024 * 1024);
    callFromUi.mockResolvedValueOnce({ text });
    const answer = await invokeFrom(from(1), CHANNELS.plugins.call, "notes_export") as { text: string };
    expect(answer.text === text).toBe(true);
  });

  it("keeps the message of a refusal", async () => {
    const { callFromUi, invokeFrom, from } = setup();
    callFromUi.mockRejectedValueOnce(new Error("Plugin method not found: notes_missing"));
    await expect(invokeFrom(from(1), CHANNELS.plugins.call, "notes_missing")).rejects.toThrow("Plugin method not found: notes_missing");
  });
});

it("omits absent members of the performance numbers", async () => {
  const { invokeFrom, from } = setup();
  await expect(invokeFrom(from(1), CHANNELS.plugins.perfStats)).resolves.toEqual({ "com.example.notes": { calls: 2, totalMs: 0.5 } });
});

it("does not send a plain value whose option an update turned into a secret", async () => {
  const { invokeFrom, from } = setup();
  const reply = await invokeFrom(from(1), CHANNELS.plugins.configGet, "com.example.notes");
  expect(reply).toMatchObject({ ok: true, config: { site: "https://notes.example.com" } });
  expect(JSON.stringify(reply)).not.toContain("old-plain-token");
});

describe("uninstall", () => {
  it("shows the result in every window before the request ends", async () => {
    const { windows, invokeFrom, from } = setup();
    uninstall.mockResolvedValueOnce({ pluginId: "com.example.notes", uninstalled: true });
    let ended = false;
    for (const { webContents } of windows) webContents.send.mockImplementation(() => { expect(ended).toBe(false); });
    await expect(invokeFrom(from(1), CHANNELS.plugins.uninstall, "com.example.notes").then(result => { ended = true; return result; }))
      .resolves.toEqual({ pluginId: "com.example.notes", uninstalled: true });
    for (const { webContents } of windows) {
      expect(webContents.send).toHaveBeenCalledExactlyOnceWith(CHANNELS.plugins.uninstallResult, { slug: "com.example.notes", success: true });
    }
  });

  it("finishes and tells the remaining window when the asking window closes meanwhile", async () => {
    const { windows, invokeFrom, from } = setup();
    uninstall.mockImplementationOnce(async () => {
      windows[0].close();
      throw new Error("the plugin's files are in use");
    });
    await expect(invokeFrom(from(1), CHANNELS.plugins.uninstall, "com.example.notes")).rejects.toThrow("the plugin's files are in use");
    expect(windows[0].webContents.send).not.toHaveBeenCalled();
    expect(windows[1].webContents.send).toHaveBeenCalledExactlyOnceWith(CHANNELS.plugins.uninstallResult,
      { slug: "com.example.notes", success: false, error: "the plugin's files are in use" });
  });
});

// Last: a closed peer cannot be reused.
it("fails, and changes nothing, once the core is gone", async () => {
  const { invokeFrom, from } = setup();
  desktopCalls.close("main");
  await expect(invokeFrom(from(1), CHANNELS.plugins.uninstall, "com.example.notes")).rejects.toThrow();
  expect(uninstall).not.toHaveBeenCalled();
});
