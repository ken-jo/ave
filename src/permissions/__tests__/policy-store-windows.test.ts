import { collectPermissionEvents } from "../../__tests__/support/permission-events.js";
vi.mock("../../shared/windows-path-facts.js", async original => (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedWindowsPathFacts(await original()));
vi.mock("../../shared/windows-configuration-handles.js", async original => (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedConfigurationHandles(await original()));
vi.mock("node:fs", async original => (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedConfigurationFs(await original()));

import { useConfigurationOwner } from "../../__tests__/support/configuration-owner.js";

useConfigurationOwner();

import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi, onTestFinished } from "vitest";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { loadPolicy, getAdminPolicyPath } from "../policy-store.js";
import { buildSandboxConfig } from "../os-sandbox.js";
import { resetWatchedRows, watchedProtectedRows } from "../windows-watched-rows.js";
import { FilePolicySource, loadMarketplacePolicy } from "../../marketplace/sources/policy.js";
import { readPolicyServiceBase } from "../../marketplace/service/client.js";
import { readModelCatalogRefreshPolicy } from "../../core/model-catalog/refresh-policy.js";
import { readWindowsDirectoryDacls, win32SystemBinary, type WindowsDirectoryDacl } from "../../shared/ave-home.js";
import { setProcessPlatform } from "../../__tests__/support/process-platform.js";
import * as sensitivePaths from "../sensitive-paths.js";
import { setFixtureOwner } from "../../__tests__/support/fixture-owner.js";
import { createServiceClient } from "../../boot/steps/service-endpoint.js";
import { configureHostResources } from "../../main/host-resources.js";
import { readAveHomeConfigurationFile } from "../../shared/ave-home-configuration-access.js";
import { AveHomeConfigurationUntrustedError } from "../../shared/ave-home.js";
import * as pathFacts from "../../shared/windows-path-facts.js";
import { entryPaths, writeDenyPaths } from "../../__tests__/support/filesystem-policy-paths.js";
import { withTemporaryPolicyHome } from "../../__tests__/support/temporary-policy-home.js";

withTemporaryPolicyHome();

describe.skipIf(process.platform !== "win32")("Windows administrative policy trust", () => {
  let root: string;
  let admin: string;
  let user: string;
  let token: WindowsDirectoryDacl;

  beforeEach(async () => {
    configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
    root = await mkdtemp(join(tmpdir(), "policy-trust-"));
    vi.stubEnv("ProgramData", join(root, "machine"));
    vi.stubEnv("AVE_HOME", join(root, "home"));
    admin = getAdminPolicyPath();
    user = join(root, "user", "policy.json");
    await mkdir(join(root, "machine", "Ave"), { recursive: true });
    [token] = readWindowsDirectoryDacls([root]);
    expect(token.error).toBeUndefined();
    expect(typeof token.elevated).toBe("boolean");
  });

  afterEach(async () => {
    resetWatchedRows();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });

  async function writeUserPolicy(contents: string): Promise<void> {
    await writeFile(admin, contents);
    setFixtureOwner(admin);
  }

  it("keeps production policy readers free of injectable reader parameters", () => {
    expectTypeOf<Parameters<typeof readPolicyServiceBase>>().toEqualTypeOf<[policyPath: string]>();
    expectTypeOf<Parameters<typeof readModelCatalogRefreshPolicy>>().toEqualTypeOf<[policyPath: string]>();
    expectTypeOf<Parameters<typeof loadMarketplacePolicy>>().toEqualTypeOf<[path?: string, platform?: NodeJS.Platform]>();
    expectTypeOf<Parameters<typeof createServiceClient>>().toEqualTypeOf<[fetchImpl: typeof fetch, stagingBase?: string]>();
  });

  it("refuses instead of finding no policy when the folder of a policy or a configuration file is a file", async () => {
    await rm(join(root, "machine", "Ave"), { recursive: true });
    await writeFile(join(root, "machine", "Ave"), "made up");
    expect(await loadPolicy()).toMatchObject({ adminStatus: "invalid", requireExplicitApproval: true });
    const folder = join(root, "folder");
    await writeFile(folder, "made up");
    setFixtureOwner(folder);
    expect(() => readAveHomeConfigurationFile(join(folder, "settings.json"))).toThrow(AveHomeConfigurationUntrustedError);
    expect(readAveHomeConfigurationFile(join(root, "settings.json"))).toBeUndefined();
  });

  it("retains a present explicit write deny on a machine-owned path and never stamps an absent one", async () => {
    vi.stubEnv("ProgramFiles", join(root, "programs"));
    vi.stubEnv("ProgramFiles(x86)", join(root, "programs-x86"));
    vi.stubEnv("CommonProgramFiles", join(root, "common"));
    vi.stubEnv("ProgramW6432", join(root, "programs64"));
    const paths = [admin, join(process.env.ProgramFiles!, "absent"), join(process.env["ProgramFiles(x86)"]!, "absent"), join(process.env.CommonProgramFiles!, "absent"), join(process.env.ProgramW6432!, "absent"), join(process.env.SystemRoot!, "absent-policy")];
    await writeFile(admin, "{}");
    const config = buildSandboxConfig({ allowedDomains: [], allowWrite: [join(root, "workspace")], denyRead: paths, denyWrite: paths });
    const denies = writeDenyPaths(config);
    expect(denies).toContain(admin);
    for (const path of paths.slice(1)) {
      expect(denies).not.toContain(path);
      expect(existsSync(path)).toBe(false);
    }
  });

  it("keeps protective denies inside a write grant beneath a machine root", async () => {
    const workspace = join(process.env.ProgramData!, "workspace");
    await mkdir(join(workspace, ".git", "hooks"), { recursive: true });
    const locked = join(workspace, "locked");
    await writeFile(locked, "");
    const config = buildSandboxConfig({
      allowedDomains: [],
      allowWrite: [workspace],
      denyRead: [locked],
      denyWrite: [locked],
    });
    const denyRead = config.filesystem.denyRead.map((entry) => typeof entry === "string" ? entry : entry.path);
    const denyWrite = writeDenyPaths(config);
    expect(config.filesystem.allowWrite.map(entry => typeof entry === "string" ? entry : entry.path)).toContain(workspace);
    expect(denyWrite).not.toContain(join(workspace, ".git", "config"));
    expect(watchedProtectedRows()).toContain(join(workspace, ".git", "config"));
    expect(existsSync(join(workspace, ".git", "config"))).toBe(false);
    expect(denyWrite).toContain(join(workspace, ".git", "hooks"));
    expect(denyRead).toContain(locked);
    expect(denyWrite).toContain(locked);
    expect(denyRead).not.toContain(admin);
    expect(denyWrite).not.toContain(admin);
  });

  it("keeps a machine write deny that contains a grant beneath the root", async () => {
    const blocked = join(process.env.ProgramData!, "blocked");
    const child = join(blocked, "child");
    await mkdir(child, { recursive: true });
    const config = buildSandboxConfig({ allowedDomains: [], allowWrite: [child], denyWrite: [blocked] });
    expect(config.filesystem.allowWrite.map(entry => typeof entry === "string" ? entry : entry.path)).toContain(child);
    expect(writeDenyPaths(config)).toContain(blocked);
  });

  it("refuses a write pattern whose literal base contains a machine root", () => {
    const pattern = join(root, "*");
    expect(() => buildSandboxConfig({ allowedDomains: [], allowWrite: [pattern] }))
      .toThrow(`Windows write grant ${pattern} contains machine root ${process.env.ProgramData!}`);
  });

  it("refuses a write pattern whose character class spells a machine root", () => {
    const pattern = join(root, "[m]achine", "*");
    expect(() => buildSandboxConfig({ allowedDomains: [], allowWrite: [pattern] }))
      .toThrow(`Windows write grant ${pattern} contains machine root ${process.env.ProgramData!}`);
  });

  it("refuses an extended-length grant before treating its prefix as a wildcard", () => {
    const grant = `\\\\?\\${join(root, "work")}`;
    const pin = vi.spyOn(pathFacts, "pinWindowsPaths");
    try {
      expect(() => buildSandboxConfig({ allowedDomains: [], allowWrite: [grant] })).toThrow(/literal local absolute path/);
      expect(pin).not.toHaveBeenCalled();
    } finally { pin.mockRestore(); }
  });

  it("refuses a recursive write pattern rooted at a machine root", () => {
    const pattern = join(process.env.ProgramData!, "**");
    expect(() => buildSandboxConfig({ allowedDomains: [], allowWrite: [pattern] }))
      .toThrow(`Windows write grant ${pattern} contains machine root ${process.env.ProgramData!}`);
  });

  it("refuses a write grant equal to a machine root", () => {
    const machine = process.env.ProgramData!;
    expect(() => buildSandboxConfig({ allowedDomains: [], allowWrite: [machine] }))
      .toThrow(`Windows write grant ${machine} contains machine root ${machine}`);
  });

  it("denies a machine pattern as the subtree of its present static base", async () => {
    const base = join(process.env.ProgramData!, "workspace");
    const target = join(base, "*");
    await mkdir(base);
    const config = buildSandboxConfig({ allowedDomains: [], denyRead: [target], denyWrite: [target] });
    // The present base is admitted as a directory, so its plain spelling carries the subtree.
    expect(entryPaths(config.filesystem.denyRead).filter(path => path.startsWith(base))).toEqual([base]);
    expect(entryPaths(config.filesystem.denyWrite).filter(path => path.startsWith(base))).toEqual([base]);
    expect(() => buildSandboxConfig({ allowWrite: [join(base, "child")], denyWrite: [target] }))
      .toThrow(expect.objectContaining({ code: "sandbox-obligation-unenforceable" }));
  });

  it("uses a marked literal for a user deny on a bracketed folder", async () => {
    const folder = join(root, "Folder [1]");
    const sibling = join(root, "Folder 1");
    await Promise.all([mkdir(folder), mkdir(sibling)]);
    expect(() => buildSandboxConfig({ allowWrite: [sibling], denyWrite: [folder] })).toThrow(expect.objectContaining({
      code: "sandbox-obligation-unenforceable",
      rows: expect.arrayContaining([expect.objectContaining({ reason: "glob-not-subtree" })]),
    }));
    const config = buildSandboxConfig({ allowWrite: [sibling], denyWrite: [{ path: folder, literal: true }] });
    expect(entryPaths(config.filesystem.allowWrite)).toContain(sibling);
    expect(entryPaths(config.filesystem.denyWrite)).toContain(folder);
    expect(entryPaths(config.filesystem.denyWrite)).not.toContain(sibling);
  });

  it("keeps present machine deny rows with unresolved short names and never stamps an absent one", async () => {
    const target = join(process.env.ProgramData!, "OTHER~1", "locked");
    const absent = join(dirname(target), "absent");
    await mkdir(dirname(target));
    await writeFile(target, "");
    const config = buildSandboxConfig({ allowedDomains: [], denyRead: [target, absent], denyWrite: [target, absent] });
    expect(entryPaths(config.filesystem.denyRead)).toContain(target);
    expect(writeDenyPaths(config)).toContain(target);
    expect(entryPaths(config.filesystem.denyRead)).not.toContain(absent);
    expect(writeDenyPaths(config)).not.toContain(absent);
    expect(existsSync(absent)).toBe(false);
  });

  it("keeps present machine deny rows when canonical identity throws", async () => {
    const target = join(process.env.ProgramData!, "locked");
    await writeFile(target, "");
    const canonicalize = sensitivePaths.canonicalizePathForMatch;
    const spy = vi.spyOn(sensitivePaths, "canonicalizePathForMatch").mockImplementation((path) => {
      if (path === target) throw new Error("Path identity unavailable");
      return canonicalize(path);
    });
    try {
      const config = buildSandboxConfig({ allowedDomains: [], denyRead: [target], denyWrite: [target] });
      expect(entryPaths(config.filesystem.denyRead)).toContain(target);
      expect(writeDenyPaths(config)).toContain(target);
    } finally {
      spy.mockRestore();
    }
  });

  it("refuses a write grant above a machine root", () => {
    const machine = process.env.ProgramData!;
    expect(() => buildSandboxConfig({ allowedDomains: [], allowWrite: [root] }))
      .toThrow(`Windows write grant ${root} contains machine root ${machine}`);
  });

  it("retains a present explicit machine deny, with or without a read grant over it, and never stamps an absent one", async () => {
    await writeFile(admin, "{}");
    const absent = join(dirname(admin), "absent.json");
    for (const allowRead of [undefined, [process.env.ProgramData!], [root]]) {
      const config = buildSandboxConfig({ allowedDomains: [], allowRead, denyRead: [admin, absent], denyWrite: [admin, absent] });
      expect(entryPaths(config.filesystem.denyRead)).toContain(admin);
      expect(writeDenyPaths(config)).toContain(admin);
      expect(entryPaths(config.filesystem.denyRead)).not.toContain(absent);
      expect(existsSync(absent)).toBe(false);
    }
  });

  it("treats a missing policy under a user-owned Ave directory as absent", async () => {
    const directory = join(root, "machine", "Ave");
    if (readWindowsDirectoryDacls([directory])[0].ownerSid !== token.currentUserSid) {
      execFileSync(win32SystemBinary("icacls"), [directory, "/setowner", `*${token.currentUserSid}`, "/q"], { windowsHide: true });
    }
    expect(readWindowsDirectoryDacls([directory])[0].ownerSid).toBe(token.currentUserSid);
    const policy = await loadPolicy(user, admin);
    expect(policy).toMatchObject({ source: "defaults", managed: false });
    expect(policy).not.toHaveProperty("adminStatus");
    expect(await loadMarketplacePolicy(admin)).toMatchObject({ ok: true });
  });

  it("rejects a user-owned policy and surfaces its owner reason", async () => {
    const capture = collectPermissionEvents();
    onTestFinished(capture.restore);
    await writeUserPolicy('{"version":1,"requireExplicitApproval":false}');
    const policy = await loadPolicy(user, admin);
    expect(policy).toMatchObject({ requireExplicitApproval: true, managed: true, adminStatus: "invalid" });
    expect(policy.adminReason).toContain(`untrusted policy file at ${admin}`);
    expect(policy.adminReason).toContain("owner S-1-5-");
    expect(capture.events).toContainEqual({ event: "admin_policy_refused", sessionId: "policy" });
  });

  it("blocks marketplace policy from the same user-owned file", async () => {
    await writeUserPolicy('{"version":1,"marketplaces":{"allowDirectInstall":true}}');
    const policy = await loadMarketplacePolicy(admin);
    expect(policy).toMatchObject({ ok: false });
    expect(policy).toHaveProperty("error", expect.stringContaining(`untrusted policy file at ${admin}`));
    const source = await FilePolicySource.open(admin);
    expect(source.load).toMatchObject({ ok: false, error: expect.stringContaining(`untrusted policy file at ${admin}`) });
    expect(source.digest).toBe("unreadable:untrusted-policy");
  });

  it("rejects a user-owned service endpoint policy through the default reader", async () => {
    await writeUserPolicy('{"service":{"baseUrl":"https://service.example"}}');
    await expect(readPolicyServiceBase(admin)).rejects.toThrow(`untrusted policy file at ${admin}`);
  });

  it("disables refresh for a user-owned policy without a refresh restriction", async () => {
    await writeUserPolicy('{"marketplaces":{}}');
    expect(await readModelCatalogRefreshPolicy(admin)).toBe("off");
  });

  it("refuses a reparse parent instead of reading its target", async () => {
    const target = join(root, "target");
    await mkdir(target);
    await writeFile(join(target, "policy.json"), '{"version":1,"requireExplicitApproval":false}');
    const alias = join(root, "alias");
    await symlink(target, alias, "junction");
    const policy = await loadPolicy(user, join(alias, "policy.json"));
    expect(policy.adminStatus).toBe("invalid");
    expect(policy.adminReason).toContain("Reparse point refused");
  });

  it("loads a protected administrative policy and diagnoses empty and malformed bytes", async (context) => {
    expect(token.error).toBeUndefined();
    expect(typeof token.elevated).toBe("boolean");
    await writeUserPolicy('{"version":1,"requireExplicitApproval":false}');
    expect((await loadPolicy(user, admin)).adminStatus).toBe("invalid");
    if (!token.elevated) context.skip("An elevated token is required to set the fixture owner");
    const parent = join(root, "machine", "Ave");
    // icacls rejects `/setowner` combined with `/grant` or `/inheritance` (exit 87).
    execFileSync(win32SystemBinary("icacls"), [parent, "/setowner", "*S-1-5-32-544", "/q"], { windowsHide: true });
    execFileSync(win32SystemBinary("icacls"), [parent, "/inheritance:r", "/grant:r", "*S-1-5-32-544:(OI)(CI)F", "*S-1-5-18:(OI)(CI)F", "/q"], { windowsHide: true });
    await writeFile(admin, '{"version":1,"requireExplicitApproval":false}');
    execFileSync(win32SystemBinary("icacls"), [admin, "/setowner", "*S-1-5-32-544", "/q"], { windowsHide: true });
    expect(await loadPolicy(user, admin)).toMatchObject({ source: "admin", requireExplicitApproval: false, managed: false });
    expect(await loadMarketplacePolicy(admin)).toMatchObject({ ok: true });
    await writeFile(admin, "");
    expect(await loadPolicy(user, admin)).toMatchObject({ adminStatus: "invalid", adminReason: `invalid policy file at ${admin}: empty file; not valid JSON` });
    await writeFile(admin, "SECRET_POLICY_CONTENT");
    expect(await loadPolicy(user, admin)).toMatchObject({ adminStatus: "invalid", adminReason: `invalid policy file at ${admin}: not valid JSON` });
  });

  it("preserves ordinary policy reads on other platforms", async () => {
    await writeUserPolicy('{"version":1,"requireExplicitApproval":false}');
    expect((await loadPolicy(user, admin)).adminStatus).toBe("invalid");
    setProcessPlatform("linux");
    try {
      const policy = await loadPolicy(user, admin);
      expect(policy.requireExplicitApproval).toBe(false);
      expect(policy.adminStatus).toBeUndefined();
      expect(await loadMarketplacePolicy(admin)).toMatchObject({ ok: true });
      expect(await readPolicyServiceBase(admin)).toBeNull();
      expect(await readModelCatalogRefreshPolicy(admin)).toBeNull();
    } finally {
      setProcessPlatform("win32");
    }
  });
});
