const trust = vi.hoisted(() => ({ pending: new Set<string>() }));
vi.mock("../../shared/ave-home-trust.js", async (original) => {
  const actual = await original<typeof import("../../shared/ave-home-trust.js")>();
  // A path listed here reads as pending review in the home content trust manifest, as a boot would report it.
  const pendingView = (path: string, input: Awaited<ReturnType<typeof actual.readAveHomeInput>>) =>
    trust.pending.has(path) && input.status === "trusted" ? { status: "untrusted" as const, bytes: input.bytes, reason: "changed" as const } : input;
  return {
    ...actual,
    readAveHomeInput: async (path: string) => pendingView(path, await actual.readAveHomeInput(path)),
    readAveHomeInputSync: (path: string) => pendingView(path, actual.readAveHomeInputSync(path)),
  };
});

import { canCreateSymlinks } from "../../__tests__/support/symlink-capability.js";
// Approval is bound to the body hash; replacing an approved file must require approval again.
import { describe, it, expect, vi } from "vitest";
import {
  writeFileSync,
  readFileSync,
  existsSync,
  symlinkSync,
} from "node:fs";
import { join } from "node:path";
import { SkillApprovalsStore, hashSkillMaterial } from "../skill-approvals-store.js";
import { useTempPaths } from "../../__tests__/test-helpers.js";
import { observeFileHandleSyncs } from "../../__tests__/support/fsync-observer.js";

const tmpFile = useTempPaths("ave-skill-approvals-", "skill-approvals.json");

describe("SkillApprovalsStore — home content trust", () => {
  it("re-reads approvals that were pending review when first loaded, once they are approved", async () => {
    const file = tmpFile();
    await new SkillApprovalsStore(file).approve("report-writing", "body-v1");
    trust.pending.add(file);
    try {
      const store = new SkillApprovalsStore(file);
      const original = readFileSync(file);
      await expect(store.isApproved("report-writing", "body-v1")).rejects.toThrow();
      await expect(store.approve("unrelated", "new")).rejects.toThrow();
      expect(readFileSync(file)).toEqual(original);
      trust.pending.delete(file);
      expect(await store.isApproved("report-writing", "body-v1")).toBe(true);
    } finally {
      trust.pending.delete(file);
    }
  });
});

describe("SkillApprovalsStore — R2-CR-3 hash-binding", () => {
  it("approve(name, body) → isApproved(name, body) returns true for the same body", async () => {
    const file = tmpFile();
    const store = new SkillApprovalsStore(file);
    await store.approve("report-writing", "body-v1");
    expect(await store.isApproved("report-writing", "body-v1")).toBe(true);
  });

  it("isApproved returns FALSE when the body has been swapped post-approval", async () => {
    const file = tmpFile();
    const store = new SkillApprovalsStore(file);
    await store.approve("report-writing", "body-v1");
    // Same name, different body — TOCTOU bypass scenario. Must re-prompt.
    expect(await store.isApproved("report-writing", "body-v2-malicious")).toBe(
      false,
    );
  });

  it("re-approve after body swap rebinds the hash so subsequent isApproved succeeds", async () => {
    const file = tmpFile();
    const store = new SkillApprovalsStore(file);
    await store.approve("report-writing", "body-v1");
    expect(await store.isApproved("report-writing", "body-v2")).toBe(false);
    await store.approve("report-writing", "body-v2");
    expect(await store.isApproved("report-writing", "body-v2")).toBe(true);
    // The previous body is no longer approved.
    expect(await store.isApproved("report-writing", "body-v1")).toBe(false);
  });

  it("treats v1-format files (string array) as un-approved (force re-prompt on migration)", async () => {
    const file = tmpFile();
    // Synthesize a v1 record on disk.
    writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        approvedSkills: ["report-writing"],
        approvedAt: { "report-writing": "2026-01-01T00:00:00.000Z" },
      }),
      "utf-8",
    );
    const store = new SkillApprovalsStore(file);
    // v1 records have no sha256 → must force re-prompt regardless of body.
    expect(await store.isApproved("report-writing", "anything")).toBe(false);
    await store.approve("report-writing", "new body");
    expect(await store.isApproved("report-writing", "new body")).toBe(true);
  });

  it("treats v2 records missing sha256 as un-approved (defense in depth)", async () => {
    const file = tmpFile();
    writeFileSync(
      file,
      JSON.stringify({
        version: 2,
        approvedSkills: [
          { name: "report-writing", approvedAt: "2026-01-01T00:00:00.000Z" },
          // Note: no sha256 field.
        ],
      }),
      "utf-8",
    );
    const store = new SkillApprovalsStore(file);
    expect(await store.isApproved("report-writing", "anything")).toBe(false);
    await store.approve("report-writing", "new body");
    expect(await store.isApproved("report-writing", "new body")).toBe(true);
  });

  it("persists v2 schema with sha256 and approvedAt on approve()", async () => {
    const file = tmpFile();
    const store = new SkillApprovalsStore(file);
    await store.approve("report-writing", "hello body");
    const onDisk = JSON.parse(readFileSync(file, "utf-8")) as {
      version: number;
      approvedSkills: Array<{ name: string; sha256: string; approvedAt: string }>;
    };
    expect(onDisk.version).toBe(2);
    expect(onDisk.approvedSkills).toHaveLength(1);
    expect(onDisk.approvedSkills[0].name).toBe("report-writing");
    expect(onDisk.approvedSkills[0].sha256).toBe(hashSkillMaterial("hello body"));
    expect(typeof onDisk.approvedSkills[0].approvedAt).toBe("string");
  });
});

describe("SkillApprovalsStore — atomic-write convergence (feature-namespace authority)", () => {
  it.skipIf(!canCreateSymlinks())("does not write through a symlink planted at the predictable ${file}.tmp staging path", async () => {
    // Random O_EXCL staging must ignore an attacker-planted fixed .tmp symlink.
    const file = tmpFile();
    const outside = join(join(file, ".."), "attacker-owned.json");
    writeFileSync(outside, "");
    symlinkSync(outside, `${file}.tmp`);

    const store = new SkillApprovalsStore(file);
    await store.approve("report-writing", "body-v1");

    // Assert the outside target stays empty and the live file contains the record; these reads detect redirected writes without lstat/read races.
    expect(readFileSync(outside, "utf-8")).toBe("");
    const onDisk = JSON.parse(readFileSync(file, "utf-8")) as {
      approvedSkills: Array<{ name: string; sha256: string }>;
    };
    expect(onDisk.approvedSkills[0].name).toBe("report-writing");
    expect(onDisk.approvedSkills[0].sha256).toBe(hashSkillMaterial("body-v1"));
  });

  it("fsyncs the staged bytes before commit (durability the store's comment claims)", async () => {
    // Assert staging-file sync before rename: rename alone does not make bytes crash-durable.
    const file = tmpFile();
    const observer = observeFileHandleSyncs();
    try {
      const store = new SkillApprovalsStore(file);
      await store.approve("report-writing", "body-v1");
    } finally {
      observer.restore();
    }
    expect(existsSync(file)).toBe(true);
    expect(observer.calls()).toBeGreaterThanOrEqual(1);
  });
});

describe("SkillApprovalsStore — corrupt file recovery", () => {
  it("preserves existing grants when a final commit guard rejects a new approval", async () => {
    const file = tmpFile();
    const store = new SkillApprovalsStore(file);
    await store.approve("previous", "body");
    await expect(store.approve("new-skill", "body", { refresh: async () => true, isCurrent: () => false }))
      .rejects.toThrow("Approval authority is unavailable");
    const reloaded = new SkillApprovalsStore(file);
    expect(await reloaded.isApproved("previous", "body")).toBe(true);
    expect(await reloaded.isApproved("new-skill", "body")).toBe(false);
  });
  it.each([
    "{ this is not json",
    "null",
    JSON.stringify({ version: 3, approvedSkills: [] }),
    JSON.stringify({ version: 1, approvedSkills: [null] }),
    JSON.stringify({ version: 2, approvedSkills: {} }),
    JSON.stringify({ version: 2, approvedSkills: [{ name: "skill", approvedAt: "date", sha256: "broken" }] }),
  ])("blocks approval reads and writes until repair (%s)", async (damaged) => {
    const file = tmpFile();
    const store = new SkillApprovalsStore(file);
    await store.approve("previous", "body");
    const intact = readFileSync(file);
    writeFileSync(file, damaged);

    await expect(store.isApproved("previous", "body")).rejects.toThrow();
    await expect(store.approve("new-skill", "body")).rejects.toThrow();
    expect(readFileSync(file, "utf8")).toBe(damaged);
    expect(readFileSync(`${file}.damaged.bak`, "utf8")).toBe(damaged);

    writeFileSync(file, intact);
    expect(await store.isApproved("previous", "body")).toBe(true);
    expect(await store.isApproved("new-skill", "body")).toBe(false);
  });
});
