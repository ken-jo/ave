// node --import tsx scripts/check-core-stdio.ts <local cargo build of ave-core>
import { strict as assert } from "node:assert";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { createHash, randomBytes } from "node:crypto";
import { chmod, copyFile, mkdir, mkdtemp, readFile, realpath, rename, rm } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import { windowsHandleMetadata } from "../src/shared/verified-file-identity.js";
import { Duplex } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { tmpdir } from "node:os";
import { configureHostResources } from "../src/main/host-resources.js";
import { launchPosixCore } from "../src/main/posix-core-launch.js";
import { SESSION_CONTROL_DEADLINE_MS, SessionCore } from "../src/main/session-core.js";
import { CoreProcess } from "../src/main/core-process.js";
import { CORE_PROTOCOL_VERSION } from "../src/core-protocol/version.js";

const executable = process.argv[2];
if (!executable) throw new Error("Pass the path of the native/ave-core development build");
const deadlineMs = 5000;
const startup: number[] = [];
const roundTrips: number[] = [];
const shutdown: number[] = [];

async function waitUntil(done: () => boolean) {
  const end = performance.now() + deadlineMs;
  while (!done()) {
    assert(performance.now() < end, "Core did not settle");
    await delay(5);
  }
}

async function run(ending: "shutdown" | "crash" | "wrong-key" | "replacement-refused") {
  const children: ChildProcess[] = [];
  let closed = 0;
  let forced = false;
  const core = new CoreProcess(resolve(executable), deadlineMs, (file, args, options) => {
    assert.equal(closed, children.length, "Replacement started before previous child closed");
    const child = spawn(file, args, options);
    children.push(child);
    const watchdog = setTimeout(() => {
      forced = true;
      child.kill("SIGKILL");
    }, 3 * deadlineMs);
    child.once("close", () => {
      clearTimeout(watchdog);
      closed++;
    });
    const owner = child.stdio[3];
    assert(owner instanceof Duplex);
    if (ending === "wrong-key" || (ending === "replacement-refused" && children.length === 2)) {
      // Corrupt just the owner pipe, not the initialize request.
      const write = owner.write.bind(owner);
      owner.write = () => write(Buffer.alloc(32));
    }
    return child;
  }, process.platform === "win32" && ending === "crash"
    ? Buffer.from("C:\\ave-core-protocol-fixture", "utf16le").toString("hex") : undefined);
  const before = performance.now();
  try {
    if (ending === "wrong-key") {
      await assert.rejects(core.start(), { code: "peer-lost" });
      assert.equal(core.state, "failed");
      assert.equal(children[0].exitCode, 1);
      assert.equal(children.length, 1);
      return;
    }
    await core.start();
    if (ending === "shutdown") {
      startup.push(performance.now() - before);
      for (let i = 0; i < 50; i++) {
        const at = performance.now();
        await core.ping();
        roundTrips.push(performance.now() - at);
      }
      await Promise.all(Array.from({ length: 16 }, () => core.ping()));
      const at = performance.now();
      await core.shutdown();
      shutdown.push(performance.now() - at);
      assert.equal(children[0].exitCode, 0);
      assert.equal(children.length, 1);
      return;
    }

    for (let i = 0; i < 4; i++) {
      const child = children[i];
      assert.equal(core.epoch, i + 1);
      const exited = once(child, "exit");
      // Hold a pending call in the old epoch. It must reject, never transfer.
      assert(child.stdin && child.stdio[3]);
      child.stdin.cork();
      const pending = assert.rejects(process.platform === "win32"
        ? core.windowsQuery("systemDirectory", undefined, deadlineMs)
        : core.ping(), { code: "peer-lost" });
      if (i === 0) child.stdio[3].destroy();
      else assert(child.kill());
      const [code, signal] = await exited;
      await pending;
      assert.notEqual(code, 0);
      if (i === 0) {
        assert.equal(signal, null);
        assert.equal(code, 1);
      }
      if (ending === "replacement-refused" || i === 3) {
        await waitUntil(() => core.state === "failed");
        assert.equal(closed, ending === "replacement-refused" ? 2 : 4);
        break;
      }
      await waitUntil(() => core.state === "ready" && core.epoch === i + 2);
      await core.ping();
      if (process.platform === "win32") {
        const system = await core.windowsQuery("systemDirectory", undefined, deadlineMs);
        assert(system);
        const drive = system.slice(0, 2);
        const values = await Promise.all(Array.from({ length: 16 }, () => core.windowsQuery("dosDevice", drive, deadlineMs)));
        assert(values[0] && values.every(mapping => mapping === values[0]));
        assert(Number(await core.windowsQuery("oemCodePage", undefined, deadlineMs)) > 0);
        const transaction = "a".repeat(32);
        const grant = { operation: "grant", transaction, deadlineMs } as const;
        await assert.rejects(core.windowsConfiguration(core.epoch - 1, grant), { code: "channel-closed" });
        assert.deepEqual(await core.windowsConfiguration(core.epoch, grant), { transaction, status: "refused" });
        await assert.rejects(core.windowsQuery("dosDevice", "X:/invalid", deadlineMs), { code: "frame-malformed" });
        await core.ping();
      } else {
        await assert.rejects(core.windowsQuery("systemDirectory", undefined, deadlineMs), { code: "method-unknown" });
      }
    }
  } finally {
    await core.shutdown();
    await assert.rejects(core.ping());
    assert.equal(closed, children.length);
    assert.equal(forced, false, "Core did not exit within the watchdog period");
  }
}

function summary(values: number[]) {
  values.sort((a, b) => a - b);
  const middle = values.length / 2;
  const medianMs = (values[Math.floor(middle)] + values[Math.ceil(middle) - 1]) / 2;
  return { n: values.length, medianMs, p95Ms: values[Math.ceil(values.length * 0.95) - 1] };
}

async function checkIndependentClose() {
  const start = () => new CoreProcess(resolve(executable), deadlineMs, (file, args, options) =>
    spawn(file, args, options), undefined, true);
  const first = start();
  const survivor = start();
  try {
    await first.start();
    await survivor.start();
    // If the elected owner inherited any first-client pipe, Node waits
    // for the surviving client before it can report the first close.
    await first.shutdown();
    await survivor.ping();
    assert.equal(survivor.epoch, 1);
  } finally {
    await Promise.allSettled([first.shutdown(), survivor.shutdown()]);
  }
}

// An isolated copy gets its own pipe name (the image's file identity).
// Count only this run's processes. Never stop a service found by enumeration.
async function checkWindowsSharing(recovery = false) {
  const root = process.env.AVE_TEST_TMP_ROOT;
  assert(root && isAbsolute(root), "Set AVE_TEST_TMP_ROOT to a private scratch directory");
  const { DatabaseSync } = await import("node:sqlite");
  const guards: InstanceType<typeof DatabaseSync>[] = [];
  const systemRoot = process.env.SystemRoot;
  assert(systemRoot && isAbsolute(systemRoot), "Expected an absolute Windows installation path");
  // Both checks can run first in a fresh CI home, before Vitest creates this root.
  await mkdir(root, { recursive: true });
  const scratch = await mkdtemp(join(root, "ave-logon-"));
  const image = join(scratch, "ave-core.exe");
  const clients: CoreProcess[] = [];
  const system = join(systemRoot, "System32");
  const powershell = async (code: string) => (await promisify(execFile)(
    join(system, "WindowsPowerShell", "v1.0", "powershell.exe"),
    ["-NoProfile", "-NonInteractive", "-Command", code],
    { windowsHide: true, timeout: 15000, env: { ...process.env, AVE_TRIAL_IMAGE: image } },
  )).stdout.trim();
  // The service starts through GLOBALROOT, while relays use a drive letter.
  // Match the same unique scratch directory and include both forms.
  const pids = async () => (await powershell([
    "$ErrorActionPreference='Stop'; Get-CimInstance Win32_Process -Filter \"Name='ave-core.exe'\"",
    "Where-Object { $_.ExecutablePath -and $_.ExecutablePath.EndsWith($env:AVE_TRIAL_IMAGE.Substring(2),[StringComparison]::OrdinalIgnoreCase) }",
    "ForEach-Object ProcessId",
  ].join(" | "))).split(/\s+/u).filter(Boolean).map(Number);
  async function drained() {
    const end = performance.now() + deadlineMs;
    while ((await pids()).length) {
      assert(performance.now() < end, "Shared service remained after the last client closed");
      await delay(100);
    }
  }
  function client(home: string, wrongKey = false) {
    const children: ChildProcess[] = [];
    const core = new CoreProcess(image, deadlineMs, (file, args, options) => {
      assert.deepEqual(args, ["--shared-stdio"]);
      const child = spawn(file, args, options);
      children.push(child);
      const owner = child.stdio[3];
      assert(owner instanceof Duplex);
      if (wrongKey) {
        const write = owner.write.bind(owner);
        owner.write = () => write(Buffer.alloc(32));
      }
      return child;
    }, Buffer.from(home, "utf16le").toString("hex"), true, undefined, undefined, true);
    clients.push(core);
    return { core, children, home, target: join(home, "sessions", ".active-session.json") };
  }
  try {
    await copyFile(resolve(executable), image);
    const { checkSessionRecovery, configureTrialResources } = await import("./lib/windows-session-recovery.js");
    if (recovery) {
      return await checkSessionRecovery(image, pids, drained);
    }
    const sid = await powershell("[Security.Principal.WindowsIdentity]::GetCurrent().User.Value");
    assert.match(sid, /^S-1-[0-9-]+$/u);
    // A runner can create directories owned by Administrators. Changing a
    // DACL alone does not set their owner. Use the same creation and
    // read-back as the application, for these fresh fixture names only.
    await configureTrialResources(image);
    const { createWindowsPrivateDirectory } = await import("../src/shared/ave-home.js");
    const { readWindowsDacls, admitWindowsReparse } = await import("../src/shared/windows-path-facts.js");
    async function profile(name: string) {
      const home = join(scratch, name);
      const folders = [home, join(home, "sessions")];
      for (const dir of folders) assert.equal(createWindowsPrivateDirectory(dir), "verified");
      const facts = readWindowsDacls(folders);
      assert.equal(facts.length, folders.length);
      for (const row of facts) {
        assert(row.directory && admitWindowsReparse(row, "evidence") === true, "Invalid fixture directory or link");
        assert(row.currentUserSid === sid && row.dacl?.owner === sid, "Fixture owner mismatch");
        assert(row.dacl.protected, "Unprotected fixture DACL");
      }
      return client(home);
    }
    function identity(dir: string) {
      const info = windowsHandleMetadata(dir);
      assert(info);
      return `${info.volumeSerial}:${info.fileId}`;
    }
    async function prepare({ core, home }: ReturnType<typeof client>, body: string, expected: "ready" | "refused" = "ready", kind: "active-v1" | "search-repair-v1" = "active-v1") {
      const transaction = randomBytes(16).toString("hex");
      const message = [kind, sid, identity(home), identity(join(home, "sessions")), "",
        Buffer.byteLength(body), createHash("sha256").update(body).digest("base64"), body].join("\n");
      const reply = await core.windowsConfiguration(core.epoch, { operation: "prepare", transaction, message, deadlineMs });
      assert.equal(reply.status, expected);
      return transaction;
    }
    const grant = (core: CoreProcess, epoch: number, transaction: string) =>
      core.windowsConfiguration(epoch, { operation: "grant", transaction, deadlineMs });
    const first = await profile("first");
    const survivor = await profile("survivor");
    await Promise.all([first, survivor].map(async ({ core, home }) => {
      await core.start();
      await core.windowsProfile(1, "reserve");
      // Match the host's read guard across a relay loss. A fresh exclusive
      // reservation must fail while the original owner can still resume.
      const reader = new DatabaseSync(join(home, "host-runtime", "instance.sqlite"), { readOnly: true });
      guards.push(reader);
      reader.exec("BEGIN; SELECT count(*) FROM sqlite_schema");
      await core.windowsProfile(1, "confirm");
    }));
    const sessionId = "00000000-0000-0000-0000-000000000001";
    // Legacy and portable methods must never allocate two slots.
    const ticket = await first.core.sessionTurn(1, sessionId, 0);
    await assert.rejects(first.core.windowsTurn(1, sessionId, 0));
    const separate = await survivor.core.windowsTurn(1, sessionId, 0);
    await survivor.core.windowsTurn(1, sessionId, separate);
    await first.core.windowsTurn(1, sessionId, ticket);
    const next = await first.core.windowsTurn(1, sessionId, 0);
    await assert.rejects(first.core.windowsTurn(1, sessionId, ticket));
    await assert.rejects(first.core.windowsTurn(1, sessionId, 0));
    await first.core.windowsTurn(1, sessionId, next);
    // Exercise both snapshot encodings on the real pipe. A prepared upload
    // cannot grant authority to another profile, or leave an empty file on cancel.
    const sessions = join(first.home, "sessions");
    const checkpoints = join(sessions, ".checkpoints");
    const snapshotDir = join(checkpoints, sessionId);
    for (const path of [checkpoints, snapshotDir]) assert.equal(createWindowsPrivateDirectory(path), "verified");
    for (const number of [1, 2, 3]) {
      const path = join(snapshotDir, `${number}.jsonl`);
      const stream = number !== 1;
      const transaction = randomBytes(16).toString("hex");
      const body = `${JSON.stringify({ role: "user", content: "row".repeat(stream ? 360000 : 1) })}\n`;
      const header = [stream ? "snapshot-stream-v1" : "snapshot-v1", sid, identity(first.home), identity(sessions),
        sessionId, identity(checkpoints), identity(snapshotDir), number, "", Buffer.byteLength(body),
        createHash("sha256").update(body).digest("base64")].join("\n");
      const prepared = await first.core.windowsConfiguration(1, {
        operation: stream ? "prepareUpload" : "prepare", transaction, deadlineMs, message: stream ? header : `${header}\n${body}`,
      });
      assert.equal(prepared.status, stream ? "uploading" : "ready");
      if (stream) {
        const signal = new AbortController().signal;
        const chunk = 256 * 1024;
        for (let start = 0; start < body.length; start += chunk) {
          await first.core.sendUploadPart(1, transaction, start / chunk, body.slice(start, start + chunk), signal);
        }
        const sealed = await first.core.windowsConfiguration(1, { operation: "sealTranscript", transaction, deadlineMs });
        assert.equal(sealed.status, "ready");
      }
      await assert.rejects(readFile(path), { code: "ENOENT" });
      assert.equal((await grant(survivor.core, 1, transaction)).status, "refused");
      if (number === 3) {
        const cancelled = await first.core.windowsConfiguration(1, { operation: "cancel", transaction, deadlineMs });
        assert.equal(cancelled.status, "cancelled");
        await assert.rejects(readFile(path), { code: "ENOENT" });
      } else {
        assert.equal((await grant(first.core, 1, transaction)).status, "C");
        assert((await readFile(path)).equals(Buffer.from(body)));
      }
    }

    const { checkSessionPolicies } = await import("./lib/session-policy-check.js");
    const { policies, probe } = await checkSessionPolicies(first.home, async evidence => {
      const decision = await first.core.sessionPolicy(1, evidence);
      assert.equal(decision, await first.core.windowsPolicy(1, evidence));
      return decision;
    });
    assert.equal(first.core.epoch, 1);
    const elected = await pids();
    const relays = [first.children[0].pid, survivor.children[0].pid];
    assert.equal(elected.length, 3);
    for (const relay of relays) assert(relay && elected.includes(relay));
    const service = elected.find(pid => !relays.includes(pid));
    assert(service);
    const invalid = client(first.home, true);
    await assert.rejects(invalid.core.start(), { code: "peer-lost" });
    const document = (updatedAt: string) => JSON.stringify({ mainActiveMode: "fresh", mainActiveSessionId: null, updatedAt });
    // Compare a real committed generation on the same connection as a
    // liveness request. A comparison has one final reply and no poll token.
    const core = first.core;
    const token = randomBytes(16).toString("hex");
    const index = (request: object) => core.windowsSessionIndex(core.epoch, JSON.stringify(request));
    const update = async (request: object) => {
      const deadline = performance.now() + deadlineMs;
      let result = await index({ ...request, token });
      while (result === "pending") {
        assert(performance.now() < deadline, "Index setup timed out");
        await delay(10);
        result = await index({ op: "wait", token });
      }
      assert.equal(result, "ok");
    };
    const row = { sessionId: "00000000-0000-0000-0000-000000009999", content: "", sessionKind: "main",
      timestamp: "2027-01-01T00:00:00Z", unavailable: true };
    const publish = async () => {
      await update({ op: "begin", rebuild: true });
      await update({ op: "rows", sequence: 0, rows: [row] });
      await update({ op: "seal", sequence: 1, count: 1 });
      await update({ op: "commit" });
    };
    await publish();
    for (const changed of [false, true, false]) {
      const [response] = await Promise.all([
        index({ op: "matches", row: changed ? { ...row, unavailable: false } : row }),
        core.ping(),
      ]);
      assert.equal(response, changed ? "changed" : "same");
    }
    // Every path that can clear a marker must prove the observed state
    // still exists. A byte-identical replacement is a different generation.
    const marker = join(first.home, "sessions", ".search-repair.json");
    const db = join(first.home, "search", "index.db");
    const previous = join(first.home, "search", "previous.db");
    for (const operation of ["matches", "commit", "discard"]) {
      const repair = await prepare(first, "true\n", "ready", "search-repair-v1");
      assert.equal((await grant(core, core.epoch, repair)).status, "C");
      const info = windowsHandleMetadata(marker, true);
      assert(info?.changeTime);
      const clear = { op: "clear", stamp: `${info.volumeSerial}:${info.fileId}:${info.changeTime}` };
      const observe = async () => {
        if (operation === "commit") await publish();
        else if (operation === "discard") assert.equal(await index({ op: "discard" }), "ok");
        else assert.equal(await index({ op: "matches", row }), "same");
      };
      if (operation === "discard") await copyFile(db, previous);
      await observe();
      if (operation !== "discard") await rename(db, previous);
      await copyFile(previous, db);
      assert.equal(await index(clear), "refused", operation);
      assert.equal(await readFile(marker, "utf8"), "true\n");
      await rm(db);
      if (operation === "discard") await rm(previous);
      else await rename(previous, db);
      await observe();
      assert.equal(await index(clear), "ok", operation);
      await assert.rejects(readFile(marker), { code: "ENOENT" });
    }
    // Use one opaque binding on both connections so a different ticket is
    // the only distinction when one tries to cancel or finish the other.
    const binding = randomBytes(32).toString("hex");
    const otherBinding = randomBytes(32).toString("hex");
    const remote = await first.core.sessionRemoteTurn(1, "register", binding, 0);
    const independentTurn = await survivor.core.windowsRemoteTurn(1, "register", binding, 0);
    assert(remote && independentTurn && remote !== independentTurn);
    for (const operation of ["cancel", "finish"] as const) {
      assert.equal(await first.core.windowsRemoteTurn(1, operation, otherBinding, remote), null);
      assert.equal(await first.core.windowsRemoteTurn(1, operation, binding, independentTurn), null);
      assert.equal(await survivor.core.windowsRemoteTurn(1, operation, binding, remote), null);
    }
    assert.equal(await first.core.windowsRemoteTurn(1, "cancel", binding, remote), remote);
    assert.equal(await first.core.windowsRemoteTurn(1, "register", otherBinding, 0), null);
    assert.equal(await first.core.windowsRemoteTurn(1, "finish", binding, remote), remote);
    const interrupted = await first.core.windowsRemoteTurn(1, "register", binding, 0);
    assert(interrupted && interrupted !== remote);
    assert.equal(await first.core.windowsRemoteTurn(1, "cancel", binding, remote), null);
    const pending = await prepare(first, document("interrupted"));
    const independent = document("survivor");
    const commit = await prepare(survivor, independent);
    const child = first.children[0];
    assert(child.stdin);
    child.stdin.cork();
    const rejected = assert.rejects(first.core.ping(), { code: "peer-lost" });
    const lostComparison = assert.rejects(index({ op: "matches", row }), { code: "peer-lost" });
    assert(child.kill());
    await Promise.all([rejected, lostComparison]);
    await waitUntil(() => first.core.state === "ready" && first.core.epoch === 2);
    await assert.rejects(grant(first.core, 1, pending), { code: "channel-closed" });
    const intruder = client(first.home);
    await intruder.core.start();
    await assert.rejects(intruder.core.windowsProfile(1, "reserve"), { code: "core-internal" });
    await prepare(intruder, document("unowned"), "refused");
    await intruder.core.shutdown();
    await assert.rejects(first.core.sessionPolicy(2, probe), { code: "channel-closed" });
    await first.core.windowsProfile(2, "resume");
    await first.core.windowsProfile(2, "confirm");
    await assert.rejects(first.core.sessionPolicy(1, probe), { code: "channel-closed" });
    assert.equal(await first.core.sessionPolicy(2, probe), await survivor.core.sessionPolicy(1, probe));
    // A new relay cannot inherit an unfinished turn. The surviving relay
    // still owns its ticket on the same service.
    await assert.rejects(first.core.windowsRemoteTurn(1, "finish", binding, interrupted), { code: "channel-closed" });
    assert.equal(await first.core.windowsRemoteTurn(2, "cancel", binding, interrupted), null);
    const resumed = await first.core.windowsRemoteTurn(2, "register", binding, 0);
    assert(resumed && resumed !== interrupted);
    assert.equal(await first.core.windowsRemoteTurn(2, "finish", binding, interrupted), null);
    assert.equal(await first.core.windowsRemoteTurn(2, "finish", binding, resumed), resumed);
    assert.equal(await survivor.core.windowsRemoteTurn(1, "finish", binding, independentTurn), independentTurn);
    assert.equal((await grant(first.core, 2, pending)).status, "refused");
    assert.equal((await grant(survivor.core, 1, pending)).status, "refused");
    await assert.rejects(readFile(first.target), { code: "ENOENT" });
    assert.equal((await grant(survivor.core, 1, commit)).status, "C");
    const contender = client(survivor.home);
    await contender.core.start();
    await assert.rejects(contender.core.windowsProfile(1, "reserve"), { code: "core-internal" });
    await contender.core.shutdown();
    assert.equal(await readFile(survivor.target, "utf8"), independent);
    const recovered = document("reconnected");
    assert.equal((await grant(first.core, 2, await prepare(first, recovered))).status, "C");
    assert.equal(await readFile(first.target, "utf8"), recovered);
    await first.core.shutdown();
    await survivor.core.ping();
    assert.equal(survivor.core.epoch, 1);
    assert.deepEqual((await pids()).sort(), [service, survivor.children[0].pid].sort());
    await survivor.core.shutdown();
    await drained();
    return { profiles: 2, services: 1, policies, refusedKey: true, refusedWriters: 2, refusedWrite: true, refusedGrants: 5, snapshots: 2, cancelledSnapshots: 1, restoredEpoch: 2, survivors: 1, residual: 0 };
  } finally {
    await Promise.allSettled(clients.map(core => core.shutdown()));
    for (const reader of guards) reader.close();
    await rm(scratch, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
}

function sessionTrial(image: string, sha256: string, children: ChildProcess[]) {
  return new SessionCore(image, (file, args, options) => {
    const child = launchPosixCore(file, sha256, args, options);
    children.push(child);
    return child;
  }, SESSION_CONTROL_DEADLINE_MS);
}

async function exercisePausedExit(image: string, sha256: string, localApi: boolean) {
  const children: ChildProcess[] = [];
  const service = sessionTrial(image, sha256, children);
  try {
    await service.attachHostLock(() => true);
    const profile = service.profileSignal;
    const digest = "7".repeat(64);
    if (localApi) assert(await service.localApi("open", digest, profile));
    assert(children[0]?.kill("SIGSTOP"));
    const start = performance.now();
    if (localApi) {
      service.beginShutdown();
      await assert.rejects(service.localApi("close", digest, profile));
    }
    const exit = service.shutdown();
    assert(exit);
    await assert.rejects(exit);
    const shutdownMs = performance.now() - start;
    assert(shutdownMs < SESSION_CONTROL_DEADLINE_MS / 2);
    assert.equal(children.length, 1);
    assert(children[0].signalCode !== null || children[0].exitCode !== null);
    console.log(JSON.stringify({ localApi, shutdownMs: Math.round(shutdownMs), acknowledged: false, remaining: 0 }));
  } finally {
    await service.shutdown()?.catch(() => {});
  }
}

// Only suspend a direct child of this trial. Never look up a PID by name.
async function exercisePausedCore(image: string, sha256: string) {
  const children: ChildProcess[] = [];
  const service = sessionTrial(image, sha256, children);
  const id = "00000000-0000-0000-0000-000000000001";
  const stop = new AbortController();
  const input = new AbortController();
  let stopMs: number;
  let lossMs: number;
  try {
    await service.attachHostLock(() => true);
    const finish = await service.beginTurn(id, stop.signal);
    const other = await service.beginTurn("00000000-0000-0000-0000-000000000002");
    const initial = service.profileSignal;
    assert(children[0]?.kill("SIGSTOP"));
    const start = performance.now();
    stop.abort();
    await finish();
    stopMs = performance.now() - start;
    assert(!initial.aborted && stopMs < 800);
    await delay(Math.max(0, 800 - stopMs));
    assert(children[0]?.kill("SIGCONT"));
    await other();
    const stalled = new AbortController();
    const releaseStalled = await service.beginTurn(id, stalled.signal);
    assert.equal(service.profileEpoch, 1);
    assert.equal(children.length, 1);
    assert(!initial.aborted);

    // A permanent hang still expires at the normal transport deadline.
    assert(children[0]?.kill("SIGSTOP"));
    const stalledAt = performance.now();
    stalled.abort();
    await releaseStalled();
    assert(!initial.aborted);
    // The next gesture waits before it binds any ticket. It has never
    // reached the stalled process and is sent once to the replacement.
    const prior = service.pendingTurnTransfer(id);
    assert(prior);
    await prior;
    lossMs = performance.now() - stalledAt;
    assert(initial.aborted && lossMs >= SESSION_CONTROL_DEADLINE_MS - 100);
    assert(await service.recoverForInput(input.signal, () => {}));
    const finishNext = await service.beginTurn(id, input.signal);
    await finishNext();
    assert.equal(service.profileEpoch, 2);
    for (const epoch of [2, 3, 4]) {
      assert.equal(service.profileEpoch, epoch);
      const previous = service.profileSignal;
      assert(children[epoch - 1]?.kill("SIGKILL"));
      await waitUntil(() => previous.aborted);
      assert.equal(await service.profileRestored(), epoch < 4);
    }
    await assert.rejects(service.beginTurn(id));
    assert.equal(await service.recoverForInput(stop.signal, () => assert.fail("Cancelled input")), false);
    assert.equal(children.length, 4);
    let checked = false;
    assert(await service.recoverForInput(input.signal, () => { checked = true; }));
    assert(checked);
    assert.equal(service.profileEpoch, 5);
    const release = await service.beginTurn(id);
    await finish();
    await assert.rejects(service.beginTurn(id));
    await release();
  } finally {
    await service.shutdown();
  }
  assert.equal(children.length, 5);
  assert(children.every(child => child.exitCode !== null || child.signalCode !== null));
  console.log(JSON.stringify({ stopMs: Math.round(stopMs), survivorEpoch: 1, lossMs: Math.round(lossMs), recoveredEpoch: 5, remaining: 0 }));
}

async function checkHostLockedSession() {
  const scratch = await mkdtemp(join(await realpath(tmpdir()), "ave-core-control-"));
  try {
    const sha256 = createHash("sha256").update(await readFile(executable)).digest("hex");
    const stage = join(scratch, "build-evidence", "session-core", process.platform, process.arch, sha256);
    await mkdir(stage, { recursive: true });
    const image = join(stage, "ave-core");
    await copyFile(executable, image);
    await chmod(image, 0o500);
    configureHostResources({ resourcePath: join(scratch, "resources"), isPackaged: false });
    return await exerciseSessionControl(image, sha256, scratch);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

async function exerciseSessionControl(image: string, sha256: string, workspaceRoot: string) {
  const children: ChildProcess[] = [];
  if (process.argv[3] === "--session-recovery") {
    await exercisePausedCore(image, sha256);
    await exercisePausedExit(image, sha256, false);
    await exercisePausedExit(image, sha256, true);
  }
  const service = sessionTrial(image, sha256, children);
  const sessionId = "00000000-0000-0000-0000-000000000001";
  const digest = "9".repeat(64);
  let held = true;
  let policies: number;
  try {
    await service.attachHostLock(() => held);
    const { checkSessionPolicies } = await import("./lib/session-policy-check.js");
    const checked = await checkSessionPolicies(workspaceRoot, evidence => service.decidePolicy(evidence));
    policies = checked.policies;
    const initialDecision = await service.decidePolicy(checked.probe);
    assert.equal(service.profileEpoch, 1);
    const initial = service.profileSignal;
    const oldFinish = await service.beginTurn(sessionId);
    await assert.rejects(service.beginTurn(sessionId));
    assert(await service.localApi("open", digest, initial));
    const ticket = await service.remoteTurn("register", digest, 0, initial);
    assert(ticket);
    assert.equal(await service.remoteTurn("cancel", "1".repeat(64), ticket, initial), null);
    assert.equal(await service.remoteTurn("cancel", digest, ticket, initial), ticket);
    assert(children[0]?.kill("SIGKILL"));
    await waitUntil(() => initial.aborted);
    assert(await service.profileRestored());
    const next = service.profileSignal;
    assert.equal(service.profileEpoch, 2);
    assert.equal(await service.decidePolicy(checked.probe), initialDecision);
    await assert.rejects(service.remoteTurn("finish", digest, ticket, initial));
    assert.equal(await service.localApi("check", digest, next), false);
    const finish = await service.beginTurn(sessionId);
    await oldFinish();
    await assert.rejects(service.beginTurn(sessionId));
    await finish();
    // The host may lose its reader while a valid decision is on the wire.
    const pending = service.decidePolicy(checked.probe);
    held = false;
    await assert.rejects(pending, /Session owner changed/u);
    await assert.rejects(service.decidePolicy(checked.probe), /Session owner unavailable/u);
    await assert.rejects(service.beginTurn(sessionId));
    await assert.rejects(service.localApi("open", digest, next));
  } finally {
    await service.shutdown();
  }
  assert.equal(children.length, 2);
  assert(children.every(child => child.exitCode !== null || child.signalCode !== null));
  return policies;
}

async function main() {
  if (process.argv[3] === "--session-recovery") assert(process.platform === "darwin" || process.platform === "linux");
  if (process.argv[3] === "--windows-recovery") {
    assert.equal(process.platform, "win32");
    console.log(JSON.stringify({ protocol: CORE_PROTOCOL_VERSION, recovery: await checkWindowsSharing(true) }));
    return;
  }
  if (process.argv[3] === "--windows-sharing") {
    assert.equal(process.platform, "win32");
    console.log(JSON.stringify({ protocol: CORE_PROTOCOL_VERSION, sharing: await checkWindowsSharing() }));
    return;
  }
  let policies: number | undefined;
  if (process.platform === "win32") await checkIndependentClose();
  else policies = await checkHostLockedSession();
  await run("wrong-key");
  await run("replacement-refused");
  await run("crash");
  for (let n = 0; n < 10; n++) await run("shutdown");
  console.log(JSON.stringify({ protocol: CORE_PROTOCOL_VERSION, policies, startup: summary(startup), ping: summary(roundTrips), shutdown: summary(shutdown) }));
}

void main().catch(error => {
  console.error(process.argv[3] === "--windows-recovery" ? "Windows session recovery check failed" : error);
  process.exitCode = 1;
});
