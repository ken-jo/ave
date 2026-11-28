import assert from "node:assert/strict";
import { test } from "node:test";
import { cancellationObservation, failedPackagedObservation, packagedObservation, pendingFrame, stdioObservation } from "./packaged-protocol.mjs";
import { releaseGateRows, substitutionOutcome } from "./packaged-release-gate.mjs";
import { unaccountedHolderRoles } from "./process-lifecycle.mjs";

const accounting = { exit: { code: 0, signal: null }, processDeathVerified: true,
  processObservations: [{ role: "container", signaled: true }] };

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

const supervisorPin = (frame) => frame.event === "supervisor-pinned";

for (const [name, terminal] of [
  ["substitution-swapped", { event: "substitution-result", created: false, errorName: "NamedStartRefusal", error: "Substitution start refused" }],
  ["cancel-during-native-spawn", { event: "cancel", pending: false, name: "NamedStartRefusal", message: "Cancellation start refused" }],
]) {
  test(`${name} reports the original error and frames when start fails before the supervisor pin`, () => {
    const frames = [{ event: "main-ready", pid: 123 }, terminal];
    assert.equal(pendingFrame(frames, supervisorPin, { allowFailure: true }), undefined);
    frames.push({ event: "case-complete" });
    assert.throws(() => pendingFrame(frames, supervisorPin, { allowFailure: true }), (error) => {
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
  assert.equal(pendingFrame(frames, supervisorPin, { allowFailure: true }), supervisor);
  const outcome = pendingFrame(frames, (frame) => frame.event === "cancel");
  assert.equal(cancellationObservation(outcome, accounting).passed, true);
  assert.equal(cancellationObservation(outcome, { ...accounting, processObservations: [] }).passed, false);
  assert.equal(cancellationObservation(outcome, { ...accounting, processDeathVerified: false }).passed, false);
});

test("row 13 counts the observed access denial only for the held original image and ordered lifecycle", () => {
  const image = "C:\\Ave\\ave.exe";
  const creating = { event: "lifecycle", type: "creating" };
  const held = { event: "image-held", imagePath: image, fileIdentity: "42:17" };
  const boundary = { event: "image-boundary-attempt", deleteStatus: 32, writeAttributesStatus: 5 };
  const spawning = { event: "lifecycle", type: "spawning" };
  const created = { event: "lifecycle", type: "native-created" };
  const result = { event: "substitution-result" };
  const attempt = { created: true, imagePath: image, replied: true, supervisorDied: true, containerDied: true, unverified: [],
    boundaryEvents: [creating, held, boundary, spawning, created, result] };
  const verdict = (value) => substitutionOutcome("executable", boundary, value, {}, image);
  assert.equal(verdict(attempt), "refused");
  assert.equal(verdict({ ...attempt, supervisorDied: false }), "ambiguous");
  assert.equal(verdict({ ...attempt, unverified: [{ role: "container" }] }), "ambiguous");
  assert.equal(verdict({ ...attempt, boundaryEvents: [creating, boundary, held, spawning, created, result] }), "ambiguous");
  assert.equal(verdict({ ...attempt, boundaryEvents: [creating, held, { ...boundary, writeAttributesStatus: 0 }, spawning, created, result] }), "ambiguous");
  assert.equal(verdict({ ...attempt, imagePath: "C:\\Ave\\other.exe" }), "substituted");

  const allowed = { ok: true, content: "original" };
  const denied = { ok: false, error: "EPERM" };
  const swap = { ok: false, error: "EPERM" };
  const receipts = { plan: { nonces: { original: "original" } }, attestation: {}, cleanup: {},
    reparse: { substituteUnchanged: true, originalImage: image, originalImageIdentity: held.fileIdentity,
      controls: { grant: allowed, cwd: allowed, deny: denied, denyProbe: allowed,
        executable: { ...attempt, boundaryEvents: [creating, held, spawning, created, result] } },
      substitutions: { grant: swap, cwd: swap, deny: swap, executable: boundary },
      attempts: { deny: { replacement: denied }, executable: attempt } } };
  const measured = () => releaseGateRows(receipts).at(-1).measured;
  assert.equal(measured(), true);
  receipts.reparse.originalImageIdentity = "42:18";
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
  const records = [{ role: "supervisor" }];
  assert.deepEqual(unaccountedHolderRoles(frames, records, []), []);
  assert.equal(unaccountedHolderRoles([...frames, { event: "lifecycle", type: "creating" }], records, []).length, 1);
});
