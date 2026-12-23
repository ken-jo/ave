import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { Agent, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, assert, describe, expect, it, vi } from "vitest";
import { reserveTailnetFixturePort } from "../../__tests__/support/tailnet-fixture-port.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { startTailnetSurfaceServer } from "../../api/tailnet-surface-server.js";
import { createSharedConversationProjectionStore } from "../../engine/shared-conversation-projection.js";
import { createPlatformConversationTimeline } from "../../engine/conversation-platform-protocol.js";
import type { SecretStore } from "../../lib/protected-secret-store.js";
import { sha256Hex } from "../../lib/hex-digest-equal.js";
import { agreePairing, newPairingKeyPair, newPairingNonce, pairingCommitment } from "../own-computer-keys.js";
import { ownComputersFromStatus } from "../own-computer-list.js";
import { createOwnComputerReceiver, OWN_COMPUTER_UNUSED_LIMIT_MS } from "../own-computer-receiver.js";
import { openOwnComputerRecords } from "../own-computer-records.js";
import { createOwnComputerSender, type SendToOwnComputer } from "../own-computer-sender.js";
import { openFeatureNamespace } from "../storage/feature-namespace.js";
import { createTailnetPairedSharingRuntime } from "../tailnet-paired-sharing-runtime.js";

const OWNER = "owner@example.test";
const PROJECTS = ["/work/shop-api", "/work/reports"];
const cleanups: Array<() => unknown> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

type Host = Awaited<ReturnType<ReturnType<typeof tailnet>["host"]>>;

/** A pretend Tailscale: the computers of one account, and a proxy that adds the caller's login, as Serve does. */
function tailnet() {
  const ports = new Map<string, number>();
  const nodes = new Map<string, Record<string, unknown>>();
  const clock = { offset: 0 };
  const now = () => Date.now() + clock.offset;
  const originOf = (name: string) => `https://${name}.example.ts.net`;
  const call = async (name: string, path: string, body: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(`http://127.0.0.1:${ports.get(originOf(name))}${path}`, {
      method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json", "tailscale-user-login": OWNER, ...headers },
    });
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };
  const proxy: SendToOwnComputer = async (origin, path, body, key) => {
    const [name = ""] = new URL(origin).hostname.split(".");
    if (!ports.has(origin)) return null;
    return call(name, `/tailnet/v4/peers/${path}`, body, key === undefined ? {} : { authorization: `Bearer ${key}` }).catch(() => null);
  };
  const statusFor = (nodeId: string) => ({
    BackendState: "Running", Self: nodes.get(nodeId), User: { 1: { LoginName: OWNER } },
    Peer: Object.fromEntries([...nodes].filter(([id]) => id !== nodeId)),
  });
  return {
    clock, call, proxy, originOf, statusFor, nodes, ports,
    async host(name: string, { route = proxy }: { route?: SendToOwnComputer } = {}) {
      const root = mkdtempSync(join(tmpdir(), "ave-own-computer-"));
      cleanups.push(() => cleanupTmpDir(root));
      const nodeId = `n${name}CNTRL`;
      nodes.set(nodeId, { ID: nodeId, UserID: 1, DNSName: `${name}.example.ts.net.`, OS: "macOS", Online: true });
      const saved = new Map<string, string>();
      const secrets: SecretStore = { read: (key) => saved.get(key) ?? null, write: (key, value) => { saved.set(key, value); } };
      const namespace = openFeatureNamespace("tailnet-sharing", root, { role: "authority" });
      const account = { login: OWNER };
      const runtime = await createTailnetPairedSharingRuntime({
        getOwnerLogin: () => account.login, getCurrentConversationId: () => "private-conversation", secretStore: secrets,
        storeOptions: { namespace }, encryption: {} as never,
      });
      const records = await openOwnComputerRecords(namespace);
      const computers = async () => ownComputersFromStatus(statusFor(nodeId));
      const receiver = createOwnComputerReceiver({
        records, computers, now, folderPaths: () => PROJECTS,
        ownerActorId: () => { const login = runtime.authorizer.currentOwnerLogin(); return login === null ? null : runtime.authorizer.actorIdFor(login); },
      });
      const sender = createOwnComputerSender({ records, computers, secrets, send: route, now, wait: () => new Promise((done) => setTimeout(done, 5)) });
      const timeline = createSharedConversationProjectionStore(createPlatformConversationTimeline());
      const reservation = await reserveTailnetFixturePort();
      await reservation.release();
      const server = await startTailnetSurfaceServer({
        port: reservation.port, authorization: { kind: "tailnet-identity" }, projectionStore: timeline,
        getCurrentConversationId: () => "private-conversation", isConversationBusy: () => false,
        probeOwnerIdentity: runtime.authorizer.probeOwnerIdentity, ownerIdentityError: runtime.authorizer.ownerIdentityError,
        pairedSharing: runtime.authorizer, ownComputers: receiver,
      });
      ports.set(originOf(name), server.port);
      cleanups.push(async () => { sender.cancel(); await server.close(); timeline.stop(); await records.change({}).catch(() => undefined); });
      return {
        nodeId, name, records, receiver, sender, saved, account, runtime, namespace, port: server.port,
        reopen: () => openOwnComputerRecords(namespace),
        key: () => Object.values(JSON.parse(saved.get("own-computer-keys-v1") ?? "{}") as Record<string, string>)[0] ?? "",
      };
    },
  };
}

const folderIds = (host: Host, ...names: string[]) => host.receiver.releasableFolders().filter(({ name }) => names.includes(name)).map(({ id }) => id);

/** Until both screens show digits. */
async function bothScreens(laptop: Host, office: Host) {
  const done = laptop.sender.start(office.nodeId);
  await vi.waitFor(() => {
    expect(laptop.sender.pairing()?.digits).toMatch(/^\d{6}$/);
    expect(office.receiver.waiting()).not.toBeNull();
  });
  const waiting = office.receiver.waiting();
  assert(waiting);
  return { done, waiting, shown: laptop.sender.pairing()?.digits };
}

async function paired() {
  const net = tailnet();
  const laptop = await net.host("laptop");
  const office = await net.host("office");
  const { done, waiting } = await bothScreens(laptop, office);
  await expect(office.receiver.allow(waiting.id, folderIds(office, "reports"))).resolves.toBe(true);
  await done;
  const ask = (key = laptop.key(), path = "/tailnet/v4/peers/self", headers = {}) => net.call("office", path, {}, { authorization: `Bearer ${key}`, ...headers });
  return { net, laptop, office, ask };
}

describe("pairing two of the person's computers", () => {
  it("shows the same digits on both, releases only the folders chosen there, and keeps the key only on the asking side", async () => {
    const net = tailnet();
    const laptop = await net.host("laptop");
    const office = await net.host("office");
    const { done, waiting, shown } = await bothScreens(laptop, office);
    expect(waiting).toMatchObject({ name: "laptop", digits: shown });

    // Nothing is released by itself, and a folder that is no project of this computer is refused.
    await expect(office.receiver.allow(waiting.id, [])).resolves.toBe(false);
    await expect(office.receiver.allow(waiting.id, ["0".repeat(24)])).resolves.toBe(false);
    await expect(office.receiver.allow(crypto.randomUUID(), folderIds(office, "reports"))).resolves.toBe(false);
    expect(office.records.current().incoming).toEqual([]);

    await expect(office.receiver.allow(waiting.id, folderIds(office, "reports"))).resolves.toBe(true);
    await done;
    expect(laptop.sender.pairing()).toBeNull();
    const [outgoing] = laptop.records.current().outgoing;
    assert(outgoing);
    expect(outgoing).toMatchObject({ nodeId: office.nodeId, name: "office" });
    expect(laptop.sender.state(outgoing.id)).toBe("connected");

    const key = laptop.key();
    const [incoming] = (await office.reopen()).current().incoming;
    expect(incoming).toMatchObject({ id: outgoing.id, name: "laptop", folders: ["/work/reports"], keyDigest: sha256Hex(key) });
    const files = [office, laptop].flatMap(({ namespace }) => readdirSync(namespace.dir).map((name) => readFileSync(join(namespace.dir, name), "utf8")));
    expect(files.join("")).not.toContain(key);
    await expect(net.call("office", "/tailnet/v4/peers/self", {}, { authorization: `Bearer ${key}` })).resolves.toEqual({
      status: 200, body: { ok: true, folders: [{ id: folderIds(office, "reports")[0], name: "reports" }] },
    });
    // The other direction is a pairing of its own.
    expect(laptop.records.current().incoming).toEqual([]);
  });

  it("shows different digits when a third computer answers in the other one's place with its own keys", async () => {
    const net = tailnet();
    const office = await net.host("office");
    const middle = { toOffice: newPairingKeyPair(), toLaptop: newPairingKeyPair(), nonce: newPairingNonce() };
    let officeId: unknown;
    const laptop = await net.host("laptop", { route: async (origin, path, body, key) => {
      const sent = body as Record<string, string>;
      if (path === "request") {
        const passed = await net.proxy(origin, "request", { ...sent, publicKey: middle.toOffice.publicKey });
        officeId = passed?.body.id;
        const facts = { askingKey: sent.publicKey ?? "", receivingKey: middle.toLaptop.publicKey };
        return { status: 200, body: { ok: true, id: officeId, publicKey: middle.toLaptop.publicKey, commitment: pairingCommitment(facts, middle.nonce) } };
      }
      if (path === "confirm") {
        await net.proxy(origin, "confirm", sent);
        return { status: 200, body: { ok: true, nonce: middle.nonce } };
      }
      return net.proxy(origin, path, body, key);
    } });
    const { waiting, shown } = await bothScreens(laptop, office);
    expect(waiting.digits).not.toBe(shown);
  });

  it("shows different digits when a third computer only passes everything on", async () => {
    const net = tailnet();
    const office = await net.host("office");
    const relay = await net.host("attic");
    const laptop = await net.host("laptop", { route: (_origin, path, body, key) => net.proxy(net.originOf("office"), path, body, key) });
    const done = laptop.sender.start(relay.nodeId);
    await vi.waitFor(() => {
      expect(laptop.sender.pairing()?.digits).toMatch(/^\d{6}$/);
      expect(office.receiver.waiting()).not.toBeNull();
    });
    expect(office.receiver.waiting()?.digits).not.toBe(laptop.sender.pairing()?.digits);
    laptop.sender.cancel();
    await done;
  });

  it("stops when the other side changes the random value it had committed to", async () => {
    const net = tailnet();
    const office = await net.host("office");
    const laptop = await net.host("laptop", { route: async (origin, path, body, key) => {
      const answer = await net.proxy(origin, path, body, key);
      return path === "confirm" && answer ? { ...answer, body: { ...answer.body, nonce: newPairingNonce() } } : answer;
    } });
    await laptop.sender.start(office.nodeId);
    expect(laptop.sender.pairing()).toMatchObject({ digits: null, failure: "not-ready" });
    await vi.waitFor(() => expect(office.receiver.waiting()).toBeNull());
  });

  it("derives one key on both sides and refuses a public key without a shared secret", () => {
    const [asking, receiving] = [newPairingKeyPair(), newPairingKeyPair()];
    const facts = { askingKey: asking.publicKey, receivingKey: receiving.publicKey, askingNodeId: "a", receivingNodeId: "b" };
    const nonces = { asking: newPairingNonce(), receiving: newPairingNonce() };
    const mine = agreePairing(asking, receiving.publicKey, facts, nonces);
    expect(agreePairing(receiving, asking.publicKey, facts, nonces)).toEqual(mine);
    expect(agreePairing(asking, receiving.publicKey, { ...facts, receivingNodeId: "c" }, nonces)).not.toEqual(mine);
    expect(() => agreePairing(asking, Buffer.alloc(32).toString("base64url"), facts, nonces)).toThrow();
  });

  it("tells the asking side about a refusal, a cancelled request and one nobody answered", async () => {
    const net = tailnet();
    const laptop = await net.host("laptop");
    const office = await net.host("office");
    const first = await bothScreens(laptop, office);
    expect(office.receiver.decline(first.waiting.id)).toBe(true);
    await first.done;
    expect(laptop.sender.pairing()).toMatchObject({ name: "office", digits: null, failure: "declined" });
    await expect(office.receiver.allow(first.waiting.id, folderIds(office, "reports"))).resolves.toBe(false);

    const second = await bothScreens(laptop, office);
    laptop.sender.cancel();
    await second.done;
    await vi.waitFor(() => expect(office.receiver.waiting()).toBeNull());

    const third = await bothScreens(laptop, office);
    net.clock.offset += 5 * 60_000;
    await third.done;
    expect(laptop.sender.pairing()?.failure).toBe("expired");
    await expect(office.receiver.allow(third.waiting.id, folderIds(office, "reports"))).resolves.toBe(false);
    expect(office.records.current().incoming).toEqual([]);
  });

  it("allows nothing when the pairing cannot be saved", async () => {
    const net = tailnet();
    const laptop = await net.host("laptop");
    const office = await net.host("office");
    const { done, waiting } = await bothScreens(laptop, office);
    vi.spyOn(office.namespace, "writeJson").mockRejectedValue(new Error("disk full"));
    await expect(office.receiver.allow(waiting.id, folderIds(office, "reports"))).rejects.toThrow("disk full");
    await done;
    expect(laptop.sender.pairing()?.failure).toBe("declined");
    expect(office.records.current().incoming).toEqual([]);
  });
});

describe("the listener before and after a pairing", () => {
  it("takes one pairing request at a time, a few in five minutes, from computers of the account, and nothing else", async () => {
    const net = tailnet();
    const laptop = await net.host("laptop");
    const studio = await net.host("studio");
    await net.host("office");
    const peers = "/tailnet/v4/peers/";
    const ask = (body: object, headers = {}) => net.call("office", `${peers}request`, body, headers);
    const good = (from = laptop) => ({ publicKey: newPairingKeyPair().publicKey, nodeId: from.nodeId });
    for (const path of ["self", "leave", "jobs"]) {
      await expect(net.call("office", peers + path, {})).resolves.toMatchObject({ status: 401 });
      await expect(net.call("office", peers + path, {}, { authorization: `Bearer ${newPairingNonce()}` })).resolves.toMatchObject({ status: 401 });
    }
    await expect(ask(good(), { "tailscale-user-login": "other@example.test" })).resolves.toMatchObject({ status: 403 });
    await expect(ask(good(), { origin: "https://page.example.test" })).resolves.toMatchObject({ status: 403 });
    await expect(ask({ ...good(), publicKey: "short" })).resolves.toMatchObject({ status: 400 });
    await expect(ask({ ...good(), nodeId: "nstrangerCNTRL" })).resolves.toMatchObject({ status: 403 });
    await expect(ask(good())).resolves.toMatchObject({ status: 200 });
    await expect(ask(good(studio))).resolves.toMatchObject({ status: 409 });
    // A request that never shows digits frees the place soon.
    net.clock.offset += 30_000;
    await expect(ask(good())).resolves.toMatchObject({ status: 200 });
    for (const status of [409, 429]) await expect(ask(good(studio))).resolves.toMatchObject({ status });
    net.clock.offset += 5 * 60_000;
    await expect(ask(good())).resolves.toMatchObject({ status: 200 });
  });

  it("has no such route when the app does not offer pairing", async () => {
    const timeline = createSharedConversationProjectionStore(createPlatformConversationTimeline());
    const { port, release } = await reserveTailnetFixturePort();
    await release();
    const server = await startTailnetSurfaceServer({
      port, authorization: { kind: "tailnet-identity" }, projectionStore: timeline, getCurrentConversationId: () => "c", isConversationBusy: () => false,
      probeOwnerIdentity: async () => ({ revision: 1, ownerLogin: OWNER }), ownerIdentityError: () => null,
    });
    cleanups.push(async () => { await server.close(); timeline.stop(); });
    const response = await fetch(`http://127.0.0.1:${port}/tailnet/v4/peers/request`, { method: "POST", headers: { "tailscale-user-login": OWNER, "content-type": "application/json" }, body: "{}" });
    expect(response.status).toBe(404);
  });

  it("gives a paired key nothing on the other routes", async () => {
    const { net, laptop } = await paired();
    const headers = { "tailscale-user-login": OWNER, authorization: `Bearer ${laptop.key()}` };
    const read = await fetch(`http://127.0.0.1:${net.ports.get(net.originOf("office"))}/tailnet/v1/conversation/snapshot`, { headers });
    expect({ status: read.status, body: await read.json() }).toMatchObject({ status: 403, body: { error: "pairing-share-required" } });
  });

  it("needs the key and the account together", async () => {
    const { ask, office } = await paired();
    await expect(ask()).resolves.toMatchObject({ status: 200 });
    await expect(ask(newPairingNonce())).resolves.toMatchObject({ status: 401 });
    await expect(ask(undefined, undefined, { "tailscale-user-login": "other@example.test" })).resolves.toMatchObject({ status: 403 });
    // The computer itself moves to another account: what the first one allowed ends, also after it returns.
    office.account.login = "other@example.test";
    await expect(ask(undefined, undefined, { "tailscale-user-login": "other@example.test" })).resolves.toMatchObject({ status: 401 });
    office.receiver.prune();
    office.account.login = OWNER;
    await expect(ask()).resolves.toMatchObject({ status: 401 });
  });
});

describe("ending a pairing", () => {
  it("refuses a key cut off here at once, on an open connection and for a request already on its way", async () => {
    const { laptop, office } = await paired();
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    cleanups.push(() => agent.destroy());
    const open = (beforeEnd?: () => Promise<unknown>) => new Promise<{ status?: number; reused: boolean }>((resolve, reject) => {
      const req = httpRequest({ port: office.port, host: "127.0.0.1", agent, method: "POST", path: "/tailnet/v4/peers/self", headers: {
        "content-type": "application/json", "content-length": 2, "tailscale-user-login": OWNER, authorization: `Bearer ${laptop.key()}`,
      } }, (res) => { res.resume(); res.on("end", () => resolve({ status: res.statusCode, reused: req.reusedSocket })); });
      req.on("error", reject);
      req.write("{");
      void Promise.resolve(beforeEnd?.()).then(() => req.end("}"), reject);
    });
    await expect(open()).resolves.toEqual({ status: 200, reused: false });
    const [computer] = office.records.current().incoming;
    assert(computer);
    const cut = async () => {
      await new Promise((done) => setTimeout(done, 50));
      await office.receiver.cut(computer.id, "here");
    };
    await expect(open(cut)).resolves.toEqual({ status: 401, reused: true });
    await expect(open()).resolves.toMatchObject({ status: 401 });
    expect((await office.reopen()).current().incoming).toEqual([]);
    await laptop.sender.check();
    expect(laptop.sender.state(computer.id)).toBe("ended");
  });

  it("ends after 30 days without use, and each use starts them again", async () => {
    const { net, ask, office } = await paired();
    net.clock.offset += OWN_COMPUTER_UNUSED_LIMIT_MS - 60_000;
    await expect(ask()).resolves.toMatchObject({ status: 200 });
    const [saved] = (await vi.waitFor(async () => {
      const { incoming } = (await office.reopen()).current();
      expect(incoming[0]?.lastUsedAt).toBeGreaterThan(Date.now() + OWN_COMPUTER_UNUSED_LIMIT_MS / 2);
      return incoming;
    }));
    expect(saved?.name).toBe("laptop");
    net.clock.offset += OWN_COMPUTER_UNUSED_LIMIT_MS - 60_000;
    await expect(ask()).resolves.toMatchObject({ status: 200 });
    net.clock.offset += OWN_COMPUTER_UNUSED_LIMIT_MS;
    await expect(ask()).resolves.toMatchObject({ status: 401 });
    expect(office.records.current().incoming).toEqual([]);
  });

  it("keeps a computer whose every use falls within an hour of a start of the app", async () => {
    const { net, ask, office } = await paired();
    net.clock.offset += 60_000;
    await expect(ask()).resolves.toMatchObject({ status: 200 });
    await vi.waitFor(async () => {
      expect((await office.reopen()).current().incoming[0]?.lastUsedAt).toBeGreaterThan(Date.now() + 30_000);
    });
  });

  it("lets the same computer replace its own request after a restart", async () => {
    const net = tailnet();
    const laptop = await net.host("laptop");
    const office = await net.host("office");
    const { waiting } = await bothScreens(laptop, office);
    const again = { publicKey: newPairingKeyPair().publicKey, nodeId: laptop.nodeId };
    await expect(net.call("office", "/tailnet/v4/peers/request", again)).resolves.toMatchObject({ status: 200 });
    expect(office.receiver.waiting()).toBeNull();
    await expect(office.receiver.allow(waiting.id, folderIds(office, "reports"))).resolves.toBe(false);
  });

  it("can disconnect and pair again when the keys cannot be read", async () => {
    const { laptop, office } = await paired();
    laptop.saved.set("own-computer-keys-v1", "not json");
    await laptop.sender.check();
    const [computer] = laptop.records.current().outgoing;
    assert(computer);
    expect(laptop.sender.state(computer.id)).toBe("ended");
    await expect(laptop.sender.cut(computer.id)).resolves.toBe(true);
    laptop.saved.set("own-computer-keys-v1", "not json");
    const { done, waiting } = await bothScreens(laptop, office);
    await office.receiver.allow(waiting.id, folderIds(office, "reports"));
    await done;
    expect(laptop.records.current().outgoing).toHaveLength(1);
  });

  it("forgets the key on both computers when the asking one cuts it off", async () => {
    const { laptop, office } = await paired();
    const [computer] = laptop.records.current().outgoing;
    assert(computer);
    await expect(laptop.sender.cut(computer.id)).resolves.toBe(true);
    expect(laptop.key()).toBe("");
    await vi.waitFor(() => expect(office.records.current().incoming).toEqual([]));
  });

  it("replaces the earlier key when the same computer pairs again", async () => {
    const { laptop, office, ask } = await paired();
    const earlier = laptop.key();
    const { done, waiting } = await bothScreens(laptop, office);
    await office.receiver.allow(waiting.id, folderIds(office, "shop-api"));
    await done;
    await expect(ask(earlier)).resolves.toMatchObject({ status: 401 });
    await expect(ask()).resolves.toMatchObject({ body: { folders: [{ name: "shop-api" }] } });
    expect(laptop.records.current().outgoing).toHaveLength(1);
  });
});

describe("the list of own computers", () => {
  it("holds the untagged computers of the same account, by Tailscale's stable id", () => {
    const node = (ID: string, patch: object = {}) => ({ ID, UserID: 1, DNSName: `${ID.toLowerCase()}.example.ts.net.`, OS: "windows", Online: true, ...patch });
    const status = {
      BackendState: "Running", Self: node("laptop"), User: { 1: { LoginName: OWNER } },
      Peer: {
        a: node("office"), b: node("attic", { Online: false, OS: "linux", Tags: null }), c: node("phone", { OS: "iOS" }), d: node("colleague", { UserID: 2 }),
        e: node("server", { Tags: ["tag:ci"] }), f: node("shared", { ShareeNode: true }), g: node("elsewhere", { DNSName: "elsewhere.example.org." }),
      },
    };
    expect(ownComputersFromStatus(status)?.others).toEqual([
      { nodeId: "attic", name: "attic", online: false, origin: "https://attic.example.ts.net" },
      { nodeId: "office", name: "office", online: true, origin: "https://office.example.ts.net" },
    ]);
    expect(ownComputersFromStatus({ ...status, BackendState: "Stopped" })).toBeNull();
  });
});
