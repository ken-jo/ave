import { describe, it } from "vitest";
import {
  BOOT_ONLY_RESTART, checkRecoveryMatrix, checkRecoverySource, RECOVERY_INVARIANT, recoveryCells, recoverySeeds,
  type MutationAdmissionFixture,
} from "./mutation-admission-recovery.js";

// Kept apart from the matrix module: these cases are Windows-only, and the matrix suites must not inherit their gate.
export function registerSupplementalRecoveryTests(fixture: MutationAdmissionFixture): void {
  it.runIf(process.platform === "win32").each([false, null, [], {}, { "provider:marker-router": "invalid" }].map((marker) => ({ marker })))(
    "retains an independently derived recovery key with invalid settings marker %j", async (variant) => {
      const cell = recoveryCells.find((candidate) => candidate.source === "RI" && candidate.selector === "absent"
        && candidate.payload === "valid name" && candidate.record === "absent" && candidate.step === BOOT_ONLY_RESTART);
      if (!cell) throw new Error("Expected invalid marker restart fixture");
      await checkRecoverySource(fixture, cell, variant);
    },
  );
  it.runIf(process.platform === "win32").each(["remove", "reinstall"] as const)(
    "settings file absent, selector absent, valid provider payload, clear payload + boot-only restart: %s",
    (action) => checkRecoveryMatrix(
      fixture,
      { marker: "absent", selector: "absent", payload: "valid name", review: "review13 P1-a" },
      BOOT_ONLY_RESTART, false, false, action,
    ), 60_000,
  );

  describe.each(recoverySeeds.filter(({ review }) => review !== "matrix").flatMap((seed) =>
    (["remove", "reinstall"] as const).map((step) => ({ ...seed, step }))))(
    "$review same boot step=$step",
    ({ step, ...seed }) => {
      it.runIf(process.platform === "win32")(RECOVERY_INVARIANT, () => checkRecoveryMatrix(fixture, seed, step, true), 60_000);
    },
  );

  it.runIf(process.platform === "win32")("unions legacy declaration keys across repeated ordinary saves", () =>
    checkRecoveryMatrix(fixture, { marker: "absent", selector: "absent", payload: "valid name", review: "matrix" }, "clear payload + restart", false, true));
}
