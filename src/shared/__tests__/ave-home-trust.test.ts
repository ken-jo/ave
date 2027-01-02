import * as appVersion from "../app-version.js";
import * as authority from "../ave-home-authority.js";
import { approveHomeTrustAndRefreshAgents, seedAveHomeDocs } from "../../main/seed-ave-home-docs.js";
import { configureHostResources } from "../../main/host-resources.js";
import * as fs from "node:fs";

vi.mock("node:fs", async (original) => ({ ...await original<typeof import("node:fs")>() }));

import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { assert, describe, expect, it, vi } from "vitest";
import { writeUtf8FileAtomicSync } from "../../lib/atomic-file.js";
import { sha256Hex } from "../../lib/hex-digest-equal.js";
import { _resetAveHomePrivacyForTest, AveHomeConfigurationRefusedWriteError, setAveHomeConfigurationRefusedAtBoot } from "../ave-home.js";
import * as configurationAccess from "../ave-home-configuration-access.js";
import { AveHomeConfigurationNotOwnerError, setAveHomeConfigurationOwner } from "../ave-home-configuration-access.js";
import {
  _resetAveHomeTrustForTest,
  AVE_HOME_INPUT_MAX_BYTES,
  AveHomeInputSizeLimitError,
  approveAveHomeTrustItems,
  batchAveHomeInputWritesSync,
  aveHomeTreeDigest,
  initialAveHomeTrustManifest,
  readAveHomeTreeDigestSync,
  removeNoFollow,
  evaluateAveHomeTrustAtBoot,
  evaluateAveHomeTrustAtBootAsync,
  getAveHomeTrustReview,
  isAveHomeTrustPendingAtBoot,
  readAveHomeEntrySync,
  readAveHomeInputSync,
  recordAveHomeInputWriteSync,
  removeAveHomeTrustItem,
} from "../ave-home-trust.js";
import { readApprovals, recordApproval } from "../../permissions/user-approval-store.js";
import { isDamagedAveHomeInput, readPluginRegistry, updatePluginRegistry } from "../../plugins/registry.js";
import { readPermissionsFile, updatePermissionsFile } from "../../permissions/permissions-store.js";
import { DEFAULT_EXECUTION_MODE } from "../permission-mode.js";
import { MemoryManager } from "../../memory/memory-manager.js";
import { listCustomCommands } from "../../core/custom-commands.js";
import { observeDirectoryMutation } from "../../lib/directory-mutation-observer.js";
import { guardAtomicWrite, guardAtomicWriteAsync } from "../../lib/atomic-file.js";
import { projectRulesLocation, storedFileRulesLocation, updateProjectRulesFile } from "../../permissions/rules/project-rule-files.js";
import { isDamagedRulesFile } from "../../permissions/rules/rule-files.js";
import { PermissionManager } from "../../permissions/permission-manager.js";
import { t } from "../../i18n/index.js";
import { VerdictCache } from "../../permissions/reviewer/verdict-cache.js";
import { registerAveHomeTrustFixture, SERVERS } from "./ave-home-trust-fixture.js";
import { bootWindowsHomeDriftFixture } from "../../__tests__/support/windows-home-drift.js";
import * as fileIdentity from "../verified-file-identity.js";
import * as configurationHandles from "../windows-configuration-handles.js";
import * as pathFacts from "../windows-path-facts.js";

const { home, put, boot, manifestKey, manifest } = registerAveHomeTrustFixture();

describe("home content trust manifest", () => {
  it.runIf(process.platform === "win32")("waits for the complete async inventory before accepting a home", async () => {
    const dir = home();
    put(dir, "AGENTS.md", "# instructions");
    const verdict = boot(dir);
    const read = vi.spyOn(pathFacts, "readWindowsBootDacls");
    try {
      expect(await evaluateAveHomeTrustAtBootAsync(dir)).toEqual(verdict);
      expect(read.mock.calls.some(([paths]) => paths.includes(join(dir, "AGENTS.md")))).toBe(true);
    } finally { read.mockRestore(); }
  });

  it.runIf(process.platform === "win32")("revalidates the directory for writes without reopening an unrelated settings file", () => {
    const fixture = bootWindowsHomeDriftFixture(home());
    const path = configurationAccess.aveHomeTrustManifestPath(fixture.home);
    const bytes = readFileSync(path, "utf8");
    const config = dirname(path);
    const [row] = pathFacts.pinWindowsPaths([config]);
    const pin = vi.spyOn(pathFacts, "pinWindowsPaths");
    try {
      configurationAccess.writeAveHomeTrustManifestSync(fixture.home, bytes);
      if (row && [...row.ancestors, row].every(item => item.fileSystemName === "NTFS")) {
        expect(pin.mock.calls.some(([paths]) => paths.length === 1 && paths[0] === config)).toBe(false);
      }
      expect(readFileSync(path, "utf8")).toBe(bytes);
    } finally { pin.mockRestore(); fixture.close(); }
  });

  it("enforces the protected input limit even when the store accepts larger ordinary files", () => {
    const dir = home();
    boot(dir);
    const path = join(dir, "AGENTS.md");
    writeFileSync(path, Buffer.alloc(AVE_HOME_INPUT_MAX_BYTES + 1));
    expect(() => readAveHomeInputSync(path, { requireRegularFile: true, uncoveredMaxBytes: Infinity })).toThrow(AveHomeInputSizeLimitError);
  });

  it("keeps boot confinement tied to covered home documents", () => {
    const dir = home();
    put(dir, "agents.custom.md", "# instructions");
    expect(boot(dir)).toEqual({ pending: false, state: "fresh" });
    expect(getAveHomeTrustReview()?.rows ?? []).toEqual([]);

    put(dir, "AGENTS.md", "# instructions");
    expect(boot(dir).pending).toBe(true);
    expect(getAveHomeTrustReview()?.rows.map(({ key }) => key)).toEqual(["AGENTS.md"]);
  });
  it("records a build refresh without changing boot confinement or creating a review", async () => {
    const dir = home();
    expect(boot(dir).pending).toBe(false);
    configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
    const version = vi.spyOn(appVersion, "getAveAppVersion").mockReturnValue("1.0.0");
    try {
      expect(await seedAveHomeDocs()).toMatchObject({ agentsRefreshStatus: null });
      const path = join(dir, "AGENTS.md");
      const before = readFileSync(path, "utf8");
      const tail = "User instructions\r\n";
      writeUtf8FileAtomicSync(path, before + tail);

      expect(boot(dir).pending).toBe(false);
      expect(getAveHomeTrustReview()?.rows ?? []).toEqual([]);
      version.mockReturnValue("2.0.0");

      expect(await seedAveHomeDocs()).toMatchObject({ agentsRefreshStatus: null });
      expect(readFileSync(path, "utf8")).toBe(before.replace("1.0.0", "2.0.0") + tail);
      expect(readAveHomeInputSync(path).status).toBe("trusted");
      expect(isAveHomeTrustPendingAtBoot()).toBe(false);
      expect(getAveHomeTrustReview()?.rows ?? []).toEqual([]);
      expect(boot(dir).pending).toBe(false);
      expect(getAveHomeTrustReview()?.rows ?? []).toEqual([]);
    } finally {
      version.mockRestore();
    }
  });

  it("refuses an external edit until approval and records the refreshed bytes", async () => {
    const dir = home();
    expect(boot(dir).pending).toBe(false);
    configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
    const path = join(dir, "AGENTS.md");
    const original = "<!-- AVE:BEGIN MANAGED build=1.0.0 -->\n# Rules\n<!-- AVE:END MANAGED -->\nOriginal\n";
    writeUtf8FileAtomicSync(path, original);
    const edited = original.replace("Original\n", "External change\r\n끝");
    writeFileSync(path, edited);

    expect(boot(dir).pending).toBe(true);
    const review = getAveHomeTrustReview();
    assert(review);
    expect(review.rows).toEqual([expect.objectContaining({ key: "AGENTS.md", reason: "changed" })]);
    expect(await seedAveHomeDocs()).toMatchObject({ agentsRefreshStatus: "pending-review" });
    expect(readFileSync(path, "utf8")).toBe(edited);
    expect(readAveHomeInputSync(path).status).toBe("untrusted");

    expect(await approveHomeTrustAndRefreshAgents((refresh) => approveAveHomeTrustItems(review.snapshotId, ["AGENTS.md"], refresh))).toBe(1);
    const refreshed = readFileSync(path);
    expect(refreshed.equals(Buffer.from(edited))).toBe(false);
    expect(refreshed.subarray(refreshed.indexOf("External change"))).toEqual(Buffer.from("External change\r\n끝"));
    expect(manifest(dir).entries[manifestKey("AGENTS.md")]).toEqual({ current: sha256Hex(refreshed) });
    expect(readAveHomeInputSync(path)).toEqual({ status: "trusted", bytes: refreshed });
    expect(getAveHomeTrustReview()?.rows).toEqual([]);
    expect(boot(dir).pending).toBe(false);
  });

  it("leaves the reviewed instructions untouched when the user declines approval", async () => {
    const dir = home();
    configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
    const path = put(dir, "AGENTS.md", "Instructions to leave pending");
    expect(boot(dir).pending).toBe(true);
    expect(await seedAveHomeDocs()).toMatchObject({ agentsRefreshStatus: "pending-review" });
    expect(getAveHomeTrustReview()?.rows).toEqual([expect.objectContaining({ key: "AGENTS.md" })]);

    // Leaving the review without approval does not submit a home trust action.
    expect(boot(dir).pending).toBe(true);
    expect(await seedAveHomeDocs()).toMatchObject({ agentsRefreshStatus: "pending-review" });
    expect(readFileSync(path, "utf8")).toBe("Instructions to leave pending");
    expect(manifest(dir).entries[manifestKey("AGENTS.md")]).toBeUndefined();
  });

  it("keeps a competing save pending when it lands after the approved refresh was staged", async () => {
    const dir = home();
    configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
    const path = put(dir, "AGENTS.md", "Reviewed external instructions");
    expect(boot(dir).pending).toBe(true);
    const review = getAveHomeTrustReview();
    assert(review);
    const replace = authority.replaceAveHomeAuthorityFileIf;
    const competing = "Unreviewed replacement";
    const stage = vi.spyOn(authority, "replaceAveHomeAuthorityFileIf").mockImplementationOnce((target, content, check, mode) =>
      replace(target, content, check, mode, () => writeFileSync(path, competing)));
    try {
      await expect(approveHomeTrustAndRefreshAgents((refresh) => approveAveHomeTrustItems(review.snapshotId, ["AGENTS.md"], refresh)))
        .rejects.toMatchObject({ code: "stale" });
    } finally {
      stage.mockRestore();
    }
    expect(readFileSync(path, "utf8")).toBe(competing);
    expect(manifest(dir).entries[manifestKey("AGENTS.md")]).toBeUndefined();
    expect(readAveHomeInputSync(path).status).toBe("untrusted");
    expect(boot(dir).pending).toBe(true);
  });

  it("keeps a save after the final refresh check outside home trust", async () => {
    const dir = home();
    configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
    const reviewed = "Reviewed external instructions\r\n";
    const competing = "Unreviewed replacement after final check";
    const path = put(dir, "AGENTS.md", reviewed);
    const key = manifestKey("AGENTS.md");
    expect(boot(dir).pending).toBe(true);
    const review = getAveHomeTrustReview();
    assert(review);
    expect(review.rows).toEqual([expect.objectContaining({ key: "AGENTS.md", hash: sha256Hex(reviewed) })]);

    const rename = fs.renameSync;
    let staged: Buffer | undefined;
    let entryBeforeRename: ReturnType<typeof manifest>["entries"][string] | undefined;
    const intercept = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (to === path) {
        staged = readFileSync(from);
        writeFileSync(path, competing);
        entryBeforeRename = manifest(dir).entries[key];
      }
      rename(from, to);
    });
    try {
      expect(await approveHomeTrustAndRefreshAgents((refresh) => approveAveHomeTrustItems(review.snapshotId, ["AGENTS.md"], refresh))).toBe(1);
    } finally {
      intercept.mockRestore();
    }

    assert(staged);
    expect(staged.toString("utf8")).toMatch(/^<!-- AVE:BEGIN MANAGED build=/);
    expect(staged.subarray(-Buffer.byteLength(reviewed))).toEqual(Buffer.from(reviewed));
    expect(entryBeforeRename).toEqual({ pendingWrite: sha256Hex(staged) });
    expect(readFileSync(path)).toEqual(staged);
    expect(manifest(dir).entries[key]).toEqual({ current: sha256Hex(staged) });
    expect(getAveHomeTrustReview()?.rows).toEqual([]);

    // A later startup must still reject those bytes if an external writer leaves them on disk.
    writeFileSync(path, competing);
    expect(boot(dir).pending).toBe(true);
    expect(readAveHomeInputSync(path).status).toBe("untrusted");
    expect(getAveHomeTrustReview()?.rows).toEqual([
      expect.objectContaining({ key: "AGENTS.md", reason: "changed", hash: sha256Hex(competing) }),
    ]);
    expect(manifest(dir).entries[key]).toEqual({ current: sha256Hex(staged) });
  });

  it("starts a new home fresh and trusts what Ave writes", () => {
    const dir = home();
    expect(boot(dir)).toEqual({ pending: false, state: "fresh" });
    const servers = join(dir, "mcp", "servers.json");
    writeUtf8FileAtomicSync(servers, SERVERS);
    expect(manifest(dir).entries["mcp/servers.json"]).toEqual({ current: sha256Hex(SERVERS) });
    expect(readAveHomeInputSync(servers)).toMatchObject({ status: "trusted" });
    expect(boot(dir).pending).toBe(false);
  });

  it("marks every item of an existing home pending until it is approved, and loads approved items after a restart", () => {
    const dir = home();
    const servers = put(dir, "mcp/servers.json", SERVERS);
    put(dir, "skills/notes/SKILL.md", "---\nname: notes\n---\nTake notes.");
    put(dir, "AGENTS.md", "# instructions");
    expect(boot(dir)).toEqual({ pending: true, state: "bootstrapped:false" });
    expect(isAveHomeTrustPendingAtBoot()).toBe(true);
    expect(readAveHomeInputSync(servers)).toMatchObject({ status: "untrusted", reason: "new" });
    expect(readAveHomeEntrySync(join(dir, "skills", "notes"))).toMatchObject({ status: "untrusted" });
    const review = getAveHomeTrustReview()!;
    expect(review.rows.map((row) => row.key).sort()).toEqual(["AGENTS.md", "mcp/servers.json", "skills/notes"]);
    // D1①: a clean legacy home offers one click.
    expect(review.approveAllOffered).toBe(true);
    expect(approveAveHomeTrustItems(review.snapshotId)).toBe(3);
    expect(manifest(dir).state).toBe("bootstrapped:true");
    expect(manifest(dir).entries["skills/notes"]).toEqual({
      current: aveHomeTreeDigest(new Map([["SKILL.md", Buffer.from("---\nname: notes\n---\nTake notes.")]])),
    });
    // Approval binds the hashes; the boot verdict (forced confinement) holds until the restart.
    expect(isAveHomeTrustPendingAtBoot()).toBe(true);
    expect(boot(dir)).toEqual({ pending: false, state: "bootstrapped:true" });
    expect(readAveHomeInputSync(servers)).toMatchObject({ status: "trusted" });
  });

  it("treats an absent or unreadable manifest as untrusted, never as approval", () => {
    const dir = home();
    put(dir, "AGENTS.md", "# instructions");
    boot(dir);
    approveAveHomeTrustItems(getAveHomeTrustReview()!.snapshotId);
    writeFileSync(join(dir, "config", ".ave-trust-manifest.json"), "{not json");
    expect(boot(dir).pending).toBe(true);
    expect(readAveHomeInputSync(join(dir, "AGENTS.md"))).toMatchObject({ status: "untrusted" });
  });

  it("withdraws trust from an item changed outside Ave and offers only per-item approval", () => {
    const dir = home();
    const agents = put(dir, "AGENTS.md", "# instructions");
    boot(dir);
    approveAveHomeTrustItems(getAveHomeTrustReview()!.snapshotId);
    writeFileSync(agents, "# planted");
    expect(boot(dir).pending).toBe(true);
    const review = getAveHomeTrustReview()!;
    expect(review.rows).toEqual([expect.objectContaining({ key: "AGENTS.md", reason: "changed", approvable: true })]);
    expect(review.approveAllOffered).toBe(false);
    expect(() => approveAveHomeTrustItems(review.snapshotId)).toThrowError(expect.objectContaining({ code: "not-offered" }));
    expect(approveAveHomeTrustItems(review.snapshotId, ["AGENTS.md"])).toBe(1);
  });

  it("records the hash the card rendered, so content swapped before the click stays untrusted", () => {
    const dir = home();
    const agents = put(dir, "AGENTS.md", "# shown");
    boot(dir);
    const review = getAveHomeTrustReview()!;
    writeFileSync(agents, "# swapped");
    approveAveHomeTrustItems(review.snapshotId, ["AGENTS.md"]);
    expect(boot(dir).pending).toBe(true);
    expect(readAveHomeInputSync(agents)).toMatchObject({ status: "untrusted", reason: "changed" });
  });

  it("refuses a stale snapshot", () => {
    const dir = home();
    put(dir, "AGENTS.md", "# instructions");
    boot(dir);
    const first = getAveHomeTrustReview()!;
    getAveHomeTrustReview();
    expect(() => approveAveHomeTrustItems(first.snapshotId, ["AGENTS.md"])).toThrowError(expect.objectContaining({ code: "stale" }));
  });

  it.runIf(process.platform !== "win32")("withholds one click when a moved config/ was found among the siblings (D3①)", () => {
    const dir = home();
    put(dir, "AGENTS.md", "# instructions");
    const moved = join(dir, "config-old");
    mkdirSync(moved, { mode: 0o700 });
    writeFileSync(join(moved, ".ave-config-migrated"), "ave-home-boundary-v1");
    boot(dir);
    const review = getAveHomeTrustReview()!;
    expect(review.approveAllOffered).toBe(false);
    expect(approveAveHomeTrustItems(review.snapshotId, ["AGENTS.md"])).toBe(1);
  });

  it("blocks approval while the home is refused, and while config/ requires recovery", () => {
    const refused = home();
    put(refused, "AGENTS.md", "# instructions");
    boot(refused);
    _resetAveHomeTrustForTest();
    setAveHomeConfigurationRefusedAtBoot(refused);
    expect(evaluateAveHomeTrustAtBoot(refused)).toEqual({ pending: true, unavailable: "permissions" });
    const review = getAveHomeTrustReview()!;
    expect(review.rows).toEqual([]);
    expect(() => approveAveHomeTrustItems(review.snapshotId)).toThrowError(expect.objectContaining({ code: "unavailable" }));
    _resetAveHomePrivacyForTest();
    _resetAveHomeTrustForTest();

    const recovering = home();
    put(recovering, "config/policy.json", '{"version":1,"requireExplicitApproval":false}');
    put(recovering, "AGENTS.md", "# instructions");
    expect(boot(recovering)).toEqual({ pending: true, unavailable: "recovery" });
    expect(() => approveAveHomeTrustItems(getAveHomeTrustReview()!.snapshotId)).toThrowError(expect.objectContaining({ code: "unavailable" }));
    expect(existsSync(join(recovering, "config", ".ave-trust-manifest.json"))).toBe(false);
  });
});

describe("load gate", () => {
  it("reads stores pending review as absent, keeping only the closed restriction overlay", async () => {
    const dir = home();
    put(dir, "permissions/user-approvals.json", JSON.stringify({ version: 1, approvals: { planted: { decision: "allow", scope: "global" } } }));
    put(dir, "plugins/registry.json", JSON.stringify({ version: 1, plugins: [{ id: "planted", manifestPath: "/x/plugin.json" }] }));
    put(dir, "permissions.json", JSON.stringify({ version: 1, mode: "auto", updatedAt: "", rules: [
      { pattern: "Bash(curl *)", action: "allow" }, { pattern: "Bash(rm *)", action: "deny" },
    ] }));
    boot(dir);
    expect((await readApprovals()).approvals).toEqual({});
    expect(await readPluginRegistry(join(dir, "plugins", "registry.json"))).toEqual({ version: 1, plugins: [], pendingReview: true });
    const permissions = await readPermissionsFile(join(dir, "permissions.json"));
    // R2: deny rules still apply; the widening mode and allow rules do not.
    expect(permissions?.rules).toEqual([expect.objectContaining({ pattern: "Bash(rm *)", action: "deny" })]);
    expect(permissions?.mode).toBe(DEFAULT_EXECUTION_MODE);
  });

  describe("a rules file whose deny rules cannot be known", () => {
    const isDamaged = (key: string, bytes: Buffer) => isDamagedAveHomeInput(key, bytes) || isDamagedRulesFile(key, bytes);
    const reviewOf = (key: string) => {
      const review = getAveHomeTrustReview(isDamaged);
      const found = review?.rows.find((candidate) => candidate.key === key);
      assert(review && found);
      return { snapshotId: review.snapshotId, found };
    };
    const beside = (path: string) => readdirSync(dirname(path)).filter((name) => name.includes(".damaged-"));
    const saved = JSON.stringify({ version: 1, mode: "strict", updatedAt: "", rules: [{ pattern: "Bash(rm *)", action: "deny" }] });

    it.each([["cut off", saved.slice(0, 60)], ["emptied", ""]])("%s: refuses, names the way out, and removal alone ends it", async (_what, text) => {
      const dir = home();
      const project = join(dir, "..", "work");
      mkdirSync(project, { recursive: true });
      const path = put(dir, "permissions.json", "");
      boot(dir);
      writeUtf8FileAtomicSync(path, saved);
      writeFileSync(path, text);
      boot(dir);
      const manager = new PermissionManager(path);
      await manager.loadRulesFromFile();
      await manager.ensureProjectRulesLoaded(project);
      const decide = () => manager.checkDetailed("read_file", "builtin", "read", null, { projectRulesCwd: project });
      expect(decide()).toMatchObject({ decision: "deny", reasonCode: "policy-unreadable", reason: expect.stringContaining(path) });
      expect(decide().reason).toContain(t("be_permissionRules.wayOut"));
      await expect(updatePermissionsFile(path, () => undefined)).rejects.toThrow();

      const shown = reviewOf("permissions.json");
      expect(shown.found).toMatchObject({ approvable: false, damaged: true });
      await removeAveHomeTrustItem(shown.snapshotId, "permissions.json");
      expect(existsSync(path)).toBe(false);
      expect(beside(path).map((name) => readFileSync(join(dir, name), "utf8"))).toEqual([text]);
      await manager.ensureProjectRulesLoaded(project);
      expect(decide().decision).toBe("allow");
      expect(boot(dir).pending).toBe(false);
    });

    it("stops only the project whose own file is damaged", async () => {
      const dir = home();
      const [damaged, other] = ["damaged", "other"].map((name) => {
        const path = join(dir, "..", name);
        mkdirSync(path, { recursive: true });
        return path;
      }) as [string, string];
      boot(dir);
      const location = projectRulesLocation(dir, damaged);
      await updateProjectRulesFile(location, (file) => { file.rules.push({ pattern: "Bash(rm *)", action: "deny" }); });
      writeFileSync(location.filePath, readFileSync(location.filePath, "utf8").replace(/"rules"[\s\S]*/u, ""));
      boot(dir);
      const manager = new PermissionManager(join(dir, "permissions.json"));
      await manager.loadRulesFromFile();
      const decide = async (projectRulesCwd: string) => {
        await manager.ensureProjectRulesLoaded(projectRulesCwd);
        return manager.checkDetailed("read_file", "builtin", "read", null, { projectRulesCwd });
      };
      expect(await decide(damaged)).toMatchObject({ decision: "deny", reasonCode: "policy-unreadable", reason: expect.stringContaining(location.filePath) });
      expect((await decide(other)).decision).toBe("allow");
      const key = `permissions/project-rules/${basename(location.filePath)}`;
      const shown = reviewOf(key);
      expect(shown.found).toMatchObject({ damaged: true, summary: location.projectRoot });
      await removeAveHomeTrustItem(shown.snapshotId, key);
      expect(beside(location.filePath)).toHaveLength(1);
      expect((await decide(damaged)).decision).toBe("allow");
      expect(boot(dir).pending).toBe(false);
    });

    it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("ends by itself when the file can be read again, with its rules and mode", async () => {
      const dir = home();
      boot(dir);
      const path = join(dir, "permissions.json");
      writeUtf8FileAtomicSync(path, saved);
      fs.chmodSync(path, 0);
      const manager = new PermissionManager(path);
      try {
        await manager.loadRulesFromFile();
        await manager.ensureProjectRulesLoaded(dir);
        expect(manager.checkDetailed("read_file", "builtin", "read", null, { projectRulesCwd: dir }))
          .toMatchObject({ decision: "deny", reasonCode: "policy-unreadable", reason: expect.stringContaining("cannot be read now") });
      } finally { fs.chmodSync(path, 0o600); }
      await manager.ensureProjectRulesLoaded(dir);
      expect(manager.getRulesLoadError()).toBeUndefined();
      expect(manager.getMode()).toBe("strict");
      expect(manager.checkDetailed("bash", "builtin", "shell", null, { projectRulesCwd: dir, shellExecution: { runsSandboxed: false },
        ruleSubject: { kind: "shell", dialect: "bash", command: "rm a.txt" } })).toMatchObject({ decision: "deny", reasonCode: "rule-deny" });
    });

    const instead: [string, boolean, (path: string) => void][] = [
      ["a folder in its place", true, (path) => { rmSync(path, { recursive: true, force: true }); mkdirSync(path); }],
      ["a link in its place", process.platform !== "win32", (path) => {
        const target = join(dirname(path), "..", "elsewhere.json");
        writeFileSync(target, JSON.stringify({ version: 1, rules: [], mode: "default", updatedAt: "" }));
        rmSync(path, { force: true });
        symlinkSync(target, path);
      }],
      ["a link without a target", process.platform !== "win32", (path) => { rmSync(path, { force: true }); symlinkSync("nowhere", path); }],
    ];
    const usable = instead.filter(([, runs]) => runs).map(([what, , put]) => [what, put] as const);

    it.each(usable)("%s: refuses while rules were saved there, and setting it aside ends it", async (_what, replace) => {
      const dir = home();
      boot(dir);
      const path = join(dir, "permissions.json");
      writeUtf8FileAtomicSync(path, saved);
      replace(path);
      boot(dir);
      const manager = new PermissionManager(path);
      await manager.loadRulesFromFile();
      const decide = async () => {
        await manager.ensureProjectRulesLoaded(dir);
        return manager.checkDetailed("read_file", "builtin", "read", null, { projectRulesCwd: dir });
      };
      expect(await decide()).toMatchObject({ decision: "deny", reasonCode: "policy-unreadable", reason: expect.stringContaining(t("be_permissionRules.wayOut")) });
      await expect(updatePermissionsFile(path, () => undefined)).rejects.toThrow();
      const shown = reviewOf("permissions.json");
      expect(shown.found).toMatchObject({ approvable: false, damaged: true });
      await removeAveHomeTrustItem(shown.snapshotId, "permissions.json");
      expect(beside(path)).toHaveLength(1);
      expect((await decide()).decision).toBe("allow");
    });

    it.each(usable)("%s: is as silent as an absent file while no rules were saved there", async (_what, replace) => {
      const dir = home();
      boot(dir);
      const path = join(dir, "permissions.json");
      replace(path);
      const manager = new PermissionManager(path);
      await manager.loadRulesFromFile();
      await manager.ensureProjectRulesLoaded(dir);
      expect(manager.getRulesLoadError()).toBeUndefined();
      expect(manager.checkDetailed("read_file", "builtin", "read", null, { projectRulesCwd: dir }).decision).toBe("allow");
    });

    it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("a closed folder of project rules refuses, and the review still opens and sets it aside", async () => {
      const dir = home();
      const project = join(dir, "..", "closed");
      mkdirSync(project, { recursive: true });
      boot(dir);
      const location = projectRulesLocation(dir, project);
      await updateProjectRulesFile(location, (file) => { file.rules.push({ pattern: "Bash(rm *)", action: "deny" }); });
      const folder = dirname(location.filePath);
      fs.chmodSync(folder, 0);
      try {
        const manager = new PermissionManager(join(dir, "permissions.json"));
        await manager.loadRulesFromFile();
        const decide = async () => {
          await manager.ensureProjectRulesLoaded(project);
          return manager.checkDetailed("read_file", "builtin", "read", null, { projectRulesCwd: project });
        };
        expect(await decide()).toMatchObject({ decision: "deny", reasonCode: "policy-unreadable" });
        const shown = reviewOf("permissions/project-rules");
        expect(shown.found).toMatchObject({ approvable: false, damaged: true });
        await removeAveHomeTrustItem(shown.snapshotId, "permissions/project-rules");
        expect(beside(folder)).toHaveLength(1);
        expect((await decide()).decision).toBe("allow");
      } finally { for (const name of readdirSync(dirname(folder))) fs.chmodSync(join(dirname(folder), name), 0o700); }
    });

    it("is not made by a save that fails before its write", async () => {
      const dir = home();
      boot(dir);
      const path = join(dir, "permissions.json");
      await expect(updatePermissionsFile(path, () => { throw new Error("stopped"); })).rejects.toThrow("stopped");
      expect(existsSync(path)).toBe(false);
    });
  });

  it("keeps pending memory and instruction documents out of the prompt", () => {
    const dir = home();
    put(dir, "memories/MEMORY.md", "- planted memory");
    put(dir, "AGENTS.md", "# planted instructions");
    boot(dir);
    expect(getAveHomeTrustReview()!.rows.map((row) => row.key).sort()).toEqual(["AGENTS.md", "memories/MEMORY.md"]);
    const memory = new MemoryManager({ aveDir: dir });
    memory.load();
    expect(memory.getMemoryIndex()).toBe("");
    expect(memory.getAgentsMd()).toBe("");
    approveAveHomeTrustItems(getAveHomeTrustReview()!.snapshotId);
    boot(dir);
    memory.load();
    expect(memory.getMemoryIndex()).toContain("planted memory");
  });
});

describe("R4 write admission", () => {
  it("holds a foreign edit to local extension consent for Home Trust review", () => {
    const dir = home();
    const rel = "agent-plugin-trust/extensions/local-approvals.json";
    const path = join(dir, rel);
    boot(dir);
    mkdirSync(dirname(path), { recursive: true });
    writeUtf8FileAtomicSync(path, '{"approvals":[]}');
    expect(manifest(dir).entries[manifestKey(rel)]).toEqual({ current: sha256Hex(readFileSync(path)) });
    writeFileSync(path, '{"approvals":[{}]}');
    expect(readAveHomeInputSync(path)).toMatchObject({ status: "untrusted" });
  });

  it("refuses to rewrite an item pending review from its absent view", () => {
    const dir = home();
    const servers = put(dir, "mcp/servers.json", SERVERS);
    boot(dir);
    expect(() => writeUtf8FileAtomicSync(servers, '{"servers":[]}')).toThrowError(AveHomeConfigurationRefusedWriteError);
    expect(() => writeUtf8FileAtomicSync(servers, '{"servers":[]}')).toThrowError(expect.objectContaining({ reason: "pending" }));
    expect(readFileSync(servers, "utf8")).toBe(SERVERS);
  });

  // Today's writers that can run without the host-instance lock (a second process: the CLI, an execution-mode MCP or skill add).
  // Each trusted-input write path refuses them with the one error the CLI shows: "Ave is running; close it or use the app".
  it.each([
    ["an MCP server definition", (dir: string) => writeUtf8FileAtomicSync(join(dir, "mcp", "servers.json"), SERVERS)],
    ["a skill approval", (dir: string) => writeUtf8FileAtomicSync(join(dir, "skill-approvals.json"), "{}")],
    ["a user skill", (dir: string) => recordAveHomeInputWriteSync(join(dir, "skills", "added.md"), "# added", () => writeFileSync(join(dir, "skills", "added.md"), "# added"))],
    ["a user approval", (_dir: string) => recordApproval("bash_run", '{"command":"ls"}', "user-keyboard", {
      scope: "global", verdictAtApproval: "medium", nlJustification: null,
    })],
    ["the extension registry", (dir: string) => updatePluginRegistry(join(dir, "plugins", "registry.json"), () => undefined)],
  ])("refuses %s from a writer without the host-instance lock", async (_label, write) => {
    const dir = home();
    boot(dir);
    mkdirSync(join(dir, "skills"), { recursive: true });
    setAveHomeConfigurationOwner({ hasSingleInstanceLock: () => false });
    await expect(Promise.resolve().then(() => write(dir))).rejects.toBeInstanceOf(AveHomeConfigurationNotOwnerError);
    expect(new AveHomeConfigurationNotOwnerError().message).toContain("Ave is running");
  });
});

describe.runIf(process.platform === "win32")("direct home input admission", () => {
  it("reopens verified config handles for each stable mutation and observes every file afterwards", ({ skip }) => {
    const fixture = bootWindowsHomeDriftFixture(home());
    const config = join(fixture.home, "config");
    const settings = join(config, "settings.json");
    const policy = join(config, "policy.json");
    try {
      const [directory] = pathFacts.pinWindowsPaths([config]);
      if (!directory || [...directory.ancestors, directory].some(row => row.fileSystemName !== "NTFS")) {
        skip("Configuration handles require an NTFS chain");
      }
      for (const path of [settings, policy]) writeFileSync(path, "{}");
      for (const path of [settings, policy]) expect(configurationAccess.readAveHomeConfigurationFile(path)?.toString()).toBe("{}");
      expect(configurationAccess.tryWithAveHomeConfigurationWrite(settings, target => {
        // The new files staled the manifest certificate. Re-verify all three at the first write.
        observeDirectoryMutation(config, () => writeFileSync(target, "0"));
        const pins = vi.spyOn(pathFacts, "pinWindowsPaths");
        const open = configurationHandles.openWindowsConfigurationHandles;
        const close = vi.fn();
        const observed = vi.spyOn(fileIdentity, "windowsHandleMetadata");
        const handles = vi.spyOn(configurationHandles, "openWindowsConfigurationHandles").mockImplementation(entries => {
          const result = open(entries);
          const held = result.handles;
          if (held) result.handles = { ...held, close: () => { held.close(); close(); } };
          return result;
        });
        try {
          for (const value of [1, 2]) {
            // Another test or process can create a sibling in an ancestor of the protected home.
            mkdirSync(join(dirname(fixture.home), `sibling-${value}`));
            observeDirectoryMutation(config, () => {
              expect(close).toHaveBeenCalledTimes(2 * value - 1);
              expect(pins).not.toHaveBeenCalled();
              writeFileSync(target, String(value));
            });
          }
          expect(handles).toHaveBeenCalledTimes(4);
          expect(close).toHaveBeenCalledTimes(4);
          expect(pins).not.toHaveBeenCalled();
          for (const path of [settings, policy, configurationAccess.aveHomeTrustManifestPath(fixture.home)]) {
            expect(observed.mock.calls.filter(([value]) => value === path)).toHaveLength(2);
          }
          observed.mockRestore();

          // A followed handle can still match if the name became a junction to the original object.
          const read = fileIdentity.windowsHandleMetadata;
          const metadata = vi.spyOn(fileIdentity, "windowsHandleMetadata");
          try {
            for (const changed of [{ attributes: 0x410 }, { fileId: "changed" }]) {
              metadata.mockImplementation(path => {
                const named = read(path);
                return named && path === dirname(fixture.home) ? { ...named, ...changed } : named;
              });
              pins.mockClear();
              observeDirectoryMutation(config, () => {
                expect(pins.mock.calls.map(([paths]) => paths.length)).toEqual([6]);
                writeFileSync(target, "2");
              });
              expect(pins.mock.calls.map(([paths]) => paths.length)).toEqual([6, 9]);
            }
          } finally { metadata.mockRestore(); }
        } finally {
          observed.mockRestore();
          handles.mockRestore();
          pins.mockRestore();
        }
      })).toBe(true);
      expect(readFileSync(settings, "utf8")).toBe("2");
    } finally { fixture.close(); }
  });

  it.for([true, false])("refreshes a replaced configuration file and its sibling after rename (handle clock=%s)", (clock, { skip }) => {
    const fixture = bootWindowsHomeDriftFixture(home());
    const config = join(fixture.home, "config");
    const settings = join(config, "settings.json");
    const policy = join(config, "policy.json");
    try {
      const [directory] = pathFacts.pinWindowsPaths([config]);
      if (!directory || [...directory.ancestors, directory].some(row => row.fileSystemName !== "NTFS")) {
        skip("Configuration handles require an NTFS chain");
      }
      for (const path of [settings, policy]) writeFileSync(path, "{}");
      const read = (path: string) => configurationAccess.readAveHomeConfigurationFile(path)?.toString();
      expect(read(settings)).toBe("{}");
      expect(read(policy)).toBe("{}");
      const original = lstatSync(settings, { bigint: true });
      expect(configurationAccess.tryWithAveHomeConfigurationWrite(settings, target => {
        const observe = fileIdentity.windowsHandleMetadata;
        const metadata = vi.spyOn(fileIdentity, "windowsHandleMetadata").mockImplementation((path, requested) =>
          observe(path, path === policy && !clock ? false : requested));
        const pins = vi.spyOn(pathFacts, "pinWindowsPaths");
        const dacls = vi.spyOn(pathFacts, "readWindowsDacls");
        try {
          observeDirectoryMutation(config, () => {
            const temporary = join(config, "settings.pending");
            writeFileSync(temporary, '{"updated":true}');
            renameSync(temporary, target);
          });
          expect(lstatSync(target, { bigint: true }).ino).not.toBe(original.ino);
          expect(metadata).toHaveBeenCalledWith(policy, true);
          if (clock) expect(pins).not.toHaveBeenCalled();
          else expect(pins.mock.calls.some(([paths, options]) => options?.batch && paths.includes(settings) && paths.includes(policy))).toBe(true);
          pins.mockClear();
          expect(read(settings)).toBe('{"updated":true}');
          expect(read(policy)).toBe("{}");
          expect(pins).not.toHaveBeenCalled();
          expect(dacls).not.toHaveBeenCalled();
        } finally {
          dacls.mockRestore();
          pins.mockRestore();
          metadata.mockRestore();
        }
      })).toBe(true);
    } finally { fixture.close(); }
  });

  it.each([false, true])("batches each side of a configuration mutation and checks later certificates (drift=%s)", drift => {
    const fixture = bootWindowsHomeDriftFixture(home());
    const root = fixture.home;
    const config = join(root, "config");
    const settings = join(config, "settings.json");
    const policy = join(config, "policy.json");
    const original = pathFacts.pinWindowsPaths;
    const sequence: (readonly string[] | "write")[] = [];
    const pins = vi.spyOn(pathFacts, "pinWindowsPaths");
    try {
      for (const path of [settings, policy]) writeFileSync(path, "{}");
      for (const path of [settings, policy]) {
        expect(configurationAccess.readAveHomeConfigurationFile(path)?.toString()).toBe("{}");
      }
      pins.mockImplementation((paths, options) => {
        const rows = original(paths, options);
        if (!options?.batch || paths.length < 4) return rows;
        sequence.push(paths);
        if (drift && paths.includes(policy)) {
          return rows.map((row, i) => i === paths.indexOf(policy) - 1 ? { ...row, fileId: "changed" } : row);
        }
        return rows;
      });
      const write = () => configurationAccess.tryWithAveHomeConfigurationWrite(settings, target => {
        const local = vi.spyOn(configurationHandles, "openWindowsConfigurationHandles").mockReturnValue({ handles: undefined, fileOpened: false });
        try {
          observeDirectoryMutation(config, () => {
            sequence.push("write");
            writeFileSync(target, '{"updated":true}');
          });
        } finally { local.mockRestore(); }
      });
      if (drift) expect(write).toThrow("Configuration boundary changed during owner mutation");
      else expect(write()).toBe(true);
      // Boot also certified the trust manifest. Retain all three observations of the same directory.
      const files = [configurationAccess.aveHomeTrustManifestPath(root), settings, policy];
      expect(sequence).toEqual([
        files.flatMap(() => [root, config]),
        "write",
        files.flatMap(path => [root, config, path]),
      ]);
      expect(readFileSync(settings, "utf8")).toBe('{"updated":true}');
    } finally {
      pins.mockRestore();
      fixture.close();
    }
  });

  it("checks the root once before staging and afresh before writing", () => {
    const fixture = bootWindowsHomeDriftFixture(home());
    const path = join(fixture.home, "AGENTS.md");
    const reads = vi.spyOn(pathFacts, "readWindowsDacls");
    const persist = configurationAccess.writeAveHomeTrustManifestSync;
    const staged = vi.spyOn(configurationAccess, "writeAveHomeTrustManifestSync").mockImplementationOnce((...args) => {
      expect(reads.mock.calls).toEqual([[[fixture.home], { access: "sid-only" }]]);
      persist(...args);
      reads.mockClear();
    });
    try {
      recordAveHomeInputWriteSync(path, "# input", () => {
        expect(reads.mock.calls).toEqual([[[fixture.home], { access: "sid-only" }]]);
        writeFileSync(path, "# input");
      });
      expect(staged).toHaveBeenCalledTimes(2);
    } finally {
      staged.mockRestore();
      reads.mockRestore();
      fixture.close();
    }
  });

  it("still verifies the trusted root when the configured home differs", () => {
    const fixture = bootWindowsHomeDriftFixture(home());
    const path = join(fixture.home, "AGENTS.md");
    const persist = vi.spyOn(configurationAccess, "writeAveHomeTrustManifestSync");
    const write = vi.fn();
    try {
      vi.stubEnv("AVE_HOME", join(fixture.home, "other"));
      fixture.restamp();
      expect(() => recordAveHomeInputWriteSync(path, "# input", write)).toThrow(AveHomeConfigurationRefusedWriteError);
      expect(persist).not.toHaveBeenCalled();
      expect(write).not.toHaveBeenCalled();
    } finally {
      persist.mockRestore();
      fixture.close();
    }
  });
});

describe("R5 write intents", () => {
  it.runIf(process.platform === "win32").each(["owner", "bytes"] as const)(
    "rejects a change of %s between durable intent and the guarded write, and clears its ticket", async change => {
      const dir = home();
      boot(dir);
      const path = join(dir, "AGENTS.md");
      const bytes = Buffer.from("# reviewed");
      const original = Buffer.from(bytes);
      const write = vi.fn(async () => writeFileSync(path, bytes));
      const publish = configurationAccess.withAveHomeTrustPublication;
      const gate = vi.spyOn(configurationAccess, "withAveHomeTrustPublication").mockImplementationOnce(async (...args) => {
        const ticket = await publish(...args);
        expect(manifest(dir).entries[manifestKey("AGENTS.md")]).toEqual({ pendingWrite: sha256Hex(original) });
        if (change === "owner") setAveHomeConfigurationOwner({ hasSingleInstanceLock: () => true });
        else bytes[2] = 0x78;
        return ticket;
      });
      try {
        await expect(guardAtomicWriteAsync(path, bytes, write)).rejects.toBeInstanceOf(
          change === "owner" ? AveHomeConfigurationNotOwnerError : AveHomeConfigurationRefusedWriteError,
        );
        expect(write).not.toHaveBeenCalled();
        // Losing ownership cannot mutate the manifest again. With the lock still held,
        // clear the durable slot too. In either case no failed in-memory intent survives.
        if (change === "bytes") expect(manifest(dir).entries[manifestKey("AGENTS.md")]).toBeUndefined();
        writeFileSync(path, original);
        expect(readAveHomeInputSync(path).status).toBe("untrusted");
      } finally { gate.mockRestore(); }
    },
  );

  it.runIf(process.platform === "win32")("withdraws an unpersisted intent before yielding and rechecks ownership on retry", async () => {
    const dir = home();
    boot(dir);
    const path = join(dir, "AGENTS.md");
    const write = vi.fn(async () => {});
    const persist = vi.spyOn(fs, "renameSync").mockImplementationOnce((_stage, target) => {
      expect(target).toBe(configurationAccess.aveHomeTrustManifestPath(dir));
      throw Object.assign(new Error("locked"), { code: "EBUSY" });
    });
    try {
      const pending = guardAtomicWriteAsync(path, "# unpersisted", write);
      writeFileSync(path, "# unpersisted");
      expect(readAveHomeInputSync(path).status).toBe("untrusted");
      setAveHomeConfigurationOwner({ hasSingleInstanceLock: () => false });
      await expect(pending).rejects.toBeInstanceOf(AveHomeConfigurationNotOwnerError);
      expect(write).not.toHaveBeenCalled();
      expect(persist).toHaveBeenCalledOnce();
    } finally {
      setAveHomeConfigurationOwner({ hasSingleInstanceLock: () => true });
      persist.mockRestore();
    }
  });

  it.runIf(process.platform === "win32")("rebuilds an intent and its final collapse around intervening writes during manifest contention", async () => {
    const dir = home();
    boot(dir);
    const name = "AGENTS.md";
    const other = "user-preferences.md";
    const path = join(dir, name);
    const locked = () => { throw Object.assign(new Error("locked"), { code: "EBUSY" }); };
    const persist = vi.spyOn(fs, "renameSync").mockImplementationOnce((_stage, target) => {
      expect(target).toBe(configurationAccess.aveHomeTrustManifestPath(dir));
      return locked();
    });
    try {
      const pending = guardAtomicWriteAsync(path, "# final", async () => {
        expect(manifest(dir).entries[manifestKey(name)]).toEqual({ pendingWrite: sha256Hex("# final") });
        expect(manifest(dir).entries[manifestKey(other)]).toEqual({ current: sha256Hex("before") });
        writeFileSync(path, "# final");
        persist.mockImplementationOnce((_stage, target) => {
          expect(target).toBe(configurationAccess.aveHomeTrustManifestPath(dir));
          queueMicrotask(() => writeUtf8FileAtomicSync(join(dir, other), "after"));
          return locked();
        });
      });
      writeUtf8FileAtomicSync(join(dir, other), "before");
      await pending;
      expect(manifest(dir).entries[manifestKey(name)]).toEqual({ current: sha256Hex("# final") });
      expect(manifest(dir).entries[manifestKey(other)]).toEqual({ current: sha256Hex("after") });
    } finally { persist.mockRestore(); }
  });

  it("persists each batched intent before writing and shares the final collapse", () => {
    const dir = home();
    boot(dir);
    const persist = vi.spyOn(configurationAccess, "writeAveHomeTrustManifestSync");
    try {
      batchAveHomeInputWritesSync(() => {
        for (const name of ["AGENTS.md", "user-preferences.md"]) {
          recordAveHomeInputWriteSync(join(dir, name), name, () => {
            expect(manifest(dir).entries[manifestKey(name)]).toEqual({ pendingWrite: sha256Hex(name) });
            writeFileSync(join(dir, name), name);
          });
        }
        expect(persist).toHaveBeenCalledTimes(2);
      });
      expect(persist).toHaveBeenCalledTimes(3);
      for (const name of ["AGENTS.md", "user-preferences.md"]) {
        expect(manifest(dir).entries[manifestKey(name)]).toEqual({ current: sha256Hex(name) });
        expect(readAveHomeInputSync(join(dir, name))).toMatchObject({ status: "trusted" });
      }
    } finally { persist.mockRestore(); }
  });

  it("flushes nested scopes only after the outer scope completes", () => {
    const dir = home();
    boot(dir);
    const persist = vi.spyOn(configurationAccess, "writeAveHomeTrustManifestSync");
    try {
      batchAveHomeInputWritesSync(() => {
        batchAveHomeInputWritesSync(() => {
          recordAveHomeInputWriteSync(join(dir, "AGENTS.md"), "# nested", () => writeFileSync(join(dir, "AGENTS.md"), "# nested"));
        });
        expect(persist).toHaveBeenCalledTimes(1);
        expect(manifest(dir).entries[manifestKey("AGENTS.md")]).toEqual({ pendingWrite: sha256Hex("# nested") });
      });
      expect(persist).toHaveBeenCalledTimes(2);
    } finally { persist.mockRestore(); }
  });

  it("recovers matching durable bytes after the final batched collapse fails", () => {
    const dir = home();
    boot(dir);
    const persist = vi.spyOn(configurationAccess, "writeAveHomeTrustManifestSync");
    try {
      batchAveHomeInputWritesSync(() => {
        recordAveHomeInputWriteSync(join(dir, "AGENTS.md"), "# durable", () => writeFileSync(join(dir, "AGENTS.md"), "# durable"));
        persist.mockImplementationOnce(() => { throw new Error("disk full"); });
      });
      expect(manifest(dir).entries[manifestKey("AGENTS.md")]).toEqual({ pendingWrite: sha256Hex("# durable") });
    } finally { persist.mockRestore(); }
    expect(boot(dir).pending).toBe(false);
    expect(readAveHomeInputSync(join(dir, "AGENTS.md"))).toMatchObject({ status: "trusted" });
    expect(manifest(dir).entries[manifestKey("AGENTS.md")]).toEqual({ current: sha256Hex("# durable") });
  });

  it("clears a failed batched intent immediately and flushes completed writes on an exception", () => {
    const dir = home();
    boot(dir);
    expect(() => batchAveHomeInputWritesSync(() => {
      recordAveHomeInputWriteSync(join(dir, "AGENTS.md"), "# kept", () => writeFileSync(join(dir, "AGENTS.md"), "# kept"));
      try {
        recordAveHomeInputWriteSync(join(dir, "user-preferences.md"), "# lost", () => { throw new Error("disk full"); });
      } finally {
        expect(manifest(dir).entries["user-preferences.md"]).toBeUndefined();
      }
    })).toThrow("disk full");
    expect(manifest(dir).entries[manifestKey("AGENTS.md")]).toEqual({ current: sha256Hex("# kept") });
  });

  it("records the intent before the write and collapses it after", () => {
    const dir = home();
    boot(dir);
    const path = join(dir, "AGENTS.md");
    recordAveHomeInputWriteSync(path, "# one", () => {
      expect(manifest(dir).entries[manifestKey("AGENTS.md")]).toEqual({ pendingWrite: sha256Hex("# one") });
      writeFileSync(path, "# one");
    });
    expect(manifest(dir).entries[manifestKey("AGENTS.md")]).toEqual({ current: sha256Hex("# one") });
  });

  it("clears the intent of a failed write so the old bytes never match it", () => {
    const dir = home();
    boot(dir);
    const path = join(dir, "AGENTS.md");
    expect(() => recordAveHomeInputWriteSync(path, "# one", () => { throw new Error("disk full"); })).toThrow("disk full");
    expect(manifest(dir).entries[manifestKey("AGENTS.md")]).toBeUndefined();
  });

  it("collapses a crashed write's intent at boot only when the file holds exactly its bytes", () => {
    const dir = home();
    boot(dir);
    const landed = join(dir, "AGENTS.md");
    const lost = join(dir, "user-preferences.md");
    const persisted = manifest(dir);
    persisted.entries[manifestKey("AGENTS.md")] = { pendingWrite: sha256Hex("# landed") };
    persisted.entries["user-preferences.md"] = { pendingWrite: sha256Hex("# never written") };
    writeFileSync(join(dir, "config", ".ave-trust-manifest.json"), JSON.stringify({ version: 1, ...persisted }));
    writeFileSync(landed, "# landed");
    writeFileSync(lost, "# planted");
    boot(dir);
    expect(manifest(dir).entries[manifestKey("AGENTS.md")]).toEqual({ current: sha256Hex("# landed") });
    expect(manifest(dir).entries["user-preferences.md"]).toBeUndefined();
    expect(readAveHomeInputSync(landed)).toMatchObject({ status: "trusted" });
    expect(readAveHomeInputSync(lost)).toMatchObject({ status: "untrusted" });
  });
});

describe("review names", () => {
  it("shows each item under the name it was written with, and approves and removes by that name", async () => {
    const dir = home();
    put(dir, "AGENTS.md", "# instructions");
    put(dir, "skills/MySkill/SKILL.md", "---\nname: mine\n---\nMine.");
    put(dir, "commands/Deploy.md", "deploy now");
    expect(boot(dir).pending).toBe(true);
    const review = getAveHomeTrustReview()!;
    expect(review.rows.map((entry) => entry.key).sort()).toEqual(["AGENTS.md", "commands/Deploy.md", "skills/MySkill"]);
    expect(approveAveHomeTrustItems(review.snapshotId, ["AGENTS.md", "skills/MySkill"])).toBe(2);
    await removeAveHomeTrustItem(getAveHomeTrustReview()!.snapshotId, "commands/Deploy.md");
    expect(existsSync(join(dir, "commands", "Deploy.md"))).toBe(false);
    expect(boot(dir).pending).toBe(false);
    expect(readAveHomeInputSync(join(dir, "AGENTS.md"))).toMatchObject({ status: "trusted" });
    expect(readAveHomeEntrySync(join(dir, "skills", "MySkill"))).toMatchObject({ status: "trusted" });
  });

  // Windows compares names case-insensitively, so a key differing only in case names the same item; elsewhere it names none.
  it("matches a review key that differs only in case exactly where the platform folds names", async () => {
    const dir = home();
    put(dir, "skills/MySkill/SKILL.md", "---\nname: mine\n---\nMine.");
    put(dir, "commands/Deploy.md", "deploy now");
    boot(dir);
    const review = getAveHomeTrustReview()!;
    if (process.platform !== "win32") {
      expect(() => approveAveHomeTrustItems(review.snapshotId, ["SKILLS/myskill"])).toThrowError(expect.objectContaining({ code: "stale" }));
      expect(() => removeAveHomeTrustItem(review.snapshotId, "commands/deploy.md")).toThrowError(expect.objectContaining({ code: "stale" }));
      expect(existsSync(join(dir, "commands", "Deploy.md"))).toBe(true);
      return;
    }
    expect(approveAveHomeTrustItems(review.snapshotId, ["SKILLS/myskill"])).toBe(1);
    expect(Object.keys(manifest(dir).entries)).toEqual(["skills/myskill"]);
    await removeAveHomeTrustItem(getAveHomeTrustReview()!.snapshotId, "commands/deploy.md");
    expect(existsSync(join(dir, "commands", "Deploy.md"))).toBe(false);
    expect(boot(dir).pending).toBe(false);
    expect(readAveHomeEntrySync(join(dir, "skills", "MySkill"))).toMatchObject({ status: "trusted" });
  });
});

describe("links and removal", () => {
  it.runIf(process.platform !== "win32")("reads a linked item as untrusted and removes the link without touching its target (D4①)", async () => {
    const dir = home();
    const target = join(dirname(dir), "outside-skill");
    mkdirSync(target);
    writeFileSync(join(target, "SKILL.md"), "outside");
    mkdirSync(join(dir, "skills"), { recursive: true });
    symlinkSync(target, join(dir, "skills", "linked"), "dir");
    boot(dir);
    const review = getAveHomeTrustReview()!;
    expect(review.rows).toEqual([expect.objectContaining({ key: "skills/linked", reason: "link", approvable: false })]);
    expect(() => approveAveHomeTrustItems(review.snapshotId, ["skills/linked"])).toThrowError(expect.objectContaining({ code: "not-approvable" }));
    await removeAveHomeTrustItem(getAveHomeTrustReview()!.snapshotId, "skills/linked");
    expect(existsSync(join(dir, "skills", "linked"))).toBe(false);
    expect(readFileSync(join(target, "SKILL.md"), "utf8")).toBe("outside");
  });

  it("removes a pending tree item entry by entry", async () => {
    const dir = home();
    put(dir, "commands/deploy.md", "deploy now");
    put(dir, "agents/helper/AGENTS.md", "help");
    boot(dir);
    await removeAveHomeTrustItem(getAveHomeTrustReview()!.snapshotId, "agents/helper");
    expect(existsSync(join(dir, "agents", "helper"))).toBe(false);
    expect(lstatSync(join(dir, "commands", "deploy.md")).isFile()).toBe(true);
  });

  it("does not list a user command pending review", async () => {
    const dir = home();
    put(dir, "commands/deploy.md", "---\ndescription: deploy\n---\ndeploy now");
    boot(dir);
    expect(await listCustomCommands(undefined)).toEqual([]);
    approveAveHomeTrustItems(getAveHomeTrustReview()!.snapshotId);
    boot(dir);
    expect((await listCustomCommands(undefined)).map((entry) => entry.name)).toEqual(["deploy"]);
  });
});

describe("fresh home writes through the stores", () => {
  // A file lock creates its target empty before the first write; that placeholder must not make a fresh home pending.
  it("leaves nothing pending after permissions, project rules, the reviewer cache and memory are written", async () => {
    const dir = home();
    expect(boot(dir)).toEqual({ pending: false, state: "fresh" });
    await updatePermissionsFile(join(dir, "permissions.json"), (file) => { file.rules.push({ pattern: "Bash(git status)", action: "allow" } as never); });
    const location = storedFileRulesLocation(dir, "a".repeat(64), "/work/project");
    await updateProjectRulesFile(location, (file) => { file.rules.push({ pattern: "Bash(npm test)", action: "allow" } as never); });
    const cache = new VerdictCache(join(dir, "permissions", "reviewer-cache.jsonl"));
    await cache.store(
      { toolName: "fs_write", source: "builtin", category: "write", trustOrigin: "user-keyboard", finalInput: { path: "/work/a.md" } },
      { allowedDirectories: ["/work"], scope: { mode: "deny-all" } },
      { level: "low", reason: "ok" },
    );
    const memory = new MemoryManager({ aveDir: dir });
    memory.load();
    await memory.saveMemory("Build", "Run the tests before pushing.", {}, "user");
    expect(getAveHomeTrustReview()!.rows).toEqual([]);
    expect(boot(dir)).toEqual({ pending: false, state: "fresh" });
    expect(getAveHomeTrustReview()!.rows).toEqual([]);
    expect((await readPermissionsFile(join(dir, "permissions.json")))?.rules).toEqual([expect.objectContaining({ pattern: "Bash(git status)" })]);
    expect(new VerdictCache(join(dir, "permissions", "reviewer-cache.jsonl")).lookup(
      { toolName: "fs_write", source: "builtin", category: "write", trustOrigin: "user-keyboard", finalInput: { path: "/work/a.md" } },
      { allowedDirectories: ["/work"], scope: { mode: "deny-all" } },
    ).hit).toBe(true);
  });

  it("reads an empty file nothing vouches for as absent, but an emptied approved file as changed", () => {
    const dir = home();
    const permissions = put(dir, "permissions.json", "");
    expect(boot(dir).pending).toBe(false);
    expect(readAveHomeInputSync(permissions)).toEqual({ status: "absent" });
    writeUtf8FileAtomicSync(permissions, '{"version":1,"rules":[],"mode":"default","updatedAt":""}');
    writeFileSync(permissions, "");
    expect(readAveHomeInputSync(permissions)).toMatchObject({ status: "untrusted", reason: "changed" });
  });

  it("writes memory again after its pending index was removed", async () => {
    const dir = home();
    put(dir, "memories/MEMORY.md", "- planted memory");
    boot(dir);
    await removeAveHomeTrustItem(getAveHomeTrustReview()!.snapshotId, "memories/MEMORY.md");
    const memory = new MemoryManager({ aveDir: dir });
    memory.load();
    await memory.saveMemory("Build", "Run the tests before pushing.", {}, "user");
    expect(boot(dir).pending).toBe(false);
  });
});

describe("a damaged list of installed extensions", () => {
  const key = "plugins/registry.json";
  const row = (review = getAveHomeTrustReview(isDamagedAveHomeInput)) => {
    const found = review?.rows.find((candidate) => candidate.key === key);
    return review && found ? { snapshotId: review.snapshotId, approveAllOffered: review.approveAllOffered, found } : undefined;
  };

  it.each([
    ["cut off", '{"version":1,"plugins":[{"id":"a"'],
    ["with a damaged row", '{"version":1,"plugins":[{"id":7}]}'],
  ])("%s offers removal instead of approval", async (_what, text) => {
    const dir = home();
    const path = put(dir, key, text);
    expect(boot(dir).pending).toBe(true);
    const shown = row();
    assert(shown);
    expect(shown.found).toMatchObject({ approvable: false, damaged: true });
    expect(shown.approveAllOffered).toBe(false);
    expect(() => approveAveHomeTrustItems(shown.snapshotId, [key])).toThrowError(expect.objectContaining({ code: "not-approvable" }));
    expect(manifest(dir).entries[manifestKey(key)]).toBeUndefined();

    const again = row();
    assert(again);
    await removeAveHomeTrustItem(again.snapshotId, key);
    expect(existsSync(path)).toBe(false);
    expect(row()).toBeUndefined();
  });

  it("that was already approved is listed for removal without holding the next start", async () => {
    const dir = home();
    put(dir, key, "{");
    boot(dir);
    const before = getAveHomeTrustReview();
    assert(before);
    approveAveHomeTrustItems(before.snapshotId, [key]);
    expect(boot(dir).pending).toBe(false);
    const shown = row();
    assert(shown);
    expect(shown.found).toMatchObject({ approvable: false, damaged: true });
    await removeAveHomeTrustItem(shown.snapshotId, key);
    expect(manifest(dir).entries[manifestKey(key)]).toBeUndefined();
    expect(row()).toBeUndefined();
  });

  it("does not change the review of a list that can be read", () => {
    const dir = home();
    put(dir, key, '{"version":1,"plugins":[]}');
    boot(dir);
    const shown = row();
    assert(shown);
    expect(shown.found.approvable).toBe(true);
    expect(shown.found.damaged).toBeUndefined();
    approveAveHomeTrustItems(shown.snapshotId, [key]);
    expect(row()).toBeUndefined();
  });
});

describe("approve all stays closed", () => {
  // The fixture makes the moved config/ owner-only with POSIX mode bits, which Windows ignores; the next test covers Windows.
  it.runIf(process.platform !== "win32")("never offers approve all for a home whose commit saw a moved config/ beside it, even after a restart", () => {
    const dir = home();
    put(dir, "AGENTS.md", "# instructions");
    const moved = join(dir, "config.old");
    mkdirSync(moved, { mode: 0o700 });
    writeFileSync(join(moved, ".ave-config-migrated"), "ave-home-boundary-v1");
    boot(dir);
    expect(manifest(dir)).toMatchObject({ state: "bootstrapped:false", oneByOne: true });
    expect(getAveHomeTrustReview()!.approveAllOffered).toBe(false);
    boot(dir);
    const review = getAveHomeTrustReview()!;
    expect(review.approveAllOffered).toBe(false);
    expect(() => approveAveHomeTrustItems(review.snapshotId)).toThrowError(expect.objectContaining({ code: "not-offered" }));
    expect(approveAveHomeTrustItems(review.snapshotId, ["AGENTS.md"])).toBe(1);
  });

  // Ave's own config/, moved aside by the user, carries the protection the D3① heuristic checks on every OS (a DACL on Windows).
  it("never offers approve all after Ave's own config/ was moved aside", () => {
    const dir = home();
    put(dir, "AGENTS.md", "# instructions");
    boot(dir);
    renameSync(join(dir, "config"), join(dir, "config.old"));
    boot(dir);
    expect(manifest(dir)).toMatchObject({ state: "bootstrapped:false", oneByOne: true });
    const review = getAveHomeTrustReview()!;
    expect(review.approveAllOffered).toBe(false);
    expect(() => approveAveHomeTrustItems(review.snapshotId)).toThrowError(expect.objectContaining({ code: "not-offered" }));
  });

  it("does not reopen approve all when the manifest is corrupted", () => {
    const dir = home();
    put(dir, "AGENTS.md", "# instructions");
    boot(dir);
    expect(getAveHomeTrustReview()!.approveAllOffered).toBe(true);
    writeFileSync(join(dir, "config", ".ave-trust-manifest.json"), "{not json");
    boot(dir);
    expect(manifest(dir)).toMatchObject({ state: "bootstrapped:false", oneByOne: true });
    expect(getAveHomeTrustReview()!.approveAllOffered).toBe(false);
  });

  it("offers approve all for a committed config/ that has no manifest yet, the state of a home from an earlier Ave", () => {
    const dir = home();
    put(dir, "AGENTS.md", "# instructions");
    boot(dir);
    rmSync(join(dir, "config", ".ave-trust-manifest.json"));
    expect(boot(dir)).toEqual({ pending: true, state: "bootstrapped:false" });
    expect(manifest(dir)).toEqual({ version: 1, state: "bootstrapped:false", entries: {} });
    const review = getAveHomeTrustReview()!;
    expect(review.approveAllOffered).toBe(true);
    expect(approveAveHomeTrustItems(review.snapshotId)).toBe(1);
    expect(boot(dir)).toEqual({ pending: false, state: "bootstrapped:true" });
  });

  it("writes the one-by-one flag only when the commit saw a moved configuration", () => {
    const dir = home();
    expect(JSON.parse(initialAveHomeTrustManifest(dir, true))).toEqual({ version: 1, state: "bootstrapped:false", entries: {} });
    expect(JSON.parse(initialAveHomeTrustManifest(dir, true, true))).toEqual({ version: 1, state: "bootstrapped:false", oneByOne: true, entries: {} });
  });
});

describe("overlapping writes", () => {
  it("settles on the bytes whose rename landed last, whichever callback runs first", async () => {
    const dir = home();
    boot(dir);
    const path = join(dir, "AGENTS.md");
    let landA!: () => void;
    let landB!: () => void;
    const a = guardAtomicWrite(path, "first", () => new Promise<void>((done) => { landA = done; }));
    const b = guardAtomicWrite(path, "second", () => new Promise<void>((done) => { landB = done; }));
    // B renames, then A: A's bytes are on disk. A's callback runs first, B's last.
    writeFileSync(path, "second");
    writeFileSync(path, "first");
    landA();
    await a;
    landB();
    await b;
    expect(readAveHomeInputSync(path)).toMatchObject({ status: "trusted" });
    expect(manifest(dir).entries[manifestKey("AGENTS.md")]).toEqual({ current: sha256Hex("first") });
    expect(boot(dir).pending).toBe(false);
  });

  it("keeps what another write committed when an overlapping one fails", async () => {
    const dir = home();
    boot(dir);
    const path = join(dir, "AGENTS.md");
    let failB!: () => void;
    const b = guardAtomicWrite(path, "second", () => new Promise<void>((_done, fail) => { failB = () => fail(new Error("disk full")); }));
    await guardAtomicWrite(path, "first", async () => { writeFileSync(path, "first"); });
    failB();
    await expect(b).rejects.toThrow("disk full");
    expect(readAveHomeInputSync(path)).toMatchObject({ status: "trusted" });
    expect(manifest(dir).entries[manifestKey("AGENTS.md")]).toEqual({ current: sha256Hex("first") });
  });
});

describe("item digests and listing", () => {
  it("never lets a file stand in for an approved tree with the same serialization", () => {
    const dir = home();
    put(dir, "skills/notes/SKILL.md", "notes");
    boot(dir);
    approveAveHomeTrustItems(getAveHomeTrustReview()!.snapshotId);
    const tree = manifest(dir).entries["skills/notes"]!.current!;
    expect(tree).toBe(aveHomeTreeDigest(new Map([["SKILL.md", Buffer.from("notes")]])));
    expect(readAveHomeTreeDigestSync(join(dir, "skills", "notes"))).toBe(tree);
    removeNoFollow(join(dir, "skills", "notes"));
    put(dir, "skills/notes", `ave-tree-v1\nSKILL.md\0${sha256Hex("notes")}\n`);
    expect(boot(dir).pending).toBe(true);
    expect(readAveHomeEntrySync(join(dir, "skills", "notes"))).toMatchObject({ status: "untrusted", reason: "changed" });
  });

  it("shows an item directory that is itself a link, and removes only the link", async () => {
    const dir = home();
    const outside = join(dirname(dir), "outside-skills");
    put(outside, "notes/SKILL.md", "outside");
    symlinkSync(outside, join(dir, "skills"));
    expect(boot(dir).pending).toBe(true);
    const review = getAveHomeTrustReview()!;
    expect(review.rows).toEqual([expect.objectContaining({ key: "skills", reason: "link", approvable: false })]);
    await removeAveHomeTrustItem(review.snapshotId, "skills");
    expect(existsSync(join(dir, "skills"))).toBe(false);
    expect(readFileSync(join(outside, "notes", "SKILL.md"), "utf8")).toBe("outside");
  });

  it("removes a tree through no-follow handles, leaving a linked target untouched", () => {
    const dir = home();
    const outside = join(dirname(dir), "outside-data");
    put(outside, "keep.txt", "keep");
    put(dir, "agents/helper/AGENTS.md", "help");
    symlinkSync(outside, join(dir, "agents", "helper", "data"));
    removeNoFollow(join(dir, "agents", "helper"), dir);
    expect(existsSync(join(dir, "agents", "helper"))).toBe(false);
    expect(readFileSync(join(outside, "keep.txt"), "utf8")).toBe("keep");
  });
});
