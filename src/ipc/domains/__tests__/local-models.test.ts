import { beforeEach, describe, expect, it, vi } from "vitest";
import { foreignFrameEvent, hostFrameEvent } from "../../../__tests__/test-helpers.js";
import { openFeatureNamespace } from "../../../main/storage/feature-namespace.js";
import { DEFAULT_SETTINGS } from "../../../data/settings-defaults.js";
import { LOCAL_MODELS } from "../../../shared/ipc-channels.js";
import type { IpcDeps } from "../../types.js";
import { registerLocalModelHandlers } from "../local-models.js";

const handlers = new Map<string, (...args: unknown[]) => unknown>();
vi.mock("electron", () => ({ ipcMain: { handle: (channel: string, handler: (...args: unknown[]) => unknown) => handlers.set(channel, handler) } }));

vi.mock("../settings.js", () => ({ broadcastSettingsFromMain: async () => undefined }));

const intent = { inputOrigin: "user-keyboard", userActivation: true };
const send = vi.fn<typeof fetch>();
const patch = vi.fn(async () => undefined);
let modelListCache: object;
/** What the window sends: with the user's gesture, unless a test leaves it out. */
const invoke = (channel: string, body: object, { event = hostFrameEvent(), gesture = true } = {}) =>
  handlers.get(channel)?.(event, gesture ? { ...body, intent } : body);

beforeEach(() => {
  send.mockReset();
  patch.mockClear();
  modelListCache = {};
  send.mockImplementation(async () => Response.json({ models: [] }));
  registerLocalModelHandlers({
    settingsService: { get: () => ({ ...DEFAULT_SETTINGS.llm, modelListCache }), patch }, singleHopNetworkFetch: send,
  } as unknown as IpcDeps);
});

describe("local model channels", () => {
  it("asks the local server at its default address", async () => {
    await expect(invoke(LOCAL_MODELS.status, {})).resolves.toMatchObject({ ok: true, status: { server: "running", installed: [] } });
    expect(send.mock.calls.map(([url]) => String(url))).toEqual(["http://localhost:11434/api/tags"]);
  });

  it.each([LOCAL_MODELS.download, LOCAL_MODELS.cancel, LOCAL_MODELS.remove])("%s needs Ave's own window and the user's gesture", async (channel) => {
    expect(await invoke(channel, {}, { event: foreignFrameEvent("https://other.example/") })).toMatchObject({ ok: false, error: "unauthorized-frame" });
    expect(await invoke(channel, {}, { gesture: false })).toMatchObject({ ok: false, error: "user-keyboard-required" });
    expect(send).not.toHaveBeenCalled();
  });

  it("takes a deleted model out of the saved lists, and its server's list with the last one", async () => {
    const list = (vendor: string, models: string[]) => ({ vendor, models, modelEntries: models.map((id) => ({ id })) });
    await openFeatureNamespace("local-models", undefined, { role: "ordinary" })
      .writeJson("downloads.json", { models: [{ name: "gone:latest", job: "chat", bytes: 1 }] });
    modelListCache = { one: list("ollama", ["gone:latest"]), two: list("ollama", ["gone:latest", "stays"]), other: list("lmstudio", ["gone:latest"]) };
    await expect(invoke(LOCAL_MODELS.remove, { name: "gone:latest" })).resolves.toMatchObject({ ok: true, status: { owned: [] } });
    expect(patch).toHaveBeenCalledExactlyOnceWith({ llm: { modelListCache: { two: list("ollama", ["stays"]), other: list("lmstudio", ["gone:latest"]) } } });
  });

  it("refuses a job it does not know", async () => {
    await expect(invoke(LOCAL_MODELS.offers, { job: "painting" })).resolves.toEqual({ ok: false, error: "invalid-args" });
    await expect(invoke(LOCAL_MODELS.download, { repo: "a/b", job: "painting" })).resolves.toEqual({ ok: false, error: "invalid-args" });
  });
});
