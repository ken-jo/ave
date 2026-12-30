import { mkdirSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { connect } from "node:net";
import { join } from "node:path";
import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vitest";
import { setupCommittedAveHome } from "../../__tests__/support/committed-ave-home.js";
import { NO_REMOTE_ENVIRONMENTS } from "../../__tests__/support/no-remote-environments.js";
import { fakeNgrok } from "../../__tests__/support/fake-ngrok.js";
import { processIsRunning } from "../../__tests__/support/process-is-running.js";
import type { SecretStore } from "../../lib/protected-secret-store.js";
import { addAllowedDirectoryPersist, beginWorkspaceRootRemovalPersist, removeAllowedDirectoryPersist } from "../../permissions/permission-settings-store.js";
import { aveHome } from "../../shared/ave-home.js";
import { _startNgrokTunnelForTest, stopNgrokTunnel } from "../ngrok-tunnel.js";
import { OWN_COMPUTER_UNUSED_LIMIT_MS } from "../own-computer-receiver.js";
import { createOwnComputerTunnel, type OwnComputerTunnelHost } from "../own-computer-tunnel.js";
import { TUNNEL_MESSAGE_MAX_BYTES } from "../own-computer-tunnel-messages.js";
import { WORK_NOT_PERMITTED, type PeerAnswer } from "../own-computer-way.js";
import { createOwnComputers } from "../own-computers.js";

/** Host name to loopback port: what a tunnel service does, without its TLS. */
const { routes, requests } = vi.hoisted(() => ({
  routes: new Map<string, number>(),
  requests: [] as Array<{ readonly path: string; readonly headers: Record<string, unknown>; body: Buffer }>,
}));
vi.mock("node:https", async () => {
  const { Agent, request } = await import("node:http");
  return {
    Agent,
    request(url: string, options: import("node:http").RequestOptions, callback: (res: import("node:http").IncomingMessage) => void) {
      const { hostname, pathname } = new URL(url);
      const sent: (typeof requests)[number] = { path: pathname, headers: { ...options.headers as Record<string, unknown> }, body: Buffer.alloc(0) };
      requests.push(sent);
      const req = request(`http://127.0.0.1:${routes.get(hostname) ?? 1}${pathname}`, options, callback);
      const end = req.end.bind(req) as (body: Buffer) => typeof req;
      return Object.assign(req, { end: (body: Buffer) => { sent.body = body; return end(body); } });
    },
  };
});

const { log } = vi.hoisted(() => ({ log: [] as unknown[] }));
vi.mock("../../lib/logger.js", () => {
  const record = (...entry: unknown[]) => { log.push(entry); };
  return { createLogger: () => ({ info: record, warn: record, error: record, debug: record }) };
});

const { hooks } = vi.hoisted(() => ({ hooks: [] as Array<() => void> }));
vi.mock("../app-quit.js", () => ({ registerShutdownHook: (_name: string, stop: () => void) => { hooks.push(stop); } }));

vi.mock("../own-computer-list.js", () => ({ readOwnComputers: async () => null }));

const FOLDERS = [{ id: "f1", name: "shop-api", path: "/work/shop-api" }, { id: "f2", name: "reports", path: "/work/reports" }];
const cleanups: Array<() => unknown> = [];

beforeEach(() => { log.length = 0; requests.length = 0; hooks.length = 0; });
afterEach(async () => {
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  routes.clear();
});

function instance(name: string, start?: OwnComputerTunnelHost["start"]) {
  const hostname = `${name}.example.test`;
  const clock = { offset: 0 };
  const saved = new Map<string, string>();
  const disk = { isFull: false };
  const secrets: SecretStore = {
    read: (key) => saved.get(key) ?? null,
    async write(key, value, validate, committed) {
      validate?.();
      if (disk.isFull) throw new Error("disk full");
      saved.set(key, value);
      committed?.();
    },
  };
  const stop = vi.fn(async () => { routes.delete(hostname); });
  const ends: Array<() => void> = [];
  const changed = vi.fn();
  const projects = vi.fn(() => FOLDERS);
  const tunnel = createOwnComputerTunnel({
    secrets: async () => secrets, folders: projects, changed, now: () => Date.now() + clock.offset,
    host: {
      computerName: name, isInstalled: () => true,
      start: start ?? (async ({ port }) => {
        routes.set(hostname, port);
        return { publicBaseUrl: `https://${hostname}`, stopped: new Promise<void>((resolve) => { ends.push(resolve); }) };
      }),
      stop,
    },
  });
  cleanups.push(() => tunnel.close());
  return { ...tunnel, hostname, stop, changed, projects, clock, disk, die: () => ends.at(-1)?.() };
}

async function connected() {
  const office = instance("office");
  const laptop = instance("laptop");
  await expect(office.open(1)).resolves.toBeNull();
  expect(office.newKey(["f2"])).toBe(true);
  const { key } = office.state();
  assert(key);
  await expect(laptop.connect(key.line)).resolves.toBe("paired");
  const [there] = laptop.state().outgoing;
  assert(there);
  return { office, laptop, there, line: key.line };
}

// Windows can allocate an ephemeral loopback port on fetch's forbidden list. Probe the listener directly.
function post(host: string | number, path: string, body: Buffer = Buffer.alloc(0), method = "POST") {
  const port = typeof host === "number" ? host : routes.get(host);
  assert(port);
  return new Promise<{ status: number; text: string }>((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, method, path, agent: false }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => { text += chunk; });
      res.on("error", reject);
      res.on("end", () => resolve({ status: res.statusCode ?? 0, text }));
    });
    req.on("error", reject);
    req.end(method === "POST" ? body : undefined);
  });
}

describe("two computers and a tunnel between them", () => {
  it("pairs, hands a request over and brings the answer back", async () => {
    const { office, laptop, there } = await connected();
    office.way.receive(async (peer, request) => ({ status: 200, body: { from: peer.name, folders: peer.folders.map(({ id }) => id), request } }));
    const request = { method: "POST" as const, path: "/a2a/f2", body: { messageId: "m1" } };
    await expect(laptop.way.send(there.id, request)).resolves.toEqual({ status: 200, body: { from: "laptop", folders: ["f2"], request } });
    expect(office.way.address()).toBe("https://office.example.test");
    expect(laptop.way.address()).toBeNull();
    expect(laptop.state().outgoing).toEqual([{ id: there.id, name: "office", state: "connected", isOld: false }]);
    expect(office.state()).toMatchObject({ state: "open", key: null, incoming: [{ id: there.id, name: "laptop", folders: ["reports"], isNew: true }] });
    expect(await office.noticed(there.id)).toBe(true);
    expect(office.state().incoming[0]?.isNew).toBe(false);
    expect(requests.every(({ headers }) => headers["ngrok-skip-browser-warning"] === "1")).toBe(true);
  });

  it("does not take an answer of long ago for one of now, and says when a new one came", async () => {
    const { laptop, there } = await connected();
    const outgoing = () => laptop.state().outgoing[0];
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 2 * 60_000);
    expect(outgoing()).toMatchObject({ state: "connected", isOld: true });
    laptop.changed.mockClear();
    await laptop.way.send(there.id, { method: "GET", path: "/a2a/f2" });
    expect(outgoing()).toMatchObject({ state: "connected", isOld: false });
    expect(laptop.changed).toHaveBeenCalled();
  });

  it("answers 404 while nobody receives, nothing while closed, and refuses once cut off", async () => {
    const { office, laptop, there } = await connected();
    const ask = () => laptop.way.send(there.id, { method: "GET", path: "/a2a/f2" });
    await expect(ask()).resolves.toMatchObject({ status: 404 });
    await office.close();
    await expect(ask()).resolves.toBeNull();
    expect(laptop.state().outgoing[0]?.state).toBe("offline");
    await office.open(1);
    await expect(ask()).resolves.toMatchObject({ status: 404 });
    expect(await office.cut(there.id)).toBe(true);
    await expect(ask()).resolves.toBeNull();
    expect(laptop.state().outgoing[0]?.state).toBe("refused");
  });

  it("never writes the one-time key to the log or sends it", async () => {
    const { office, laptop, line } = await connected();
    await expect(laptop.connect(line)).resolves.toBe("refused");
    office.newKey(["f1"]);
    const [key = ""] = line.split(" ");
    const written = JSON.stringify([log, requests.map(({ path, headers, body }) => [path, headers, body.toString("latin1")])]);
    expect(written).not.toContain(key);
    expect(written).not.toContain(key.replaceAll("-", ""));
    expect(log.length).toBeGreaterThan(0);
  });

  it.each(["header", "page"])("hears from the %s of the tunnel service that nothing is open at the address", async (where) => {
    const { office, laptop, there } = await connected();
    await office.close();
    const service = createServer((_req, res) => {
      res.writeHead(404, { "content-type": "text/html", ...(where === "header" ? { "ngrok-error-code": "ERR_NGROK_3200" } : {}) });
      res.end(where === "page" ? "<p>The endpoint is offline. ERR_NGROK_3200</p>" : "");
    });
    await new Promise<void>((resolve) => { service.listen(0, "127.0.0.1", resolve); });
    cleanups.push(() => new Promise((resolve) => { service.close(resolve); }));
    const at = service.address();
    assert(typeof at === "object" && at);
    routes.set(office.hostname, at.port);
    await expect(laptop.way.send(there.id, { method: "GET", path: "/a2a/f2" })).resolves.toBeNull();
    expect(laptop.state().outgoing).toMatchObject([{ id: there.id, state: "gone" }]);
  });

  it("takes a page of the tunnel service for no answer", async () => {
    const { office, laptop, there } = await connected();
    await office.close();
    const page = createServer((_req, res) => { res.writeHead(401, { "content-type": "text/html" }).end("<html></html>"); });
    await new Promise<void>((resolve) => { page.listen(0, "127.0.0.1", resolve); });
    cleanups.push(() => new Promise((resolve) => { page.close(resolve); }));
    const address = page.address();
    assert(address && typeof address === "object");
    routes.set(office.hostname, address.port);
    await expect(laptop.way.send(there.id, { method: "GET", path: "/a2a/f2" })).resolves.toBeNull();
  });
});

describe("what a stranger reaches through the tunnel", () => {
  it("is three addresses that refuse without a reason", async () => {
    const { office } = await connected();
    for (const [path, method] of [["/", "GET"], ["/ave/tunnel/v1/pair", "GET"], ["/ave/tunnel/v1/", "POST"], ["/ave/tunnel/v1/toString", "POST"], ["/tailnet/v4/peers/self", "POST"]] as const) {
      expect((await post(office.hostname, path, undefined, method)).status, path).toBe(404);
    }
    for (const action of ["pair", "session", "message"]) {
      for (const size of [0, 24, 96, 500]) {
        const response = await post(office.hostname, `/ave/tunnel/v1/${action}`, Buffer.alloc(size, 1));
        expect([response.status, response.text], `${action} ${size}`).toEqual([401, ""]);
      }
    }
  });

  it("hears nothing about a failure inside, only the same refusal", async () => {
    const { office } = await connected();
    // An expired pairing whose removal cannot be saved.
    office.clock.offset = OWN_COMPUTER_UNUSED_LIMIT_MS;
    office.disk.isFull = true;
    for (const { path, body } of requests.filter((request) => /session|message/.test(request.path))) {
      const response = await post(office.hostname, path, body);
      expect([response.status, response.text], path).toEqual([401, ""]);
    }
    expect(JSON.stringify(log)).toContain("a request through the tunnel failed");
  });

  it("writes nothing to the log by breaking off a request", async () => {
    const { office } = await connected();
    log.length = 0;
    for (let n = 0; n < 5; n++) {
      await new Promise<void>((resolve) => {
        const socket = connect(routes.get(office.hostname) ?? 1, "127.0.0.1", () => {
          socket.write("POST /ave/tunnel/v1/message HTTP/1.1\r\nHost: a\r\nContent-Length: 90\r\n\r\nabc", () => { setTimeout(() => socket.destroy(), 20); });
        });
        socket.on("close", () => resolve());
      });
    }
    expect((await post(office.hostname, "/ave/tunnel/v1/message")).status).toBe(401);
    expect(log).toEqual([]);
  });

  it("stops reading a body that is larger than any message", async () => {
    const { office } = await connected();
    const status = await new Promise<number>((resolve, reject) => {
      const req = httpRequest(`http://127.0.0.1:${routes.get(office.hostname)}/ave/tunnel/v1/message`, { method: "POST" }, (res) => {
        resolve(res.statusCode ?? 0);
        req.destroy();
      });
      req.on("error", reject);
      // The body never ends.
      req.write(Buffer.alloc(TUNNEL_MESSAGE_MAX_BYTES + 1));
    });
    expect(status).toBe(413);
  });
});

describe("a permission that ends while a request runs", () => {
  type Sides = Awaited<ReturnType<typeof connected>>;
  it.each<[string, PeerAnswer | null, (sides: Sides) => unknown]>([
    ["cut off", WORK_NOT_PERMITTED, ({ office, there }) => office.cut(there.id)],
    ["folder withdrawn", WORK_NOT_PERMITTED, async ({ office, laptop }) => {
      office.newKey(["f1"]);
      const { key } = office.state();
      assert(key);
      await laptop.connect(key.line);
    }],
    ["project removed", WORK_NOT_PERMITTED, ({ office }) => {
      office.projects.mockReturnValue(FOLDERS.slice(0, 1));
      office.changed();
    }],
    ["project list unreadable", WORK_NOT_PERMITTED, ({ office }) => {
      office.projects.mockImplementation(() => { throw new Error("settings unreadable"); });
      office.changed();
    }],
    ["left by the other computer", null, ({ laptop, there }) => laptop.cut(there.id)],
    ["closed", null, ({ office }) => office.close()],
    ["time over", null, ({ office }) => { office.clock.offset = 60 * 60_000; vi.advanceTimersByTime(10_000); }],
    ["tunnel died", null, ({ office }) => office.die()],
    ["app quits", null, () => { for (const hook of hooks) hook(); }],
  ])("is announced once it has ended: %s", async (_name, heard, endIt) => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const sides = await connected();
    const { office, laptop, there } = sides;
    let finish: () => void = () => undefined;
    const finished = new Promise<void>((resolve) => { finish = resolve; });
    let isCurrent = () => false;
    office.way.receive(async (peer) => {
      ({ isCurrent } = peer);
      await finished;
      return { status: 200, body: "too late" };
    });
    const asked = laptop.way.send(there.id, { method: "GET", path: "/a2a/f2" });
    await vi.waitFor(() => expect(isCurrent()).toBe(true));
    const seen: boolean[] = [];
    const live = () => office.peer(there.id)?.folders.some(({ id }) => id === "f2") ?? false;
    expect(live()).toBe(true);
    office.changed.mockImplementation(() => { if (isCurrent() === live()) seen.push(live()); });
    await endIt(sides);
    await vi.waitFor(() => expect(seen).toContain(false));
    finish();
    await expect(asked).resolves.toEqual(heard);
  });
});

describe("the projects a tunnel can release", () => {
  setupCommittedAveHome("own-computer-tunnel-");

  it.each([
    ["removed", (path: string) => removeAllowedDirectoryPersist(path)],
    ["removed with a clean-up to come", (path: string) => beginWorkspaceRootRemovalPersist(path, "test")],
  ])("are announced when one is %s, and it is no longer among them", async (_name, remove) => {
    const project = join(aveHome(), "shop-api");
    mkdirSync(project, { recursive: true });
    const [path] = await addAllowedDirectoryPersist(project);
    assert(path);
    const { tunnel, subscribe } = await createOwnComputers({
      authorizer: { subscribe: () => () => undefined } as unknown as Parameters<typeof createOwnComputers>[0]["authorizer"],
      ...NO_REMOTE_ENVIRONMENTS,
      encryption: {
        isAsyncEncryptionAvailable: async () => true,
        getSelectedStorageBackend: () => "unknown",
        encryptStringAsync: async (value) => Buffer.from(value),
        decryptStringAsync: async (value) => ({ shouldReEncrypt: false, result: value.toString() }),
      },
      jobRunner: () => undefined, keepConversation: async () => undefined,
      tunnelHost: { isInstalled: () => true, computerName: "office", start: () => Promise.reject(new Error("not started")), stop: async () => undefined },
    });
    const names = () => tunnel?.state().folders.map(({ name }) => name);
    expect(names()).toEqual(["shop-api"]);
    const seen: unknown[] = [];
    subscribe(() => { seen.push(names()); });
    await remove(path);
    expect(seen).toEqual([[]]);
  });
});

describe("the time the way is open", () => {
  it("ends by the clock, and with it the tunnel, the key and every session, but not the pairing", async () => {
    const { office } = await connected();
    office.newKey(["f1"]);
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    await office.close();
    await office.open(1);
    office.newKey(["f1"]);
    vi.advanceTimersByTime(20_000);
    expect(office.state().state).toBe("open");
    office.clock.offset = 60 * 60_000;
    vi.advanceTimersByTime(10_000);
    await vi.waitFor(() => expect(office.state().state).toBe("closed"));
    expect(office.state()).toMatchObject({ state: "closed", until: null, key: null, incoming: [{ name: "laptop" }] });
    expect(office.stop).toHaveBeenCalledTimes(2);
  });

  it("ends when the tunnel ends by itself", async () => {
    const { office } = await connected();
    office.die();
    await vi.waitFor(() => expect(office.state().state).toBe("closed"));
    expect(office.newKey(["f1"])).toBe(false);
  });

  it("has no end when the person chose none, and requests keep arriving for days", async () => {
    const { office, laptop, there } = await connected();
    await office.close();
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    await expect(office.open("until-stopped")).resolves.toBeNull();
    for (let day = 1; day <= 40; day++) {
      office.clock.offset = laptop.clock.offset = day * 24 * 60 * 60_000;
      vi.advanceTimersByTime(20_000);
      await expect(laptop.way.send(there.id, { method: "GET", path: "/a2a/f2" }), `day ${day}`).resolves.toMatchObject({ status: 404 });
    }
    expect(office.state()).toMatchObject({ state: "open", until: null });
  });

  it("is one of the choices, and one at a time", async () => {
    const office = instance("office");
    for (const hours of [0, 2, 1_000, "1", null]) await expect(office.open(hours)).resolves.toEqual({ code: "not-allowed" });
    const first = office.open(8);
    await expect(office.open(8)).resolves.toEqual({ code: "not-allowed" });
    await expect(first).resolves.toBeNull();
  });

  it("says why it did not open and which feature holds the tunnel", async () => {
    const busy = instance("busy", async () => { throw Object.assign(new Error("busy"), { code: "in-use", usedBy: "artifact-share" }); });
    await expect(busy.open(1)).resolves.toEqual({ code: "in-use", usedBy: "artifact-share" });
    const wrong = instance("wrong", async () => ({ publicBaseUrl: "http://wrong.example.test", stopped: new Promise(() => undefined) }));
    await expect(wrong.open(1)).resolves.toEqual({ code: "start-failed" });
    expect(wrong.state().state).toBe("closed");
  });

  it("keeps the port of a failed start until the tunnel it left is gone, and refuses everybody there", async () => {
    let port = 0;
    const office = instance("office", async (options) => {
      ({ port } = options);
      throw Object.assign(new Error("not signed in"), { code: "not-signed-in" });
    });
    office.stop.mockRejectedValueOnce(new Error("still running"));
    await expect(office.open(1)).resolves.toEqual({ code: "not-signed-in" });
    expect(office.state()).toMatchObject({ state: "close-failed", until: null });
    await expect(office.open(1)).resolves.toEqual({ code: "not-allowed" });
    const ask = () => post(port, "/ave/tunnel/v1/session");
    expect((await ask()).status).toBe(404);
    await office.close();
    expect(office.state().state).toBe("closed");
    await expect(ask()).rejects.toThrow();
    await expect(office.open(1)).resolves.toEqual({ code: "not-signed-in" });
    expect(office.state().state).toBe("closed");
  });

  it("stops a tunnel that comes up after the person closed", async () => {
    const finish: Array<() => void> = [];
    const late = instance("late", () => new Promise((resolve) => {
      finish.push(() => resolve({ publicBaseUrl: "https://late.example.test", stopped: new Promise(() => undefined) }));
    }));
    const opening = late.open(1);
    expect(late.state().state).toBe("opening");
    await vi.waitFor(() => expect(finish).toHaveLength(1));
    const closing = Promise.all([late.close(), late.close()]);
    finish[0]?.();
    await closing;
    await expect(opening).resolves.toEqual({ code: "start-failed" });
    // Once to end the start, and once more for what came up after that.
    expect(late.stop).toHaveBeenCalledTimes(2);
    expect(late.state().state).toBe("closed");
  });

  it("asks for no tunnel when the person gives up before that", async () => {
    const start = vi.fn<OwnComputerTunnelHost["start"]>(() => new Promise(() => undefined));
    const early = instance("early", start);
    const opening = early.open(1);
    await early.close();
    await opening;
    expect(start).not.toHaveBeenCalled();
    expect(early.state()).toMatchObject({ state: "closed", failure: null });
  });

  it("ends a start that never answers at once, and ngrok is free for the next opening and for a share", async () => {
    const silent = await fakeNgrok({ opens: false, startTimeoutMs: 60_000 });
    const answering = await fakeNgrok();
    let program = silent.program;
    const office = instance("office", ({ port }) => _startNgrokTunnelForTest(program, { port, feature: "worker-link" }));
    office.stop.mockImplementation(() => stopNgrokTunnel("worker-link"));
    const opening = office.open(1);
    const { pid } = await vi.waitFor(() => silent.seen(), 15_000);
    const from = performance.now();
    await office.close();
    expect(performance.now() - from).toBeLessThan(5_000);
    expect(office.state()).toMatchObject({ state: "closed", failure: null });
    await opening;
    expect(processIsRunning(pid)).toBe(false);
    program = answering.program;
    await expect(office.open(1)).resolves.toBeNull();
    await office.close();
    const share = await _startNgrokTunnelForTest(answering.program, { port: 41_234, feature: "artifact-share" });
    await share.stop();
  });

  it("ends when the app quits", async () => {
    const { office } = await connected();
    for (const hook of hooks) hook();
    await vi.waitFor(() => expect(office.state().state).toBe("closed"));
    expect(office.stop).toHaveBeenCalledOnce();
  });

  it("is not called closed while the tunnel still runs, and keeps the port but refuses everybody", async () => {
    const { office, laptop, there } = await connected();
    office.newKey(["f1"]);
    office.stop.mockRejectedValueOnce(new Error("still running"));
    await office.close();
    expect(office.state()).toMatchObject({ state: "close-failed", key: null });
    expect(office.newKey(["f1"])).toBe(false);
    expect(office.way.address()).toBeNull();
    await expect(office.open(1)).resolves.toEqual({ code: "not-allowed" });
    expect((await post(office.hostname, "/ave/tunnel/v1/session")).status).toBe(404);
    await expect(laptop.way.send(there.id, { method: "GET", path: "/a2a/f2" })).resolves.toBeNull();
    await office.close();
    expect(office.state().state).toBe("closed");
    await expect(office.open(1)).resolves.toBeNull();
  });
});
