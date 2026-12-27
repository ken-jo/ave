import { PROXY_USER, passwordProxy, proxySettingFake, recordingTarget } from "../../__tests__/support/password-proxy.js";
import { clearRejectedProxyCredentials } from "../../permissions/upstream-proxy.js";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isPermanentProxyFailure, classifyProviderError } from "../../engine/llm/error-classifier.js";
import { createProvider } from "../../engine/llm/provider-factory.js";
import { noRetirementEvidence } from "../../engine/llm/model-wire-gate.js";
import { t } from "../../i18n/index.js";
import { createProviderTransport, type ProviderTransport, type ProviderTransportOptions } from "../provider-transport.js";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function listen(server: http.Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }));
  return (server.address() as AddressInfo).port;
}

/** A proxy that records what it is asked for. Plain requests are answered by the proxy itself; tunnels get `connectStatus`. */
async function recordingProxy(connectStatus = 502) {
  const connects: string[] = [];
  const forwards: string[] = [];
  const credentials: Array<string | undefined> = [];
  const server = http.createServer((request, response) => {
    forwards.push(request.url ?? "");
    credentials.push(request.headers["proxy-authorization"]);
    response.end("via proxy");
  });
  server.on("connect", (request, socket) => {
    connects.push(request.url ?? "");
    credentials.push(request.headers["proxy-authorization"]);
    socket.end(`HTTP/1.1 ${connectStatus} Refused\r\n\r\n`);
  });
  return { port: await listen(server), connects, forwards, credentials };
}

async function closedPort(): Promise<number> {
  const server = http.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

function transport(options: ProviderTransportOptions = {}): ProviderTransport {
  const created = createProviderTransport({ env: () => ({}), ...options });
  cleanups.push(() => created.close());
  return created;
}

async function failureOf(pending: Promise<unknown>): Promise<string> {
  const error = await pending.then(() => undefined, (reason: unknown) => reason);
  if (!(error instanceof Error)) return String(error);
  return error.cause instanceof Error ? error.cause.message : error.message;
}

describe("provider transport", () => {
  it("sends a built-in vendor's request through the proxy the computer is set to", async () => {
    const proxy = await recordingProxy();
    const { providerFetch } = transport({ resolveProxy: async () => `PROXY 127.0.0.1:${proxy.port}` });
    const provider = createProvider({
      vendor: "openai", apiKey: "fixture-key", model: "gpt-5.4-mini", getRetiredModelId: noRetirementEvidence, fetch: providerFetch("vendor"),
    });

    const events = [];
    for await (const event of provider.streamTurn({ model: "gpt-5.4-mini", systemPrompt: "", messages: [{ role: "user", content: "hi" }], tools: [] })) {
      events.push(event);
    }

    expect(proxy.connects).toContain("api.openai.com:443");
    expect(events.at(-1)).toMatchObject({ type: "error" });
  });

  it("reports a dead proxy and never sends the request directly", async () => {
    const hits = vi.fn();
    const target = await listen(http.createServer((_request, response) => { hits(); response.end("direct"); }));
    const { providerFetch } = transport({ resolveProxy: async () => `PROXY 127.0.0.1:${await closedPort()}` });

    const message = await failureOf(providerFetch("vendor")(`http://127.0.0.1:${target}/`, { method: "POST", body: "{}" }));

    expect(message).toMatch(/^the configured proxy http:\/\/127\.0\.0\.1:\d+ could not be reached \(ECONNREFUSED\)$/u);
    expect(classifyProviderError(message)).toMatchObject({ category: "network", userMessage: t("be_errorClassifier.proxyUnreachable") });
    expect(hits).not.toHaveBeenCalled();
  });

  it("asks the computer again after a failure, so a corrected proxy is used at once", async () => {
    const proxy = await recordingProxy();
    const dead = await closedPort();
    const answers = [`PROXY 127.0.0.1:${dead}`, `PROXY 127.0.0.1:${proxy.port}`];
    const resolveProxy = vi.fn(async () => answers.shift() ?? "DIRECT");
    const { providerFetch } = transport({ resolveProxy });

    await failureOf(providerFetch("vendor")("http://model.test/"));
    const response = await providerFetch("vendor")("http://model.test/");
    await providerFetch("vendor")("http://model.test/");

    expect(await response.text()).toBe("via proxy");
    expect(resolveProxy).toHaveBeenCalledTimes(2);
  });

  it("uses the next proxy of a PAC answer when the first does not accept connections", async () => {
    const proxy = await recordingProxy();
    const dead = await closedPort();
    const { providerFetch } = transport({ resolveProxy: async () => `PROXY 127.0.0.1:${dead}; PROXY 127.0.0.1:${proxy.port}` });

    const response = await providerFetch("vendor")("http://model.test/v1", { method: "POST", body: "{}" });

    expect(await response.text()).toBe("via proxy");
    expect(proxy.forwards).toEqual(["http://model.test/v1"]);
  });

  it("prefers the proxy variables over the computer's proxy and honours NO_PROXY", async () => {
    const proxy = await recordingProxy();
    const resolveProxy = vi.fn(async () => "DIRECT");
    const target = await listen(http.createServer((_request, response) => { response.end("direct"); }));
    const { providerFetch } = transport({ resolveProxy, env: () => ({ HTTP_PROXY: `http://127.0.0.1:${proxy.port}`, NO_PROXY: "skipped.test" }) });

    expect(await (await providerFetch("vendor")("http://model.test/")).text()).toBe("via proxy");
    expect(await failureOf(providerFetch("vendor")("http://skipped.test/"))).toContain("ENOTFOUND");
    expect(await (await providerFetch("vendor")(`http://127.0.0.1:${target}/`)).text()).toBe("direct");
    expect(proxy.forwards).toEqual(["http://model.test/"]);
    expect(resolveProxy).not.toHaveBeenCalled();
  });

  it("sends a password from the variable to the proxy only and never repeats it", async () => {
    const proxy = await recordingProxy(407);
    const env = () => ({ HTTPS_PROXY: `http://someone:s3cret@127.0.0.1:${proxy.port}` });

    const message = await failureOf(transport({ env }).providerFetch("vendor")("https://model.test/"));

    expect(proxy.credentials).toEqual([`Basic ${Buffer.from("someone:s3cret").toString("base64")}`]);
    expect(message).toContain("did not accept the user name or password");
    expect(message).not.toMatch(/someone|s3cret/u);
    expect(classifyProviderError(message).userMessage).toBe(t("be_errorClassifier.proxyPasswordRejected"));
  });

  it("asks a proxy that needs a password once per model call", async () => {
    const proxy = await recordingProxy(407);
    const { providerFetch } = transport({ resolveProxy: async () => `PROXY 127.0.0.1:${proxy.port}` });
    const provider = createProvider({
      vendor: "openai", apiKey: "fixture-key", model: "gpt-5.4-mini", getRetiredModelId: noRetirementEvidence, fetch: providerFetch("vendor"),
    });

    const events = [];
    for await (const event of provider.streamTurn({ model: "gpt-5.4-mini", systemPrompt: "", messages: [{ role: "user", content: "hi" }], tools: [] })) {
      events.push(event);
    }

    expect(proxy.connects).toEqual(["api.openai.com:443"]);
    expect(events.at(-1)).toMatchObject({ type: "error", error: expect.stringContaining("asks for a password") });
  });

  it("names the missing password for a plain http target too", async () => {
    const proxy = await listen(http.createServer((_request, response) => response.writeHead(407).end()));
    const { providerFetch } = transport({ resolveProxy: async () => `PROXY 127.0.0.1:${proxy}` });

    const message = await failureOf(providerFetch("configured")("http://model.test/"));

    expect(classifyProviderError(message).userMessage).toBe(t("be_errorClassifier.proxyPassword"));
  });

  it("ignores ALL_PROXY and follows the computer's settings", async () => {
    const resolveProxy = vi.fn(async () => "DIRECT");
    const { resolveProviderRoutes } = transport({ env: () => ({ ALL_PROXY: "socks5://127.0.0.1:1", all_proxy: "http://other.test:1" }), resolveProxy });

    expect(await resolveProviderRoutes("https://model.test/")).toMatchObject([{ kind: "direct" }]);
    expect(resolveProxy).toHaveBeenCalledOnce();
  });

  it("asks the computer again after a direct connection failed", async () => {
    const resolveProxy = vi.fn(async () => "DIRECT");
    const { providerFetch } = transport({ resolveProxy });
    const url = `http://127.0.0.1:${await closedPort()}/`;

    await failureOf(providerFetch("vendor")(url));
    await failureOf(providerFetch("vendor")(url));

    expect(resolveProxy).toHaveBeenCalledTimes(2);
  });

  it("refuses a proxy kind it cannot use instead of going direct", async () => {
    const { providerFetch } = transport({ resolveProxy: async () => "SOCKS5 127.0.0.1:1080" });

    const message = await failureOf(providerFetch("vendor")("https://model.test/"));

    expect(classifyProviderError(message).userMessage).toBe(t("be_errorClassifier.proxyUnusable"));
  });

  it("answers more parallel streams to one local server than a browser would open", async () => {
    const port = await listen(http.createServer((_request, response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write("data: open\n\n");
    }));
    const { providerFetch } = transport({ resolveProxy: async () => "DIRECT" });

    const responses = await Promise.all(Array.from({ length: 20 }, () =>
      providerFetch("configured")(`http://127.0.0.1:${port}/`, { method: "POST", body: "{}" })));

    expect(responses.map((response) => response.status)).toEqual(Array(20).fill(200));
  });

  it("follows a redirect for a vendor's own service and refuses one from a configured server", async () => {
    const port = await listen(http.createServer((request, response) => {
      if (request.url === "/moved") response.end("moved");
      else response.writeHead(307, { location: "/moved" }).end();
    }));
    const { providerFetch } = transport({ resolveProxy: async () => "DIRECT" });

    expect(await (await providerFetch("vendor")(`http://127.0.0.1:${port}/`)).text()).toBe("moved");
    await expect(providerFetch("configured")(`http://127.0.0.1:${port}/`)).rejects.toThrow();
  });

  it("adds the certificates the computer trusts only for a configured server", async () => {
    const port = await listen(http.createServer((_request, response) => { response.end("ok"); }));
    const configuredEndpointCa = vi.fn(() => []);
    const { providerFetch } = transport({ resolveProxy: async () => "DIRECT", configuredEndpointCa });

    await providerFetch("vendor")(`http://127.0.0.1:${port}/`);
    expect(configuredEndpointCa).not.toHaveBeenCalled();
    await providerFetch("configured")(`http://127.0.0.1:${port}/`);
    expect(configuredEndpointCa).toHaveBeenCalled();
  });
});

describe("the proxy setting in the provider transport", () => {
  afterEach(() => { clearRejectedProxyCredentials(); });

  async function fixture(password?: string) {
    const target = await recordingTarget();
    const proxy = await passwordProxy(target.port);
    cleanups.push(target.close, proxy.close);
    const setting = proxySettingFake(proxy.port, password);
    const created = transport({ proxySetting: () => setting, resolveProxy: async () => "DIRECT" });
    setting.onChanged("upstreamProxy", created.invalidateRoutes);
    return { target, proxy, setting, send: () => created.providerFetch("vendor")("http://model.test/v1") };
  }

  it("signs in to the entered proxy, whatever the computer is set to", async () => {
    const { target, proxy, send } = await fixture();
    expect(await (await send()).text()).toBe("target");
    expect(proxy.asked).toEqual([{ url: "http://model.test/v1", carried: "right" }]);
    expect(target).toMatchObject({ direct: [], proxied: ["GET /v1"] });
  });

  it("sends a refused password once, says what is wrong, and goes on after a correction", async () => {
    const { target, proxy, setting, send } = await fixture("wrong-one");
    for (const _attempt of [1, 2, 3]) {
      const message = await failureOf(send());
      expect(message).toContain("did not accept the user name or password");
      expect(message).not.toMatch(/someone|wrong-one/u);
      expect(isPermanentProxyFailure(message)).toBe(true);
      expect(classifyProviderError(message).userMessage).toBe(t("be_errorClassifier.proxyPasswordRejected"));
    }
    expect(proxy.asked).toEqual([{ url: "http://model.test/v1", carried: "wrong" }]);
    setting.state.password = PROXY_USER.password;
    setting.changed();
    expect((await send()).status).toBe(200);
    expect(target.direct).toEqual([]);
  });

  it("does not hold back a password when a request without one was refused", async () => {
    const { proxy, setting, send } = await fixture();
    setting.state.password = null;
    expect(await failureOf(send())).toContain("asks for a password that Ave does not have");
    setting.state.password = PROXY_USER.password;
    setting.changed();
    expect((await send()).status).toBe(200);
    expect(proxy.asked.map(({ carried }) => carried)).toEqual(["none", "right"]);
  });

  it("follows a change without a restart, and leaves the exceptions out", async () => {
    const { target, proxy, setting, send } = await fixture();
    await send();
    setting.state.setting.bypass = "model.test";
    setting.changed();
    // `model.test` does not exist: only a direct attempt fails this way.
    expect(await failureOf(send())).not.toContain("proxy");
    expect(proxy.asked).toHaveLength(1);
    expect(target.direct).toEqual([]);
  });
});
