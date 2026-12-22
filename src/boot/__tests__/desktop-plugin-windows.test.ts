import { describe, expect, it, vi } from "vitest";
import { createPluginWindowsFixture } from "../../__tests__/support/host-runtime.js";
import { desktopOAuthLogin } from "../desktop-device-code.js";

describe("desktop window authority", () => {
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
