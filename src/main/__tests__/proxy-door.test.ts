import { execFile } from "node:child_process";
import http from "node:http";
import net, { createServer } from "node:net";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PROXY_USER, passwordProxy, proxySettingFake, recordingTarget, silentProxy } from "../../__tests__/support/password-proxy.js";
import { openEgressRelay, startEgressRelayService, stopEgressRelayService } from "../../permissions/egress-relay/relay.js";
import { clearRejectedProxyCredentials } from "../../permissions/upstream-proxy.js";
import { scrubDiagnosticSecrets, scrubShortError } from "../../shared/dlp.js";
import { createProviderTransport } from "../provider-transport.js";
import { closeProxyDoor, configureProxyDoor, dropProxyDoorConnections, proxyDoorEnvironment, proxyDoorUrl } from "../proxy-door.js";
import { subscriptionProxyEnvironment } from "../subscription-proxy.js";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  await closeProxyDoor();
  configureProxyDoor({ inUse: () => false, routes: async () => [] });
  clearRejectedProxyCredentials();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function fixture(password?: string, refusesAfterMs = 0, port?: number) {
  const target = await recordingTarget();
  const proxy = await passwordProxy(target.port, PROXY_USER, refusesAfterMs);
  const setting = proxySettingFake(port ?? proxy.port, password);
  const transport = createProviderTransport({ env: () => ({}), proxySetting: () => setting, resolveProxy: async () => "DIRECT" });
  setting.onChanged("upstreamProxy", transport.invalidateRoutes);
  cleanups.push(target.close, proxy.close, () => transport.close());
  configureProxyDoor({ inUse: () => setting.get().mode === "manual", routes: transport.resolveProviderRoutes });
  const url = new URL(await proxyDoorUrl() ?? "");
  return { target, proxy, setting, url };
}

/** What a program gets: the door's status, or a socket through it. */
function connect(url: URL, address: string, token = decodeURIComponent(url.password)) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; socket: net.Socket }>((resolve, reject) => {
    const request = http.request({
      host: url.hostname, port: url.port, method: "CONNECT", path: address, agent: false,
      headers: token ? { "proxy-authorization": `Basic ${Buffer.from(`ave:${token}`).toString("base64")}` } : {},
    });
    request.once("connect", ({ statusCode = 0, headers }, socket: net.Socket) => {
      socket.on("error", () => undefined);
      cleanups.push(() => socket.destroy());
      resolve({ status: statusCode, headers, socket });
    });
    request.once("error", reject);
    request.end();
  });
}

function run(command: string, args: string[], env: Record<string, string>) {
  return new Promise<string>((resolve) => {
    execFile(command, args, { env: { PATH: process.env.PATH ?? "", HOME: tmpdir(), GIT_TERMINAL_PROMPT: "0", ...env }, timeout: 20_000 }, (_error, stdout, stderr) => resolve(`${stdout}${stderr}`));
  });
}

describe("the proxy door for programs Ave starts", () => {
  it("signs in for the program, which gets a token and never the password", async () => {
    const { target, proxy, url } = await fixture();
    const { status, socket } = await connect(url, "service.test:443");
    expect(status).toBe(200);
    socket.write("GET /tunnel HTTP/1.1\r\nHost: service.test\r\nVia: 1.1 test\r\nConnection: close\r\n\r\n");
    await vi.waitFor(() => expect(target.proxied).toEqual(["GET /tunnel"]));
    expect(proxy.asked).toEqual([{ url: "service.test:443", carried: "right" }]);
    const environment = JSON.stringify(await proxyDoorEnvironment());
    expect(environment).not.toMatch(new RegExp(`${PROXY_USER.username}|${PROXY_USER.password}`, "u"));
    // Nothing a program prints carries the token into a log.
    for (const scrub of [scrubShortError, scrubDiagnosticSecrets]) expect(scrub(`could not connect to ${url.href}`)).not.toContain(url.password);
  });

  it("lets nobody in without the token, in the form git needs to answer", async () => {
    const { proxy, url } = await fixture();
    for (const token of ["", "wrong"]) {
      const { status, headers } = await connect(url, "service.test:443", token);
      expect(status).toBe(407);
      expect(headers).toMatchObject({ connection: "close", "proxy-authenticate": 'Basic realm="ave"' });
    }
    expect(proxy.asked).toEqual([]);
  });

  it.each(["127.0.0.1:80", "localhost:80", "a.localhost:80", "[::1]:80", "[::ffff:127.0.0.1]:80", "2130706433:80", "127.1:80"])("does not connect to this computer: %s", async (address) => {
    const { proxy, url } = await fixture();
    expect((await connect(url, address)).status).toBeGreaterThanOrEqual(400);
    expect(proxy.asked).toEqual([]);
  });

  it("passes plain http on, without the token", async () => {
    const { target, proxy, url } = await fixture();
    const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
      const request = http.request({ host: url.hostname, port: url.port, method: "POST", path: "http://service.test/form", agent: false,
        headers: { host: "service.test", "proxy-authorization": `Basic ${Buffer.from(`ave:${url.password}`).toString("base64")}` } }, resolve);
      request.once("error", reject);
      request.end("body");
    });
    response.resume();
    expect(response.statusCode).toBe(200);
    expect(proxy.asked).toEqual([{ url: "http://service.test/form", carried: "right" }]);
    expect(target).toMatchObject({ direct: [], proxied: ["POST /form"] });
  });

  it("sends a refused password once, however often programs ask", async () => {
    const { proxy, url } = await fixture("wrong-one");
    for (const _attempt of [1, 2, 3]) expect((await connect(url, "service.test:443")).status).toBe(502);
    expect(proxy.asked).toEqual([{ url: "service.test:443", carried: "wrong" }]);
  });

  /** Twenty programs at once at a proxy that answers after a moment. */
  async function burst(password?: string) {
    const { proxy, url } = await fixture(password, 100);
    const answers = await Promise.all(Array.from({ length: 20 }, async () => (await connect(url, "service.test:443")).status));
    return { answers: new Set(answers), sent: proxy.asked.map(({ carried }) => carried) };
  }

  it("sends a wrong password once when many programs connect at the same moment", async () => {
    expect(await burst("wrong-one")).toEqual({ answers: new Set([502]), sent: ["wrong"] });
  });

  it("lets everybody through after the first acceptance", async () => {
    const { answers, sent } = await burst();
    expect(answers).toEqual(new Set([200]));
    expect(sent).toHaveLength(20);
  });

  it("does not let programs that are gone hold up the next one", async () => {
    const { sockets, answer, close, port } = await silentProxy();
    cleanups.push(close);
    const { url } = await fixture(undefined, 0, port);
    const token = Buffer.from(`ave:${url.password}`).toString("base64");
    const programs = [1, 2, 3, 4, 5].map(() => {
      const socket = net.connect(Number(url.port), "127.0.0.1");
      socket.write(`CONNECT service.test:443 HTTP/1.1\r\nProxy-Authorization: Basic ${token}\r\n\r\n`);
      return socket;
    });
    await vi.waitFor(() => expect(sockets.size).toBe(1));
    // The other four have arrived at the door as well.
    await new Promise((resolve) => { setTimeout(resolve, 100); });
    for (const program of programs) program.destroy();
    answer();
    const start = Date.now();
    expect((await connect(url, "service.test:443")).status).toBe(200);
    expect(Date.now() - start).toBeLessThan(2_000);
  }, 90_000);

  it("lets the next one try when the first gets no answer", async () => {
    const { proxy, setting, url } = await fixture();
    const reset = createServer((socket) => socket.destroy());
    cleanups.push(() => new Promise((resolve) => { reset.close(resolve); }));
    await new Promise<void>((resolve) => { reset.listen(0, "127.0.0.1", resolve); });
    const working = setting.state.setting.manualUrl;
    setting.state.setting.manualUrl = `http://127.0.0.1:${(reset.address() as net.AddressInfo).port}`;
    setting.changed();
    expect((await Promise.all([1, 2, 3].map(() => connect(url, "service.test:443")))).map(({ status }) => status)).toEqual([502, 502, 502]);
    setting.state.setting.manualUrl = working;
    setting.changed();
    expect((await connect(url, "service.test:443")).status).toBe(200);
    expect(proxy.asked).toHaveLength(1);
  });

  it("does not go round a proxy that is gone", async () => {
    const { target, proxy, url } = await fixture();
    await proxy.close();
    expect((await connect(url, "service.test:443")).status).toBe(502);
    expect([...target.direct, ...target.proxied]).toEqual([]);
  });

  it("ends open connections on a change and serves running programs by the new setting", async () => {
    const { proxy, setting, url } = await fixture();
    const { socket } = await connect(url, "service.test:443");
    const closed = new Promise((resolve) => { socket.once("close", resolve); });
    socket.resume();
    setting.state.setting.mode = "system";
    setting.changed();
    dropProxyDoorConnections();
    await closed;
    // New programs keep what the computer says; a running one still has the door, which now goes direct.
    expect(await proxyDoorEnvironment()).toBeUndefined();
    expect((await connect(url, "service.test:443")).status).toBe(502);
    expect(proxy.asked).toHaveLength(1);
  });

  it("gives the subscription programs the door instead of an error about the password", async () => {
    const { url } = await fixture();
    const environment = await subscriptionProxyEnvironment("claude", async () => { throw new Error("not asked"); });
    expect(environment).toMatchObject({ HTTPS_PROXY: url.href.replace(/\/$/u, ""), NO_PROXY: "localhost,127.0.0.1,::1" });
  });

  it("is no way out of the sandbox: its relay asks for this computer, and without the token the door answers nobody", async () => {
    const { proxy, url } = await fixture();
    const allowed: string[] = [];
    let approve = false;
    startEgressRelayService({ ask: async ({ host, port }) => { allowed.push(`${host}:${port}`); return approve; } });
    const relay = await openEgressRelay("proxy-door-sandboxed-command");
    cleanups.push(stopEgressRelayService);
    const attempt = () => new Promise<string>((resolve, reject) => {
      const socket = net.connect(relay.port, "127.0.0.1", () => {
        socket.write(`CONNECT 127.0.0.1:${url.port} HTTP/1.1\r\nProxy-Authorization: ${relay.proxyAuthorization}\r\n\r\n`);
      });
      cleanups.push(() => socket.destroy());
      let answer = "";
      socket.on("data", (chunk) => {
        answer += chunk.toString("latin1");
        if (answer.endsWith("200 Connection Established\r\n\r\n")) socket.write("CONNECT service.test:443 HTTP/1.1\r\n\r\n");
      });
      socket.once("end", () => resolve(answer));
      socket.once("error", reject);
    });
    expect(await attempt()).toContain("403");
    approve = true;
    expect(await attempt()).toContain("407 Proxy Authentication Required");
    expect(new Set(allowed)).toEqual(new Set([`127.0.0.1:${url.port}`]));
    expect(proxy.asked).toEqual([]);
  });

  it.each([
    ["git with the proxy in its environment configuration", "git", ["ls-remote", "http://service.test/r.git"], (door: string) => ({ GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.proxy", GIT_CONFIG_VALUE_0: door })],
    ["Node with the variables", process.execPath, ["-e", "fetch('http://service.test/n').then((r) => r.text()).then(console.log, console.error)"], (door: string) => ({ ELECTRON_RUN_AS_NODE: "1", NODE_USE_ENV_PROXY: "1", HTTPS_PROXY: door, HTTP_PROXY: door })],
  ])("works for a real program: %s", async (_name, command, args, env) => {
    // `service.test` does not exist, so nothing but the door leads there.
    const { proxy, url } = await fixture();
    const output = await run(command, args, env(url.href));
    expect(proxy.asked.length, output).toBeGreaterThan(0);
    expect(new Set(proxy.asked.map(({ carried }) => carried))).toEqual(new Set(["right"]));
    expect(output).not.toContain(url.password);
  });
});
