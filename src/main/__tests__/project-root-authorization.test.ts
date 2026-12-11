import { useConfigurationOwner } from "../../__tests__/support/configuration-owner.js";

useConfigurationOwner();

import { canCreateSymlinks } from "../../__tests__/support/symlink-capability.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureAveHomePrivate } from "../../shared/ave-home.js";
import { setFixtureOwner } from "../../__tests__/support/fixture-owner.js";

// The exclusive broker route is process state owned by the workload runtime; the resolver only asks it two questions, so those are all the fixture answers.
// Whether the tmp volume folds case (default APFS does); the case-alias acceptance tests only mean something there.
function tmpVolumeFoldsCase(): boolean {
  const probe = mkdtempSync(join(tmpdir(), "ave-case-probe-"));
  try {
    mkdirSync(join(probe, "lower"));
    return existsSync(join(probe, "LOWER"));
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
}
const caseFolding = tmpVolumeFoldsCase();

const broker = vi.hoisted(() => ({
  active: false,
  cwd: "/app",
}));

vi.mock("../../workload/runtime.js", () => ({
  isWorkloadBrokerActive: () => broker.active,
  getActiveWorkloadBrokerProjection: () => broker.active
    ? {
        version: "brokered-workload-capability/v1",
        workload: { cwd: broker.cwd },
        expiresAt: "2999-01-01T00:00:00.000Z",
        allowedOperations: [],
      }
    : undefined,
  isActiveWorkloadBrokerCwd: (cwd: string) => broker.active && cwd === broker.cwd,
}));

// Wraps the real identity capture so a test can see which roots the identity pass touched.
const identityCapture = vi.hoisted(() => ({ roots: [] as string[] }));
vi.mock("../../permissions/directory-identity.js", async (importActual) => {
  const actual = await importActual<typeof import("../../permissions/directory-identity.js")>();
  return {
    ...actual,
    capturePosixDirectoryIdentity: (cwd: string) => {
      identityCapture.roots.push(cwd);
      return actual.capturePosixDirectoryIdentity(cwd);
    },
  };
});

import { readPermissionSettings, writePermissionSettings } from "../../permissions/permission-settings-store.js";
import { sanitizeRuntimeAllowedDirectories } from "../../permissions/allowed-directories.js";
import {
  defaultWorkspaceProject,
  isAuthorizedWorkspaceProjectRoot,
  listAuthorizedWorkspaceProjects,
  resolveAuthorizedWorkspaceProject,
  sessionBoundProjectRootMatches,
} from "../project-root-authorization.js";
import { projectRootEquals } from "../../shared/project-identity.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";

let oldHome: string | undefined;
let oldCwd: string;
let root: string;
let workspace: string;

beforeEach(() => {
  oldHome = process.env.AVE_HOME;
  oldCwd = process.cwd();
  root = mkdtempSync(join(tmpdir(), "ave-project-auth-"));
  setFixtureOwner(root);
  const home = join(root, ".ave");
  expect(ensureAveHomePrivate(home)).not.toMatchObject({ enforcement: "none" });
  workspace = join(root, "workspace");
  mkdirSync(workspace, { recursive: true });
  workspace = realpathSync(workspace);
  process.env.AVE_HOME = home;
  process.chdir(workspace);
});

afterEach(async () => {
  broker.active = false;
  process.chdir(oldCwd);
  if (oldHome === undefined) delete process.env.AVE_HOME;
  else process.env.AVE_HOME = oldHome;
  await cleanupTmpDir(root);
});

describe("project root authorization", () => {
  it.runIf(process.platform === "win32").each(["default", "listing", "alias-selection", "canonical-selection"] as const)("canonicalizes a default workspace junction before %s admission", (admission) => {
    const alias = join(root, "workspace-alias");
    symlinkSync(workspace, alias, "junction");
    try {
      process.chdir(alias);
      const project = admission === "default" ? defaultWorkspaceProject()
        : admission === "listing" ? listAuthorizedWorkspaceProjects()[0]
        : resolveAuthorizedWorkspaceProject(admission === "alias-selection" ? alias : workspace).project;
      expect(project).toMatchObject({ projectRoot: workspace, isDefault: true });
    } finally {
      process.chdir(workspace);
      unlinkSync(alias);
    }
  });
  it("resolves missing project selection to the app-managed default workspace", () => {
    expect(defaultWorkspaceProject()).toMatchObject({
      projectRoot: workspace,
      isDefault: true,
    });
    expect(resolveAuthorizedWorkspaceProject(undefined)).toMatchObject({
      authorized: true,
      project: {
        projectRoot: workspace,
        isDefault: true,
      },
    });
  });

  it("accepts only default or permission-approved workspace roots", async () => {
    const allowed = join(root, "allowed-project");
    const denied = join(root, "denied-project");
    mkdirSync(allowed);
    mkdirSync(denied);
    const allowedRoot = realpathSync(allowed);
    await writePermissionSettings({ additionalDirectories: [allowedRoot] });

    const allowedResolution = resolveAuthorizedWorkspaceProject(allowedRoot, "stale-label");
    expect(allowedResolution).toMatchObject({
      authorized: true,
      project: {
        projectName: "allowed-project",
      },
    });
    expect(allowedResolution.project).not.toBeNull();
    if (!allowedResolution.project) throw new Error("expected authorized project");
    expect(projectRootEquals(allowedResolution.project.projectRoot, allowedRoot)).toBe(true);
    expect(resolveAuthorizedWorkspaceProject(`${allowedRoot}/`, "another-stale-label")).toMatchObject({
      authorized: true,
      project: {
        projectName: "allowed-project",
      },
    });
    expect(resolveAuthorizedWorkspaceProject(denied, "denied")).toMatchObject({
      authorized: false,
      project: null,
    });
  });

  it("keeps same-basename roots distinct and resolves their current display labels", async () => {
    const left = join(root, "one", "shared");
    const right = join(root, "two", "shared");
    mkdirSync(left, { recursive: true });
    mkdirSync(right, { recursive: true });
    const leftRoot = realpathSync(left);
    const rightRoot = realpathSync(right);
    await writePermissionSettings({ additionalDirectories: [leftRoot, rightRoot] });

    const additionalProjects = listAuthorizedWorkspaceProjects().filter((project) => !project.isDefault);
    expect(additionalProjects.map((project) => project.projectName)).toEqual([
      "shared \u2014 one",
      "shared \u2014 two",
    ]);
    const resolution = resolveAuthorizedWorkspaceProject(leftRoot, "stale-label");
    expect(resolution).toMatchObject({
      authorized: true,
      project: {
        projectName: "shared \u2014 one",
      },
    });
    expect(resolution.project).not.toBeNull();
    if (!resolution.project) throw new Error("expected authorized project");
    expect(projectRootEquals(resolution.project.projectRoot, leftRoot)).toBe(true);
  });
});

describe("project root authorization of a same-folder spelling", () => {
  // Build the alias by string: realpathSync would hand back the on-disk case and make the test vacuous.
  // `held` is the spelling the settings store keeps for the root (on Windows a lower-case drive and forward slashes), which is
  // what resolution must hand back; `stored` is the native spelling written to settings.
  async function authorizeTeamRepo(): Promise<{ stored: string; held: string; alias: string }> {
    mkdirSync(join(root, "team", "repo"), { recursive: true });
    const stored = join(realpathSync(root), "team", "repo");
    await writePermissionSettings({ additionalDirectories: [stored] });
    const held = sanitizeRuntimeAllowedDirectories(readPermissionSettings().permissions.additionalDirectories);
    expect(held).toHaveLength(1);
    return { stored, held: held[0], alias: join(realpathSync(root), "Team", "repo") };
  }

  it.runIf(caseFolding && process.platform !== "win32")("accepts a case variant of an authorized root on a case-folding volume and keeps the stored spelling", async () => {
    const { stored, held, alias } = await authorizeTeamRepo();
    expect(projectRootEquals(stored, alias)).toBe(false);
    expect(isAuthorizedWorkspaceProjectRoot(alias)).toBe(true);
    expect(resolveAuthorizedWorkspaceProject(alias)).toEqual({
      authorized: true,
      project: { projectRoot: held, projectName: "repo" },
    });
    expect(sessionBoundProjectRootMatches(stored, alias)).toBe(true);
  });

  it.runIf(process.platform !== "win32")("refuses a distinct sibling folder", async () => {
    const { stored } = await authorizeTeamRepo();
    const sibling = join(realpathSync(root), "team", "other");
    mkdirSync(sibling);
    expect(isAuthorizedWorkspaceProjectRoot(sibling)).toBe(false);
    expect(resolveAuthorizedWorkspaceProject(sibling)).toEqual({ authorized: false, project: null });
    expect(sessionBoundProjectRootMatches(stored, sibling)).toBe(false);
  });

  it.runIf(process.platform !== "win32")("refuses a requested root that does not exist", async () => {
    const { stored, alias } = await authorizeTeamRepo();
    rmSync(stored, { recursive: true });
    expect(isAuthorizedWorkspaceProjectRoot(alias)).toBe(false);
    expect(resolveAuthorizedWorkspaceProject(alias)).toEqual({ authorized: false, project: null });
    expect(sessionBoundProjectRootMatches(stored, alias)).toBe(false);
    const missing = join(realpathSync(root), "team", "missing");
    expect(isAuthorizedWorkspaceProjectRoot(missing)).toBe(false);
  });

  // A deleted folder has no identity, so these matches can only come from the string comparison.
  it("keeps the equal-string fast path without needing the folder", async () => {
    const { stored, held } = await authorizeTeamRepo();
    rmSync(stored, { recursive: true });
    expect(isAuthorizedWorkspaceProjectRoot(`${stored}/`)).toBe(true);
    expect(resolveAuthorizedWorkspaceProject(`${stored}/`)).toEqual({
      authorized: true,
      project: { projectRoot: held, projectName: "repo" },
    });
    expect(sessionBoundProjectRootMatches(stored, `${stored}/`)).toBe(true);
  });

  it.skipIf(!canCreateSymlinks() || process.platform === "win32")("accepts a symlink that resolves to an authorized root as that root", async () => {
    const { stored, held } = await authorizeTeamRepo();
    const link = join(realpathSync(root), "repo-link");
    symlinkSync(stored, link);
    expect(resolveAuthorizedWorkspaceProject(link)).toEqual({
      authorized: true,
      project: { projectRoot: held, projectName: "repo" },
    });
  });

  // APFS keeps the on-disk normalization: a folder created with an NFD name realpaths to NFD while settings hold the NFC spelling.
  it.runIf(caseFolding && process.platform === "darwin")("accepts the NFD realpath of a folder authorized by its NFC spelling", async () => {
    const nfc = "\uD55C\uAE00";
    const nfd = nfc.normalize("NFD");
    mkdirSync(join(root, nfd));
    const onDisk = realpathSync.native(join(root, nfc));
    expect(onDisk.endsWith(nfd)).toBe(true);
    const stored = join(realpathSync(root), nfc);
    await writePermissionSettings({ additionalDirectories: [stored] });
    expect(projectRootEquals(stored, onDisk)).toBe(false);
    expect(isAuthorizedWorkspaceProjectRoot(onDisk)).toBe(true);
    expect(resolveAuthorizedWorkspaceProject(onDisk)).toEqual({
      authorized: true,
      project: { projectRoot: stored, projectName: nfc },
    });
    expect(sessionBoundProjectRootMatches(stored, onDisk)).toBe(true);
  });

  it.runIf(process.platform !== "win32")("never probes an authorized root that cannot be the requested folder", async () => {
    const { stored } = await authorizeTeamRepo();
    const unrelated = join(realpathSync(root), "unrelated");
    mkdirSync(unrelated);
    await writePermissionSettings({ additionalDirectories: [stored, unrelated] });
    const sibling = join(realpathSync(root), "team", "other");
    mkdirSync(sibling);
    identityCapture.roots.length = 0;
    expect(isAuthorizedWorkspaceProjectRoot(sibling)).toBe(false);
    expect(identityCapture.roots).toContain(sibling);
    expect(identityCapture.roots).not.toContain(unrelated);
    expect(identityCapture.roots).not.toContain(stored);
  });

  it.skipIf(!canCreateSymlinks() || process.platform === "win32")("refuses a symlink to a folder outside every authorized root", async () => {
    await authorizeTeamRepo();
    const outside = join(realpathSync(root), "outside");
    mkdirSync(outside);
    const link = join(realpathSync(root), "team", "outside-link");
    symlinkSync(outside, link);
    expect(isAuthorizedWorkspaceProjectRoot(link)).toBe(false);
    expect(resolveAuthorizedWorkspaceProject(link)).toEqual({ authorized: false, project: null });
  });

  it.runIf(caseFolding && process.platform !== "win32")("does not match a case alias to a bound root while the broker is active", async () => {
    const { stored, alias } = await authorizeTeamRepo();
    expect(sessionBoundProjectRootMatches(stored, alias)).toBe(true);
    broker.active = true;
    expect(sessionBoundProjectRootMatches(stored, alias)).toBe(false);
  });
});

describe("project root authorization under the exclusive workload-broker route", () => {
  it("resolves brokered projects even when the host cwd cannot be canonicalized", () => {
    const realpath = vi.spyOn(realpathSync, "native").mockImplementation(() => {
      throw new Error("Host cwd is unavailable");
    });
    try {
      broker.active = true;
      const project = { projectRoot: broker.cwd, projectName: "app" };
      expect(defaultWorkspaceProject()).toEqual(project);
      expect(listAuthorizedWorkspaceProjects()).toEqual([project]);
      expect(realpath).not.toHaveBeenCalled();

      broker.active = false;
      const expected = process.platform === "win32"
        ? expect.objectContaining({ code: "ENETWORKSHAREPATH", cause: expect.objectContaining({ message: "Host cwd is unavailable" }) })
        : "Host cwd is unavailable";
      expect(() => defaultWorkspaceProject()).toThrow(expected);
      expect(() => listAuthorizedWorkspaceProjects()).toThrow(expected);
    } finally { realpath.mockRestore(); }
  });

  it("authorizes exactly the bound guest cwd and nothing on the controller host", async () => {
    const allowed = join(root, "allowed-project");
    mkdirSync(allowed);
    const allowedRoot = realpathSync(allowed);
    await writePermissionSettings({ additionalDirectories: [allowedRoot] });
    broker.active = true;

    // Byte-for-byte: the guest path is never canonicalized against this host.
    expect(isAuthorizedWorkspaceProjectRoot("/app")).toBe(true);
    expect(isAuthorizedWorkspaceProjectRoot("/app/")).toBe(false);
    expect(isAuthorizedWorkspaceProjectRoot(workspace)).toBe(false);
    expect(isAuthorizedWorkspaceProjectRoot(allowedRoot)).toBe(false);

    const brokered = { projectRoot: "/app", projectName: "app" };
    expect(listAuthorizedWorkspaceProjects()).toEqual([brokered]);
    expect(resolveAuthorizedWorkspaceProject("/app", "stale-label")).toEqual({
      authorized: true,
      project: brokered,
    });
    expect(resolveAuthorizedWorkspaceProject(undefined)).toEqual({
      authorized: true,
      project: brokered,
    });
    // The host default workspace is not a fallback while the broker is bound.
    expect(resolveAuthorizedWorkspaceProject(workspace)).toEqual({
      authorized: false,
      project: null,
    });
    expect(resolveAuthorizedWorkspaceProject(allowedRoot)).toEqual({
      authorized: false,
      project: null,
    });
    // The loop's fallback project is the guest cwd too, so an unauthorized or absent selection can never re-root a brokered session at the host.
    expect(defaultWorkspaceProject()).toEqual(brokered);
    expect(sessionBoundProjectRootMatches("/app", "/app")).toBe(true);
    expect(sessionBoundProjectRootMatches(workspace, "/app")).toBe(false);
    expect(sessionBoundProjectRootMatches(null, "/app")).toBe(false);
  });

  it.skipIf(!canCreateSymlinks())("matches a bound root byte-for-byte or as a default-workspace alias on the host", () => {
    const alias = join(root, "workspace-alias");
    symlinkSync(workspace, alias);
    expect(sessionBoundProjectRootMatches(workspace, workspace)).toBe(true);
    expect(sessionBoundProjectRootMatches(`${workspace}/`, workspace)).toBe(true);
    expect(sessionBoundProjectRootMatches(workspace, alias)).toBe(true);
    expect(sessionBoundProjectRootMatches(join(root, "elsewhere"), workspace)).toBe(false);
    expect(sessionBoundProjectRootMatches(null, workspace)).toBe(false);
  });

  it.skipIf(!canCreateSymlinks())("resolves a symlink alias of the default workspace to the default project, not a fallback", () => {
    const alias = join(root, "workspace-link");
    symlinkSync(workspace, alias);
    expect(isAuthorizedWorkspaceProjectRoot(alias)).toBe(true);
    expect(resolveAuthorizedWorkspaceProject(alias)).toMatchObject({
      authorized: true,
      project: { projectRoot: workspace, isDefault: true },
    });
  });

  it("leaves host workspace authorization unchanged when no broker is bound", () => {
    expect(isAuthorizedWorkspaceProjectRoot(workspace)).toBe(true);
    expect(isAuthorizedWorkspaceProjectRoot("/app")).toBe(false);
    expect(resolveAuthorizedWorkspaceProject("/app")).toEqual({
      authorized: false,
      project: null,
    });
  });
});
