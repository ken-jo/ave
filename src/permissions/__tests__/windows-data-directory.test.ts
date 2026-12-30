import { mkdtempSync, mkdirSync, realpathSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";
import { deferred } from "../../__tests__/support/deferred.js";
import * as pathFacts from "../../shared/windows-path-facts.js";
import type { WindowsPathFacts } from "../../shared/windows-path-facts.js";
import { admitWindowsDataDirectory, windowsDataDirectoryIdentity } from "../windows-data-directory.js";

withSourceHostResources();

const LEAF = "C:\\profile\\mcp-data\\own";
function component(canonical: string, fileId: string): Omit<WindowsPathFacts, "ancestors"> {
  return { canonical, fileId, volumeSerial: "1", volumeSerialNumber: "1", fileIndex: fileId,
    exists: true, changeTime: "0", attributes: 16, reparseTag: 0, directory: true, reparseTarget: null };
}
function facts(): WindowsPathFacts {
  return { ...component(LEAF, "4"), ancestors: [
    component("C:\\", "1"), component("C:\\profile", "2"), component("C:\\profile\\mcp-data", "3"),
  ] };
}

describe("Windows marketplace data identity", () => {
  it.runIf(process.platform === "win32")("uses an asynchronous observation and refuses a replacement under the same name", async () => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ave-data-inspection-")));
    const directory = join(root, "mcp-data", "own");
    const sync = vi.spyOn(pathFacts, "pinWindowsPaths");
    try {
      mkdirSync(directory, { recursive: true });
      const before = await admitWindowsDataDirectory(directory);
      renameSync(directory, join(root, "old"));
      mkdirSync(directory);
      const after = await admitWindowsDataDirectory(directory);
      expect(after).not.toBe(before);
      expect(sync).not.toHaveBeenCalled();
    } finally {
      sync.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.runIf(process.platform === "win32")("discards an otherwise valid pin when launch is cancelled during inspection", async () => {
    const owner = new AbortController();
    const entered = deferred<void>();
    const release = deferred<void>();
    const read = vi.spyOn(pathFacts, "pinWindowsBootPaths").mockImplementationOnce(async () => {
      entered.resolve();
      await release.promise;
      return [facts()];
    });
    try {
      const pending = admitWindowsDataDirectory(LEAF, owner.signal);
      await entered.promise;
      owner.abort(new Error("cancelled launch"));
      release.resolve();
      await expect(pending).rejects.toThrow("cancelled launch");
    } finally {
      release.resolve();
      read.mockRestore();
    }
  });

  it.each([0xa0000003, 0xa000000c])("refuses a leaf reparse tag %s", (reparseTag) => {
    expect(() => windowsDataDirectoryIdentity(LEAF, { ...facts(), reparseTag })).toThrow(/identity is unproved/);
  });

  it("refuses a redirected shared parent", () => {
    const original = facts();
    const ancestors = original.ancestors.map((entry) => entry.fileId === "3" ? { ...entry, reparseTag: 0xa0000003 } : entry);
    expect(() => windowsDataDirectoryIdentity(LEAF, { ...original, ancestors })).toThrow(/identity is unproved/);
  });

  it("distinguishes substituted leaves, volumes and ancestors at the same spelling", () => {
    const original = facts();
    const identity = windowsDataDirectoryIdentity(LEAF, original);
    expect(windowsDataDirectoryIdentity(LEAF, { ...original })).toBe(identity);
    expect(windowsDataDirectoryIdentity(LEAF, { ...original, fileId: "5" })).not.toBe(identity);
    expect(windowsDataDirectoryIdentity(LEAF, { ...original, volumeSerial: "2" })).not.toBe(identity);
    expect(windowsDataDirectoryIdentity(LEAF, { ...original,
      ancestors: original.ancestors.map((entry) => ({ ...entry, fileId: "6" })) })).not.toBe(identity);
  });
});
