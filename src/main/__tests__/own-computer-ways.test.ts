/** The computer that hands work over, put together as the app does it, with another computer that it reaches over both ways. */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, assert, describe, expect, it, vi } from "vitest";
import { setupCommittedAveHome } from "../../__tests__/support/committed-ave-home.js";
import { NO_REMOTE_ENVIRONMENTS } from "../../__tests__/support/no-remote-environments.js";
import type { SecretEncryption } from "../../data/secret-document-store.js";
import { createHostSecretStore } from "../../lib/host-secret-store.js";
import type { SecretStore } from "../../lib/protected-secret-store.js";
import { A2ATaskState } from "../../shared/a2a.js";
import { aveHome } from "../../shared/ave-home.js";
import { createOwnComputerJobAgent } from "../own-computer-job-agent.js";
import type { OwnComputerJob, OwnComputerJobs } from "../own-computer-jobs.js";
import { createOwnComputerTunnel, type OwnComputerTunnelHost } from "../own-computer-tunnel.js";
import { createOwnComputers } from "../own-computers.js";

const { overTailscale, overTunnel, list } = vi.hoisted(() => ({
  overTailscale: vi.fn(async (_origin: string, _request: { readonly path: string }): Promise<null> => null),
  overTunnel: vi.fn(async (_origin: string, _action: string, _body: Buffer): Promise<{ status: number; body: Buffer } | null> => null),
  list: vi.fn(async () => {
    const office = { nodeId: "n1", name: "office", online: true, origin: "https://office.example.ts.net" };
    return { self: { ...office, nodeId: "n0", name: "laptop" }, others: [office] };
  }),
}));
vi.mock("../app-quit.js", () => ({ registerShutdownHook: () => undefined }));
vi.mock("../own-computer-list.js", () => ({ readOwnComputers: list }));
vi.mock("../own-computer-client.js", () => ({ requestOwnComputer: overTailscale, sendToOwnComputer: async () => null, postToTunnel: overTunnel }));

const FOLDER = { id: "0f".repeat(12), name: "reports", path: "D:/work/reports" };
const encryption: SecretEncryption = {
  isAsyncEncryptionAvailable: async () => true,
  getSelectedStorageBackend: () => "unknown",
  encryptStringAsync: async (value) => Buffer.from(value),
  decryptStringAsync: async (value) => ({ shouldReEncrypt: false, result: value.toString() }),
};
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  overTailscale.mockClear();
});
setupCommittedAveHome("own-computer-ways-");

const hostOf = (computerName: string, start?: OwnComputerTunnelHost["start"]): OwnComputerTunnelHost => ({
  computerName, isInstalled: () => true, stop: async () => undefined,
  start: start ?? (async ({ port }) => {
    overTunnel.mockImplementation(async (_origin, action, body) => {
      const response = await fetch(`http://127.0.0.1:${port}/ave/tunnel/v1/${action}`, { method: "POST", body: new Uint8Array(body) }).catch(() => null);
      return response && { status: response.status, body: Buffer.from(await response.arrayBuffer()) };
    });
    return { publicBaseUrl: `https://${computerName}.example.test`, stopped: new Promise(() => undefined) };
  }),
});

/** Takes one job at a time, which runs until the test ends. */
async function createOffice() {
  const kept = new Map<string, string>();
  const secrets: SecretStore = { read: (key) => kept.get(key) ?? null, write: (key, value) => { kept.set(key, value); } };
  const tunnel = createOwnComputerTunnel({ host: hostOf("office"), secrets: async () => secrets, folders: () => [FOLDER], changed: () => undefined });
  const taken: OwnComputerJob[] = [];
  const jobs = {
    async start(peer, folderId, messageId, text) {
      const job: OwnComputerJob = {
        id: crypto.randomUUID(), messageId, computerId: peer.id, folderId, computer: peer.name, folder: FOLDER.name, title: text, text,
        state: A2ATaskState.WORKING, updatedAt: 1, refused: [],
      };
      taken.push(job);
      return job;
    },
    list: (computerId) => taken.filter((job) => job.computerId === computerId),
  } satisfies Partial<OwnComputerJobs>;
  tunnel.way.receive(createOwnComputerJobAgent(jobs as unknown as OwnComputerJobs, tunnel.way.address, async (id) => tunnel.cut(id)));
  cleanups.push(() => tunnel.close());
  await expect(tunnel.open(1)).resolves.toBeNull();
  const line = () => {
    expect(tunnel.newKey([FOLDER.id])).toBe(true);
    const { key } = tunnel.state();
    assert(key);
    return key.line;
  };
  return { tunnel, taken, line };
}

/** Paired with the office over Tailscale already, where nobody answers. */
async function createLaptop(tunnelHost = hostOf("laptop", async () => ({ publicBaseUrl: "https://laptop.example.test", stopped: new Promise(() => undefined) }))) {
  const desk = crypto.randomUUID();
  const folder = join(aveHome(), "tailnet-sharing");
  mkdirSync(folder, { recursive: true });
  const files = {
    "own-computers.json": { version: 1, incoming: [], outgoing: [{ id: desk, nodeId: "n1", name: "office", pairedAt: 1 }] },
    "given-work.json": { version: 1, workers: [{ computerId: desk, name: "office", folders: [{ id: FOLDER.id, name: FOLDER.name }] }], jobs: [] },
  };
  for (const [name, content] of Object.entries(files)) writeFileSync(join(folder, name), JSON.stringify(content));
  (await createHostSecretStore(encryption)).write("own-computer-keys-v1", JSON.stringify({ [desk]: Buffer.alloc(32, 7).toString("base64url") }));
  const authorizer = { currentOwnerLogin: () => null, actorIdFor: () => "", probeOwnerIdentity: async () => null, subscribe: () => () => undefined };
  const computers = await createOwnComputers({
    authorizer: authorizer as unknown as NonNullable<Parameters<typeof createOwnComputers>[0]["authorizer"]>,
    ...NO_REMOTE_ENVIRONMENTS, encryption, tunnelHost, jobRunner: () => undefined, keepConversation: async () => undefined,
  });
  cleanups.push(() => computers.close());
  return { ...computers, desk };
}

async function connected() {
  const office = await createOffice();
  const laptop = await createLaptop();
  await expect(laptop.connect(office.line())).resolves.toEqual({ ok: true });
  await vi.waitFor(() => expect(laptop.given.workers()).toHaveLength(2));
  const [there] = laptop.tunnel?.state().outgoing ?? [];
  assert(there);
  const give = async (computerId: string) => {
    await expect(laptop.given.give({ conversationId: "c1", computerId, folderId: FOLDER.id, text: "Sum up June." })).resolves.toEqual({ ok: true });
    return laptop.given.jobs("c1").find((job) => job.computerId === computerId);
  };
  return { office, laptop, overNgrok: there.id, give };
}

describe("one computer over both ways", () => {
  it("is two entries, and each names its way", async () => {
    const { laptop, overNgrok } = await connected();
    const snapshot = await laptop.snapshot();
    expect(snapshot).toMatchObject({ tailscale: true, ngrok: { state: "closed", installed: true, failure: null, until: null, key: null, folders: [] } });
    expect(snapshot.outgoing).toEqual([
      expect.objectContaining({ id: laptop.desk, way: "tailscale", name: "office" }),
      { id: overNgrok, way: "ngrok", name: "office", state: "connected", origin: null },
    ]);
    expect(snapshot.workers.map(({ computerId, way }) => [computerId, way])).toEqual([[laptop.desk, "tailscale"], [overNgrok, "ngrok"]]);
  });

  it("does not try the other way when one gives no answer", async () => {
    const { office, laptop, overNgrok, give } = await connected();
    overTunnel.mockClear();
    await expect(give(laptop.desk)).resolves.toMatchObject({ job: null, reached: false });
    expect(overTailscale).toHaveBeenCalled();
    expect(overTunnel).not.toHaveBeenCalled();

    await office.tunnel.close();
    overTailscale.mockClear();
    await expect(give(overNgrok)).resolves.toMatchObject({ job: null, reached: false });
    expect(overTunnel).toHaveBeenCalled();
    expect(overTailscale).not.toHaveBeenCalled();
    expect(office.taken).toEqual([]);
  });

  it("asks for a running job every ten seconds over ngrok", async () => {
    const { overNgrok, give } = await connected();
    const timer = vi.spyOn(globalThis, "setTimeout");
    await expect(give(overNgrok)).resolves.toMatchObject({ job: { phase: "running" }, reached: true });
    const delays = timer.mock.calls.map(([, delay]) => delay);
    expect(delays).toContain(10_000);
    expect(delays).not.toContain(2_000);
  });

  it.each(["answers", "had cut this computer off before"])("loses its ngrok entry when this side gives the permission up and the other %s", async (then) => {
    const { office, laptop, overNgrok } = await connected();
    if (then !== "answers") expect(office.tunnel.cut(office.tunnel.state().incoming[0]?.id ?? "")).toBe(true);
    await expect(laptop.given.leave(overNgrok)).resolves.toBe(true);
    const { outgoing, workers } = await laptop.snapshot();
    expect(outgoing.map(({ id }) => id)).toEqual([laptop.desk]);
    expect(workers.map(({ computerId }) => computerId)).toEqual([laptop.desk]);
    expect(office.tunnel.state().incoming).toEqual([]);
  });

  describe("asks less often over ngrok", () => {
    const SECOND = 1_000;
    const MINUTE = 60 * SECOND;
    const OUTCOMES = [["nobody answers", null, MINUTE], ["the other refuses", 401, 15 * MINUTE]] as const;
    /** From here on the other computer gives only `status`, or no answer at all. */
    const answerOnly = (status: number | null) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      const answer = overTunnel.getMockImplementation();
      assert(answer);
      overTunnel.mockImplementation(async () => status === null ? null : { status, body: Buffer.alloc(0) });
      return () => { overTunnel.mockImplementation(answer); };
    };
    const expectNextAskAfter = async (wait: number) => {
      for (let round = 0; round < 2; round++) {
        overTunnel.mockClear();
        await vi.advanceTimersByTimeAsync(wait - SECOND);
        expect(overTunnel).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(SECOND);
        expect(overTunnel).toHaveBeenCalled();
      }
    };

    it.each(OUTCOMES)("for a job while %s", async (_when, status, wait) => {
      const { overNgrok, give } = await connected();
      answerOnly(status);
      await expect(give(overNgrok)).resolves.toMatchObject({ job: null, reached: false });
      await expectNextAskAfter(wait);
    });

    it.each(OUTCOMES)("for the folders while %s", async (_when, status, wait) => {
      const { laptop } = await connected();
      answerOnly(status);
      const look = async (time: number) => {
        for (let passed = 0; passed < time; passed += 5 * SECOND) {
          await vi.advanceTimersByTimeAsync(5 * SECOND);
          await laptop.snapshot();
        }
      };
      overTunnel.mockClear();
      await look(MINUTE + 15 * SECOND);
      expect(overTunnel).toHaveBeenCalled();
      overTunnel.mockClear();
      await look(wait - 20 * SECOND);
      expect(overTunnel).not.toHaveBeenCalled();
      await look(40 * SECOND);
      expect(overTunnel).toHaveBeenCalled();
    });

    it("for a permission given up while nobody answers", async () => {
      const { laptop, overNgrok } = await connected();
      const answerAgain = answerOnly(null);
      await expect(laptop.given.leave(overNgrok)).resolves.toBe(true);
      await expectNextAskAfter(MINUTE);
      vi.useRealTimers();
      answerAgain();
      await laptop.given.check(true);
      expect((await laptop.snapshot()).outgoing.map(({ id }) => id)).toEqual([laptop.desk]);
    });

    it.each(["opens the way here", "pairs again"])("but at once when the person %s", async (act) => {
      const { office, laptop, overNgrok, give } = await connected();
      const answerAgain = answerOnly(401);
      await give(overNgrok);
      vi.useRealTimers();
      answerAgain();
      if (act === "pairs again") await expect(laptop.connect(office.line())).resolves.toEqual({ ok: true });
      else await expect(laptop.openNgrok(1)).resolves.toBe(true);
      await vi.waitFor(() => expect(laptop.given.jobs("c1")).toMatchObject([{ job: { phase: "running" }, reached: true }]));
      expect(office.taken).toHaveLength(1);
    });
  });

  it("stays paired anew although an earlier giving up was never heard", async () => {
    const { office, laptop, overNgrok } = await connected();
    const answer = overTunnel.getMockImplementation();
    assert(answer);
    overTunnel.mockImplementation(async () => null);
    await expect(laptop.given.leave(overNgrok)).resolves.toBe(true);
    overTunnel.mockImplementation(answer);
    await expect(laptop.connect(office.line())).resolves.toEqual({ ok: true });
    await vi.waitFor(() => expect(laptop.given.workers().map(({ computerId }) => computerId)).toContain(overNgrok));
    expect((await laptop.snapshot()).outgoing).toContainEqual(expect.objectContaining({ id: overNgrok, state: "connected" }));
    expect(office.tunnel.state().incoming).toHaveLength(1);
  });

  it("is cut off one way only", async () => {
    const { laptop, overNgrok } = await connected();
    await expect(laptop.cut(overNgrok)).resolves.toBe(true);
    expect((await laptop.snapshot()).outgoing.map(({ id }) => id)).toEqual([laptop.desk]);
  });
});

it("says why the way over ngrok did not open, until it is tried again or given up", async () => {
  let fail: (error: Error) => void = () => undefined;
  const laptop = await createLaptop(hostOf("laptop", () => new Promise((_resolve, reject) => { fail = reject; })));
  const { tunnel } = laptop;
  assert(tunnel);
  const failure = async () => (await laptop.snapshot()).ngrok?.failure;
  const attempt = async (end: () => void) => {
    fail = () => undefined;
    const idle = fail;
    const opening = tunnel.open(1);
    await vi.waitFor(() => expect(fail).not.toBe(idle));
    await expect(laptop.snapshot()).resolves.toMatchObject({ ngrok: { state: "opening", failure: null } });
    end();
    await opening;
  };
  await attempt(() => fail(Object.assign(new Error("busy"), { code: "in-use", usedBy: "artifact-share" })));
  await expect(failure()).resolves.toEqual({ code: "in-use", usedBy: "artifact-share" });
  await attempt(() => {
    void tunnel.close();
    fail(new Error("stopped"));
  });
  await expect(failure()).resolves.toBeNull();
});
