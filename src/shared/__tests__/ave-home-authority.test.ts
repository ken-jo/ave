import { mkdtempSync, mkdirSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, expect, vi } from "vitest";
import { bootWindowsHomeDriftFixture } from "../../__tests__/support/windows-home-drift.js";
import { useConfigurationOwner as registerConfigurationOwner } from "../../__tests__/support/configuration-owner.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { replaceAveHomeAuthorityFileIf, retryAveHomeRename, writeAveHomeAuthorityFile } from "../ave-home-authority.js";
import * as windowsPathFacts from "../windows-path-facts.js";
import { carryPluginStateDirs } from "../../plugins/plugin-storage-layout.js";

registerConfigurationOwner();

it.runIf(process.platform === "win32")("shares one stable root proof within each write and rechecks a changed root before publication", async () => {
  const parent = mkdtempSync(join(tmpdir(), "authority-write-"));
  const fixture = bootWindowsHomeDriftFixture(parent);
  const path = join(fixture.home, "config", "authority-write.json");
  const reads = vi.spyOn(windowsPathFacts, "readWindowsDacls");
  try {
    writeAveHomeAuthorityFile(path, "one");
    expect(reads).toHaveBeenCalledTimes(1);
    writeAveHomeAuthorityFile(path, "two");
    expect(reads).toHaveBeenCalledTimes(2);
    expect(() => replaceAveHomeAuthorityFileIf(path, "three", () => {
      fixture.restamp();
      return true;
    })).toThrow();
    expect(readFileSync(path, "utf8")).toBe("two");
  } finally {
    reads.mockRestore();
    fixture.close();
    await cleanupTmpDir(parent);
  }
});

it.runIf(process.platform === "win32")("keeps plugin state in the source when its own root evidence is refused", async () => {
  const parent = mkdtempSync(join(tmpdir(), "carry-roots-"));
  const fixture = bootWindowsHomeDriftFixture(parent);
  try {
    const source = join(fixture.home, "source");
    const destinationHome = join(parent, "destination-home");
    const destination = join(destinationHome, "destination");
    mkdirSync(join(source, "data"), { recursive: true });
    mkdirSync(destination, { recursive: true });
    writeFileSync(join(source, "data", "state.txt"), "predecessor");
    fixture.restamp();
    vi.stubEnv("AVE_HOME", destinationHome);

    await expect(carryPluginStateDirs(source, destination, { onConflict: "reject" }, {
      sourceHome: fixture.home, destinationHome,
    })).rejects.toMatchObject({ reason: "permissions", path: join(source, "data") });
    expect(existsSync(join(source, "data", "state.txt"))).toBe(true);
    expect(existsSync(join(destination, "data"))).toBe(false);
  } finally {
    fixture.close();
    await cleanupTmpDir(parent);
  }
});

it.runIf(process.platform === "win32").each(["source", "destination", "neither"] as const)(
  "keeps both conflicting state directories on source refusal when %s is empty",
  async (empty) => {
    const parent = mkdtempSync(join(tmpdir(), "carry-conflict-"));
    const fixture = bootWindowsHomeDriftFixture(parent);
    try {
      const source = join(fixture.home, "source");
      const destinationHome = join(parent, "destination-home");
      const destination = join(destinationHome, "destination");
      for (const [label, root] of [["source", source], ["destination", destination]]) {
        mkdirSync(join(root, "data"), { recursive: true });
        if (label !== empty) writeFileSync(join(root, "data", "state.txt"), label);
      }
      fixture.restamp();
      vi.stubEnv("AVE_HOME", destinationHome);
      const moveAside = vi.fn(async () => {});

      await expect(carryPluginStateDirs(source, destination, {
        onConflict: "resolve", unattributedRoot: destination, moveAside,
      }, { sourceHome: fixture.home, destinationHome })).rejects.toMatchObject({ reason: "permissions" });
      expect(moveAside).not.toHaveBeenCalled();
      expect(existsSync(join(source, "data"))).toBe(true);
      expect(existsSync(join(destination, "data"))).toBe(true);
      expect(existsSync(join(source, "data", "state.txt"))).toBe(empty !== "source");
      expect(existsSync(join(destination, "data", "state.txt"))).toBe(empty !== "destination");
    } finally {
      fixture.close();
      await cleanupTmpDir(parent);
    }
  },
);

it.runIf(process.platform === "win32")("probes a shared root once per move attempt and refuses a restamped retry", async () => {
  const parent = mkdtempSync(join(tmpdir(), "retry-root-"));
  const fixture = bootWindowsHomeDriftFixture(parent);
  const readDacls = vi.spyOn(windowsPathFacts, "readWindowsDacls");
  try {
    const from = join(fixture.home, "source");
    const to = join(fixture.home, "destination");
    const move = vi.fn(async () => {
      fixture.restamp();
      throw Object.assign(new Error("fixture lock"), { code: "EBUSY" });
    });
    await expect(retryAveHomeRename(from, to, move, { sleep: async () => {} }, {
      sourceHome: fixture.home, destinationHome: fixture.home.toUpperCase(),
    })).rejects.toMatchObject({ reason: "permissions" });
    expect(move).toHaveBeenCalledTimes(1);
    expect(readDacls).toHaveBeenCalledTimes(2);
  } finally {
    readDacls.mockRestore();
    fixture.close();
    await cleanupTmpDir(parent);
  }
});
