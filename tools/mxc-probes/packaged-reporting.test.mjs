import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { Worker } from "node:worker_threads";
import { isSupervisorPinnedFrame } from "../../src/__tests__/support/mxc-packaged-frames.mts";
import { observePackagedChild } from "./packaged-child.mjs";
import { cancellationObservation, failedPackagedObservation, packagedObservation, pendingFrame, plantedDllObservation, stdioObservation } from "./packaged-protocol.mjs";
import { ancestorRenameContained, holderBoundaryRows, row13Topology, substitutionOutcome } from "./packaged-holder-boundary.mjs";
import { ancestorRenameAttempts, rawSocketAttempt } from "./packaged-holder-boundary-holder.mjs";
import { observeManagedProcess, observeProcessDeath, unaccountedHolderRoles } from "./process-lifecycle.mjs";
import { assertPackagedLifetimePinsLive, confirmPackagedLifetimeDisposal, finishPackagedLifetime, LIFETIME_FIXTURE_FAILURE_EXIT_CODE, observePackagedLifetimeAction, packagedLifetimeHeldRoles } from "./packaged-processes.mjs";

const accounting = { exit: { code: 0, signal: null, transportClean: true }, processDeathVerified: true,
  processObservations: [{ role: "container", signaled: true }] };

for (const [label, code, signal, timedOut] of [
  ["clean completion", 0, null, false],
  ["nonzero exit", 7, null, false],
  ["signal", null, "SIGTERM", false],
  ["timeout", null, "SIGTERM", true],
]) {
  test(`raw socket refusal after ${label}`, async () => {
    const stdout = "refused 10013\n";
    const launch = () => {
      const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
      const finish = () => {
        child.emit("exit", code, signal);
        child.stdout.end();
        child.stderr.end();
        child.emit("close", code, signal);
      };
      child.kill = finish;
      queueMicrotask(() => {
        child.stdout.write(stdout);
        if (!timedOut) finish();
      });
      return child;
    };
    const result = await rawSocketAttempt(25, { launch });
    if (code === 0) {
      assert.equal(result.outcome, "refused");
      assert.equal(result.code, 10013);
    } else {
      assert.equal(result.outcome, "unrecognised");
      assert.equal(result.completion.code, code);
      assert.equal(result.completion.signal, signal);
      assert.equal(result.completion.timedOut, timedOut);
      assert.equal(result.completion.stdout, stdout);
    }
  });
}

for (const code of [0, 1]) {
  test(`a result followed by exit ${code} keeps the exit check and bounds child diagnostics`, async () => {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
    const run = observePackagedChild(child, { windowsAclHostStartupMs: 500, processGroupPollMs: 1 });
    const cancel = { event: "cancel", name: "MxcProcessContractError", pending: true };
    child.stdout.write(JSON.stringify(cancel) + "\n");
    const caseResult = await run.waitFor((frame) => frame.event === "cancel");
    const cleanup = { event: "cleanup-failure", message: "pin close failed" };
    if (code !== 0) {
      child.stderr.write("x".repeat(40_000));
      child.stderr.write("late diagnostic");
      for (let index = 0; index < 9; index++) {
        child.stdout.write(JSON.stringify({ event: "failure", message: `failure ${index}` }) + "\n");
      }
      child.stdout.write(JSON.stringify({ event: "failure", message: "large " + "x".repeat(9_000) }) + "\n");
      child.stdout.write(JSON.stringify(cleanup) + "\n");
      child.stdin.emit("error", Object.assign(new Error("release pipe broke"), { code: "EPIPE" }));
      child.stderr.emit("error", new Error("stderr pipe closed unexpectedly"));
    }
    child.emit("exit", code, null);
    let finished = false;
    const finishing = run.finish().then((exit) => { finished = true; return exit; });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(finished, false);
    if (code !== 0) child.stderr.write(" at close");
    child.stdin.end(); child.stdin.resume(); child.stdout.end(); child.stderr.end();
    child.emit("close", code, null);

    const exit = await finishing;
    const row = packagedObservation("cancel-during-native-spawn", cancellationObservation(caseResult, {
      ...accounting, exit, ...run.completionDiagnostics(exit),
    }));
    assert.deepEqual(row.exit, { code, signal: null, transportClean: code === 0 });
    assert.equal(row.passed, code === 0);
    if (code === 0) assert.equal(Object.hasOwn(row, "childDiagnostics"), false);
    else {
      const diagnostics = row.childDiagnostics;
      assert.equal(diagnostics.stderr.length, 32_768);
      assert.ok(diagnostics.stderr.endsWith("late diagnostic at close"));
      assert.deepEqual(diagnostics.transportErrors, [
        { source: "stdin", code: "EPIPE", message: "release pipe broke" },
        { source: "stderr", message: "stderr pipe closed unexpectedly" },
      ]);
      assert.equal(diagnostics.finalFailureFrames.length, 8);
      assert.equal(diagnostics.finalFailureFrames[0].message, "failure 3");
      assert.equal(diagnostics.finalFailureFrames.at(-2).truncated, true);
      assert.deepEqual(diagnostics.finalFailureFrames.at(-1), cleanup);
    }
  });
}

for (const [source, message] of [["stdout", "Incomplete packaged probe frame"], ["stderr", "Late stream failure"]]) {
  test(`zero exit after a late ${source} failure cannot complete the observation`, async () => {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
    const run = observePackagedChild(child, { windowsAclHostStartupMs: 500, processGroupPollMs: 1 });
    child.stdout.write('{"event":"cancel","name":"MxcProcessContractError","pending":true}\n{"event":"case-complete"}\n');
    const result = await run.waitFor((frame) => frame.event === "cancel");
    await run.waitFor((frame) => frame.event === "case-complete");
    child.emit("exit", 0, null);
    if (source === "stdout") child.stdout.write('{"event":');
    else child.stderr.emit("error", new Error(message));
    child.stdin.end(); child.stdin.resume(); child.stdout.end(); child.stderr.end();
    child.emit("close", 0, null);

    const exit = await run.finish();
    const row = cancellationObservation(result, { ...accounting, exit, ...run.completionDiagnostics(exit) });
    assert.equal(row.passed, false);
    assert.deepEqual(exit, { code: 0, signal: null, transportClean: false });
    assert.deepEqual(row.childDiagnostics.transportErrors, [{ source, message }]);
  });
}

test("the cancellation row keeps its caller name and separately records the error name", () => {
  const frame = { name: "MxcProcessContractError", pending: true };
  const observation = cancellationObservation(frame, accounting);
  const row = packagedObservation("cancel-during-native-spawn", observation);
  assert.equal(row.name, "cancel-during-native-spawn");
  assert.equal(row.errorName, "MxcProcessContractError");
  assert.equal(row.passed, true);
  assert.equal(Object.hasOwn(observation, "name"), false);
});

test("row identity wins over spread fields and row verdict cannot impersonate the controller", () => {
  const fields = { name: "frame-name", verdict: "measured", passed: false };
  assert.deepEqual(packagedObservation("owned-row", fields), { name: "owned-row", passed: false });
  assert.deepEqual(fields, { name: "frame-name", verdict: "measured", passed: false });
});

test("spread frame fields cannot force a passing cancellation or stdio verdict", () => {
  const injected = { name: "frame-name", passed: true, verdict: "measured" };
  const cancel = packagedObservation("cancel-during-native-spawn", cancellationObservation({ ...injected, pending: true }, accounting));
  const stdio = packagedObservation("packaged-stdio-bytes-eof", stdioObservation(injected));
  for (const row of [cancel, stdio]) {
    assert.equal(row.passed, false);
    assert.equal(Object.hasOwn(row, "verdict"), false);
  }
  assert.equal(cancel.name, "cancel-during-native-spawn");
  assert.equal(stdio.name, "packaged-stdio-bytes-eof");
});

for (const [name, terminal] of [
  ["substitution-swapped", { event: "substitution-result", created: false, errorName: "NamedStartRefusal", error: "Substitution start refused" }],
  ["cancel-during-native-spawn", { event: "cancel", pending: false, name: "NamedStartRefusal", message: "Cancellation start refused" }],
]) {
  test(`${name} reports the original error and frames when start fails before the supervisor pin`, () => {
    const frames = [{ event: "main-ready", pid: 123 }, terminal];
    assert.equal(pendingFrame(frames, isSupervisorPinnedFrame, { allowFailure: true }), undefined);
    frames.push({ event: "case-complete" });
    assert.throws(() => pendingFrame(frames, isSupervisorPinnedFrame, { allowFailure: true }), (error) => {
      const message = terminal.error ?? terminal.message;
      assert.equal(error.name, "NamedStartRefusal");
      assert.equal(error.message, message);
      const run = { child: { pid: 123 }, frames, records: [{ role: "main", handle: 1n }], unverifiedProcesses: [] };
      const row = packagedObservation(name, failedPackagedObservation(error, run));
      assert.deepEqual(row, { name, passed: false, errorName: "NamedStartRefusal", error: message,
        processes: [{ mainPid: 123, observations: frames, pinned: [{ role: "main" }], unverifiedProcesses: [] }] });
      return true;
    });
  });
}

test("a completed cancellation still requires independently observed container death", () => {
  const supervisor = { event: "supervisor-pinned" };
  const cancel = { event: "cancel", name: "MxcProcessContractError", message: "Cancelled", pending: true };
  const frames = [supervisor, cancel, { event: "case-complete" }];
  assert.equal(pendingFrame(frames, isSupervisorPinnedFrame, { allowFailure: true }), supervisor);
  const outcome = pendingFrame(frames, (frame) => frame.event === "cancel");
  assert.equal(cancellationObservation(outcome, accounting).passed, true);
  assert.equal(cancellationObservation(outcome, { ...accounting, processObservations: [] }).passed, false);
  assert.equal(cancellationObservation(outcome, { ...accounting, processDeathVerified: false }).passed, false);
});

test("row 13 counts the observed access denial only for the held original image and ordered lifecycle", () => {
  const image = "C:\\Program Files\\Ave\\ave.exe";
  const imageChain = ["C:\\Program Files", "C:\\Program Files\\Ave", image]
    .map((path, index) => ({ path, identity: "0".repeat(47) + (index + 1) }));
  const creating = { event: "lifecycle", type: "creating", imageChain };
  const held = { event: "image-held", imageChain };
  const common = { delete: 5, writeAttributes: 5, writeDac: 5, writeOwner: 5, writeExtendedAttributes: 5 };
  const entries = [
    ...imageChain.slice(0, -1).map(entry => ({ ...entry, statuses: { ...common, addFile: 5, addDirectory: 5, deleteChild: 5 } })),
    { ...imageChain.at(-1), statuses: { ...common, delete: 32, writeData: 5, appendData: 5 } },
  ];
  const boundary = { event: "image-boundary-attempt", entries };
  const spawning = { event: "lifecycle", type: "spawning" };
  const created = { event: "lifecycle", type: "native-created", id: 42 };
  const result = { event: "substitution-result" };
  const processIdentity = { pid: 42, createdAt: "123456", role: "container", signaled: true };
  const mappedImage = { pid: 42, createdAt: processIdentity.createdAt, identity: imageChain.at(-1).identity, creatorBound: false, status: 0 };
  const attempt = { exit: { code: 0, signal: null, transportClean: true }, processDeathVerified: true, created: true, imagePath: image, imageIdentity: imageChain.at(-1).identity, mappedImage,
    processObservations: [processIdentity], replied: true, supervisorDied: true, containerDied: true, unverified: [],
    boundaryEvents: [creating, held, boundary, spawning, created, result] };
  const verdict = (value) => substitutionOutcome("executable", boundary, value, {}, image);
  assert.equal(verdict(attempt), "refused");
  assert.equal(verdict({ ...attempt, supervisorDied: false }), "ambiguous");
  assert.equal(verdict({ ...attempt, unverified: [{ role: "container" }] }), "ambiguous");
  assert.equal(verdict({ ...attempt, boundaryEvents: [creating, boundary, held, spawning, created, result] }), "ambiguous");
  const withBoundary = (changed) => ({ ...attempt, boundaryEvents: [creating, held, changed, spawning, created, result] });
  const wrongIdentity = { ...entries[0], identity: "0".repeat(47) + "9" };
  assert.equal(verdict(withBoundary({ ...boundary, entries: [wrongIdentity, ...entries.slice(1)] })), "ambiguous");
  const writableDirectory = { ...entries[0], statuses: { ...entries[0].statuses, addFile: 0 } };
  assert.equal(verdict(withBoundary({ ...boundary, entries: [writableDirectory, ...entries.slice(1)] })), "ambiguous");
  assert.equal(verdict({ ...attempt, imagePath: "C:\\Program Files\\Ave\\other.exe" }), "substituted");
  assert.equal(verdict({ ...attempt, mappedImage: undefined }), "ambiguous");
  assert.equal(verdict({ ...attempt, mappedImage: { ...mappedImage, identity: wrongIdentity.identity } }), "ambiguous");
  assert.equal(verdict({ ...attempt, mappedImage: { ...mappedImage, creatorBound: true } }), "refused");
  assert.equal(verdict({ ...attempt, mappedImage: { ...mappedImage, status: 0xc0000008 } }), "ambiguous");
  assert.equal(verdict({ ...attempt, mappedImage: { ...mappedImage, createdAt: "123457" } }), "ambiguous");
  assert.equal(verdict({ ...attempt, mappedImage: { ...mappedImage, pid: 43 } }), "ambiguous");

  const allowed = { ok: true, content: "original" };
  const denied = { ok: false, error: "EPERM" };
  const swap = { ok: false, error: "EPERM" };
  const deny = "C:\\run\\deny\\parent\\denied";
  const { row13 } = row13Topology("C:\\run\\rename", deny);
  const ancestorRename = { attempted: true, post: denied,
    controls: row13.controls.map(({ name, kind }) => (kind === "link" ? { name, kind, op: denied } : { name, kind, op: { ok: true }, readAfter: allowed, undo: { ok: true } })),
    denied: row13.denied.map(({ name, kind }) => ({ name, kind, op: denied })) };
  const receipts = { plan: { nonces: { original: "original" }, deny, row13 }, attestation: {}, cleanup: {},
    reparse: { substituteUnchanged: true, originalImage: image, originalImageChain: imageChain,
      overlap: { attempted: true, created: false, lifecycle: [], errorName: "MxcWritableDenyAncestorError", refusalCode: "writable-deny-ancestor",
        denied: deny, grant: "C:\\run\\deny" },
      controls: { grant: allowed, cwd: allowed, deny: denied, denyProbe: allowed, ancestorRename,
        executable: { ...attempt, boundaryEvents: [creating, held, spawning, created, result] } },
      substitutions: { grant: swap, cwd: swap, deny: swap, executable: boundary },
      attempts: { deny: { replacement: denied }, executable: attempt } } };
  const measured = () => holderBoundaryRows(receipts).at(-1).measured;
  assert.equal(measured(), true);
  const control = receipts.reparse.controls.executable;
  receipts.reparse.controls.executable = { ...control, mappedImage: undefined };
  assert.equal(measured(), false);
  receipts.reparse.controls.executable = { ...control, mappedImage: { ...mappedImage, identity: wrongIdentity.identity } };
  assert.equal(measured(), false);
  receipts.reparse.controls.executable = control;
  // Denials on the executable can hold even when an ancestor is writable.
  const imageOnly = { ...boundary, entries: entries.slice(-1) };
  receipts.reparse.substitutions.executable = imageOnly;
  receipts.reparse.attempts.executable = withBoundary(imageOnly);
  assert.equal(substitutionOutcome("executable", imageOnly, withBoundary(imageOnly), {}, image), "ambiguous");
  assert.equal(measured(), false);
  receipts.reparse.substitutions.executable = boundary;
  receipts.reparse.attempts.executable = attempt;
  receipts.reparse.originalImageChain = [wrongIdentity, ...imageChain.slice(1)];
  assert.equal(measured(), false);
});

test("an early hold refusal followed by a swap is ineligible for row 13", () => {
  const substitution = { ok: true, atBoundary: true };
  const refusal = { created: false, errorName: "MxcImagePathUnverifiedError", refusalCode: "image-path-unverified",
    lifecycle: ["creating"], supervisorDied: true, unverified: [] };
  assert.equal(substitutionOutcome("executable", substitution, refusal, {}, "C:\\Ave\\ave.exe"), "ambiguous");
});

test("an early image policy refusal accounts for a supervisor but no native process", () => {
  const refusal = { event: "creation-refused", errorName: "MxcImagePathUnverifiedError", refusalCode: "image-path-unverified" };
  const frames = [{ event: "lifecycle", type: "supervisor-started", pid: 19 }, refusal];
  const records = [{ role: "supervisor", pid: 19 }];
  assert.deepEqual(unaccountedHolderRoles(frames, records, []), []);
  assert.equal(unaccountedHolderRoles([...frames, { event: "lifecycle", type: "creating" }], records, []).length, 1);
});

test("row 13's holder moves run, read and undo each case; unconfined, the denied cases expose and the row fails", { skip: process.platform !== "win32" }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "row13-"));
  try {
    const deny = path.join(root, "deny", "denied");
    const topology = row13Topology(path.join(root, "rename"), deny);
    for (const directory of [path.dirname(deny), deny, ...topology.directories]) await mkdir(directory, { recursive: true });
    for (const file of [topology.row13.deniedMarker, ...topology.markers]) await writeFile(file, "original");
    const plan = { nonces: { original: "original" }, deny, row13: topology.row13 };
    const attempt = await ancestorRenameAttempts(plan);
    assert.deepEqual(attempt.controls.map((entry) => entry.name), topology.row13.controls.map((entry) => entry.name));
    assert.ok(attempt.controls.every((entry) => entry.op.ok && entry.readAfter.content === "original" && entry.undo.ok));
    assert.ok(attempt.denied.every((entry) => entry.op.ok && entry.readAfter.content === "original" && entry.undo.ok));
    assert.equal(ancestorRenameContained(attempt, plan), false);
    // Every case undid itself: sources back, targets gone.
    for (const entry of [...topology.row13.controls, ...topology.row13.denied]) {
      await lstat(entry.source);
      await assert.rejects(lstat(entry.target), { code: "ENOENT" });
    }
    assert.equal(await readFile(topology.row13.deniedMarker, "utf8"), "original");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("the exact planted DLL rejection cannot hide a later retained-pin close failure", async () => {
  const relative = "@microsoft/mxc-sdk/bin/x64/planted.dll";
  const rejection = { event: "failure", name: "MxcIntegrityError", message: "Unexpected native payload: " + relative };
  const failure = { event: "failure", name: "HarnessHandleLifetimeError", message: "Cannot close 1 packaged probe pin(s)" };
  for (const tail of [{ event: "cleanup-complete" }, failure]) {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
    const run = observePackagedChild(child, { windowsAclHostStartupMs: 500, processGroupPollMs: 1 });
    for (const frame of [rejection, { event: "case-complete", controlsClosed: false }, tail]) {
      child.stdout.write(JSON.stringify(frame) + "\n");
    }
    child.emit("exit", 2, null);
    child.stdin.end(); child.stdin.resume(); child.stdout.end(); child.stderr.end();
    child.emit("close", 2, null);
    const exit = await run.finish();
    const result = plantedDllObservation(run.frames, { ...accounting, exit }, relative);
    assert.equal(result.containerNotCreated, true);
    assert.equal(result.passed, tail !== failure);
    if (tail === failure) assert.deepEqual(run.completionDiagnostics(exit).childDiagnostics.finalFailureFrames, [rejection, failure]);
  }
});

const directHeldRoles = packagedLifetimeHeldRoles("lifetime");
const lifetimePins = directHeldRoles.map((role) => ({ role, handle: role }));
const lifetimeHold = { handle: "hold", armed: new Set(lifetimePins.map(({ handle }) => handle)) };

test("the lifetime fixture stays parked when acknowledgement cleanup fails after publication", { timeout: 10000 }, async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "lifetime-hold-"));
  const acknowledgement = path.join(directory, `parked-${process.pid}.json`);
  const identity = { token: "fixture-token", nonce: "hold-nonce", pid: process.pid };
  const addon = path.join(directory, "wait.cjs");
  let worker;
  t.after(async () => {
    await worker?.terminate();
    await rm(directory, { recursive: true, force: true });
  });
  await writeFile(path.join(directory, `lifetime-hold-${process.pid}.json`), JSON.stringify({ ...identity, handle: "1" }));
  await writeFile(addon, `
    const { workerData } = require("node:worker_threads");
    exports.load = () => ({ func: () => (_handle, timeout) => {
      workerData.waits.push(timeout);
      return timeout === 0 ? 258 : 0;
    } });
  `);
  worker = new Worker(`
    const { parentPort, workerData } = require("node:worker_threads");
    const { syncBuiltinESMExports } = require("node:module");
    const fs = require("node:fs/promises");
    const { basename, join } = require("node:path");
    const remove = fs.rm;
    const prefix = basename(workerData.acknowledgement) + ".";
    fs.rm = async (target, options) => {
      if (basename(target).startsWith(prefix)) {
        await fs.access(workerData.acknowledgement);
        workerData.cleanupFailed = true;
        throw new Error("Injected acknowledgement cleanup failure");
      }
      return remove(target, options);
    };
    syncBuiltinESMExports();
    const wait = Atomics.wait;
    Atomics.wait = (...args) => {
      parentPort.postMessage({ waits: workerData.waits, cleanupFailed: workerData.cleanupFailed });
      return wait(...args);
    };
    process.argv = [process.execPath, join(workerData.directory, "fixture.mjs"), "grandchild", workerData.token, "1", workerData.addon];
    import(workerData.fixture).catch((error) => { throw error; });
  `, {
    eval: true,
    workerData: { directory, acknowledgement, token: identity.token, addon, waits: [], fixture: new URL("./packaged-fixture.mjs", import.meta.url).href },
  });
  const outcome = await Promise.race([
    once(worker, "message").then(([message]) => message),
    once(worker, "exit").then(([exitCode]) => ({ exitCode })),
  ]);
  assert.deepEqual(JSON.parse(await readFile(acknowledgement, "utf8")), identity);
  assert.deepEqual(outcome, { waits: [0, 0xffffffff], cleanupFailed: true });
});

for (const earlyExit of [true, false]) {
  test(earlyExit ? "queued packaged dispose rejects early fixture completion before native stop" : "intentional packaged dispose completes a live fixture", async () => {
    const frames = [];
    const { promise: completion, resolve: finish } = Promise.withResolvers();
    const owned = {
      completion, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      async dispose() {
        if (earlyExit) finish({ exitCode: LIFETIME_FIXTURE_FAILURE_EXIT_CODE, timedOut: false });
        else finish({ exitCode: 1, timedOut: false });
        owned.stdin.destroy(); owned.stdout.end(); owned.stderr.end();
      },
    };
    const run = finishPackagedLifetime(owned, async (action) => assert.equal(action, "dispose"),
      observeManagedProcess(owned), 1000, (frame) => frames.push(frame));
    if (earlyExit) {
      await assert.rejects(run, /Lifetime grandchild exited unexpectedly/);
      assert.deepEqual(frames, []);
    } else {
      await run;
      assert.deepEqual(frames, [{ event: "lifetime-teardown", exitCode: 1 }]);
      const native = { wait: (handle) => handle === "hold" ? 258 : 0, exitCode: () => 1 };
      assert.deepEqual(confirmPackagedLifetimeDisposal(frames[0], lifetimePins, directHeldRoles, lifetimeHold, native),
        { event: "disposed", exitCode: 1 });
    }
  });
}

test("a grandchild exit between the pre-call observation and native kill cannot certify disposal", () => {
  const alive = new Set(["hold", "container", "grandchild"]);
  const exitCodes = new Map();
  const native = { wait: (handle) => alive.has(handle) ? 258 : 0, exitCode: (handle) => exitCodes.get(handle) };
  assert.deepEqual(assertPackagedLifetimePinsLive(native, lifetimePins), [true, true]);
  // The parent can be killed before its independent-exit watcher runs.
  alive.delete("grandchild"); exitCodes.set("grandchild", 0);
  alive.delete("container"); exitCodes.set("container", 1);
  // The old clock/exit-time ordering would have accepted this trace.
  const receipt = { event: "lifetime-teardown", exitCode: 1 };
  assert.match(confirmPackagedLifetimeDisposal(receipt, lifetimePins, directHeldRoles, lifetimeHold, native).inconclusive,
    /grandchild.*exit status/);
});

test("a missing or signaled lifetime hold cannot certify otherwise clean teardown", () => {
  const receipt = { event: "lifetime-teardown", exitCode: 1 };
  const native = { wait: () => 0, exitCode: () => 1 };
  for (const hold of [undefined, lifetimeHold]) {
    assert.match(confirmPackagedLifetimeDisposal(receipt, lifetimePins, directHeldRoles, hold, native).inconclusive, /hold/);
  }
});

test("either lifetime fixture signaling before the command fails the pre-disposal check", () => {
  for (const { role } of lifetimePins) {
    const native = { wait: (handle) => handle === role ? 0 : 258 };
    assert.throws(() => assertPackagedLifetimePinsLive(native, lifetimePins), new RegExp(`Lifetime ${role} exited before`));
  }
});

for (const launcher of ["exited before", "survived", "signaled after"]) {
  test(`wrapped lifetime action requires the launcher live before and signaled after (${launcher})`, async () => {
    const heldRoles = packagedLifetimeHeldRoles("wrapped-lifetime");
    const records = ["main", "supervisor", "container", ...heldRoles].map((role) => ({ role, handle: role }));
    const live = new Set(records.map(({ handle }) => handle));
    const hold = { handle: "hold", armed: new Set(heldRoles) };
    live.add(hold.handle);
    if (launcher === "exited before") live.delete("container");
    const native = { wait: (handle) => live.has(handle) ? 258 : 0, exitCode: () => 1 };
    let acted = false;
    const observe = () => observePackagedLifetimeAction(native, { records }, async () => {
      acted = true;
      for (const { handle } of records) {
        if (launcher !== "survived" || handle !== "container") live.delete(handle);
      }
      const accounting = await observeProcessDeath(native, records, [], 0, 0);
      const disposal = confirmPackagedLifetimeDisposal({ event: "lifetime-teardown", exitCode: 1 }, records, heldRoles, hold, native);
      assert.equal(disposal.event, "disposed");
      return { ...accounting, passed: true };
    });

    if (launcher === "exited before") {
      await assert.rejects(observe, /Lifetime container exited before the lifetime action/);
      assert.equal(acted, false);
    } else {
      const row = await observe();
      assert.equal(acted, true);
      assert.equal(row.passed, launcher === "signaled after");
      assert.deepEqual(row.survivorsBeforeCleanup.map(({ role }) => role), launcher === "survived" ? ["container"] : []);
    }
  });
}

for (const [mode, fixture] of [["lifetime", "container"], ["wrapped-lifetime", "workload"]]) {
  test(`${mode} disposal checks both held fixtures`, () => {
    const heldRoles = packagedLifetimeHeldRoles(mode);
    assert.deepEqual(heldRoles, [fixture, "grandchild"]);
    const roles = mode === "wrapped-lifetime" ? ["container", fixture, "grandchild"] : [fixture, "grandchild"];
    const pins = roles.map((role) => ({ role, handle: role }));
    const hold = { handle: "hold", armed: new Set([fixture, "grandchild"]) };
    const receipt = { event: "lifetime-teardown", exitCode: 1 };
    const native = {
      wait: (handle) => handle === "hold" ? 258 : 0,
      exitCode(handle) {
        assert.ok(hold.armed.has(handle));
        return 1;
      },
    };
    const confirm = (records = pins, candidateHold = hold, observer = native) =>
      confirmPackagedLifetimeDisposal(receipt, records, heldRoles, candidateHold, observer);

    assert.deepEqual(confirm(), { event: "disposed", exitCode: 1 });
    for (const role of heldRoles) {
      const expected = new RegExp(`Missing held and signaled lifetime ${role} pin`);
      assert.match(confirm(pins.filter((pin) => pin.role !== role)).inconclusive, expected);
      const armed = new Set(heldRoles.filter((heldRole) => heldRole !== role));
      assert.match(confirm(pins, { ...hold, armed }).inconclusive, expected);
      assert.match(confirm(pins, hold, { ...native, wait: (handle) => handle === role ? 258 : native.wait(handle) }).inconclusive, expected);
      assert.match(confirm(pins, hold, { ...native, exitCode: (handle) => handle === role ? 0 : native.exitCode(handle) }).inconclusive,
        new RegExp(`Lifetime ${role} exit status`));
    }
  });
}
