/** The new-file fact on a write card is looked up only through the locality boundary: a mapped share drive or a junction
 * to a share is refused before anything opens it, so the card asks before any SMB connection is made. */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const lookups = vi.hoisted(() => ({ lstat: [] as string[], refuse: new Set<string>() }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const lstatSync = ((path: Parameters<typeof actual.lstatSync>[0], options?: Parameters<typeof actual.lstatSync>[1]) => {
    lookups.lstat.push(String(path));
    return actual.lstatSync(path, options as never);
  }) as typeof actual.lstatSync;
  return { ...actual, lstatSync, default: { ...actual, lstatSync } };
});

vi.mock("../../shared/local-path-io.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../shared/local-path-io.js")>();
  return {
    ...actual,
    // Simulates the Windows walk refusing a share route (mapped drive, junction to \\host\share) without opening it.
    admitLocalRoute: (path: string, options?: Parameters<typeof actual.admitLocalRoute>[1]) => {
      if (lookups.refuse.has(path)) throw Object.assign(new Error("share route"), { code: "ENETWORKSHAREPATH" });
      return actual.admitLocalRoute(path, options);
    },
  };
});

const { approvalTargetAbsence } = await import("../approval-gate.js");

describe("approvalTargetAbsence locality", () => {
  afterEach(() => { lookups.lstat.length = 0; lookups.refuse.clear(); });

  it.each([
    ["a mapped share drive", "Z:\\new.txt", "C:\\work"],
    ["a junction to a share under the project", "C:\\work\\share-link\\new.txt", "C:\\work"],
  ])("looks nothing up for %s and reports no new-file fact", (_name, filePath, cwd) => {
    lookups.refuse.add(filePath);
    expect(approvalTargetAbsence("write_file", "builtin", { filePath }, cwd, "win32")).toEqual({});
    expect(lookups.lstat).toEqual([]);
  });

  it("reports a missing local file as new and an existing one as not", () => {
    const dir = mkdtempSync(join(tmpdir(), "target-absence-"));
    try {
      writeFileSync(join(dir, "old.txt"), "x");
      expect(approvalTargetAbsence("write_file", "builtin", { filePath: "new.txt" }, dir)).toEqual({ targetAbsent: true });
      expect(approvalTargetAbsence("write_file", "builtin", { filePath: "old.txt" }, dir)).toEqual({});
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
