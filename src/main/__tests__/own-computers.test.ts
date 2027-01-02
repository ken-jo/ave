import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { Agent, request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, assert, describe, expect, it, vi } from "vitest";
import { t } from "../../i18n/runtime.js";
import { reserveTailnetFixturePort } from "../../__tests__/support/tailnet-fixture-port.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { startTailnetSurfaceServer } from "../../api/tailnet-surface-server.js";
import { createSharedConversationProjectionStore } from "../../engine/shared-conversation-projection.js";
import { createPlatformConversationTimeline } from "../../engine/conversation-platform-protocol.js";
import type { SecretStore } from "../../lib/protected-secret-store.js";
import { sha256Hex } from "../../lib/hex-digest-equal.js";
import { agreePairing, newPairingKeyPair, newPairingNonce, pairingCommitment } from "../own-computer-keys.js";
import { createOwnComputerJobAgent } from "../own-computer-job-agent.js";
import { openGivenWork } from "../own-computer-given-work.js";
import { createOwnComputerJobClient } from "../own-computer-job-client.js";
import { fitResult, openOwnComputerJobs, type JobRunner } from "../own-computer-jobs.js";
import { createTailscaleWay } from "../own-computer-tailscale-way.js";
import { openWorkPermissions } from "../work-permissions.js";
import type { ComputerWay, WorkSource } from "../own-computer-way.js";
import { createOwnComputerAddress } from "../own-computer-address.js";
import { ownComputersFromStatus } from "../own-computer-list.js";
import { createOwnComputerReceiver, OWN_COMPUTER_UNUSED_LIMIT_MS } from "../own-computer-receiver.js";
import { openOwnComputerRecords } from "../own-computer-records.js";
import { createRemoteEnvironmentAdmission } from "../remote-environment-admission.js";
import type { RemoteEnvironmentIngress } from "../../api/tailnet-remote-environment.js";
import { createOwnComputerSender, type SendToOwnComputer } from "../own-computer-sender.js";
import { observeStorageNotices, openFeatureNamespace } from "../storage/feature-namespace.js";
import { createTailnetPairedSharingRuntime } from "../tailnet-paired-sharing-runtime.js";

const PROJECTS = ["/work/shop-api", "/work/reports"];
const OWNER = "owner@example.test";
const cleanups: Array<() => unknown> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

interface Run {
  readonly job: Parameters<JobRunner["runOwnComputerJob"]>[0];
  readonly callbacks: Parameters<JobRunner["runOwnComputerJob"]>[1];
  readonly end: (result: Partial<Awaited<ReturnType<JobRunner["runOwnComputerJob"]>>>) => void;
}
type Host = Awaited<ReturnType<ReturnType<typeof tailnet>["host"]>>;

/** A pretend Tailscale: the computers of one account, and a proxy that adds the caller's login, as Serve does. */
function tailnet() {
  const ports = new Map<string, number>();
  const nodes = new Map<string, Record<string, unknown>>();
  const clock = { offset: 0 };
  const now = () => Date.now() + clock.offset;
  const originOf = (name: string) => `https://${name}.example.ts.net`;
  const call = async (name: string, path: string, body: unknown, headers: Record<string, string> = {}, method = "POST") => {
    const response = await fetch(`http://127.0.0.1:${ports.get(originOf(name))}${path}`, {
      method, ...(method === "GET" ? {} : { body: JSON.stringify(body) }), headers: { "content-type": "application/json", "tailscale-user-login": OWNER, ...headers },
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
    async host(name: string, { route = proxy, environment = true }: { route?: SendToOwnComputer; environment?: boolean } = {}) {
      const root = mkdtempSync(join(tmpdir(), "ave-own-computer-"));
      cleanups.push(() => cleanupTmpDir(root));
      const nodeId = `n${name}CNTRL`;
      nodes.set(nodeId, { ID: nodeId, UserID: 1, DNSName: `${name}.example.ts.net.`, OS: "macOS", Online: true });
      const saved = new Map<string, string>();
      const unreadable = new Set<string>();
      const secrets: SecretStore = { read: (key) => {
        if (unreadable.has(key)) throw new Error("the keychain is locked");
        return saved.get(key) ?? null;
      }, write: async (key, value) => { saved.set(key, value); } };
      const namespace = openFeatureNamespace("tailnet-sharing", root, { role: "authority" });
      const account = { login: OWNER };
      const runtime = await createTailnetPairedSharingRuntime({
        getOwnerLogin: () => account.login, getCurrentConversationId: () => "private-conversation", secretStore: secrets,
        storeOptions: { namespace }, encryption: {} as never,
      });
      const records = await openOwnComputerRecords(namespace);
      const computers = async () => ownComputersFromStatus(statusFor(nodeId));
      const receiver = createOwnComputerReceiver({
        records, computers, now,
        ownerActorId: () => { const login = runtime.authorizer.currentOwnerLogin(); return login === null ? null : runtime.authorizer.actorIdFor(login); },
      });
      const sender = createOwnComputerSender({ records, computers, secrets, send: route, now, wait: () => new Promise((done) => setTimeout(done, 5)) });
      const runs: Run[] = [];
      const runner: JobRunner = {
        runOwnComputerJob: (job, callbacks) => new Promise((resolve) => {
          const child = `child-${job.id}`;
          runs.push({ job, callbacks, end: (result) => resolve({ summary: "", toolCallCount: 0, turnCount: 1, childSessionId: child, entries: [], ok: true, ...result }) });
          callbacks.onLinked?.({ childSessionId: child });
        }),
        stopOwnComputerJob: (id) => { runs.find(({ job }) => job.id === id)?.end({ ok: false, error: "stopped" }); },
        listRunStatuses: () => [],
      };
      const openWork = () => openWorkPermissions({
        connectedName: ({ computerId }) => receiver.pairedName(computerId), folderPaths: () => PROJECTS, namespace, now,
      });
      const work = await openWork();
      const openJobs = async (canRun = true, permissions = work) => {
        const opened = await openOwnComputerJobs({ runner: () => canRun ? runner : undefined, ways: [permissions], changed: () => undefined, namespace });
        cleanups.push(() => opened.close());
        return opened;
      };
      const jobs = await openJobs();
      records.subscribe(work.refresh);
      const way = createTailscaleWay({ access: sender.access, address: () => originOf(name), permitted: work.peer });
      way.receive(createOwnComputerJobAgent(jobs, way.address, work.end));
      const sentOver: ComputerWay["send"] = async (id, request) => {
        const target = await sender.access(id);
        return target && call(new URL(target.origin).hostname.split(".")[0] ?? "", request.path, request.body, { authorization: `Bearer ${target.key}`, "a2a-version": "1.0" }, request.method).catch(() => null);
      };
      const sent = createOwnComputerJobClient({ send: sentOver });
      const admission = createRemoteEnvironmentAdmission({
        receiver, now,
        ownerNow: async () => { const login = runtime.authorizer.currentOwnerLogin(); return login === null ? null : runtime.authorizer.actorIdFor(login); },
      });
      records.subscribe(admission.refresh);
      const address: { origin: string | null } = { origin: originOf(name) };
      const answer: RemoteEnvironmentIngress["answer"] = async (_req, res, { path, session }) => {
        if (path === "events") {
          res.writeHead(200).write("open");
          return;
        }
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ path, pageToken: session.pageToken }));
      };
      const timeline = createSharedConversationProjectionStore(createPlatformConversationTimeline());
      const reservation = await reserveTailnetFixturePort();
      await reservation.release();
      const server = await startTailnetSurfaceServer({
        port: reservation.port, authorization: { kind: "tailnet-identity" }, projectionStore: timeline,
        getCurrentConversationId: () => "private-conversation", isConversationBusy: () => false,
        probeOwnerIdentity: runtime.authorizer.probeOwnerIdentity, ownerIdentityError: runtime.authorizer.ownerIdentityError,
        pairedSharing: runtime.authorizer, ownComputers: receiver, ownComputerJobs: way.answer,
        ...(environment ? { remoteEnvironment: { admission, origin: () => address.origin, answer, async ticket(id: string) {
          if (!receiver.mayOpenEnvironment(id)) return { ok: false, error: "needs-consent" };
          return address.origin === null ? { ok: false, error: "unavailable" } : { ok: true, ticket: admission.ticket(id) };
        } } } : {}),
      });
      ports.set(originOf(name), server.port);
      cleanups.push(async () => { sender.cancel(); await server.close(); timeline.stop(); await records.change({}).catch(() => undefined); });
      return {
        runs, jobs, openJobs, work, openWork, sent, sentOver, nodeId, name, records, receiver, sender, saved, unreadable, account, runtime, namespace, port: server.port, server, address,
        reopen: () => openOwnComputerRecords(namespace),
        key: () => Object.values(JSON.parse(saved.get("own-computer-keys-v1") ?? "{}") as Record<string, string>)[0] ?? "",
      };
    },
  };
}

const folderIds = (host: Host, ...names: string[]) => host.work.projects().filter(({ name }) => names.includes(name)).map(({ id }) => id);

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
  await expect(office.receiver.allow(waiting.id)).resolves.toBe(true);
  await done;
  const ask = (key = laptop.key(), path = "/tailnet/v4/peers/self", headers = {}) => net.call("office", path, {}, { authorization: `Bearer ${key}`, ...headers });
  return { net, laptop, office, ask };
}

describe("pairing two of the person's computers", () => {
  it("shows the same digits on both, pairs only once allowed there, and keeps the key only on the asking side", async () => {
    const net = tailnet();
    const laptop = await net.host("laptop");
    const office = await net.host("office");
    const { done, waiting, shown } = await bothScreens(laptop, office);
    expect(waiting).toMatchObject({ name: "laptop", digits: shown });

    await expect(office.receiver.allow(crypto.randomUUID())).resolves.toBe(false);
    expect(office.records.current().incoming).toEqual([]);

    await expect(office.receiver.allow(waiting.id)).resolves.toBe(true);
    await done;
    expect(laptop.sender.pairing()).toBeNull();
    const [outgoing] = laptop.records.current().outgoing;
    assert(outgoing);
    expect(outgoing).toMatchObject({ nodeId: office.nodeId, name: "office" });
    expect(laptop.sender.state(outgoing.id)).toBe("connected");

    const key = laptop.key();
    const [incoming] = (await office.reopen()).current().incoming;
    expect(incoming).toMatchObject({ id: outgoing.id, name: "laptop", keyDigest: sha256Hex(key) });
    const files = [office, laptop].flatMap(({ namespace }) => readdirSync(namespace.dir).map((name) => readFileSync(join(namespace.dir, name), "utf8")));
    expect(files.join("")).not.toContain(key);
    await expect(net.call("office", "/tailnet/v4/peers/self", {}, { authorization: `Bearer ${key}` })).resolves.toEqual({
      status: 200, body: { ok: true },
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
    await expect(office.receiver.allow(first.waiting.id)).resolves.toBe(false);

    const second = await bothScreens(laptop, office);
    laptop.sender.cancel();
    await second.done;
    await vi.waitFor(() => expect(office.receiver.waiting()).toBeNull());

    const third = await bothScreens(laptop, office);
    net.clock.offset += 5 * 60_000;
    await third.done;
    expect(laptop.sender.pairing()?.failure).toBe("expired");
    await expect(office.receiver.allow(third.waiting.id)).resolves.toBe(false);
    expect(office.records.current().incoming).toEqual([]);
  });

  it("allows nothing when the pairing cannot be saved", async () => {
    const net = tailnet();
    const laptop = await net.host("laptop");
    const office = await net.host("office");
    const { done, waiting } = await bothScreens(laptop, office);
    vi.spyOn(office.namespace, "writeJson").mockRejectedValue(new Error("disk full"));
    await expect(office.receiver.allow(waiting.id)).rejects.toThrow("disk full");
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
    await expect(office.receiver.allow(waiting.id)).resolves.toBe(false);
  });

  it("leaves every saved key alone while the keys cannot be read", async () => {
    const { net, laptop, office } = await paired();
    const attic = await net.host("attic");
    const before = laptop.saved.get("own-computer-keys-v1");
    const [computer] = laptop.records.current().outgoing;
    assert(computer);
    laptop.unreadable.add("own-computer-keys-v1");

    await laptop.sender.check();
    expect(laptop.sender.state(computer.id)).toBe("connected");
    await expect(laptop.sender.open(computer.id)).resolves.toEqual({ ok: false, error: "keys-unreadable" });
    await expect(laptop.sender.cut(computer.id)).resolves.toBe(false);
    for (const other of [attic, office]) {
      const { done, waiting } = await bothScreens(laptop, other);
      await other.receiver.allow(waiting.id);
      await done;
      expect(laptop.sender.pairing()?.failure).toBe("not-saved");
    }
    expect(laptop.saved.get("own-computer-keys-v1")).toBe(before);
    expect(laptop.records.current().outgoing).toEqual([computer]);

    laptop.unreadable.clear();
    const { done, waiting } = await bothScreens(laptop, attic);
    await attic.receiver.allow(waiting.id);
    await done;
    expect(Object.keys(JSON.parse(laptop.saved.get("own-computer-keys-v1") ?? "{}"))).toHaveLength(2);
  });

  it("keeps a copy of damaged keys before the next save, and tells it once", async () => {
    const notices: string[] = [];
    cleanups.push(observeStorageNotices((notice) => { notices.push(notice); }));
    const { net, laptop } = await paired();
    const attic = await net.host("attic");
    laptop.saved.set("own-computer-keys-v1", "not json");
    await laptop.sender.check();
    expect([...laptop.saved.values()].filter((value) => value === "not json")).toHaveLength(1);
    const { done, waiting } = await bothScreens(laptop, attic);
    await attic.receiver.allow(waiting.id);
    await done;
    expect(laptop.sender.pairing()).toBeNull();
    expect(laptop.saved.get("own-computer-keys-v1-damaged")).toBe("not json");
    expect(Object.keys(JSON.parse(laptop.saved.get("own-computer-keys-v1") ?? "{}"))).toHaveLength(1);
    expect(notices).toEqual(["saved"]);
  });

  it.each(["a key was damaged", "the text was cut short"])("leaves the key of a computer that is cut off nowhere when %s", async (damage) => {
    const { net, laptop } = await paired();
    const attic = await net.host("attic");
    const first = await bothScreens(laptop, attic);
    await attic.receiver.allow(first.waiting.id);
    await first.done;
    const [office, other] = laptop.records.current().outgoing;
    assert(office && other);
    const keys = JSON.parse(laptop.saved.get("own-computer-keys-v1") ?? "{}") as Record<string, string>;
    const copy = () => laptop.saved.get("own-computer-keys-v1-damaged") ?? "";
    const everything = () => [...laptop.saved.values()].join();
    laptop.saved.set("own-computer-keys-v1", damage === "a key was damaged" ? JSON.stringify({ ...keys, broken: "?" }) : JSON.stringify(keys).slice(0, -1));

    await expect(laptop.sender.cut(office.id)).resolves.toBe(true);
    expect(everything()).not.toContain(keys[office.id]);
    expect(copy()).toBe(damage === "a key was damaged" ? JSON.stringify({ [other.id]: keys[other.id] }) : "");

    // The copy an earlier save kept follows a withdrawal too.
    laptop.saved.set("own-computer-keys-v1-damaged", JSON.stringify(keys));
    if (damage === "the text was cut short") laptop.unreadable.add("own-computer-keys-v1-damaged");
    await expect(laptop.sender.cut(other.id)).resolves.toBe(true);
    expect(everything()).not.toContain(keys[other.id]);
    expect(copy()).toBe("");
  });

  it("can disconnect and pair again when the keys are damaged", async () => {
    const { laptop, office } = await paired();
    laptop.saved.set("own-computer-keys-v1", "not json");
    await laptop.sender.check();
    const [computer] = laptop.records.current().outgoing;
    assert(computer);
    expect(laptop.sender.state(computer.id)).toBe("ended");
    await expect(laptop.sender.cut(computer.id)).resolves.toBe(true);
    laptop.saved.set("own-computer-keys-v1", "not json");
    const { done, waiting } = await bothScreens(laptop, office);
    await office.receiver.allow(waiting.id);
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
    await office.receiver.allow(waiting.id);
    await done;
    await expect(ask(earlier)).resolves.toMatchObject({ status: 401 });
    await expect(ask()).resolves.toMatchObject({ status: 200 });
    expect(laptop.records.current().outgoing).toHaveLength(1);
  });
});

describe("jobs from a paired computer", () => {
  async function withFolder() {
    const pair = await paired();
    const [computer] = pair.laptop.records.current().outgoing;
    const [folder = ""] = folderIds(pair.office, "reports");
    assert(computer);
    await expect(pair.office.work.allow(computer.id, folderIds(pair.office, "reports"))).resolves.toBe(true);
    const send = async (text: string, messageId: string = crypto.randomUUID()) => {
      const answer = await pair.laptop.sent.send(computer.id, folder, messageId, text);
      assert(answer.ok, JSON.stringify(answer));
      return answer.job;
    };
    const read = async (id: string) => {
      const answer = await pair.laptop.sent.read(computer.id, folder, id);
      assert(answer.ok, JSON.stringify(answer));
      return answer.job;
    };
    const run = async (index = 0) => vi.waitFor(() => { const found = pair.office.runs[index]; assert(found); return found; });
    const reopenAfterLinks = async (canRun = true) => {
      await run(1);
      // The host lock excludes a second writer. onLinked can still have
      // a save queued even when both links are already visible on disk.
      await pair.office.jobs.close();
      // The old instance is still subscribed to its permission source.
      const work = await pair.office.openWork();
      return { reopened: await pair.office.openJobs(canRun, work), work };
    };
    return { ...pair, computer, folder, send, read, run, reopenAfterLinks };
  }

  it("runs in the released folder and reports its step, what was refused, and the result", async () => {
    const { send, read, run } = await withFolder();
    const job = await send("Sum up June.\nIn a table.");
    const { job: started, callbacks, end } = await run();
    expect(started).toMatchObject({ projectRoot: "/work/reports", text: "Sum up June.\nIn a table.", title: "laptop: Sum up June." });
    expect(started.authority.isCurrent()).toBe(true);
    callbacks.onActivity?.({ toolCallCount: 1, entries: [{ kind: "tool_group", groupId: "g", groupIds: ["g"], status: "running", tools: [{ toolUseId: "u", name: "read_file", displayOrder: 0, status: "running" }] }] });
    await expect(read(job.id)).resolves.toMatchObject({ phase: "running", note: "read_file", refused: [] });
    callbacks.onToolRefused?.("web_fetch");
    end({ summary: "June: 12" });
    await vi.waitFor(async () => expect(await read(job.id)).toEqual({ id: job.id, phase: "done", note: null, refused: ["web_fetch"], result: "June: 12" }));
    expect(started.authority.isCurrent()).toBe(false);
  });

  it("starts a repeated message once, also when both arrive together and after a restart", async () => {
    const { office, laptop, computer, folder, send, run } = await withFolder();
    const messageId = crypto.randomUUID();
    const [first, second] = await Promise.all([send("Once", messageId), send("Once", messageId)]);
    expect(second.id).toBe(first.id);
    (await run()).end({ summary: "done" });
    await vi.waitFor(() => expect(office.jobs.list(computer.id)[0]?.state).toBe("TASK_STATE_COMPLETED"));
    const peer = office.work.peer(computer.id);
    assert(peer);
    await office.jobs.close();
    expect(await (await office.openJobs()).start(peer, folder, messageId, "Once")).toMatchObject({ id: first.id, result: "done" });
    const other = folderIds(office, "shop-api")[0] ?? "";
    await expect(laptop.sent.send(computer.id, other, messageId, "Once")).resolves.toEqual({ ok: false, error: "folder-gone" });
    expect(office.runs).toHaveLength(1);
  });

  /** Another way beside the work permissions, as a tunnel that opens and closes is one. */
  async function withTunnel(office: { readonly work: WorkSource; readonly namespace: { readonly dir: string } }) {
    const listeners: (() => void)[] = [];
    const reports = [{ id: "reports", name: "reports", path: "/work/reports" }];
    let opening = { open: true, folders: reports };
    const tunnel: WorkSource = {
      peer(id) {
        const mine = opening;
        return mine.open && id === "remote" ? { id, name: "remote", folders: mine.folders, isCurrent: () => mine.open } : null;
      },
      subscribe: (listener) => { listeners.push(listener); },
    };
    const runs: Run[] = [];
    const jobs = await openOwnComputerJobs({
      runner: () => ({
        runOwnComputerJob: (job, callbacks) => new Promise((resolve) => { runs.push({ job, callbacks, end: (result) => resolve({ summary: "", toolCallCount: 0, turnCount: 1, childSessionId: job.id, entries: [], ok: true, ...result }) }); }),
        stopOwnComputerJob: () => undefined, listRunStatuses: () => [],
      }),
      ways: [office.work, tunnel], changed: () => undefined, namespace: openFeatureNamespace("tunnel-jobs", office.namespace.dir, { role: "authority" }),
    });
    const from = tunnel.peer("remote");
    assert(from);
    return {
      tunnel, runs, jobs, notify: () => { for (const listener of listeners) listener(); },
      reopen() { opening.open = false; opening = { open: true, folders: reports }; },
      loseFolders() { opening.folders = []; },
      async start(messageId: string) {
        const job = await jobs.start(from, "reports", messageId, "Sum up June");
        assert(job !== "busy");
        return job;
      },
    };
  }

  it("leaves a job of one way waiting when Ave quits and the other way ends its own", async () => {
    const { office, computer, folder } = await withFolder();
    const { runs, jobs, notify, loseFolders, start } = await withTunnel(office);
    await start("first");
    await start("second");
    await vi.waitFor(() => expect(runs).toHaveLength(2));
    const from = office.work.peer(computer.id);
    assert(from);
    await jobs.start(from, folder, "third", "waits");
    jobs.close();
    loseFolders();
    notify();
    expect(jobs.list("remote").map(({ state }) => state)).toEqual(["TASK_STATE_CANCELED", "TASK_STATE_CANCELED"]);
    expect(jobs.list(computer.id)).toMatchObject([{ state: "TASK_STATE_SUBMITTED", text: "waits" }]);
  });

  it("ends a job with the permission it came in under, also when the same computer is permitted again at once", async () => {
    const { office } = await withFolder();
    const { tunnel, runs, jobs, notify, reopen, start } = await withTunnel(office);
    const job = await start("first");
    const { authority } = (await vi.waitFor(() => { const found = runs[0]; assert(found); return found; })).job;
    expect(authority.isCurrent()).toBe(true);
    reopen();
    // Between two effects, before any notice: the permission is there again, and still not for this job.
    expect(tunnel.peer("remote")?.isCurrent()).toBe(true);
    expect(authority.isCurrent()).toBe(false);
    notify();
    await vi.waitFor(() => expect(jobs.list("remote")[0]).toMatchObject({ id: job.id, state: "TASK_STATE_CANCELED" }));
    expect(authority.isCurrent()).toBe(false);
  });

  it("goes by the folder: a connected computer without folders runs nothing and starts nothing", async () => {
    const { office } = await withFolder();
    const { tunnel, runs, jobs, notify, loseFolders, start } = await withTunnel(office);
    for (const id of ["first", "second", "waits"]) await start(id);
    await vi.waitFor(() => expect(runs).toHaveLength(2));
    loseFolders();
    expect(tunnel.peer("remote")?.isCurrent()).toBe(true);
    expect(runs.map(({ job }) => job.authority.isCurrent())).toEqual([false, false]);
    // One ends before any notice: what waits is not started in its place.
    runs[0]?.end({});
    await vi.waitFor(() => expect(jobs.list("remote")[0]?.state).toBe("TASK_STATE_FAILED"));
    notify();
    await vi.waitFor(() => expect(jobs.list("remote")[1]?.state).toBe("TASK_STATE_CANCELED"));
    expect(runs).toHaveLength(2);
  });

  it("starts nothing while Ave quits, and what waited starts after the restart", async () => {
    const { office, computer, send, run } = await withFolder();
    for (const text of ["a", "b", "waits"]) await send(text);
    await run(1);
    office.jobs.close();
    for (const { end } of office.runs) end({ ok: false, error: "quit" });
    await vi.waitFor(() => expect(office.jobs.list(computer.id).map(({ state }) => state)).toEqual(["TASK_STATE_SUBMITTED", "TASK_STATE_FAILED", "TASK_STATE_FAILED"]));
    expect(office.runs).toHaveLength(2);
    // The runners ended after dispatch stopped. Drain their final state too.
    await office.jobs.close();
    const later = await office.openJobs();
    expect(later.list(computer.id).filter(({ state }) => state === "TASK_STATE_FAILED")).toHaveLength(2);
    later.refresh();
    expect((await run(2)).job.text).toBe("waits");
  });

  it("keeps the detail of a failure, which may name files here, on this computer", async () => {
    const { send, read, run } = await withFolder();
    const job = await send("a");
    (await run()).end({ ok: false, error: "ENOENT: /Users/owner/private/keys.txt" });
    await vi.waitFor(async () => expect((await read(job.id)).phase).toBe("failed"));
    expect(JSON.stringify(await read(job.id))).not.toContain("/Users");
  });

  it("runs two at a time and stops one on request, also one that waits", async () => {
    const { laptop, office, computer, folder, send, read, run } = await withFolder();
    const jobs = [await send("a"), await send("b"), await send("c"), await send("d")];
    await run(1);
    expect(office.runs).toHaveLength(2);
    const [a, , c, d] = jobs;
    assert(a && c && d);
    await expect(laptop.sent.stop(computer.id, folder, c.id)).resolves.toMatchObject({ ok: true, job: { phase: "stopped" } });
    await expect(laptop.sent.stop(computer.id, folder, a.id)).resolves.toMatchObject({ ok: true, job: { phase: "stopped" } });
    // Stopping twice is no error for the person.
    await expect(laptop.sent.stop(computer.id, folder, a.id)).resolves.toMatchObject({ ok: true, job: { phase: "stopped" } });
    expect((await run(2)).job.id).toBe(d.id);
    await expect(read(a.id)).resolves.toMatchObject({ phase: "stopped", result: null });
  });

  it("keeps jobs over a restart, starts the waiting ones and never repeats one that ran", async () => {
    const { office, computer, send, run, reopenAfterLinks } = await withFolder();
    const ran = await send("a");
    await send("b");
    const waiting = await send("c");
    const { reopened } = await reopenAfterLinks();
    expect(reopened.list(computer.id).find(({ id }) => id === ran.id)).toMatchObject({ state: "TASK_STATE_FAILED" });
    reopened.refresh();
    expect((await run(2)).job).toMatchObject({ id: waiting.id, text: "c" });
    expect(office.runs.filter(({ job }) => job.id === ran.id)).toHaveLength(1);
  });

  it("says why a job that waited over a restart ended: the person took the permission back afterwards", async () => {
    const { computer, send, reopenAfterLinks } = await withFolder();
    for (const text of ["a", "b", "waits"]) await send(text);
    const { reopened, work } = await reopenAfterLinks(false);
    reopened.refresh();
    await work.end(computer.id);
    expect(reopened.list(computer.id)[0]).toMatchObject({ title: "waits", state: "TASK_STATE_CANCELED", note: t("ownComputerJob.cut") });
  });

  it("stops the jobs of a pairing that is cut off and takes their authority away", async () => {
    const { office, laptop, computer, folder, send, run } = await withFolder();
    const job = await send("a");
    await send("b");
    await send("c");
    const { job: started } = await run();
    await office.receiver.cut(computer.id, "here");
    expect(started.authority.isCurrent()).toBe(false);
    await vi.waitFor(() => expect(office.jobs.list(computer.id).map(({ state }) => state)).toEqual(Array(3).fill("TASK_STATE_CANCELED")));
    expect(office.runs).toHaveLength(2);
    await expect(laptop.sent.read(computer.id, folder, job.id)).resolves.toEqual({ ok: false, error: "not-paired" });
  });

  it("permits no work by pairing alone, and only in projects chosen here", async () => {
    const { office, laptop } = await paired();
    const [computer] = laptop.records.current().outgoing;
    assert(computer);
    const [folder = ""] = folderIds(office, "reports");
    const send = () => laptop.sent.send(computer.id, folder, "m1", "x");
    await expect(send()).resolves.toEqual({ ok: false, error: "not-permitted" });
    await expect(office.work.allow(computer.id, [])).resolves.toBe(false);
    await expect(office.work.allow(computer.id, ["0".repeat(24)])).resolves.toBe(false);
    await expect(office.work.allow(crypto.randomUUID(), [folder])).resolves.toBe(false);
    await expect(send()).resolves.toEqual({ ok: false, error: "not-permitted" });
    await office.work.allow(computer.id, [folder]);
    await expect(send()).resolves.toMatchObject({ ok: true });
    expect((await office.openWork()).current()).toEqual([{ computerId: computer.id, way: "tailscale", folders: ["/work/reports"], allowedAt: expect.any(Number) }]);
  });

  it("stops the jobs when the permission ends or loses their folder, and keeps the pairing", async () => {
    const { office, laptop, computer, send, read, run, ask } = await withFolder();
    const first = await send("a");
    const { job: started } = await run();
    await office.work.allow(computer.id, folderIds(office, "shop-api"));
    expect(started.authority.isCurrent()).toBe(false);
    await vi.waitFor(() => expect(office.jobs.list(computer.id).find(({ id }) => id === first.id)?.state).toBe("TASK_STATE_CANCELED"));
    await office.work.allow(computer.id, folderIds(office, "reports"));
    const second = await send("b");
    await run(1);
    await office.work.end(computer.id);
    await vi.waitFor(() => expect(office.jobs.list(computer.id).find(({ id }) => id === second.id)?.state).toBe("TASK_STATE_CANCELED"));
    await expect(laptop.sent.read(computer.id, folderIds(office, "reports")[0] ?? "", second.id)).resolves.toEqual({ ok: false, error: "not-permitted" });
    await expect(ask()).resolves.toMatchObject({ status: 200 });
    await office.work.allow(computer.id, folderIds(office, "reports"));
    await expect(read(second.id)).resolves.toMatchObject({ phase: "stopped" });
  });

  it("does not start a message again after the permission was given anew or the connection was opened again", async () => {
    const { office, computer, folder, laptop, send, run } = await withFolder();
    const job = await send("Once", "message-1");
    (await run()).end({ summary: "done" });
    await vi.waitFor(() => expect(office.jobs.list(computer.id)[0]?.state).toBe("TASK_STATE_COMPLETED"));
    await office.work.end(computer.id);
    await office.work.allow(computer.id, [folder]);
    await expect(laptop.sent.send(computer.id, folder, "message-1", "Once")).resolves.toMatchObject({ ok: true, job: { id: job.id, result: "done" } });
    expect(office.runs).toHaveLength(1);
  });

  it("runs nothing and tells nothing of a job when the permission ends while the job is being saved", async () => {
    const { office, computer, send, folder } = await withFolder();
    const peer = office.work.peer(computer.id);
    assert(peer);
    const { writeJson } = office.namespace;
    let ended: Promise<unknown> | undefined;
    const saving = vi.spyOn(office.namespace, "writeJson").mockImplementation(async (name, value) => {
      if (name === "own-computer-jobs.json") ended ??= office.work.end(computer.id);
      await writeJson(name, value);
    });
    await expect(send("Too late")).rejects.toThrow("not-permitted");
    saving.mockRestore();
    await ended;
    expect(office.runs).toHaveLength(0);
    // One proven earlier by its way gets no further either.
    const agent = createOwnComputerJobAgent(office.jobs, () => null, office.work.end);
    const before = office.jobs.list(computer.id).length;
    await expect(agent(peer, { method: "POST", path: `/a2a/${folder}`, body: { jsonrpc: "2.0", id: 1, method: "SendMessage", params: { message: { role: "ROLE_USER", messageId: "late", parts: [{ text: "Late" }] } } } })).resolves.toMatchObject({ status: 403 });
    expect(office.jobs.list(computer.id)).toHaveLength(before);
  });

  it("ends the permission with the pairing it travels over, also on disk", async () => {
    const { office, computer } = await withFolder();
    await office.receiver.cut(computer.id, "here");
    expect(office.work.peer(computer.id)).toBeNull();
    await vi.waitFor(async () => expect((await office.openWork()).current()).toEqual([]));
  });

  it("answers only for released folders and the sender's own jobs", async () => {
    const { net, office, laptop, computer, folder, send, run } = await withFolder();
    const job = await send("a");
    await run();
    const studio = await net.host("studio");
    const { done, waiting } = await bothScreens(studio, office);
    await office.receiver.allow(waiting.id);
    await done;
    const [second] = studio.records.current().outgoing;
    assert(second);
    await office.work.allow(second.id, folderIds(office, "reports"));
    await expect(studio.sent.read(second.id, folder, job.id)).resolves.toEqual({ ok: false, error: "job-gone" });
    await expect(studio.sent.stop(second.id, folder, job.id)).resolves.toEqual({ ok: false, error: "job-gone" });
    await expect(laptop.sent.send(computer.id, "0".repeat(24), "m1", "x")).resolves.toEqual({ ok: false, error: "folder-gone" });
    await expect(net.call("office", `/a2a/${folder}`, {}, { "a2a-version": "1.0" })).resolves.toMatchObject({ status: 401 });
    const card = () => fetch(`http://127.0.0.1:${office.port}/a2a/${folder}/.well-known/agent-card.json`, { headers: { "tailscale-user-login": OWNER, "a2a-version": "1.0", authorization: `Bearer ${laptop.key()}` } });
    await expect((await card()).json()).resolves.toMatchObject({ name: "reports", supportedInterfaces: [{ url: `https://office.example.ts.net/a2a/${folder}` }] });
    const listed = await net.call("office", `/a2a/${folder}`, { jsonrpc: "2.0", id: 1, method: "ListTasks" }, { authorization: `Bearer ${laptop.key()}`, "a2a-version": "1.0" });
    expect(listed.body).toMatchObject({ result: { tasks: [{ id: job.id }] } });
    expect(JSON.stringify(listed.body)).not.toContain("/work/");
  });

  it("keeps an answer under 60 KiB, whatever the result is", async () => {
    const { net, laptop, folder, send, run } = await withFolder();
    const job = await send("a");
    const { callbacks, end } = await run();
    for (let count = 0; count < 200; count += 1) callbacks.onToolRefused?.("a_tool_with_quite_a_long_name_for_a_refusal");
    end({ summary: "가\u0001\"😀".repeat(20_000) });
    await vi.waitFor(async () => {
      const { body } = await net.call("office", `/a2a/${folder}`, { jsonrpc: "2.0", id: 1, method: "GetTask", params: { id: job.id } }, { authorization: `Bearer ${laptop.key()}`, "a2a-version": "1.0" });
      expect(body).toMatchObject({ result: { status: { state: "TASK_STATE_COMPLETED" } } });
      const size = Buffer.byteLength(JSON.stringify(body));
      expect(size).toBeGreaterThan(40 * 1024);
      expect(size).toBeLessThan(60 * 1024);
    });
    expect(fitResult("short")).toBe("short");
  });
});

describe("work handed to a paired computer", () => {
  async function givingLaptop() {
    const pair = await paired();
    const [computer] = pair.laptop.records.current().outgoing;
    assert(computer);
    const [reports = ""] = folderIds(pair.office, "reports");
    /** What the way does with the next requests: an answer lost on the way back, or nothing arriving at all. */
    const link = { state: "up" as "up" | "answer-lost" | "down" };
    const client = createOwnComputerJobClient({ send: async (id, request) => link.state === "down" ? null
      : await pair.laptop.sentOver(id, request).then((answer) => link.state === "answer-lost" ? null : answer) });
    const kept: string[] = [];
    const open = async () => {
      const given = await openGivenWork({
        client, computers: () => pair.laptop.records.current().outgoing, changed: () => undefined, namespace: pair.laptop.namespace,
        keepConversation: async (id, title) => { kept.push(`${id}: ${title}`); },
      });
      cleanups.push(given.dispose);
      return given;
    };
    const given = await open();
    const give = (text: string, folderId = reports) => given.give({ conversationId: "conversation", computerId: computer.id, folderId, text });
    const run = async (index = 0) => vi.waitFor(() => { const found = pair.office.runs[index]; assert(found); return found; });
    return { ...pair, computer, reports, link, kept, open, given, give, run };
  }

  it("knows the folders once they are permitted, and forgets the computer when the permission ends", async () => {
    const { office, computer, given, reports, link } = await givingLaptop();
    await given.check();
    expect(given.workers()).toEqual([]);
    await office.work.allow(computer.id, [reports]);
    await given.check();
    expect(given.workers()).toMatchObject([{ computerId: computer.id, name: "office", folders: [{ id: reports, name: "reports" }] }]);
    link.state = "down";
    await given.check();
    expect(given.workers()).toHaveLength(1);
    link.state = "up";
    await office.work.end(computer.id);
    await given.check();
    expect(given.workers()).toEqual([]);
  });

  it("follows a job from its conversation to its result, over a restart here", async () => {
    const { office, computer, given, give, reports, run, open, kept } = await givingLaptop();
    await office.work.allow(computer.id, [reports]);
    await given.check();
    await expect(give("Sum up June\nand July")).resolves.toEqual({ ok: true });
    expect(kept).toEqual(["conversation: Sum up June"]);
    expect(given.jobs("another conversation")).toEqual([]);
    given.dispose();
    const later = await open();
    expect(later.jobs("conversation")).toMatchObject([{ text: "Sum up June\nand July", computerName: "office", folder: { name: "reports" } }]);
    (await run()).end({ summary: "June: 12" });
    await vi.waitFor(() => expect(later.jobs("conversation")[0]?.job).toMatchObject({ phase: "done", result: "June: 12" }), 10_000);
    const [job] = later.jobs("conversation");
    await expect(later.close(job?.id ?? "")).resolves.toBe(true);
    expect((await open()).jobs("conversation")).toEqual([]);
  });

  it("asks again when the answer was lost, and the job still runs once", async () => {
    const { office, computer, given, give, reports, run, link, open } = await givingLaptop();
    await office.work.allow(computer.id, [reports]);
    await given.check();
    link.state = "answer-lost";
    await expect(give("Once")).resolves.toEqual({ ok: true });
    expect(given.jobs("conversation")).toMatchObject([{ job: null, reached: false }]);
    await run();
    given.dispose();
    link.state = "up";
    const later = await open();
    await vi.waitFor(() => expect(later.jobs("conversation")).toMatchObject([{ job: { phase: "running" }, reached: true }]), 20_000);
    expect(office.runs).toHaveLength(1);
  }, 30_000);

  it("keeps no card for work that was refused, and one that ends when the permission does", async () => {
    const { office, computer, given, give, reports, run } = await givingLaptop();
    await expect(give("Too early")).resolves.toEqual({ ok: false, error: "not-permitted" });
    await office.work.allow(computer.id, [reports]);
    await given.check();
    await expect(give("Elsewhere", "0".repeat(24))).resolves.toEqual({ ok: false, error: "not-permitted" });
    await expect(give("x".repeat(70 * 1024))).resolves.toEqual({ ok: false, error: "too-long" });
    expect(given.jobs("conversation")).toEqual([]);
    await give("Sum up June");
    await run();
    await office.work.end(computer.id);
    await vi.waitFor(() => expect(given.jobs("conversation")).toMatchObject([{ failure: "not-permitted" }]), 10_000);
    await expect(give("Again")).resolves.toEqual({ ok: false, error: "not-permitted" });
  });

  it("stops a job there, and gives the permission up from here, also while the other is off", async () => {
    const { office, computer, given, give, reports, run, link } = await givingLaptop();
    await office.work.allow(computer.id, [reports]);
    await given.check();
    await give("First");
    await run();
    const id = () => given.jobs("conversation").at(-1)?.id ?? "";
    await vi.waitFor(() => expect(given.jobs("conversation").at(-1)?.job?.phase).toBe("running"), 10_000);
    await expect(given.close(id())).resolves.toBe(false);
    await expect(given.stop(id())).resolves.toBe(true);
    expect(given.jobs("conversation").at(-1)?.job?.phase).toBe("stopped");
    link.state = "down";
    await expect(given.leave(computer.id)).resolves.toBe(true);
    expect(given.workers()).toEqual([]);
    expect(office.work.current()).toHaveLength(1);
    link.state = "up";
    // Told by itself, without anyone looking at the page.
    await vi.waitFor(() => expect(office.work.current()).toEqual([]), 25_000);
    expect(office.records.current().incoming).toHaveLength(1);
  }, 40_000);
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

describe("opening a paired computer", () => {
  /** What a browser view of the laptop sends, through the proxy that adds the login. */
  const browse = (port: number, path: string, headers: Record<string, string> = {}, method = "GET") =>
    new Promise<{ status: number; headers: IncomingHttpHeaders; body: string }>((resolve, reject) => {
      const sent = httpRequest({ port, host: "127.0.0.1", path, method, headers: { "tailscale-user-login": OWNER, ...headers } }, (res) => {
        let body = "";
        res.setEncoding("utf8").on("data", (part) => { body += part; }).on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      });
      sent.on("error", reject).end();
    });
  const navigation = { "sec-fetch-site": "none", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" };
  const fromPage = { "sec-fetch-site": "same-origin", "sec-fetch-mode": "cors", "sec-fetch-dest": "empty" };

  async function opened() {
    const pair = await paired();
    const id = pair.laptop.records.current().outgoing[0]?.id ?? "";
    const open = async () => {
      const result = await pair.laptop.sender.open(id);
      assert(result.ok);
      return new URL(result.url);
    };
    const enter = async () => {
      const url = await open();
      const entered = await browse(pair.office.port, `${url.pathname}${url.search}`, navigation);
      return { entered, cookie: entered.headers["set-cookie"]?.[0]?.split(";")[0] ?? "" };
    };
    return { ...pair, id, open, enter };
  }

  it("gives a session for a ticket, once, and keeps the pairing key out of the address", async () => {
    const { net, laptop, office, open } = await opened();
    const url = await open();
    expect(url.origin).toBe(net.originOf("office"));
    expect(url.href).not.toContain(laptop.key());
    const entered = await browse(office.port, `${url.pathname}${url.search}`, navigation);
    expect(entered).toMatchObject({ status: 303, headers: { location: "/environment/" } });
    expect(entered.headers["set-cookie"]?.[0]).toMatch(/^__Host-ave_environment=[\w-]{43}; Path=\/; Secure; HttpOnly; SameSite=Strict$/);
    expect((await browse(office.port, `${url.pathname}${url.search}`, navigation)).status).toBe(401);

    const cookie = entered.headers["set-cookie"]?.[0]?.split(";")[0] ?? "";
    expect((await browse(office.port, "/environment/", { ...navigation, cookie })).status).toBe(200);
    expect((await browse(office.port, "/environment/", navigation)).status).toBe(401);
  });

  it("asks once on the opened computer when it was paired before a card said what opening means", async () => {
    const net = tailnet();
    const laptop = await net.host("laptop");
    const office = await net.host("office");
    const { done, waiting } = await bothScreens(laptop, office);
    await office.receiver.allow(waiting.id);
    await done;
    const id = laptop.records.current().outgoing[0]?.id ?? "";
    const pairingId = office.records.current().incoming[0]?.id ?? "";
    await office.records.change({ incoming: office.records.current().incoming.map(({ environment: _asked, ...before }) => before) });
    expect(office.receiver.environmentRequest()).toBeNull();
    await expect(office.receiver.allowEnvironment(pairingId)).resolves.toBe(false);

    await expect(laptop.sender.open(id)).resolves.toEqual({ ok: false, error: "needs-consent" });
    expect(office.receiver.environmentRequest()).toEqual({ id: pairingId, name: "laptop" });
    expect(office.receiver.declineEnvironment(pairingId)).toBe(true);
    expect(office.receiver.environmentRequest()).toBeNull();

    await laptop.sender.open(id);
    await expect(office.receiver.allowEnvironment(pairingId)).resolves.toBe(true);
    expect(office.receiver.environmentRequest()).toBeNull();
    await expect(laptop.sender.open(id)).resolves.toMatchObject({ ok: true });
    expect((await office.reopen()).current().incoming).toMatchObject([{ id: pairingId, environment: true }]);
  });

  it("refuses a wrong key, another account, another origin and a call without the page token", async () => {
    const { ask, office, open, enter } = await opened();
    expect((await ask("A".repeat(43), "/tailnet/v4/peers/open")).status).toBe(401);
    const url = await open();
    const address = `${url.pathname}${url.search}`;
    expect((await browse(office.port, address, { ...navigation, "tailscale-user-login": "someone@example.test" })).status).toBe(403);
    expect((await browse(office.port, address, { ...navigation, "sec-fetch-site": "cross-site" })).status).toBe(403);

    const { cookie } = await enter();
    const page = await browse(office.port, "/environment/", { ...navigation, cookie });
    const { pageToken } = JSON.parse(page.body) as { pageToken: string };
    const call = (headers: Record<string, string>) => browse(office.port, "/environment/call", { cookie, ...headers }, "POST").then(({ status }) => status);
    expect(await call({ ...fromPage, "x-ave-page": pageToken })).toBe(200);
    expect(await call(fromPage)).toBe(403);
    expect(await call({ ...fromPage, "sec-fetch-site": "cross-site", "x-ave-page": pageToken })).toBe(403);
    expect(await call({ ...fromPage, origin: "https://elsewhere.example", "x-ave-page": pageToken })).toBe(403);
  });

  it("takes the voucher for a press from the other computer's main process alone", async () => {
    const { office, enter } = await opened();
    const { cookie } = await enter();
    const press = (headers: Record<string, string>, path = "pressed", method = "POST") =>
      browse(office.port, `/environment/${path}`, { cookie, ...headers }, method).then(({ status }) => status);
    const fromMain = { "sec-fetch-site": "none", "sec-ave-press": "1" };
    expect(await press(fromMain)).toBe(200);
    // A page can send neither; without the session, for another path or as a page's own request it opens nothing.
    expect(await press({ "sec-fetch-site": "none" })).toBe(403);
    expect(await press({ ...fromMain, ...fromPage })).toBe(403);
    expect(await press(fromMain, "call")).toBe(403);
    expect(await press({ ...fromMain, cookie: "" })).toBe(401);
  });

  it.each(["here", "there"])("ends with the pairing, cut off %s", async (side) => {
    const { laptop, office, id, enter } = await opened();
    const { cookie } = await enter();
    if (side === "here") await office.receiver.cut(office.records.current().incoming[0]?.id ?? "", "here");
    else await laptop.sender.cut(id);
    await vi.waitFor(() => expect(office.records.current().incoming).toEqual([]));
    expect((await browse(office.port, "/environment/", { ...navigation, cookie })).status).toBe(401);
    await expect(laptop.sender.open(id)).resolves.toEqual({ ok: false, error: "not-paired" });
  });

  it.each(["the pairing is cut", "sharing is switched off", "another view takes over"])("ends a running answer when %s", async (cause) => {
    const { office, enter } = await opened();
    const { cookie } = await enter();
    const ended = new Promise<string>((resolve, reject) => {
      httpRequest({ port: office.port, host: "127.0.0.1", path: "/environment/events", headers: { "tailscale-user-login": OWNER, cookie, ...fromPage } }, (res) => {
        res.once("data", () => {
          if (cause === "the pairing is cut") void office.receiver.cut(office.records.current().incoming[0]?.id ?? "", "here");
          else if (cause === "sharing is switched off") office.server.reduceCapabilities({ controllerEnabled: false, pairedSharingEnabled: false, webEnabled: false });
          else void enter();
        });
        res.on("close", () => resolve(cause)).on("error", () => undefined);
      }).on("error", reject).end();
    });
    await expect(ended).resolves.toBe(cause);
    expect((await browse(office.port, "/environment/", { ...navigation, cookie })).status).not.toBe(200);
  });

  it("refuses a call whose pairing ended while its body arrived", async () => {
    const { office, enter } = await opened();
    const { cookie } = await enter();
    const { pageToken } = JSON.parse((await browse(office.port, "/environment/", { ...navigation, cookie })).body) as { pageToken: string };
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const sent = httpRequest({
        port: office.port, host: "127.0.0.1", path: "/environment/call", method: "POST",
        headers: { "tailscale-user-login": OWNER, cookie, "x-ave-page": pageToken, ...fromPage },
      }, (res) => { res.resume(); resolve(res.statusCode); }).on("error", reject);
      sent.write("half");
      setTimeout(() => void office.receiver.cut(office.records.current().incoming[0]?.id ?? "", "here").then(() => sent.end(" and half")), 50);
    });
    expect(status).toBe(401);
  });

  it("is refused while this computer has no address", async () => {
    const { office, laptop, id } = await opened();
    office.address.origin = null;
    await expect(laptop.sender.open(id)).resolves.toEqual({ ok: false, error: "not-available" });
  });

  it("reads the address of this computer again while there is none, and when asked", async () => {
    const list = { value: null as { self: { origin: string } } | null };
    const address = createOwnComputerAddress(async () => list.value as never);
    expect(address.known()).toBeNull();
    await expect(address.read()).resolves.toBeNull();
    list.value = { self: { origin: "https://office.example.ts.net" } };
    expect(address.known()).toBeNull();
    await vi.waitFor(() => expect(address.known()).toBe("https://office.example.ts.net"));
    list.value = { self: { origin: "https://renamed.example.ts.net" } };
    await expect(address.read()).resolves.toBe("https://renamed.example.ts.net");
    expect(address.known()).toBe("https://renamed.example.ts.net");
  });

  it("is not available while nothing answers there", async () => {
    const net = tailnet();
    const laptop = await net.host("laptop");
    const office = await net.host("office", { environment: false });
    const { done, waiting } = await bothScreens(laptop, office);
    await office.receiver.allow(waiting.id);
    await done;
    await expect(laptop.sender.open(laptop.records.current().outgoing[0]?.id ?? "")).resolves.toEqual({ ok: false, error: "not-available" });
    expect((await browse(office.port, "/environment/")).status).toBe(404);
  });
});
