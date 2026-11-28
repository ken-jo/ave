import assert from "node:assert/strict";
import { test } from "node:test";
import { cancellationObservation, failedPackagedObservation, packagedObservation, pendingFrame, stdioObservation } from "./packaged-protocol.mjs";
import { substitutionOutcome } from "./packaged-release-gate.mjs";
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

test("a certified substitution refusal still requires an independently pinned and stopped supervisor", () => {
  const supervisor = { event: "supervisor-pinned" };
  const substitution = { ok: true, atBoundary: true };
  const refusal = { event: "substitution-result", created: false, errorName: "MxcLaunchRejectedError", error: "Native image refused",
    launch: { operation: "create", ffiStatus: 1, nativeCode: "5" }, substitution };
  const frames = [supervisor, refusal, { event: "case-complete" }];
  assert.equal(pendingFrame(frames, supervisorPin, { allowFailure: true }), supervisor);
  const outcome = pendingFrame(frames, (frame) => frame.event === "substitution-result", { allowFailure: true });
  const attempt = { ...outcome, lifecycle: ["creating", "spawning"], supervisorDied: true, unverified: [] };
  const verdict = (value) => substitutionOutcome("executable", substitution, value, {}, undefined, ["5"]);
  assert.equal(verdict(attempt), "refused");
  assert.equal(verdict({ ...attempt, supervisorDied: false }), "ambiguous");
  assert.equal(verdict({ ...attempt, unverified: [{ role: "container" }] }), "ambiguous");
});
test("an image hold refusal accounts for no container only before SDK invocation", () => {
  const refusal = { event: "creation-refused", errorName: "MxcImagePathUnverifiedError", refusalCode: "image-path-unverified" };
  const substitution = { ok: true, atBoundary: true };
  const verdict = (lifecycle) => substitutionOutcome("executable", substitution, {
    ...refusal, created: false, lifecycle, supervisorDied: true, unverified: [],
  }, {}, undefined);
  const frames = [{ event: "lifecycle", type: "creating" }, refusal];
  assert.equal(verdict(["creating"]), "refused");
  assert.deepEqual(unaccountedHolderRoles(frames, [], []), []);
  assert.equal(verdict(["creating", "spawning"]), "ambiguous");
  assert.equal(unaccountedHolderRoles([...frames, { event: "lifecycle", type: "spawning" }], [], []).length, 1);
});
