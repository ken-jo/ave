/** The phone connection put together as the app does it, with real listeners on this computer and made-up accounts. */
import { mkdirSync, writeFileSync } from "node:fs";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { join } from "node:path";
import { afterEach, assert, describe, expect, it, vi } from "vitest";
import { setupCommittedAveHome } from "../../__tests__/support/committed-ave-home.js";
import { SLOW_DISK_TIMEOUTS, writesEnded } from "../../__tests__/support/feature-writes.js";
import { reserveTailnetFixturePort } from "../../__tests__/support/tailnet-fixture-port.js";
import type { SecretEncryption } from "../../data/secret-document-store.js";
import { createPlatformConversationTimeline } from "../../engine/conversation-platform-protocol.js";
import type { ConversationCommandPort } from ".././conversation-command-port.js";
import type { ConversationSurfaceRuntime } from "../../engine/conversation-surface-runtime.js";
import { createSharedConversationProjectionStore } from "../../engine/shared-conversation-projection.js";
import { sha256Hex } from "../../lib/hex-digest-equal.js";
import { aveHome } from "../../shared/ave-home.js";
import type { TailnetObserverConfigView } from "../../shared/tailnet-observer-config.js";
import { createOwnComputers, type OwnComputers } from "../own-computers.js";
import { openFeatureNamespace } from "../storage/feature-namespace.js";
import { createTailnetObserverConfigService } from "../tailnet-observer-config-service.js";
import { createTailnetPairedSharingRuntime } from "../tailnet-paired-sharing-runtime.js";
import { createTailnetSharing } from "../tailnet-sharing-host.js";
import {
  maybeStartTailnetObserverServer, resetTailnetObserverServerForTests, stopTailnetObserverServer, type TailnetObserverConfigFile,
} from "../tailnet-surface-server.js";

vi.mock("../storage/feature-namespace.js", async (importOriginal) => {
  const { countWrites } = await import("../../__tests__/support/feature-writes.js");
  return countWrites(await importOriginal());
});
vi.setConfig(SLOW_DISK_TIMEOUTS);
vi.mock("../app-quit.js", () => ({ registerShutdownHook: () => undefined }));
vi.mock("../own-computer-list.js", () => ({ readOwnComputers: async () => ({
  self: { nodeId: "n0", name: "desk", online: true, origin: "https://desk.example.ts.net" },
  others: [{ nodeId: "n1", name: "laptop", online: true, origin: "https://laptop.example.ts.net" }],
}) }));
vi.mock("../own-computer-client.js", () => ({ requestOwnComputer: async () => null, sendToOwnComputer: async () => null, postToTunnel: async () => null }));

const OWNER = "owner@example.test";
const CONVERSATION = "conversation-1";
const ORIGIN = "https://desk.example.ts.net";
const KEY = Buffer.alloc(32, 7).toString("base64url");
const encryption: SecretEncryption = {
  isAsyncEncryptionAvailable: async () => true,
  getSelectedStorageBackend: () => "unknown",
  encryptStringAsync: async (value) => Buffer.from(value),
  decryptStringAsync: async (value) => ({ shouldReEncrypt: false, result: value.toString() }),
};
const ready = async () => ({
  state: "ready" as const, cliPath: "tailscale", login: OWNER, dnsName: "desk.example.ts.net", tailnetName: null,
  serveConfigured: false, serveTargetPort: null, privateServePort: null, detail: null,
});

const cleanups: Array<() => unknown> = [];
setupCommittedAveHome("tailnet-sharing-host-");
afterEach(async () => {
  await stopTailnetObserverServer();
  resetTailnetObserverServerForTests();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  await writesEnded();
});

const disk = { isLocked: false };
function createRuntime() {
  const namespace = openFeatureNamespace("tailnet-sharing", undefined, { role: "authority" });
  return createTailnetPairedSharingRuntime({
    encryption, getOwnerLogin: () => OWNER, getCurrentConversationId: () => CONVERSATION,
    storeOptions: { namespace: { ...namespace, dir: namespace.dir, writeJson: (...args) => disk.isLocked ? Promise.reject(new Error("locked")) : namespace.writeJson(...args) } },
  });
}

const freePort = async () => {
  const { port, release } = await reserveTailnetFixturePort();
  await release();
  return port;
};

async function app() {
  let own: OwnComputers | undefined;
  const sharing = createTailnetSharing({
    createRuntime, getCurrentConversationId: () => CONVERSATION, pairingsEnded: () => undefined,
    handOver: async (authorizer) => await own?.followSharing(authorizer),
  });
  /** The windows that show other computers, for each time the connection came on. */
  const windows: Array<Set<string>> = [];
  own = await createOwnComputers({
    encryption, jobRunner: () => undefined, keepConversation: async () => undefined,
    environments: {
      answer: async (_req, res, { path }) => { if (path === "events") res.writeHead(200).write("open"); else res.writeHead(200).end("page"); },
      use: () => null, subscribe: () => undefined,
    },
    createViews: () => {
      const shown = new Set<string>();
      windows.push(shown);
      return {
        open: async (id) => { shown.add(id); return { ok: true }; },
        keep: (ids) => { for (const id of shown) if (!ids.includes(id)) shown.delete(id); },
      };
    },
  });
  const computers = own;
  const projection = createSharedConversationProjectionStore(createPlatformConversationTimeline());
  cleanups.push(() => { computers.close(); projection.stop(); });

  let file: TailnetObserverConfigFile | null = null;
  const readConfigFile = async () => file;
  const messages: string[] = [];
  const commands = {
    execute: () => undefined,
    submit: (_actor: unknown, { payload, publicTurn }: { payload: { input: string }; publicTurn: { turnId: string } }) => {
      messages.push(payload.input);
      const requestId = publicTurn.turnId;
      return {
        requestId,
        admission: Promise.resolve({ requestId, status: "accepted" }),
        completion: Promise.resolve({ text: "done", toolCalls: [], route: "default", stopReason: "end_turn" }),
      };
    },
  } as unknown as ConversationCommandPort;
  await maybeStartTailnetObserverServer({
    encryption, conversationSurfaceRuntime: { sharedProjection: projection } as unknown as ConversationSurfaceRuntime,
    getCurrentConversationId: () => CONVERSATION, isConversationBusy: () => false, conversationCommandPort: commands, env: {},
    connections: () => ({
      tailnetPairedSharingRuntime: sharing.runtime(), ownComputers: computers.receiver,
      ownComputerJobs: computers.answerJobs, remoteEnvironment: computers.remoteEnvironment,
    }),
    dependencies: { readConfigFile, probeEnvironment: ready },
  });
  const settings = createTailnetObserverConfigService({
    sharing, env: {}, readConfigFile, writeConfigFile: async (next) => { file = next; }, probeEnvironment: ready, readOwnDeviceAdmission: async () => false,
  });
  const on: TailnetObserverConfigView = {
    enabled: true, authorization: { kind: "tailnet-identity" }, port: await freePort(),
    controllerEnabled: true, pairedSharingEnabled: true, webEnabled: true, webOrigin: "",
  };
  await expect(settings.apply(on)).resolves.toMatchObject({ outcome: "applied" });
  return { sharing, settings, on, messages, computers, windows };
}

/** What the two switches send: the whole connection, or the paired devices alone while the listener stays. */
const OFF: Array<[string, Partial<TailnetObserverConfigView>]> = [
  ["the connection", { enabled: false }],
  ["the paired devices", { pairedSharingEnabled: false, controllerEnabled: false, webEnabled: false }],
];

/** As the private proxy passes it on. Null: nothing listens there. */
function ask(port: number, path: string, headers: Record<string, string> = {}, body?: unknown) {
  return new Promise<{ status: number; res: IncomingMessage; text: () => Promise<string> } | null>((resolve, reject) => {
    const sent = httpRequest({
      port, host: "127.0.0.1", path, method: body === undefined ? "GET" : "POST", agent: false,
      headers: { "tailscale-user-login": OWNER, ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
    }, (res) => {
      let text = "";
      const ended = new Promise<string>((done) => { res.setEncoding("utf8").on("data", (part) => { text += part; }).on("error", () => undefined).on("close", () => done(text)); });
      resolve({ status: res.statusCode ?? 0, res, text: () => ended });
    });
    sent.on("error", (err: NodeJS.ErrnoException) => err.code === "ECONNREFUSED" ? resolve(null) : reject(err)).end(body === undefined ? undefined : JSON.stringify(body));
  });
}
const navigation = { "sec-fetch-site": "none", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" };
const fromPage = { "sec-fetch-site": "same-origin", "sec-fetch-mode": "cors", "sec-fetch-dest": "empty" };
const cookieOf = (res: IncomingMessage) => res.headers["set-cookie"]?.[0]?.split(";")[0] ?? "";

async function pairPhone({ sharing }: Awaited<ReturnType<typeof app>>) {
  const [runtime, owner] = [sharing.runtime(), sharing.owner()];
  assert(runtime && owner);
  const { code } = await runtime.store.createInvitation();
  const actorId = runtime.authorizer.actorIdFor(OWNER);
  assert(actorId);
  await runtime.store.claimInvitation(code, actorId);
  const pairing = runtime.store.currentPairing(actorId);
  assert(pairing);
  await expect(owner.activatePairing(pairing.id)).resolves.toBe(true);
  await expect(owner.createCurrentConversationShare(pairing.id, "control")).resolves.toBe(true);
  return pairing.id;
}

describe("switching the phone connection off and on in one run", () => {
  it.each(OFF)("closes the open stream of a phone and refuses its next message when %s ends", async (_name, off) => {
    const host = await app();
    const { port } = host.on;
    await pairPhone(host);
    const page = await ask(port, "/tailnet/v2/web", navigation);
    assert(page);
    const csrf = /"csrfToken":"([\w-]{43})"/.exec(await page.text())?.[1];
    assert(csrf);
    const session = { ...fromPage, cookie: cookieOf(page.res), origin: ORIGIN, referer: `${ORIGIN}/tailnet/v2/web`, "x-ave-tailnet-csrf": csrf };
    const snapshot = await ask(port, "/tailnet/v2/web/snapshot", session);
    const { scope } = (JSON.parse(await snapshot?.text() ?? "") as { snapshot: { scope: string } }).snapshot;
    const send = (id: string, input: string) => ask(port, "/tailnet/v2/web/commands", session, { id, type: "conversation.send", input, scope });
    expect((await send("phone-message-0001", "before"))?.status).toBe(202);
    const stream = await ask(port, `/tailnet/v2/web/events?scope=${encodeURIComponent(scope)}`, session);
    expect(stream?.status).toBe(200);

    await host.settings.apply({ ...host.on, ...off });

    expect(await stream?.text()).toContain("event: reauthorize-required");
    expect((await send("phone-message-0002", "after"))?.status ?? "closed").toBe(off.enabled === false ? "closed" : 404);
    expect(host.messages).toEqual(["before"]);

    // The shared conversation is open again, but not for the page that was open before.
    await host.settings.apply(host.on);
    expect((await send("phone-message-0003", "old page"))?.status).toBe(401);
    expect(await (await ask(port, "/tailnet/v2/web", navigation))?.text()).toContain("\"canControl\":true");
    expect(host.messages).toEqual(["before"]);
  });

  it.each(OFF)("ends a paired computer's open connection when %s ends, and lets it connect anew afterwards", async (_name, off) => {
    const before = await createRuntime();
    const actorId = before.authorizer.actorIdFor(OWNER);
    const folder = join(aveHome(), "tailnet-sharing");
    mkdirSync(folder, { recursive: true });
    const at = Date.now();
    const computer = crypto.randomUUID();
    writeFileSync(join(folder, "own-computers.json"), JSON.stringify({ version: 1, outgoing: [], incoming: [
      { id: computer, nodeId: "n1", name: "laptop", actorId, keyDigest: sha256Hex(KEY), pairedAt: at, lastUsedAt: at, environment: true },
    ] }));
    const host = await app();
    await host.computers.views?.open("other");
    const peer = (port: number, path: string) => ask(port, `/tailnet/v4/peers/${path}`, { authorization: `Bearer ${KEY}` }, {});
    const ticket = async (port: number) => {
      const opened = await peer(port, "open");
      expect(opened?.status).toBe(200);
      return (JSON.parse(await opened?.text() ?? "") as { ticket: string }).ticket;
    };
    const enter = (port: number, value: string) => ask(port, `/environment/enter?ticket=${value}`, navigation);
    const { port } = host.on;
    const entered = await enter(port, await ticket(port));
    assert(entered);
    const cookie = cookieOf(entered.res);
    const live = await ask(port, "/environment/events", { ...fromPage, cookie });
    expect(live?.status).toBe(200);

    await host.settings.apply({ ...host.on, ...off });

    expect(await live?.text()).toBe("open");
    expect(host.windows.map((shown) => shown.size)).toEqual([0]);
    expect((await peer(port, "self"))?.status ?? "closed").toBe(off.enabled === false ? "closed" : 404);
    expect((await ask(port, "/environment/", { ...navigation, cookie }))?.status ?? "closed").toBe(off.enabled === false ? "closed" : 404);

    // At another port, so that a listener left over from before would still answer at the first one.
    const next = await freePort();
    await host.settings.apply({ ...host.on, port: next });
    expect(await ask(port, "/")).toBeNull();
    expect((await peer(next, "self"))?.status).toBe(200);
    expect((await ask(next, "/environment/", { ...navigation, cookie }))?.status).toBe(401);
    const again = await enter(next, await ticket(next));
    assert(again);
    expect((await ask(next, "/environment/", { ...navigation, cookie: cookieOf(again.res) }))?.status).toBe(200);

    // A pairing that ends now concerns the new run alone.
    for (const shown of host.windows) shown.add("other");
    await expect(host.computers.cut(computer)).resolves.toBe(true);
    expect(host.windows.map((shown) => shown.size)).toEqual([1, 0]);
    expect((await peer(next, "self"))?.status).toBe(401);
  });

  it("keeps a removed phone out over off and on when the removal could not be saved", async () => {
    const host = await app();
    const pairingId = await pairPhone(host);
    const canControl = async () => (await (await ask(host.on.port, "/tailnet/v2/web", navigation))?.text())?.includes("\"canControl\":true");
    expect(await canControl()).toBe(true);
    disk.isLocked = true;
    cleanups.push(() => { disk.isLocked = false; });
    await expect(host.sharing.owner()?.revokePairing(pairingId)).rejects.toThrow("ended-not-saved");
    await host.settings.apply({ ...host.on, enabled: false });
    expect(host.sharing.runtime()).toBeNull();
    await host.settings.apply(host.on);
    expect(host.sharing.runtime()).not.toBeNull();
    expect(await canControl()).toBe(false);
    expect((await host.sharing.owner()?.snapshot())?.pairings).toEqual([]);
  });
});

it("says that the service did not start, and starts at the next press", async () => {
  const makes = [() => Promise.reject(new Error("no key")), createRuntime];
  const sharing = createTailnetSharing({
    createRuntime: () => makes.shift()?.() ?? Promise.reject(new Error("made twice")),
    getCurrentConversationId: () => CONVERSATION, pairingsEnded: () => undefined, handOver: async () => undefined,
  });
  await expect(sharing.start()).rejects.toThrow("tailnet-paired-sharing-runtime-unavailable");
  expect([sharing.failed(), sharing.runtime(), sharing.owner()]).toEqual([true, null, null]);

  await expect(sharing.start()).resolves.toBe(true);
  await expect(sharing.start()).resolves.toBe(false);
  expect(sharing.failed()).toBe(false);
  const heard = vi.fn();
  sharing.subscribe(heard);
  const first = sharing.runtime();
  await sharing.end();
  heard.mockClear();
  await first?.store.createInvitation();
  expect(heard).not.toHaveBeenCalled();
  await expect(sharing.start()).resolves.toBe(true);
  heard.mockClear();
  await first?.store.createInvitation();
  expect(heard).toHaveBeenCalledOnce();
  await sharing.end();
});
