import { describe, expect, it, vi } from "vitest";
import { createPluginWindowsFixture } from "../../__tests__/support/host-runtime.js";
import { deferred } from "../../__tests__/support/deferred.js";
import { AuthWindowEndedError } from "../../main/oauth-login.js";
import type { DeviceCodePresentation } from "../../auth/oauth-device-code.js";
import { desktopDeviceCode, desktopOAuthLogin } from "../desktop-device-code.js";

describe("desktop window authority", () => {
  it("reports the native login expiry when the plugin supplies a timeout", async () => {
    const parent = { isDestroyed: () => false } as never;
    const timeoutMs = 1000;
    const message = `openAuthWindow: login timeout after ${timeoutMs}ms`;
    const windows = createPluginWindowsFixture({
      mainWindow: () => parent,
      auth: async (_parent, options) => new Promise((_, reject) => {
        setTimeout(() => reject(new AuthWindowEndedError("timeout", message)), options.timeoutMs);
      }),
    });
    const options = { url: "https://login.example.test", cookieHosts: ["login.example.test"], completionUrlPatterns: ["https://login.example.test/done"], timeoutMs };
    await expect(windows.auth(options, new AbortController().signal)).rejects.toThrow(message);
  });

  it("round-trips cookie reads, native picker selections and void window commands", async () => {
    const parent = { isDestroyed: () => false } as never;
    const jar = { name: "sid", value: "session", domain: ".example.test", path: "/" };
    const url = new URL("https://login.example.test");
    const partition = "persist:plugin-auth:fixture";
    const viewer = vi.fn(async () => {});
    const external = vi.fn(async () => {});
    const clear = vi.fn(async (_partition: string, _signal: AbortSignal, check: () => Promise<void>) => check());
    const selections = [["/projects/fixture"], []];
    const windows = createPluginWindowsFixture({
      mainWindow: () => parent, viewer, external, clear,
      pick: async (_pluginId, getParent, check) => {
        await check();
        expect(getParent()).toBe(parent);
        const folders = selections.shift();
        if (!folders) throw new Error("Unexpected folder picker call");
        return { canceled: folders.length === 0, folders };
      },
      partition: () => ({ cookies: { get: async () => [{ ...jar, expirationDate: undefined, secure: true }] } }) as never,
    });
    const signal = new AbortController().signal;
    const admit = vi.fn(async () => {});
    await expect(windows.cookies(partition, url, signal)).resolves.toStrictEqual([jar]);
    await expect(windows.cookieHeader(partition, url, signal)).resolves.toBe("sid=session");
    await expect(windows.pick("fixture", signal, admit)).resolves.toEqual({ canceled: false, folders: ["/projects/fixture"] });
    await expect(windows.pick("fixture", signal, admit)).resolves.toEqual({ canceled: true, folders: [] });
    await expect(windows.viewer({ pluginId: "fixture", url: url.href, allowedHosts: ["example.test"] }, signal)).resolves.toBeNull();
    expect(viewer).toHaveBeenCalledWith(parent, expect.objectContaining({ url: url.href, parent }));
    await expect(windows.external(url.href, signal)).resolves.toBeUndefined();
    expect(external).toHaveBeenCalledWith(url.href);
    await expect(windows.clear(partition, signal, admit)).resolves.toBeUndefined();
    expect(admit).toHaveBeenCalledTimes(3);
  });

  it("binds each device readiness notification to its own prompt", async () => {
    const firstReady = deferred<void>();
    const firstClosed = vi.fn();
    const secondClosed = vi.fn();
    const show = vi.fn<DeviceCodePresentation["show"]>()
      .mockImplementationOnce(async (_prompt, _controller, _admit, check) => {
        await check?.();
        await firstReady.promise;
        return firstClosed;
      })
      .mockImplementationOnce(async (_prompt, _controller, _admit, check) => {
        await check?.();
        return secondClosed;
      });
    const desktop = desktopDeviceCode({ available: () => true, show });
    const prompt = { userCode: "ABCD-EFGH", verificationUri: "https://login.example.test/device", expiresAt: Date.now() + 60_000 };
    await expect(desktop.available()).resolves.toBe(true);
    const first = desktop.show(prompt, new AbortController());
    const dismissSecond = await desktop.show({ ...prompt, userCode: "IJKL-MNOP" }, new AbortController());
    dismissSecond();
    await vi.waitFor(() => expect(secondClosed).toHaveBeenCalledOnce());
    expect(firstClosed).not.toHaveBeenCalled();
    firstReady.resolve();
    (await first)();
    await vi.waitFor(() => expect(firstClosed).toHaveBeenCalledOnce());
    expect(show.mock.calls.map(([received]) => received.userCode)).toEqual(["ABCD-EFGH", "IJKL-MNOP"]);
  });

  it("round-trips a native OAuth window end reason", async () => {
    const end = new AuthWindowEndedError("window-closed", "Window closed");
    const open = desktopOAuthLogin(async () => { throw end; });
    const onCancel = vi.fn();
    await expect(open("https://login.example.test", {
      completion: new Promise<void>(() => {}), onCancel, timeoutMs: 1000,
    })).rejects.toMatchObject({ reason: "window-closed" });
    expect(onCancel).toHaveBeenCalledWith("window-closed");
  });

  it("rechecks a live request after native preparation and refuses a lost share", async () => {
    let completePreparation!: () => void;
    const prepared = new Promise<void>(resolve => { completePreparation = resolve; });
    const write = vi.fn();
    const clear = vi.fn(async (_partition: string, signal: AbortSignal, check: () => Promise<void>) => {
      await prepared;
      await check();
      signal.throwIfAborted();
      write();
    });
    const windows = createPluginWindowsFixture({ clear });
    let current = true;
    const oldShare = new AbortController();
    const pending = windows.clear("persist:plugin-auth:fixture", oldShare.signal, async () => {
      if (!current) throw new Error("remote-controller-revoked");
    });
    const refused = expect(pending).rejects.toThrow("remote-controller-revoked");
    await vi.waitFor(() => expect(clear).toHaveBeenCalledOnce());
    current = false;
    completePreparation();
    await refused;
    expect(write).not.toHaveBeenCalled();
  });

  it("does not start a queued window from the retired incarnation of the same plugin", async () => {
    const parent = { isDestroyed: () => false } as never;
    const open = vi.fn(async () => []);
    const windows = createPluginWindowsFixture({ mainWindow: () => parent, auth: open });
    const oldIncarnation = new AbortController();
    const options = { url: "https://login.example.test", cookieHosts: [], completionUrlPatterns: [], persistPartition: "plugin-auth:fixture" };
    const stale = windows.auth(options, oldIncarnation.signal);
    oldIncarnation.abort();
    await expect(stale).rejects.toMatchObject({ code: "cancelled" });
    await expect(windows.auth(options, new AbortController().signal)).resolves.toEqual([]);
    expect(open).toHaveBeenCalledOnce();
  });

  it("closes the native login when core completes while main is waiting", async () => {
    let finish!: () => void;
    const completion = new Promise<void>(resolve => { finish = resolve; });
    const closed = vi.fn();
    const native = vi.fn(async (_url: string, options: import("../../main/oauth-login.js").OAuthLoginOptions) => {
      await options.completion;
      closed();
    });
    const cancel = vi.fn();
    const open = desktopOAuthLogin(native);
    const result = open("https://login.example.test", { completion, onCancel: cancel, timeoutMs: 1000 });
    await vi.waitFor(() => expect(native).toHaveBeenCalledOnce());
    finish();
    await result;
    await vi.waitFor(() => expect(closed).toHaveBeenCalledOnce());
    expect(cancel).not.toHaveBeenCalled();
  });
});
