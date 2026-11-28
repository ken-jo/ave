import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { assertOfficePipeAbsent, OFFICE_GREETING_HEX, OfficePipeReadinessError, waitForOfficePipe } from "../../__tests__/support/office-pipe-readiness.js";

it("refuses a pre-existing pipe path before starting the office", () => {
  const directory = mkdtempSync(join(tmpdir(), "ave-office-ready-"));
  const pipe = join(directory, "office.sock");
  try {
    expect(() => assertOfficePipeAbsent(pipe)).not.toThrow();
    writeFileSync(pipe, "");
    expect(() => assertOfficePipeAbsent(pipe)).toThrow(OfficePipeReadinessError);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it("rejects a full greeting from another group and waits past a short greeting from its office", async () => {
  const probe = vi.fn()
    .mockResolvedValueOnce({ group: 12, bytes: OFFICE_GREETING_HEX })
    .mockResolvedValueOnce({ group: 34, bytes: OFFICE_GREETING_HEX.slice(0, 8) })
    .mockResolvedValueOnce({ group: 34, bytes: OFFICE_GREETING_HEX });
  await waitForOfficePipe({ pipe: "office.sock", group: 34, timeoutMs: 1_000,
    office: () => ({ exitCode: null, signal: null, stderr: "" }), probe });
  expect(probe).toHaveBeenCalledTimes(3);
});

it("reports the last read and office exit when the office dies before its greeting completes", async () => {
  const office = vi.fn()
    .mockReturnValueOnce({ exitCode: null, signal: null, stderr: "" })
    .mockReturnValueOnce({ exitCode: 13, signal: null, stderr: "office stopped" });
  const observation = { group: 34, bytes: "496e" };
  const ready = waitForOfficePipe({ pipe: "office.sock", group: 34, timeoutMs: 1_000,
    office, probe: async () => observation });
  await expect(ready).rejects.toBeInstanceOf(OfficePipeReadinessError);
  await expect(ready).rejects.toMatchObject({ pipe: "office.sock", office: { exitCode: 13, stderr: "office stopped" }, observation });
});
