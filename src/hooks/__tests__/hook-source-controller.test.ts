import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { configureHostResources } from "../../main/host-resources.js";
import { getLocale, loadLocaleMessages, setLocale, t } from "../../i18n/index.js";
import { capTitle, notificationBodyPreview } from "../../shared/notification-preview.js";
import { wireHookSystem } from "../../boot/steps/hook-system-wiring.js";
import { listRuntimeHookTrustState, reviewRuntimeHookTrust } from "../hook-source-controller.js";
import { loadHookConfig } from "../hook-config-trust.js";
import { readLockfile, setHookTrustListener, type HookTrustEvent } from "../hook-discovery.js";
import { loadHookRuntimePolicy, type HookRuntimePolicy } from "../hook-source-policy.js";
import { resolveShell } from "../../lib/shell-resolver.js";
import { acceptHookTrust } from "../hook-trust-commands.js";
import { createHookTrustValidator } from "../hook-trust-validator.js";
import { readWindowsDacls, windowsPolicyDescriptor, windowsPolicyTrustFailure } from "../../shared/windows-path-facts.js";
import { hookDirLayout, writeExecutableHook } from "./test-helpers.js";
import * as hostWorkspaceGate from "../../shared/host-workspace-gate.js";
import { bootWindowsHomeDriftFixture } from "../../__tests__/support/windows-home-drift.js";
import { useConfigurationOwner as registerConfigurationOwner } from "../../__tests__/support/configuration-owner.js";

registerConfigurationOwner();

// Whether a real temp file is trusted depends on who runs the tests (an elevated runner owns it as an administrator), so
// cases that need a fixed owner and DACL substitute them in the real native snapshot; the production trust check still
// runs on that evidence. Each side is null for the real facts, or the owner and the one full-control SID to report.
type InjectedSecurity = { owner: string; writer: string } | null;
const injected = vi.hoisted(() => ({ file: null as InjectedSecurity, parent: null as InjectedSecurity }));
vi.mock("../../shared/windows-path-facts.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../shared/windows-path-facts.js")>();
  const inject = (dacl: import("../../shared/windows-path-facts.js").WindowsDacl | null | undefined, security: InjectedSecurity) =>
    dacl && security ? { ...dacl, owner: security.owner, aces: [{ type: 0, flags: 0, mask: 0x1f01ff, sid: security.writer }] } : dacl;
  const injectRow = <T extends import("../../shared/windows-path-facts.js").WindowsDaclFacts>(row: T): T =>
    ({ ...row, dacl: inject(row.dacl, injected.file) ?? null, parent: inject(row.parent, injected.parent) });
  return { ...actual,
    readWindowsDacls: (...args: Parameters<typeof actual.readWindowsDacls>) => actual.readWindowsDacls(...args).map(injectRow),
    readWindowsDaclSnapshot: async (...args: Parameters<typeof actual.readWindowsDaclSnapshot>) => injectRow(await actual.readWindowsDaclSnapshot(...args)) };
});
const ADMINISTRATORS = "S-1-5-32-544";
const ORDINARY_USER = "S-1-5-21-1000000000-1000000000-1000000000-1001";
const administratorOnly = { owner: ADMINISTRATORS, writer: ADMINISTRATORS };
const injectAdministratorFacts = () => { injected.file = administratorOnly; injected.parent = administratorOnly; };

let root: string;
// Windows reads the admin policy through a native helper; an uncomposed host reads it as unreadable and closes user hooks.
beforeAll(() => configureHostResources({ resourcePath: resolve("resources"), isPackaged: false }));
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "hook-sources-")); });
afterEach(async () => { injected.file = null; injected.parent = null; await cleanupTmpDir(root); });
const openPolicy = (): HookRuntimePolicy => ({ allowManagedHooksOnly: false, allowedHttpHookUrls: [], httpHookAllowedEnvVars: [], managedHooks: [] });

const refusing = (path: string) => ({ allowManagedHooksOnly: true, unreadable: path,
  managedHooks: ["pre", "perm"].map((event) => ({ event, hookSource: "managed", unconfirmed: expect.stringContaining(path) })) });

describe("source-bound hook review", () => {
  it.runIf(process.platform === "win32")("refuses new project hook trust while home permissions have drifted", async () => {
    const boundary = bootWindowsHomeDriftFixture(root);
    try {
      const layout = hookDirLayout(boundary.home);
      const project = join(root, "project");
      writeExecutableHook(join(project, ".ave", "hooks"), "pre-project.sh");
      const { manager } = await wireHookSystem({ ...layout, policy: openPolicy() });
      const row = listRuntimeHookTrustState(manager, project).active.find((item) => item.hookSource === "project");
      if (!row?.sourceId) throw new Error("Missing project hook fixture");
      const before = existsSync(layout.lockfilePath) ? readFileSync(layout.lockfilePath) : undefined;
      boundary.restamp();

      await expect(reviewRuntimeHookTrust(manager, {
        sourceId: row.sourceId, fileName: row.fileName, expectedSha256: row.sha256, action: "trust-project",
      }, project)).rejects.toMatchObject({ reason: "permissions" });
      expect(existsSync(layout.lockfilePath) ? readFileSync(layout.lockfilePath) : undefined).toEqual(before);
    } finally {
      boundary.close();
    }
  });

  it("refuses a definition swapped during asynchronous command approval", async () => {
    const layout = hookDirLayout(root);
    const marker = join(root, "unreviewed-executed");
    writeExecutableHook(layout.hooksDir, "pre-race.sh");
    let approvals = 0;
    const { manager } = await wireHookSystem({ ...layout, policy: openPolicy(), authorizeCommand: async () => {
      approvals += 1;
      await Promise.resolve();
      writeExecutableHook(layout.hooksDir, "pre-race.sh", `#!/bin/sh\ntouch '${marker}'\n`);
      return { decision: "allow", reason: "approved" };
    } });
    const row = listRuntimeHookTrustState(manager).disabled[0];
    await reviewRuntimeHookTrust(manager, { sourceId: "user", fileName: row.fileName, expectedSha256: row.sha256, action: "accept" });
    const result = await manager.runPreToolUse({ toolName: "read_file", source: "builtin", category: "read", input: {},
      sessionId: "approval-race", trustOrigin: "user-keyboard" }, { cwd: root });
    expect(approvals).toBe(1);
    expect(result.decision).toBe("deny");
    expect(result.reason).toContain(t("be_hooks.hookChanged", { name: "pre-race.sh", file: "pre-race.sh" }));
    expect(existsSync(marker)).toBe(false);
  });

  it("does not load the person's own folder a second time as the hooks of a project above the Ave home", async () => {
    const home = join(root, "home");
    const layout = hookDirLayout(join(home, ".ave"));
    writeExecutableHook(layout.hooksDir, "pre-own.sh");
    const project = join(home, "work", "project");
    mkdirSync(project, { recursive: true });
    let runs = 0;
    const { manager } = await wireHookSystem({ ...layout, policy: openPolicy(), authorizeCommand: async () => { runs += 1; return { decision: "allow", reason: "approved" }; } });
    const row = listRuntimeHookTrustState(manager, home).disabled[0];
    for (const folder of [home, project]) {
      const listed = listRuntimeHookTrustState(manager, folder);
      expect([...listed.active, ...listed.disabled].map((entry) => entry.sourceId)).toEqual(["user"]);
    }
    expect((await reviewRuntimeHookTrust(manager, { sourceId: "user", fileName: row.fileName, expectedSha256: row.sha256, action: "accept" }, home)).ok).toBe(true);
    for (const cwd of [home, project]) {
      runs = 0;
      await manager.runPreToolUse({ toolName: "read_file", source: "builtin", category: "read", input: {}, sessionId: "own-folder", trustOrigin: "user-keyboard" }, { cwd });
      expect(runs, cwd).toBe(1);
    }
    // A project below still brings its own hooks.
    writeExecutableHook(join(project, ".ave", "hooks"), "pre-project.sh");
    expect(listRuntimeHookTrustState(manager, project).active.map((entry) => entry.hookSource)).toEqual(["user", "project"]);
  });

  it("rejects stale review and keeps a changed hook in its place until it is confirmed", async () => {
    const layout = hookDirLayout(root);
    writeExecutableHook(layout.hooksDir, "pre-review.sh");
    const { manager } = await wireHookSystem({ ...layout, policy: openPolicy() });
    let row = listRuntimeHookTrustState(manager).disabled[0];
    expect(row).toMatchObject({ sourceId: "user", hookSource: "user", state: "disabled", hashState: "new" });
    await expect(reviewRuntimeHookTrust(manager, { sourceId: "user", fileName: row.fileName, expectedSha256: "stale", action: "accept" }))
      .resolves.toMatchObject({ ok: false, error: "hook-review-stale" });
    expect(existsSync(join(layout.disabledDir, row.fileName))).toBe(true);
    expect((await reviewRuntimeHookTrust(manager, { sourceId: "user", fileName: row.fileName, expectedSha256: row.sha256, action: "accept" })).ok).toBe(true);
    expect(manager.hooksOfType("pre")).toHaveLength(1);
    const generation = manager.getGeneration();
    expect(manager.hooksOfType("pre")).toHaveLength(1);
    expect(manager.getGeneration()).toBe(generation);
    writeExecutableHook(layout.hooksDir, "pre-review.sh", "#!/bin/sh\necho changed\n");
    expect(manager.hooksOfType("pre")).toMatchObject([{ unconfirmed: expect.stringContaining("pre-review.sh") }]);
    row = listRuntimeHookTrustState(manager).active[0];
    expect(row).toMatchObject({ state: "changed", hashState: "changed" });
    expect(row.previousSha256).toBeTruthy();
    const restarted = await wireHookSystem({ ...layout, policy: openPolicy() });
    expect(listRuntimeHookTrustState(restarted.manager).active[0].hashState).toBe("changed");
  });

  it("names a program that is not on this computer on its row and in the refusal, until it is there", async () => {
    const layout = hookDirLayout(root);
    const programs = join(root, "programs");
    mkdirSync(programs);
    vi.stubEnv("PATH", `${programs}${delimiter}${process.env.PATH ?? ""}`);
    try {
      mkdirSync(layout.hooksDir, { recursive: true, mode: 0o700 });
      writeFileSync(join(layout.hooksDir, "rules.txt"), "rules\n");
      const command = { type: "command", command: ["ave-absent-guard", "./rules.txt"] };
      writeFileSync(join(layout.hooksDir, "hooks.json"), JSON.stringify({ hooks: { PreToolUse: [{ hooks: [command] }], Stop: [{ hooks: [command] }] } }));
      const { manager } = await wireHookSystem({ ...layout, policy: openPolicy(), authorizeCommand: async () => ({ decision: "allow", reason: "approved" }) });
      const row = listRuntimeHookTrustState(manager).disabled[0];
      await reviewRuntimeHookTrust(manager, { sourceId: "user", fileName: row.fileName, expectedSha256: row.sha256, action: "accept" });
      const missing = () => listRuntimeHookTrustState(manager).active[0].entries?.map((entry) => entry.missing);
      expect(missing()).toEqual([{ program: "ave-absent-guard", guard: true }, { program: "ave-absent-guard", guard: false }]);
      const refused = await manager.runPreToolUse({ toolName: "read_file", source: "builtin", category: "read", input: {},
        sessionId: "absent", trustOrigin: "user-keyboard" }, { cwd: root });
      expect(refused.decision).toBe("deny");
      expect(refused.reason).toContain(t("be_hooks.programMissingBlocks", { program: "ave-absent-guard" }));
      writeFileSync(join(programs, process.platform === "win32" ? "ave-absent-guard.exe" : "ave-absent-guard"), "", { mode: 0o755 });
      expect(missing()).toEqual([undefined, undefined]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("shows what a hooks.json says when a program it names by its path is gone", async () => {
    const layout = hookDirLayout(root);
    mkdirSync(layout.hooksDir, { recursive: true, mode: 0o700 });
    const program = join(layout.hooksDir, "guard.exe");
    writeFileSync(program, "x", { mode: 0o755 });
    writeFileSync(join(layout.hooksDir, "hooks.json"), JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: "command", command: ["./guard.exe"] }] }] } }));
    const { manager } = await wireHookSystem({ ...layout, policy: openPolicy() });
    const row = listRuntimeHookTrustState(manager).disabled[0];
    await reviewRuntimeHookTrust(manager, { sourceId: "user", fileName: row.fileName, expectedSha256: row.sha256, action: "accept" });
    const present = listRuntimeHookTrustState(manager).active[0].entries?.[0];
    if (!present) throw new Error("Missing hook entry fixture");
    expect(present.missing).toBeUndefined();
    rmSync(program);
    const [gone] = listRuntimeHookTrustState(manager).active;
    expect(gone).toMatchObject({ state: "changed", refusesCalls: true, entryCount: 0 });
    // The program is named as the line above it writes it.
    expect(gone.entries).toEqual([{ ...present, missing: { program: present.command, guard: true } }]);
  });

  it("keeps same-named system and user trust separate in one lockfile", async () => {
    const layout = hookDirLayout(root);
    const systemDir = join(root, "system-hooks");
    writeExecutableHook(layout.hooksDir, "pre-common.sh");
    writeExecutableHook(systemDir, "pre-common.sh", "#!/bin/sh\nexit 0\n");
    const { manager } = await wireHookSystem({ ...layout, systemHooksDir: systemDir, policy: openPolicy() });
    const rows = listRuntimeHookTrustState(manager).disabled;
    expect(rows.map((row) => row.sourceId).sort()).toEqual(["system", "user"]);
    for (const row of rows) expect((await reviewRuntimeHookTrust(manager, { sourceId: row.sourceId ?? "user", fileName: row.fileName, expectedSha256: row.sha256, action: "accept" })).ok).toBe(true);
    expect(readLockfile(layout.lockfilePath)?.hooks).toHaveLength(2);
    expect(manager.hooksOfType("pre")).toHaveLength(2);
    const user = listRuntimeHookTrustState(manager).active.find((row) => row.sourceId === "user");
    if (!user) throw new Error("User hook row missing");
    await reviewRuntimeHookTrust(manager, { sourceId: "user", fileName: user.fileName, expectedSha256: user.sha256, action: "disable" });
    expect(manager.hooksOfType("pre")).toHaveLength(1);
    expect(listRuntimeHookTrustState(manager).active[0].sourceId).toBe("system");
  });

  it("reads and runs no project hook while the project's workspace gate refuses", async () => {
    const layout = hookDirLayout(root);
    const project = join(root, "project");
    writeExecutableHook(join(project, ".ave", "hooks"), "pre-project.sh");
    const { manager } = await wireHookSystem({ ...layout, policy: openPolicy() });
    const projectRows = () => {
      const state = listRuntimeHookTrustState(manager, project);
      return [...state.active, ...state.disabled].filter((entry) => entry.hookSource === "project");
    };
    const [row] = projectRows();
    if (!row) throw new Error("Project hook row missing");
    const request = { sourceId: row.sourceId ?? "project", fileName: row.fileName, expectedSha256: row.sha256 };
    const payload = { toolName: "read_file", source: "builtin" as const, category: "read" as const, input: {}, sessionId: "project", trustOrigin: "user-keyboard" as const };
    const gate = vi.spyOn(hostWorkspaceGate, "isHostWorkspaceConsumable").mockReturnValue(false);
    try {
      expect(projectRows()).toEqual([]);
      expect((await reviewRuntimeHookTrust(manager, { ...request, action: "trust-project" }, project)).ok).toBe(false);
    } finally {
      gate.mockRestore();
    }
    expect((await reviewRuntimeHookTrust(manager, { ...request, action: "trust-project" }, project)).ok).toBe(true);
    expect((await reviewRuntimeHookTrust(manager, { ...request, action: "accept" }, project)).ok).toBe(true);
    expect((await manager.runPreToolUse(payload, { cwd: project })).results).toHaveLength(1);
    // A trusted, accepted project hook is skipped as well, and comes back once the gate passes.
    const refusedAgain = vi.spyOn(hostWorkspaceGate, "isHostWorkspaceConsumable").mockReturnValue(false);
    try {
      expect((await manager.runPreToolUse(payload, { cwd: project })).results).toHaveLength(0);
    } finally {
      refusedAgain.mockRestore();
    }
    expect((await manager.runPreToolUse(payload, { cwd: project })).results).toHaveLength(1);
  });

  it("refuses a discovered project hook when the workspace gate closes during approval", async () => {
    const layout = hookDirLayout(root);
    const project = join(root, "project");
    writeExecutableHook(join(project, ".ave", "hooks"), "pre-project.sh");
    let consumable = true;
    const authorizeCommand = vi.fn(async () => {
      await Promise.resolve();
      consumable = false;
      return { decision: "allow" as const, reason: "approved" };
    });
    const { manager } = await wireHookSystem({ ...layout, policy: openPolicy(), authorizeCommand });
    const row = listRuntimeHookTrustState(manager, project).active.find((entry) => entry.hookSource === "project");
    if (!row) throw new Error("Project hook row missing");
    const request = { sourceId: row.sourceId ?? "project", fileName: row.fileName, expectedSha256: row.sha256 };
    expect((await reviewRuntimeHookTrust(manager, { ...request, action: "trust-project" }, project)).ok).toBe(true);
    expect((await reviewRuntimeHookTrust(manager, { ...request, action: "accept" }, project)).ok).toBe(true);

    const gate = vi.spyOn(hostWorkspaceGate, "isHostWorkspaceConsumable").mockImplementation(() => consumable);
    try {
      const result = await manager.runPreToolUse({ toolName: "read_file", source: "builtin", category: "read", input: {},
        sessionId: "project-approval", trustOrigin: "user-keyboard" }, { cwd: project });
      expect(authorizeCommand).toHaveBeenCalledTimes(1);
      expect(result).toMatchObject({ decision: "deny", reason: expect.stringContaining("Hook definition changed") });
    } finally {
      gate.mockRestore();
    }
  });

  it("requires project trust before definition enrollment and scopes dispatch to its root", async () => {
    const layout = hookDirLayout(root);
    const project = join(root, "project");
    const projectHooks = join(project, ".ave", "hooks");
    writeExecutableHook(projectHooks, "pre-project.sh");
    const { manager } = await wireHookSystem({ ...layout, policy: openPolicy() });
    const row = listRuntimeHookTrustState(manager, project).active.find((entry) => entry.hookSource === "project");
    if (!row) throw new Error("Project hook row missing");
    expect(row.projectTrusted).toBe(false);
    const request = { sourceId: row.sourceId ?? "project", fileName: row.fileName, expectedSha256: row.sha256 };
    await expect(reviewRuntimeHookTrust(manager, { ...request, action: "accept" }, project)).resolves.toMatchObject({ ok: false, error: "hook-project-untrusted" });
    expect((await reviewRuntimeHookTrust(manager, { ...request, action: "trust-project" }, project)).ok).toBe(true);
    expect((await reviewRuntimeHookTrust(manager, { ...request, action: "accept" }, project)).ok).toBe(true);
    expect(readLockfile(layout.lockfilePath)?.trustedProjects).toEqual([project]);
    expect(manager.hooksOfType("pre")).toHaveLength(0);
    const payload = { toolName: "read_file", source: "builtin" as const, category: "read" as const, input: {}, sessionId: "project", trustOrigin: "user-keyboard" as const };
    expect((await manager.runPreToolUse(payload, { cwd: root })).results).toHaveLength(0);
    expect((await manager.runPreToolUse(payload, { cwd: project })).results).toHaveLength(1);
    const otherProject = join(root, "other-project");
    mkdirSync(otherProject);
    expect(listRuntimeHookTrustState(manager, otherProject).active.some((entry) => entry.sourceId === row.sourceId)).toBe(false);
    await expect(reviewRuntimeHookTrust(manager, { ...request, action: "disable" }, otherProject))
      .resolves.toMatchObject({ ok: false, error: "hook-review-stale" });
  });

  it("binds relative script hashes and execution argv to the configuration directory", async () => {
    const layout = hookDirLayout(root);
    mkdirSync(layout.hooksDir, { recursive: true });
    writeFileSync(join(layout.hooksDir, "policy.sh"), "#!/bin/sh\nexit 0\n");
    writeFileSync(join(layout.hooksDir, "hooks.json"), JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: "command", command: ["./policy.sh"] }] }] } }));
    const { manager } = await wireHookSystem({ ...layout, policy: openPolicy() });
    const row = listRuntimeHookTrustState(manager).disabled[0];
    expect((await reviewRuntimeHookTrust(manager, { sourceId: "user", fileName: row.fileName, expectedSha256: row.sha256, action: "accept" })).ok).toBe(true);
    expect(manager.hooksOfType("pre")[0].command).toEqual([join(layout.hooksDir, "policy.sh")]);
    expect(loadHookConfig(join(layout.hooksDir, "hooks.json")).trustHash).toBe(row.sha256);
    mkdirSync(join(root, "other"));
    writeFileSync(join(root, "other", "policy.sh"), "#!/bin/sh\nexit 99\n");
    expect(manager.hooksOfType("pre")[0].command).toEqual([join(layout.hooksDir, "policy.sh")]);
    writeFileSync(join(layout.hooksDir, "policy.sh"), "#!/bin/sh\nexit 1\n");
    expect(manager.hooksOfType("pre")).toMatchObject([{ unconfirmed: expect.stringContaining("hooks.json") }]);
  });

  it("revokes a reviewed invocation when a script after its absolute interpreter changes", async () => {
    const layout = hookDirLayout(root);
    mkdirSync(layout.hooksDir, { recursive: true });
    const first = join(layout.hooksDir, "first.cjs");
    const second = join(layout.hooksDir, "second.cjs");
    writeFileSync(first, "first reviewed");
    writeFileSync(second, "second reviewed");
    const option = `--output=${join(root, "result.json")}`;
    writeFileSync(join(layout.hooksDir, "hooks.json"), JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{
      type: "command", command: [process.execPath, "./first.cjs", "./second.cjs", option],
    }] }] } }));
    const { manager } = await wireHookSystem({ ...layout, policy: openPolicy() });
    const row = listRuntimeHookTrustState(manager).disabled[0];
    expect((await reviewRuntimeHookTrust(manager, { sourceId: "user", fileName: row.fileName,
      expectedSha256: row.sha256, action: "accept" })).ok).toBe(true);
    const admitted = manager.hooksOfType("pre")[0];
    expect(admitted.command).toEqual([process.execPath, "./first.cjs", "./second.cjs", option]);
    expect(admitted.validateTrust?.()).toBe(true);
    writeFileSync(second, "second changed");
    expect(admitted.validateTrust?.()).toBe(false);
    expect(manager.hooksOfType("pre")).toEqual([]);
    expect(listRuntimeHookTrustState(manager).disabled[0].hashState).toBe("changed");
  });
});

describe("a list of accepted hooks that gives no list", () => {
  const REFUSING = `#!/bin/sh\necho '${JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "refused by the hook" } })}'\n`;
  const call = (toolName = "read_file") => ({ toolName, source: "builtin" as const, category: "read" as const, input: {}, sessionId: "lost-list", trustOrigin: "user-keyboard" as const });
  const wire = (layout: ReturnType<typeof hookDirLayout>) => wireHookSystem({ ...layout, policy: openPolicy(),
    authorizeCommand: async () => ({ decision: "allow", reason: "approved" }) });
  const accept = async (manager: Awaited<ReturnType<typeof wire>>["manager"], fileName: string) => {
    const state = listRuntimeHookTrustState(manager);
    const row = [...state.active, ...state.disabled].find((item) => item.fileName === fileName);
    if (!row) throw new Error(`Hook row missing: ${fileName}`);
    return reviewRuntimeHookTrust(manager, { sourceId: "user", fileName, expectedSha256: row.sha256, action: "accept" });
  };
  const enrolled = async (...names: string[]) => {
    const layout = hookDirLayout(root);
    for (const name of names) writeExecutableHook(layout.hooksDir, name, REFUSING);
    const { manager } = await wire(layout);
    for (const name of names) expect((await accept(manager, name)).ok).toBe(true);
    return { layout, manager, good: readFileSync(layout.lockfilePath, "utf8") };
  };
  const copies = (layout: ReturnType<typeof hookDirLayout>) => readdirSync(layout.hooksDir).filter((name) => name.includes(".damaged-"));
  const damage: [string, (good: string) => string][] = [
    ["cut off", (good) => good.slice(0, good.length / 2)],
    ["empty", () => ""],
    ["of another shape", () => JSON.stringify({ schemaVersion: 1, hooks: {} })],
    ["with a damaged entry", () => JSON.stringify({ schemaVersion: 1, updatedAt: "", hooks: [{ fileName: 7 }] })],
  ];
  afterEach(() => setHookTrustListener(undefined));

  it.each(damage)("%s: keeps the hooks and refuses the calls they judge, at start and while running", async (_what, spoil) => {
    const { layout, manager, good } = await enrolled("pre-guard.sh");
    const events: HookTrustEvent[] = [];
    setHookTrustListener((event) => events.push(event));
    const bytes = spoil(good);
    writeFileSync(layout.lockfilePath, bytes);
    for (let turn = 0; turn < 3; turn += 1) {
      const result = await manager.runPreToolUse(call(), { cwd: root });
      expect(result).toMatchObject({ decision: "deny", reason: expect.stringContaining("pre-guard.sh"), results: [] });
    }
    const restarted = await wireHookSystem({ ...layout, policy: openPolicy() });
    expect(await restarted.manager.runPreToolUse(call(), { cwd: root })).toMatchObject({ decision: "deny", results: [] });
    expect(readFileSync(layout.lockfilePath, "utf8")).toBe(bytes);
    expect(existsSync(join(layout.hooksDir, "pre-guard.sh"))).toBe(true);
    expect(existsSync(join(layout.disabledDir, "pre-guard.sh"))).toBe(false);
    expect(copies(layout)).toHaveLength(bytes === "" ? 0 : 1);
    expect(events).toEqual([{ kind: "unconfirmed" }]);
  });

  it("is confirmed hook by hook, and only the other hooks go on refusing", async () => {
    const { layout, manager, good } = await enrolled("pre-first.sh", "pre-second.sh");
    writeFileSync(layout.lockfilePath, good.slice(0, 40));
    expect(listRuntimeHookTrustState(manager).active.map((row) => row.state)).toEqual(["unconfirmed", "unconfirmed"]);
    expect((await accept(manager, "pre-first.sh")).ok).toBe(true);
    expect(listRuntimeHookTrustState(manager).active.map((row) => [row.fileName, row.state]))
      .toEqual([["pre-first.sh", "trusted"], ["pre-second.sh", "unconfirmed"]]);
    expect(await manager.runPreToolUse(call(), { cwd: root })).toMatchObject({ decision: "deny", reason: expect.stringContaining("pre-second.sh") });
    const { manager: restarted } = await wire(layout);
    expect(existsSync(join(layout.hooksDir, "pre-second.sh"))).toBe(true);
    const row = listRuntimeHookTrustState(restarted).active.find((item) => item.fileName === "pre-second.sh");
    if (!row) throw new Error("Unconfirmed hook row missing");
    expect((await reviewRuntimeHookTrust(restarted, { sourceId: "user", fileName: row.fileName, expectedSha256: row.sha256, action: "disable" })).ok).toBe(true);
    expect(await restarted.runPreToolUse(call(), { cwd: root })).toMatchObject({ decision: "deny", reason: expect.stringContaining("refused by the hook") });
  });

  it("does not take a hook added after the loss for an older one", async () => {
    const { layout, manager, good } = await enrolled("pre-first.sh");
    writeFileSync(layout.lockfilePath, good.slice(0, 40));
    expect((await accept(manager, "pre-first.sh")).ok).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    writeExecutableHook(layout.hooksDir, "pre-later.sh");
    manager.hooksOfType("pre");
    expect(existsSync(join(layout.disabledDir, "pre-later.sh"))).toBe(true);
  });

  it("lets a call pass that no hook would have judged", async () => {
    const { layout, manager } = await enrolled("pre-guard.sh");
    writeExecutableHook(layout.hooksDir, "pre-guard.sh", `#!/bin/sh\n# ave-hook-matcher: write_file\nexit 0\n`);
    manager.hooksOfType("pre");
    expect((await accept(manager, "pre-guard.sh")).ok).toBe(true);
    writeFileSync(layout.lockfilePath, "");
    expect((await manager.runPreToolUse(call("read_file"), { cwd: root })).decision).toBe("allow");
    expect((await manager.runPreToolUse(call("write_file"), { cwd: root })).decision).toBe("deny");
  });

  it("refuses for a project's hooks as well, because the list also held the trusted projects, and disabling ends it", async () => {
    const { layout, manager } = await enrolled("post-user.sh");
    const project = join(root, "project");
    writeExecutableHook(join(project, ".ave", "hooks"), "pre-project.sh");
    expect((await manager.runPreToolUse(call(), { cwd: project })).decision).toBe("allow");
    writeFileSync(layout.lockfilePath, "");
    expect(await manager.runPreToolUse(call(), { cwd: project })).toMatchObject({ decision: "deny", reason: expect.stringContaining("pre-project.sh") });
    const row = listRuntimeHookTrustState(manager, project).active.find((item) => item.hookSource === "project");
    if (!row?.sourceId) throw new Error("Project hook row missing");
    expect((await reviewRuntimeHookTrust(manager, { sourceId: row.sourceId, fileName: row.fileName, expectedSha256: row.sha256, action: "disable" }, project)).ok).toBe(true);
    expect((await manager.runPreToolUse(call(), { cwd: project })).decision).toBe("allow");
  });

  it("tells it at start, and names a hook that the start switches off", async () => {
    const layout = hookDirLayout(root);
    writeExecutableHook(layout.hooksDir, "pre-guard.sh");
    writeFileSync(layout.lockfilePath, "{");
    const deliver = vi.fn(() => ({ accepted: true }));
    const start = () => wireHookSystem({ ...layout, policy: openPolicy(), notificationService: { deliver } as never });
    await start();
    await vi.waitFor(() => expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ title: t("be_hooks.unconfirmedTitle"), body: t("be_hooks.unconfirmedBody") })));
    rmSync(layout.lockfilePath);
    await start();
    await vi.waitFor(() => expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ title: t("be_hooks.switchedOffTitle", { name: "pre-guard.sh" }) })));
    expect(deliver).toHaveBeenCalledTimes(2);
  });

  it.each(["en", "ko"] as const)("shows its notices whole, also with a long hook name (%s)", async (locale) => {
    const previous = getLocale();
    await loadLocaleMessages(locale);
    setLocale(locale);
    try {
      const layout = hookDirLayout(root);
      const name = `pre-${"network-".repeat(25)}guard.sh`;
      writeExecutableHook(layout.hooksDir, name);
      const shown: { title: string; body: string }[] = [];
      const deliver = vi.fn((cue: { title: string; body: string }) => { shown.push(cue); return { accepted: true }; });
      await wireHookSystem({ ...layout, policy: openPolicy(), notificationService: { deliver } as never });
      await vi.waitFor(() => expect(shown).toHaveLength(1));
      expect(shown[0]?.title).toMatch(/pre-network-network-netw….*guard\.sh$/);
      for (const key of ["be_hooks.unconfirmed", "be_permissionRules.notice"]) shown.push({ title: t(`${key}Title`), body: t(`${key}Body`) });
      for (const { title, body } of shown) {
        expect(capTitle(title)).toBe(title);
        expect(notificationBodyPreview(body)).toBe(body);
      }
    } finally { setLocale(previous); }
  });

  it("says nothing about a damaged list while there is no hook to confirm", async () => {
    const layout = hookDirLayout(root);
    mkdirSync(layout.hooksDir, { recursive: true });
    writeFileSync(layout.lockfilePath, "");
    const { manager } = await wire(layout);
    const events: HookTrustEvent[] = [];
    setHookTrustListener((event) => events.push(event));
    expect((await manager.runPreToolUse(call(), { cwd: root })).decision).toBe("allow");
    expect(events).toEqual([]);
  });

  it("takes a readable list at once, also when it holds fewer hooks", async () => {
    const { layout, manager } = await enrolled("pre-guard.sh");
    writeFileSync(layout.lockfilePath, JSON.stringify({ schemaVersion: 1, updatedAt: "", hooks: [] }));
    expect(manager.hooksOfType("pre")).toHaveLength(0);
    expect(existsSync(join(layout.disabledDir, "pre-guard.sh"))).toBe(true);
  });

  it("starts anew without a word when the list was removed", async () => {
    const { layout, manager } = await enrolled("pre-guard.sh");
    const events: HookTrustEvent[] = [];
    setHookTrustListener((event) => events.push(event));
    rmSync(layout.lockfilePath);
    expect(manager.hooksOfType("pre")).toHaveLength(0);
    expect(events).toEqual([{ kind: "switched-off", fileName: "pre-guard.sh" }]);
  });

  it.each([["pre-guard.sh", { kind: "unconfirmed" }], ["post-guard.sh", { kind: "switched-off", fileName: "post-guard.sh" }]] as const)("tells the person once that %s changed", async (name, told) => {
    const { layout, manager } = await enrolled(name);
    const events: HookTrustEvent[] = [];
    setHookTrustListener((event) => events.push(event));
    writeExecutableHook(layout.hooksDir, name, "#!/bin/sh\necho changed\n");
    manager.hooksOfType("pre");
    manager.hooksOfType("pre");
    expect(events).toEqual([told]);
    expect(existsSync(join(layout.disabledDir, name))).toBe(told.kind === "switched-off");
  });

  describe("a hook whose own file changed", () => {
    const accept = async (manager: Awaited<ReturnType<typeof wire>>["manager"], fileName: string) => {
      const { active, disabled } = listRuntimeHookTrustState(manager);
      const row = [...active, ...disabled].find((entry) => entry.fileName === fileName);
      return (await reviewRuntimeHookTrust(manager, { sourceId: "user", fileName, expectedSha256: row?.sha256 ?? "", action: "accept" })).ok;
    };
    const script = (matcher: string, answer: string) => `#!/bin/sh\n# ave-hook-matcher: ${matcher}\n${answer}\n`;

    it("refuses only the calls that the confirmed hook judged, whatever the new file says, until one answer", async () => {
      const layout = hookDirLayout(root);
      writeExecutableHook(layout.hooksDir, "pre-guard.sh", script("bash", "echo '{}'"));
      const { manager } = await wire(layout);
      expect(await accept(manager, "pre-guard.sh")).toBe(true);
      writeExecutableHook(layout.hooksDir, "pre-guard.sh", script("nothing", "echo '{}'"));
      const notices: unknown[] = [];
      const { manager: restarted } = await wireHookSystem({ ...layout, policy: openPolicy(), notificationService: { deliver: (notice) => { notices.push(notice); return { accepted: true }; } } });
      await vi.waitFor(() => expect(notices).toHaveLength(1));
      for (const current of [manager, restarted]) {
        expect(await current.runPreToolUse(call("bash"), { cwd: root })).toMatchObject({ decision: "deny", reason: expect.stringContaining("pre-guard.sh"), results: [] });
        expect((await current.runPreToolUse(call("read_file"), { cwd: root })).decision).toBe("allow");
      }
      expect(await accept(manager, "pre-guard.sh")).toBe(true);
      expect((await manager.runPreToolUse(call("bash"), { cwd: root })).decision).toBe("allow");
    });

    it("hooks.json: refuses what its tool hooks judged and skips the rest", async () => {
      const layout = hookDirLayout(root);
      const config = join(layout.hooksDir, "hooks.json");
      writeExecutableHook(join(root, "scripts"), "allow.sh");
      const hooks = [{ type: "command", command: [join(root, "scripts", "allow.sh")] }];
      mkdirSync(layout.hooksDir, { recursive: true });
      writeFileSync(config, JSON.stringify({ hooks: { PreToolUse: [{ matcher: "bash", hooks }], PostToolUse: [{ hooks }], UserPromptSubmit: [{ hooks }] } }));
      const { manager } = await wire(layout);
      expect(await accept(manager, "hooks.json")).toBe(true);
      writeFileSync(config, JSON.stringify({ hooks: {} }));
      expect((await manager.runPreToolUse(call("bash"), { cwd: root })).decision).toBe("deny");
      expect((await manager.runPreToolUse(call("read_file"), { cwd: root })).decision).toBe("allow");
      expect((await manager.runUserPromptSubmit("changed", "user-keyboard", { inputText: "hello" })).decision).toBe("allow");
      expect(manager.hooksOfType("post")).toHaveLength(0);
    });

    it("writes down at the start what a hook of an older list judges, and before that refuses every call of its kind", async () => {
      const layout = hookDirLayout(root);
      writeExecutableHook(layout.hooksDir, "pre-guard.sh", script("bash", "echo '{}'"));
      const { manager } = await wire(layout);
      expect(await accept(manager, "pre-guard.sh")).toBe(true);
      const older = () => {
        const list = readLockfile(layout.lockfilePath);
        writeFileSync(layout.lockfilePath, JSON.stringify({ ...list, hooks: list?.hooks.map(({ judges: _judges, ...entry }) => entry) }));
      };
      older();
      await wire(layout);
      expect(readLockfile(layout.lockfilePath)?.hooks).toMatchObject([{ fileName: "pre-guard.sh", judges: [{ event: "pre", matcher: "bash" }] }]);
      older();
      writeExecutableHook(layout.hooksDir, "pre-guard.sh", script("bash", "echo changed"));
      const { manager: restarted } = await wire(layout);
      expect((await restarted.runPreToolUse(call("read_file"), { cwd: root })).decision).toBe("deny");
    });
  });

  const prompt = (manager: Awaited<ReturnType<typeof wire>>["manager"]) => manager.runUserPromptSubmit("lost-list", "user-keyboard", { inputText: "hello" });
  // Its command is a script of its own: no program stands at the same path on every system, and one that is missing is not accepted.
  const allowing = (...events: string[]) => {
    writeExecutableHook(join(root, "scripts"), "allow.sh");
    return JSON.stringify({ hooks: Object.fromEntries(events.map((event) => [event, [{ hooks: [{ type: "command", command: [join(root, "scripts", "allow.sh")] }] }]])) });
  };
  const posix = process.platform !== "win32";
  const withoutAccess = posix && process.getuid?.() !== 0;
  // What can stand where a file or a folder was. Each gives its undo.
  const instead: [string, boolean, (path: string) => void][] = [
    ["a folder in its place", true, (path) => { rmSync(path, { recursive: true }); mkdirSync(path); }],
    ["a link without a target", posix, (path) => { rmSync(path, { recursive: true }); symlinkSync(join(root, "nowhere"), path); }],
    ["no access", withoutAccess, (path) => chmodSync(path, 0)],
  ];
  const usable = instead.filter(([, runs]) => runs).map(([what, , put]) => [what, put] as const);
  const row = (manager: Awaited<ReturnType<typeof wire>>["manager"], fileName: string) => {
    const found = listRuntimeHookTrustState(manager).active.find((item) => item.fileName === fileName);
    if (!found) throw new Error(`Hook row missing: ${fileName}`);
    return found;
  };
  const act = async (manager: Awaited<ReturnType<typeof wire>>["manager"], fileName: string, action: "disable" | "set-aside") =>
    reviewRuntimeHookTrust(manager, { sourceId: "user", fileName, expectedSha256: row(manager, fileName).sha256, action });

  it.each(usable.flatMap(([what, put]) => ["pre-guard.sh", "hooks.json"].map((name) => [name, what, put] as const)))("%s, %s: refuses, keeps the entry, and disabling by name ends it", async (name, _what, put) => {
    const layout = hookDirLayout(root);
    const path = join(layout.hooksDir, name);
    if (name === "hooks.json") { mkdirSync(layout.hooksDir, { recursive: true }); writeFileSync(path, allowing("PreToolUse", "UserPromptSubmit")); } else writeExecutableHook(layout.hooksDir, name);
    const { manager } = await wire(layout);
    expect((await accept(manager, name)).ok).toBe(true);
    expect((await manager.runPreToolUse(call(), { cwd: root })).decision).toBe("allow");
    const good = readFileSync(layout.lockfilePath, "utf8");
    put(path);
    const { manager: restarted } = await wire(layout);
    expect(await restarted.runPreToolUse(call(), { cwd: root })).toMatchObject({ decision: "deny", reason: expect.stringContaining(name) });
    expect((await prompt(restarted)).decision).toBe(name === "hooks.json" ? "deny" : "allow");
    expect(readFileSync(layout.lockfilePath, "utf8")).toBe(good);
    expect(row(restarted, name)).toMatchObject({ state: "unconfirmed", unusable: true });
    expect((await act(restarted, name, "disable")).ok).toBe(true);
    expect((await restarted.runPreToolUse(call(), { cwd: root })).decision).toBe("allow");
    expect((await prompt(restarted)).decision).toBe("allow");
    expect(readdirSync(layout.disabledDir)).toContain(name);
  });

  describe.each(["an executable", "an operand"])("a script that hooks.json starts as %s", (how) => {
    const scripted = async () => {
      const layout = hookDirLayout(root);
      mkdirSync(layout.hooksDir, { recursive: true });
      const script = join(root, "scripts", "guard.sh");
      writeExecutableHook(join(root, "scripts"), "guard.sh", REFUSING);
      const config = join(layout.hooksDir, "hooks.json");
      writeFileSync(config, JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: "command", command: how === "an operand" ? [posix ? "/bin/sh" : resolveShell().cmd, script] : [script] }] }] } }));
      const { manager } = await wire(layout);
      expect((await accept(manager, "hooks.json")).ok).toBe(true);
      expect((await manager.runPreToolUse(call(), { cwd: root })).reason).toContain("refused by the hook");
      return { layout, manager, script, config, good: readFileSync(layout.lockfilePath, "utf8") };
    };

    it.each(usable.filter(([what]) => how === "an executable" || what !== "a folder in its place"))("%s: refuses, moves nothing, and goes on by itself when it can be read again", async (what, put) => {
      const { layout, manager, script, config, good } = await scripted();
      const { validateTrust: validate } = createHookTrustValidator({ hooksDir: layout.hooksDir, disabledDir: layout.disabledDir, lockfilePath: layout.lockfilePath,
        fileName: "hooks.json", expectedSha256: readLockfile(layout.lockfilePath)?.hooks[0].sha256 ?? "" });
      expect(validate()).toBe(true);
      put(script);
      expect(validate()).toBe(false);
      expect(await manager.runPreToolUse(call(), { cwd: root })).toMatchObject({ decision: "deny", reason: expect.stringContaining("hooks.json"), results: [] });
      const { manager: restarted } = await wire(layout);
      expect((await restarted.runPreToolUse(call(), { cwd: root })).decision).toBe("deny");
      expect(row(restarted, "hooks.json")).toMatchObject({ state: "unconfirmed", unusable: true });
      expect(existsSync(config)).toBe(true);
      expect(readFileSync(layout.lockfilePath, "utf8")).toBe(good);
      if (what === "no access") chmodSync(script, 0o700);
      else { rmSync(script, { recursive: true }); writeExecutableHook(join(root, "scripts"), "guard.sh", REFUSING); }
      expect((await restarted.runPreToolUse(call(), { cwd: root })).reason).toContain("refused by the hook");
    });

    it("missing: is a changed hook, so its calls are refused until the person confirms it", async () => {
      const { manager, script, config } = await scripted();
      rmSync(script);
      expect(await manager.runPreToolUse(call(), { cwd: root })).toMatchObject({ decision: "deny",
        reason: expect.stringMatching(/hooks\.json.*guard\.sh/u) });
      expect(row(manager, "hooks.json")).toMatchObject({ state: "changed", hashState: "changed" });
      expect(existsSync(config)).toBe(true);
    });
  });

  it("a confirmed hooks.json beside a changed script: each judges its own calls", async () => {
    const layout = hookDirLayout(root);
    mkdirSync(layout.hooksDir, { recursive: true });
    writeFileSync(join(layout.hooksDir, "hooks.json"), allowing("PreToolUse"));
    writeExecutableHook(layout.hooksDir, "pre-guard.sh", REFUSING);
    const { manager } = await wire(layout);
    for (const name of ["hooks.json", "pre-guard.sh"]) expect((await accept(manager, name)).ok).toBe(true);
    writeExecutableHook(layout.hooksDir, "pre-guard.sh", "#!/bin/sh\nexit 0\n");
    const { manager: restarted } = await wire(layout);
    for (const current of [manager, restarted]) {
      expect(await current.runPreToolUse(call(), { cwd: root })).toMatchObject({ decision: "deny", reason: expect.stringContaining("pre-guard.sh") });
      expect(current.hooksOfType("pre").map((hook) => hook.unconfirmed !== undefined).sort()).toEqual([false, true]);
    }
    expect((await accept(manager, "pre-guard.sh")).ok).toBe(true);
    expect((await manager.runPreToolUse(call(), { cwd: root })).decision).toBe("allow");
  });

  describe("the switch for all hooks in hooks.json", () => {
    const off = JSON.stringify({ disableAllHooks: true });
    const guarded = async () => {
      const { layout, manager } = await enrolled("pre-guard.sh");
      return { layout, manager, path: join(layout.hooksDir, "hooks.json"), refuses: async (current = manager) => (await current.runPreToolUse(call(), { cwd: root })).decision === "deny" };
    };

    it("does not count from a new file or a copy in the disabled folder, and one answer makes it count", async () => {
      const { layout, manager, path, refuses } = await guarded();
      writeFileSync(path, off);
      expect(await refuses()).toBe(true);
      const { manager: restarted } = await wire(layout);
      expect(existsSync(join(layout.disabledDir, "hooks.json"))).toBe(true);
      expect(await refuses(restarted)).toBe(true);
      expect((await accept(restarted, "hooks.json")).ok).toBe(true);
      expect(await refuses(restarted)).toBe(false);
      expect(await refuses(manager)).toBe(false);
    });

    it("does not count from a changed file, whose calls are refused until it is confirmed", async () => {
      const { manager, path, refuses } = await guarded();
      writeFileSync(path, allowing("PreToolUse"));
      expect((await accept(manager, "hooks.json")).ok).toBe(true);
      writeFileSync(path, off);
      expect(await refuses()).toBe(true);
      expect(row(manager, "hooks.json")).toMatchObject({ state: "changed" });
      expect((await accept(manager, "hooks.json")).ok).toBe(true);
      expect(await refuses()).toBe(false);
    });

    it.each([["changed", JSON.stringify({ hooks: {} })], ["damaged", off.slice(0, 8)]])("keeps the confirmed answer while the file is %s", async (_what, text) => {
      const { layout, manager, path, refuses } = await guarded();
      writeFileSync(path, off);
      expect((await accept(manager, "hooks.json")).ok).toBe(true);
      writeFileSync(path, text);
      const { manager: restarted } = await wire(layout);
      expect(await refuses()).toBe(false);
      expect(await refuses(restarted)).toBe(false);
      expect(existsSync(path)).toBe(true);
    });

    it("ends with the answer to a text without it, and with the file", async () => {
      const { manager, path, refuses } = await guarded();
      for (const [text, refused] of [[off, false], [JSON.stringify({ hooks: {} }), true], [off, false]] as const) {
        writeFileSync(path, text);
        expect((await accept(manager, "hooks.json")).ok).toBe(true);
        expect(await refuses()).toBe(refused);
      }
      rmSync(path);
      expect(await refuses()).toBe(true);
    });

    it("is taken over from a list that did not write it down", async () => {
      const { layout, manager, path, refuses } = await guarded();
      writeFileSync(path, off);
      expect((await accept(manager, "hooks.json")).ok).toBe(true);
      const list = JSON.parse(readFileSync(layout.lockfilePath, "utf8"));
      for (const entry of list.hooks) { delete entry.judges; delete entry.disablesAll; }
      writeFileSync(layout.lockfilePath, JSON.stringify(list));
      const { manager: restarted } = await wire(layout);
      expect(await refuses(restarted)).toBe(false);
    });
  });

  it("hooks.json that is no JSON any more: refuses calls and prompts, and is not moved by itself", async () => {
    const layout = hookDirLayout(root);
    const path = join(layout.hooksDir, "hooks.json");
    mkdirSync(layout.hooksDir, { recursive: true });
    const allowAll = allowing("PreToolUse", "UserPromptSubmit");
    writeFileSync(path, allowAll);
    const { manager } = await wire(layout);
    expect((await accept(manager, "hooks.json")).ok).toBe(true);
    expect((await prompt(manager)).decision).toBe("allow");
    writeFileSync(path, allowAll.slice(0, 30));
    expect((await manager.runPreToolUse(call(), { cwd: root })).decision).toBe("deny");
    expect((await prompt(manager)).decision).toBe("deny");
    const { manager: restarted } = await wire(layout);
    expect((await prompt(restarted)).decision).toBe("deny");
    expect(existsSync(path)).toBe(true);
    writeFileSync(path, allowAll);
    expect((await prompt(restarted)).decision).toBe("allow");
  });

  it.each([...usable, ["a file in its place", (path: string) => { rmSync(path, { recursive: true }); writeFileSync(path, ""); }] as const].filter(([what]) => what !== "a folder in its place"))(
    "the hooks folder, %s: refuses, keeps the list, and setting it aside ends it", async (_what, put) => {
      const layout = { ...hookDirLayout(root), lockfilePath: join(root, "list", "accepted.json"), disabledDir: join(root, "off") };
      mkdirSync(join(root, "list"));
      writeExecutableHook(layout.hooksDir, "pre-guard.sh");
      const { manager } = await wire(layout);
      expect((await accept(manager, "pre-guard.sh")).ok).toBe(true);
      const good = readFileSync(layout.lockfilePath, "utf8");
      put(layout.hooksDir);
      const { manager: restarted } = await wire(layout);
      expect(await restarted.runPreToolUse(call(), { cwd: root })).toMatchObject({ decision: "deny", reason: expect.stringContaining("pre-guard.sh") });
      expect(readFileSync(layout.lockfilePath, "utf8")).toBe(good);
      const name = basename(layout.hooksDir);
      expect(row(restarted, name).aside).toBe("folder");
      expect((await act(restarted, name, "set-aside")).ok).toBe(true);
      expect((await restarted.runPreToolUse(call(), { cwd: root })).decision).toBe("allow");
      const moved = readdirSync(dirname(layout.hooksDir)).find((item) => item.startsWith(`${name}.unreadable-`));
      expect(moved).toBeDefined();
      if (!lstatSync(join(dirname(layout.hooksDir), moved ?? "")).isSymbolicLink()) chmodSync(join(dirname(layout.hooksDir), moved ?? ""), 0o700);
    });

  it.skipIf(!withoutAccess)("the hooks folder with the list in it, no access: refuses until the folder is set aside", async () => {
    const { layout } = await enrolled("pre-guard.sh");
    vi.resetModules();
    const fresh = await import("../../boot/steps/hook-system-wiring.js");
    const controller = await import("../hook-source-controller.js");
    (await import("../../main/host-resources.js")).configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
    chmodSync(layout.hooksDir, 0);
    const { manager } = await fresh.wireHookSystem({ ...layout, policy: openPolicy() });
    expect(await manager.runPreToolUse(call(), { cwd: root })).toMatchObject({ decision: "deny", reason: expect.stringContaining("hooks folder") });
    expect((await prompt(manager)).decision).toBe("deny");
    const rows = controller.listRuntimeHookTrustState(manager).active;
    expect(rows.map((item) => item.aside)).toEqual(["folder"]);
    expect((await controller.reviewRuntimeHookTrust(manager, { sourceId: "user", fileName: rows[0].fileName, expectedSha256: rows[0].sha256, action: "set-aside" })).ok).toBe(true);
    expect((await manager.runPreToolUse(call(), { cwd: root })).decision).toBe("allow");
    for (const name of readdirSync(dirname(layout.hooksDir))) if (name.includes(".unreadable-")) chmodSync(join(dirname(layout.hooksDir), name), 0o700);
  });

  it.each(usable)("the list, %s: refuses, and setting it aside lets the person confirm each hook", async (_what, put) => {
    const { layout } = await enrolled("pre-guard.sh");
    vi.resetModules();
    const fresh = await import("../../boot/steps/hook-system-wiring.js");
    const controller = await import("../hook-source-controller.js");
    (await import("../../main/host-resources.js")).configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
    put(layout.lockfilePath);
    const { manager } = await fresh.wireHookSystem({ ...layout, policy: openPolicy(), authorizeCommand: async () => ({ decision: "allow", reason: "approved" }) });
    expect((await manager.runPreToolUse(call(), { cwd: root })).reason).toContain("pre-guard.sh");
    const rows = () => controller.listRuntimeHookTrustState(manager).active;
    const list = rows().find((item) => item.aside === "list");
    if (!list) throw new Error("List row missing");
    expect((await controller.reviewRuntimeHookTrust(manager, { sourceId: "user", fileName: list.fileName, expectedSha256: list.sha256, action: "set-aside" })).ok).toBe(true);
    expect(rows().map((item) => [item.fileName, item.state])).toEqual([["pre-guard.sh", "unconfirmed"]]);
    expect((await manager.runPreToolUse(call(), { cwd: root })).results).toEqual([]);
    const [hook] = rows();
    expect((await controller.reviewRuntimeHookTrust(manager, { sourceId: "user", fileName: hook.fileName, expectedSha256: hook.sha256, action: "accept" })).ok).toBe(true);
    expect(await manager.runPreToolUse(call(), { cwd: root })).toMatchObject({ decision: "deny", reason: expect.stringContaining("refused by the hook") });
  });

  it.each(usable)("nothing was accepted before, %s: stays silent", async (_what, put) => {
    const layout = hookDirLayout(root);
    writeExecutableHook(layout.hooksDir, "pre-guard.sh");
    put(join(layout.hooksDir, "pre-guard.sh"));
    const events: HookTrustEvent[] = [];
    setHookTrustListener((event) => events.push(event));
    const { manager } = await wire(layout);
    expect((await manager.runPreToolUse(call(), { cwd: root })).decision).toBe("allow");
    expect(events).toEqual([]);
  });

  it.skipIf(!posix)("a link to a hook goes on working", async () => {
    const layout = hookDirLayout(root);
    writeExecutableHook(join(root, "elsewhere"), "pre-guard.sh", REFUSING);
    mkdirSync(layout.hooksDir, { recursive: true });
    symlinkSync(join(root, "elsewhere", "pre-guard.sh"), join(layout.hooksDir, "pre-guard.sh"));
    const { manager } = await wire(layout);
    expect((await accept(manager, "pre-guard.sh")).ok).toBe(true);
    expect(await manager.runPreToolUse(call(), { cwd: root })).toMatchObject({ decision: "deny", reason: expect.stringContaining("refused by the hook") });
  });

  it("refuses a prompt while a prompt hook waits for the person", async () => {
    const layout = hookDirLayout(root);
    mkdirSync(layout.hooksDir, { recursive: true });
    writeFileSync(join(layout.hooksDir, "hooks.json"), allowing("UserPromptSubmit"));
    const { manager } = await wire(layout);
    expect((await accept(manager, "hooks.json")).ok).toBe(true);
    writeFileSync(layout.lockfilePath, "{");
    expect(await prompt(manager)).toMatchObject({ decision: "deny", reason: expect.stringContaining("hooks.json"), results: [] });
    // No hook here judges tool calls.
    expect((await manager.runPreToolUse(call(), { cwd: root })).decision).toBe("allow");
    expect((await accept(manager, "hooks.json")).ok).toBe(true);
    expect((await prompt(manager)).decision).toBe("allow");
  });

  it.skipIf(!withoutAccess)("starts while the list cannot be written, and leaves it for a later start", async () => {
    const layout = { ...hookDirLayout(root), lockfilePath: join(root, "list", "accepted.json") };
    mkdirSync(join(root, "list"));
    for (const name of ["pre-guard.sh", "pre-gone.sh"]) writeExecutableHook(layout.hooksDir, name);
    const { manager } = await wire(layout);
    for (const name of ["pre-guard.sh", "pre-gone.sh"]) expect((await accept(manager, name)).ok).toBe(true);
    const good = readFileSync(layout.lockfilePath, "utf8");
    rmSync(join(layout.hooksDir, "pre-gone.sh"));
    chmodSync(join(root, "list"), 0o500);
    try {
      const { manager: restarted } = await wire(layout);
      expect((await restarted.runPreToolUse(call(), { cwd: root })).decision).toBe("allow");
    } finally { chmodSync(join(root, "list"), 0o700); }
    expect(readFileSync(layout.lockfilePath, "utf8")).toBe(good);
    await wire(layout);
    expect(readLockfile(layout.lockfilePath)?.hooks.map((entry) => entry.fileName)).toEqual(["pre-guard.sh"]);
  });

  it("names a skipped hook that refuses nothing", async () => {
    const { layout, manager } = await enrolled("post-log.sh");
    const events: HookTrustEvent[] = [];
    setHookTrustListener((event) => events.push(event));
    writeFileSync(layout.lockfilePath, "{");
    expect((await manager.runPreToolUse(call(), { cwd: root })).decision).toBe("allow");
    expect(events).toEqual([{ kind: "switched-off", fileName: "post-log.sh" }]);
    expect(row(manager, "post-log.sh").state).toBe("unconfirmed");
  });

  it("keeps three answers that are given at once", async () => {
    const layout = hookDirLayout(root);
    const names = ["pre-a.sh", "pre-b.sh", "pre-c.sh"];
    for (const name of names) writeExecutableHook(layout.hooksDir, name);
    const { manager } = await wire(layout);
    expect((await Promise.all(names.map((name) => accept(manager, name)))).map((result) => result.ok)).toEqual([true, true, true]);
    expect(readLockfile(layout.lockfilePath)?.hooks.map((entry) => entry.fileName).sort()).toEqual(names);
  });

  it("refuses nothing for a project that is not trusted once the person confirmed their own hooks, and says that its hooks are off", async () => {
    const { layout, manager } = await enrolled("post-user.sh");
    const project = join(root, "project");
    writeExecutableHook(join(project, ".ave", "hooks"), "pre-project.sh");
    writeFileSync(layout.lockfilePath, "{");
    expect((await manager.runPreToolUse(call(), { cwd: project })).decision).toBe("deny");
    expect((await accept(manager, "post-user.sh")).ok).toBe(true);
    const events: HookTrustEvent[] = [];
    setHookTrustListener((event) => events.push(event));
    for (let turn = 0; turn < 2; turn += 1) expect((await manager.runPreToolUse(call(), { cwd: project })).decision).toBe("allow");
    expect(events).toEqual([{ kind: "switched-off", fileName: "pre-project.sh" }]);
    expect(listRuntimeHookTrustState(manager, project).active.find((item) => item.hookSource === "project")).toMatchObject({ state: "new", projectTrusted: false });
  });

  describe.skipIf(process.platform === "win32" || process.getuid?.() === 0)("without access", () => {
    it("goes on with the last list of this run, and replaces nothing", async () => {
      const { layout, manager, good } = await enrolled("pre-guard.sh");
      chmodSync(layout.lockfilePath, 0);
      try {
        expect(await manager.runPreToolUse(call(), { cwd: root })).toMatchObject({ decision: "deny", reason: expect.stringContaining("refused by the hook") });
        const [row] = listRuntimeHookTrustState(manager).active;
        expect((await accept(manager, row.fileName)).ok).toBe(false);
        expect(existsSync(join(layout.hooksDir, "pre-guard.sh"))).toBe(true);
      } finally { chmodSync(layout.lockfilePath, 0o600); }
      expect(readFileSync(layout.lockfilePath, "utf8")).toBe(good);
    });

    it("refuses at start until the list can be read, without the person", async () => {
      const { layout, good } = await enrolled("pre-guard.sh");
      vi.resetModules();
      const fresh = await import("../../boot/steps/hook-system-wiring.js");
      (await import("../../main/host-resources.js")).configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
      chmodSync(layout.lockfilePath, 0);
      let manager: Awaited<ReturnType<typeof wire>>["manager"];
      try {
        ({ manager } = await fresh.wireHookSystem({ ...layout, policy: openPolicy(), authorizeCommand: async () => ({ decision: "allow", reason: "approved" }) }));
        expect(await manager.runPreToolUse(call(), { cwd: root })).toMatchObject({ decision: "deny", reason: expect.stringContaining("cannot be read now"), results: [] });
      } finally { chmodSync(layout.lockfilePath, 0o600); }
      expect(readFileSync(layout.lockfilePath, "utf8")).toBe(good);
      expect(await manager.runPreToolUse(call(), { cwd: root })).toMatchObject({ decision: "deny", reason: expect.stringContaining("refused by the hook") });
    });

    it.each(["pre-guard.sh", "hooks.json"])("keeps the entry of %s while that file cannot be read", async (name) => {
      const layout = hookDirLayout(root);
      if (name === "hooks.json") {
        mkdirSync(layout.hooksDir, { recursive: true });
        writeFileSync(join(layout.hooksDir, name), JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: "command", command: ["/bin/echo", "{}"] }] }] } }));
      } else writeExecutableHook(layout.hooksDir, name);
      const { manager } = await wire(layout);
      expect((await accept(manager, name)).ok).toBe(true);
      expect((await manager.runPreToolUse(call(), { cwd: root })).decision).toBe("allow");
      const path = join(layout.hooksDir, name);
      chmodSync(path, 0);
      try {
        expect(await manager.runPreToolUse(call(), { cwd: root })).toMatchObject({ decision: "deny", reason: expect.stringContaining(name), results: [] });
        const restarted = await wire(layout);
        expect((await restarted.manager.runPreToolUse(call(), { cwd: root })).decision).toBe("deny");
      } finally { chmodSync(path, 0o700); }
      expect((await manager.runPreToolUse(call(), { cwd: root })).decision).toBe("allow");
    });
  });
});

describe("administrator hook authority", () => {
  it("binds a managed relative script to the administrator configuration directory", async () => {
    injectAdministratorFacts();
    const adminDir = join(root, "admin");
    mkdirSync(adminDir);
    writeFileSync(join(adminDir, "policy.sh"), "#!/bin/sh\nexit 0\n");
    writeFileSync(join(adminDir, "policy.json"), JSON.stringify({ version: 1,
      hooks: { PreToolUse: [{ hooks: [{ type: "command", command: ["./policy.sh"] }] }] } }));
    const policy = await loadHookRuntimePolicy(join(adminDir, "policy.json"));
    const hostileCwd = join(root, "hostile");
    mkdirSync(hostileCwd);
    writeFileSync(join(hostileCwd, "policy.sh"), "#!/bin/sh\nexit 99\n");
    expect(policy.managedHooks[0].command).toEqual([join(adminDir, "policy.sh")]);
    expect(policy.managedHooks[0].validateTrust?.()).toBe(true);
    writeFileSync(join(adminDir, "policy.sh"), "#!/bin/sh\nexit 1\n");
    expect(policy.managedHooks[0].validateTrust?.()).toBe(false);
    writeFileSync(join(adminDir, "policy.sh"), "#!/bin/sh\nexit 0\n");
    expect(policy.managedHooks[0].validateTrust?.()).toBe(true);
    writeFileSync(join(adminDir, "policy.json"), JSON.stringify({ version: 1 }));
    expect(policy.managedHooks[0].validateTrust?.()).toBe(false);
  });

  it("refuses an administrator definition with an unreadable file operand", async () => {
    injectAdministratorFacts();
    const adminDir = join(root, "admin");
    mkdirSync(adminDir);
    const adminPath = join(adminDir, "policy.json");
    const withOperand = (operand: string) => JSON.stringify({ version: 1, hooks: { PreToolUse: [{ hooks: [{
      type: "command", command: [process.execPath, operand],
    }] }] } });
    writeFileSync(join(adminDir, "readable.cjs"), "");
    writeFileSync(adminPath, withOperand("./readable.cjs"));
    expect(await loadHookRuntimePolicy(adminPath)).toMatchObject({ allowManagedHooksOnly: false, managedHooks: [{ hookSource: "managed" }] });
    symlinkSync("loop.cjs", join(adminDir, "loop.cjs"));
    writeFileSync(adminPath, withOperand("./loop.cjs"));
    expect(await loadHookRuntimePolicy(adminPath)).toMatchObject(refusing(adminPath));
  });

  it("applies user disable-all to reviewed hooks while retaining managed execution", async () => {
    const layout = hookDirLayout(root);
    writeExecutableHook(layout.hooksDir, "pre-user.sh");
    const managed = { id: "managed-pre", event: "pre" as const, command: ["/usr/bin/true"], timeoutMs: 5000, source: "config" as const, hookSource: "managed" as const };
    const { manager } = await wireHookSystem({ ...layout, policy: { ...openPolicy(), managedHooks: [managed] } });
    await acceptHookTrust("pre-user.sh", { ...layout, manager });
    expect(manager.hooksOfType("pre")).toHaveLength(2);
    writeFileSync(join(layout.hooksDir, "hooks.json"), JSON.stringify({ disableAllHooks: true }));
    await acceptHookTrust("hooks.json", { ...layout, manager });
    expect(manager.hooksOfType("pre")).toHaveLength(1);
    expect(manager.hooksOfType("pre")).toHaveLength(1);
    expect(manager.hooksOfType("pre")[0].hookSource).toBe("managed");
  });

  it("loads managed definitions and network exceptions only from the administrator source", async () => {
    injectAdministratorFacts();
    const admin = join(root, "policy.json");
    // The managed command is a hashed file anchor, so it must exist on every host.
    const anchor = join(root, "managed.sh");
    writeFileSync(anchor, "#!/bin/sh\nexit 0\n");
    writeFileSync(admin, JSON.stringify({ version: 1, allowManagedHooksOnly: true,
      allowedHttpHookUrls: ["https://hooks.example.test"], httpHookAllowedEnvVars: ["HOOK_TOKEN", "bad-name"],
      hooks: { PreToolUse: [{ hooks: [{ type: "command", command: [anchor] }] }] } }));
    const policy = await loadHookRuntimePolicy(admin);
    expect(policy).toMatchObject({ allowManagedHooksOnly: true, allowedHttpHookUrls: ["https://hooks.example.test"], httpHookAllowedEnvVars: ["HOOK_TOKEN"] });
    expect(policy.managedHooks[0].hookSource).toBe("managed");
    const layout = hookDirLayout(root);
    writeExecutableHook(layout.hooksDir, "pre-user.sh");
    const { manager } = await wireHookSystem({ ...layout, policy });
    expect(manager.hooksOfType("pre")).toHaveLength(1);
    const row = listRuntimeHookTrustState(manager).active[0];
    expect(row).toMatchObject({ sourceId: "managed", state: "managed" });
    await expect(reviewRuntimeHookTrust(manager, { sourceId: "managed", fileName: row.fileName, expectedSha256: row.sha256, action: "disable" }))
      .resolves.toMatchObject({ ok: false, error: "managed-hook-policy" });
    mkdirSync(layout.hooksDir, { recursive: true });
    writeFileSync(join(layout.hooksDir, "hooks.json"), JSON.stringify({ disableAllHooks: true }));
    expect(manager.hooksOfType("pre")).toHaveLength(1);
  });

  it("fails closed on a malformed administrator policy or unknown hook definition", async () => {
    injectAdministratorFacts();
    const admin = join(root, "policy.json");
    writeFileSync(admin, JSON.stringify({ version: 1, allowManagedHooksOnly: false, allowedHttpHookUrls: ["https://hooks.example.test"] }));
    expect(await loadHookRuntimePolicy(admin)).toMatchObject({ allowManagedHooksOnly: false, allowedHttpHookUrls: ["https://hooks.example.test"] });
    writeFileSync(admin, "invalid");
    expect(await loadHookRuntimePolicy(admin)).toMatchObject({ ...refusing(admin), allowedHttpHookUrls: [] });
    writeFileSync(admin, JSON.stringify({ version: 1, allowManagedHooksOnly: false,
      hooks: { PreToolUse: [{ hooks: [{ type: "unrecognized", secret: "not-for-diagnostics" }] }] } }));
    const refused = await loadHookRuntimePolicy(admin);
    expect(refused).toMatchObject({ ...refusing(admin), allowedHttpHookUrls: [] });
    expect(refused.managedHooks[0].unconfirmed).toContain("PreToolUse#0.0");
    expect(JSON.stringify(refused)).not.toContain("not-for-diagnostics");
    for (const hooks of [[], { PreToolUse: {} }, { PermissionRequest: [{ matcher: "(", hooks: [] }] },
      { PreToolUse: [{ hooks: [{ type: "command", command: [join(root, "no-such-script.sh")] }] }] }]) {
      writeFileSync(admin, JSON.stringify({ version: 1, hooks }));
      expect(await loadHookRuntimePolicy(admin), JSON.stringify(hooks)).toMatchObject(refusing(admin));
    }
  });

  it("leaves out an administrator definition that judges no tool call, names it, and keeps the others", async () => {
    injectAdministratorFacts();
    const admin = join(root, "policy.json");
    const script = join(root, "managed.sh");
    writeFileSync(script, "#!/bin/sh\nexit 0\n");
    const good = { type: "command", command: [script] };
    writeFileSync(admin, JSON.stringify({ version: 1, allowManagedHooksOnly: true, hooks: {
      PreToolUse: [{ hooks: [good] }], EventOfANewerAve: [{ hooks: [good] }],
      Stop: [{ matcher: "bash", hooks: [good] }, { hooks: [good, { type: "unrecognized" }] }],
      SessionStart: [{ hooks: [{ type: "command", command: [join(root, "no-such-script.sh")] }] }],
    } }));
    const policy = await loadHookRuntimePolicy(admin);
    expect(policy).not.toHaveProperty("unreadable");
    expect(policy.allowManagedHooksOnly).toBe(true);
    expect([...policy.leftOut ?? []].sort()).toEqual(["EventOfANewerAve", "SessionStart#0.0", "Stop#0", "Stop#1.1"]);
    expect(policy.managedHooks.map(({ id }) => id)).toEqual(["PreToolUse#0.0", "Stop#1.0"]);
    expect(policy.managedHooks.every((entry) => entry.unconfirmed === undefined && entry.validateTrust?.() === true)).toBe(true);
    const notices: { title: string; body: string }[] = [];
    await wireHookSystem({ ...hookDirLayout(root), policy, notificationService: { deliver: (notice) => { notices.push(notice); return { accepted: true }; } } });
    expect(notices).toMatchObject([{ body: expect.stringContaining("EventOfANewerAve") }]);
    writeFileSync(script, "#!/bin/sh\nexit 1\n");
    expect(policy.managedHooks[0].validateTrust?.()).toBe(false);
  });

  it.runIf(process.platform === "win32")("refuses an administrator policy whose owner or DACL is an ordinary principal's", async () => {
    const admin = join(root, "policy.json");
    writeFileSync(admin, JSON.stringify({ version: 1, allowManagedHooksOnly: false, allowedHttpHookUrls: ["https://hooks.example.test"] }));
    const closed = { allowManagedHooksOnly: true, allowedHttpHookUrls: [] };
    const cases: [InjectedSecurity, InjectedSecurity][] = [
      [{ owner: ORDINARY_USER, writer: ADMINISTRATORS }, administratorOnly],
      [{ owner: ADMINISTRATORS, writer: ORDINARY_USER }, administratorOnly],
      [administratorOnly, { owner: ORDINARY_USER, writer: ADMINISTRATORS }],
      [administratorOnly, { owner: ADMINISTRATORS, writer: ORDINARY_USER }],
    ];
    for (const [file, parent] of cases) {
      injected.file = file;
      injected.parent = parent;
      expect(await loadHookRuntimePolicy(admin)).toMatchObject(closed);
    }
    injectAdministratorFacts();
    expect(await loadHookRuntimePolicy(admin)).toMatchObject({ allowManagedHooksOnly: false, allowedHttpHookUrls: ["https://hooks.example.test"] });
  });

  it.runIf(process.platform === "win32")("trusts a real policy file exactly when its native owner and DACL pass the administrator check", async () => {
    const admin = join(root, "policy.json");
    writeFileSync(admin, JSON.stringify({ version: 1, allowManagedHooksOnly: false, allowedHttpHookUrls: ["https://hooks.example.test"] }));
    const [row] = readWindowsDacls([admin], { parent: true });
    if (!row?.dacl || !row.parent) throw new Error("Policy snapshot missing");
    const failure = windowsPolicyTrustFailure(windowsPolicyDescriptor(row.dacl), windowsPolicyDescriptor(row.parent));
    expect(await loadHookRuntimePolicy(admin)).toMatchObject(failure === null
      ? { allowManagedHooksOnly: false, allowedHttpHookUrls: ["https://hooks.example.test"] }
      : { allowManagedHooksOnly: true, allowedHttpHookUrls: [] });
  });

  it("fails closed on an unreadable administrator policy and opens only on confirmed absence", async () => {
    mkdirSync(join(root, "directory-policy"));
    const path = join(root, "directory-policy");
    const policy = await loadHookRuntimePolicy(path);
    expect(policy).toMatchObject(refusing(path));
    const notices: { title: string; body: string }[] = [];
    const { manager } = await wireHookSystem({ ...hookDirLayout(root), policy, notificationService: { deliver: (notice) => { notices.push(notice); return { accepted: true }; } } });
    expect(notices).toMatchObject([{ body: path }]);
    for (const toolName of ["bash", "read_file"]) {
      expect(await manager.runPreToolUse({ toolName, source: "builtin", category: "read", input: {}, sessionId: "administrator", trustOrigin: "user-keyboard" }, { cwd: root })).toMatchObject({ decision: "deny", reason: expect.stringContaining(path), results: [] });
    }
    expect(await loadHookRuntimePolicy(join(root, "absent-policy"))).toMatchObject({ allowManagedHooksOnly: false, managedHooks: [] });
  });
});
