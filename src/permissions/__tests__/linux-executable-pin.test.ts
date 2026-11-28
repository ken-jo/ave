import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { executableIdentity, verifyLinuxExecutable } from "../linux-executable-pin.js";

vi.mock(import("node:fs/promises"), async (importOriginal) => {
  const fs = await importOriginal();
  return { ...fs, open: vi.fn(fs.open) };
});

it("retries a shared refusal after the original executable path is restored", async () => {
  const directory = mkdtempSync(join(tmpdir(), "ave-pin-"));
  const programs = join(directory, "programs");
  const moved = join(directory, "moved");
  const path = join(programs, "helper");
  const bytes = "pinned executable";
  const pin = createHash("sha256").update(bytes).digest("hex");
  const openFile = vi.mocked(open);
  const { open: realOpen } = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  try {
    mkdirSync(programs);
    writeFileSync(path, bytes);
    const originalIdentity = executableIdentity(path);
    openFile.mockImplementationOnce(async (...args) => {
      await Promise.resolve();
      renameSync(programs, moved);
      try {
        return await realOpen(...args);
      } finally {
        renameSync(moved, programs);
      }
    });

    const refused = verifyLinuxExecutable(path, pin);
    expect(verifyLinuxExecutable(path, pin)).toBe(refused);
    expect(await refused).toBeUndefined();
    expect(executableIdentity(path)).toBe(originalIdentity);
    expect(await verifyLinuxExecutable(path, pin)).toBe(originalIdentity);
    expect(await verifyLinuxExecutable(path, pin)).toBe(originalIdentity);
    expect(openFile).toHaveBeenCalledTimes(2);

    writeFileSync(path, "changed");
    expect(await verifyLinuxExecutable(path, pin)).toBeUndefined();
    expect(openFile).toHaveBeenCalledTimes(3);
  } finally {
    openFile.mockClear();
    rmSync(directory, { recursive: true, force: true });
  }
});
