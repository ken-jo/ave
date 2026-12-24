/** The computer that hands work over, put together as the app does it, with another computer that it reaches over both ways. */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleepForReal } from "node:timers/promises";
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
  overTunnel: vi.fn(async (_origin: string, _action: string, _body: Buffer): Promise<{ status: number; body: Buffer } | "gone" | null> => null),
  list: vi.fn(async () => {
    const office = { nodeId: "n1", name: "office", online: true, origin: "https://office.example.ts.net" };
    return { self: { ...office, nodeId: "n0", name: "laptop" }, others: [office] };
  }),
}));
vi.mock("../app-quit.js", () => ({ registerShutdownHook: () => undefined }));
vi.mock("../own-computer-list.js", () => ({ readOwnComputers: list }));
vi.mock("../own-computer-client.js", () => ({ requestOwnComputer: overTailscale, sendToOwnComputer: async () => null, postToTunnel: overTunnel }));

/** A save that finds its file held on Windows waits a moment and tries again. These tests stop the clock, but not for the disk. */
vi.mock("../../shared/abortable-deadline.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../shared/abortable-deadline.js")>(),
  sleep: (ms: number, signal?: AbortSignal) => sleepForReal(ms, undefined, { signal }),
}));
const writes = vi.hoisted(() => new Set<Promise<void>>());
vi.mock("../storage/feature-namespace.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../storage/feature-namespace.js")>();
  return {
    ...original,
    openFeatureNamespace: (...args: Parameters<typeof original.openFeatureNamespace>) => {
      const namespace = original.openFeatureNamespace(...args);
      const { writeJson } = namespace;
      return Object.assign(namespace, {
        writeJson: (name: string, value: unknown) => {
          const write = writeJson(name, value).finally(() => { writes.delete(write); });
          writes.add(write);
          return write;
        },
      });
    },
  };
});

/** A write goes to the Ave home of its moment, so one that is left over would land in the next test. One that waits for another starts right after it. */
async function writesEnded() {
  do {
    await Promise.allSettled(writes);
    await new Promise((resolve) => setImmediate(resolve));
  } while (writes.size > 0);
}

/** One write has taken four seconds on a Windows machine in CI. A test has several such waits. */
const WAIT_MS = 15_000;
vi.setConfig({ testTimeout: 4 * WAIT_MS, hookTimeout: 4 * WAIT_MS });
const eventually = <T>(check: () => T | Promise<T>) => vi.waitFor(check, WAIT_MS);

const FOLDER = { id: "0f".repeat(12), name: "reports", path: "D:/work/reports" };
const encryption: SecretEncryption = {
  isAsyncEncryptionAvailable: async () => true,
  getSelectedStorageBackend: () => "unknown",
  encryptStringAsync: async (value) => Buffer.from(value),
  decryptStringAsync: async (value) => ({ shouldReEncrypt: false, result: value.toString() }),
};
const cleanups: Array<() => unknown> = [];
// Before the clean-up below: the last one registered runs first, and it still needs the home.
setupCommittedAveHome("own-computer-ways-");
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  await writesEnded();
  vi.useRealTimers();
  vi.restoreAllMocks();
  account.isFixed = false;
  overTailscale.mockClear();
});

/** Another address at each opening, unless it is fixed; an address that is not the open one leads nowhere. */
const account = { isFixed: false, openings: 0 };
const hostOf = (computerName: string, start?: OwnComputerTunnelHost["start"]): OwnComputerTunnelHost => ({
  computerName, isInstalled: () => true, stop: async () => { overTunnel.mockImplementation(async () => "gone"); },
  start: start ?? (async ({ port }) => {
    const publicBaseUrl = `https://${computerName}${account.isFixed ? "" : `-${++account.openings}`}.example.test`;
    overTunnel.mockImplementation(async (origin, action, body) => {
      if (origin !== publicBaseUrl) return "gone";
      const response = await fetch(`http://127.0.0.1:${port}/ave/tunnel/v1/${action}`, { method: "POST", body: new Uint8Array(body) }).catch(() => null);
      return response && { status: response.status, body: Buffer.from(await response.arrayBuffer()) };
    });
    return { publicBaseUrl, stopped: new Promise(() => undefined) };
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
  await eventually(() => expect(laptop.given.workers()).toHaveLength(2));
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
      { id: overNgrok, way: "ngrok", name: "office", state: "connected", isOld: false, isGone: false, origin: null },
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

  describe("asks again over ngrok", () => {
    const SECOND = 1_000;
    const MINUTE = 60 * SECOND;
    /** From here on the other computer gives only `status`, or no answer at all. */
    const answerOnly = (status: number | null) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      const answer = overTunnel.getMockImplementation();
      assert(answer);
      overTunnel.mockImplementation(async () => status === null ? null : { status, body: Buffer.alloc(0) });
      return () => { overTunnel.mockImplementation(answer); };
    };
    /** At which seconds from now it is asked. `each` runs every second, as a page would. */
    const askedWithin = async (time: number, each: () => unknown = () => undefined) => {
      const from = Date.now();
      const asked: number[] = [];
      for (let passed = 0; passed < time; passed += SECOND) {
        overTunnel.mockClear();
        await each();
        await vi.advanceTimersByTimeAsync(SECOND);
        if (overTunnel.mock.calls.length > 0) asked.push((Date.now() - from) / SECOND);
      }
      return asked;
    };
    const gaps = (times: readonly number[]) => times.slice(1).map((time, at) => time - (times[at] ?? 0));

    it("soon for a job that waits, then every 15 seconds, and once a minute after some minutes", async () => {
      const { overNgrok, give } = await connected();
      answerOnly(null);
      await expect(give(overNgrok)).resolves.toMatchObject({ job: null, reached: false });
      expect((await askedWithin(MINUTE)).slice(0, 5)).toEqual([5, 15, 30, 45, 60]);
      await askedWithin(5 * MINUTE);
      expect(new Set(gaps(await askedWithin(5 * MINUTE)))).toEqual(new Set([60]));
    });

    it("after a quarter of an hour for a job that was refused", async () => {
      const { overNgrok, give } = await connected();
      answerOnly(401);
      await expect(give(overNgrok)).resolves.toMatchObject({ job: null, reached: false });
      await expect(askedWithin(30 * MINUTE)).resolves.toEqual([900, 1_800]);
    });

    it("while somebody looks at the connections, and no longer", async () => {
      const { laptop } = await connected();
      await eventually(async () => { await laptop.snapshot(); expect(laptop.tunnel?.state().outgoing[0]?.state).toBe("connected"); });
      answerOnly(null);
      // As the page does.
      let looks = 0;
      const look = async () => { if (looks++ % 15 === 0) await laptop.snapshot(); };
      const asked = await askedWithin(2 * MINUTE, look);
      expect(Math.max(...gaps(asked))).toBeLessThanOrEqual(15);
      await askedWithin(MINUTE);
      await expect(askedWithin(10 * MINUTE)).resolves.toEqual([]);
    });

    it("not at all when nothing waits and nobody looks", async () => {
      await connected();
      answerOnly(null);
      await askedWithin(MINUTE);
      await expect(askedWithin(10 * MINUTE)).resolves.toEqual([]);
    });

    it("for a permission given up while nobody answers", async () => {
      const { laptop, overNgrok } = await connected();
      const answerAgain = answerOnly(null);
      await expect(laptop.given.leave(overNgrok)).resolves.toBe(true);
      expect((await askedWithin(MINUTE)).slice(0, 3)).toEqual([5, 15, 30]);
      vi.useRealTimers();
      answerAgain();
      await laptop.given.check(true);
      expect((await laptop.snapshot()).outgoing.map(({ id }) => id)).toEqual([laptop.desk]);
    });

    it("and sends every waiting job once, as soon as that computer answers anything", async () => {
      const { office, laptop, overNgrok, give } = await connected();
      const answerAgain = answerOnly(401);
      await give(overNgrok);
      await give(overNgrok);
      answerAgain();
      vi.useRealTimers();
      // A new job is the answer here; the two that wait would have been asked for a quarter of an hour later.
      await give(overNgrok);
      await eventually(() => { expect(laptop.given.jobs("c1").every(({ job, reached }) => job !== null && reached)).toBe(true); });
      expect(office.taken).toHaveLength(3);
      expect(new Set(office.taken.map(({ messageId }) => messageId)).size).toBe(3);
    });

    it.each([null, 401])("at once when the person asks for it (after %s)", async (status) => {
      const { office, laptop, overNgrok, give } = await connected();
      const answerAgain = answerOnly(status);
      await give(overNgrok);
      answerAgain();
      vi.useRealTimers();
      await expect(laptop.given.askNow(overNgrok)).resolves.toBe(true);
      expect(laptop.given.jobs("c1")).toMatchObject([{ job: { phase: "running" }, reached: true }]);
      expect(office.taken).toHaveLength(1);
      await expect(laptop.given.askNow("unknown")).resolves.toBe(false);
    });

    it.each(["opens the way here", "pairs again"])("but at once when the person %s", async (act) => {
      const { office, laptop, overNgrok, give } = await connected();
      const answerAgain = answerOnly(401);
      await give(overNgrok);
      vi.useRealTimers();
      answerAgain();
      if (act === "pairs again") await expect(laptop.connect(office.line())).resolves.toEqual({ ok: true });
      else await expect(laptop.openNgrok(1)).resolves.toBe(true);
      await eventually(() => expect(laptop.given.jobs("c1")).toMatchObject([{ job: { phase: "running" }, reached: true }]));
      expect(office.taken).toHaveLength(1);
    });
  });

  describe("after the other computer closed and opened again", () => {
    const reopen = async (office: Awaited<ReturnType<typeof createOffice>>) => {
      await office.tunnel.close();
      await expect(office.tunnel.open(1)).resolves.toBeNull();
    };
    const renewalOf = ({ tunnel }: Awaited<ReturnType<typeof createOffice>>) => {
      expect(tunnel.newKey(null)).toBe(true);
      const { key } = tunnel.state();
      assert(key);
      expect(key.isRenewal).toBe(true);
      return key.line;
    };

    it("needs nothing at the same address", async () => {
      account.isFixed = true;
      const { office, laptop, overNgrok, give } = await connected();
      await office.tunnel.close();
      await give(overNgrok);
      await expect(office.tunnel.open(1)).resolves.toBeNull();
      expect(office.tunnel.state().moved).toEqual([]);
      await laptop.given.askNow(overNgrok);
      expect(laptop.given.jobs("c1")).toMatchObject([{ job: { phase: "running" }, reached: true }]);
      expect(office.taken).toHaveLength(1);
    });

    it("is renewed by a new key at another address: the same entry on both sides, and every waiting job goes there once", async () => {
      const { office, laptop, overNgrok, give } = await connected();
      const [before] = office.tunnel.state().incoming;
      assert(before);
      expect(office.tunnel.noticed(before.id)).toBe(true);
      await office.tunnel.close();
      await give(overNgrok);
      await give(overNgrok);
      expect((await laptop.snapshot()).outgoing.find(({ id }) => id === overNgrok)).toMatchObject({ state: "offline", isGone: true });
      expect((await laptop.snapshot()).workers.find(({ computerId }) => computerId === overNgrok)).toMatchObject({ isGone: true });
      await expect(office.tunnel.open(1)).resolves.toBeNull();
      expect(office.tunnel.state().moved).toEqual(["laptop"]);
      await laptop.given.askNow(overNgrok);
      expect(office.taken).toEqual([]);

      await expect(laptop.connect(renewalOf(office))).resolves.toEqual({ ok: true });
      await eventually(() => { expect(laptop.given.jobs("c1").every(({ job, reached }) => job !== null && reached)).toBe(true); });
      expect(laptop.given.jobs("c1").map(({ computerId }) => computerId)).toEqual([overNgrok, overNgrok]);
      expect(new Set(office.taken.map(({ messageId }) => messageId)).size).toBe(2);
      expect(office.taken).toHaveLength(2);
      const { incoming, moved, key } = office.tunnel.state();
      expect(incoming).toEqual([{ ...before, isNew: false, lastUsedAt: expect.any(Number) }]);
      expect({ moved, key }).toEqual({ moved: [], key: null });
      const { outgoing } = await laptop.snapshot();
      expect(outgoing.filter(({ way }) => way === "ngrok")).toMatchObject([{ id: overNgrok, name: "office", state: "connected", isGone: false }]);
    });

    it("tells of every opening at another address until that computer has the new one", async () => {
      const { office, laptop } = await connected();
      await reopen(office);
      await reopen(office);
      expect(office.tunnel.state().moved).toEqual(["laptop"]);
      await expect(laptop.connect(renewalOf(office))).resolves.toEqual({ ok: true });
      expect(office.tunnel.state().moved).toEqual([]);
      await reopen(office);
      expect(office.tunnel.state().moved).toEqual(["laptop"]);
    });

    it("gives a renewing key to nobody else, whatever name that one says", async () => {
      const { office } = await connected();
      await reopen(office);
      const { incoming } = office.tunnel.state();
      const kept = new Map<string, string>();
      const stranger = createOwnComputerTunnel({
        host: hostOf("laptop", () => Promise.reject(new Error("not opened"))), folders: () => [], changed: () => undefined,
        secrets: async () => ({ read: (name) => kept.get(name) ?? null, write: (name, value) => { kept.set(name, value); } }),
        post: overTunnel,
      });
      await expect(stranger.connect(renewalOf(office))).resolves.toBe("refused");
      expect(office.tunnel.state()).toMatchObject({ incoming, key: null, moved: ["laptop"] });
      expect(stranger.state().outgoing).toEqual([]);
    });

    it("makes no renewing key while no computer is connected", async () => {
      const office = await createOffice();
      expect(office.tunnel.newKey(null)).toBe(false);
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
    await eventually(() => expect(laptop.given.workers().map(({ computerId }) => computerId)).toContain(overNgrok));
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
    await eventually(() => expect(fail).not.toBe(idle));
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
