import { mkdtempSync, readdirSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, expect } from "vitest";
import { bootWindowsHomeDriftFixture } from "../../__tests__/support/windows-home-drift.js";
import { useConfigurationOwner as registerConfigurationOwner } from "../../__tests__/support/configuration-owner.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { MemoryManager } from "../memory-manager.js";

registerConfigurationOwner();

it.runIf(process.platform === "win32").each(["index", "managed note"] as const)(
  "refuses %s writes before creating any entry under the drifted memory store",
  async (operation) => {
    const parent = mkdtempSync(join(tmpdir(), "memory-authority-"));
    const fixture = bootWindowsHomeDriftFixture(parent);
    try {
      const manager = new MemoryManager();
      const notes = join(fixture.home, "memories");
      unlinkSync(join(notes, "MEMORY.md"));
      const before = readdirSync(notes);
      fixture.restamp();

      const mutation = operation === "index"
        ? manager.updateMemoryIndex("# Refused index")
        : manager.saveMemory("Refused title", "Refused note", {}, "user");
      await expect(mutation).rejects.toMatchObject({ reason: "permissions" });
      expect(readdirSync(notes)).toEqual(before);
    } finally {
      fixture.close();
      await cleanupTmpDir(parent);
    }
  },
);
