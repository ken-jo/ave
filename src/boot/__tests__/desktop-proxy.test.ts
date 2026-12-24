import { afterEach, describe, expect, it, vi } from "vitest";
import { PROXY_USER, proxySettingFake } from "../../__tests__/support/password-proxy.js";
import { clearRejectedProxyCredentials } from "../../permissions/upstream-proxy.js";
import { installHtmlPreviewPartitionBlock } from "../../main/html-preview-partition.js";
import { DesktopProxy } from "../desktop-proxy.js";

const fakeSession = () => ({
  setProxy: vi.fn(async (_config: Electron.ProxyConfig) => undefined),
  closeAllConnections: vi.fn(async () => undefined),
  clearAuthCache: vi.fn(async () => undefined),
});
const FIXED = { mode: "fixed_servers", proxyRules: "http://127.0.0.1:3128" };
const question = { isProxy: true, host: "127.0.0.1", port: 3128 };
afterEach(() => { clearRejectedProxyCredentials(); });

async function fixture(environment?: Electron.ProxyConfig) {
  const main = fakeSession();
  const proxy = new DesktopProxy(() => main, () => environment);
  const setting = proxySettingFake(3128);
  const early = fakeSession();
  proxy.addSession(early);
  const onChange = vi.fn();
  await proxy.follow(setting, onChange);
  return { main, early, proxy, setting, onChange };
}

/** What a login question is answered with. */
function ask(proxy: DesktopProxy, auth = question, repeated = false) {
  return new Promise<{ sent: unknown[]; error?: string }>((resolve) => {
    let sent: unknown[] = [];
    const taken = proxy.answer(auth, repeated, (...values) => { sent = values; if (values.length > 0) resolve({ sent }); }, (error) => resolve({ sent, error: error.message }));
    if (!taken) resolve({ sent: ["not taken"] });
  });
}

describe("the proxy setting on Electron sessions", () => {
  it("reaches the default session, the ones created before it was read, and every later one", async () => {
    const { main, early, proxy } = await fixture();
    const later = fakeSession();
    proxy.addSession(later);
    for (const session of [main, early, later]) expect(session.setProxy).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(FIXED));
  });

  it("applies a change at once, drops kept connections and sign-ins, and returns to the computer's settings", async () => {
    const environment = { mode: "fixed_servers" as const, proxyRules: "http://from.env:1" };
    const { main, early, proxy, setting, onChange } = await fixture(environment);
    const { version } = proxy;
    setting.state.setting.mode = "system";
    setting.changed();
    await vi.waitFor(() => expect(early.clearAuthCache).toHaveBeenCalledTimes(2));
    expect(main.setProxy).toHaveBeenLastCalledWith(environment);
    expect(early.setProxy).toHaveBeenLastCalledWith({ mode: "system" });
    expect(main.closeAllConnections).toHaveBeenCalledTimes(2);
    expect(proxy.version).toBeGreaterThan(version);
    expect(onChange).toHaveBeenCalledOnce();
  });

  it.each(["before", "after"])("never reaches the session of rendered pages, set up %s the setting is followed", async (order) => {
    const page = {
      ...fakeSession(), webRequest: { onBeforeRequest: vi.fn() }, setPermissionRequestHandler: vi.fn(), setPermissionCheckHandler: vi.fn(),
      setDevicePermissionHandler: vi.fn(), on: vi.fn(),
    };
    const main = fakeSession();
    const ordinary = fakeSession();
    const proxy = new DesktopProxy(() => main, () => undefined);
    const setting = proxySettingFake(3128);
    proxy.addSession(ordinary);
    const setUp = () => installHtmlPreviewPartitionBlock(proxy, {
      fromPartition: () => { proxy.addSession(page); return page as unknown as Electron.Session; },
    });
    if (order === "before") await setUp();
    await proxy.follow(setting, () => undefined);
    if (order === "after") await setUp();
    const closing = { proxyRules: "http://127.0.0.1:9", proxyBypassRules: "<-loopback>" };
    expect(page.setProxy).toHaveBeenLastCalledWith(closing);
    expect(ordinary.setProxy).toHaveBeenLastCalledWith(expect.objectContaining(FIXED));

    const calls = page.setProxy.mock.calls.length;
    setting.state.setting.mode = "system";
    setting.changed();
    await vi.waitFor(() => expect(ordinary.setProxy).toHaveBeenLastCalledWith({ mode: "system" }));
    setting.state.setting.mode = "manual";
    setting.changed();
    await vi.waitFor(() => expect(ordinary.setProxy).toHaveBeenLastCalledWith(expect.objectContaining(FIXED)));
    expect(page.setProxy).toHaveBeenCalledTimes(calls);
    expect(page.setProxy).toHaveBeenLastCalledWith(closing);
  });

  it("leaves open connections alone when neither the route nor the password changed", async () => {
    const { main, setting } = await fixture();
    setting.state.setting.resolvesNames = true;
    setting.changed();
    setting.state.password = "another";
    setting.changed();
    await vi.waitFor(() => expect(main.closeAllConnections).toHaveBeenCalledTimes(2));
    expect(main.setProxy).toHaveBeenCalledTimes(2);
  });

  it("ends the programs' connections with a real change only, after the routes are forgotten", async () => {
    const main = fakeSession();
    const setting = proxySettingFake(3128);
    const calls: string[] = [];
    await new DesktopProxy(() => main, () => undefined).follow(setting, () => calls.push("routes"), () => calls.push("connections"));
    calls.length = 0;
    setting.state.setting.resolvesNames = true;
    setting.changed();
    setting.state.password = "another";
    setting.changed();
    await vi.waitFor(() => expect(calls).toContain("connections"));
    expect(calls).toEqual(["routes", "routes", "connections"]);
  });

  it("sets the proxy when the stored password cannot be read", async () => {
    const main = fakeSession();
    const proxy = new DesktopProxy(() => main, () => undefined);
    const setting = proxySettingFake(3128);
    await proxy.follow({ ...setting, getSecret: async () => { throw new Error("the keychain refused"); } }, () => undefined);
    expect(main.setProxy).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(FIXED));
    expect(await ask(proxy)).toEqual({ sent: [], error: expect.stringContaining("asks for a password that Ave does not have") });
  });

  it("applies a setting again when a session did not take it", async () => {
    const { main, setting } = await fixture();
    main.setProxy.mockRejectedValueOnce(new Error("not now"));
    setting.state.setting.bypass = ".lan";
    setting.changed();
    await vi.waitFor(() => expect(main.setProxy).toHaveBeenCalledTimes(2));
    setting.changed();
    await vi.waitFor(() => expect(main.setProxy).toHaveBeenCalledTimes(3));
  });

  it("makes every session forget a password the proxy refused", async () => {
    const { main, early, proxy } = await fixture();
    main.clearAuthCache.mockClear();
    early.clearAuthCache.mockClear();
    const { version } = proxy;
    expect((await proxy.rejectRemembered())?.message).toContain("did not accept the user name or password");
    for (const session of [main, early]) expect(session.clearAuthCache).toHaveBeenCalledOnce();
    // Who signed in before must sign in again, also when the same password works later.
    expect(proxy.version).toBe(version + 1);
    expect((await ask(proxy)).sent).toEqual([]);
  });

  it("touches no session while the setting follows the computer", async () => {
    const main = fakeSession();
    const proxy = new DesktopProxy(() => main, () => undefined);
    const setting = proxySettingFake(3128);
    setting.state.setting.mode = "system";
    await proxy.follow(setting, () => undefined);
    expect(main.setProxy).not.toHaveBeenCalled();
  });

  it("gives the password to its own proxy only", async () => {
    const { proxy } = await fixture();
    expect(await ask(proxy)).toEqual({ sent: [PROXY_USER.username, PROXY_USER.password] });
    for (const other of [{ ...question, isProxy: false }, { ...question, port: 3129 }, { ...question, host: "other.test" }]) {
      expect(await ask(proxy, other)).toEqual({ sent: ["not taken"] });
    }
  });

  it("sends a refused password to no later request until the mark is cleared", async () => {
    const { proxy } = await fixture();
    const refused = { sent: [], error: expect.stringContaining("did not accept the user name or password") };
    expect(await ask(proxy, question, true)).toEqual(refused);
    expect(await ask(proxy)).toEqual(refused);
    clearRejectedProxyCredentials();
    expect((await ask(proxy)).sent).toHaveLength(2);
  });

  it("says that a password is missing", async () => {
    const { proxy, setting } = await fixture();
    setting.state.password = null;
    expect(await ask(proxy)).toEqual({ sent: [], error: expect.stringContaining("asks for a password that Ave does not have") });
  });
});
