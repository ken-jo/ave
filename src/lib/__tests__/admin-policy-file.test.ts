import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isAdminPolicyFileAbsent } from "../admin-policy-file.js";
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";

const probes = vi.hoisted(() => ({ lstat: vi.fn(), stat: vi.fn() }));
vi.mock("node:fs/promises", () => probes);
const policyPath = join(tmpdir(), "policy-fixture", "admin", "policy.json");
const entry = (directory: boolean, symbolicLink = false) => ({
  isDirectory: () => directory,
  isSymbolicLink: () => symbolicLink,
  isFile: () => !directory && !symbolicLink,
});

beforeEach(() => {
  probes.lstat.mockReset().mockResolvedValue(entry(true));
  probes.stat.mockReset();
});

function readFailure(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error("policy read failed"), { code });
}

describe("administrative policy absence", () => {
  it("confirms a missing entry after an ENOENT read failure", async () => {
    const inspectEntry = vi.fn(async () => { throw readFailure("ENOENT"); });
    expect(await isAdminPolicyFileAbsent(policyPath, readFailure("ENOENT"), inspectEntry)).toBe(true);
    expect(inspectEntry).toHaveBeenCalledWith(policyPath);
  });

  it.each(["ENOTDIR", "EACCES", "EPERM", "EIO"])("keeps %s unreadable without inferring absence", async (code) => {
    const inspectEntry = vi.fn(async () => { throw readFailure("ENOENT"); });
    expect(await isAdminPolicyFileAbsent(policyPath, readFailure(code), inspectEntry)).toBe(false);
    expect(inspectEntry).not.toHaveBeenCalled();
  });

  it.each([false, true])("keeps an existing entry unreadable (symbolic link: %s)", async (symbolicLink) => {
    const inspectEntry = vi.fn(async () => ({ isSymbolicLink: () => symbolicLink }));
    expect(await isAdminPolicyFileAbsent(policyPath, readFailure("ENOENT"), inspectEntry)).toBe(false);
  });

  // Windows reports paths through regular files as ENOENT rather than ENOTDIR.
  it.each([
    ["the parent", [policyPath]],
    ["a grandparent", [join(dirname(policyPath), "nested", "policy.json"), join(dirname(policyPath), "nested")]],
  ])("keeps a missing entry under a regular file at %s unreadable", async (_, missing) => {
    const inspectEntry = probes.lstat.mockImplementation(async (path: string) => {
      if (missing.includes(path)) throw readFailure("ENOENT");
      return entry(path !== dirname(policyPath));
    });
    expect(await isAdminPolicyFileAbsent(missing[0]!, readFailure("ENOENT"), inspectEntry)).toBe(false);
  });

  it("confirms a missing entry under an existing directory", async () => {
    const inspectEntry = vi.fn(async (path: string) => {
      if (path === policyPath) throw readFailure("ENOENT");
      return entry(true);
    });
    expect(await isAdminPolicyFileAbsent(policyPath, readFailure("ENOENT"), inspectEntry)).toBe(true);
  });

  it.each(["ENOTDIR", "EACCES", "EPERM"])("keeps an inconclusive %s entry probe unreadable", async (code) => {
    const inspectEntry = vi.fn(async () => { throw readFailure(code); });
    expect(await isAdminPolicyFileAbsent(policyPath, readFailure("ENOENT"), inspectEntry)).toBe(false);
  });

  it("keeps an ENOENT under a symlink-to-file ancestor unreadable", async () => {
    probes.lstat.mockImplementation(async (path: string) => {
      if (path === policyPath) throw readFailure("ENOENT");
      return entry(false, true);
    });
    probes.stat.mockResolvedValue(entry(false));
    expect(await isAdminPolicyFileAbsent(policyPath, readFailure("ENOENT"))).toBe(false);
    expect(probes.stat).toHaveBeenCalledWith(dirname(policyPath));
  });

  it("keeps missing ancestors through the root inconclusive", async () => {
    probes.lstat.mockRejectedValue(readFailure("ENOENT"));
    expect(await isAdminPolicyFileAbsent(policyPath, readFailure("ENOENT"))).toBe(false);
  });

  describe("a probe that does not answer", () => {
    const PENDING = Symbol("pending");
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    it("settles as unreadable when the probe never resolves", async () => {
      const inspectEntry = vi.fn(() => new Promise<never>(() => {}));
      const answer = isAdminPolicyFileAbsent(policyPath, readFailure("ENOENT"), inspectEntry);
      await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_POLICY.adminPolicyAbsenceProbeMs);
      expect(await Promise.race([answer, Promise.resolve(PENDING)])).toBe(false);
    });

    it("keeps the unreadable answer when the probe later confirms absence", async () => {
      let confirmAbsence!: () => void;
      const inspectEntry = vi.fn((path: string) => path === policyPath
        ? new Promise<never>((_, reject) => { confirmAbsence = () => reject(readFailure("ENOENT")); })
        : Promise.resolve(entry(true)));
      const failure = readFailure("ENOENT");
      const answer = isAdminPolicyFileAbsent(policyPath, failure, inspectEntry);
      await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_POLICY.adminPolicyAbsenceProbeMs);
      confirmAbsence();
      await vi.advanceTimersByTimeAsync(0);
      expect(await answer).toBe(false);
      // The caller that asks again about the same read failure gets the settled answer, not a fresh probe.
      expect(await isAdminPolicyFileAbsent(policyPath, failure, inspectEntry)).toBe(false);
      expect(inspectEntry).toHaveBeenCalledTimes(1);
    });
  });
});
