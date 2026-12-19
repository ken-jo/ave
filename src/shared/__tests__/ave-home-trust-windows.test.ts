import { unknownToolEffects } from "../../__tests__/support/tool-effect-resolver.js";

const dacls = vi.hoisted(() => ({
  override: undefined as undefined | ((paths: readonly string[], actual: (paths: readonly string[]) => unknown[]) => unknown[]),
}));
vi.mock("../windows-path-facts.js", async (original) => {
  const actual = await original<typeof import("../windows-path-facts.js")>();
  return { ...actual, readWindowsDacls: (paths: readonly string[], options?: unknown) =>
    dacls.override !== undefined
      ? dacls.override(paths, (rest) => (actual.readWindowsDacls as (p: readonly string[], o?: unknown) => unknown[])(rest, options))
      : (actual.readWindowsDacls as (p: readonly string[], o?: unknown) => unknown)(paths, options) };
});
vi.mock("node:child_process", async (original) => {
  const actual = await original<typeof import("node:child_process")>();
  return { ...actual, execFileSync: vi.fn(actual.execFileSync) };
});

import { execFileSync, spawn } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { writeUtf8FileAtomicSync } from "../../lib/atomic-file.js";
import { sha256Hex } from "../../lib/hex-digest-equal.js";
import { _resumeWindowsHomeBoundaryRunsForTest, _setWindowsHomeRepairBudgetForTest, _setWindowsHomeScanTimeoutForTest, ensureAveHomePrivate, parseStaleHomeInheritance } from "../ave-home.js";
import {
  AVE_HOME_INHERITANCE_KEY,
  AVE_HOME_INPUT_MAX_BYTES,
  approveAveHomeTrustItems,
  classifyWindowsHomeEvidence,
  finishAveHomeInheritanceScan,
  getAveHomeTrustReview,
  isAveHomeTrustPendingAtBoot,
  readAveHomeInputSync,
  removeAveHomeTrustItem,
  repairAveHomeTrustItemAccess,
  setAveHomeTrustReviewChangeListener,
  summarizeAveHomeInput,
} from "../ave-home-trust.js";
import * as aveHome from "../ave-home.js";
import { WINDOWS_COMMAND_LINE_LIMIT, windowsCommandLineLength } from "../windows-command-line.js";
import { readWindowsDacls, type WindowsDaclFacts } from "../windows-path-facts.js";
import { win32SystemBinary } from "../windows-system-path.js";
import { windowsPowerShellEnv } from "../windows-powershell-env.js";
import type { WorkflowRunRecord } from "../workflow-template-types.js";
import { setProcessPlatform } from "../../__tests__/support/process-platform.js";
import { registerAveHomeTrustFixture, SERVERS } from "./ave-home-trust-fixture.js";

const { paths, home, put, boot, bootWithScan, manifestKey, manifest } = registerAveHomeTrustFixture();

function requireReview() {
  const review = getAveHomeTrustReview();
  if (!review) throw new Error("Expected pending home trust review");
  return review;
}

describe("Windows owner and ACL overlay", () => {
  const user = "S-1-5-21-1-2-3-1001";
  const other = "S-1-5-21-1-2-3-1002";
  function row(owner: string, aces: Array<{ sid: string; allow: boolean; mask?: number }>): WindowsDaclFacts {
    return {
      exists: true, directory: false, currentUserSid: user, elevated: false,
      dacl: { owner, protected: true, nullDacl: false, aces: aces.map(({ sid, allow, mask }) => ({ sid, type: allow ? 0 : 1, mask: mask ?? 0x1f01ff, flags: 0 })) },
    } as unknown as WindowsDaclFacts;
  }
  const READ = 0x1200a9;

  it("withdraws trust for a foreign read-only entry too, and names it as read access", () => {
    const result = classifyWindowsHomeEvidence([row(user, [{ sid: user, allow: true }, { sid: other, allow: true, mask: READ }])], ["memories/MEMORY.md"]);
    expect(result.withdrawn.get("memories/MEMORY.md")).toBe("foreign-read");
    expect(result.clean).toBe(false);
    // Generic read is read too; any right beyond read and execute is a write.
    expect(classifyWindowsHomeEvidence([row(user, [{ sid: other, allow: true, mask: -0x80000000 }])], ["a"]).withdrawn.get("a")).toBe("foreign-read");
    expect(classifyWindowsHomeEvidence([row(user, [{ sid: other, allow: true, mask: READ | 0x2 }])], ["a"]).withdrawn.get("a")).toBe("foreign-access");
  });

  it("lets a write on any path of the key win over a read, and another owner win over both", () => {
    const readThenWrite = classifyWindowsHomeEvidence(
      [row(user, [{ sid: other, allow: true, mask: READ }]), row(user, [{ sid: other, allow: true }])], ["skills/notes", "skills/notes"]);
    expect(readThenWrite.withdrawn.get("skills/notes")).toBe("foreign-access");
    const writeThenRead = classifyWindowsHomeEvidence(
      [row(user, [{ sid: other, allow: true }]), row(user, [{ sid: other, allow: true, mask: READ }])], ["skills/notes", "skills/notes"]);
    expect(writeThenRead.withdrawn.get("skills/notes")).toBe("foreign-access");
    const ownerThenRead = classifyWindowsHomeEvidence(
      [row(other, [{ sid: user, allow: true }]), row(user, [{ sid: other, allow: true, mask: READ }])], ["skills/notes", "skills/notes"]);
    expect(ownerThenRead.withdrawn.get("skills/notes")).toBe("foreign-owner");
  });

  it("offers a permission repair, never removal or approval, for a read-only foreign entry, and keeps it withdrawn after", async () => {
    const dir = home();
    put(dir, "AGENTS.md", "# instructions");
    boot(dir);
    const memory = put(dir, "memories/MEMORY.md", "user notes");
    dacls.override = (paths) => paths.map((path) => path === memory
      ? row(user, [{ sid: user, allow: true }, { sid: other, allow: true, mask: READ }]) : row(user, [{ sid: user, allow: true }]));
    const repair = vi.spyOn(aveHome, "repairWindowsItemAccess").mockImplementation(() => {
      dacls.override = (paths) => paths.map(() => row(user, [{ sid: user, allow: true }]));
      return { rewritten: 2, left: 0, unfinished: false };
    });
    const platform = process.platform;
    try {
      setProcessPlatform("win32");
      const review = getAveHomeTrustReview();
      if (!review) throw new Error("The review is unavailable");
      expect(review.rows.find((entry) => entry.key === "memories/MEMORY.md")).toMatchObject({ reason: "foreign-read", approvable: false });
      expect(() => approveAveHomeTrustItems(review.snapshotId, ["memories/MEMORY.md"]))
        .toThrowError(expect.objectContaining({ code: "not-approvable", message: expect.stringContaining("repair its permissions") }));
      await expect(repairAveHomeTrustItemAccess(review.snapshotId, "AGENTS.md")).rejects.toThrowError(expect.objectContaining({ code: "not-repairable" }));
      await repairAveHomeTrustItemAccess(review.snapshotId, "memories/MEMORY.md");
      expect(repair).toHaveBeenCalledWith(dir, ["memories", "MEMORY.md"]);
      expect(readFileSync(memory, "utf8")).toBe("user notes");
      // R1: the clean evidence read now does not restore trust this run; the row says so until the next boot.
      expect(getAveHomeTrustReview()?.rows.find((entry) => entry.key === "memories/MEMORY.md"))
        .toMatchObject({ reason: "foreign-read", approvable: false, accessRepaired: true });
    } finally {
      setProcessPlatform(platform);
      dacls.override = undefined;
      repair.mockRestore();
    }
  });

  it.each([
    ["foreign access", "repair-incomplete"],
    ["missing evidence", "repair-incomplete"],
    ["failed read", "helper-unavailable"],
  ])("does not record a repair with %s", async (stage, code) => {
    const dir = home();
    put(dir, "AGENTS.md", "# instructions");
    boot(dir);
    const memory = put(dir, "memories/MEMORY.md", "user notes");
    dacls.override = (paths) => paths.map((path) => path === memory
      ? row(user, [{ sid: user, allow: true }, { sid: other, allow: true }]) : row(user, [{ sid: user, allow: true }]));
    const repair = vi.spyOn(aveHome, "repairWindowsItemAccess").mockImplementation(() => {
      if (stage === "missing evidence") dacls.override = () => [];
      if (stage === "failed read") dacls.override = () => { throw new Error("Malformed DACL reply"); };
      return { rewritten: 1, left: 0, unfinished: false };
    });
    const platform = process.platform;
    try {
      setProcessPlatform("win32");
      const review = getAveHomeTrustReview();
      if (!review) throw new Error("The review is unavailable");
      expect(review.rows.find((entry) => entry.key === "memories/MEMORY.md")).toMatchObject({ reason: "foreign-access" });
      await expect(repairAveHomeTrustItemAccess(review.snapshotId, "memories/MEMORY.md")).rejects.toThrowError(expect.objectContaining({ code }));
      expect(getAveHomeTrustReview()?.rows.find((entry) => entry.key === "memories/MEMORY.md")).not.toHaveProperty("accessRepaired");
    } finally {
      setProcessPlatform(platform);
      dacls.override = undefined;
      repair.mockRestore();
    }
  });

  it.each(["failed subtree walk", "dirty nested directory DACL"])("does not record a directory repair with a %s", async (failure) => {
    const dir = home();
    put(dir, "AGENTS.md", "# instructions");
    boot(dir);
    put(dir, "skills/notes/SKILL.md", "user notes");
    const item = join(dir, "skills", "notes");
    const nested = join(item, "nested");
    const linked = join(item, "linked");
    mkdirSync(nested);
    const clean = row(user, [{ sid: user, allow: true }]);
    const dirty = { ...row(user, [{ sid: user, allow: true }, { sid: other, allow: true }]), directory: true };
    let dirtyPath: string | undefined = item;
    dacls.override = paths => paths.map(path => path === dirtyPath ? dirty : clean);
    const repair = vi.spyOn(aveHome, "repairWindowsItemAccess").mockImplementation(() => {
      if (failure === "failed subtree walk") symlinkSync(nested, linked, "junction");
      dirtyPath = failure === "dirty nested directory DACL" ? nested : undefined;
      return { rewritten: 1, left: 0, unfinished: false };
    });
    const platform = process.platform;
    try {
      setProcessPlatform("win32");
      const review = requireReview();
      expect(review.rows.find(entry => entry.key === "skills/notes")).toMatchObject({ reason: "foreign-access" });
      await expect(repairAveHomeTrustItemAccess(review.snapshotId, "skills/notes"))
        .rejects.toMatchObject({ code: "repair-incomplete" });
      if (failure === "failed subtree walk") renameSync(linked, join(dir, "linked"));
      dirtyPath = item;
      const rejected = requireReview().rows.find(entry => entry.key === "skills/notes");
      expect(rejected).toMatchObject({ reason: "foreign-access" });
      expect(rejected).not.toHaveProperty("accessRepaired");
    } finally {
      setProcessPlatform(platform);
      dacls.override = undefined;
      repair.mockRestore();
    }
  });

  it.skipIf(process.platform !== "win32").each(["clean", "second batch fails"])(
    "records a large directory repair only with complete DACL evidence: %s",
    async (outcome) => {
      const dir = home();
      put(dir, "AGENTS.md", "# instructions");
      boot(dir);
      const key = "skills/notes";
      const skill = put(dir, `${key}/SKILL.md`, "user notes");
      const item = dirname(skill);
      const nested = Array.from({ length: 180 }, (_, index) => join(item, `directory ${index} ${"x".repeat(85)}`));
      for (const path of nested) mkdirSync(path);
      expect(windowsCommandLineLength("helper.exe", ["--dacl", ...nested])).toBeGreaterThan(WINDOWS_COMMAND_LINE_LIMIT);

      const clean = row(user, [{ sid: user, allow: true }]);
      const dirty = row(user, [{ sid: other, allow: true }]);
      const reviewEvidence = (paths: readonly string[]) => paths.map(path => path === item ? dirty : clean);
      dacls.override = reviewEvidence;
      const execute = vi.mocked(execFileSync);
      const executeNative = execute.getMockImplementation();
      if (!executeNative) throw new Error("Expected the native process implementation");
      const repair = vi.spyOn(aveHome, "repairWindowsItemAccess").mockImplementation(() => {
        dacls.override = (paths, actual) => actual(paths);
        execute.mockClear();
        if (outcome === "second batch fails") {
          execute.mockImplementationOnce(executeNative);
          execute.mockImplementationOnce(() => { throw new Error("DACL read failed"); });
        }
        return { rewritten: 1, left: 0, unfinished: false };
      });
      try {
        const review = requireReview();
        const result = repairAveHomeTrustItemAccess(review.snapshotId, key);
        if (outcome === "clean") await expect(result).resolves.toBeUndefined();
        else await expect(result).rejects.toMatchObject({ code: "helper-unavailable" });
        const batches = execute.mock.calls.filter(([, args]) => args?.[0] === "--dacl");
        expect(batches).toHaveLength(2);
        for (const [helper, args] of batches) {
          expect(windowsCommandLineLength(helper, args ?? [])).toBeLessThanOrEqual(WINDOWS_COMMAND_LINE_LIMIT);
        }
        expect(batches.flatMap(([, args]) => args?.slice(1) ?? []).sort())
          .toEqual([item, dirname(item), ...nested, skill].sort());
        dacls.override = reviewEvidence;
        const reviewed = requireReview().rows.find(entry => entry.key === key);
        expect(reviewed).toMatchObject({ reason: "foreign-access" });
        if (outcome === "clean") expect(reviewed).toHaveProperty("accessRepaired", true);
        else expect(reviewed).not.toHaveProperty("accessRepaired");
      } finally {
        dacls.override = undefined;
        repair.mockRestore();
        execute.mockReset();
      }
    },
  );

  it("withdraws trust from an item another account owns", () => {
    const result = classifyWindowsHomeEvidence([row(other, [{ sid: user, allow: true }])], ["AGENTS.md"]);
    expect(result.withdrawn.get("AGENTS.md")).toBe("foreign-owner");
    expect(result.clean).toBe(false);
  });

  it("withdraws trust from an item another account can change, including through a parent folder", () => {
    const result = classifyWindowsHomeEvidence(
      [row(user, [{ sid: user, allow: true }]), row(user, [{ sid: user, allow: true }, { sid: other, allow: true }])],
      ["skills/notes", "skills/notes"],
    );
    expect(result.withdrawn.get("skills/notes")).toBe("foreign-access");
    expect(result.clean).toBe(false);
  });

  it("reads the evidence again at review time, so an item planted after boot is judged on its own", () => {
    const dir = home();
    put(dir, "AGENTS.md", "# instructions");
    boot(dir);
    put(dir, "user-preferences.md", "planted after boot");
    const platform = process.platform;
    dacls.override = (paths) => paths.map((path) => path.endsWith("user-preferences.md")
      ? row(other, [{ sid: user, allow: true }]) : row(user, [{ sid: user, allow: true }]));
    try {
      setProcessPlatform("win32");
      const review = requireReview();
      expect(review.rows.find((entry) => entry.key === "user-preferences.md")).toMatchObject({ reason: "foreign-owner", approvable: false });
      expect(review.approveAllOffered).toBe(false);
      expect(() => approveAveHomeTrustItems(review.snapshotId)).toThrowError(expect.objectContaining({ code: "not-offered" }));
    } finally {
      setProcessPlatform(platform);
      dacls.override = undefined;
    }
  });

  it("withholds approve all when the evidence read at review time fails, even with no item withdrawn", () => {
    const dir = home();
    put(dir, "AGENTS.md", "# instructions");
    boot(dir);
    expect(requireReview().approveAllOffered).toBe(true);
    const platform = process.platform;
    dacls.override = () => { throw new Error("native read failed"); };
    try {
      setProcessPlatform("win32");
      const review = requireReview();
      expect(review.rows.every((entry) => entry.approvable)).toBe(true);
      expect(review.approveAllOffered).toBe(false);
      expect(() => approveAveHomeTrustItems(review.snapshotId)).toThrowError(expect.objectContaining({ code: "not-offered" }));
    } finally {
      setProcessPlatform(platform);
      dacls.override = undefined;
    }
  });

  // A case-sensitive file system lets two names fold to one Windows key; only Linux test hosts can make both names.
  it.runIf(process.platform === "linux")("refuses approval of two items whose names fold to one key on Windows", () => {
    const dir = home();
    put(dir, "skills/Notes/SKILL.md", "upper");
    put(dir, "skills/notes/SKILL.md", "lower");
    boot(dir);
    const platform = process.platform;
    dacls.override = (paths) => paths.map(() => row(user, [{ sid: user, allow: true }]));
    try {
      setProcessPlatform("win32");
      const rows = requireReview().rows.filter((entry) => entry.key.toLowerCase() === "skills/notes");
      expect(rows.map((entry) => entry.key).sort()).toEqual(["skills/Notes", "skills/notes"]);
      for (const entry of rows) expect(entry).toMatchObject({ reason: "unreadable", approvable: false });
      // A key that only folds to both names is ambiguous: it names neither.
      const review = requireReview();
      expect(() => approveAveHomeTrustItems(review.snapshotId, ["SKILLS/NOTES"])).toThrowError(expect.objectContaining({ code: "stale" }));
      expect(() => removeAveHomeTrustItem(review.snapshotId, "Skills/notes")).toThrowError(expect.objectContaining({ code: "stale" }));
      expect(existsSync(join(dir, "skills", "Notes"))).toBe(true);
      expect(existsSync(join(dir, "skills", "notes"))).toBe(true);
    } finally {
      setProcessPlatform(platform);
      dacls.override = undefined;
    }
  });

  // D3① on Windows: the moved config/ fixtures read with simulated DACL facts; every other path keeps its real facts.
  function movedConfigurationDacl(isProtected: boolean) {
    return (paths: readonly string[], actual: (paths: readonly string[]) => unknown[]) => paths.map((path) => {
      if (!["config.old", "config-old"].includes(basename(path))) return actual([path])[0];
      // The user's full control, inherited by objects and containers (OI|CI): the shape Ave gives its own config/.
      return { exists: true, directory: true, currentUserSid: user, elevated: false,
        dacl: { owner: user, protected: isProtected, nullDacl: false, aces: [{ sid: user, type: 0, mask: 0x1f01ff, flags: 3 }] } };
    });
  }

  it.runIf(process.platform === "win32").each([
    { name: "config-old", restart: false },
    { name: "config.old", restart: true },
  ])("withholds approve all when a protected, owner-only $name was found beside the home", ({ name, restart }) => {
    const dir = home();
    put(dir, "AGENTS.md", "# instructions");
    const moved = join(dir, name);
    mkdirSync(moved);
    writeFileSync(join(moved, ".ave-config-migrated"), "ave-home-boundary-v1");
    dacls.override = movedConfigurationDacl(true);
    try {
      boot(dir);
      if (restart) boot(dir);
      expect(manifest(dir)).toMatchObject({ state: "bootstrapped:false", oneByOne: true });
      const review = requireReview();
      expect(review.approveAllOffered).toBe(false);
      expect(() => approveAveHomeTrustItems(review.snapshotId)).toThrowError(expect.objectContaining({ code: "not-offered" }));
    } finally {
      dacls.override = undefined;
    }
  });

  it.runIf(process.platform === "win32")("does not take an unprotected config.old for a moved config/", () => {
    const dir = home();
    put(dir, "AGENTS.md", "# instructions");
    const moved = join(dir, "config.old");
    mkdirSync(moved);
    writeFileSync(join(moved, ".ave-config-migrated"), "ave-home-boundary-v1");
    dacls.override = movedConfigurationDacl(false);
    try {
      boot(dir);
      expect(manifest(dir)).not.toHaveProperty("oneByOne");
    } finally {
      dacls.override = undefined;
    }
  });

  it("keeps an item the user, SYSTEM and Administrators hold, and treats missing facts as unclean", () => {
    const clean = classifyWindowsHomeEvidence([row("S-1-5-32-544", [{ sid: user, allow: true }, { sid: "S-1-5-18", allow: true }])], ["AGENTS.md"]);
    expect(clean).toEqual({ withdrawn: new Map(), clean: true });
    expect(classifyWindowsHomeEvidence([], ["AGENTS.md"]).clean).toBe(false);
  });
});

describe("review summary", () => {
  it("masks arguments, environment and URL credentials", () => {
    const servers = Buffer.from(JSON.stringify({ servers: [
      { name: "files", command: "/opt/tools/mcp-files --token secret-arg", args: ["--key", "arg-secret"], env: { TOKEN: "env-secret" } },
      { name: "remote", url: "https://user:pass@example.test/mcp?key=query-secret", headers: { Authorization: "Bearer header-secret" } },
    ] }));
    const summary = summarizeAveHomeInput("mcp/servers.json", { bytes: servers });
    expect(summary).toBe("files: mcp-files, remote: https://example.test");
    for (const secret of ["secret-arg", "arg-secret", "env-secret", "pass", "query-secret", "header-secret", "/opt/tools"]) expect(summary).not.toContain(secret);
    expect(summarizeAveHomeInput("plugins/.cache/demo/install-receipt.json", { bytes: Buffer.from('{"pluginId":"demo","version":"1.2.0","files":{}}') })).toBe("demo@1.2.0");
    expect(summarizeAveHomeInput("permissions.json", { bytes: Buffer.from('{"version":1,"mode":"auto","rules":[{"pattern":"Bash(git *)","action":"allow"},{"pattern":"rm","action":"deny"}]}') }))
      .toBe("mode auto; allow Bash(git *)");
    expect(summarizeAveHomeInput("mcp/servers.json", { bytes: Buffer.from("{not json") })).toBeUndefined();
  });
});

describe.runIf(process.platform !== "win32")("POSIX home protection", () => {
  it("refuses a home under a group-writable ancestor without changing its modes", () => {
    const dir = paths();
    const parent = dirname(dir);
    chmodSync(parent, 0o770);
    try {
      const privacy = ensureAveHomePrivate(dir);
      expect(privacy).toMatchObject({ enforcement: "none", category: "posix-root-unsafe", failedPath: parent });
      expect(lstatSync(parent).mode & 0o777).toBe(0o770);
    } finally {
      chmodSync(parent, 0o700);
    }
  });

  it("refuses a home reached through a link that sits in a folder others can write", () => {
    const base = dirname(paths());
    const safe = join(base, "safe");
    const open = join(base, "open");
    mkdirSync(safe, { mode: 0o700 });
    mkdirSync(open, { mode: 0o700 });
    symlinkSync(safe, join(open, "link"));
    chmodSync(open, 0o770);
    try {
      const privacy = ensureAveHomePrivate(join(open, "link", ".ave"));
      expect(privacy).toMatchObject({ enforcement: "none", category: "posix-root-unsafe", failedPath: open });
    } finally {
      chmodSync(open, 0o700);
    }
  });
});

it.each(["templates.json", "workflow-runs.json"])("covers work-board %s authority and refuses foreign edits and overwrite", name => {
  const dir = home(); expect(boot(dir).pending).toBe(false);
  const path = join(dir, "work-board", name);
  const original = JSON.stringify(name === "templates.json" ? { version: 1, templates: [] } : { version: 1, runs: [] });
  writeUtf8FileAtomicSync(path, original);
  expect(manifest(dir).entries[manifestKey(`work-board/${name}`)]).toEqual({ current: sha256Hex(original) });
  expect(readAveHomeInputSync(path)).toMatchObject({ status: "trusted" });
  writeFileSync(path, `${original} `);
  expect(readAveHomeInputSync(path)).toMatchObject({ status: "untrusted" });
  expect(() => writeUtf8FileAtomicSync(path, original)).toThrow();
});

it("refuses a foreign edit through the covered template store without rewriting it", async () => {
  const { WorkflowTemplateStore } = await import("../../main/workflow-template-store.js");
  const dir = home(); expect(boot(dir).pending).toBe(false);
  const path = join(dir, "work-board", "templates.json"); const store = new WorkflowTemplateStore(path);
  const record = await store.draft(null, { name: "Read", scope: { kind: "all" }, stages: [{ id: "a", name: "A", goal: "Read", inputs: [], toolScope: "read", allowSubAgents: false, gate: { type: "human" } }], edges: [] });
  const draft = record.draft; if (!draft) throw new Error("Missing draft");
  const { version } = await store.confirmDraft(record.template.id, { expectedGraphHash: draft.graphHash, expectedDraftRevision: draft.revision }, { who: "user", origin: "local-desktop" }, unknownToolEffects);
  const edited = `${readFileSync(path, "utf8")} `; writeFileSync(path, edited);
  await expect(store.resolveVersion({ templateId: record.template.id, version: 1, graphHash: version.graphHash })).rejects.toMatchObject({ code: "invalid-template-file" });
  await expect(store.archive(record.template.id)).rejects.toMatchObject({ code: "invalid-template-file" });
  expect(readFileSync(path, "utf8")).toBe(edited);
});

describe("workflow run file", () => {
  const pin = { templateId: "template", version: 1, graphHash: "a".repeat(64) };
  const run = { runId: "run", itemId: 1, pin, runStartedBy: { kind: "local-create-and-run" as const, pin }, startedAt: "2026-01-01T00:00:00.000Z",
    stageRuns: [{ stageId: "a", attempt: 1, status: "awaiting_gate" as const, gate: { type: "human" as const, status: "pending" as const, revision: 0 } }] };
  async function runStore(dir: string) {
    const { WorkflowRunStore } = await import("../../main/workflow-run-store.js");
    const path = join(dir, "work-board", "workflow-runs.json");
    return { path, store: new WorkflowRunStore(path) };
  }

  it("is covered from its first host write and holds a foreign edit for review", async () => {
    const dir = home(); expect(boot(dir).pending).toBe(false);
    const { path, store } = await runStore(dir);
    expect(manifest(dir).entries[manifestKey("work-board/workflow-runs.json")]).toBeUndefined();
    expect(await store.put(run)).toMatchObject({ status: "stored" });
    expect(manifest(dir).entries[manifestKey("work-board/workflow-runs.json")]).toEqual({ current: sha256Hex(readFileSync(path)) });
    expect(await store.get("run")).toEqual({ status: "found", run });
    const raw = JSON.parse(readFileSync(path, "utf8")); raw.runs[0].stageRuns[0].gate.status = "approved";
    const edited = JSON.stringify(raw); writeFileSync(path, edited);
    expect(await store.get("run")).toEqual({ status: "pending-review" });
    expect((await store.view()).pendingReview).toBe(true);
    const mutate = vi.fn((value: WorkflowRunRecord) => value);
    expect(await store.update("run", mutate)).toEqual({ status: "pending-review" });
    expect(await store.put({ ...run, runId: "other", itemId: 2 })).toEqual({ status: "pending-review" });
    expect(mutate).not.toHaveBeenCalled();
    expect(readFileSync(path, "utf8")).toBe(edited);
    expect(getAveHomeTrustReview()?.rows.map(row => row.key)).toContain(manifestKey("work-board/workflow-runs.json"));
  });

  it("leaves the board file outside coverage, so an edit to it is read and written over", async () => {
    const dir = home(); expect(boot(dir).pending).toBe(false);
    const { WorkBoardStore } = await import("../../main/work-board-store.js");
    const path = join(dir, "work-board", "board.json");
    const created = await new WorkBoardStore(path).create({ title: "Before" });
    if (created.status !== "created") throw new Error("Missing item");
    const raw = JSON.parse(readFileSync(path, "utf8")); raw.items[0].title = "Edited";
    writeFileSync(path, JSON.stringify(raw));
    const store = new WorkBoardStore(path);
    expect(await store.list()).toMatchObject({ status: "ok", items: [{ title: "Edited" }] });
    expect(await store.update(created.itemId, { detail: "Kept" })).toMatchObject({ status: "updated" });
    expect(JSON.parse(readFileSync(path, "utf8")).items[0]).toMatchObject({ title: "Edited", detail: "Kept" });
    expect(manifest(dir).entries[manifestKey("work-board/board.json")]).toBeUndefined();
    expect(getAveHomeTrustReview()?.rows.map(row => row.key) ?? []).not.toContain(manifestKey("work-board/board.json"));
  });

  it("reports a file over the size limit as pending review instead of throwing", async () => {
    const dir = home(); expect(boot(dir).pending).toBe(false);
    const { path, store } = await runStore(dir);
    expect(await store.put(run)).toMatchObject({ status: "stored" });
    const oversized = JSON.stringify({ version: 1, runs: [run], padding: " ".repeat(16 * 1024 * 1024) });
    writeFileSync(path, oversized);
    expect(await store.get("run")).toEqual({ status: "pending-review" });
    expect(await store.update("run", value => value)).toEqual({ status: "pending-review" });
    expect(readFileSync(path).length).toBe(oversized.length);
  });

  it.each([
    ["a foreign edit", (trusted: string) => trusted.replace('"awaiting_gate"', '"passed"')],
    ["growth past the size limit", (trusted: string) => JSON.stringify({ ...JSON.parse(trusted), padding: " ".repeat(16 * 1024 * 1024) })],
  ])("keeps the board listed and marks only started template rows after %s", async (_name, change) => {
    const dir = home(); expect(boot(dir).pending).toBe(false);
    const { path } = await runStore(dir);
    const { WorkBoardStore } = await import("../../main/work-board-store.js");
    const board = new WorkBoardStore(join(dir, "work-board", "board.json"));
    const create = async (templateId?: string): Promise<number> => {
      const made = await board.create({ title: "Work", ...(templateId ? { templateId } : {}) });
      if (made.status !== "created") throw new Error("Missing item");
      return made.itemId;
    };
    const begin = { ...pin, source: run.runStartedBy, stageRuns: run.stageRuns };
    const ordinary = await create(); const unstarted = await create(pin.templateId); const started = await create(pin.templateId);
    expect(await board.beginRun(ordinary, "run-ordinary", run.startedAt)).toMatchObject({ status: "updated" });
    expect(await board.beginRun(started, "run", run.startedAt, begin)).toMatchObject({ status: "updated" });
    const marks = async () => {
      const listed = await board.list();
      if (listed.status !== "ok") throw new Error("Missing list");
      const got = await Promise.all([started, unstarted, ordinary].map(id => board.get(id)));
      expect(got.map(found => found.status === "found" ? [found.item.id, found.item.templateRunError] : null)).toEqual(listed.items.map(item => [item.id, item.templateRunError]));
      return listed.items.map(item => [item.id, item.templateRunError]);
    };
    expect(await marks()).toEqual([[started, undefined], [unstarted, undefined], [ordinary, undefined]]);

    const trusted = readFileSync(path, "utf8"); const changed = change(trusted);
    expect(changed).not.toBe(trusted); writeFileSync(path, changed);
    expect(await marks()).toEqual([[started, "template-runs-pending-review"], [unstarted, undefined], [ordinary, undefined]]);
    expect(await board.beginRun(unstarted, "other", run.startedAt, begin)).toMatchObject({ status: "invalid", reason: "template-runs-pending-review" });
    expect(await board.updateRun(started, "run", value => value)).toEqual({ status: "pending-review" });
    // The user's text waits while the run file cannot be read: its edit could take out the last id of a run that is not over.
    await expect(board.update(ordinary, { title: "Renamed" })).rejects.toMatchObject({ code: "work-board-runs-unreadable" });
    expect(await board.setRunStatus(ordinary, "executing")).toMatchObject({ status: "updated" });
    expect(readFileSync(path, "utf8")).toBe(changed);

    writeFileSync(path, trusted);
    expect(await marks()).toEqual([[started, undefined], [unstarted, undefined], [ordinary, undefined]]);
    expect(await board.update(ordinary, { title: "Renamed" })).toMatchObject({ status: "updated" });
  });

  it("stays under the size limit when rows with large settled runs are deleted one after another", async () => {
    const dir = home(); expect(boot(dir).pending).toBe(false);
    const { path } = await runStore(dir);
    const { WorkBoardStore } = await import("../../main/work-board-store.js");
    const board = new WorkBoardStore(join(dir, "work-board", "board.json"));
    const stagesFor = (output: string) => Array.from({ length: 12 }, (_, index) => ({ stageId: `stage-${index}`, attempt: 1, status: "passed" as const, output }));
    const output = "界".repeat(48_000);
    const stageRuns = stagesFor(output);
    const cycle = async (runId: string, stages: typeof stageRuns): Promise<number> => {
      const made = await board.create({ title: "Work", templateId: pin.templateId });
      if (made.status !== "created") throw new Error("Missing item");
      expect(await board.beginRun(made.itemId, runId, run.startedAt, { ...pin, source: run.runStartedBy, stageRuns: [] })).toMatchObject({ status: "updated" });
      expect(await board.updateRun(made.itemId, runId, value => ({ run: { ...value, stageRuns: stages }, ends: "completed", at: run.startedAt }))).toMatchObject({ status: "stored" });
      expect(await board.setRunResult(made.itemId, { runStatus: "completed" })).toMatchObject({ status: "updated" });
      return made.itemId;
    };
    const standing = await cycle("standing", stagesFor("x".repeat(48_000)));
    const rounds = 11;
    // Without cleanup, the preceding runs alone would exceed the file cap before the last start.
    expect((rounds - 1) * stageRuns.length * Buffer.byteLength(output)).toBeGreaterThan(AVE_HOME_INPUT_MAX_BYTES);
    let largest = 0;
    for (let round = 0; round < rounds; round++) {
      expect(await board.remove(await cycle(`run-${round}`, stageRuns))).toMatchObject({ status: "deleted" });
      largest = Math.max(largest, readFileSync(path).length);
    }
    expect(largest).toBeLessThan(2 * 1024 * 1024);
    expect(JSON.parse(readFileSync(path, "utf8")).runs.map((entry: { runId: string }) => entry.runId)).toEqual(["standing"]);
    expect(await board.getRun(standing)).toMatchObject({ status: "found", run: { runId: "standing" } });
  }, 240_000);
});

describe("stale inherited access across the home", () => {
  const users = "S-1-5-32-545";
  /** A staging parent that owns its inheritance: only the user's full control and the Users group's read pass down, whatever the temp volume grants. */
  function powershellAt(script: string, target: string): void {
    execFileSync(win32SystemBinary("WindowsPowerShell/v1.0/powershell"), ["-NoProfile", "-NonInteractive", "-Command", `$ErrorActionPreference='Stop'; ${script}`],
      { windowsHide: true, stdio: "pipe", env: windowsPowerShellEnv({ ...process.env, AVE_TEST_TARGET: target }) });
  }
  function ownStaging(staging: string): void {
    // The whole DACL in one write: `icacls /inheritance:r /grant:r` has left a runner's inherited entries in place.
    powershellAt(`$u=[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value; $s=[System.Security.AccessControl.DirectorySecurity]::new(); $s.SetSecurityDescriptorSddlForm('D:PAI(A;OICI;FA;;;'+$u+')(A;OICI;0x1200a9;;;${users})', [System.Security.AccessControl.AccessControlSections]::Access); [System.IO.Directory]::SetAccessControl($env:AVE_TEST_TARGET, $s)`, staging);
    const facts = readWindowsDacls([staging])[0];
    expect(facts?.dacl?.protected).toBe(true);
    expect(new Set(facts?.dacl?.aces.map((ace) => ace.sid))).toEqual(new Set([facts?.currentUserSid, users]));
  }

  it("reads the boundary's scan result", () => {
    expect(parseStaleHomeInheritance("0 0 0")).toEqual({});
    expect(parseStaleHomeInheritance("14 1 1|sessions|audit")).toEqual({
      stale: { reason: "foreign-access", count: 14, paths: ["sessions", "audit"] }, stop: "budget" });
    expect(parseStaleHomeInheritance("1 0 0|logs/day")).toEqual({ stale: { reason: "foreign-read", count: 1, paths: ["logs/day"] } });
    expect(parseStaleHomeInheritance("0 2 0")).toEqual({ stop: "error" });
    expect(() => parseStaleHomeInheritance("x")).toThrow();
  });

  /** A legacy home with clean evidence: the one-click approval is offered unless the inheritance scan says otherwise. */
  function legacyHome(): string {
    const dir = home();
    put(dir, "mcp/servers.json", SERVERS);
    put(dir, "AGENTS.md", "# instructions");
    return dir;
  }

  it("keeps extensions confined and shows the whole-folder row when the scan could not read every entry", () => {
    const dir = legacyHome();
    expect(bootWithScan(dir, {}).pending).toBe(true);
    expect(getAveHomeTrustReview()?.approveAllOffered).toBe(true);

    expect(bootWithScan(dir, { stop: "error" }).pending).toBe(true);
    const review = getAveHomeTrustReview();
    expect(review?.rows.find((row) => row.key === AVE_HOME_INHERITANCE_KEY)).toMatchObject({ scope: "home", reason: "inheritance-unchecked", approvable: false });
    expect(review?.approveAllOffered).toBe(false);

    const fresh = home();
    expect(bootWithScan(fresh, { stop: "error" })).toMatchObject({ pending: true });
    expect(isAveHomeTrustPendingAtBoot()).toBe(true);
  });

  it("finishes a scan stopped at its boot time limit after boot and adds what it finds to the review", async () => {
    const dir = legacyHome();
    expect(bootWithScan(dir, { stop: "budget" }).pending).toBe(true);
    expect(getAveHomeTrustReview()?.approveAllOffered).toBe(false);
    const scanned: string[] = [];
    await finishAveHomeInheritanceScan(async (target) => {
      scanned.push(target);
      return { stale: { reason: "foreign-read", count: 3, paths: ["sessions", "workspace/a"] } };
    });
    expect(scanned).toEqual([resolve(dir)]);
    const review = getAveHomeTrustReview();
    expect(review?.rows.find((row) => row.key === AVE_HOME_INHERITANCE_KEY)).toMatchObject({ reason: "foreign-read", summary: "sessions, workspace/a, +1" });
    expect(review?.approveAllOffered).toBe(false);

    bootWithScan(dir, { stop: "budget" });
    await finishAveHomeInheritanceScan(async () => { throw new Error("scan failed"); });
    expect(getAveHomeTrustReview()?.rows.find((row) => row.key === AVE_HOME_INHERITANCE_KEY)).toMatchObject({ reason: "inheritance-unchecked" });

    bootWithScan(dir, { stop: "budget" });
    await finishAveHomeInheritanceScan(async () => ({}));
    const clean = getAveHomeTrustReview();
    expect(clean?.rows.some((row) => row.key === AVE_HOME_INHERITANCE_KEY)).toBe(false);
    expect(clean?.approveAllOffered).toBe(true);
  });

  it("tells the host the review changed when a late scan finishes, and drops a finding about a review a later boot replaced", async () => {
    const dir = legacyHome();
    const changed = vi.fn();
    setAveHomeTrustReviewChangeListener(changed);
    try {
      bootWithScan(dir, { stop: "budget" });
      await finishAveHomeInheritanceScan(async () => ({ stale: { reason: "foreign-read", count: 1, paths: ["sessions"] } }));
      expect(changed).toHaveBeenCalledTimes(1);

      bootWithScan(dir, { stop: "budget" });
      let release: (scan: { stale: { reason: "foreign-read"; count: number; paths: string[] } }) => void = () => undefined;
      const late = finishAveHomeInheritanceScan(() => new Promise((resolveScan) => { release = resolveScan; }));
      // Another evaluation of the same home replaces the review while the scan runs.
      bootWithScan(dir, {});
      release({ stale: { reason: "foreign-read", count: 1, paths: ["sessions"] } });
      await late;
      expect(changed).toHaveBeenCalledTimes(1);
      expect(getAveHomeTrustReview()?.rows.some((row) => row.key === AVE_HOME_INHERITANCE_KEY)).toBe(false);
    } finally {
      setAveHomeTrustReviewChangeListener();
    }
  });

  it("does not repeat the whole-home scan when the boot scan finished", async () => {
    const dir = legacyHome();
    bootWithScan(dir, {});
    const scan = vi.fn(async () => ({}));
    await finishAveHomeInheritanceScan(scan);
    expect(scan).not.toHaveBeenCalled();
  });

  it.runIf(process.platform === "win32")("detects a stale inherited allow on an unlisted subtree and clears it with one repair", async () => {
    const dir = home();
    const root = resolve(dir);
    // Fixtures only: the home under test is a temp directory, never the real Ave folder.
    expect(root.toLowerCase().startsWith(resolve(tmpdir()).toLowerCase())).toBe(true);
    expect(root.toLowerCase()).not.toBe(resolve(homedir(), ".ave").toLowerCase());
    const icacls = (...args: string[]) => execFileSync(win32SystemBinary("icacls"), [...args, "/q"], { windowsHide: true, stdio: "pipe" });
    const daclOf = (path: string) => readWindowsDacls([path])[0]?.dacl;
    const sid = readWindowsDacls([root])[0]?.currentUserSid;
    if (!sid) throw new Error("no current user SID");
    // A staged tree inherits another account's read from its staging parent, then moves into the home keeping that inherited entry.
    const staging = join(dirname(root), "staging");
    put(staging, "archive/day/one.jsonl", "{}");
    put(staging, "sealed/two.jsonl", "{}");
    ownStaging(staging);
    renameSync(join(staging, "archive"), join(root, "archive"));
    const kept = put(dir, "kept/explicit.txt", "kept");
    icacls(kept, "/grant", `*${users}:(R)`);
    mkdirSync(join(root, "vault"));
    icacls(join(root, "vault"), "/inheritance:r", "/grant:r", `*${sid}:(OI)(CI)(F)`);
    renameSync(join(staging, "sealed"), join(root, "vault", "sealed"));
    const inherited = daclOf(join(root, "archive", "day", "one.jsonl"))?.aces.find((ace) => ace.sid === users);
    expect(inherited?.flags ?? 0).toBeGreaterThanOrEqual(0x10);
    const untouched = [root, kept, join(root, "vault"), join(root, "vault", "sealed")].map((path) => [path, daclOf(path)] as const);

    boot(dir);
    expect(isAveHomeTrustPendingAtBoot()).toBe(true);
    const review = getAveHomeTrustReview();
    if (!review) throw new Error("The review is unavailable");
    const row = review.rows.find((entry) => entry.key === AVE_HOME_INHERITANCE_KEY);
    // The protected staging parent passed down only the Users group's read, whatever the temp volume grants.
    expect(row).toMatchObject({ scope: "home", reason: "foreign-read", approvable: false, summary: "archive" });
    expect(() => removeAveHomeTrustItem(review.snapshotId, AVE_HOME_INHERITANCE_KEY)).toThrowError(expect.objectContaining({ code: "not-approvable" }));
    expect(() => approveAveHomeTrustItems(review.snapshotId, [AVE_HOME_INHERITANCE_KEY])).toThrowError(expect.objectContaining({ code: "not-approvable" }));

    await repairAveHomeTrustItemAccess(review.snapshotId, AVE_HOME_INHERITANCE_KEY);
    expect(daclOf(join(root, "archive", "day", "one.jsonl"))?.aces.map((ace) => ace.sid)).toEqual([sid]);
    for (const [path, before] of untouched) expect(daclOf(path)).toEqual(before);
    expect(getAveHomeTrustReview()?.rows.find((entry) => entry.key === AVE_HOME_INHERITANCE_KEY)).toMatchObject({ accessRepaired: true });
    boot(dir);
    expect(getAveHomeTrustReview()?.rows.some((entry) => entry.key === AVE_HOME_INHERITANCE_KEY)).toBe(false);
  }, 120_000);

  it.runIf(process.platform === "win32")("finds stale inherited access with the whole-home scan after a boot scan stopped at its time limit", async () => {
    const dir = home();
    const root = resolve(dir);
    expect(root.toLowerCase().startsWith(resolve(tmpdir()).toLowerCase())).toBe(true);
    const staging = join(dirname(root), "staging");
    put(staging, "notes/day/one.md", "x");
    ownStaging(staging);
    renameSync(join(staging, "notes"), join(root, "notes"));
    expect(bootWithScan(dir, { stop: "budget" }).pending).toBe(false);
    expect(getAveHomeTrustReview()?.rows.some((entry) => entry.key === AVE_HOME_INHERITANCE_KEY)).toBe(false);
    await finishAveHomeInheritanceScan();
    expect(getAveHomeTrustReview()?.rows.find((entry) => entry.key === AVE_HOME_INHERITANCE_KEY)).toMatchObject({ scope: "home", summary: "notes" });
  }, 120_000);

  it.runIf(process.platform === "win32")("scans past a file closed to reading its data without reading it", async () => {
    const dir = home();
    const root = resolve(dir);
    expect(root.toLowerCase().startsWith(resolve(tmpdir()).toLowerCase())).toBe(true);
    const sid = readWindowsDacls([root])[0]?.currentUserSid;
    if (!sid) throw new Error("no current user SID");
    const closed = put(root, "notes/closed.txt", "x");
    // Read control, read attributes and synchronize: the permissions are readable, the data is not.
    execFileSync(win32SystemBinary("icacls"), [closed, "/inheritance:r", "/grant:r", `*${sid}:(RC,RA,S)`, "/q"], { windowsHide: true, stdio: "pipe" });
    try {
      bootWithScan(dir, { stop: "budget" });
      await finishAveHomeInheritanceScan();
      expect(getAveHomeTrustReview()?.rows.some((entry) => entry.key === AVE_HOME_INHERITANCE_KEY)).toBe(false);
    } finally {
      rmSync(closed, { force: true });
    }
  }, 120_000);

  it.runIf(process.platform === "win32")("reports an entry with no DACL as open to every account, and the repair gives it what its folder passes down", async () => {
    const dir = home();
    const root = resolve(dir);
    expect(root.toLowerCase().startsWith(resolve(tmpdir()).toLowerCase())).toBe(true);
    const open = put(root, "notes/open.txt", "x");
    powershellAt("$s=[System.Security.AccessControl.FileSecurity]::new(); $s.SetSecurityDescriptorSddlForm('D:NO_ACCESS_CONTROL', [System.Security.AccessControl.AccessControlSections]::Access); [System.IO.File]::SetAccessControl($env:AVE_TEST_TARGET, $s)", open);
    expect(readWindowsDacls([open])[0]?.dacl?.nullDacl).toBe(true);
    bootWithScan(dir, { stop: "budget" });
    await finishAveHomeInheritanceScan();
    const review = getAveHomeTrustReview();
    if (!review) throw new Error("The review is unavailable");
    expect(review.rows.find((entry) => entry.key === AVE_HOME_INHERITANCE_KEY)).toMatchObject({ reason: "foreign-access" });
    await repairAveHomeTrustItemAccess(review.snapshotId, AVE_HOME_INHERITANCE_KEY);
    expect(getAveHomeTrustReview()?.rows.find((entry) => entry.key === AVE_HOME_INHERITANCE_KEY)).toMatchObject({ accessRepaired: true });
    const [file, folder] = readWindowsDacls([open, dirname(open)]);
    expect(file?.dacl?.nullDacl).toBe(false);
    expect(file?.dacl?.aces.length).toBeGreaterThan(0);
    expect(file?.dacl?.aces.every((ace) => (ace.flags & 0x10) !== 0)).toBe(true);
    expect(new Set(file?.dacl?.aces.map((ace) => ace.sid))).toEqual(new Set(folder?.dacl?.aces.filter((ace) => (ace.flags & 0x01) !== 0).map((ace) => ace.sid)));
  }, 120_000);

  /** A temp home holding a moved-in tree that keeps the Users group's inherited read; the boot reports it as stale. */
  function staleFixture(): { dir: string; root: string } {
    const dir = home();
    const root = resolve(dir);
    expect(root.toLowerCase().startsWith(resolve(tmpdir()).toLowerCase())).toBe(true);
    const staging = join(dirname(root), "staging");
    put(staging, "notes/day/one.md", "x");
    ownStaging(staging);
    renameSync(join(staging, "notes"), join(root, "notes"));
    bootWithScan(dir, { stale: { reason: "foreign-read", count: 1, paths: ["notes"] } });
    return { dir, root };
  }

  it.runIf(process.platform === "win32")("names where a repair stopped at its time limit, and a second repair finishes", async () => {
    const { root } = staleFixture();
    const review = getAveHomeTrustReview();
    if (!review) throw new Error("The review is unavailable");
    _setWindowsHomeRepairBudgetForTest(-1);
    try {
      const stopped = await repairAveHomeTrustItemAccess(review.snapshotId, AVE_HOME_INHERITANCE_KEY).then(() => undefined, (error: unknown) => error);
      expect(stopped).toMatchObject({ code: "repair-incomplete" });
      const named = readdirSync(root).map((name) => join(root, name));
      expect(named.some((path) => (stopped as Error).message.includes(path))).toBe(true);
    } finally {
      _setWindowsHomeRepairBudgetForTest();
    }
    const again = getAveHomeTrustReview();
    expect(again?.rows.find((entry) => entry.key === AVE_HOME_INHERITANCE_KEY)).not.toHaveProperty("accessRepaired");
    await repairAveHomeTrustItemAccess(again?.snapshotId ?? "", AVE_HOME_INHERITANCE_KEY);
    expect(getAveHomeTrustReview()?.rows.find((entry) => entry.key === AVE_HOME_INHERITANCE_KEY)).toMatchObject({ accessRepaired: true });
  }, 120_000);

  it.runIf(process.platform === "win32")("runs one whole-home repair for concurrent requests, and shutdown stops it and starts no more", async () => {
    staleFixture();
    const review = getAveHomeTrustReview();
    if (!review) throw new Error("The review is unavailable");
    const settle = (run: Promise<void>) => run.then(() => undefined, (error: unknown) => error);
    const first = settle(repairAveHomeTrustItemAccess(review.snapshotId, AVE_HOME_INHERITANCE_KEY));
    const second = settle(repairAveHomeTrustItemAccess(review.snapshotId, AVE_HOME_INHERITANCE_KEY));
    try {
      expect(aveHome.stopWindowsHomeBoundaryRuns()).toBe(1);
      expect(await first).toMatchObject({ code: "helper-unavailable" });
      expect(await second).toMatchObject({ code: "helper-unavailable" });
      const after = getAveHomeTrustReview();
      expect(await settle(repairAveHomeTrustItemAccess(after?.snapshotId ?? "", AVE_HOME_INHERITANCE_KEY))).toMatchObject({ code: "helper-unavailable" });
      expect(aveHome.stopWindowsHomeBoundaryRuns()).toBe(0);
    } finally {
      _resumeWindowsHomeBoundaryRunsForTest();
    }
  }, 120_000);

  it.runIf(process.platform === "win32")("reads a whole-home scan that outlives its limit as an unchecked home", async () => {
    const dir = legacyHome();
    bootWithScan(dir, { stop: "budget" });
    _setWindowsHomeScanTimeoutForTest(1);
    try {
      await expect(finishAveHomeInheritanceScan()).rejects.toMatchObject({ code: "helper-unavailable" });
    } finally {
      _setWindowsHomeScanTimeoutForTest();
    }
    expect(getAveHomeTrustReview()?.rows.find((row) => row.key === AVE_HOME_INHERITANCE_KEY)).toMatchObject({ reason: "inheritance-unchecked" });
  }, 120_000);

  it.runIf(process.platform === "win32")("repairs an entry closed to reading its data without opening it for its data", async () => {
    const { root } = staleFixture();
    const sid = readWindowsDacls([root])[0]?.currentUserSid;
    if (!sid) throw new Error("no current user SID");
    const closed = join(root, "notes", "day", "one.md");
    execFileSync(win32SystemBinary("icacls"), [closed, "/deny", `*${sid}:(RD)`, "/q"], { windowsHide: true, stdio: "pipe" });
    const review = getAveHomeTrustReview();
    if (!review) throw new Error("The review is unavailable");
    await repairAveHomeTrustItemAccess(review.snapshotId, AVE_HOME_INHERITANCE_KEY);
    expect(getAveHomeTrustReview()?.rows.find((entry) => entry.key === AVE_HOME_INHERITANCE_KEY)).toMatchObject({ accessRepaired: true });
    expect(readWindowsDacls([closed])[0]?.dacl?.aces.some((ace) => ace.sid === users)).toBe(false);
  }, 120_000);

  it.runIf(process.platform === "win32")("skips an entry whose delete is pending, in the repair and its scan, instead of reporting it denied or unchecked", async () => {
    const { root } = staleFixture();
    const going = put(root, "notes/going.md", "x");
    // A handle that marks the file delete-pending (not a POSIX delete, which unlinks the name at once) and holds it open.
    const holder = spawn(win32SystemBinary("WindowsPowerShell/v1.0/powershell"), ["-NoProfile", "-NonInteractive", "-Command", `$ErrorActionPreference='Stop';
      Add-Type 'using System; using System.Runtime.InteropServices; using Microsoft.Win32.SafeHandles; public static class Pending {
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] public static extern SafeFileHandle CreateFileW(string p, uint a, uint s, IntPtr x, uint d, uint f, IntPtr t);
        [DllImport("kernel32.dll", SetLastError = true)] public static extern bool SetFileInformationByHandle(SafeFileHandle h, int c, ref byte d, int n); }';
      $h=[Pending]::CreateFileW($env:AVE_TEST_TARGET, 0x00010000, 7, [IntPtr]::Zero, 3, 0, [IntPtr]::Zero); if ($h.IsInvalid) { throw 'open' }
      $b=[byte]1; if (-not [Pending]::SetFileInformationByHandle($h, 4, [ref]$b, 1)) { throw 'pending' }
      [Console]::Out.WriteLine('ready'); [Console]::Out.Flush(); [void][Console]::In.ReadLine(); $h.Dispose()`],
      { windowsHide: true, stdio: ["pipe", "pipe", "inherit"], env: windowsPowerShellEnv({ ...process.env, AVE_TEST_TARGET: going }) });
    try {
      await new Promise<void>((ready, failed) => {
        holder.stdout.on("data", (chunk: Buffer) => { if (chunk.toString().includes("ready")) ready(); });
        holder.on("exit", (code) => failed(new Error(`the pending-delete holder exited (${code})`)));
      });
      expect(readdirSync(join(root, "notes"))).toContain("going.md");
      const review = getAveHomeTrustReview();
      if (!review) throw new Error("The review is unavailable");
      await repairAveHomeTrustItemAccess(review.snapshotId, AVE_HOME_INHERITANCE_KEY);
      expect(getAveHomeTrustReview()?.rows.find((entry) => entry.key === AVE_HOME_INHERITANCE_KEY)).toMatchObject({ accessRepaired: true });
    } finally {
      if (holder.exitCode === null) {
        const closed = new Promise((done) => holder.once("close", done));
        holder.stdin.end("\n");
        await closed;
      }
    }
    expect(existsSync(going)).toBe(false);
  }, 120_000);

  // An elevated token (a CI runner's built-in Administrator) changes permissions past the entry's DACL, so the refusal is real
  // only for a standard user; ave-home-boundaries.windows.test.ts covers how the repair files an access-denied entry.
  const elevated = process.platform === "win32" && /S-1-16-(12288|16384)\b/.test(execFileSync(win32SystemBinary("whoami"),
    ["/groups", "/fo", "csv"], { encoding: "utf-8", windowsHide: true }));
  it.runIf(process.platform === "win32" && !elevated)("names an entry that withholds the right to change its permissions as its own repair failure", async () => {
    const { root } = staleFixture();
    // OWNER RIGHTS with read only: the owner (this user) loses the implicit right to change the entry's permissions.
    const locked = put(root, "locked.txt", "x");
    execFileSync(win32SystemBinary("icacls"), [locked, "/inheritance:r", "/grant:r", "*S-1-3-4:(R)", "/q"], { windowsHide: true, stdio: "pipe" });
    try {
      const review = getAveHomeTrustReview();
      if (!review) throw new Error("The review is unavailable");
      const denied = await repairAveHomeTrustItemAccess(review.snapshotId, AVE_HOME_INHERITANCE_KEY).then(() => undefined, (error: unknown) => error);
      expect(denied).toMatchObject({ code: "repair-denied" });
      expect((denied as Error).message).toContain(locked);
      expect(getAveHomeTrustReview()?.rows.find((entry) => entry.key === AVE_HOME_INHERITANCE_KEY)).not.toHaveProperty("accessRepaired");
    } finally {
      // The folder's own full control lets the user delete the entry it can no longer change.
      rmSync(locked, { force: true });
    }
    expect(existsSync(locked)).toBe(false);
  }, 120_000);
});
