import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { PROXY_USER, passwordProxy, recordingTarget } from "../../__tests__/support/password-proxy.js";
import { checkProxy, proxyCheckTarget } from "../proxy-check.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

const at = (port: number) => ({ scheme: "http" as const, host: "127.0.0.1", port });

describe("proxy check", () => {
  it("asks for one tunnel per check and sends nothing to the target", async () => {
    const target = await recordingTarget();
    const proxy = await passwordProxy(target.port);
    cleanups.push(target.close, proxy.close);
    expect(await checkProxy(at(proxy.port), PROXY_USER, "model.test:443")).toBe("ok");
    expect(await checkProxy(at(proxy.port), { ...PROXY_USER, password: "no" }, "model.test:443")).toBe("password-rejected");
    expect(await checkProxy(at(proxy.port), undefined, "model.test:443")).toBe("password-needed");
    expect(proxy.asked).toEqual(["right", "wrong", "none"].map((carried) => ({ url: "model.test:443", carried })));
    expect([...target.direct, ...target.proxied]).toEqual([]);
  });

  it("tells a proxy that refuses the address from one that is not there", async () => {
    const server = http.createServer();
    server.on("connect", (_request, socket) => socket.end("HTTP/1.1 403 Forbidden\r\n\r\n"));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    expect(await checkProxy(at(port), undefined, "model.test:443")).toBe("blocked");
    await new Promise<void>((resolve) => server.close(() => resolve()));
    expect(await checkProxy(at(port), undefined, "model.test:443")).toBe("unreachable");
  });

  it("tests the chosen model's server, or a public one when the model is on this computer", () => {
    expect(proxyCheckTarget({ provider: "claude", vendors: {} })).toBe("api.anthropic.com:443");
    expect(proxyCheckTarget({ provider: "openai", vendors: { openai: { model: "m", enableThinking: false, thinkingBudgetTokens: 0, baseUrl: "https://models.test:8443/v1" } } })).toBe("models.test:8443");
    for (const baseUrl of ["http://localhost:11434", "https://localhost/v1", "https://127.0.0.1/v1", "https://[::1]/v1", "http://models.test/v1"]) {
      expect(proxyCheckTarget({ provider: "openai", vendors: { openai: { model: "m", enableThinking: false, thinkingBudgetTokens: 0, baseUrl } } }), baseUrl).toBe("example.com:443");
    }
  });
});
