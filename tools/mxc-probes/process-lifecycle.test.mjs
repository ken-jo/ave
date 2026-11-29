import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { PassThrough } from "node:stream";
import { finalizePackagedObservation } from "./packaged-protocol.mjs";
import { finishProcess, observeProcessDeath, observeRunStreams, pinRuntimeProcesses, pinSpawnedProcess, ProcessIdentityError, unaccountedHolderRoles, watchLifetimeChild } from "./process-lifecycle.mjs";

const verified = { verifyDeath: async () => ({ processDeathVerified: true }) };

function record(result) {
  const calls = [];
  return { calls, stdin: { end() { calls.push("end"); } },
    processHandle: { dispose() { calls.push("dispose"); } }, completion: Promise.resolve(result),
    transport: observeRunStreams({}), stdout: "output", stderr: "", disposed: false };
}

test("an SDK deadline is an error even when the workload exit code is zero", async () => {
  const child = record({ value: { exitCode: 0, timedOut: true } });
  await assert.rejects(finishProcess(child, 500, verified), /SDK process deadline exceeded/);
  assert.deepEqual(child.calls, ["end", "dispose"]);
  assert.equal(child.completionEvidence.processDeathVerified, true);
  assert.equal(child.disposed, true);
});

function pipedRecord() {
  const child = record({ value: { exitCode: 0, timedOut: false } });
  const streams = { stdout: new PassThrough(), stderr: new PassThrough() };
  for (const stream of Object.values(streams)) stream.resume();
  child.streams = streams;
  child.transport = observeRunStreams(streams);
  return child;
}

test("a zero exit does not hide a late SDK stream error", async () => {
  const child = pipedRecord();
  child.streams.stdout.end('{"verdict":"measured"}\n');
  const finishing = finishProcess(child, 500, verified);
  const rejected = assert.rejects(finishing, /stderr: pipe failed/);
  await new Promise((resolve) => setImmediate(resolve));
  child.streams.stderr.destroy(new Error("pipe failed"));
  await rejected;
});

test("a late SDK stream error with an empty message fails completion", async () => {
  const child = pipedRecord();
  child.streams.stdout.end('{"verdict":"measured"}\n');
  const rejected = assert.rejects(finishProcess(child, 500, verified), /stderr: stream error/);
  await new Promise((resolve) => setImmediate(resolve));
  child.streams.stderr.destroy(new Error());
  await rejected;
});

test("a valid SDK receipt followed by premature close fails completion", async () => {
  const child = pipedRecord();
  child.streams.stdout.write('{"verdict":"measured"}\n');
  const finishing = finishProcess(child, 500, verified);
  const rejected = assert.rejects(finishing, /stdout: closed before EOF/);
  await new Promise((resolve) => setImmediate(resolve));
  child.streams.stdout.destroy();
  child.streams.stderr.end();
  await rejected;
});

test("terminal success retains output and disposes the owned process", async () => {
  const child = record({ value: { exitCode: 0, timedOut: false } });
  assert.deepEqual(await finishProcess(child, 500, verified), {
    exitCode: 0, timedOut: false, stdout: "output", stderr: "",
  });
});

test("a failed overlap disposal cannot borrow holder A's death evidence", async () => {
  const frames = [
    { event: "lifecycle", holder: "overlap", type: "supervisor-started", pid: 101 },
    { event: "lifecycle", holder: "overlap", type: "creating" },
    { event: "lifecycle", holder: "overlap", type: "native-created", id: 102 },
    { event: "overlap-result", created: true, errorName: "MxcProcessCleanupError" },
    { event: "lifecycle", holder: "a", type: "supervisor-started", pid: 201 },
    { event: "lifecycle", holder: "a", type: "native-created", id: 202 },
  ];
  const holderA = [{ role: "supervisor", pid: 201, signaled: true }, { role: "container", pid: 202, signaled: true }];
  const unverifiedProcesses = unaccountedHolderRoles(frames, holderA, []);
  assert.deepEqual(unverifiedProcesses.map(({ role, pid }) => ({ role, pid })), [
    { role: "supervisor-overlap", pid: 101 }, { role: "container-overlap", pid: 102 },
  ]);
  const result = await finalizePackagedObservation({
    spawned: true, observations: [], unverifiedProcesses,
    processCleanup: holderA.map(({ role, pid }) => ({ role, pid, cleanupDeathVerified: true })),
  }, "probe-fixture", false, { remove: async () => assert.fail("Removal is unsafe"), write: async () => {}, measure: async () => 0 });
  assert.equal(result.retainedTempRemovalSafe, false);
  const mislabeled = [...holderA, { role: "supervisor-overlap", pid: 201 }, { role: "container-overlap", pid: 202 }];
  assert.equal(unaccountedHolderRoles(frames, mislabeled, []).length, 2);
  const independent = [...holderA, { role: "supervisor-overlap", pid: 101 }, { role: "container-overlap", pid: 102 }];
  assert.deepEqual(unaccountedHolderRoles(frames, independent, []), []);
});

test("a native-created record must match the actual PID even without a creating frame", () => {
  const frames = [{ event: "lifecycle", type: "native-created", id: 31 }];
  assert.deepEqual(unaccountedHolderRoles(frames, [{ role: "container", pid: 32 }], []).map(({ role, pid }) => ({ role, pid })),
    [{ role: "container", pid: 31 }]);
});

function fixture(identities) {
  const closed = [], terminated = [];
  const native = {
    open(_rights, _inherit, pid) { return pid; },
    identity(handle) { return identities[handle]; },
    wait() { return 258; },
    close(handle) { closed.push(handle); },
    terminate(handle) { terminated.push(handle); },
  };
  return { native, closed, terminated };
}
const RUNTIME = "C:\\runtime\\node.exe";
const parent = { createdAt: 101n, imagePath: RUNTIME };
const grandchild = { createdAt: 102n, imagePath: RUNTIME };

test("old or different-image PIDs are closed without termination or liveness admission", async () => {
  for (const candidate of [
    { ...grandchild, createdAt: 99n },
    { ...grandchild, createdAt: 100n },
    { ...grandchild, imagePath: "C:\\unrelated\\node.exe" },
  ]) {
    const state = fixture({ 10: parent, 11: candidate });
    let confirmed = false;
    await assert.rejects(pinRuntimeProcesses(state.native, [10, 11], 100n, RUNTIME,
      async () => { confirmed = true; }), ProcessIdentityError);
    assert.equal(confirmed, false);
    assert.deepEqual(state.closed, [10, 11]);
    assert.deepEqual(state.terminated, []);
  }
});

test("failed identity queries remain inconclusive without any termination", async () => {
  const state = fixture({ 10: parent });
  state.native.identity = () => { throw new Error("access denied"); };
  await assert.rejects(pinRuntimeProcesses(state.native, [10], 100n, RUNTIME, async () => {}), ProcessIdentityError);
  assert.deepEqual(state.closed, [10]);
  assert.deepEqual(state.terminated, []);
});

test("same-image PID reuse cannot pass without a fresh owned-pipe liveness response", async () => {
  const state = fixture({ 10: parent, 11: grandchild });
  await assert.rejects(pinRuntimeProcesses(state.native, [10, 11], 100n, RUNTIME,
    async () => { throw new Error("liveness response missing"); }), ProcessIdentityError);
  assert.deepEqual(state.closed, [10, 11]);
  assert.deepEqual(state.terminated, []);
});

test("matching live processes become owned only after confirmation", async () => {
  const state = fixture({ 10: parent, 11: { ...grandchild, imagePath: "\\\\?\\C:\\RUNTIME\\NODE.EXE" } });
  let confirmed = false;
  const handles = await pinRuntimeProcesses(state.native, [10, 11], 100n, RUNTIME, async () => { confirmed = true; });
  assert.equal(confirmed, true);
  assert.deepEqual(handles, [10, 11]);
  assert.deepEqual(state.closed, []);
  assert.deepEqual(state.terminated, []);
});

test("an unexpected lifetime child exit waits for transport and retains a late error", async () => {
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough() });
  const failures = [];
  const reported = new Promise((resolve) => {
    watchLifetimeChild(child, 500, (message) => { failures.push(message); resolve(); });
  });
  child.stdout.resume();
  child.emit("exit", 0, null);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(failures, []);
  child.stdout.destroy(new Error("late pipe failure"));
  child.emit("close", 0, null);
  await reported;
  assert.deepEqual(failures, ["stdout: late pipe failure"]);
});

test("lifetime fixture answers a fresh nonce through its owned grandchild pipe", { skip: process.platform === "win32" }, async (t) => {
  const { spawn } = await import("node:child_process");
  const { randomUUID } = await import("node:crypto");
  const { createInterface } = await import("node:readline");
  const { fileURLToPath } = await import("node:url");
  const { loadBudgets } = await import("./probe-common.mjs");
  const { mxcRequestTransportMs } = await loadBudgets();
  const child = spawn(process.execPath, [fileURLToPath(new URL("./child-payload.mjs", import.meta.url)), "lifetime", String(mxcRequestTransportMs)], {
    detached: true, stdio: ["pipe", "pipe", "pipe"],
  });
  const closed = new Promise((resolve) => child.once("close", resolve));
  child.stderr.resume();
  t.after(async () => {
    // This test created an exclusive process group and its root is still our live child.
    if (child.exitCode === null && child.signalCode === null) process.kill(-child.pid, "SIGKILL");
    await closed;
  });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Fixture challenge deadline")), mxcRequestTransportMs);
    let ready, nonce;
    const lines = createInterface({ input: child.stdout });
    const fail = (error) => { clearTimeout(timer); lines.close(); reject(error); };
    child.once("error", fail);
    lines.on("line", (line) => {
      try {
        const frame = JSON.parse(line);
        if (frame.marker === "long-lived") {
          ready = frame; nonce = randomUUID(); child.stdin.write(JSON.stringify({ nonce }) + "\n");
        } else if (frame.marker === "identity-confirmed") {
          assert.equal(frame.nonce, nonce);
          assert.equal(frame.pid, child.pid);
          assert.equal(frame.grandchildPid, ready.grandchildPid);
          clearTimeout(timer); lines.close(); resolve();
        }
      } catch (error) { fail(error); }
    });
  });
});

test("peer transfer before journal challenge retains one live identity per role", async () => {
  const { retainProcessIdentity, pinnedRolesLive } = await import("./process-lifecycle.mjs");
  const records = [];
  const closed = [];
  const dead = new Set();
  const native = { close: (handle) => closed.push(handle), wait: (handle) => dead.has(handle) ? 0 : 258 };
  const peer = { role: "container-b", pid: 15, createdAt: "102", handle: "transfer" };
  retainProcessIdentity(native, records, { role: "supervisor-b", pid: 14, createdAt: "101", handle: "supervisor" });
  retainProcessIdentity(native, records, peer);
  assert.equal(retainProcessIdentity(native, records, { ...peer, handle: "challenged" }), peer);
  assert.deepEqual(closed, ["challenged"]);
  assert.equal(pinnedRolesLive(native, records, ["supervisor-b", "container-b"]), true);
  assert.throws(() => retainProcessIdentity(native, records, { ...peer, pid: 16, handle: "other-pid" }), /Conflicting process identity/);
  assert.throws(() => retainProcessIdentity(native, records, { ...peer, createdAt: "103", handle: "reused-pid" }), /Conflicting process identity/);
  assert.throws(() => retainProcessIdentity(native, records, { ...peer, role: "container-overlap" }), /already belongs to another role/);
  dead.add("transfer");
  assert.equal(pinnedRolesLive(native, records, ["supervisor-b", "container-b"]), false);
});

test("SDK disposal cannot account for a pipe destroyed before it was requested", async () => {
  const child = pipedRecord();
  child.completion = Promise.resolve({ error: "sandbox process was disposed before completion" });
  child.processHandle.dispose = () => child.streams.stderr.destroy();
  child.streams.stdout.destroy();
  assert.equal(child.streams.stdout.closed, true);
  await assert.rejects(finishProcess(child, 500, { ...verified, dispose: true }), /stdout: closed before EOF/);
  assert.equal(child.completionEvidence.streams.stdout.state, "premature-close");
  assert.equal(child.completionEvidence.streams.stderr.state, "disposed");
});

test("intentional disposal waits for pipe terminal events and rejects late errors", async () => {
  for (const failure of [undefined, new Error("late disposal failure")]) {
    const child = pipedRecord();
    child.completion = Promise.resolve({ error: "sandbox process was disposed before completion" });
    const completion = finishProcess(child, 500, { ...verified, dispose: true });
    const checked = failure ? assert.rejects(completion, /stderr: late disposal failure/) : completion;
    let done = false;
    checked.then(() => { done = true; });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(done, false);
    child.streams.stdout.destroy();
    child.streams.stderr.destroy(failure);
    const result = await checked;
    if (!failure) assert.equal(result.streams.stderr.state, "disposed");
  }
});

test("a missing stream terminal event bounds SDK completion", async () => {
  const child = pipedRecord();
  await assert.rejects(finishProcess(child, 10), /Diagnostic completion deadline exceeded/);
  assert.deepEqual(child.calls, ["end"]);
  for (const stream of Object.values(child.streams)) stream.destroy();
});

test("terminal SDK success remains inconclusive while its independently pinned process is alive", async () => {
  const child = pipedRecord();
  child.streams.stdout.end('{"verdict":"measured"}\n');
  child.streams.stderr.end();
  const { native } = fixture({ 10: parent });
  const records = [{ role: "container", pid: 10, createdAt: "101", handle: 10 }];
  await assert.rejects(finishProcess(child, 500, {
    verifyDeath: () => observeProcessDeath(native, records, [], 1, 0),
  }), ProcessIdentityError);
  assert.equal(child.completionEvidence.sdkWait.exitCode, 0);
  assert.equal(child.completionEvidence.transportClean, true);
  assert.equal(child.completionEvidence.processDeathVerified, false);
  assert.deepEqual(child.completionEvidence.survivorsBeforeCleanup.map(({ role, pid, createdAt }) => ({ role, pid, createdAt })),
    [{ role: "container", pid: 10, createdAt: "101" }]);
});

test("SDK launch pins require the exact live PID, creation window and executable", () => {
  const options = { role: "container", pid: 10, executable: RUNTIME, launchedAfter: 100n, launchReturnedAt: 102n };
  for (const [identity, pid, signal] of [
    [parent, 11, 258], [parent, 10, 0],
    [{ ...parent, createdAt: 99n }, 10, 258], [{ ...parent, createdAt: 103n }, 10, 258],
    [{ ...parent, imagePath: "C:\\other\\node.exe" }, 10, 258],
  ]) {
    const state = fixture({ 10: identity });
    state.native.pid = () => pid;
    state.native.wait = () => signal;
    assert.throws(() => pinSpawnedProcess(state.native, options), ProcessIdentityError);
    assert.deepEqual(state.closed, [10]);
    assert.deepEqual(state.terminated, []);
  }
  const { native } = fixture({ 10: parent });
  native.pid = () => 10;
  assert.deepEqual(pinSpawnedProcess(native, options), { role: "container", pid: 10, createdAt: "101", imagePath: RUNTIME, handle: 10 });
});

test("SDK completion requires a usable status and an independent identity", async () => {
  await assert.rejects(finishProcess(record({ value: { exitCode: 0, timedOut: false } }), 500), ProcessIdentityError);
  await assert.rejects(finishProcess(record({ value: { exitCode: 0, timedOut: false, signal: "SIGTERM" } }), 500, verified), /no usable exit status/);
  await assert.rejects(finishProcess(record({ value: { exitCode: 0, timedOut: false } }), 500, {
    verifyDeath: async () => ({ processDeathVerified: true, kernelExitCode: 2 }),
  }), /exit codes differ/);
});
