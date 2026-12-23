import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PROXY_USER, passwordProxy, proxySettingFake, recordingTarget } from "../../../__tests__/support/password-proxy.js";
import { createNodeBootHost } from "../../../boot/node-host-runtime.js";
import { enteredProxyRoutes } from "../../../main/proxy-door.js";
import { clearRejectedProxyCredentials } from "../../../permissions/upstream-proxy.js";
import { classifyRemoteFailure } from "../../git/run-git.js";
import { openMarketplaceNetworkGate } from "../host-network-gate.js";
import { createPinnedFetch } from "../pinned-fetch.js";
import { normalizeSourceUrl } from "../source-url.js";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  clearRejectedProxyCredentials();
});

/** The headless host, which has no proxy of the computer to ask. */
async function fixture(password?: string) {
  const target = await recordingTarget();
  const proxy = await passwordProxy(target.port, PROXY_USER, 100);
  const directory = mkdtempSync(join(tmpdir(), "entered-proxy-"));
  const host = await createNodeBootHost({ userDataPath: join(directory, "profile"), resourcePath: directory, isPackaged: false });
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }), target.close, proxy.close, () => host.close?.());
  const setting = proxySettingFake(proxy.port, password);
  await host.followProxySetting(setting);
  const lookup = vi.fn(async (_name: string) => ["127.0.0.1"]);
  const resolveProxy = vi.fn(async () => "DIRECT");
  return { target, proxy, setting, lookup, resolveProxy, fetch: createPinnedFetch({ enteredRoutes: enteredProxyRoutes, resolveProxy, lookup }) };
}
const everyAnswer = (answers: readonly string[]) => answers.slice();
const FAILED = { code: "SOURCE_UNREACHABLE", detail: { reason: "entered-proxy", host: "pkg.test" } };

describe("marketplace downloads through the proxy entered in Ave", () => {
  it("signs in, for plain http and for a tunnel, and asks nobody else for a route", async () => {
    const { target, proxy, lookup, resolveProxy, fetch } = await fixture();
    expect((await fetch("http://pkg.test/a", {}, everyAnswer)).status).toBe(200);
    // The target speaks no TLS, so the request ends after the tunnel.
    await expect(fetch("https://pkg.test/b", {}, everyAnswer)).rejects.toThrow();
    expect(proxy.asked).toEqual([{ url: "http://pkg.test/a", carried: "right" }, { url: "pkg.test:443", carried: "right" }]);
    expect(target).toMatchObject({ direct: [], proxied: ["GET /a"] });
    expect(resolveProxy).not.toHaveBeenCalled();
    expect(lookup).not.toHaveBeenCalledWith("pkg.test", undefined);
  });

  it.each(["http://pkg.test/a", "https://pkg.test/a"])("sends a refused password once and says what to correct: %s", async (url) => {
    const { target, proxy, fetch } = await fixture("wrong-one");
    const failed = async () => { await expect(fetch(url, {}, everyAnswer)).rejects.toMatchObject(FAILED); };
    // Many at once, as when an extension's dependencies are downloaded, and again later.
    await Promise.all(Array.from({ length: 20 }, failed));
    await failed();
    expect(proxy.asked.map(({ carried }) => carried)).toEqual(["wrong"]);
    expect([...target.direct, ...target.proxied]).toEqual([]);
  });

  it("does not go round a proxy that is gone", async () => {
    const { target, proxy, fetch } = await fixture();
    await proxy.close();
    await expect(fetch("http://pkg.test/a", {}, everyAnswer)).rejects.toMatchObject(FAILED);
    expect([...target.direct, ...target.proxied]).toEqual([]);
  });

  it("keeps the address check for an exception", async () => {
    const { proxy, setting, target, fetch } = await fixture();
    setting.state.setting.bypass = "pkg.test";
    setting.changed();
    const select = vi.fn(everyAnswer);
    expect((await fetch(`http://pkg.test:${target.port}/a`, {}, select)).status).toBe(200);
    expect(select).toHaveBeenCalledExactlyOnceWith(["127.0.0.1"]);
    await expect(fetch(`http://pkg.test:${target.port}/a`, {}, () => { throw new Error("refused address"); })).rejects.toThrow("refused address");
    expect(proxy.asked).toEqual([]);
  });

  it("is what the marketplace and extension dependencies use on a headless host", async () => {
    const { target, proxy } = await fixture();
    const { gate } = await openMarketplaceNetworkGate();
    await expect(gate.fetch("https://github.com/acme/tools", { catalog: null, official: false })).rejects.toThrow();
    expect(proxy.asked[0]).toEqual({ url: "github.com:443", carried: "right" });
    expect(target.direct).toEqual([]);
  });

  it("explains git's refused tunnel by the entered proxy, and only while one is entered", async () => {
    const { setting } = await fixture();
    const url = normalizeSourceUrl("https://pkg.test/acme/tools");
    const failure = () => classifyRemoteFailure("fatal: unable to access 'https://pkg.test/acme/tools/': CONNECT tunnel failed, response 502", false, url, "git failed").detail;
    expect(failure()).toEqual({ reason: "entered-proxy", host: "pkg.test" });
    setting.state.setting.mode = "system";
    expect(failure()).toBeUndefined();
  });
});
