import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setProcessPlatform } from "../../__tests__/support/process-platform.js";
import { deferred } from "../../__tests__/support/deferred.js";
import { isE2eTestRuntime, isConfigured, setIsPackaged, _resetForTest } from "../../boot/dev-flags.js";

const runtime = vi.hoisted(() => ({ quitting: false, isPackaged: false, setActivationPolicy: vi.fn(), on: vi.fn(), exit: vi.fn() }));
const stderr = vi.hoisted(() => vi.fn());
vi.mock("node:fs", async (original) => ({ ...await original<typeof import("node:fs")>(), writeSync: stderr }));
const dialogs = vi.hoisted(() => ({ showOpenDialog: vi.fn(), showSaveDialog: vi.fn(), showMessageBox: vi.fn(), showErrorBox: vi.fn() }));
const nativeDialogs = { ...dialogs };
vi.mock("electron", () => ({ app: runtime, dialog: dialogs }));
vi.mock("../app-quit-intent.js", () => ({ isAppQuitRequested: () => runtime.quitting }));
import { configureE2eWindowPolicy } from "../e2e-window-policy.js";
import { isBackgroundWindowRuntime, showWindowForRuntime, whenFocusEmulated } from "../e2e-window-presentation.js";

const originalPlatform = process.platform;
beforeEach(() => {
  vi.stubEnv("AVE_BACKGROUND_WINDOWS", undefined);
  vi.stubEnv("AVE_NATIVE_FIXTURE_MODE", undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  Object.assign(dialogs, nativeDialogs);
  runtime.isPackaged = false;
  runtime.quitting = false;
  _resetForTest();
  setProcessPlatform(originalPlatform);
});

describe("background test windows", () => {
  it("does not start focus emulation after quit has begun", () => {
    setIsPackaged(false);
    vi.stubEnv("AVE_E2E", "1");
    vi.stubEnv("NODE_ENV", "test");
    configureE2eWindowPolicy();
    const sendCommand = vi.fn();
    const contents = Object.assign(new EventEmitter(), {
      getType: () => "window", isDestroyed: () => false,
      setBackgroundThrottling: vi.fn(), debugger: { sendCommand },
    });
    const listener = runtime.on.mock.calls.find(([event]) => event === "web-contents-created")?.[1];
    if (!listener) throw new Error("Page policy listener is missing");
    listener({}, contents);
    runtime.quitting = true;
    contents.emit("dom-ready");
    expect(sendCommand).not.toHaveBeenCalled();
    expect(contents.setBackgroundThrottling).not.toHaveBeenCalled();
    expect(runtime.exit).not.toHaveBeenCalled();
  });

  it.each([false, true])("fails focus setup only while the app remains live (quitting=%s)", async (quitting) => {
    setIsPackaged(false);
    vi.stubEnv("AVE_E2E", "1");
    vi.stubEnv("NODE_ENV", "test");
    configureE2eWindowPolicy();
    let reject!: (error: Error) => void;
    const command = new Promise<void>((_resolve, fail) => { reject = fail; });
    const contents = Object.assign(new EventEmitter(), {
      getType: () => "window", isDestroyed: () => false, setBackgroundThrottling: vi.fn(),
      debugger: Object.assign(new EventEmitter(), { isAttached: () => true, sendCommand: () => command }),
    });
    const listener = runtime.on.mock.calls.find(([event]) => event === "web-contents-created")?.[1];
    if (!listener) throw new Error("Page policy listener is missing");
    const report = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      listener({}, contents);
      contents.emit("dom-ready");
      runtime.quitting = quitting;
      reject(new Error("Target closed during focus setup"));
      await command.catch(() => {});
      await Promise.resolve();
      if (quitting) {
        expect(runtime.exit).not.toHaveBeenCalled();
        expect(report).not.toHaveBeenCalled();
      } else {
        expect(runtime.exit).toHaveBeenCalledExactlyOnceWith(1);
        expect(report).toHaveBeenCalledOnce();
      }
    } finally {
      report.mockRestore();
    }
  });

  it.each([
    [false, "1", "test", false, true],
    [true, "1", "test", false, false],
    [false, "1", "production", false, false],
    [false, "", "test", false, false],
    [false, "1", "test", true, false],
  ])("guards packaged and ordinary launches (%s, %s, %s, %s)", async (packaged, flag, env, foreground, enabled) => {
    setProcessPlatform("darwin");
    runtime.isPackaged = packaged;
    setIsPackaged(packaged);
    vi.stubEnv("AVE_E2E", flag);
    vi.stubEnv("NODE_ENV", env);
    vi.stubEnv("AVE_NATIVE_FIXTURE_MODE", foreground ? "foreground" : "cdp");
    configureE2eWindowPolicy();
    await vi.dynamicImportSettled();
    expect(runtime.setActivationPolicy.mock.calls).toEqual(enabled ? [["prohibited"]] : []);
    const presentation = { show: vi.fn(), showInactive: vi.fn() };
    showWindowForRuntime(presentation as never);
    expect(presentation.showInactive).toHaveBeenCalledTimes(enabled ? 1 : 0);
    expect(presentation.show).toHaveBeenCalledTimes(enabled ? 0 : 1);
    expect(runtime.on).toHaveBeenCalledTimes(enabled ? 2 : 0);
    for (const [name, native] of Object.entries(nativeDialogs)) expect(dialogs[name as keyof typeof dialogs] === native).toBe(!enabled);
    if (enabled) {
      const window = Object.assign(new EventEmitter(), { setFocusable: vi.fn() });
      const listener = runtime.on.mock.calls[0]?.[1];
      if (!listener) throw new Error("Window policy listener is missing");
      listener({}, window);
      expect(window.setFocusable).toHaveBeenCalledWith(false);
    }
  });

  it.each(["window", "webview"])("emulates document focus after each %s navigation", async (kind) => {
    setIsPackaged(false);
    vi.stubEnv("AVE_E2E", "1");
    vi.stubEnv("NODE_ENV", "test");
    configureE2eWindowPolicy();
    const debuggerApi = Object.assign(new EventEmitter(), { isAttached: vi.fn(() => false), attach: vi.fn(), sendCommand: vi.fn(async () => undefined) });
    const contents = Object.assign(new EventEmitter(), {
      getType: () => kind, debugger: debuggerApi, setBackgroundThrottling: vi.fn(), isDestroyed: () => false,
    });
    const listener = runtime.on.mock.calls.find(([event]) => event === "web-contents-created")?.[1];
    if (!listener) throw new Error("Page policy listener is missing");
    listener({}, contents);
    expect(contents.setBackgroundThrottling).not.toHaveBeenCalled();
    let emulated: boolean | undefined;
    void whenFocusEmulated(contents as never).then((value) => { emulated = value; });
    await Promise.resolve();
    expect(emulated).toBeUndefined();
    contents.emit("dom-ready");
    await Promise.resolve();
    await Promise.resolve();
    expect(emulated).toBe(true);
    expect(contents.listenerCount("destroyed")).toBe(1);
    await expect(whenFocusEmulated(contents as never)).resolves.toBe(true);
    expect(contents.setBackgroundThrottling).toHaveBeenCalledWith(false);
    expect(debuggerApi.attach).toHaveBeenCalledWith("1.3");
    expect(debuggerApi.sendCommand).toHaveBeenCalledWith("Emulation.setFocusEmulationEnabled", { enabled: true });
    debuggerApi.isAttached.mockReturnValue(true);
    contents.emit("dom-ready");
    await Promise.resolve();
    expect(contents.setBackgroundThrottling).toHaveBeenCalledTimes(2);
    expect(debuggerApi.attach).toHaveBeenCalledTimes(1);
  });

  it("reports a page destroyed before focus emulation as unfocused", async () => {
    const contents = Object.assign(new EventEmitter(), { isDestroyed: () => false, debugger: new EventEmitter() });
    const pending = whenFocusEmulated(contents as never);
    contents.emit("destroyed");
    await expect(pending).resolves.toBe(false);
    expect(contents.debugger.listenerCount("detach")).toBe(0);
  });

  it("requires a fresh focus acknowledgement after debugger reconnect", async () => {
    setIsPackaged(false);
    vi.stubEnv("AVE_E2E", "1");
    vi.stubEnv("NODE_ENV", "test");
    configureE2eWindowPolicy();
    const commands: Array<ReturnType<typeof deferred<unknown>>> = [];
    const acknowledge = (index: number): void => {
      const command = commands[index];
      if (!command) throw new Error("Focus emulation command is missing");
      command.resolve({});
    };
    const debuggerApi = Object.assign(new EventEmitter(), {
      isAttached: () => false, attach: vi.fn(), sendCommand: vi.fn(() => {
        const command = deferred<unknown>();
        commands.push(command);
        return command.promise;
      }),
    });
    const contents = Object.assign(new EventEmitter(), {
      getType: () => "window", debugger: debuggerApi, setBackgroundThrottling: vi.fn(), isDestroyed: () => false,
    });
    const listener = runtime.on.mock.calls.find(([event]) => event === "web-contents-created")?.[1];
    if (!listener) throw new Error("Page policy listener is missing");
    listener({}, contents);
    contents.emit("dom-ready");
    acknowledge(0);
    await expect(whenFocusEmulated(contents as never)).resolves.toBe(true);
    // An acknowledgement in flight at detach belongs to the old debugger generation.
    contents.emit("dom-ready");
    debuggerApi.emit("detach", {}, "target closed");
    await expect(whenFocusEmulated(contents as never)).resolves.toBe(false);
    contents.emit("dom-ready");
    let focused: boolean | undefined;
    const pending = whenFocusEmulated(contents as never).then((value) => { focused = value; return value; });
    acknowledge(1);
    await Promise.resolve();
    await Promise.resolve();
    expect(focused).toBeUndefined();
    acknowledge(2);
    await expect(pending).resolves.toBe(true);
    Object.defineProperty(contents, "debugger", { get: () => { throw new Error("The page was destroyed"); } });
    expect(() => contents.emit("destroyed")).not.toThrow();
    await expect(whenFocusEmulated(contents as never)).resolves.toBe(false);
    expect(debuggerApi.listenerCount("detach")).toBe(0);
  });

  it("cannot confirm focus after destruction with an acknowledgement still pending", async () => {
    setIsPackaged(false);
    vi.stubEnv("AVE_E2E", "1");
    vi.stubEnv("NODE_ENV", "test");
    configureE2eWindowPolicy();
    const command = deferred<unknown>();
    const contents = Object.assign(new EventEmitter(), {
      getType: () => "window", debugger: Object.assign(new EventEmitter(), {
        isAttached: () => false, attach: vi.fn(), sendCommand: () => command.promise,
      }), setBackgroundThrottling: vi.fn(), isDestroyed: () => false,
    });
    const listener = runtime.on.mock.calls.find(([event]) => event === "web-contents-created")?.[1];
    if (!listener) throw new Error("Page policy listener is missing");
    listener({}, contents);
    const pending = whenFocusEmulated(contents as never);
    contents.emit("dom-ready");
    contents.emit("destroyed");
    command.resolve({});
    await expect(pending).resolves.toBe(false);
    await expect(whenFocusEmulated(contents as never)).resolves.toBe(false);
  });
});

describe("background windows for source-run probes", () => {
  function presentWindow(): { show: ReturnType<typeof vi.fn>; showInactive: ReturnType<typeof vi.fn> } {
    const presentation = { show: vi.fn(), showInactive: vi.fn() };
    showWindowForRuntime(presentation as never);
    return presentation;
  }

  it.each([
    // packaged, AVE_BACKGROUND_WINDOWS, enabled
    [false, "1", true],
    [false, undefined, false],
    [true, "1", false],
    [true, undefined, false],
  ])("AVE_BACKGROUND_WINDOWS presents windows in the background only in source runs (packaged=%s, flag=%s)", (packaged, flag, enabled) => {
    setProcessPlatform("darwin");
    runtime.isPackaged = packaged;
    setIsPackaged(packaged);
    vi.stubEnv("AVE_E2E", "");
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("AVE_BACKGROUND_WINDOWS", flag);
    configureE2eWindowPolicy();
    expect(isBackgroundWindowRuntime()).toBe(enabled);
    expect(runtime.setActivationPolicy.mock.calls).toEqual(enabled ? [["prohibited"]] : []);
    const presentation = presentWindow();
    expect(presentation.showInactive).toHaveBeenCalledTimes(enabled ? 1 : 0);
    expect(presentation.show).toHaveBeenCalledTimes(enabled ? 0 : 1);
    expect(runtime.on).toHaveBeenCalledTimes(enabled ? 2 : 0);
    if (enabled) {
      const window = Object.assign(new EventEmitter(), { setFocusable: vi.fn() });
      const listener = runtime.on.mock.calls.find(([event]) => event === "browser-window-created")?.[1];
      if (!listener) throw new Error("Window policy listener is missing");
      listener({}, window);
      expect(window.setFocusable).toHaveBeenCalledWith(false);
    }
  });

  it("does not turn on E2E test surfaces", () => {
    setIsPackaged(false);
    vi.stubEnv("AVE_E2E", "");
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("AVE_BACKGROUND_WINDOWS", "1");
    expect(isBackgroundWindowRuntime()).toBe(true);
    expect(isE2eTestRuntime()).toBe(false);
  });

  it.each([false, true])("uses the process launch markers before boot seeds packaging (packaged=%s)", (packaged) => {
    setProcessPlatform("darwin");
    vi.stubEnv("AVE_E2E", "");
    vi.stubEnv("AVE_BACKGROUND_WINDOWS", "1");
    runtime.isPackaged = packaged;
    expect(isConfigured()).toBe(false);
    const markers = [
      [process.versions, "electron", "1.0.0"],
      [process, "defaultApp", !packaged],
    ] as const;
    const originals = markers.map(([target, key]) => Object.getOwnPropertyDescriptor(target, key));
    try {
      for (const [target, key, value] of markers) Object.defineProperty(target, key, { configurable: true, value });
      configureE2eWindowPolicy();
      expect(isBackgroundWindowRuntime()).toBe(!packaged);
      expect(runtime.setActivationPolicy.mock.calls).toEqual(packaged ? [] : [["prohibited"]]);
      expect(presentWindow().showInactive).toHaveBeenCalledTimes(packaged ? 0 : 1);
    } finally {
      markers.forEach(([target, key], index) => {
        const original = originals[index];
        if (original) Object.defineProperty(target, key, original);
        else Reflect.deleteProperty(target, key);
      });
    }
  });

  it("emulates page focus so probes and screenshots see a focused document", async () => {
    setIsPackaged(false);
    vi.stubEnv("AVE_E2E", "");
    vi.stubEnv("AVE_BACKGROUND_WINDOWS", "1");
    configureE2eWindowPolicy();
    const debuggerApi = Object.assign(new EventEmitter(), { isAttached: vi.fn(() => false), attach: vi.fn(), sendCommand: vi.fn(async () => undefined) });
    const contents = Object.assign(new EventEmitter(), {
      getType: () => "window", debugger: debuggerApi, setBackgroundThrottling: vi.fn(), isDestroyed: () => false,
    });
    const listener = runtime.on.mock.calls.find(([event]) => event === "web-contents-created")?.[1];
    if (!listener) throw new Error("Page policy listener is missing");
    listener({}, contents);
    contents.emit("dom-ready");
    await expect(whenFocusEmulated(contents as never)).resolves.toBe(true);
    expect(debuggerApi.attach).toHaveBeenCalledExactlyOnceWith("1.3");
    expect(debuggerApi.sendCommand).toHaveBeenCalledWith("Emulation.setFocusEmulationEnabled", { enabled: true });
  });

  it.each([
    ["true", undefined, /AVE_BACKGROUND_WINDOWS must be "1" or unset/],
    ["0", undefined, /AVE_BACKGROUND_WINDOWS must be "1" or unset/],
    ["", undefined, /AVE_BACKGROUND_WINDOWS must be "1" or unset/],
    ["1", "foreground", /AVE_BACKGROUND_WINDOWS=1 contradicts AVE_NATIVE_FIXTURE_MODE=foreground/],
  ])("refuses a malformed or contradictory request in a source run (flag=%j, fixture=%s)", (flag, fixture, message) => {
    setProcessPlatform("darwin");
    setIsPackaged(false);
    vi.stubEnv("AVE_E2E", "");
    vi.stubEnv("AVE_BACKGROUND_WINDOWS", flag);
    vi.stubEnv("AVE_NATIVE_FIXTURE_MODE", fixture);
    configureE2eWindowPolicy();
    expect(stderr).toHaveBeenCalledExactlyOnceWith(2, expect.stringMatching(message));
    expect(stderr).toHaveBeenCalledBefore(runtime.exit);
    expect(runtime.exit).toHaveBeenCalledExactlyOnceWith(1);
    expect(runtime.setActivationPolicy.mock.calls).toEqual([["prohibited"]]);
    expect(runtime.setActivationPolicy).toHaveBeenCalledBefore(runtime.exit);
    expect(runtime.on).not.toHaveBeenCalled();
  });

  it("exits even when the startup diagnostic cannot be written", () => {
    setProcessPlatform("darwin");
    setIsPackaged(false);
    vi.stubEnv("AVE_BACKGROUND_WINDOWS", "0");
    stderr.mockImplementationOnce(() => { throw new Error("Bad file descriptor"); });
    expect(() => configureE2eWindowPolicy()).not.toThrow();
    expect(stderr).toHaveBeenCalledExactlyOnceWith(2, expect.stringContaining("AVE_BACKGROUND_WINDOWS"));
    expect(stderr).toHaveBeenCalledBefore(runtime.exit);
    expect(runtime.exit).toHaveBeenCalledExactlyOnceWith(1);
    expect(runtime.on).not.toHaveBeenCalled();
  });

  it("leaves a packaged build alone whatever the flag says", () => {
    setProcessPlatform("darwin");
    runtime.isPackaged = true;
    setIsPackaged(true);
    vi.stubEnv("AVE_BACKGROUND_WINDOWS", "true");
    configureE2eWindowPolicy();
    expect(isBackgroundWindowRuntime()).toBe(false);
    expect(runtime.setActivationPolicy).not.toHaveBeenCalled();
    expect(runtime.exit).not.toHaveBeenCalled();
  });
});
