import { beforeEach, expect, it, vi } from "vitest";
import { hostFrameEvent } from "../../../__tests__/test-helpers.js";
import { deferred } from "../../../__tests__/support/deferred.js";
import { CHANNELS } from "../../../contract/app-contract.js";
import type { MemoryProgressParams } from "../../../core-protocol/messages.js";
import { pageInvoker } from "./test-helpers.js";

const handlers = new Map<string, (...args: never[]) => unknown>();
const core = vi.hoisted(() => ({ announce: undefined as ((progress: never) => void) | undefined, build: vi.fn(), modelDownload: vi.fn() }));
vi.mock("electron", () => ({ ipcMain: { handle: (channel: string, handler: (...args: never[]) => unknown) => handlers.set(channel, handler) } }));
vi.mock("../memory-map-runtime.js", () => ({
  createMemoryMapRuntime: (_deps: unknown, _scope: unknown, announce: (progress: never) => void) => {
    core.announce = announce;
    return { build: core.build, modelDownload: core.modelDownload, errorCode: () => undefined };
  },
}));

import { registerMemoryMapHandlers } from "../memory-map.js";

const invoke = pageInvoker(handlers);
const announce = (progress: MemoryProgressParams) => core.announce?.(progress as never);
const page = () => {
  const event = hostFrameEvent();
  const send = vi.fn();
  return { event: { ...event, sender: { ...event.sender, send, isDestroyed: () => false } }, send };
};

beforeEach(() => { handlers.clear(); vi.clearAllMocks(); });

it("tells only the page behind a request how far it is, until it is answered", async () => {
  registerMemoryMapHandlers({} as never, () => ({ ok: true, options: {} }));
  const [first, second] = [page(), page()];
  const [build, download] = [deferred<object>(), deferred<object>()];
  core.build.mockReturnValue(build.promise);
  core.modelDownload.mockReturnValue(download.promise);
  const replies = [invoke(CHANNELS.memoryMap.build, first.event), invoke(CHANNELS.memoryMap.modelDownload, second.event)];
  await vi.waitFor(() => expect(core.modelDownload).toHaveBeenCalledOnce());
  const request = core.build.mock.calls[0]?.[1] as number;

  announce({ request, of: "build", progress: { done: 1 } });
  announce({ request: core.modelDownload.mock.calls[0]?.[0] as number, of: "model", progress: { done: 2 } });
  await vi.waitFor(() => expect(second.send).toHaveBeenCalledExactlyOnceWith(CHANNELS.memoryMap.modelProgress, { done: 2 }));
  expect(first.send).toHaveBeenCalledExactlyOnceWith(CHANNELS.memoryMap.progress, { done: 1 });

  build.resolve({ snapshotId: "s" });
  download.resolve({ status: "ready" });
  expect(await Promise.all(replies)).toEqual([{ ok: true, value: { snapshotId: "s" } }, { ok: true, value: { status: "ready" } }]);
  announce({ request, of: "build", progress: { done: 3 } });
  await new Promise(resolve => setImmediate(resolve));
  expect(first.send).toHaveBeenCalledOnce();
});

it("tells nothing to a page that has navigated away", async () => {
  registerMemoryMapHandlers({} as never, () => ({ ok: true, options: {} }));
  const { event, send } = page();
  const build = deferred<object>();
  core.build.mockReturnValue(build.promise);
  const reply = invoke(CHANNELS.memoryMap.build, event);
  await vi.waitFor(() => expect(core.build).toHaveBeenCalledOnce());
  event.senderFrame = { ...event.senderFrame, url: "https://evil.example.com/" } as never;
  announce({ request: core.build.mock.calls[0]?.[1] as number, of: "build", progress: { done: 1 } });
  await new Promise(resolve => setImmediate(resolve));
  build.resolve({});
  await reply;
  expect(send).not.toHaveBeenCalled();
});

it("asks the core for the project again and builds nothing outside it", async () => {
  registerMemoryMapHandlers({} as never, () => ({ ok: false, error: "project-not-allowed" }));
  expect(await invoke(CHANNELS.memoryMap.build, page().event)).toEqual({ ok: false, error: "project-not-allowed" });
  expect(core.build).not.toHaveBeenCalled();
});
