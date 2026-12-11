import { beforeEach, describe, expect, it, vi } from "vitest";

const { atomicWriteMock, readFileMock } = vi.hoisted(() => ({
  atomicWriteMock: vi.fn(),
  readFileMock: vi.fn(),
}));

vi.mock("../../lib/atomic-file.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/atomic-file.js")>()),
  writeUtf8FileAtomicSync: atomicWriteMock,
  replaceUtf8FileAtomicSyncIf: (filePath: string, body: string, canCommit: () => boolean) => {
    if (!canCommit()) return false;
    atomicWriteMock(filePath, body, 0o600);
    return true;
  },
}));

vi.mock("../../lib/with-file-lock.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/with-file-lock.js")>()),
  withFileLock: async <T>(_filePath: string, fn: () => Promise<T>): Promise<T> => fn(),
}));

vi.mock("node:fs/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs/promises")>()),
  mkdir: vi.fn(async () => undefined),
  open: vi.fn(async () => ({
    writeFile: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined),
  })),
  readFile: readFileMock,
}));

// The store reads through the home content trust loader; outside a booted home it is a plain read, which this mock stands in for.
vi.mock("../../shared/ave-home-trust.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../shared/ave-home-trust.js")>()),
  readAveHomeInput: async (filePath: string) => {
    try {
      return { status: "trusted" as const, bytes: Buffer.from(await readFileMock(filePath) as string, "utf-8") };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { status: "absent" as const };
      throw error;
    }
  },
}));

import { permissionsFileModeMigrated, readPermissionsFile, updatePermissionsFile } from "../permissions-store.js";
import { PermissionRulesFileCorruptError } from "../rules/rule-files.js";

describe("readPermissionsFile", () => {
  beforeEach(() => {
    atomicWriteMock.mockReset();
    readFileMock.mockReset();
  });

  it("returns null for empty or whitespace-only content", async () => {
    readFileMock.mockResolvedValue("   \n\t ");

    await expect(readPermissionsFile("/tmp/permissions.json")).resolves.toBeNull();
  });

  it("fails clearly on malformed JSON instead of reading as empty (issue #28)", async () => {
    readFileMock.mockResolvedValue("{ invalid-json");

    await expect(readPermissionsFile("/tmp/permissions.json")).rejects.toThrow(/is corrupt: invalid JSON/);
  });

  it("refuses to overwrite a corrupt file", async () => {
    readFileMock.mockResolvedValue("{ invalid-json");

    await expect(updatePermissionsFile("/tmp/permissions.json", () => undefined)).rejects.toThrow(/is corrupt/);
    expect(atomicWriteMock).not.toHaveBeenCalled();
  });

  it("returns null for ENOENT", async () => {
    const enoent = Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    readFileMock.mockRejectedValue(enoent);

    await expect(readPermissionsFile("/tmp/permissions.json")).resolves.toBeNull();
  });

  it("returns parsed object for valid file", async () => {
    const valid = {
      version: 1,
      rules: [],
      mode: "strict",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    readFileMock.mockResolvedValue(JSON.stringify(valid));

    await expect(readPermissionsFile("/tmp/permissions.json")).resolves.toEqual(valid);
  });

  it("preserves P2 grant tier on a version:1 file (additive field, no version bump)", async () => {
    // keeps version:1 — `tier` is an additive optional field. A v1 file with tiered allow rules must load unchanged (bumping the version would make readPermissionsFile reject it and lose every saved rule).
    const tiered = {
      version: 1,
      rules: [
        { pattern: "reader_tool", action: "allow", tier: "read" },
        { pattern: "writer_tool", action: "allow", tier: "write" },
        { pattern: "legacy_tool", action: "allow" },
      ],
      mode: "strict",
      updatedAt: "2026-07-04T00:00:00.000Z",
    };
    readFileMock.mockResolvedValue(JSON.stringify(tiered));

    await expect(readPermissionsFile("/tmp/permissions.json")).resolves.toEqual(tiered);
  });

  it("uses the conservative mode for a newly created policy", async () => {
    readFileMock.mockRejectedValue(Object.assign(new Error("ENOENT"), { code: "ENOENT" }));
    await updatePermissionsFile("/tmp/permissions.json", () => undefined);
    expect(JSON.parse(atomicWriteMock.mock.calls[0][1])).toMatchObject({ mode: "strict" });
  });

  it("preserves the stored mode during updates", async () => {
    readFileMock.mockResolvedValue(JSON.stringify({ version: 1, mode: "auto", rules: [], updatedAt: "2026-01-01T00:00:00.000Z" }));
    await updatePermissionsFile("/tmp/permissions.json", () => undefined);
    expect(JSON.parse(atomicWriteMock.mock.calls[0][1])).toMatchObject({ mode: "auto" });
  });

  // Owner decision 2026-12-11 ("3개로 합치기"): Allow writes (stored `default`) merged into Default (`strict`).
  it("reads a stored Allow writes mode as Default and stores Default on the next write", async () => {
    readFileMock.mockResolvedValue(JSON.stringify({ version: 1, mode: "default", rules: [], updatedAt: "2026-01-01T00:00:00.000Z" }));
    const file = await readPermissionsFile("/tmp/permissions.json");
    expect(file?.mode).toBe("strict");
    expect(file && permissionsFileModeMigrated(file)).toBe(true);
    await updatePermissionsFile("/tmp/permissions.json", () => undefined);
    expect(JSON.parse(atomicWriteMock.mock.calls[0][1])).toMatchObject({ mode: "strict" });
  });

  it("does not mark a current mode as migrated", async () => {
    readFileMock.mockResolvedValue(JSON.stringify({ version: 1, mode: "strict", rules: [], updatedAt: "2026-01-01T00:00:00.000Z" }));
    const file = await readPermissionsFile("/tmp/permissions.json");
    expect(file && permissionsFileModeMigrated(file)).toBe(false);
  });

  it.each(["trusted", "", 3, null])("refuses an unknown stored mode %j as a corrupt file", async (mode) => {
    readFileMock.mockResolvedValue(JSON.stringify({ version: 1, mode, rules: [], updatedAt: "2026-01-01T00:00:00.000Z" }));
    await expect(readPermissionsFile("/tmp/permissions.json")).rejects.toBeInstanceOf(PermissionRulesFileCorruptError);
    await expect(updatePermissionsFile("/tmp/permissions.json", () => undefined)).rejects.toBeInstanceOf(PermissionRulesFileCorruptError);
    expect(atomicWriteMock).not.toHaveBeenCalled();
  });

  it("publishes grant mutations through the atomic writer", async () => {
    readFileMock.mockRejectedValue(Object.assign(new Error("ENOENT"), { code: "ENOENT" }));

    await updatePermissionsFile("/tmp/permissions.json", (file) => {
      file.mode = "trusted";
    });

    expect(atomicWriteMock).toHaveBeenCalledTimes(1);
    const [filePath, raw, mode] = atomicWriteMock.mock.calls[0] as [string, string, number];
    expect(filePath).toBe("/tmp/permissions.json");
    expect(mode).toBe(0o600);
    expect(JSON.parse(raw)).toMatchObject({ version: 1, mode: "trusted", rules: [] });
  });
});


it("refuses a failed fresh approval refresh after preparing the rules under the policy lock", async () => {
  atomicWriteMock.mockClear();
  readFileMock.mockClear();
  readFileMock.mockResolvedValue("");
  const mutator = vi.fn();
  await expect(updatePermissionsFile("/tmp/permissions.json", mutator, { refresh: async () => false, isCurrent: () => true })).rejects.toThrow("Approval authority is unavailable");
  expect(mutator).toHaveBeenCalledOnce();
  expect(readFileMock).toHaveBeenCalledOnce();
  expect(atomicWriteMock).not.toHaveBeenCalled();
});

it("does not write rules when approval authority is lost after the fresh refresh, at the synchronous commit fence", async () => {
  atomicWriteMock.mockClear();
  readFileMock.mockResolvedValue("");
  let current = true;
  await expect(updatePermissionsFile("/tmp/permissions.json", file => {
    file.rules.push({ pattern: "Bash(printf after)", action: "allow" });
    current = false;
  }, { refresh: async () => current, isCurrent: () => current })).rejects.toThrow("Approval authority is unavailable");
  expect(atomicWriteMock).not.toHaveBeenCalled();
});
