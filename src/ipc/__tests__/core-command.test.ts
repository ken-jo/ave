import type { IpcMainInvokeEvent } from "electron";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { hostFrameEvent, untrustedEvent } from "../../__tests__/test-helpers.js";
import { createLoopbackCalls } from "../../core-protocol/loopback-method.js";
import type { AppInvokeParams } from "../../core-protocol/messages.js";

const handlers = vi.hoisted(() => new Map<string, (event: IpcMainInvokeEvent, payload?: unknown) => unknown>());
vi.mock("electron", () => ({ ipcMain: { handle: (channel: string, handler: (event: IpcMainInvokeEvent, payload?: unknown) => unknown) => handlers.set(channel, handler) } }));
import { createCoreChannels, createCoreCommands, GESTURE_REFUSED } from "../core-command.js";

const CHANNEL = "ave:permission:addRule";
const intent = { inputOrigin: "user-keyboard", userActivation: true };
const run = vi.fn((body: Record<string, unknown>) => ({ ok: true, saved: body.pattern }));

function invoke(channel: string, payload?: unknown, event = hostFrameEvent()) {
  const handler = handlers.get(channel);
  if (!handler) throw new Error(`No handler for ${channel}`);
  return handler(event, payload);
}
function keyboardOf({ keyboard }: AppInvokeParams) {
  if (!keyboard) throw new Error("Main sent no record");
  return keyboard;
}

/** The channels over their own connection. `onWire` sees, and may replace, what main sends. */
function setup(onWire: (params: AppInvokeParams) => AppInvokeParams = params => params) {
  const calls = createLoopbackCalls();
  const request = ((from: "main", method: "app/invoke", receive: never) => {
    const send = calls.request(from, method, receive);
    return (params: AppInvokeParams) => send(onWire(params));
  }) as unknown as typeof calls.request;
  const channels = createCoreChannels(createCoreCommands(request));
  channels.handleChange(CHANNEL, run);
  const change = (payload: unknown, event = hostFrameEvent()) => invoke(CHANNEL, payload, event);
  return { calls, channels, change };
}

beforeEach(() => { handlers.clear(); run.mockClear(); });

describe("a change only the user may make", () => {
  it("reaches the core with its payload and without the renderer's intent", async () => {
    const { change } = setup();
    expect(await change({ pattern: "Bash(ls)", gone: undefined, intent })).toEqual({ ok: true, saved: "Bash(ls)" });
    expect(run).toHaveBeenCalledExactlyOnceWith({ pattern: "Bash(ls)" }, expect.objectContaining({ surfaceId: expect.any(String) }));
  });

  it.each<{ gesture: unknown }>([{ gesture: undefined }, { gesture: { ...intent, userActivation: false } }, { gesture: { ...intent, inputOrigin: "queue-auto" } }])("is refused before it is sent when the gesture is $gesture", async ({ gesture }) => {
    const onWire = vi.fn((params: AppInvokeParams) => params);
    expect(await setup(onWire).change({ pattern: "Bash(ls)", intent: gesture })).toEqual(GESTURE_REFUSED);
    expect(onWire).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it("is refused for a sender that is not one of Ave's windows", async () => {
    expect(await setup().change({ pattern: "Bash(ls)", intent }, untrustedEvent())).toMatchObject({ error: "unauthorized-frame" });
    expect(run).not.toHaveBeenCalled();
  });

  it.each<[string, (params: AppInvokeParams) => AppInvokeParams]>([
    ["no record", ({ keyboard: _dropped, ...params }) => params],
    ["other arguments", params => ({ ...params, args: { pattern: "Bash(*)" } })],
    ["another window", params => ({ ...params, keyboard: { ...keyboardOf(params), surface: { ...keyboardOf(params).surface, surfaceId: "surface-other" } } })],
    ["a record main never issued", params => ({ ...params, keyboard: { ...keyboardOf(params), intent: { ...keyboardOf(params).intent, intentId: "00000000-0000-4000-8000-000000000000" } } })],
  ])("is refused by the core with %s", async (_name, onWire) => {
    expect(await setup(onWire).change({ pattern: "Bash(ls)", intent })).toEqual(GESTURE_REFUSED);
    expect(run).not.toHaveBeenCalled();
  });

  it("is refused by the core for another command with the same arguments", async () => {
    const other = vi.fn(() => ({ ok: true }));
    const { channels, change } = setup(params => ({ ...params, commandId: "ave:permission:removeRule" }));
    channels.handleChange("ave:permission:removeRule", other);
    expect(await change({ pattern: "Bash(ls)", intent })).toEqual(GESTURE_REFUSED);
    expect(other).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it("refuses a user change redirected to a read command", async () => {
    const read = vi.fn(() => ({ ok: true }));
    const { channels, change } = setup(params => ({ ...params, commandId: "ave:permission:listRules" }));
    channels.handleRead("ave:permission:listRules", read);
    expect(await change({ pattern: "Bash(ls)", intent })).toEqual(GESTURE_REFUSED);
    expect(read).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it("does not let a later registration replace a gesture requirement", () => {
    const commands = createCoreCommands(createLoopbackCalls().request);
    commands.gestureCommand(CHANNEL, () => true);
    expect(() => commands.command(CHANNEL, () => true)).toThrow("Duplicate core command");
    expect(() => commands.gestureCommand(CHANNEL, () => true)).toThrow("Duplicate core command");
  });

  it("spends its record, so the same frame is refused the second time", async () => {
    const calls = createLoopbackCalls();
    let replay: Promise<unknown> | undefined;
    const request = ((from: "main", method: "app/invoke", receive: never) => {
      const send = calls.request(from, method, receive);
      return async (params: AppInvokeParams) => {
        const first = send(params);
        replay = send(params);
        await replay;
        return first;
      };
    }) as unknown as typeof calls.request;
    createCoreChannels(createCoreCommands(request)).handleChange(CHANNEL, run);
    expect(await invoke(CHANNEL, { pattern: "Bash(ls)", intent })).toMatchObject({ ok: true });
    expect(await replay).toEqual({ reply: GESTURE_REFUSED });
    expect(run).toHaveBeenCalledOnce();
  });

  it("fails, and changes nothing, when the core is gone", async () => {
    const { calls, change } = setup();
    calls.close("main");
    await expect(change({ pattern: "Bash(ls)", intent })).rejects.toThrow();
    expect(run).not.toHaveBeenCalled();
  });
});

describe("a command line that may only read", () => {
  it("tells the core whether the user's gesture came with it", async () => {
    const { channels } = setup();
    const line = vi.fn((rawArgs: string, mayChange: boolean) => ({ rawArgs, mayChange }));
    channels.handleCommandLine("ave:permission:dirDispatch", line);
    const dispatch = (payload: unknown) => invoke("ave:permission:dirDispatch", payload);
    expect(await dispatch({ rawArgs: "list" })).toEqual({ rawArgs: "list", mayChange: false });
    expect(await dispatch({ rawArgs: "add /work", intent })).toEqual({ rawArgs: "add /work", mayChange: true });
    expect(await dispatch(undefined)).toEqual({ rawArgs: "", mayChange: false });
  });
});

describe("every registrar of core channels", () => {
  // Read from the helper itself, so a registrar added later is held to this too.
  it.each(Object.keys(createCoreChannels()))("%s refuses a foreign sender before anything is sent, whatever the caller's own check says", async (name) => {
    const onWire = vi.fn((params: AppInvokeParams) => params);
    const body = vi.fn();
    const { channels } = setup(onWire);
    const register = channels[name as keyof typeof channels] as (channel: string, ...rest: unknown[]) => void;
    register("ave:test:foreign", body, () => true);
    expect(await invoke("ave:test:foreign", { pattern: "x", intent }, untrustedEvent())).toMatchObject({ error: "unauthorized-frame" });
    expect(onWire).not.toHaveBeenCalled();
    expect(body).not.toHaveBeenCalled();
  });
});
