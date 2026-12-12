import * as appVersion from "../app-version.js";
import * as authority from "../ave-home-authority.js";
import { approveHomeTrustAndRefreshAgents, seedAveHomeDocs } from "../../main/seed-ave-home-docs.js";
import { configureHostResources } from "../../main/host-resources.js";
import { unknownToolEffects } from "../../__tests__/support/tool-effect-resolver.js";
// Home content trust (slice 3): the manifest, the load gate, R4 write admission, R5 intents and the review actions.
import { useConfigurationOwner } from "../../__tests__/support/configuration-owner.js";
import * as fs from "node:fs";

vi.mock("node:fs", async (original) => ({ ...await original<typeof import("node:fs")>() }));

useConfigurationOwner();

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

import { execFileSync, spawn } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { afterEach, assert, describe, expect, it, vi } from "vitest";
import { useTempPaths } from "../../__tests__/test-helpers.js";
import { setFixtureOwner } from "../../__tests__/support/fixture-owner.js";
import { writeUtf8FileAtomicSync } from "../../lib/atomic-file.js";
import { sha256Hex } from "../../lib/hex-digest-equal.js";
import { _resetAveHomePrivacyForTest, _resumeWindowsHomeBoundaryRunsForTest, _setWindowsHomeRepairBudgetForTest, _setWindowsHomeScanTimeoutForTest, AveHomeConfigurationRefusedWriteError, ensureAveHomePrivate, parseStaleHomeInheritance, setAveHomeConfigurationRefusedAtBoot } from "../ave-home.js";
import * as configurationAccess from "../ave-home-configuration-access.js";
import { AveHomeConfigurationNotOwnerError, setAveHomeConfigurationOwner } from "../ave-home-configuration-access.js";
import { migrateAveHomeConfiguration } from "../ave-home-configuration.js";
import {
  _resetAveHomeTrustForTest,
  AVE_HOME_INHERITANCE_KEY,
  AVE_HOME_INPUT_MAX_BYTES,
  approveAveHomeTrustItems,
  batchAveHomeInputWritesSync,
  aveHomeTreeDigest,
  classifyWindowsHomeEvidence,
  deliverAgentsMdPendingNotice,
  initialAveHomeTrustManifest,
  readAveHomeTreeDigestSync,
  removeNoFollow,
  evaluateAveHomeTrustAtBoot,
  finishAveHomeInheritanceScan,
  getAveHomeTrustReview,
  isAveHomeTrustPendingAtBoot,
  readAveHomeEntrySync,
  readAveHomeInputSync,
  recordAveHomeInputWriteSync,
  removeAveHomeTrustItem,
  repairAveHomeTrustItemAccess,
  setAveHomeTrustReviewChangeListener,
  summarizeAveHomeInput,
} from "../ave-home-trust.js";
import * as aveHome from "../ave-home.js";
import { readApprovals, recordApproval } from "../../permissions/user-approval-store.js";
import { readPluginRegistry, updatePluginRegistry } from "../../plugins/registry.js";
import { readPermissionsFile } from "../../permissions/permissions-store.js";
import { DEFAULT_EXECUTION_MODE } from "../permission-mode.js";
import { MemoryManager } from "../../memory/memory-manager.js";
import { listCustomCommands } from "../../core/custom-commands.js";
import { guardAtomicWrite } from "../../lib/atomic-file.js";
import { updatePermissionsFile } from "../../permissions/permissions-store.js";
import { storedFileRulesLocation, updateProjectRulesFile } from "../../permissions/rules/project-rule-files.js";
import { VerdictCache } from "../../permissions/reviewer/verdict-cache.js";
import { readWindowsDacls, type WindowsDaclFacts } from "../windows-path-facts.js";
import { win32SystemBinary } from "../windows-system-path.js";
import { windowsPowerShellEnv } from "../windows-powershell-env.js";
import type { WorkflowRunRecord } from "../workflow-template-types.js";
import { setProcessPlatform } from "../../__tests__/support/process-platform.js";

const paths = useTempPaths("ave-home-trust-", ".ave");

afterEach(() => {
  _resetAveHomeTrustForTest();
  _resetAveHomePrivacyForTest();
  setAveHomeConfigurationOwner({ hasSingleInstanceLock: () => true });
  vi.unstubAllEnvs();
});

const SERVERS = JSON.stringify({ servers: [{ name: "files", command: "/opt/tools/mcp-files --token secret-arg", env: { TOKEN: "env-secret" } }] });

/** A home after its protection check, before boot commits configuration. */
function home(): string {
  const dir = paths();
  setFixtureOwner(dirname(dir));
  expect(ensureAveHomePrivate(dir).enforcement).not.toBe("none");
  vi.stubEnv("AVE_HOME", dir);
  return dir;
}

function put(dir: string, rel: string, bytes: string): string {
  const path = join(dir, ...rel.split("/"));
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bytes);
  return path;
}

/** One boot: commit configuration, then evaluate the manifest. A later call is a restart of the same home. */
function boot(dir: string): ReturnType<typeof evaluateAveHomeTrustAtBoot> {
  _resetAveHomeTrustForTest();
  _resetAveHomePrivacyForTest();
  const privacy = ensureAveHomePrivate(dir);
  migrateAveHomeConfiguration(dir, privacy);
  return evaluateAveHomeTrustAtBoot(dir, privacy.enforcement === "win32-dacl" ? privacy.staleScan : undefined);
}

/** One boot whose stale-inheritance scan reported `scan` instead of what the real scan found. */
function bootWithScan(dir: string, scan: Parameters<typeof evaluateAveHomeTrustAtBoot>[1]): ReturnType<typeof evaluateAveHomeTrustAtBoot> {
  _resetAveHomeTrustForTest();
  _resetAveHomePrivacyForTest();
  migrateAveHomeConfiguration(dir, ensureAveHomePrivate(dir));
  return evaluateAveHomeTrustAtBoot(dir, scan);
}

/** The manifest keys a name the way the platform compares names: case-folded on Windows, as written elsewhere. */
function manifestKey(rel: string): string {
  return process.platform === "win32" ? rel.toLowerCase() : rel;
}

function manifest(dir: string): { state: string; entries: Record<string, { current?: string; pendingWrite?: string }> } {
  return JSON.parse(readFileSync(join(dir, "config", ".ave-trust-manifest.json"), "utf8"));
}

describe("home content trust manifest", () => {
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

  it("issues one refresh notice across restarts while an external edit remains pending", async () => {
    const dir = home();
    const path = put(dir, "AGENTS.md", "External instructions");
    configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });

    expect(boot(dir).pending).toBe(true);
    expect(await seedAveHomeDocs()).toMatchObject({ agentsRefreshStatus: "pending-review" });
    const deliver = vi.fn(() => true);
    expect(deliverAgentsMdPendingNotice(deliver)).toBe(true);
    expect(deliverAgentsMdPendingNotice(deliver)).toBe(false);
    expect(boot(dir).pending).toBe(true);
    expect(await seedAveHomeDocs()).toMatchObject({ agentsRefreshStatus: "pending-review" });
    expect(deliverAgentsMdPendingNotice(deliver)).toBe(false);
    expect(deliver).toHaveBeenCalledOnce();
    expect(readFileSync(path, "utf8")).toBe("External instructions");
  });

  it("reuses an accepted notice after a manifest receipt failure and notifies for the next episode", () => {
    const dir = home();
    const path = put(dir, "AGENTS.md", "First external edit");
    expect(boot(dir).pending).toBe(true);
    const writeReceipt = vi.spyOn(configurationAccess, "writeAveHomeTrustManifestSync");
    const deliver = vi.fn(() => true).mockImplementationOnce(() => {
      writeReceipt.mockImplementationOnce(() => { throw new Error("Receipt write failed"); });
      return true;
    });
    try {
      deliverAgentsMdPendingNotice(deliver);
      expect(writeReceipt).toHaveBeenCalled();
      expect(deliver).toHaveBeenCalledOnce();
      expect(boot(dir).pending).toBe(true);
      deliverAgentsMdPendingNotice(deliver);
      expect(deliver).toHaveBeenCalledOnce();

      const review = getAveHomeTrustReview();
      assert(review);
      expect(approveAveHomeTrustItems(review.snapshotId, ["AGENTS.md"])).toBe(1);
      writeFileSync(path, "Second external edit");
      expect(boot(dir).pending).toBe(true);
      expect(deliverAgentsMdPendingNotice(deliver)).toBe(true);
      expect(boot(dir).pending).toBe(true);
      expect(deliverAgentsMdPendingNotice(deliver)).toBe(false);
      expect(deliver).toHaveBeenCalledTimes(2);
    } finally {
      writeReceipt.mockRestore();
    }
  });

  it("leaves the reviewed instructions untouched when the user declines approval", async () => {
    const dir = home();
    configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
    const path = put(dir, "AGENTS.md", "Instructions to leave pending");
    expect(boot(dir).pending).toBe(true);
    await seedAveHomeDocs();
    expect(deliverAgentsMdPendingNotice(() => true)).toBe(true);
    expect(getAveHomeTrustReview()?.rows).toEqual([expect.objectContaining({ key: "AGENTS.md" })]);

    // Leaving the review without approval does not submit a home trust action.
    expect(boot(dir).pending).toBe(true);
    await seedAveHomeDocs();

    expect(deliverAgentsMdPendingNotice(() => true)).toBe(false);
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

describe("R5 write intents", () => {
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
  it("shows each item under the name it was written with, and approves and removes by that name", () => {
    const dir = home();
    put(dir, "AGENTS.md", "# instructions");
    put(dir, "skills/MySkill/SKILL.md", "---\nname: mine\n---\nMine.");
    put(dir, "commands/Deploy.md", "deploy now");
    expect(boot(dir).pending).toBe(true);
    const review = getAveHomeTrustReview()!;
    expect(review.rows.map((entry) => entry.key).sort()).toEqual(["AGENTS.md", "commands/Deploy.md", "skills/MySkill"]);
    expect(approveAveHomeTrustItems(review.snapshotId, ["AGENTS.md", "skills/MySkill"])).toBe(2);
    removeAveHomeTrustItem(getAveHomeTrustReview()!.snapshotId, "commands/Deploy.md");
    expect(existsSync(join(dir, "commands", "Deploy.md"))).toBe(false);
    expect(boot(dir).pending).toBe(false);
    expect(readAveHomeInputSync(join(dir, "AGENTS.md"))).toMatchObject({ status: "trusted" });
    expect(readAveHomeEntrySync(join(dir, "skills", "MySkill"))).toMatchObject({ status: "trusted" });
  });

  // Windows compares names case-insensitively, so a key differing only in case names the same item; elsewhere it names none.
  it("matches a review key that differs only in case exactly where the platform folds names", () => {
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
    removeAveHomeTrustItem(getAveHomeTrustReview()!.snapshotId, "commands/deploy.md");
    expect(existsSync(join(dir, "commands", "Deploy.md"))).toBe(false);
    expect(boot(dir).pending).toBe(false);
    expect(readAveHomeEntrySync(join(dir, "skills", "MySkill"))).toMatchObject({ status: "trusted" });
  });
});

describe("links and removal", () => {
  it.runIf(process.platform !== "win32")("reads a linked item as untrusted and removes the link without touching its target (D4①)", () => {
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
    removeAveHomeTrustItem(getAveHomeTrustReview()!.snapshotId, "skills/linked");
    expect(existsSync(join(dir, "skills", "linked"))).toBe(false);
    expect(readFileSync(join(target, "SKILL.md"), "utf8")).toBe("outside");
  });

  it("removes a pending tree item entry by entry", () => {
    const dir = home();
    put(dir, "commands/deploy.md", "deploy now");
    put(dir, "agents/helper/AGENTS.md", "help");
    boot(dir);
    removeAveHomeTrustItem(getAveHomeTrustReview()!.snapshotId, "agents/helper");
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
    removeAveHomeTrustItem(getAveHomeTrustReview()!.snapshotId, "memories/MEMORY.md");
    const memory = new MemoryManager({ aveDir: dir });
    memory.load();
    await memory.saveMemory("Build", "Run the tests before pushing.", {}, "user");
    expect(boot(dir).pending).toBe(false);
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

  it("shows an item directory that is itself a link, and removes only the link", () => {
    const dir = home();
    const outside = join(dirname(dir), "outside-skills");
    put(outside, "notes/SKILL.md", "outside");
    symlinkSync(outside, join(dir, "skills"));
    expect(boot(dir).pending).toBe(true);
    const review = getAveHomeTrustReview()!;
    expect(review.rows).toEqual([expect.objectContaining({ key: "skills", reason: "link", approvable: false })]);
    removeAveHomeTrustItem(review.snapshotId, "skills");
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

  it("reports a repair that left another account's access in place", async () => {
    const dir = home();
    put(dir, "AGENTS.md", "# instructions");
    boot(dir);
    const memory = put(dir, "memories/MEMORY.md", "user notes");
    dacls.override = (paths) => paths.map((path) => path === memory
      ? row(user, [{ sid: user, allow: true }, { sid: other, allow: true }]) : row(user, [{ sid: user, allow: true }]));
    const repair = vi.spyOn(aveHome, "repairWindowsItemAccess").mockReturnValue({ rewritten: 1, left: 0, unfinished: false });
    const platform = process.platform;
    try {
      setProcessPlatform("win32");
      const review = getAveHomeTrustReview();
      if (!review) throw new Error("The review is unavailable");
      expect(review.rows.find((entry) => entry.key === "memories/MEMORY.md")).toMatchObject({ reason: "foreign-access" });
      await expect(repairAveHomeTrustItemAccess(review.snapshotId, "memories/MEMORY.md")).rejects.toThrowError(expect.objectContaining({ code: "repair-incomplete" }));
      expect(getAveHomeTrustReview()?.rows.find((entry) => entry.key === "memories/MEMORY.md")).not.toHaveProperty("accessRepaired");
    } finally {
      setProcessPlatform(platform);
      dacls.override = undefined;
      repair.mockRestore();
    }
  });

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
      const review = getAveHomeTrustReview()!;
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
    expect(getAveHomeTrustReview()!.approveAllOffered).toBe(true);
    const platform = process.platform;
    dacls.override = () => { throw new Error("native read failed"); };
    try {
      setProcessPlatform("win32");
      const review = getAveHomeTrustReview()!;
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
      const rows = getAveHomeTrustReview()!.rows.filter((entry) => entry.key.toLowerCase() === "skills/notes");
      expect(rows.map((entry) => entry.key).sort()).toEqual(["skills/Notes", "skills/notes"]);
      for (const entry of rows) expect(entry).toMatchObject({ reason: "unreadable", approvable: false });
      // A key that only folds to both names is ambiguous: it names neither.
      const review = getAveHomeTrustReview()!;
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
      const review = getAveHomeTrustReview()!;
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
    const summary = summarizeAveHomeInput("mcp/servers.json", { bytes: servers })!;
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
      expect(await first).toMatchObject({ code: "repair-incomplete" });
      expect(await second).toMatchObject({ code: "repair-incomplete" });
      const after = getAveHomeTrustReview();
      expect(await settle(repairAveHomeTrustItemAccess(after?.snapshotId ?? "", AVE_HOME_INHERITANCE_KEY))).toMatchObject({ code: "repair-incomplete" });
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
      await finishAveHomeInheritanceScan();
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
