vi.mock("../../shared/windows-path-facts.js", async original => (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedWindowsPathFacts(await original()));
vi.mock("../../shared/windows-configuration-handles.js", async original => (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedConfigurationHandles(await original()));
vi.mock("node:fs", async original => {
  const fs = (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedConfigurationFs(await original<typeof import("node:fs")>());
  return { ...fs, renameSync: vi.fn(fs.renameSync) };
});

// The shell egress grant store (egress-grants.ts), the per-extension worker lists (egress-runtime.ts) and the identity strength that caps the scopes (egress-identity.ts).
import { mkdirSync, mkdtempSync, promises as fs, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { connect, createServer, type AddressInfo } from "node:net";
import { once } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { answeringRequestAndWait } from "../../__tests__/support/answering-approval-gate.js";
import type { ApprovalRequestInput } from "../approval-gate.js";
import {
  canonicalEgressHost,
  egressGrantFilePath,
  egressDestinationNetwork,
  egressScopesForNetwork,
  egressGrantScopesFor,
  EgressGrantFileError,
  EgressGrantStore,
  isValidEgressPort,
} from "../egress-grants.js";
import { egressIdentityStrength, noteSandboxUnixSocketPolicy } from "../egress-identity.js";
import { maxEgressGrantScope } from "../../shared/sandbox-capability-info.js";
import { setWorkerEgressAllowlists, workerEgressAllowedDomains } from "../egress-runtime.js";
import { setProcessPlatform } from "../../__tests__/support/process-platform.js";
import { canonicalizePathForMatch } from "../sensitive-paths.js";
import { PermissionManager } from "../permission-manager.js";
import { EGRESS_GRANT_SCOPES } from "../../shared/egress-grant-scopes.js";
import { _resetAveHomePrivacyForTest, AveHomeConfigurationRefusedWriteError, ensureAveHomePrivate, setAveHomeConfigurationRefusedAtBoot } from "../../shared/ave-home.js";
import { migrateAveHomeConfiguration } from "../../shared/ave-home-configuration.js";
import { setAveHomeConfigurationOwner } from "../../shared/ave-home-configuration-access.js";
import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";
import { setFixtureOwner } from "../../__tests__/support/fixture-owner.js";
import * as homeTrust from "../../shared/ave-home-trust.js";
import { deferred } from "../../__tests__/support/deferred.js";
import * as featureNamespace from "../../main/storage/feature-namespace.js";
import * as osSandbox from "../os-sandbox.js";

const ALL = ["once", "session", "project", "always"] as const;
const matchingScopes = EGRESS_GRANT_SCOPES;
const subject = { token: "1".repeat(32), sessionId: "session-1", projectRoot: "", origin: "shell" as const };
const github = { host: "github.com", port: 443 };

let dir: string;
let file: string;
let projectRoot: string;

withSourceHostResources();

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ave-egress-grants-"));
  file = join(dir, "shell-egress-hosts.json");
  subject.projectRoot = join(dir, "project");
  mkdirSync(subject.projectRoot);
  projectRoot = canonicalizePathForMatch(subject.projectRoot);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** The file is replaced, and then the call reports a failure. */
function failAfterRenameLands(path: string): { mockRestore(): void } {
  const rename = vi.mocked(renameSync).getMockImplementation();
  vi.mocked(renameSync).mockImplementation((from, to) => {
    rename?.(from, to);
    if (to === path) throw new Error("rename reported a failure after landing");
  });
  return { mockRestore: () => { vi.mocked(renameSync).mockImplementation(rename ?? (() => {})); } };
}

describe("EgressGrantStore", () => {
  it("refuses a persistent grant when the owner changes during parent directory preparation", async () => {
    const store = new EgressGrantStore(file);
    await store.grant("always", ALL, subject, github);
    const before = readFileSync(file, "utf8");
    const arrived = deferred<void>();
    const release = deferred<void>();
    const mkdir = fs.mkdir;
    const mkdirSpy = vi.spyOn(fs, "mkdir").mockImplementation(async (...args: Parameters<typeof mkdir>) => {
      if (args[0] === dir) {
        arrived.resolve();
        await release.promise;
      }
      return mkdir(...args);
    });
    let ownerMatches = true;
    const refresh = vi.fn(async () => ownerMatches);
    const save = store.grant("always", ALL, subject, { host: "example.com", port: 443 },
      undefined, undefined, { refresh, isCurrent: () => true });
    const outcome = Promise.allSettled([save]);
    try {
      await arrived.promise;
      ownerMatches = false;
    } finally {
      release.resolve();
    }
    const [result] = await outcome;
    mkdirSpy.mockRestore();
    expect(readFileSync(file, "utf8")).toBe(before);
    expect(result.status).toBe("rejected");
    expect(refresh).toHaveBeenCalledOnce();
  });

  it("refuses a persistent grant when only the fresh owner probe fails after the queued reread", async () => {
    const store = new EgressGrantStore(file);
    await store.grant("always", ALL, subject, github);
    const before = readFileSync(file, "utf8");
    const arrived = deferred<void>();
    const release = deferred<void>();
    const read = homeTrust.readAveHomeInput;
    const spy = vi.spyOn(homeTrust, "readAveHomeInput").mockImplementationOnce(async path => {
      const result = await read(path);
      arrived.resolve();
      await release.promise;
      return result;
    });
    let ownerMatches = true;
    const refresh = vi.fn(async () => ownerMatches);
    const isCurrent = () => true;
    const destination = { host: "example.com", port: 443 };
    const save = store.grant("always", ALL, subject, destination, undefined, undefined, { refresh, isCurrent });
    const outcome = Promise.allSettled([save]);
    await arrived.promise;
    ownerMatches = false;
    release.resolve();
    const [result] = await outcome;
    spy.mockRestore();
    expect(readFileSync(file, "utf8")).toBe(before);
    expect(result).toMatchObject({ status: "rejected", reason: expect.objectContaining({ message: "Approval authority is unavailable" }) });
    expect(refresh).toHaveBeenCalledOnce();
    expect(isCurrent()).toBe(true);
  });

  it("reads a refused home's remembered hosts as absent and refuses to rewrite them", async () => {
    const store = new EgressGrantStore(file);
    await store.grant("always", ALL, subject, github);
    const saved = readFileSync(file, "utf8");
    setAveHomeConfigurationRefusedAtBoot(dir);
    try {
      // A planted (or the user's) always grant must not let a sandboxed shell reach the host without a card (R2).
      const refused = new EgressGrantStore(file);
      expect(await refused.matchingScope(subject, github, ALL)).toBeUndefined();
      await expect(refused.grant("always", ALL, subject, { host: "example.com", port: 443 })).rejects.toBeInstanceOf(AveHomeConfigurationRefusedWriteError);
      await expect(refused.grant("project", ALL, subject, github)).rejects.toBeInstanceOf(AveHomeConfigurationRefusedWriteError);
      await refused.grant("session", ALL, subject, github);
      expect(await refused.matchingScope(subject, github, ALL)).toBe("session");
    } finally {
      _resetAveHomePrivacyForTest();
    }
    expect(readFileSync(file, "utf8")).toBe(saved);
  });

  it("filters eligible scopes before choosing a stored grant", async () => {
    const store = new EgressGrantStore(file);
    await store.grant("once", ALL, subject, github);
    await store.grant("session", ALL, subject, github);
    await store.grant("always", ALL, subject, github);
    expect(await store.matchingScope(subject, github, ["session", "always"])).toBe("session");
    expect(await store.matchingScope(subject, github, ["always"])).toBe("always");
    expect(await store.matchingScope(subject, github, [])).toBeUndefined();
  });

  it("uses an eligible always grant when the matching workspace grant is ineligible", async () => {
    const store = new EgressGrantStore(file);
    await store.grant("project", ALL, subject, github);
    await store.grant("always", ALL, subject, github);
    const saved = readFileSync(file, "utf8");
    const reloaded = new EgressGrantStore(file);

    expect(await reloaded.matchingScope(subject, github, ["always"])).toBe("always");
    expect(await reloaded.matchingScope(subject, github, ALL)).toBe("project");
    expect(readFileSync(file, "utf8")).toBe(saved);
  });

  it.each(["once", "session"] as const)("keeps %s grants separate for every approved network class", async (scope) => {
    const store = new EgressGrantStore(file);
    const owner = subject;
    const networks = ["public", "local", "unverified"] as const;
    for (const network of networks) {
      const destination = { ...github, network };
      expect(await store.matchingScope(owner, destination, matchingScopes)).toBeUndefined();
      await store.grant(scope, [scope], owner, destination);
      expect(await store.matchingScope(owner, destination, matchingScopes)).toBe(scope);
    }
    if (scope !== "once") {
      const listed = store.listSession();
      expect(listed.map(grant => grant.network)).toEqual(networks);
      for (const grant of listed) store.noteUse(scope, owner, grant);
      const target = listed.find(grant => grant.network === "local")!;
      expect(await store.revoke(target)).toEqual({ removed: true, tokens: [owner.token] });
      expect(await store.matchingScope(owner, { ...github, network: "local" }, matchingScopes)).toBeUndefined();
      expect(await store.matchingScope(owner, { ...github, network: "public" }, matchingScopes)).toBe(scope);
      expect(await store.matchingScope(owner, { ...github, network: "unverified" }, matchingScopes)).toBe(scope);
    }
  });

  it.each([
    ["shell", "project"], ["shell", "always"], ["terminal", "always"],
  ] as const)("loads legacy %s %s grants as public-only without crossing origins", async (origin, scope) => {
    const legacy = { scope, origin, ...github, ...(scope === "project" ? { projectRoot } : {}), grantedAt: "2026-10-19T00:00:00Z" };
    writeFileSync(file, JSON.stringify({ version: 2, grants: [legacy] }));
    const store = new EgressGrantStore(file);
    const owner = subject;
    expect(await store.listPersistent()).toEqual([{ ...legacy, network: "public" }]);
    expect(await store.matchingScope(owner, github, matchingScopes)).toBe(origin === "shell" ? scope : undefined);
    for (const network of ["local", "unverified"] as const) {
      expect(await store.matchingScope(owner, { ...github, network }, matchingScopes)).toBeUndefined();
    }
    expect((await store.revoke({ ...legacy, network: "public" })).removed).toBe(true);
  });

  it("migrates a v1 grant made at a repository root exactly, and drops and reports one made in a subdirectory", async () => {
    // A v1 grant covered its exact directory; v2 keys project grants on the repository root. Carrying a subdirectory
    // grant over would either never match again or widen it to the whole repository, so it is dropped and reported.
    const repo = join(dir, "repo");
    mkdirSync(join(repo, ".git", "objects"), { recursive: true });
    mkdirSync(join(repo, ".git", "refs"), { recursive: true });
    writeFileSync(join(repo, ".git", "HEAD"), "ref: refs/heads/main\n");
    mkdirSync(join(repo, "sub"));
    const repoRoot = canonicalizePathForMatch(repo);
    const subDir = canonicalizePathForMatch(join(repo, "sub"));
    const crates = { host: "crates.io", port: 443 };
    writeFileSync(file, JSON.stringify({
      version: 1,
      grants: [
        { scope: "workspace", origin: "shell", workspaceRoot: repoRoot, ...github, network: "public", grantedAt: "2026-10-19T00:00:00Z" },
        { scope: "workspace", origin: "shell", workspaceRoot: subDir, ...crates, network: "public", grantedAt: "2026-10-19T00:00:01Z" },
      ],
    }));
    const dropped: unknown[] = [];
    const store = new EgressGrantStore(file, (entry) => dropped.push(entry));
    expect(await store.listPersistent()).toEqual([
      { scope: "project", origin: "shell", projectRoot: repoRoot, ...github, network: "public", grantedAt: "2026-10-19T00:00:00Z" },
    ]);
    expect(dropped).toEqual([{ ...crates, workspaceRoot: subDir, projectRoot: repoRoot }]);
    // The root grant now means what a "This project" choice at the root means; the dropped one is asked again.
    const inSub = { ...subject, projectRoot: repoRoot };
    expect(await store.matchingScope(inSub, github, matchingScopes)).toBe("project");
    expect(await store.matchingScope(inSub, crates, matchingScopes)).toBeUndefined();
    // A re-read before the file is rewritten reports nothing twice, and the next write stores only the exact grant.
    await store.grant("always", ALL, subject, { host: "pypi.org", port: 443 }, new Date("2026-10-19T02:00:00.000Z"));
    expect(dropped).toHaveLength(1);
    expect(JSON.parse(readFileSync(file, "utf8")).grants.map((g: { host: string }) => g.host)).toEqual(["github.com", "pypi.org"]);
  });

  it("migrates a v1 workspace grant to a project grant on the same root, and the next write stores version 2", async () => {
    // Owner 2026-10-25 (five-choice network card): the v1 names are migrated once, explicitly, never matched as aliases.
    const v1 = {
      version: 1,
      grants: [
        { scope: "workspace", origin: "shell", workspaceRoot: projectRoot, ...github, network: "public", grantedAt: "2026-10-19T00:00:00Z" },
        { scope: "always", origin: "terminal", host: "crates.io", port: 443, grantedAt: "2026-10-19T00:00:01Z" },
      ],
    };
    writeFileSync(file, JSON.stringify(v1));
    const store = new EgressGrantStore(file);
    expect(await store.listPersistent()).toEqual([
      { scope: "project", origin: "shell", projectRoot, ...github, network: "public", grantedAt: "2026-10-19T00:00:00Z" },
      { scope: "always", origin: "terminal", host: "crates.io", port: 443, network: "public", grantedAt: "2026-10-19T00:00:01Z" },
    ]);
    expect(await store.matchingScope(subject, github, matchingScopes)).toBe("project");
    // Reading alone does not rewrite the file; the next write does, as version 2.
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(v1);
    await store.grant("always", ALL, subject, { host: "pypi.org", port: 443 }, new Date("2026-10-19T02:00:00.000Z"));
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      version: 2,
      grants: [
        { scope: "project", origin: "shell", projectRoot, ...github, network: "public", grantedAt: "2026-10-19T00:00:00Z" },
        { scope: "always", origin: "terminal", host: "crates.io", port: 443, network: "public", grantedAt: "2026-10-19T00:00:01Z" },
        { scope: "always", origin: "shell", host: "pypi.org", port: 443, network: "public", grantedAt: "2026-10-19T02:00:00.000Z" },
      ],
    });
  });

  it.each([null, "reserved", "unknown", 1])("refuses an explicit invalid stored class %s", async (network) => {
    writeFileSync(file, JSON.stringify({ version: 2, grants: [{ scope: "always", origin: "shell", ...github, network, grantedAt: "2026-10-19T00:00:00Z" }] }));
    await expect(new EgressGrantStore(file).matchingScope(subject, github, matchingScopes)).rejects.toThrow(/invalid network class/u);
    await expect(new EgressGrantStore(file).grant("once", ALL, subject, { ...github, network } as never)).rejects.toThrow(/invalid network class/u);
  });

  it.each(["local", "unverified"] as const)("refuses to persist a %s approval even if a caller offers Always", async (network) => {
    await expect(new EgressGrantStore(file).grant("always", ALL, subject, { ...github, network })).rejects.toThrow(/scope cannot cover this network class/u);
  });

  it.each(["public", "local", "unverified"] as const)("keeps an explicit recorded %s class without widening persistent eligibility", async (network) => {
    const recorded = { scope: "always" as const, origin: "shell" as const, ...github, network, grantedAt: "2026-10-19T00:00:00Z" };
    writeFileSync(file, JSON.stringify({ version: 2, grants: [recorded] }));
    const store = new EgressGrantStore(file);
    expect(await store.listPersistent()).toEqual([recorded]);
    for (const judged of ["public", "local", "unverified"] as const) {
      expect(await store.matchingScope(subject, { ...github, network: judged }, matchingScopes)).toBe(network === "public" && judged === "public" ? "always" : undefined);
    }
    expect(await store.revoke(recorded)).toEqual({ removed: true, tokens: [] });
  });

  it("records each scope where it belongs and matches only that subject", async () => {
    const store = new EgressGrantStore(file);
    await store.grant("once", ALL, subject, github);
    expect(await store.matchingScope(subject, github, matchingScopes)).toBe("once");
    expect(await store.matchingScope({ ...subject, token: "2".repeat(32) }, github, matchingScopes)).toBeUndefined();
    expect(await store.matchingScope(subject, { host: "github.com", port: 22 }, matchingScopes)).toBeUndefined();

    await store.grant("session", ALL, subject, { host: "registry.npmjs.org", port: 443 });
    expect(await store.matchingScope({ ...subject, token: "3".repeat(32) }, { host: "registry.npmjs.org", port: 443 }, matchingScopes))
      .toBe("session");
    expect(await store.matchingScope({ ...subject, token: "3".repeat(32), sessionId: "session-2" }, { host: "registry.npmjs.org", port: 443 }, matchingScopes))
      .toBeUndefined();

    await store.grant("project", ALL, subject, { host: "pypi.org", port: 443 }, new Date("2026-10-19T01:02:03.000Z"));
    await store.grant("always", ALL, subject, { host: "example.com", port: 443 }, new Date("2026-10-19T01:02:04.000Z"));
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      version: 2,
      grants: [
        { scope: "project", origin: "shell", projectRoot, host: "pypi.org", port: 443, network: "public", grantedAt: "2026-10-19T01:02:03.000Z" },
        { scope: "always", origin: "shell", host: "example.com", port: 443, network: "public", grantedAt: "2026-10-19T01:02:04.000Z" },
      ],
    });
    const elsewhere = { token: "4".repeat(32), sessionId: undefined, projectRoot: join(dir, "other"), origin: "shell" as const };
    expect(await store.matchingScope(elsewhere, { host: "pypi.org", port: 443 }, matchingScopes)).toBeUndefined();
    expect(await store.matchingScope(elsewhere, { host: "example.com", port: 443 }, matchingScopes)).toBe("always");
    expect(await store.matchingScope({ ...elsewhere, projectRoot: `${subject.projectRoot}/` }, { host: "pypi.org", port: 443 }, matchingScopes))
      .toBe("project");
  });

  it("forgets a released call's Allow once hosts", async () => {
    const store = new EgressGrantStore(file);
    await store.grant("once", ALL, subject, github);
    store.releaseToken(subject.token);
    expect(await store.matchingScope(subject, github, matchingScopes)).toBeUndefined();
  });

  it("refuses a scope that was not offered or that the subject cannot hold, and a non-canonical destination", async () => {
    const store = new EgressGrantStore(file);
    await expect(store.grant("always", ["once", "session"], subject, github)).rejects.toThrow(/was not offered/u);
    await expect(store.grant("session", ALL, { ...subject, sessionId: undefined }, github))
      .rejects.toThrow(/no session/u);
    await expect(store.grant("project", ALL, { ...subject, projectRoot: undefined }, github))
      .rejects.toThrow(/no project/u);
    await expect(store.grant("once", ALL, subject, { host: "GitHub.com", port: 443 })).rejects.toThrow(/not canonical/u);
    await expect(store.grant("once", ALL, subject, { host: "github.com", port: 70_000 })).rejects.toThrow(/invalid port/u);
    await expect(store.grant("forever" as never, ALL, subject, github)).rejects.toThrow(/unknown scope/u);
  });

  it("lists and revokes persistent grants", async () => {
    const store = new EgressGrantStore(file);
    await store.grant("project", ALL, subject, github);
    await store.grant("always", ALL, subject, github);
    expect((await store.listPersistent()).map((g) => g.scope)).toEqual(["project", "always"]);
    expect((await store.revoke({ scope: "project", origin: "shell", host: "github.com", port: 443, projectRoot: canonicalizePathForMatch(join(dir, "other")) })).removed)
      .toBe(false);
    expect((await store.revoke({ scope: "project", origin: "shell", host: "github.com", port: 443, projectRoot })).removed)
      .toBe(true);
    expect(await store.matchingScope(subject, github, matchingScopes)).toBe("always");
    expect((await store.revoke({ scope: "always", origin: "terminal", host: "github.com", port: 443 })).removed).toBe(false);
    expect((await store.revoke({ scope: "always", origin: "shell", host: "github.com", port: 443 })).removed).toBe(true);
    expect(await store.matchingScope(subject, github, matchingScopes)).toBeUndefined();
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ version: 2, grants: [] });
  });

  it.each([false, true])("reconciles a failed revocation with the file (rename committed: %s)", async committed => {
    const store = new EgressGrantStore(file);
    await store.grant("always", ALL, subject, github);
    const arrived = deferred<void>();
    const finishWrite = deferred<void>();
    const failure = new Error("could not write grants");
    const writeFile = featureNamespace.writeAuthorityFileAtomicAtPath;
    const writer = vi.spyOn(featureNamespace, "writeAuthorityFileAtomicAtPath").mockImplementationOnce(async (...args) => {
      arrived.resolve();
      await finishWrite.promise;
      if (committed) await writeFile(...args);
      throw failure;
    });
    const pending = store.revoke({ ...github, scope: "always", origin: "shell" }).catch(error => error);
    try {
      await arrived.promise;
      expect(store.matchingLoadedScope(subject, github, ALL)).toBeUndefined();
    } finally {
      finishWrite.resolve();
      await pending;
      writer.mockRestore();
    }
    // A removal whose rename landed is a completed revoke that reports its failed durability step; otherwise the failure stands.
    expect(await pending).toEqual(committed ? { removed: true, tokens: [], durabilitySyncFailed: true } : failure);
    expect(store.matchingLoadedScope(subject, github, ALL)).toBe(committed ? undefined : "always");
  });

  it("proves a landed revoke inside its queue task, before a queued write can rename over it", async () => {
    const store = new EgressGrantStore(file);
    const other = { host: "example.com", port: 443 };
    await store.grant("always", ALL, subject, github);
    store.noteUse("always", subject, github);
    const failure = new Error("directory sync failed");
    const writeFile = featureNamespace.writeAuthorityFileAtomicAtPath;
    const writer = vi.spyOn(featureNamespace, "writeAuthorityFileAtomicAtPath").mockImplementationOnce(async (...args) => {
      await writeFile(...args);
      throw failure;
    });
    // The revoke's caller resumes only after the next queued write has renamed its own body into place.
    const queue = store as unknown as { writes: <T>(task: () => Promise<T>) => Promise<T> };
    const original = queue.writes;
    let second: Promise<unknown> | undefined;
    queue.writes = <T>(task: () => Promise<T>): Promise<T> => {
      queue.writes = original;
      return original(task).catch(async (error: unknown) => {
        await second;
        throw error;
      });
    };
    try {
      const revoking = store.revoke({ ...github, scope: "always", origin: "shell" }).catch(error => error);
      second = store.grant("always", ALL, subject, other);
      const result = await revoking;
      await second;
      expect(JSON.parse(readFileSync(file, "utf8")).grants).toEqual([expect.objectContaining(other)]);
      expect(result).toEqual({ removed: true, tokens: [subject.token], durabilitySyncFailed: true });
    } finally {
      queue.writes = original;
      writer.mockRestore();
    }
  });

  it("still rejects a failed write that removed nothing, although the file already holds its unchanged body", async () => {
    const store = new EgressGrantStore(file);
    await store.grant("always", ALL, subject, github);
    const failure = new Error("could not write grants");
    const writer = vi.spyOn(featureNamespace, "writeAuthorityFileAtomicAtPath").mockRejectedValueOnce(failure);
    try {
      expect(await store.revoke({ ...github, host: "example.com", scope: "always", origin: "shell" }).catch(error => error)).toBe(failure);
    } finally {
      writer.mockRestore();
    }
    expect(store.matchingLoadedScope(subject, github, ALL)).toBe("always");
  });

  it("returns a revoked grant's uses when its rename landed in a gated home but the sync failed", async () => {
    const home = join(realpathSync(dir), ".ave");

    setAveHomeConfigurationOwner({ hasSingleInstanceLock: () => true });
    setFixtureOwner(dir);
    vi.stubEnv("AVE_HOME", home);
    const open = fs.open;
    let syncFailure: { mockRestore(): void } | undefined;
    try {
      const privacy = ensureAveHomePrivate(home);
      expect(privacy.enforcement).not.toBe("none");
      migrateAveHomeConfiguration(home, privacy);
      homeTrust.evaluateAveHomeTrustAtBoot(home);
      const path = egressGrantFilePath();
      const store = new EgressGrantStore(path);
      const other = { host: "example.com", port: 443 };
      await store.grant("always", ALL, subject, github);
      await store.grant("always", ALL, subject, other);
      expect(homeTrust.readAveHomeInputSync(path).status).toBe("trusted");
      store.noteUse("always", subject, github);
      // POSIX fails the parent-directory sync after the rename. Windows syncs no directory, so its rename reports a failure after landing.
      syncFailure = process.platform === "win32"
        ? failAfterRenameLands(path)
        : vi.spyOn(fs, "open").mockImplementation(async (...args: Parameters<typeof open>) => {
          if (args[0] === dirname(path) && args[1] === "r") throw new Error("directory sync failed");
          return open(...args);
        });
      const result = await store.revoke({ ...github, scope: "always", origin: "shell" }).catch(error => error);
      syncFailure.mockRestore();
      syncFailure = undefined;
      expect(JSON.parse(readFileSync(path, "utf8")).grants).toEqual([expect.objectContaining(other)]);
      expect(result).toEqual({ removed: true, tokens: [subject.token], durabilitySyncFailed: true });
      expect(await store.matchingScope(subject, github, ALL)).toBeUndefined();
      if (process.platform === "win32") {
        // A rename that reports failure cannot say whether it landed, so the write stays uncommitted and the file awaits review.
        expect(homeTrust.readAveHomeInputSync(path)).toMatchObject({ status: "untrusted", reason: "changed" });
      } else {
        // The rename landed and only the directory sync failed: the write is committed, so the rest of the store keeps working.
        expect(await store.listPersistent()).toEqual([expect.objectContaining({ ...other, scope: "always" })]);
        expect(await store.matchingScope(subject, other, ALL)).toBe("always");
        expect(homeTrust.readAveHomeInputSync(path).status).toBe("trusted");
        const later = { host: "pypi.org", port: 443 };
        await store.grant("always", ALL, subject, later);
        expect(await store.matchingScope(subject, later, ALL)).toBe("always");
      }
    } finally {
      syncFailure?.mockRestore();
      setAveHomeConfigurationOwner(undefined);
      homeTrust._resetAveHomeTrustForTest();
      _resetAveHomePrivacyForTest();
      vi.unstubAllEnvs();
    }
  });

  it.each([
    ["invalid JSON", "{", /invalid JSON/u],
    ["a top-level array", "[]", /not an object/u],
    ["an unknown field", JSON.stringify({ version: 2, grants: [], extra: true }), /unknown field extra/u],
    ["another version", JSON.stringify({ version: 3, grants: [] }), /unsupported version 3/u],
    ["a once grant", JSON.stringify({ version: 2, grants: [{ scope: "once", host: "a.com", port: 1, grantedAt: "2026-10-19T00:00:00Z" }] }), /neither project nor always/u],
    ["a relative project root", JSON.stringify({ version: 2, grants: [{ scope: "project", origin: "shell", projectRoot: "work", host: "a.com", port: 1, grantedAt: "2026-10-19T00:00:00Z" }] }), /absolute, normalised projectRoot/u],
    ["an always grant with a project root", JSON.stringify({ version: 2, grants: [{ scope: "always", origin: "shell", projectRoot: "/w", host: "a.com", port: 1, grantedAt: "2026-10-19T00:00:00Z" }] }), /always grant with a projectRoot/u],
    ["an upper-case host", JSON.stringify({ version: 2, grants: [{ scope: "always", origin: "shell", host: "A.com", port: 1, grantedAt: "2026-10-19T00:00:00Z" }] }), /not canonical/u],
    ["a bad port", JSON.stringify({ version: 2, grants: [{ scope: "always", origin: "shell", host: "a.com", port: "1", grantedAt: "2026-10-19T00:00:00Z" }] }), /invalid port/u],
    ["a bad timestamp", JSON.stringify({ version: 2, grants: [{ scope: "always", origin: "shell", host: "a.com", port: 1, grantedAt: "yesterday" }] }), /invalid grantedAt/u],
    ["a grant without an origin", JSON.stringify({ version: 2, grants: [{ scope: "always", host: "a.com", port: 1, grantedAt: "2026-10-19T00:00:00Z" }] }), /origin that is neither shell nor terminal/u],
    ["a grant with an unknown origin", JSON.stringify({ version: 2, grants: [{ scope: "always", origin: "worker", host: "a.com", port: 1, grantedAt: "2026-10-19T00:00:00Z" }] }), /origin that is neither shell nor terminal/u],
    ["a project grant from a terminal", JSON.stringify({ version: 2, grants: [{ scope: "project", origin: "terminal", projectRoot: "/w", host: "a.com", port: 1, grantedAt: "2026-10-19T00:00:00Z" }] }), /project grant not made by a shell call/u],
    // No silent alias across the v1 -> v2 rename (owner 2026-10-25, five-choice network card): a v2 file never accepts the old names, a v1 file never the new ones.
    ["a v2 workspace grant", JSON.stringify({ version: 2, grants: [{ scope: "workspace", origin: "shell", projectRoot: "/w", host: "a.com", port: 1, grantedAt: "2026-10-19T00:00:00Z" }] }), /neither project nor always/u],
    ["a v2 grant with a workspaceRoot", JSON.stringify({ version: 2, grants: [{ scope: "always", origin: "shell", workspaceRoot: "/w", host: "a.com", port: 1, grantedAt: "2026-10-19T00:00:00Z" }] }), /unknown field workspaceRoot/u],
    ["a v2 conversation grant", JSON.stringify({ version: 2, grants: [{ scope: "conversation", origin: "shell", host: "a.com", port: 1, grantedAt: "2026-10-19T00:00:00Z" }] }), /neither project nor always/u],
    ["a v1 project grant", JSON.stringify({ version: 1, grants: [{ scope: "project", origin: "shell", projectRoot: "/w", host: "a.com", port: 1, grantedAt: "2026-10-19T00:00:00Z" }] }), /v2 field projectRoot in a v1 file/u],
    ["a v1 project scope", JSON.stringify({ version: 1, grants: [{ scope: "project", origin: "shell", workspaceRoot: "/w", host: "a.com", port: 1, grantedAt: "2026-10-19T00:00:00Z" }] }), /v2 scope project in a v1 file/u],
    ["a v1 conversation grant", JSON.stringify({ version: 1, grants: [{ scope: "conversation", origin: "shell", host: "a.com", port: 1, grantedAt: "2026-10-19T00:00:00Z" }] }), /neither project nor always/u],
    ["a grant with an unknown field", JSON.stringify({ version: 2, grants: [{ scope: "always", origin: "shell", host: "a.com", port: 1, grantedAt: "2026-10-19T00:00:00Z", note: "x" }] }), /unknown field note/u],
  ])("refuses a grant file with %s instead of reading it as empty", async (_label, content, problem) => {
    writeFileSync(file, content);
    const store = new EgressGrantStore(file);
    const read = store.matchingScope(subject, github, matchingScopes);
    await expect(read).rejects.toBeInstanceOf(EgressGrantFileError);
    await expect(store.listPersistent()).rejects.toThrow(problem);
    // A write never replaces a file it could not read.
    await expect(store.grant("always", ALL, subject, github)).rejects.toThrow(problem);
    expect(readFileSync(file, "utf8")).toBe(content);
  });
});

describe("session grants and what a revoke closes", () => {
  it("lists and revokes This session grants", async () => {
    const store = new EgressGrantStore(file);
    await store.grant("session", ALL, subject, github, new Date("2026-10-19T03:00:00.000Z"));
    expect(store.listSession()).toEqual([
      { scope: "session", sessionId: "session-1", host: "github.com", port: 443, network: "public", grantedAt: "2026-10-19T03:00:00.000Z" },
    ]);
    expect((await store.revoke({ scope: "session", sessionId: "session-2", host: "github.com", port: 443 })).removed).toBe(false);
    expect((await store.revoke({ scope: "session", sessionId: "session-1", host: "github.com", port: 443 })).removed).toBe(true);
    expect(store.listSession()).toEqual([]);
    expect(await store.matchingScope({ ...subject, token: "9".repeat(32) }, github, matchingScopes)).toBeUndefined();
  });

  it("drops only the ended session's grants and uses when its conversation is deleted", async () => {
    const store = new EgressGrantStore(file);
    const otherSession = { ...subject, token: "7".repeat(32), sessionId: "session-2" };
    await store.grant("session", ALL, subject, github, new Date("2026-10-25T01:00:00.000Z"));
    await store.grant("session", ALL, subject, { host: "pypi.org", port: 443 }, new Date("2026-10-25T01:00:01.000Z"));
    await store.grant("session", ALL, otherSession, github, new Date("2026-10-25T01:00:02.000Z"));
    await store.grant("always", ALL, subject, { host: "example.com", port: 443 });
    store.noteUse("session", subject, github);
    store.noteUse("session", otherSession, github);

    const dropped = store.releaseSessions((id) => id === "session-1");
    expect(dropped.map((g) => g.host).sort()).toEqual(["github.com", "pypi.org"]);
    expect(store.listSession()).toEqual([
      { scope: "session", sessionId: "session-2", host: "github.com", port: 443, network: "public", grantedAt: "2026-10-25T01:00:02.000Z" },
    ]);
    expect(await store.matchingScope({ ...subject, token: "8".repeat(32) }, github, matchingScopes)).toBeUndefined();
    expect(await store.matchingScope({ ...subject, token: "8".repeat(32) }, { host: "example.com", port: 443 }, matchingScopes)).toBe("always");
    expect(await store.matchingScope({ ...otherSession, token: "8".repeat(32) }, github, matchingScopes)).toBe("session");
    // The dropped grant's uses are gone; the other session's are kept for its own revoke.
    expect((await store.revoke({ scope: "session", sessionId: "session-1", host: "github.com", port: 443 })).tokens).toEqual([]);
    expect((await store.revoke({ scope: "session", sessionId: "session-2", host: "github.com", port: 443 })).tokens).toEqual([otherSession.token]);
    expect(store.releaseSessions((id) => id === "session-unknown")).toEqual([]);
  });

  it("hands back the live calls a revoked grant let through, and forgets released ones", async () => {
    const store = new EgressGrantStore(file);
    const other = { ...subject, token: "2".repeat(32) };
    const ended = { ...subject, token: "3".repeat(32) };
    await store.grant("project", ALL, subject, github);
    for (const s of [subject, other, ended]) store.noteUse("project", s, github);
    store.noteUse("always", subject, github);
    store.noteUse("once", subject, github);
    store.releaseToken(ended.token);
    const { removed, tokens } = await store.revoke({ scope: "project", origin: "shell", projectRoot, host: "github.com", port: 443 });
    expect(removed).toBe(true);
    expect([...tokens].sort()).toEqual([subject.token, other.token].sort());
    // The always grant's use is its own.
    expect((await store.revoke({ scope: "always", origin: "shell", host: "github.com", port: 443 })).tokens).toEqual([subject.token]);
  });
});

describe("shell domain grants in the running process", () => {
  it("persists Always for later calls", async () => {
    const { openEgressInvocation } = await import("../egress-invocations.js");
    const { createEgressAskRuntimeCallback, listEgressGrants, revokeEgressGrant } = await import("../egress-runtime.js");
    const owner = { kind: "shell" as const, toolName: "bash" as const, toolUseId: undefined,
      context: { sessionId: "domain-session", workspaceRoot: dir, approvalSurface: "interactive" as const } };
    const first = openEgressInvocation(owner);
    const second = openEgressInvocation(owner);
    const requests: unknown[] = [];
    const permissionManager = new PermissionManager(join(dir, "permissions.json"));
    permissionManager.setMode("strict");
    const callback = createEgressAskRuntimeCallback({ permissionManager, approvalGate: { requestAndWait: answeringRequestAndWait((request: ApprovalRequestInput) => {
      requests.push(request);
      return { requestId: request.id, choice: "allow-once", egressScope: "always" };
    }) }, shellAskEnabled: () => true });
    const destination = { host: "downloads.example.com", port: 443 };
    const target = { scope: "always" as const, origin: "shell" as const, ...destination, network: "public" as const };
    const ask = async (token: string) => {
      const who = { attributionKey: token, identity: "listener" as const };
      const byName = await callback(destination, { ...who, phase: "name" });
      return byName === true ? callback(destination, { ...who, phase: "resolved", addresses: ["93.184.215.14"], resolution: "pinned" }) : byName;
    };
    setWorkerEgressAllowlists({ byExtension: new Map(), modelEndpointHosts: [] });
    try {
      await revokeEgressGrant(target);
      expect(await ask(first.token)).toBe(true);
      expect(requests).toEqual([expect.objectContaining({
        // Owner 2026-10-25 (five-choice network card): the shell card offers once, session, project and always (with Deny); the ip2 once/always cap is gone.
        kind: "egress-host", egressHost: expect.objectContaining({ scopes: ["once", "session", "project", "always"] }),
      })]);
      expect(await listEgressGrants()).toContainEqual(expect.objectContaining(target));
      first.release();
      expect(await ask(second.token)).toBe(true);
      expect(requests).toHaveLength(1);
      expect((await revokeEgressGrant(target)).removed).toBe(true);
    } finally {
      await revokeEgressGrant(target);
      first.release(); second.release();
    }
  });

  it("closes a socket when a revoke fails after its rename removed the grant", async () => {
    const { openEgressInvocation } = await import("../egress-invocations.js");
    const { createEgressAskRuntimeCallback, listEgressGrants, revokeEgressGrant } = await import("../egress-runtime.js");
    const destination = { host: "sync-failure.example.com", port: 443 };
    const target = { ...destination, scope: "always", origin: "shell", network: "public" } as const;
    const permissionManager = new PermissionManager(join(dir, "permissions.json"));
    const callback = createEgressAskRuntimeCallback({
      permissionManager, shellAskEnabled: () => true,
      approvalGate: { requestAndWait: answeringRequestAndWait(() => ({ choice: "allow-once", egressScope: "always" })) },
    });
    const invocation = openEgressInvocation({ kind: "shell", toolName: "bash", toolUseId: undefined,
      context: { sessionId: "domain-session", workspaceRoot: dir, approvalSurface: "interactive" } });
    const server = createServer();
    const listening = once(server, "listening");
    server.listen(0, "127.0.0.1");
    await listening;
    const peer = once(server, "connection");
    const socket = connect((server.address() as AddressInfo).port, "127.0.0.1");
    const closed = once(socket, "close");
    const [serverSocket] = await peer;
    const close = vi.spyOn(osSandbox, "closeEgressConnections").mockImplementation((tokens, host, port) => {
      if (!tokens.includes(invocation.token) || host !== destination.host || port !== destination.port) return 0;
      socket.destroy();
      return 1;
    });
    const path = egressGrantFilePath();
    const open = fs.open;
    try {
      expect(await callback(destination, { attributionKey: invocation.token, identity: "listener", phase: "resolved",
        addresses: ["93.184.215.14"], resolution: "pinned" })).toBe(true);
      // POSIX fails the parent-directory sync after the rename. Windows syncs no directory, so its rename reports a failure after landing.
      const syncFailure = process.platform === "win32"
        ? failAfterRenameLands(path)
        : vi.spyOn(fs, "open").mockImplementation(async (...args: Parameters<typeof open>) => {
          if (args[0] === dirname(path) && args[1] === "r") throw new Error("directory sync failed");
          return open(...args);
        });
      let result: unknown;
      try {
        result = await revokeEgressGrant(target).catch(error => error);
      } finally {
        syncFailure.mockRestore();
      }
      expect(JSON.parse(readFileSync(path, "utf8")).grants).not.toContainEqual(expect.objectContaining(target));
      expect(close).toHaveBeenCalledWith([invocation.token], destination.host, destination.port);
      await closed;
      expect(result).toEqual({ removed: true, closed: 1, durabilitySyncFailed: true });
      expect(await listEgressGrants()).not.toContainEqual(expect.objectContaining(target));
    } finally {
      close.mockRestore();
      socket.destroy();
      serverSocket.destroy();
      server.close();
      invocation.release();
    }
  });
});

describe("destination networks", () => {
  it.each([
    ["github.com", "public"], ["8.8.8.8", "public"], ["2606:4700::1111", "public"],
    ["127.0.0.1", "local"], ["::1", "local"], ["localhost", "local"], ["api.localhost", "local"],
    ["10.0.0.1", "local"], ["172.16.5.5", "local"], ["192.168.0.1", "local"], ["100.64.1.1", "local"], ["fd12::1", "local"],
    ["169.254.169.254", "reserved"], ["fe80::1", "reserved"], ["0.0.0.0", "reserved"], ["::", "reserved"],
    ["224.0.0.1", "reserved"], ["255.255.255.255", "reserved"], ["168.63.129.16", "reserved"], ["fd00:ec2::254", "reserved"],
    ["64:ff9b::a9fe:a9fe", "reserved"], ["fec0::1", "local"],
    ["nas.local", "local"], ["localhost.localdomain", "local"], ["ip6-localhost", "local"], ["router.home.arpa", "local"],
  ] as const)("%s is %s", (host, network) => {
    expect(egressDestinationNetwork(host)).toBe(network);
  });

  it.each([
    ["files.corp.example", ["10.1.2.3"], "local"],
    ["mixed.example", ["93.184.215.14", "192.168.1.5"], "local"],
    ["v6.example", ["fec0::5"], "local"],
    ["meta.example", ["93.184.215.14", "169.254.169.254"], "reserved"],
    ["example.com", ["93.184.215.14"], "public"],
  ] as const)("judges %s by what it resolved to (%j): %s", (host, addresses, network) => {
    expect(egressDestinationNetwork(host, addresses)).toBe(network);
  });

  it("refuses a resolved address that is not an IP address", () => {
    expect(() => egressDestinationNetwork("example.com", ["example.org"])).toThrow(/not an IP address/u);
  });

  it("caps the scopes for a local destination and offers none for a reserved one", () => {
    expect(egressScopesForNetwork(ALL, "public")).toEqual(ALL);
    expect(egressScopesForNetwork(ALL, "local")).toEqual(["once", "session"]);
    expect(egressScopesForNetwork(ALL, "reserved")).toEqual([]);
  });
});

describe("destination canonicalisation", () => {
  it("canonicalises hosts the way the sandbox runtime compares them", () => {
    expect(canonicalEgressHost("GitHub.COM.")).toBe("github.com");
    expect(canonicalEgressHost("[::1]")).toBe("::1");
    expect(canonicalEgressHost("::ffff:127.0.0.1")).toBe("127.0.0.1");
    expect(canonicalEgressHost("2130706433")).toBe("127.0.0.1");
    expect(canonicalEgressHost("")).toBeUndefined();
    expect(canonicalEgressHost("exa mple.com")).toBeUndefined();
    expect(canonicalEgressHost("a".repeat(254))).toBeUndefined();
  });

  it("accepts only integer ports 1-65535", () => {
    expect([1, 443, 65535].every(isValidEgressPort)).toBe(true);
    expect([0, 65536, 1.5, "443", undefined].some(isValidEgressPort)).toBe(false);
  });
});

describe("identity strength and the scopes it allows", () => {
  it("is kernel-channel on macOS and Linux and shared on Windows, which caps grants at This session", () => {
    const original = process.platform;
    try {
      setProcessPlatform("win32");
      expect(egressIdentityStrength("shell")).toBe("shared");
      expect(egressIdentityStrength("extension")).toBe("shared");
      for (const platform of ["darwin", "linux"] as const) {
        setProcessPlatform(platform);
        expect(egressIdentityStrength("shell")).toBe("kernel-channel");
        expect(egressIdentityStrength("extension")).toBe("kernel-channel");
      }
    } finally {
      setProcessPlatform(original);
    }
    expect(egressGrantScopesFor("kernel-channel")).toEqual(ALL);
    expect(egressGrantScopesFor("shared")).toEqual(["once", "session"]);
    expect(maxEgressGrantScope("kernel-channel")).toBe("always");
    expect(maxEgressGrantScope("shared")).toBe("session");
  });

  it("is shared on macOS when the session allows every Unix socket (the proxy's own sockets included)", () => {
    const original = process.platform;
    try {
      setProcessPlatform("darwin");
      noteSandboxUnixSocketPolicy(true);
      expect(egressIdentityStrength("shell")).toBe("shared");
      setProcessPlatform("linux");
      noteSandboxUnixSocketPolicy(true);
      // Linux wraps hide the proxy's socket directory whatever the flag says.
      expect(egressIdentityStrength("shell")).toBe("kernel-channel");
    } finally {
      noteSandboxUnixSocketPolicy(false);
      setProcessPlatform(original);
    }
  });
});

describe("worker egress lists", () => {
  it("gives a worker its own extension's domains and the model endpoints, never another extension's", () => {
    // Bare names cover their subdomains too, as the shared allowlist did (normalizeEgressUnion).
    setWorkerEgressAllowlists({
      byExtension: new Map([
        ["ext_a", ["api.a.example", "*.cdn.a.example"]],
        ["ext_b", ["api.b.example"]],
      ]),
      modelEndpointHosts: ["models.example"],
    });
    expect(workerEgressAllowedDomains("ext_a")).toEqual([
      "api.a.example", "*.api.a.example", "*.cdn.a.example", "models.example", "*.models.example",
    ]);
    expect(workerEgressAllowedDomains("ext_a")).not.toContain("api.b.example");
    expect(workerEgressAllowedDomains("ext_unknown")).toEqual(["models.example", "*.models.example"]);
    expect(workerEgressAllowedDomains(undefined)).toEqual(["models.example", "*.models.example"]);
    setWorkerEgressAllowlists({ byExtension: new Map(), modelEndpointHosts: [] });
    expect(workerEgressAllowedDomains("ext_a")).toEqual([]);
  });
});
