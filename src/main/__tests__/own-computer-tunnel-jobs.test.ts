import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, assert, describe, expect, it, vi } from "vitest";
import { setupCommittedAveHome } from "../../__tests__/support/committed-ave-home.js";
import { NO_REMOTE_ENVIRONMENTS } from "../../__tests__/support/no-remote-environments.js";
import { t } from "../../i18n/runtime.js";
import type { SecretStore } from "../../lib/protected-secret-store.js";
import { addAllowedDirectoryPersist, removeAllowedDirectoryPersist } from "../../permissions/permission-settings-store.js";
import { A2ATaskState } from "../../shared/a2a.js";
import { aveHome } from "../../shared/ave-home.js";
import { createOwnComputerJobClient } from "../own-computer-job-client.js";
import type { JobRunner } from "../own-computer-jobs.js";
import { createOwnComputerTunnel, type OwnComputerTunnelHost } from "../own-computer-tunnel.js";
import { TUNNEL_SESSION_LIFETIME_MS } from "../own-computer-tunnel-receiver.js";
import { createOwnComputers } from "../own-computers.js";

const { hooks, readOwnComputers, writes } = vi.hoisted(() => ({ hooks: [] as Array<() => void>, readOwnComputers: vi.fn(async () => null), writes: new Set<Promise<void>>() }));
vi.mock("../app-quit.js", () => ({ registerShutdownHook: (_name: string, stop: () => void) => { hooks.push(stop); } }));
vi.mock("../own-computer-list.js", () => ({ readOwnComputers }));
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

/** One write has taken four seconds on a Windows machine in CI, and a job starts only once that is on disk. A test has several such waits. */
const WAIT_MS = 15_000;
vi.setConfig({ testTimeout: 4 * WAIT_MS, hookTimeout: 4 * WAIT_MS });
const eventually = <T>(check: () => T | Promise<T>) => vi.waitFor(check, WAIT_MS);

const TASK = "Sum up June.";
/** Host name to loopback port: what a tunnel service does, without its TLS. */
const routes = new Map<string, number>();
const cleanups: Array<() => unknown> = [];
// Before the clean-up below: the last one registered runs first, and it still needs the home.
setupCommittedAveHome("own-computer-jobs-");
afterEach(async () => {
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  routes.clear();
  Object.assign(address, { office: "office.example.test", moves: false });
  hooks.length = 0;
});

/** The office gets another address at each opening once `moves` is set. */
const address = { office: "office.example.test", moves: false };
const hostOf = (computerName: string): OwnComputerTunnelHost => ({
  computerName, isInstalled: () => true,
  async start({ port }) {
    if (address.moves) address.office = `office-${routes.size + port}.example.test`;
    routes.set(address.office, port);
    return { publicBaseUrl: `https://${address.office}`, stopped: new Promise(() => undefined) };
  },
  async stop() { routes.delete(address.office); },
});

type Run = Parameters<JobRunner["runOwnComputerJob"]>[0] & { end(summary: string): void; fail(error: string): void; refuse(tool: string): void };

/** The computer that does the work, put together as the app does it; without an authorizer sharing over Tailscale is off. */
async function createOffice({ authorizer, canRun = true }: { readonly authorizer?: Parameters<typeof createOwnComputers>[0]["authorizer"]; readonly canRun?: boolean } = {}) {
  const paths: string[] = [];
  for (const name of ["shop-api", "reports"]) {
    mkdirSync(join(aveHome(), name), { recursive: true });
    const added = await addAllowedDirectoryPersist(join(aveHome(), name));
    paths.push(added.at(-1) ?? "");
  }
  const runs: Run[] = [];
  const now = { canRun, asks: false };
  const stopped: string[] = [];
  const runner: JobRunner = {
    runOwnComputerJob: (job, callbacks) => new Promise((resolve) => {
      const childSessionId = `child-${job.id}`;
      const outcome = { toolCallCount: 0, turnCount: 1, childSessionId, entries: [] };
      runs.push({
        ...job, refuse: (tool) => callbacks.onToolRefused?.(tool),
        end: (summary) => resolve({ ...outcome, summary, ok: true }), fail: (error) => resolve({ ...outcome, summary: error, ok: false, error }),
      });
      callbacks.onLinked?.({ childSessionId });
    }),
    stopOwnComputerJob(id) {
      stopped.push(id);
      runs.find((run) => run.id === id)?.end("too late");
    },
    listRunStatuses: () => now.asks ? [{ status: "waiting" } as ReturnType<JobRunner["listRunStatuses"]>[number]] : [],
  };
  const isAsyncEncryptionAvailable = vi.fn(async () => true);
  const computers = await createOwnComputers({
    authorizer,
    ...NO_REMOTE_ENVIRONMENTS,
    encryption: {
      isAsyncEncryptionAvailable,
      getSelectedStorageBackend: () => "unknown",
      encryptStringAsync: async (value) => Buffer.from(value),
      decryptStringAsync: async (value) => ({ shouldReEncrypt: false, result: value.toString() }),
    },
    jobRunner: () => now.canRun ? runner : undefined, tunnelHost: hostOf("office"), keepConversation: async () => undefined,
  });
  const { tunnel, close } = computers;
  assert(tunnel);
  cleanups.push(async () => {
    close();
    await tunnel.close();
    // A job that was just starting has its run only after this.
    await writesEnded();
    for (const run of runs) run.end("over");
    await eventually(() => expect(runs.filter((run) => run.authority.isCurrent())).toEqual([]));
    await writesEnded();
  });
  const saved = (id: string) => {
    const file: { jobs: Array<{ id: string; state: string }> } = JSON.parse(readFileSync(join(aveHome(), "tailnet-sharing", "own-computer-jobs.json"), "utf8"));
    return file.jobs.find((job) => job.id === id);
  };
  return { ...computers, tunnel, runs, now, stopped, paths, saved, isAsyncEncryptionAvailable };
}

/** The computer that hands work over, with everything it puts on the wire. */
function createLaptop(kept = new Map<string, string>()) {
  const secrets: SecretStore = { read: (key) => kept.get(key) ?? null, write: (key, value) => { kept.set(key, value); } };
  const wire: Array<{ readonly action: string; readonly sent: Buffer; readonly status: number; readonly answer: Buffer }> = [];
  const net = { pretendRefusal: false, offset: 0 };
  const post = async (action: string, body: Buffer, hostname = address.office) => {
    const response = await fetch(`http://127.0.0.1:${routes.get(hostname) ?? 1}/ave/tunnel/v1/${action}`, { method: "POST", body: new Uint8Array(body) }).catch(() => null);
    return response && { status: response.status, body: Buffer.from(await response.arrayBuffer()) };
  };
  const tunnel = createOwnComputerTunnel({
    secrets: async () => secrets, folders: () => [], changed: () => undefined, host: hostOf("laptop"), now: () => Date.now() + net.offset,
    async post(origin, action, body) {
      const answer = await post(action, body, new URL(origin).hostname);
      if (!answer) return null;
      wire.push({ action, sent: body, status: answer.status, answer: answer.body });
      if (action !== "message" || !net.pretendRefusal) return answer;
      net.pretendRefusal = false;
      return { status: 401, body: Buffer.alloc(0) };
    },
  });
  cleanups.push(() => tunnel.close());
  return { tunnel, kept, wire, net, post, sent: createOwnComputerJobClient(tunnel.way) };
}

const connected = () => connectedAfter(() => undefined);

async function connectedAfter(started: (office: Awaited<ReturnType<typeof createOffice>>) => void) {
  const office = await createOffice();
  started(office);
  const laptop = createLaptop();
  const folders = office.tunnel.state().folders;
  const [shop, reports] = ["shop-api", "reports"].map((name) => folders.find((folder) => folder.name === name));
  assert(shop && reports);
  const pair = async (...chosen: Array<{ readonly id: string }>) => {
    expect(office.tunnel.newKey(chosen.map(({ id }) => id))).toBe(true);
    const { key } = office.tunnel.state();
    assert(key);
    await expect(laptop.tunnel.connect(key.line)).resolves.toBe("paired");
  };
  await expect(office.tunnel.open(1)).resolves.toBeNull();
  await pair(shop, reports);
  const [there] = laptop.tunnel.state().outgoing;
  assert(there);
  const { id } = there;
  const send = (messageId = "m1", folder = reports) => laptop.sent.send(id, folder.id, messageId, TASK);
  const start = async () => {
    const answer = await send();
    assert(answer.ok, JSON.stringify(answer));
    const { job } = answer;
    const run = await eventually(() => { const found = office.runs.find((entry) => entry.id === job.id); assert(found); return found; });
    expect(run.authority.isCurrent()).toBe(true);
    return { job, run, read: () => laptop.sent.read(id, reports.id, job.id) };
  };
  return { office, laptop, id, shop, reports, pair, send, start };
}
type Sides = Awaited<ReturnType<typeof connected>>;

describe("own computers while sharing over Tailscale is off", () => {
  it("asks nothing of Tailscale, listens only once opened, and keeps what was agreed over Tailscale for later", async () => {
    const folder = join(aveHome(), "tailnet-sharing");
    mkdirSync(folder, { recursive: true });
    const [mac, desk] = [crypto.randomUUID(), crypto.randomUUID()];
    const given = { id: "g1", conversationId: "c1", computerId: desk, computerName: "desk", folder: { id: "f1", name: "reports" }, text: TASK, createdAt: 1, job: null, reached: false };
    const agreed = {
      "own-computers.json": { version: 1, incoming: [{ id: mac, nodeId: "n1", name: "mac", actorId: `tailnet:${"a".repeat(64)}`, keyDigest: "b".repeat(64), pairedAt: 1, lastUsedAt: Date.now() }], outgoing: [{ id: desk, nodeId: "n2", name: "desk", pairedAt: 1 }] },
      "work-permissions.json": { version: 1, permissions: [{ computerId: mac, way: "tailscale", folders: [join(aveHome(), "reports")], allowedAt: 1 }] },
      "given-work.json": { version: 1, workers: [{ computerId: desk, name: "desk", folders: [given.folder] }], jobs: [given] },
    };
    for (const [name, content] of Object.entries(agreed)) writeFileSync(join(folder, name), JSON.stringify(content));

    const office = await createOffice();
    await expect(office.snapshot()).resolves.toMatchObject({ available: null, outgoing: [], incoming: [], work: [], workers: [], asking: null, request: null });
    expect(office.tunnel.state().state).toBe("closed");
    expect(routes.size).toBe(0);
    await expect(office.tunnel.open(1)).resolves.toBeNull();
    expect(routes.size).toBe(1);
    office.ask("n2");
    await expect(office.cut(mac)).resolves.toBe(false);
    expect(office.given.jobs("c1")).toEqual([given]);
    expect(office.work.current()).toEqual(agreed["work-permissions.json"].permissions);
    expect(readOwnComputers).not.toHaveBeenCalled();
    for (const [name, content] of Object.entries(agreed)) expect(JSON.parse(readFileSync(join(folder, name), "utf8")), name).toEqual(content);
  });

  it.each(["starts once sharing is on again", "ends when the pairing is cut", "ends when the permission is taken back"])("keeps a job that waits as it is until it %s", async (then) => {
    const first = await createOffice();
    const folder = first.work.projects().find(({ name }) => name === "reports");
    assert(folder);
    first.close();
    const mac = crypto.randomUUID();
    const job = {
      id: crypto.randomUUID(), messageId: "m1", computerId: mac, folderId: folder.id, computer: "mac", folder: folder.name, title: TASK, text: TASK,
      state: A2ATaskState.SUBMITTED, updatedAt: 1, refused: [],
    };
    const agreed = {
      "own-computers.json": { version: 1, incoming: [{ id: mac, nodeId: "n1", name: "mac", actorId: `tailnet:${"a".repeat(64)}`, keyDigest: "b".repeat(64), pairedAt: 1, lastUsedAt: Date.now() }], outgoing: [] },
      "work-permissions.json": { version: 1, permissions: [{ computerId: mac, way: "tailscale", folders: [folder.path], allowedAt: 1 }] },
      "own-computer-jobs.json": { version: 1, jobs: [job] },
    };
    mkdirSync(join(aveHome(), "tailnet-sharing"), { recursive: true });
    for (const [name, content] of Object.entries(agreed)) writeFileSync(join(aveHome(), "tailnet-sharing", name), JSON.stringify(content));

    const off = await createOffice();
    // The other way opens and closes in the meantime.
    await expect(off.tunnel.open(1)).resolves.toBeNull();
    await off.tunnel.close();
    expect((await off.snapshot()).jobs).toMatchObject([{ id: job.id, state: "waiting" }]);
    expect(off.runs).toEqual([]);
    expect(off.saved(job.id)).toEqual(job);
    const cutHere = { state: A2ATaskState.CANCELED, note: t("ownComputerJob.cut") };
    if (then === "ends when the permission is taken back") {
      await expect(off.work.end(mac)).resolves.toBe(true);
      await eventually(() => expect(off.saved(job.id)).toMatchObject(cutHere));
      return;
    }
    off.close();

    const isCut = then === "ends when the pairing is cut";
    const authorizer = { currentOwnerLogin: () => null, actorIdFor: () => "", probeOwnerIdentity: async () => null, subscribe: () => () => undefined };
    const on = await createOffice({ authorizer: authorizer as unknown as NonNullable<Parameters<typeof createOffice>[0]>["authorizer"], canRun: !isCut });
    if (isCut) {
      expect(on.saved(job.id)).toEqual(job);
      await expect(on.cut(mac)).resolves.toBe(true);
      await eventually(() => expect(on.saved(job.id)).toMatchObject(cutHere));
    } else {
      await eventually(() => expect(on.runs).toMatchObject([{ id: job.id, text: TASK, projectRoot: folder.path }]));
      expect(on.runs[0]?.authority.isCurrent()).toBe(true);
    }
  });

  it("opens the secret store when the way is first used, and at the start only for a stored pairing", async () => {
    const folder = join(aveHome(), "secrets");
    const { office, laptop, id } = await connectedAfter((unused) => {
      expect(unused.isAsyncEncryptionAvailable).not.toHaveBeenCalled();
      // Only on Windows does a start of Ave itself make the folder, empty.
      expect(existsSync(folder) ? readdirSync(folder) : []).toEqual([]);
    });
    expect(office.isAsyncEncryptionAvailable).toHaveBeenCalledOnce();
    expect(laptop.tunnel.state().outgoing).toHaveLength(1);
    office.close();
    await office.tunnel.close();

    const again = await createOffice();
    expect(again.isAsyncEncryptionAvailable).toHaveBeenCalledOnce();
    expect(again.tunnel.state().incoming).toMatchObject([{ id, name: "laptop" }]);
  });
});

describe("jobs over the tunnel", () => {
  it("are permitted by the pairing, which the page can see, confirm and end", async () => {
    const { office, id, reports } = await connected();
    const folders = ["shop-api", "reports"];
    const { ngrok, incoming, work, tailscale } = await office.snapshot();
    expect(tailscale).toBe(false);
    expect(ngrok).toMatchObject({ state: "open", failure: null, key: null });
    expect(ngrok?.folders).toContainEqual({ id: reports.id, name: "reports" });
    expect(incoming).toEqual([{ id, way: "ngrok", name: "laptop", lastUsedAt: expect.any(Number), isNew: true, use: null, folders: expect.arrayContaining(folders) }]);
    expect(work).toEqual([{ computerId: id, way: "ngrok", folders: expect.arrayContaining(folders) }]);
    expect(office.tunnel.noticed(id)).toBe(true);
    expect((await office.snapshot()).incoming).toMatchObject([{ id, isNew: false }]);
    await expect(office.endWork(id)).resolves.toBe(true);
    await expect(office.snapshot()).resolves.toMatchObject({ incoming: [], work: [] });
  });

  it("hands a job over sealed, runs it in its folder and brings the result back", async () => {
    const { laptop, id, shop, reports, start } = await connected();
    await expect(laptop.sent.folders(id)).resolves.toEqual([shop, reports].map(({ id: folderId, name }) => ({ id: folderId, name })));
    const { run, read } = await start();
    expect(run).toMatchObject({ projectRoot: reports.path, text: TASK, title: `laptop: ${TASK}` });
    await expect(read()).resolves.toMatchObject({ ok: true, job: { phase: "running" } });
    run.end("June: 12");
    await eventually(async () => expect(await read()).toMatchObject({ ok: true, job: { phase: "done", result: "June: 12" } }));
    const passed = Buffer.concat(laptop.wire.flatMap(({ sent, answer }) => [sent, answer])).toString("latin1");
    for (const word of [TASK, "June: 12", "a2a", reports.id, "reports"]) expect(passed).not.toContain(word);
  });

  it("starts one message once: sent twice, delivered twice, in a later session and after a new opening", async () => {
    const { office, laptop, send, start } = await connected();
    const { job } = await start();
    const same = { ok: true, job: { id: job.id } };
    await expect(send()).resolves.toMatchObject(same);
    laptop.net.pretendRefusal = true;
    await expect(send()).resolves.toMatchObject(same);
    const sessions = () => laptop.wire.filter(({ action }) => action === "session").length;
    const before = sessions();
    laptop.net.offset = TUNNEL_SESSION_LIFETIME_MS;
    await expect(send()).resolves.toMatchObject(same);
    expect(sessions()).toBe(before + 1);
    await office.tunnel.close();
    await office.tunnel.open(1);
    await expect(send()).resolves.toMatchObject({ ok: true, job: { id: job.id, phase: "stopped" } });
    expect(office.runs).toHaveLength(1);
  });

  const phases = ["waits", "runs", "asks"] as const;
  /** A job of the laptop that has come this far, as the laptop sees it. */
  async function jobThat(phase: typeof phases[number]) {
    const sides = await connected();
    const { office, laptop, id, reports, send } = sides;
    office.now.canRun = phase !== "waits";
    office.now.asks = phase === "asks";
    const answer = await send();
    assert(answer.ok);
    const { job } = answer;
    const read = () => laptop.sent.read(id, reports.id, job.id);
    const seen = { phase: phase === "waits" ? "waiting" : "running", ...(phase === "asks" && { note: t("ownComputerJob.asking") }) };
    await eventually(async () => expect(await read()).toMatchObject({ ok: true, job: seen }));
    await eventually(() => expect(office.runs).toHaveLength(phase === "waits" ? 0 : 1));
    office.now.canRun = true;
    return { ...sides, job, read };
  }

  const ends: Array<[string, string, (sides: Sides) => unknown, "closed"?]> = [
    ["a new pairing withdraws its folder", "folder-gone", ({ pair, shop }) => pair(shop)],
    ["its project is removed from Ave", "folder-gone", ({ reports }) => removeAllowedDirectoryPersist(reports.path)],
    ["the computer is cut off", "no-answer", ({ office, id }) => office.tunnel.cut(id)],
    ["the other computer cuts the connection", "not-paired", ({ laptop, id }) => laptop.tunnel.cut(id)],
    ["the other computer gives the permission up", "no-answer", ({ laptop, id }) => expect(laptop.sent.leave(id)).resolves.toBe(true)],
    ["the way closes", "no-answer", ({ office }) => office.tunnel.close(), "closed"],
    ["the time is over", "no-answer", () => { vi.advanceTimersByTime(60 * 60_000 + 10_000); }, "closed"],
  ];
  it.each(phases.flatMap((phase) => ends.map(([name, heard, endIt, why = "cut"]) => ({ phase, name, heard, endIt, why }))))("ends a job that $phase when $name", async ({ phase, heard, endIt, why }) => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    const sides = await jobThat(phase);
    const { office, job, read } = sides;
    await endIt(sides);
    await eventually(() => expect(office.saved(job.id)).toMatchObject({ state: A2ATaskState.CANCELED, note: t(`ownComputerJob.${why}`), text: "" }));
    expect(office.runs.map(({ authority }) => authority.isCurrent())).toEqual(phase === "waits" ? [] : [false]);
    expect(office.stopped).toEqual(phase === "waits" ? [] : [job.id]);
    await writesEnded();
    expect(JSON.stringify(office.saved(job.id))).not.toContain("too late");
    await expect(read()).resolves.toEqual({ ok: false, error: heard });
  });

  it("tells the other computer that the connection was closed, once it is open again without a new key", async () => {
    const { office, read, send } = await jobThat("runs");
    await office.tunnel.close();
    await office.tunnel.open(1);
    await expect(read()).resolves.toMatchObject({ ok: true, job: { phase: "stopped", note: t("ownComputerJob.closed") } });
    await expect(send("m2")).resolves.toMatchObject({ ok: true });
    await eventually(() => expect(office.runs).toHaveLength(2));
    expect(office.runs[1]?.authority.isCurrent()).toBe(true);
  });

  it("reports the true end of a job at a new address, and starts none twice", async () => {
    address.moves = true;
    const { office, laptop, id, read, send, reports } = await jobThat("runs");
    await office.tunnel.close();
    await office.tunnel.open(1);
    await expect(read()).resolves.toEqual({ ok: false, error: "no-answer" });
    expect(office.tunnel.newKey(null)).toBe(true);
    await expect(laptop.tunnel.connect(office.tunnel.state().key?.line ?? "")).resolves.toBe("paired");
    expect(laptop.tunnel.state().outgoing.map((computer) => computer.id)).toEqual([id]);
    const ended = { ok: true, job: { phase: "stopped", note: t("ownComputerJob.closed") } };
    await expect(read()).resolves.toMatchObject(ended);
    // Handed over a second time because its answer was lost.
    await expect(send()).resolves.toMatchObject(ended);
    expect(office.runs).toHaveLength(1);
    expect(office.tunnel.state().incoming).toMatchObject([{ id, folders: expect.arrayContaining([reports.name]) }]);
  });

  it.each(phases)("ends a job that %s when the app quits, and says so", async (phase) => {
    const { office, job, read } = await jobThat(phase);
    office.close();
    for (const hook of hooks) hook();
    await eventually(() => expect(office.saved(job.id)).toMatchObject({ state: A2ATaskState.CANCELED, note: t("ownComputerJob.interrupted"), text: "" }));
    expect(office.runs.map(({ authority }) => authority.isCurrent())).toEqual(phase === "waits" ? [] : [false]);
    await expect(read()).resolves.toEqual({ ok: false, error: "no-answer" });
  });

  it("says that Ave was closed of a job that still waited when Ave ended without quitting", async () => {
    const { office, job } = await jobThat("waits");
    expect(office.saved(job.id)).toMatchObject({ state: A2ATaskState.SUBMITTED });
    const again = await createOffice();
    await eventually(() => expect(again.saved(job.id)).toMatchObject({ state: A2ATaskState.CANCELED, note: t("ownComputerJob.interrupted"), text: "" }));
    expect(again.runs).toHaveLength(0);
  });

  it.each(phases)("keeps a job that %s when the computer that sent it quits, and answers it after its restart", async (phase) => {
    const { office, laptop, id, reports, job } = await jobThat(phase);
    for (const hook of hooks.splice(1)) hook();
    await laptop.tunnel.close();
    const again = createLaptop(laptop.kept);
    await again.tunnel.load();
    await expect(again.sent.send(id, reports.id, "m1", TASK)).resolves.toMatchObject({ ok: true, job: { id: job.id } });
    if (phase === "waits") await again.sent.send(id, reports.id, "m2", TASK);
    const run = await eventually(() => { const found = office.runs.find((entry) => entry.id === job.id); assert(found); return found; });
    expect(run.authority.isCurrent()).toBe(true);
    run.end("June: 12");
    await eventually(async () => expect(await again.sent.read(id, reports.id, job.id)).toMatchObject({ ok: true, job: { phase: "done", result: "June: 12" } }));
    expect(office.runs.filter((entry) => entry.id === job.id)).toHaveLength(1);
  });

  it.each(phases)("stops a job that %s when the computer that sent it asks", async (phase) => {
    const { office, laptop, id, reports, job } = await jobThat(phase);
    await expect(laptop.sent.stop(id, reports.id, job.id)).resolves.toMatchObject({ ok: true, job: { phase: "stopped" } });
    expect(office.runs.map(({ authority }) => authority.isCurrent())).toEqual(phase === "waits" ? [] : [false]);
    expect(office.stopped).toEqual(phase === "waits" ? [] : [job.id]);
  });

  it("tells the sender of a refused step and of a failure in fixed words, without a path or a name", async () => {
    const { office, start } = await connected();
    const { job, run, read } = await start();
    run.refuse("read_file");
    run.fail(`EACCES: permission denied, open '${join(office.paths[0] ?? "", "secret.txt")}'`);
    await eventually(async () => expect(await read()).toEqual({ ok: true, job: { id: job.id, phase: "failed", note: t("ownComputerJob.failed"), refused: ["read_file"], result: null } }));
  });

  it("does not carry a stopped job on when its project comes back or the way opens again", async () => {
    const { office, reports, start, send } = await connected();
    const { run, read } = await start();
    await removeAllowedDirectoryPersist(reports.path);
    await addAllowedDirectoryPersist(reports.path);
    expect(run.authority.isCurrent()).toBe(false);
    await expect(read()).resolves.toMatchObject({ ok: true, job: { phase: "stopped" } });
    const next = await send("m2");
    assert(next.ok);
    await eventually(() => expect(office.runs).toHaveLength(2));
    await office.tunnel.close();
    await office.tunnel.open(1);
    expect(office.runs[1]?.authority.isCurrent()).toBe(false);
    await expect(send("m2")).resolves.toMatchObject({ ok: true, job: { id: next.job.id, phase: "stopped" } });
    expect(office.runs).toHaveLength(2);
  });

  it("refuses a repeated, a changed and a made-up message, and starts nothing for them", async () => {
    const { office, laptop, start } = await connected();
    await start();
    const recorded = laptop.wire.findLast(({ action }) => action === "message")?.sent;
    assert(recorded);
    const changed = Buffer.from(recorded);
    changed.writeUInt8(changed.readUInt8(changed.length - 1) ^ 1, changed.length - 1);
    for (const message of [recorded, changed, Buffer.from(JSON.stringify({ method: "POST", path: "/a2a" })), Buffer.alloc(0)]) {
      await expect(laptop.post("message", message)).resolves.toEqual({ status: 401, body: Buffer.alloc(0) });
    }
    expect(office.runs).toHaveLength(1);
  });

  it("refuses every path and method that is not agreed", async () => {
    const { office, laptop, id, shop, reports } = await connected();
    const ask = async (method: "GET" | "POST", path: string) => (await laptop.tunnel.way.send(id, { method, path, body: {} }))?.status;
    for (const path of ["/", "/a2a", "/tailnet/v4/admin", `/a2a/${reports.id}/files`, `/a2a/${"0".repeat(24)}`, `/a2a/${reports.id}/../${shop.id}`]) await expect(ask("POST", path), path).resolves.toBe(404);
    await expect(ask("GET", `/a2a/${reports.id}`)).resolves.toBe(405);
    await expect(ask("GET", `/a2a/${reports.id}/.well-known/agent-card.json`)).resolves.toBe(200);
    expect(office.runs).toHaveLength(0);
  });
});
