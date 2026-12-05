import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { PassThrough, Writable } from "node:stream";
import { test } from "node:test";
import { armLifetimeHold, lifetimeFixtureTargets, observeMappedImage } from "./packaged-observer.mjs";
import { finishPackagedMain, releasePackagedPins } from "./packaged-processes.mjs";
import { duplicateObservedContainer, PackagedImageQueryError, pinnedProcessIdentity, removeExecutableFixtureLinks, terminatePinnedProcess } from "./packaged-protocol.mjs";

test("a live mapping match separately records whether the creator object was verified", () => {
  const leaf = { handle: "retained-file", identity: "original-file-id" };
  const closed = [];
  const native = {
    openImageProcess: () => "query",
    creationTime: () => 12n,
    pid: () => 42,
    now: () => 15n,
    sameProcess: (_, other) => ["pin", "creator"].includes(other),
    wait: () => 258,
    compareImageMapping(process, file) {
      assert.equal(process, "query");
      assert.equal(file, leaf.handle);
      return 0;
    },
    close: handle => closed.push(handle),
  };
  const expected = { pid: 42, createdAt: "12", status: 0, identity: leaf.identity };
  assert.deepEqual(observeMappedImage(native, leaf, "pin", 42, 10n), { ...expected, creatorBound: false });
  assert.deepEqual(observeMappedImage(native, leaf, "pin", 42, 10n, "other"), { ...expected, creatorBound: false });
  assert.deepEqual(observeMappedImage(native, leaf, "pin", 42, 10n, "creator"), { ...expected, creatorBound: true });
  assert.deepEqual(observeMappedImage({ ...native, compareImageMapping: () => 0xc0000001 }, leaf, "pin", 42, 10n, "creator"),
    { pid: 42, createdAt: "12", status: 0xc0000001, creatorBound: true });
  assert.throws(() => observeMappedImage(native, leaf, "different-object-at-pid", 42, 10n, "creator"), /live process/);
  assert.throws(() => observeMappedImage(native, leaf, "pin", 42, 13n, "creator"), /live process/);
  assert.deepEqual(closed, Array(6).fill("query"));
});

test("the lifetime hold uses only independently challenged handles with duplication access", async () => {
  const pins = [
    { role: "container", pid: 42, createdAt: "12", handle: "transferred" },
    { role: "grandchild", pid: 43, createdAt: "13", handle: "grandchild" },
  ];
  const heldRoles = ["container", "grandchild"];
  const challenged = new Map([["container", "challenged-container"], ["grandchild", "grandchild"]]);
  const duplicationAccess = new Set(challenged.values());
  const attempts = [], parked = new Map();
  const hold = {
    armed: new Set(),
    duplicateInto(handle) {
      attempts.push(handle);
      assert.ok(duplicationAccess.has(handle));
      return `event-for-${handle}`;
    },
  };
  const native = {
    sameProcess(first, second) {
      assert.deepEqual([first, second], ["challenged-container", "transferred"]);
      return true;
    },
    pid: () => 42,
    creationTime: () => 12n,
  };
  const arm = (observer, handles) => armLifetimeHold(hold, lifetimeFixtureTargets(observer, pins, handles, heldRoles),
    (pid, nonce, handle) => {
      assert.equal(handle, pid === 42 ? "event-for-challenged-container" : "event-for-grandchild");
      parked.set(pid, { pid, nonce });
    },
    (pid) => parked.get(pid));

  assert.throws(() => arm({ ...native, sameProcess: () => false }, challenged), /does not match its retained pin/);
  assert.throws(() => arm({ ...native, pid: () => 99 }, challenged), /does not match its retained pin/);
  assert.throws(() => arm({ ...native, creationTime: () => 99n }, challenged), /does not match its retained pin/);
  assert.throws(() => arm(native, new Map([["grandchild", "grandchild"]])), /Missing challenged lifetime container handle/);
  assert.deepEqual(attempts, []);

  await arm(native, challenged);
  assert.deepEqual(attempts, ["grandchild", "challenged-container"]);
  assert.deepEqual([...hold.armed], ["grandchild", "transferred"]);
});

for (const field of ["pid", "nonce"]) {
  test(`a mismatched hold acknowledgement ${field} leaves only the acknowledged pin armed`, async () => {
    const targets = [
      { pin: { pid: 42, handle: "parent-pin" }, handle: "challenged-parent" },
      { pin: { pid: 43, handle: "grandchild-pin" }, handle: "challenged-grandchild" },
    ];
    const hold = { armed: new Set(), duplicateInto: (handle) => `event-for-${handle}` };
    const acknowledgements = new Map();
    await assert.rejects(armLifetimeHold(hold, targets, (pid, nonce) => {
      acknowledgements.set(pid, { pid, nonce });
    }, (pid) => {
      const acknowledgement = acknowledgements.get(pid);
      return pid === 42 ? { ...acknowledgement, [field]: field === "pid" ? 999 : "wrong-nonce" } : acknowledgement;
    }), /Mismatched lifetime hold acknowledgement/);
    assert.deepEqual([...hold.armed], ["grandchild-pin"]);
  });
}

test("emergency cleanup opens only query, synchronize, and terminate access", () => {
  const closed = [];
  const native = {
    wait: () => 258,
    pid: () => 42,
    open(rights, inherit, pid) {
      assert.deepEqual([rights, inherit, pid], [0x00101001, false, 42]);
      return "cleanup";
    },
    sameProcess: (pin, handle) => pin === "retained" && handle === "cleanup",
    terminate(handle, code) {
      assert.deepEqual([handle, code], ["cleanup", 74]);
      return true;
    },
    close: (handle) => closed.push(handle),
  };
  terminatePinnedProcess(native, "retained", 74);
  assert.deepEqual(closed, ["cleanup"]);
});

test("a failed native close is reported after attempting the other released pins", async () => {
  const closed = [];
  await assert.rejects(releasePackagedPins(async () => {}, ["supervisor", "container"], (handle) => {
    closed.push(handle);
    return handle !== "supervisor";
  }), /Cannot close 1 packaged probe pin/);
  assert.deepEqual(closed, ["supervisor", "container"]);
});

for (const cleanupFailed of [false, true]) {
  test(`diagnostic main waits for release, cleanup and output before exit (${cleanupFailed ? "failed" : "clean"})`, async () => {
    const calls = [];
    const output = new Writable({
      write(chunk, _encoding, callback) {
        setImmediate(() => {
          const line = String(chunk).trim();
          if (line) calls.push(JSON.parse(line).event);
          callback();
        });
      },
    });
    const { promise: acknowledged, resolve: acknowledge } = Promise.withResolvers();
    const finishing = finishPackagedMain(async () => {
      output.write('{"event":"result"}\n');
      try {
        await releasePackagedPins(() => acknowledged, ["pin"], () => {
          calls.push("close-pin");
          return !cleanupFailed;
        });
      } catch {
        output.write('{"event":"cleanup-failure"}\n');
      }
      calls.push("close-proxy");
      return cleanupFailed ? 2 : 0;
    }, output, (code) => calls.push(code));
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(calls, ["result"]);
    acknowledge();
    await finishing;
    assert.deepEqual(calls, cleanupFailed
      ? ["result", "close-pin", "close-proxy", "cleanup-failure", 2]
      : ["result", "close-pin", "close-proxy", 0]);
  });
}

test("an output failure keeps a completed diagnostic main nonzero", async () => {
  const output = new Writable({ write(_chunk, _encoding, callback) { callback(new Error("Broken output")); } });
  const exits = [];
  await finishPackagedMain(async () => 0, output, (code) => exits.push(code));
  assert.deepEqual(exits, [2]);
});

function releaseControl() {
  const input = new PassThrough(), controls = createInterface({ input });
  let closed = false, resolve, reject;
  const released = new Promise((yes, no) => { resolve = yes; reject = no; });
  void released.catch(() => {});
  controls.on("line", (line) => { if (JSON.parse(line).action === "release") resolve(); });
  controls.once("close", () => { closed = true; reject(new Error("Probe controller disconnected")); });
  return { input, controls, command(action) {
    assert.equal(action, "release");
    return closed ? Promise.reject(new Error("Probe controller disconnected")) : released;
  } };
}

for (const mode of ["echo", "lifetime", "cancel"]) {
  test(`${mode} pins stay open through case-complete until explicit release (unit handle model)`, async () => {
    const control = releaseControl(), closed = [], frames = [];
    const handles = ["supervisor", "container"];
    let containerClosed = false;
    const closing = (handle) => { closed.push(handle); if (handle === "container") containerClosed = true; };
    try {
      for (const event of ["native-created", "container-pinned", "stopped", "cancel", "case-complete"]) frames.push(event);
      const finishing = releasePackagedPins(control.command, handles, closing);
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(closed, []);
      // A retained model object can be duplicated after cancellation settles.
      // This does not claim a native process handle or Windows death result.
      const native = {
        pid: () => containerClosed ? 999 : 59400,
        identity: () => ({ createdAt: 123n, imagePath: "owned-copy" }),
      };
      assert.deepEqual(pinnedProcessIdentity(native, "duplicated-container", 59400), { createdAt: 123n, imagePath: "owned-copy" });
      assert.equal(frames.at(-1), "case-complete");
      control.input.write(JSON.stringify({ action: "release" }) + "\n");
      await finishing;
      assert.deepEqual(closed, handles);
    } finally { control.controls.close(); control.input.destroy(); }
  });
}

for (const disconnectedFirst of [false, true]) {
  test(`control EOF ${disconnectedFirst ? "before" : "during"} release wait fails without silently closing pins`, async () => {
    const control = releaseControl(), closed = [];
    try {
      if (disconnectedFirst) {
        const ended = once(control.controls, "close"); control.input.end(); await ended;
      }
      const finishing = releasePackagedPins(control.command, ["supervisor", "container"], (handle) => closed.push(handle));
      const rejected = assert.rejects(finishing, /Harness handle-lifetime contract failed: controller disconnected before explicit release/);
      if (!disconnectedFirst) control.input.end();
      await rejected;
      assert.deepEqual(closed, []);
    } finally { control.controls.close(); control.input.destroy(); }
  });
}

test("PID mismatch precedes any identity query", () => {
  let queried = false;
  const native = { pid: () => 12345, identity() { queried = true; throw new Error("Generic identity failure"); } };
  assert.throws(() => pinnedProcessIdentity(native, "duplicate", 59400), { message: "Measured process PID mismatch; possible handle-lifetime race: expected 59400, got 12345" });
  assert.equal(queried, false);
});

test("PID query failure propagates from the native observer before identity", () => {
  const cause = new Error("GetProcessId failed (6)");
  let queried = false;
  const native = { pid() { throw cause; }, identity() { queried = true; } };
  assert.throws(() => pinnedProcessIdentity(native, "duplicate", 59400), (error) => error === cause);
  assert.equal(queried, false);
});

test("a matching PID cannot hide a failed identity query", () => {
  const cause = new Error("QueryFullProcessImageNameW failed (31)");
  const native = { pid: () => 59400, identity() { throw cause; } };
  assert.throws(() => pinnedProcessIdentity(native, "duplicate", 59400), (error) => error === cause);
});

function exitedIdentityModel() {
  const pinTime = { pid: 59400, createdAt: "123", imagePath: "C:\\Owned\\Ave.exe", expectedImagePath: "c:\\owned\\Ave.exe", aliveAtPinTime: true };
  const cause = new PackagedImageQueryError(123n, 31);
  const waits = [];
  const native = { pid: () => 59400, identity() { throw cause; }, wait(handle, timeout) { waits.push([handle, timeout]); return 0; } };
  return { native, cause, waits, pinTime };
}

test("a signaled model handle accepts matching PID, creation time and live pin-time image evidence", () => {
  const f = exitedIdentityModel();
  assert.deepEqual(pinnedProcessIdentity(f.native, "duplicate", 59400, f.pinTime), {
    createdAt: 123n, imagePath: "C:\\Owned\\Ave.exe",
    identityEvidence: "exited-before-duplication: pid+createdAt+pin-time image", imageQueryErrorCode: 31,
  });
  assert.deepEqual(f.waits, [["duplicate", 0]]);
});

test("cleanup can retain a signaled process whose own queried image differs from the package", () => {
  const f = exitedIdentityModel();
  const imagePath = "C:\\Decoy\\Ave.exe";
  const evidence = {
    pid: f.pinTime.pid, createdAt: f.pinTime.createdAt, imagePath, expectedImagePath: imagePath,
    observedOnRetainedHandle: true,
  };
  assert.equal(pinnedProcessIdentity(f.native, "duplicate", evidence.pid, evidence).imagePath, imagePath);
  assert.throws(() => pinnedProcessIdentity(f.native, "duplicate", evidence.pid, { ...evidence, createdAt: "124" }), /creation time mismatch/);
  const closed = [];
  Object.assign(f.native, {
    duplicateProcessHandle(source, handle) {
      assert.deepEqual([source, handle], ["main", "source-container"]);
      return "duplicate";
    },
    close(handle) { closed.push(handle); },
  });
  const pin = { ...evidence, handle: "source-container" };
  const retained = duplicateObservedContainer(f.native, "main", pin, 120n);
  assert.equal(retained.handle, "duplicate");
  assert.equal(retained.imagePath, imagePath);
  assert.deepEqual(closed, []);
  assert.throws(() => duplicateObservedContainer(f.native, "main", pin, 124n), /identity mismatch/);
  assert.deepEqual(closed, ["duplicate"]);
});

test("a running model handle cannot substitute pin-time evidence for a failed image query", () => {
  const f = exitedIdentityModel();
  f.native.wait = () => 258;
  assert.throws(() => pinnedProcessIdentity(f.native, "duplicate", 59400, f.pinTime), (error) => error === f.cause);
});

test("an exited process creation-time mismatch is a hard failure", () => {
  const f = exitedIdentityModel();
  for (const createdAt of ["124", "0", undefined]) {
    assert.throws(() => pinnedProcessIdentity(f.native, "duplicate", 59400, { ...f.pinTime, createdAt }), /creation time mismatch/);
  }
});

test("an exited process requires a resolved image recorded while alive", () => {
  const f = exitedIdentityModel();
  for (const partial of [{ imagePath: undefined }, { imagePath: "" }, { imagePath: "relative.exe" }, { aliveAtPinTime: false }, { aliveAtPinTime: undefined },
    { expectedImagePath: undefined }, { expectedImagePath: "relative.exe" }]) {
    assert.throws(() => pinnedProcessIdentity(f.native, "duplicate", 59400, { ...f.pinTime, ...partial }), /Missing live pin-time image evidence/);
  }
});

test("absent pin frames and image-path resolution errors cannot identify an exited process", () => {
  const f = exitedIdentityModel();
  assert.throws(() => pinnedProcessIdentity(f.native, "duplicate", 59400), (error) => error === f.cause);
  const resolutionFailure = new Error("realpath failed");
  f.native.identity = () => { throw resolutionFailure; };
  assert.throws(() => pinnedProcessIdentity(f.native, "duplicate", 59400, f.pinTime), (error) => error === resolutionFailure);
});

test("a mismatching pin-time image or PID cannot identify an exited process", () => {
  const f = exitedIdentityModel();
  assert.throws(() => pinnedProcessIdentity(f.native, "duplicate", 59400, { ...f.pinTime, imagePath: "C:\\Other\\Ave.exe" }), /pin-time image mismatch/);
  assert.throws(() => pinnedProcessIdentity(f.native, "duplicate", 59400, { ...f.pinTime, pid: 1 }), /creation time mismatch/);
  f.native.pid = () => 1;
  assert.throws(() => pinnedProcessIdentity(f.native, "duplicate", 59400, f.pinTime), /process PID mismatch/);
});

test("time-query failures and failed signal waits cannot use pin-time evidence", () => {
  const f = exitedIdentityModel();
  f.native.wait = () => 0xffffffff;
  assert.throws(() => pinnedProcessIdentity(f.native, "duplicate", 59400, f.pinTime), (error) => error === f.cause);
  const failedTimes = new Error("GetProcessTimes failed (6)");
  f.native.identity = () => { throw failedTimes; };
  assert.throws(() => pinnedProcessIdentity(f.native, "duplicate", 59400, f.pinTime), (error) => error === failedTimes);
});

test("executable fixture teardown removes link names and preserves the target and ordinary entries", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "probe-image-cleanup-"));
  const target = path.join(root, "target"), link = path.join(root, "image");
  try {
    await mkdir(target);
    const marker = path.join(target, "identity");
    await writeFile(marker, "unchanged");
    await symlink(target, link, "junction");
    await symlink(target, link + "-original", "junction");
    assert.equal(await removeExecutableFixtureLinks(link), true);
    await writeFile(link, "unexpected ordinary file");
    assert.equal(await removeExecutableFixtureLinks(link), false);
    assert.equal(await readFile(link, "utf8"), "unexpected ordinary file");
    assert.equal(await readFile(marker, "utf8"), "unchanged");
  } finally { await rm(root, { recursive: true, force: true }); }
});
