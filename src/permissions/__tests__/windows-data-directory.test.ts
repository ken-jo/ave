import { describe, expect, it } from "vitest";
import type { WindowsPathFacts } from "../../shared/windows-path-facts.js";
import { windowsDataDirectoryIdentity } from "../windows-data-directory.js";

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
