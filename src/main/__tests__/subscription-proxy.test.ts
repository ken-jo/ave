import { describe, expect, it, vi } from "vitest";
import type { EgressRelayRoute } from "../../permissions/egress-relay/relay.js";
import { createProviderTransport } from "../provider-transport.js";
import { subscriptionProxyEnvironment, type ResolveProxyRoutes } from "../subscription-proxy.js";

const PROXY: EgressRelayRoute = { kind: "http", host: "proxy.test", port: 8080 };

describe("subscription runtime proxy", () => {
  it("gives the child the route Ave resolved and keeps the tool bridge direct", async () => {
    const resolve = vi.fn<ResolveProxyRoutes>(async () => [PROXY]);

    expect(await subscriptionProxyEnvironment("claude", resolve)).toEqual({
      HTTPS_PROXY: "http://proxy.test:8080", NO_PROXY: "localhost,127.0.0.1,::1",
    });
    expect(resolve).toHaveBeenCalledWith("https://api.anthropic.com/");
  });

  it("lists the hosts that resolve to direct and sets nothing when all do", async () => {
    expect(await subscriptionProxyEnvironment("codex", async (url) => url.includes("auth.") ? [{ kind: "direct" }] : [PROXY]))
      .toEqual({ HTTPS_PROXY: "http://proxy.test:8080", NO_PROXY: "localhost,127.0.0.1,::1,auth.openai.com" });
    expect(await subscriptionProxyEnvironment("codex", async () => [{ kind: "direct" }])).toEqual({});
  });

  it("refuses a proxy with a password without repeating it", async () => {
    const pending = subscriptionProxyEnvironment("claude", async () => [{ ...PROXY, auth: { username: "someone", password: "s3cret" } }]);

    await expect(pending).rejects.toMatchObject({ code: "subscription-proxy-unusable" });
    await expect(pending).rejects.not.toThrow(/someone|s3cret/u);
  });

  it("refuses different proxies for one subscription and a proxy kind Ave cannot use", async () => {
    await expect(subscriptionProxyEnvironment("claude", async (url) => [{ ...PROXY, port: url.includes("api.") ? 1 : 2 }]))
      .rejects.toMatchObject({ code: "subscription-proxy-unusable" });
    const transport = createProviderTransport({ env: () => ({}), resolveProxy: async () => "SOCKS5 127.0.0.1:1080" });
    await expect(subscriptionProxyEnvironment("claude", transport.resolveProviderRoutes))
      .rejects.toMatchObject({ code: "subscription-proxy-unusable" });
    await transport.close();
  });
});
