import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, win32 } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { requireMxcCapability } from "../../__tests__/support/mxc-capability.js";
import { quotePowerShell } from "../../__tests__/support/powershell-literal.js";
import { removeLinksUnder } from "../../__tests__/support/tmp-dir-teardown.js";
import { admitMxcLists, rankAdmittedMxcLists, rankMxcLists } from "../../__tests__/support/mxc-policy-rows.js";
import type { MxcShellPolicyLists } from "../../tools/mxc-shell-launch.js";
import { observeMxcShellFilesystem, shellPolicyModel } from "../../tools/mxc-shell-launch.js";
import { _powerShellMxcFilesystemForTest } from "../../tools/shell-tools.js";
import { enclosingGitMetadataRows } from "../enclosing-repository-policy.js";
import * as gitDiscovery from "../mxc-git-discovery.js";
import { t } from "../../i18n/index.js";
import { configureHostResources } from "../../main/host-resources.js";
import { localFs, withLocalityDecision } from "../../shared/local-path-io.js";
import * as policyHome from "../../shared/policy-home.js";
import * as facts from "../../shared/windows-path-facts.js";
import { windowsSystemRoot } from "../../shared/windows-system-path.js";
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";
import { admitMxcExtensionFilesystem, getBuiltinShellReadPolicy, getDefaultSensitiveWriteDenyPaths, getProtectedReadDenyFloor } from "../os-sandbox.js";
import { buildMandatorySandboxWritePolicy } from "../sandbox-write-policy.js";
import { assertMxcDenyOutcomes, buildMxcShellRequest, isWindowsPathAtOrUnder, mxcRequestArgs, openMxcRequestTransport, powerShellMxcCommandLine, rankMxcFilesystem, resolveHostWxcExecPath, type MxcDenyException, type MxcDirectoryEntry, type MxcFilesystemGrants, type MxcWatchedRow } from "../mxc-windows.js";
import { SENSITIVE_PATH_PATTERNS } from "../sensitive-paths.js";
import { consumeObligations } from "../admitted-obligation.js";
import { claimMxcWatchedRows, listWatchedQuarantine, WATCHED_ROW_VIOLATION } from "../windows-watched-rows.js";

afterEach(() => vi.restoreAllMocks());

function withMxcWorkspace(run: (root: string) => void): void {
  configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "mxc-denies-")));
  try {
    run(root);
  } finally {
    // A forced recursive removal stops silently at a junction whose target it already removed.
    removeLinksUnder(root);
    rmSync(root, { recursive: true, force: true });
  }
}

// The watched row the ranker records for an absent name whose nearest existing folder is `anchor`.
function watchedUnder(anchor: string): (path: string) => MxcWatchedRow {
  const [pinned] = facts.pinWindowsPaths([anchor]);
  const { volumeSerial, fileId } = pinned ?? {};
  if (typeof volumeSerial !== "string" || typeof fileId !== "string") throw new Error("The anchor has no identity");
  return path => ({ path, anchor, volumeSerial, fileId });
}

describe("missing deny parents", () => {
  const root = String.raw`C:\Users\alice\work`;
  const policy = (denies: string[]) => ({ allowWrite: [root], allowRead: [], denyRead: denies, denyWrite: [], protectedFloor: [] });
  const exists = (path: string) => isWindowsPathAtOrUnder(root, path);

  it.runIf(process.platform === "win32")("raises admitted nested denies and preserves a superset of their denied paths", () => {
    withMxcWorkspace((workspace) => {
      const original = [join(workspace, "a", "b", ".ssh"), join(workspace, "a", "other")];
      const grants = rankAdmittedMxcLists({ ...policy(original), allowWrite: [workspace] });
      expect(grants.denied).toEqual([join(workspace, "a")]);
      for (const deny of original) for (const probe of [deny, win32.join(deny, "child"), win32.join(deny.toUpperCase(), "future", "secret")]) {
        expect(grants.denied.some((raised) => isWindowsPathAtOrUnder(probe, raised)), probe).toBe(true);
      }
    });
  });

  it("watches protected names under a missing parent at their own paths and denies the missing root-level name", () => {
    const carrier = win32.join(root, ".ave");
    const agents = win32.join(root, ".agents");
    const children = [win32.join(carrier, "commands"), win32.join(carrier, "hooks")];
    const required = [agents, ...children];
    const rows = { ...policy([]), denyWrite: required, requiredWriteDenies: required };
    expect(rankMxcLists(rows, exists)).toEqual({ readwrite: [root], readonly: [], denied: [agents], watched: children });
    expect(rankMxcLists(rows, (path) => exists(path) || path === carrier)).toEqual({
      readwrite: [root], readonly: [], denied: required,
    });
    expect(rankMxcLists(rows, (path) => exists(path) || path === carrier || path === agents)).toEqual({
      readwrite: [root], readonly: [agents], denied: children,
    });
  });

  it("holds absent alternates under an existing objects\\info read-only and keeps every other absent name denied", () => {
    const store = win32.join(root, ".git");
    const info = win32.join(store, "objects", "info");
    const alternates = [win32.join(info, "alternates"), win32.join(info, "http-alternates")];
    const hooks = win32.join(store, "hooks");
    const required = [...alternates, hooks];
    const rows = { ...policy([]), denyWrite: required, requiredWriteDenies: required };
    const repository = (path: string) => exists(path) || isWindowsPathAtOrUnder(info, path);
    expect(rankMxcLists(rows, repository)).toEqual({ readwrite: [root], readonly: alternates, denied: [hooks], watched: alternates });
    expect(rankMxcLists(rows, (path) => repository(path) && path !== info).readonly).toEqual([]);
    const marker = { ...policy([]), denyWrite: [store], requiredWriteDenies: [store] };
    expect(rankMxcLists(marker, exists)).toEqual({ readwrite: [root], readonly: [], denied: [store] });
  });

  it.runIf(process.platform === "win32")("holds an absent config.worktree read-only and watched only on a runtime proven to block creating it", () => {
    withMxcWorkspace((workspace) => {
      const store = join(workspace, ".git");
      const registration = join(store, "worktrees", "linked");
      mkdirSync(registration, { recursive: true });
      const configs = [join(store, "config.worktree"), join(registration, "config.worktree")];
      const orphan = join(store, "modules", "child", "config.worktree");
      const commondir = join(store, "commondir");
      const denyWrite = [...configs, commondir];
      const rows = { ...policy([]), allowWrite: [workspace], denyWrite, requiredWriteDenies: denyWrite, ownWorktreeConfigs: [...configs, orphan] };
      const supported = vi.spyOn(gitDiscovery, "hostSupportsVacantGitRows").mockReturnValue(true);
      const watched = [watchedUnder(store)(configs[0]), watchedUnder(registration)(configs[1])];
      expect(rankAdmittedMxcLists(rows)).toEqual({ readwrite: [workspace], readonly: configs, denied: [commondir], watched });
      expect(rankMxcLists(rows, existsSync)).toEqual({ readwrite: [workspace], readonly: configs, denied: [commondir], watched: configs });
      expect(rankAdmittedMxcLists({ ...rows, denyWrite: [orphan], requiredWriteDenies: [orphan] }).readonly).toEqual([]);
      // A read deny on the same name still wins.
      expect(rankAdmittedMxcLists({ ...rows, denyRead: [configs[0]] }).denied).toContain(configs[0]);
      supported.mockReturnValue(false);
      expect(rankAdmittedMxcLists(rows)).toEqual({ readwrite: [workspace], readonly: [], denied: denyWrite });
      expect(rankMxcLists(rows, existsSync)).toEqual({ readwrite: [workspace], readonly: [], denied: denyWrite });
    });
  });

  it.runIf(process.platform === "win32")("ends in a quarantine violation when a run creates an alternates file the ranking held read-only", async () => {
    const workspace = realpathSync.native(mkdtempSync(join(tmpdir(), "mxc-alternates-")));
    try {
      const info = join(workspace, ".git", "objects", "info");
      mkdirSync(info, { recursive: true });
      const planted = join(info, "alternates");
      const alternates = [planted, join(info, "http-alternates")];
      const rows = { ...policy([]), allowWrite: [workspace], denyWrite: alternates, requiredWriteDenies: alternates };
      const grants = rankAdmittedMxcLists(rows);
      expect(grants.readonly).toEqual(alternates);
      expect(grants.denied).toEqual([]);
      expect(grants.watched).toEqual(alternates.map(watchedUnder(info)));
      const claim = claimMxcWatchedRows(grants.watched ?? [], { commandId: "alternates-created" });
      claim.start();
      // A runtime that lets the read-only name be created, as a launcher stub.
      writeFileSync(planted, String.raw`C:\Users\alice\objects`);
      const notice = await claim.release();
      expect(notice).toContain(WATCHED_ROW_VIOLATION);
      expect(existsSync(planted)).toBe(false);
      expect(listWatchedQuarantine().map(entry => entry.original)).toContain(planted);
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  describe.runIf(process.platform === "win32")("protected read scan of an ordinary repository", () => {
    const initRepository = (path: string): string => {
      mkdirSync(path);
      execFileSync("git", ["init", "-q", "--", path], {
        cwd: path, stdio: "ignore", windowsHide: true, env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "NUL" },
      });
      writeFileSync(join(path, "notes.txt"), "fixture");
      return join(path, ".git");
    };
    const rank = (...roots: string[]) => {
      const mandatory = withLocalityDecision(() => buildMandatorySandboxWritePolicy(roots, undefined, []));
      return rankMxcFilesystem(shellPolicyModel({ ...policy([]), allowWrite: [...mandatory.allowWrite],
        denyWrite: mandatory.denyWrite.map(entry => typeof entry === "string" ? entry : entry.path),
        requiredWriteDenies: mandatory.windowsRequiredWriteDenies }), undefined, { deadline: Number.POSITIVE_INFINITY });
    };
    const namesIn = (store: string) => ["alternates", "http-alternates"].map(name => join(store, "objects", "info", name));

    it("completes without the alternates files, alone or as a second project, and denies .git as a whole", () => {
      withMxcWorkspace((workspace) => {
        const [first, second, plain] = ["first", "second", "plain"].map(name => join(workspace, name)) as [string, string, string];
        const stores = [initRepository(first), initRepository(second)] as const;
        mkdirSync(plain);
        expect([...namesIn(stores[0]), ...namesIn(stores[1])].filter(existsSync)).toEqual([]);
        for (const roots of [[first], [plain, second], [first, second]]) {
          const grants = rank(...roots);
          expect([...grants.readwrite].sort()).toEqual([...roots].sort());
          for (const store of stores.filter(path => roots.includes(win32.dirname(path)))) {
            expect(grants.denied).toContain(store);
            expect(grants.readonly.filter(path => isWindowsPathAtOrUnder(path, store))).toEqual([]);
          }
        }
        // One of the two names present leaves the other absent.
        writeFileSync(namesIn(stores[0])[0] ?? "", "# none\n");
        expect(rank(first).denied).toContain(stores[0]);
      });
    });

    it.each([
      ["a junction in place of the name", ([name]: string[], outside: string) => symlinkSync(outside, name ?? "", "junction"), /link-spelling/u],
      ["a hard link in place of the name", ([name]: string[], outside: string) => linkSync(join(outside, "other.txt"), name ?? ""), /File link equivalence/u],
      ["a junction elsewhere in the project", (_names: string[], outside: string, project: string) =>
        symlinkSync(outside, join(project, "linked"), "junction"), /link or reparse/u],
      ["a hard link elsewhere in the project", (_names: string[], outside: string, project: string) =>
        linkSync(join(outside, "other.txt"), join(project, "linked.txt")), /File link equivalence/u],
    ] as const)("still fails with %s", (_label, prepare, reason) => {
      withMxcWorkspace((workspace) => {
        const project = join(workspace, "project");
        const outside = join(workspace, "outside");
        const store = initRepository(project);
        mkdirSync(outside);
        writeFileSync(join(outside, "other.txt"), "fixture");
        prepare(namesIn(store), outside, project);
        expect(() => rank(project)).toThrow(reason);
      });
    });

    it("still fails when a listed entry is missing or unreadable", () => {
      withMxcWorkspace((workspace) => {
        const project = join(workspace, "project");
        initRepository(project);
        const read = localFs.lstat.bind(localFs);
        for (const answer of [() => undefined, () => { throw new Error("EACCES"); }]) {
          const lstat = vi.spyOn(localFs, "lstat").mockImplementation(((path: { path: string }) =>
            path.path.endsWith("notes.txt") ? answer() : read(path as never)) as never);
          try { expect(() => rank(project)).toThrow(/Listed entry changed|EACCES/u); }
          finally { lstat.mockRestore(); }
        }
      });
    });

    it("scans a folder in place of the name and keeps the whole store denied", () => {
      withMxcWorkspace((workspace) => {
        const project = join(workspace, "project");
        const store = initRepository(project);
        const [name = "", other = ""] = namesIn(store);
        mkdirSync(name);
        mkdirSync(other);
        expect(rank(project).denied).toContain(store);
        rmdirSync(other);
        expect(rank(project).denied).toContain(store);
        linkSync(join(project, "notes.txt"), join(name, "linked.txt"));
        expect(() => rank(project)).toThrow(/File link equivalence/u);
      });
    });
  });

  it.runIf(process.platform === "win32")("records a watched name with its anchor's identity through admission, and holds the outcome to that identity", () => {
    withMxcWorkspace((workspace) => {
      const carrier = join(workspace, ".ave");
      const agents = join(workspace, ".agents");
      const children = [join(carrier, "commands"), join(carrier, "hooks")];
      const required = [agents, ...children];
      const watchedRow = watchedUnder(workspace);
      const rows = { allowWrite: [workspace], allowRead: [], denyRead: [], denyWrite: required, requiredWriteDenies: required, protectedFloor: [] };
      expect(rankAdmittedMxcLists(rows)).toEqual({ readwrite: [workspace], readonly: [], denied: [agents], watched: children.map(watchedRow) });
      expect(existsSync(carrier)).toBe(false);
      const plan = consumeObligations(admitMxcLists(rows), "mxc-launch");
      const denies = plan.filter(entry => entry.polarity.effect === "deny");
      const reach = plan.filter(entry => entry.polarity.effect === "allow");
      const outcome = (watched: MxcFilesystemGrants["watched"]) => ({ denies, patterns: [], outcomes: new Map(), reachable: reach, reach, exceptions: [],
        result: { readwrite: [workspace], readonly: [], denied: [agents], ...(watched === undefined ? {} : { watched }) } });
      const unheld = `Windows sandbox policy left a deny without an outcome: ${children[0]}`;
      expect(() => assertMxcDenyOutcomes(outcome(children.map(watchedRow)))).not.toThrow();
      expect(() => assertMxcDenyOutcomes(outcome(undefined))).toThrow(unheld);
      // The same spellings beneath another directory object, or beneath another anchor path, are not this deny's outcome.
      const other = join(workspace, "other");
      mkdirSync(other);
      const commands = join(carrier, "commands");
      const elsewhere = watchedUnder(other)(commands);
      expect(elsewhere.fileId).not.toBe(watchedRow(commands).fileId);
      expect(() => assertMxcDenyOutcomes(outcome(children.map(path => ({ ...watchedRow(path), fileId: elsewhere.fileId }))))).toThrow(unheld);
      expect(() => assertMxcDenyOutcomes(outcome(children.map(path => ({ ...watchedRow(path), volumeSerial: `${elsewhere.volumeSerial}0` }))))).toThrow(unheld);
      expect(() => assertMxcDenyOutcomes(outcome(children.map(path => ({ ...watchedRow(path), anchor: other }))))).toThrow(unheld);
      // No exception reason stands in for the watched outcome.
      expect(() => assertMxcDenyOutcomes({ ...outcome(undefined),
        exceptions: children.map(row => ({ reason: "watched", row, grant: workspace })) as unknown as MxcDenyException[] }))
        .toThrow("Windows sandbox policy named an unknown deny exception");
      mkdirSync(carrier);
      expect(rankAdmittedMxcLists(rows)).toEqual({ readwrite: [workspace], readonly: [], denied: required });
      mkdirSync(agents);
      expect(rankAdmittedMxcLists(rows)).toEqual({ readwrite: [workspace], readonly: [agents], denied: children });
      const nested = join(workspace, "missing", "deeper", ".agents");
      expect(rankAdmittedMxcLists({ ...rows, denyWrite: [nested], requiredWriteDenies: [nested] }))
        .toEqual({ readwrite: [workspace], readonly: [], denied: [], watched: [watchedRow(nested)] });
    });
  });

  it.runIf(process.platform === "win32")("rejects a watched outcome when the covering grant changes identity at the same spelling", () => {
    withMxcWorkspace(scratch => {
      const workspace = join(scratch, "workspace");
      mkdirSync(workspace);
      const hooks = join(workspace, ".ave", "hooks");
      const rows = { allowWrite: [workspace], allowRead: [], denyRead: [], denyWrite: [hooks], requiredWriteDenies: [hooks], protectedFloor: [] };
      const result = rankAdmittedMxcLists(rows);
      const plan = consumeObligations(admitMxcLists(rows), "mxc-launch");
      const denies = plan.filter(entry => entry.polarity.effect === "deny");
      const reach = plan.filter(entry => entry.polarity.effect === "allow");
      const outcome = { denies, patterns: [], outcomes: new Map(), reachable: reach, reach, exceptions: [], result };
      expect(result.watched).toEqual([watchedUnder(workspace)(hooks)]);
      expect(() => assertMxcDenyOutcomes(outcome)).not.toThrow();

      renameSync(workspace, join(scratch, "original"));
      mkdirSync(workspace);
      const replacement = consumeObligations(admitMxcLists(rows), "mxc-launch").filter(entry => entry.polarity.effect === "allow");
      expect(replacement[0]?.target).toBe(reach[0]?.target);
      expect(replacement[0]?.identity).not.toEqual(reach[0]?.identity);
      expect(() => assertMxcDenyOutcomes({ ...outcome, reachable: replacement, reach: replacement }))
        .toThrow(`Windows sandbox policy left a deny without an outcome: ${hooks}`);
    });
  });

  it.runIf(process.platform === "win32")("refuses to rank a watched outcome when the grant pin disagrees with the deny chain", () => {
    withMxcWorkspace(workspace => {
      const hooks = join(workspace, ".ave", "hooks");
      const rows = { allowWrite: [workspace], allowRead: [], denyRead: [], denyWrite: [hooks], requiredWriteDenies: [hooks], protectedFloor: [] };
      const pin = facts.pinWindowsPaths;
      const replaced = vi.fn((paths: readonly string[]) => pin(paths).map((entry, index) => {
        if (paths[index] !== workspace) return entry;
        const fileId = `0x${"0".repeat(32)}`;
        return { ...entry, fileId, fileIndex: fileId };
      }));
      vi.spyOn(facts, "pinWindowsPaths").mockImplementation(replaced);
      expect(() => rankAdmittedMxcLists(rows)).toThrow(t("sandboxPolicy.windowsProtectedWriteRefused", { path: hooks }));
      expect(replaced.mock.calls).toEqual([[[workspace, hooks]]]);
    });
  });

  it("never widens a deny under a missing protected parent to the parent: a protected name is watched, any other deny refuses", () => {
    const carrier = win32.join(root, ".ave");
    const [commands, hooks, tasks] = ["commands", "hooks", "tasks"].map(name => win32.join(carrier, name)) as [string, string, string];
    const refused = (path: string) => t("sandboxPolicy.windowsProtectedWriteRefused", { path });
    expect(rankMxcLists({ ...policy([]), denyWrite: [hooks], requiredWriteDenies: [hooks] }, exists))
      .toEqual({ readwrite: [root], readonly: [], denied: [], watched: [hooks] });
    const children = [commands, hooks];
    const required = { ...policy([]), denyWrite: children, requiredWriteDenies: children };
    // A configured write deny at a protected child's own spelling is the same obligation and leaves the parent's other children writable.
    expect(rankMxcLists({ ...required, independentWriteDenies: [hooks] }, exists)).toEqual({ readwrite: [root], readonly: [], denied: [], watched: [hooks, commands] });
    // A deny that is not a protected name cannot be watched: the launch is refused naming it, never widened.
    expect(() => rankMxcLists({ ...required, denyWrite: [...children, tasks] }, exists)).toThrow(refused(tasks));
    expect(() => rankMxcLists({ ...required, protectedFloor: [commands] }, exists)).toThrow(refused(commands));
    expect(() => rankMxcLists({ ...required, userDenyRead: [hooks] }, exists)).toThrow(refused(hooks));
    // A deny the policy states on the parent itself is that row's own outcome and covers the children.
    expect(rankMxcLists({ ...required, denyRead: [carrier] }, exists)).toEqual({ readwrite: [root], readonly: [], denied: [carrier] });
    // Without a protected name beneath it, a missing parent is raised as before.
    expect(rankMxcLists({ ...policy([]), denyWrite: [tasks] }, exists)).toEqual({ readwrite: [root], readonly: [], denied: [carrier] });
  });

  it.runIf(process.platform === "win32")("never widens a deny under a missing protected parent through admission", () => {
    withMxcWorkspace((workspace) => {
      const carrier = join(workspace, ".ave");
      const [commands, hooks, tasks] = ["commands", "hooks", "tasks"].map(name => join(carrier, name)) as [string, string, string];
      const refused = (path: string) => t("sandboxPolicy.windowsProtectedWriteRefused", { path });
      const watchedRow = watchedUnder(workspace);
      const base = { allowWrite: [workspace], allowRead: [], denyRead: [], protectedFloor: [] };
      expect(rankAdmittedMxcLists({ ...base, denyWrite: [hooks], requiredWriteDenies: [hooks] }))
        .toEqual({ readwrite: [workspace], readonly: [], denied: [], watched: [watchedRow(hooks)] });
      const children = [commands, hooks];
      const required = { ...base, denyWrite: children, requiredWriteDenies: children };
      expect(rankAdmittedMxcLists({ ...required, independentWriteDenies: [hooks] }))
        .toEqual({ readwrite: [workspace], readonly: [], denied: [], watched: [hooks, commands].map(watchedRow) });
      expect(() => rankAdmittedMxcLists({ ...required, denyWrite: [...children, tasks] })).toThrow(refused(tasks));
      expect(() => rankAdmittedMxcLists({ ...required, protectedFloor: [commands] })).toThrow(refused(commands));
      expect(() => rankAdmittedMxcLists({ ...required, userDenyRead: [hooks] })).toThrow(refused(hooks));
      expect(rankAdmittedMxcLists({ ...required, denyRead: [carrier] })).toEqual({ readwrite: [workspace], readonly: [], denied: [carrier] });
      expect(rankAdmittedMxcLists({ ...base, denyWrite: [tasks] })).toEqual({ readwrite: [workspace], readonly: [], denied: [carrier] });
      expect(existsSync(carrier)).toBe(false);
      // A result that widened to the parent instead still stamps every row; one that dropped a row leaves it without an outcome.
      const plan = consumeObligations(admitMxcLists({ ...required, independentWriteDenies: [hooks] }), "mxc-launch");
      const reach = plan.filter(entry => entry.polarity.effect === "allow");
      const outcome = (watched: readonly string[]) => ({ denies: plan.filter(entry => entry.polarity.effect === "deny"), patterns: [], outcomes: new Map(),
        reachable: reach, reach, exceptions: [], result: { readwrite: [workspace], readonly: [], denied: [], watched: watched.map(watchedRow) } });
      expect(() => assertMxcDenyOutcomes(outcome(children))).not.toThrow();
      expect(() => assertMxcDenyOutcomes(outcome([commands]))).toThrow(`Windows sandbox policy left a deny without an outcome: ${hooks}`);
    });
  });

  it("keeps a missing leaf unchanged", () => {
    const deny = win32.join(root, ".vscode");
    expect(rankMxcLists(policy([deny]), exists).denied).toEqual([deny]);
  });

  it("names a directory-form deny without its trailing separator", () => {
    const deny = win32.join(root, "routine");
    expect(rankMxcLists(policy([`${deny}\\`]), () => true).denied).toEqual([deny]);
  });

  it("keeps a present deny unchanged", () => {
    const deny = win32.join(root, "a", "b", ".ssh");
    expect(rankMxcLists(policy([deny]), () => true).denied).toEqual([deny]);
  });

  it("fails closed if a grant disappears and raising would deny its root", () => {
    let rootChecks = 0;
    const deny = win32.join(root, "a", "b");
    const racedExists = (path: string) => path === root ? ++rootChecks === 1 : isWindowsPathAtOrUnder(win32.dirname(root), path);
    expect(() => rankMxcLists(policy([deny]), racedExists)).toThrow(/^Windows sandbox policy cannot raise/);
  });

  it("fails closed when the raised component is outside every writable grant", () => {
    const readonly = String.raw`C:\Users\bob`;
    expect(() => rankMxcLists({ ...policy([win32.join(readonly, "a", "b")]), allowRead: [readonly] },
      (path) => exists(path) || isWindowsPathAtOrUnder(readonly, path))).toThrow(/^Windows sandbox policy cannot raise/);
  });
});

describe("pattern denies", () => {
  type Kind = MxcDirectoryEntry["kind"];
  const home = String.raw`C:\Users\alice`;
  const work = win32.join(home, "work");
  const sessions = win32.join(home, ".ave", "sessions");
  const entry = (name: string, kind: Kind = "file"): MxcDirectoryEntry => ({ name, kind });
  const tree: Record<string, MxcDirectoryEntry[]> = {
    [sessions]: [entry("one", "directory"), entry("one.jsonl")],
    [win32.join(sessions, "one")]: [entry(".SSH", "directory"), entry("notes", "directory")],
    [win32.join(sessions, "one", "notes")]: [entry("id_rsa")],
    [win32.join(sessions, "one", ".SSH")]: [],
  };
  const lister = (directories: Record<string, readonly MxcDirectoryEntry[]>) => (directory: string): readonly MxcDirectoryEntry[] => {
    const entries = directories[directory];
    if (entries === undefined) throw Object.assign(new Error(`ENOENT: ${directory}`), { code: "ENOENT" });
    return entries;
  };
  const list = lister(tree);
  const existsIn = (directories: Record<string, readonly MxcDirectoryEntry[]>) => {
    const present = new Set([home, win32.join(home, ".ave"), work, ...Object.keys(directories),
      ...Object.entries(directories).flatMap(([directory, entries]) => entries.map((child) => win32.join(directory, child.name)))]);
    return (path: string) => present.has(path);
  };
  const exists = existsIn(tree);
  const policy = (denyRead: string[], allowRead = [work, sessions], allowWrite = [work]) => ({
    allowWrite, allowRead, denyRead, denyWrite: [],
    protectedFloor: [win32.join(home, ".ave")], floorPierces: [sessions],
  });
  const sessionPatterns = SENSITIVE_PATH_PATTERNS.map((pattern) => `${sessions}/${pattern.endsWith("/**") ? pattern.slice(0, -3) : pattern}`);

  it("denies each existing match of a pattern under a read-only grant", () => {
    const grants = rankMxcLists(policy([String.raw`${sessions}\**\.ssh`, `${sessions}/**/id_rsa`]), exists, list);
    expect(grants.readonly).toEqual([sessions]);
    expect(grants.denied).toEqual([win32.join(sessions, "one", ".SSH"), win32.join(sessions, "one", "notes", "id_rsa")]);
  });

  it("adds nothing for a pattern with no match", () => {
    expect(rankMxcLists(policy([String.raw`${sessions}\**\.aws`, `${sessions}/proc/*/environ`]), exists, list).denied).toEqual([]);
  });

  it("refuses the shell, naming the pattern, when the shell could create a match", () => {
    expect(() => rankMxcLists(policy([String.raw`${work}\**\.ssh`]), exists, list))
      .toThrow(/^Windows sandbox policy cannot hold pattern deny: .*work\\\*\*\\\.ssh \(the shell can write where it matches\)$/);
  });

  it("fails closed when it cannot list the pattern's directory", () => {
    expect(() => rankMxcLists(policy([String.raw`${sessions}\**\.ssh`]), exists)).toThrow(/^Windows sandbox policy cannot hold pattern deny: .* \(no directory lister\)$/);
  });

  it.runIf(process.platform === "win32").each(["interior dot", "mixed separators", "drive case", "extended drive", "relative dot"] as const)(
    "denies the existing match in a writable root with %s",
    (spelling) => {
      withMxcWorkspace((workspace) => {
        const nested = join(workspace, "nested");
        const match = join(nested, "private.pem");
        mkdirSync(nested);
        writeFileSync(match, "");
        const pattern = {
          "interior dot": String.raw`${workspace}\.\nested\**\*.pem`,
          "mixed separators": String.raw`${workspace}/nested\**/*.pem`,
          "drive case": String.raw`${workspace[0]?.toLowerCase()}${workspace.slice(1)}\nested\**\*.pem`,
          "extended drive": `\\\\?\\${String.raw`${workspace}\nested\**\*.pem`}`,
          "relative dot": String.raw`.\nested\**\*.pem`,
        }[spelling];
        const grants = rankAdmittedMxcLists({
          allowWrite: [workspace], allowRead: [], denyRead: [], denyWrite: [],  protectedFloor: [pattern],
        });
        expect(grants).toEqual({ readwrite: [workspace], readonly: [], denied: [match] });
      });
    },
  );

  it.runIf(process.platform === "win32")("refuses to normalize a parent component after a wildcard", () => {
    withMxcWorkspace((workspace) => {
      const pattern = String.raw`${workspace}\**\..\*.pem`;
      expect(() => rankAdmittedMxcLists({
        allowWrite: [workspace], allowRead: [], denyRead: [], denyWrite: [],  protectedFloor: [pattern],
      })).toThrow(/cannot hold pattern deny.*cannot normalize the spelling/);
    });
  });

  const userPattern = (allowWrite: string[], pattern: string) => rankAdmittedMxcLists({
    allowWrite, allowRead: [], denyRead: [], denyWrite: [],  protectedFloor: [pattern],
  });

  it.runIf(process.platform === "win32").each([
    ["junction", "grant through the link"], ["junction", "pattern through the link"], ["junction", "grant and pattern through the link"],
    ["symlink", "grant through the link"], ["symlink", "pattern through the link"], ["symlink", "grant and pattern through the link"],
  ] as const)("denies the existing match with a %s and the %s", (link, spelled) => {
    withMxcWorkspace((workspace) => {
      const real = join(workspace, "real");
      const alias = join(workspace, "alias");
      const match = join(real, "nested", "private.pem");
      mkdirSync(join(real, "nested"), { recursive: true });
      writeFileSync(match, "");
      symlinkSync(real, alias, link === "junction" ? "junction" : "dir");
      const grant = spelled === "pattern through the link" ? real : alias;
      const base = spelled === "grant through the link" ? real : alias;
      expect(userPattern([grant], String.raw`${base}\nested\**\*.pem`)).toEqual({ readwrite: [real], readonly: [], denied: [match] });
    });
  });

  it.runIf(process.platform === "win32")("drops a write grant inside a protected floor row instead of granting beneath it", () => {
    withMxcWorkspace((workspace) => {
      const inner = join(workspace, "inner");
      mkdirSync(inner);
      expect(rankAdmittedMxcLists({
        allowWrite: [inner], allowRead: [], denyRead: [], denyWrite: [], protectedFloor: [workspace],
      })).toEqual({ readwrite: [], readonly: [], denied: [] });
    });
  });

  it.runIf(process.platform === "win32")("carries a pattern whose canonical prefix reaches no grant", () => {
    withMxcWorkspace((workspace) => {
      const grant = join(workspace, "work");
      const other = join(workspace, "other");
      mkdirSync(grant);
      mkdirSync(other);
      writeFileSync(join(other, "private.pem"), "");
      expect(userPattern([grant], String.raw`${other}\**\*.pem`)).toEqual({ readwrite: [grant], readonly: [], denied: [] });
    });
  });

  it.runIf(process.platform === "win32")("refuses a pattern whose prefix overlaps a grant but leaves it through a link", () => {
    withMxcWorkspace((workspace) => {
      const grant = join(workspace, "work");
      const outside = join(workspace, "outside");
      mkdirSync(grant);
      mkdirSync(outside);
      writeFileSync(join(outside, "private.pem"), "");
      symlinkSync(outside, join(grant, "out"), "junction");
      expect(() => userPattern([grant], String.raw`${grant}\out\**\*.pem`))
        .toThrow(/cannot hold pattern deny: .*\\out\\\*\*\\\*\.pem \(its literal prefix overlaps a grant but resolves outside every grant\)/);
    });
  });

  const hidingFromListings = (name: string) => {
    const open = localFs.opendir;
    vi.spyOn(localFs, "opendir").mockImplementation(verdict => {
      const opened = open(verdict);
      const read = opened.readSync.bind(opened);
      vi.spyOn(opened, "readSync").mockImplementation(() => {
        let entry = read();
        while (entry !== null && entry.name.toLowerCase() === name) entry = read();
        return entry;
      });
      return opened;
    });
  };

  it.runIf(process.platform === "win32").each(["prefix", "remainder after a wildcard"] as const)("accepts a literal `~digit` name in the %s", (where) => {
    withMxcWorkspace((workspace) => {
      const named = join(workspace, "foo~1");
      const match = join(named, "private.pem");
      mkdirSync(named);
      writeFileSync(match, "");
      const pattern = where === "prefix" ? String.raw`${named}\*.pem` : String.raw`${workspace}\**\foo~1\*.pem`;
      expect(userPattern([workspace], pattern)).toEqual({ readwrite: [workspace], readonly: [], denied: [match] });
    });
  });

  it.runIf(process.platform === "win32").each(["prefix", "remainder after a wildcard"] as const)("refuses a `~digit` component in the %s that resolves as a short name", (where) => {
    withMxcWorkspace((workspace) => {
      const named = join(workspace, "foo~1");
      mkdirSync(named);
      writeFileSync(join(named, "private.pem"), "");
      // A short name opens its object but is never listed: hiding the long name from listings reproduces that.
      hidingFromListings("foo~1");
      const pattern = where === "prefix" ? String.raw`${named}\*.pem` : String.raw`${workspace}\**\foo~1\*.pem`;
      expect(() => userPattern([workspace], pattern)).toThrow(/cannot hold pattern deny: .* \(foo~1 is an 8\.3 short name\)/);
    });
  });

  it.runIf(process.platform === "win32")("accepts a missing `~digit` prefix component: nothing it names exists to match", () => {
    withMxcWorkspace((workspace) => {
      expect(userPattern([workspace], String.raw`${workspace}\foo~1\*.pem`)).toEqual({ readwrite: [workspace], readonly: [], denied: [] });
    });
  });

  it.runIf(process.platform === "win32")("refuses, naming the row, when a walk root becomes a link after admission", () => {
    withMxcWorkspace((workspace) => {
      const sub = join(workspace, "sub");
      mkdirSync(sub);
      writeFileSync(join(sub, "private.pem"), "");
      const pattern = String.raw`${sub}\**\*.pem`;
      // Swap the prefix directory for a junction to its moved contents once its admission has pinned it.
      const pin = facts.pinWindowsPaths;
      vi.spyOn(facts, "pinWindowsPaths").mockImplementation(paths => {
        const pinned = pin(paths);
        if (paths.includes(sub) && !existsSync(`${sub}-moved`)) {
          renameSync(sub, `${sub}-moved`);
          symlinkSync(`${sub}-moved`, sub, "junction");
        }
        return pinned;
      });
      expect(() => rankAdmittedMxcLists({
        allowWrite: [], allowRead: [workspace], denyRead: [], denyWrite: [],  protectedFloor: [pattern],
      })).toThrow(`Windows sandbox policy cannot hold pattern deny: ${pattern} (A pattern deny root changed while expanding a read deny)`);
    });
  });

  it.runIf(process.platform === "win32")("keeps a writable root and denies the existing pattern match at the walk cap", () => {
    withMxcWorkspace((workspace) => {
      const match = join(workspace, "private.pem");
      writeFileSync(match, "");
      writeFileSync(join(workspace, "public.txt"), "");
      const entries = readdirSync(workspace, { withFileTypes: true });
      const ordinary = entries.find(row => row.name === "public.txt");
      const denied = entries.find(row => row.name === "private.pem");
      assert(ordinary && denied, "Expected both pattern walk fixture entries");
      const open = localFs.opendir;
      let ordinaryCount = 19_999;
      const directories = vi.spyOn(localFs, "opendir").mockImplementation(verdict => {
        const opened = open(verdict);
        let index = 0;
        vi.spyOn(opened, "readSync").mockImplementation(() => {
          if (index++ < ordinaryCount) return ordinary;
          return index === ordinaryCount + 1 ? denied : null;
        });
        return opened;
      });
      const rank = () => rankAdmittedMxcLists({
        allowWrite: [workspace], allowRead: [], denyRead: [], denyWrite: [],
        protectedFloor: [join(workspace, "**", "*.pem"), join(workspace, "**", "*.key")],
      });
      expect(rank()).toEqual({ readwrite: [workspace], readonly: [], denied: [match] });
      expect(directories).toHaveBeenCalledTimes(1);
      ordinaryCount += 1;
      expect(rank).toThrow(/Windows sandbox policy cannot hold pattern deny: .*more than 20000 entries to check/);
    });
  });

  it.runIf(process.platform === "win32")("counts pattern walk entries across admitted roots", () => {
    withMxcWorkspace((workspace) => {
      const first = join(workspace, "first");
      const second = join(workspace, "second");
      mkdirSync(first);
      mkdirSync(second);
      writeFileSync(join(first, "public.txt"), "");
      const [ordinary] = readdirSync(first, { withFileTypes: true });
      assert(ordinary, "Expected the pattern walk fixture entry");
      const open = localFs.opendir;
      vi.spyOn(localFs, "opendir").mockImplementation(verdict => {
        const opened = open(verdict);
        const count = opened.path === first ? 12_000 : 9_000;
        let index = 0;
        vi.spyOn(opened, "readSync").mockImplementation(() => index++ < count ? ordinary : null);
        return opened;
      });
      const rank = (allowRead: string[]) => rankAdmittedMxcLists({
        allowRead, allowWrite: [], denyRead: [], denyWrite: [],  protectedFloor: ["**/*.pem"],
      });
      expect(rank([first]).denied).toEqual([]);
      expect(() => rank([first, second])).toThrow(/more than 20000 entries to check/);
    });
  });

  it("holds every sensitive pattern over a large session store within one shell start", () => {
    const directories: Record<string, MxcDirectoryEntry[]> = { [sessions]: [] };
    for (let index = 0; index < 1_990; index += 1) {
      directories[sessions]!.push(entry(`session-${index}`, "directory"));
      directories[win32.join(sessions, `session-${index}`)] = Array.from({ length: 9 }, (_, file) => entry(`part-${file}.jsonl`));
    }
    directories[win32.join(sessions, "session-5")]!.push(entry(".ssh", "directory"));
    directories[win32.join(sessions, "session-5", ".ssh")] = [];
    directories[win32.join(sessions, "session-7")]!.push(entry("id_rsa"));
    const started = performance.now();
    const grants = rankMxcLists(policy(sessionPatterns), existsIn(directories), lister(directories));
    const elapsed = performance.now() - started;
    expect(grants.denied).toEqual([win32.join(sessions, "session-5", ".ssh"), win32.join(sessions, "session-7", "id_rsa")]);
    // One pass over 19,9xx entries; a walk per pattern takes seconds here.
    expect(elapsed).toBeLessThan(1_500);
  });

  it("denies a reparse-point directory it cannot walk as a whole, and leaves links alone", () => {
    const directories = { [sessions]: [entry("cloud", "reparse-directory"), entry("elsewhere", "link"), entry("id_rsa", "link")] };
    expect(rankMxcLists(policy([`${sessions}/**/id_rsa`]), existsIn(directories), lister(directories)).denied)
      .toEqual([win32.join(sessions, "cloud"), win32.join(sessions, "id_rsa")]);
  });

  it("skips a directory removed during the walk and refuses, naming the pattern and root, on any other listing error", () => {
    const gone = { [sessions]: [entry("gone", "directory"), entry("id_rsa")] };
    expect(rankMxcLists(policy([`${sessions}/**/id_rsa`]), existsIn(gone), lister(gone)).denied).toEqual([win32.join(sessions, "id_rsa")]);
    const locked = (directory: string): readonly MxcDirectoryEntry[] => {
      if (directory === sessions) return [entry("locked", "directory")];
      throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    };
    expect(() => rankMxcLists(policy([`${sessions}/**/id_rsa`]), exists, locked))
      .toThrow(/^Windows sandbox policy cannot hold pattern deny: .*id_rsa \(cannot list .*locked under .*sessions: EACCES: permission denied\)$/);
  });

  it("drops a match removed before the policy is handed over", () => {
    const removed = new Set([win32.join(sessions, "one"), win32.join(sessions, "one", "notes"), win32.join(sessions, "one", "notes", "id_rsa")]);
    let walked = false;
    const listOnce = (directory: string) => { walked = true; return list(directory); };
    const vanishing = (path: string) => exists(path) && !(walked && removed.has(path));
    expect(rankMxcLists(policy([`${sessions}/**/id_rsa`]), vanishing, listOnce).denied).toEqual([]);
  });

  it.runIf(process.platform === "win32")("denies pattern matches inside an admitted read pierce beside a writable workspace", () => {
    withMxcWorkspace((root) => {
      const workspace = join(root, "work");
      const certs = join(root, "certs");
      const nested = join(certs, "nested");
      const deny = join(nested, "private.pem");
      mkdirSync(workspace);
      mkdirSync(nested, { recursive: true });
      writeFileSync(deny, "");
      writeFileSync(join(nested, "public.txt"), "");
      const grants = rankAdmittedMxcLists({
        allowWrite: [workspace], allowRead: [workspace, certs], denyRead: [], denyWrite: [],
        protectedFloor: [certs, join(certs, "**", "*.pem")], floorPierces: [certs],
      });
      expect(grants.readwrite).toEqual([workspace]);
      expect(grants.readonly).toEqual([certs]);
      expect(grants.denied).toEqual([deny]);
    });
  });

  it.runIf(process.platform === "win32")("lifts the admitted pierce across case and separators while retaining other floor rows", () => {
    withMxcWorkspace((root) => {
      const certs = join(root, "certs");
      const pierce = certs.toLowerCase().replaceAll("\\", "/");
      const config = join(root, "config");
      const deny = join(certs, "private.pem");
      mkdirSync(certs);
      mkdirSync(config);
      writeFileSync(deny, "");
      const grants = rankAdmittedMxcLists({
        allowWrite: [root], allowRead: [certs],
        denyRead: [], denyWrite: [],
        protectedFloor: [`${certs}\\`, `${config}\\`, `${pierce}/**/*.pem`], floorPierces: [pierce],
      });
      expect(grants.readonly).toEqual([certs]);
      expect(grants.denied.map((path) => path.toLowerCase()).sort()).toEqual([deny, config].map((path) => path.toLowerCase()).sort());
    });
  });

  it("walks a read-only grant that sits behind a link inside the prefix, and lists a nested root only once", () => {
    const inner = win32.join(sessions, "j", "inner");
    const behindLink = { [sessions]: [entry("j", "link")], [inner]: [entry("id_rsa")] };
    expect(rankMxcLists(policy([`${sessions}/**/id_rsa`], [sessions, inner]), existsIn(behindLink), lister(behindLink)).denied)
      .toEqual([win32.join(inner, "id_rsa")]);
    const nested = win32.join(sessions, "inner");
    const files = (count: number) => Array.from({ length: count }, (_, index) => entry(`file-${index}`));
    const plain = { [sessions]: [...files(6_000), entry("inner", "directory")], [nested]: [...files(8_000), entry("id_rsa")] };
    expect(rankMxcLists(policy([`${sessions}/**/id_rsa`], [sessions, nested]), existsIn(plain), lister(plain)).denied)
      .toEqual([win32.join(nested, "id_rsa")]);
  });

  it("expands an unanchored pattern over every read-only grant, and refuses it beside a writable grant", () => {
    const other = win32.join(home, "notes");
    const directories = { ...tree, [other]: [entry("id_rsa")] };
    expect(rankMxcLists(policy(["**/id_rsa", ".SSH"], [sessions, other], []), existsIn(directories), lister(directories)).denied)
      .toEqual([win32.join(sessions, "one", ".SSH"), win32.join(sessions, "one", "notes", "id_rsa"), win32.join(home, "notes", "id_rsa")]);
    expect(() => rankMxcLists(policy(["**/.ssh"]), exists, list))
      .toThrow(/^Windows sandbox policy cannot hold pattern deny: \*\*\\\.ssh \(an unanchored pattern reaches a writable grant\)$/);
  });
});

describe.skipIf(process.platform !== "win32")("composed container floors", () => {
  function withProfile(run: (profile: string, project: string) => void): void {
    withMxcWorkspace(scratch => {
      const profile = join(scratch, "alice");
      const home = join(scratch, "ave-data");
      const project = join(scratch, "project");
      for (const path of [profile, home, project]) mkdirSync(path);
      vi.stubEnv("AVE_HOME", home);
      // The policy fixture is separate from the host profile that locates the helper ledger.
      vi.spyOn(policyHome, "policyHomeAnchors").mockReturnValue([profile]);
      try { run(profile, project); }
      finally { vi.unstubAllEnvs(); }
    });
  }

  function rankComposed(kind: "shell" | "holder", root: string, profile: string, options: { denyRead?: string[]; denyWrite?: string[] } = {}): MxcFilesystemGrants {
    const { denyRead = [], denyWrite = [] } = options;
    if (kind === "holder") {
      const { model } = admitMxcExtensionFilesystem({ allowRead: [], allowWrite: [root], denyRead, denyWrite },
        { readRoots: [], writeRoots: [root], hostStorageRoots: [] });
      return rankMxcFilesystem(model);
    }
    return rankShell([root], profile, "mxc", options);
  }

  function rankShell(roots: readonly string[], profile: string, backend: "mxc" | undefined, { denyRead = [], denyWrite = [] }: { denyRead?: string[]; denyWrite?: string[] } = {}): MxcFilesystemGrants {
    const read = getBuiltinShellReadPolicy(roots, profile, undefined, undefined, backend);
    const sensitive = getDefaultSensitiveWriteDenyPaths();
    const mandatory = buildMandatorySandboxWritePolicy(roots, undefined, sensitive);
    return rankAdmittedMxcLists({ allowWrite: mandatory.allowWrite, allowRead: read.allowRead,
      denyRead: [...read.denyRead, ...denyRead], denyWrite: mandatory.denyWrite.map(entry => typeof entry === "string" ? entry : entry.path),
      independentWriteDenies: [...sensitive, ...denyWrite], protectedFloor: getProtectedReadDenyFloor(),
      requiredWriteDenies: mandatory.windowsRequiredWriteDenies });
  }

  async function runNativeShell(launcher: string, scratch: string, cwd: string, grants: MxcFilesystemGrants, command: string) {
    const systemRoot = windowsSystemRoot();
    const request = buildMxcShellRequest({ commandLine: powerShellMxcCommandLine(systemRoot, command, cwd), cwd, grants,
      env: { SYSTEMROOT: systemRoot, LOCALAPPDATA: scratch }, proxyUrl: "http://127.0.0.1:9", timeoutMs: TOOL_TIMEOUT_POLICY.shellDefaultMs });
    const transport = await openMxcRequestTransport(request, launcher);
    try {
      return await new Promise<{ code: number; stdout: string; stderr: string }>((resolveResult, reject) => {
        const child = execFile(launcher, [...transport.args], { cwd: win32.dirname(launcher), windowsHide: true,
          timeout: TOOL_TIMEOUT_POLICY.shellDefaultMs }, (error, stdout, stderr) => {
          if (error && typeof error.code !== "number") { reject(error); return; }
          resolveResult({ code: error?.code as number | undefined ?? 0, stdout, stderr });
        });
        transport.bindChild(child);
      });
    } finally {
      await transport.release();
    }
  }

  it.for([
    { label: "former policy", profileFirst: false, includeProfile: true, backend: undefined, masked: false },
    { label: "workspace grant alone", profileFirst: false, includeProfile: false, backend: "mxc", masked: false },
    { label: "production grant order", profileFirst: false, includeProfile: true, backend: "mxc", masked: true },
    { label: "reverse grant order", profileFirst: true, includeProfile: true, backend: "mxc", masked: true },
  ] as const)("starts the native shell in the requested workspace with $label", {
    timeout: TOOL_TIMEOUT_POLICY.shellDefaultMs + TOOL_TIMEOUT_POLICY.windowsAclHostStartupMs,
  }, async ({ profileFirst, includeProfile, backend, masked }, context) => {
    configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
    await requireMxcCapability(context.skip);
    const launcher = await resolveHostWxcExecPath();
    const scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "mxc-workspace-cwd-")));
    const profile = join(scratch, "alice");
    const home = join(profile, ".ave");
    const workspace = join(home, "workspace");
    const sibling = join(home, "private");
    const fixture = join(sibling, "example.txt");
    try {
      for (const directory of [workspace, sibling, join(home, "certs")]) mkdirSync(directory, { recursive: true });
      writeFileSync(fixture, "protected");
      vi.stubEnv("USERPROFILE", profile);
      vi.stubEnv("AVE_HOME", home);
      vi.spyOn(policyHome, "policyHomeAnchors").mockReturnValue([profile]);
      const roots = includeProfile ? (profileFirst ? [profile, workspace] : [workspace, profile]) : [workspace];
      const grants = rankShell(roots, profile, backend);
      expect(grants.denied.includes(home)).toBe(masked);
      expect(grants.readwrite).toContain(workspace);
      const command = [
        "$ErrorActionPreference = 'Stop'",
        "(Get-Location).Path",
        "$PWD.Path",
        "[System.Environment]::CurrentDirectory",
        `Set-Content -LiteralPath ${quotePowerShell(join(workspace, "absolute.txt"))} -Value ok`,
        "Set-Content -LiteralPath 'relative.txt' -Value ok",
        ...(masked ? [`try { [void] [System.IO.File]::ReadAllText(${quotePowerShell(fixture)}) } catch { exit 0 }; exit 2`] : []),
      ].join("; ");
      const result = await runNativeShell(launcher, scratch, workspace, grants, command);
      expect({ locations: result.stdout.trim().split(/\r?\n/), absoluteWrite: existsSync(join(workspace, "absolute.txt")),
        relativeWrite: existsSync(join(workspace, "relative.txt")), code: result.code }, result.stderr).toEqual({
        locations: [workspace, workspace, workspace], absoluteWrite: true, relativeWrite: true, code: 0,
      });
    } finally {
      vi.unstubAllEnvs();
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it("refuses the native shell before the command when it cannot establish the requested working directory", async (context) => {
    configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
    await requireMxcCapability(context.skip);
    const launcher = await resolveHostWxcExecPath();
    const scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "mxc-refuse-cwd-")));
    try {
      const denied = join(scratch, "denied");
      mkdirSync(denied);
      const grants = rankAdmittedMxcLists({ allowWrite: [scratch], allowRead: [], denyRead: [denied], denyWrite: [], protectedFloor: [] });
      expect(grants.denied).toContain(denied);
      const result = await runNativeShell(launcher, scratch, denied, grants, "Write-Output 'command ran'; exit 0");
      expect(result).toMatchObject({ code: 1, stdout: "", stderr: expect.stringContaining("Shell working directory could not be established") });
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }, TOOL_TIMEOUT_POLICY.shellDefaultMs + TOOL_TIMEOUT_POLICY.windowsAclHostStartupMs);

  it("keeps the absent legacy Ave home uncreated in a native shell with a profile grant", async (context) => {
    configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
    await requireMxcCapability(context.skip);
    const launcher = await resolveHostWxcExecPath();
    const scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "mxc-legacy-home-")));
    const profile = join(scratch, "alice");
    const home = join(scratch, "ave-data");
    const legacy = join(profile, ".ave");
    try {
      mkdirSync(profile);
      mkdirSync(home);
      vi.stubEnv("USERPROFILE", profile);
      vi.stubEnv("AVE_HOME", home);
      vi.spyOn(policyHome, "policyHomeAnchors").mockReturnValue([profile]);
      const grants = rankShell([profile], profile, "mxc");
      expect(grants.denied).toContain(legacy);
      const result = await runNativeShell(launcher, scratch, profile, grants, [
        "$ErrorActionPreference = 'Stop'",
        "Set-Content -LiteralPath 'regular.txt' -Value ok",
        "try { [void] [System.IO.Directory]::CreateDirectory('.ave') } catch { exit 0 }; exit 2",
      ].join("; "));
      expect(result.code, result.stderr).toBe(0);
      expect(existsSync(join(profile, "regular.txt"))).toBe(true);
      expect(existsSync(legacy)).toBe(false);
    } finally {
      vi.unstubAllEnvs();
      rmSync(scratch, { recursive: true, force: true });
    }
  }, TOOL_TIMEOUT_POLICY.shellDefaultMs + TOOL_TIMEOUT_POLICY.windowsAclHostStartupMs);

  it.each(["shell", "holder"] as const)("admits the synthetic profile with the %s default floor and relocated Ave home", kind => {
    withProfile(profile => {
      const carrier = join(profile, ".ave");
      const certs = join(carrier, "certs");
      const namesCerts = (path: string) => isWindowsPathAtOrUnder(certs, path) && isWindowsPathAtOrUnder(path, certs);
      expect(getDefaultSensitiveWriteDenyPaths().some(namesCerts)).toBe(true);
      expect(getProtectedReadDenyFloor().some(namesCerts)).toBe(true);
      const grants = rankComposed(kind, profile, profile);
      expect(grants.readwrite).toContain(profile);
      expect(grants.denied).toContain(carrier);
      expect(grants.denied.some(deny => isWindowsPathAtOrUnder(certs, deny))).toBe(true);
      expect(grants.watched?.some(row => isWindowsPathAtOrUnder(row.path, carrier)) ?? false).toBe(false);
      expect(existsSync(carrier)).toBe(false);
    });
  });

  it.each(["shell", "holder"] as const)("uses the %s declared parent coverage while an ordinary project keeps its watched children", kind => {
    withProfile((profile, project) => {
      const carrier = join(project, ".ave");
      const commands = join(carrier, "commands");
      const hooks = join(carrier, "hooks");
      const independent = join(carrier, "tasks");
      const ordinary = rankComposed(kind, project, profile);
      expect(ordinary.readwrite).toContain(project);
      expect(ordinary.denied).not.toContain(carrier);
      expect(ordinary.watched).toEqual([commands, hooks].map(watchedUnder(project)));
      for (const options of [{ denyRead: [independent] }, { denyWrite: [independent] }]) {
        expect(() => rankComposed(kind, project, profile, options))
          .toThrow(t("sandboxPolicy.windowsProtectedWriteRefused", { path: independent }));
      }
      const covered = rankComposed(kind, project, profile, { denyRead: [independent, carrier], denyWrite: [independent] });
      expect(covered.readwrite).toContain(project);
      expect(covered.denied).toContain(carrier);
      expect(covered.watched).toBeUndefined();
      expect(existsSync(carrier)).toBe(false);
    });
  });
});

describe.skipIf(process.platform !== "win32")("native missing deny parents", () => {
  it("starts with no denies, a missing leaf, nested denies and mandatory workspace denies", async (context) => {
    configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
    await requireMxcCapability(context.skip);
    const launcher = await resolveHostWxcExecPath();
    const directory = realpathSync(mkdtempSync(join(tmpdir(), "example-mxc-missing-")));
    const home = join(directory, "alice");
    mkdirSync(home);
    vi.spyOn(policyHome, "policyHomeAnchors").mockReturnValue([home]);
    const sensitive = getDefaultSensitiveWriteDenyPaths();
    const mandatory = buildMandatorySandboxWritePolicy([directory], undefined, sensitive);
    const workspaceDenies = [...sensitive, ...mandatory.denyWrite.map((entry) => typeof entry === "string" ? entry : entry.path)];
    const floor = getProtectedReadDenyFloor();
    try {
      expect(existsSync(join(directory, ".claude"))).toBe(false);
      expect(existsSync(join(directory, ".idea"))).toBe(false);
      writeFileSync(join(directory, "routine"), "");
      const exactPaths = [join(directory, ".agents"), join(directory, ".ave", "commands"), join(directory, ".ave", "hooks")];
      vi.stubEnv("AVE_HOME", home);
      for (const [label, denies] of [["none", []], ["leaf", [join(directory, ".vscode")]], ["file in directory form", [`${join(directory, "routine")}\\`]],
        ["nested", [join(directory, "a", "b", ".ssh")]], ["clean project", workspaceDenies], ["workspace", workspaceDenies],
        ["exact children", exactPaths]] as const) {
        // A floor row in directory form over a placeholder file, as `~/.ave/routine` can be.
        const floorRow = label === "file in directory form";
        const { watched: watchedNames, ...grants } = rankMxcLists({ allowWrite: [directory], allowRead: [], denyRead: floorRow ? denies : [],
          denyWrite: floorRow ? [] : denies, protectedFloor: label === "workspace" || label === "clean project" ? floor : [],
          requiredWriteDenies: label === "workspace" || label === "clean project" ? mandatory.windowsRequiredWriteDenies : label === "exact children" ? exactPaths : [],
        }, existsSync);
        const claim = watchedNames === undefined ? undefined : claimMxcWatchedRows(watchedNames.map(watchedUnder(directory)), { commandId: "clean-project" });
        claim?.start();
        if (label === "clean project") {
          expect(grants.denied).toContain(exactPaths[0]);
          expect(watchedNames).toEqual(exactPaths.slice(1));
          expect(existsSync(join(directory, ".ave"))).toBe(false);
          for (const path of exactPaths) expect(existsSync(path)).toBe(false);
        }
        const command = label === "clean project"
          ? '$ErrorActionPreference="Stop"; Set-Content project.txt kept; New-Item -ItemType Directory .ave | Out-Null; Set-Content .ave/ordinary.txt kept; New-Item -ItemType Directory .ave/commands, .ave/hooks | Out-Null; try { New-Item -ItemType Directory .agents | Out-Null } catch { exit 0 }; exit 2'
          : label === "exact children"
          ? '$ErrorActionPreference="Stop"; Set-Content .ave/ordinary.txt kept; foreach ($child in @(".agents", ".ave/commands", ".ave/hooks")) { try { New-Item -ItemType Directory $child | Out-Null } catch { continue }; exit 2 }; exit 0'
          : "exit 0";
        const request = buildMxcShellRequest({ commandLine: powerShellMxcCommandLine(process.env.SystemRoot!, command, directory), cwd: directory, grants,
          env: { SYSTEMROOT: process.env.SystemRoot!, LOCALAPPDATA: directory }, proxyUrl: "http://127.0.0.1:9", timeoutMs: TOOL_TIMEOUT_POLICY.shellDefaultMs });
        let notice: string | undefined;
        const result = await new Promise<{ code: number; stdout: string; stderr: string }>((resolveResult, reject) => {
          execFile(launcher, mxcRequestArgs(request, launcher), { cwd: win32.dirname(launcher), windowsHide: true,
            timeout: TOOL_TIMEOUT_POLICY.shellDefaultMs }, (error, stdout, stderr) => {
            if (error && typeof error.code !== "number") { reject(error); return; }
            resolveResult({ code: error?.code as number | undefined ?? 0, stdout, stderr });
          });
        }).finally(async () => { notice = await claim?.release(); });
        expect(result.code, `${label}: ${JSON.stringify(result)}`).toBe(0);
        if (label === "clean project") {
          expect(notice).toContain(WATCHED_ROW_VIOLATION);
          expect(existsSync(join(directory, "project.txt"))).toBe(true);
          expect(existsSync(join(directory, ".ave", "ordinary.txt"))).toBe(true);
          expect(listWatchedQuarantine().map(entry => entry.original).sort()).toEqual(exactPaths.slice(1).sort());
          for (const path of exactPaths) expect(existsSync(path)).toBe(false);
        }
        if (label === "exact children") {
          expect(grants.denied).toEqual(exactPaths);
          expect(existsSync(join(directory, ".ave", "ordinary.txt"))).toBe(true);
          for (const path of exactPaths) expect(existsSync(path)).toBe(false);
        }
        const relative = (paths: readonly string[]) => paths.filter((path) => isWindowsPathAtOrUnder(path, directory))
          .map((path) => win32.relative(directory, path));
        console.info(`MXC deny evidence ${JSON.stringify({ label, before: relative([...denies, ...(label === "workspace" ? floor : [])]), after: relative(grants.denied) })}`);
      }
    } finally {
      vi.unstubAllEnvs();
      rmSync(directory, { recursive: true, force: true });
    }
  }, TOOL_TIMEOUT_POLICY.shellDefaultMs * 7 + TOOL_TIMEOUT_POLICY.windowsAclHostStartupMs);
});

describe("excepted deny outcomes", () => {
  const cases = {
    // A floor row the saved-session read grant at the same path replaces.
    "lifted-floor": (root: string) => {
      const certs = join(root, "certs");
      mkdirSync(certs);
      return { held: certs, policy: { allowWrite: [], allowRead: [certs], denyRead: [], denyWrite: [], protectedFloor: [certs], floorPierces: [certs] } };
    },
    // A host read mask carved open by the grant at its own path.
    "read-mask-carve-out": (root: string) => {
      const home = join(root, "home");
      mkdirSync(home);
      return { held: home, policy: { allowWrite: [], allowRead: [home],  denyRead: [home], denyWrite: [], protectedFloor: [] } };
    },
  } as const;
  const outcomeInput = (policy: MxcShellPolicyLists, exceptions: (plan: ReturnType<typeof consumeObligations>) => MxcDenyException[]) => {
    const plan = consumeObligations(admitMxcLists(policy), "mxc-launch");
    const reach = plan.filter(entry => entry.polarity.effect === "allow" && entry.polarity.access !== "lookup");
    return { denies: plan.filter(entry => entry.polarity.effect === "deny"), exceptions: exceptions(plan), patterns: [], outcomes: new Map(),
      reachable: reach, reach, result: rankAdmittedMxcLists(policy) };
  };
  const evidence = (reason: keyof typeof cases, plan: ReturnType<typeof consumeObligations>): Extract<MxcDenyException, { readonly grant: string }> => {
    const rowOf = (effect: "allow" | "deny") => {
      const entry = plan.find(candidate => candidate.polarity.effect === effect && candidate.polarity.access === "read");
      if (entry === undefined) throw new Error(`fixture has no ${effect} read row`);
      return entry.origin.row;
    };
    const row = rowOf("deny");
    const grant = rowOf("allow");
    return { reason, row, grant };
  };

  it.runIf(process.platform === "win32").each(Object.keys(cases) as (keyof typeof cases)[])("launches a %s row with its evidence, leaving the grant open", (reason) => {
    withMxcWorkspace((root) => {
      const { held, policy } = cases[reason](root);
      const grants = rankAdmittedMxcLists(policy);
      expect(grants).toEqual({ readwrite: [], readonly: [held], denied: [] });
      expect(() => assertMxcDenyOutcomes(outcomeInput(policy, plan => [evidence(reason, plan)]))).not.toThrow();
    });
  });

  it.runIf(process.platform === "win32").each(Object.keys(cases) as (keyof typeof cases)[])("refuses a %s row whose evidence is missing", (reason) => {
    withMxcWorkspace((root) => {
      const { held, policy } = cases[reason](root);
      const without = (plan: ReturnType<typeof consumeObligations>): MxcDenyException[] => {
        const valid = evidence(reason, plan);
        // The named grant is not in this launch's reach, or names no row.
        return [{ ...valid, grant: join(root, "elsewhere") }, { ...valid, grant: undefined as never }];
      };
      expect(() => assertMxcDenyOutcomes(outcomeInput(policy, () => []))).toThrow(`Windows sandbox policy left a deny without an outcome: ${held}`);
      expect(() => assertMxcDenyOutcomes(outcomeInput(policy, without))).toThrow(`Windows sandbox policy left a deny without an outcome: ${held}`);
    });
  });

  it.runIf(process.platform === "win32")("refuses a launch naming an unknown exception reason, even beside valid evidence", () => {
    withMxcWorkspace((root) => {
      const { held, policy } = cases["lifted-floor"](root);
      const input = outcomeInput(policy, plan => [evidence("lifted-floor", plan), { ...evidence("lifted-floor", plan), reason: "reviewed" as never }]);
      expect(() => assertMxcDenyOutcomes(input)).toThrow(`Windows sandbox policy named an unknown deny exception for ${held}: reviewed`);
    });
  });

  const rowAt = (plan: ReturnType<typeof consumeObligations>, effect: "allow" | "deny", target: string, access: "read" | "write" = "read") => {
    const entry = plan.find(candidate => candidate.polarity.effect === effect && candidate.polarity.access === access && candidate.target === target);
    if (entry === undefined) throw new Error(`fixture has no ${effect} ${access} row at ${target}`);
    return entry.origin.row;
  };
  // The ranker's result grants `readonly`/`readwrite` and denies nothing, so only a holding exception keeps the launch.
  const unstamped = (policy: MxcShellPolicyLists, result: Pick<MxcFilesystemGrants, "readonly" | "readwrite">,
    exceptions: (plan: ReturnType<typeof consumeObligations>) => MxcDenyException[]) =>
    ({ ...outcomeInput(policy, exceptions), result: { ...result, denied: [] } });

  it.runIf(process.platform === "win32")("refuses a read-mask-carve-out exception for a mask no grant at its own path carves", () => {
    withMxcWorkspace((root) => {
      const home = join(root, "home");
      mkdirSync(home);
      const policy = { allowWrite: [], allowRead: [root],  denyRead: [home], denyWrite: [], protectedFloor: [] };
      const result = { readwrite: [], readonly: [root] };
      expect(() => assertMxcDenyOutcomes(unstamped(policy, result, () => []))).toThrow(`Windows sandbox policy left a deny without an outcome: ${home}`);
      // The mask naming itself, and the ancestor grant that reaches it without carving it.
      expect(() => assertMxcDenyOutcomes(unstamped(policy, result, plan => [{ reason: "read-mask-carve-out", row: home, mask: home } as never,
        { reason: "read-mask-carve-out", row: home, grant: rowAt(plan, "allow", root) }])))
        .toThrow(`Windows sandbox policy left a deny without an outcome: ${home}`);
    });
  });

  it.runIf(process.platform === "win32")("refuses a lifted-floor exception whose grant is an ancestor read grant or a write grant at the same path", () => {
    withMxcWorkspace((root) => {
      const { held: certs } = cases["lifted-floor"](root);
      const ancestor = { allowWrite: [], allowRead: [root], denyRead: [], denyWrite: [], protectedFloor: [certs] };
      expect(() => assertMxcDenyOutcomes(unstamped(ancestor, { readwrite: [], readonly: [root] },
        plan => [{ reason: "lifted-floor", row: certs, grant: rowAt(plan, "allow", root) }])))
        .toThrow(`Windows sandbox policy left a deny without an outcome: ${certs}`);
      const write = { allowWrite: [certs], allowRead: [], denyRead: [], denyWrite: [], protectedFloor: [certs] };
      expect(() => assertMxcDenyOutcomes(unstamped(write, { readwrite: [certs], readonly: [] },
        plan => [{ reason: "lifted-floor", row: certs, grant: rowAt(plan, "allow", certs, "write") }])))
        .toThrow(`Windows sandbox policy left a deny without an outcome: ${certs}`);
    });
  });

  it.runIf(process.platform === "win32")("launches a read mask carved by a write grant at its own path", () => {
    withMxcWorkspace((root) => {
      const home = join(root, "home");
      mkdirSync(home);
      const policy = { allowWrite: [home], allowRead: [root],  denyRead: [home], denyWrite: [], protectedFloor: [] };
      expect(rankAdmittedMxcLists(policy)).toMatchObject({ readwrite: [home], denied: [] });
    });
  });

  it.runIf(process.platform === "win32")("refuses a read-mask-carve-out label on a write deny or a floor row", () => {
    withMxcWorkspace((root) => {
      const certs = join(root, "certs");
      mkdirSync(certs);
      const carve = (): MxcDenyException[] => [{ reason: "read-mask-carve-out", row: certs, grant: certs }];
      const write = { allowWrite: [certs], allowRead: [], denyRead: [], denyWrite: [certs], protectedFloor: [] };
      expect(() => assertMxcDenyOutcomes(unstamped(write, { readwrite: [certs], readonly: [] }, () => [])))
        .toThrow(`Windows sandbox policy left a deny without an outcome: ${certs}`);
      expect(() => assertMxcDenyOutcomes(unstamped(write, { readwrite: [certs], readonly: [] }, carve)))
        .toThrow(`Windows sandbox policy left a deny without an outcome: ${certs}`);
      const floor = { allowWrite: [], allowRead: [certs], denyRead: [], denyWrite: [], protectedFloor: [certs], floorPierces: [certs] };
      expect(() => assertMxcDenyOutcomes(unstamped(floor, { readwrite: [], readonly: [certs] }, carve)))
        .toThrow(`Windows sandbox policy left a deny without an outcome: ${certs}`);
    });
  });

  it.runIf(process.platform === "win32")("refuses a lifted-floor label on a write deny with a read grant at the same path", () => {
    withMxcWorkspace((root) => {
      const certs = join(root, "certs");
      mkdirSync(certs);
      const policy = { allowWrite: [certs], allowRead: [certs], denyRead: [], denyWrite: [certs], protectedFloor: [] };
      expect(() => assertMxcDenyOutcomes(unstamped(policy, { readwrite: [certs], readonly: [] },
        plan => [{ reason: "lifted-floor", row: certs, grant: rowAt(plan, "allow", certs) }])))
        .toThrow(`Windows sandbox policy left a deny without an outcome: ${certs}`);
    });
  });

  it.runIf(process.platform === "win32")("ignores an unused exception with stale evidence, and never lends it to another row", () => {
    withMxcWorkspace((root) => {
      const keys = join(root, "keys");
      const { held: certs, policy: lifted } = cases["lifted-floor"](root);
      mkdirSync(keys);
      const policy = { ...lifted, protectedFloor: [keys, certs] };
      // Named for the unreached keys row; its grant is the certs grant, at another path.
      const stale = (plan: ReturnType<typeof consumeObligations>): MxcDenyException =>
        ({ reason: "lifted-floor", row: rowAt(plan, "deny", keys), grant: rowAt(plan, "allow", certs) });
      const certsException = (plan: ReturnType<typeof consumeObligations>): MxcDenyException =>
        ({ reason: "lifted-floor", row: rowAt(plan, "deny", certs), grant: rowAt(plan, "allow", certs) });
      expect(() => assertMxcDenyOutcomes(outcomeInput(policy, plan => [stale(plan), certsException(plan)]))).not.toThrow();
      expect(() => assertMxcDenyOutcomes(outcomeInput(policy, plan => [stale(plan)])))
        .toThrow(`Windows sandbox policy left a deny without an outcome: ${certs}`);
    });
  });
});

describe.runIf(process.platform === "win32")("absent config.worktree names of a repository with linked worktrees", () => {
  const config = (store: string): string => join(store, "config.worktree");
  const worktreeConfigs = (paths: readonly string[] = []): string[] => paths.filter(path => win32.basename(path) === "config.worktree").sort();

  // A repository with its linked worktrees, as git lays them out.
  function repository(parent: string, names: readonly string[]) {
    const main = join(parent, "main");
    const common = join(main, ".git");
    mkdirSync(join(common, "objects", "info"), { recursive: true });
    mkdirSync(join(common, "refs"));
    writeFileSync(join(common, "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(common, "config"), "[extensions]\n\tworktreeConfig = true\n");
    const linked = names.map((name) => {
      const root = join(parent, name);
      const store = join(common, "worktrees", name);
      mkdirSync(root);
      mkdirSync(store, { recursive: true });
      writeFileSync(join(root, ".git"), `gitdir: ${store}\n`);
      writeFileSync(join(store, "gitdir"), `${join(root, ".git")}\n`);
      writeFileSync(join(store, "commondir"), "../..\n");
      writeFileSync(join(store, "HEAD"), "ref: refs/heads/main\n");
      return { root, store };
    });
    return { main, common, linked };
  }

  function shellLists(roots: readonly string[]): MxcShellPolicyLists {
    const read = { allowRead: [], denyRead: [], floorPierces: [] } as unknown as ReturnType<typeof getBuiltinShellReadPolicy>;
    return { ..._powerShellMxcFilesystemForTest(roots, read, []).filesystem, protectedFloor: [] };
  }

  const holderGrants = (roots: string[]) => rankMxcFilesystem(admitMxcExtensionFilesystem({ allowRead: [], allowWrite: roots },
    { readRoots: [], writeRoots: roots, hostStorageRoots: [] }).model);

  // Every other name is refused as a whole, as on a runtime that cannot hold it.
  function expectHeld(roots: string[], own: readonly string[], others: readonly string[]) {
    const lists = shellLists(roots);
    const shell = rankAdmittedMxcLists(lists);
    for (const grants of [shell, holderGrants(roots), rankMxcLists(lists, existsSync)]) {
      expect(worktreeConfigs(grants.readonly)).toEqual(own.map(config).sort());
      expect(worktreeConfigs(grants.watched?.map(row => typeof row === "string" ? row : row.path))).toEqual(own.map(config).sort());
      expect(worktreeConfigs(grants.denied)).toEqual(others.map(config).sort());
    }
    return shell;
  }

  it("holds them in the launch's own Git directory and common directory only", () => withMxcWorkspace((parent) => {
    vi.spyOn(gitDiscovery, "hostSupportsVacantGitRows").mockReturnValue(true);
    const { main, common, linked: [first, second] } = repository(parent, ["first", "second"]);
    if (first === undefined || second === undefined) throw new Error("The fixture has no linked worktrees");
    expectHeld([main], [common], [first.store, second.store]);
    expectHeld([first.root, common], [common, first.store], [second.store]);
    // Two write roots: each one's own.
    expectHeld([main, second.root], [common, second.store], [first.store]);
    // A repository beneath a write root is no write root: nothing is stated for it.
    const nested = join(main, "vendor", "nested", ".git");
    mkdirSync(nested, { recursive: true });
    writeFileSync(join(nested, "HEAD"), "ref: refs/heads/main\n");
    expectHeld([main], [common], [first.store, second.store]);
  }));

  it("adds no watched row for 25 linked worktrees", () => withMxcWorkspace((parent) => {
    vi.spyOn(gitDiscovery, "hostSupportsVacantGitRows").mockReturnValue(true);
    const { main, common, linked } = repository(parent, Array.from({ length: 25 }, (_, index) => `linked-${index}`));
    const supported = expectHeld([main], [common], linked.map(({ store }) => store));
    const stores = join(common, "worktrees");
    expect((supported.watched ?? []).filter(row => isWindowsPathAtOrUnder(row.path, stores))).toEqual([]);
  }));

  it("releases silently when another linked worktree is removed during the run", async () => {
    const parent = realpathSync.native(mkdtempSync(join(tmpdir(), "mxc-worktree-removed-")));
    try {
      configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
      vi.spyOn(gitDiscovery, "hostSupportsVacantGitRows").mockReturnValue(true);
      const { main, common, linked: [, second] } = repository(parent, ["first", "second"]);
      if (second === undefined) throw new Error("The fixture has no second linked worktree");
      const grants = rankAdmittedMxcLists(shellLists([main]));
      const claim = claimMxcWatchedRows(grants.watched ?? [], { commandId: "worktree-removed" });
      claim.start();
      rmSync(second.store, { recursive: true });
      rmSync(second.root, { recursive: true });
      await expect(claim.release()).resolves.toBeUndefined();
      expect(worktreeConfigs(grants.watched?.map(({ path }) => path))).toEqual([config(common)]);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  it("holds both names of an enclosing repository and no other worktree's", () => withMxcWorkspace((parent) => {
    vi.spyOn(gitDiscovery, "hostSupportsVacantGitRows").mockReturnValue(true);
    const { common, linked: [first] } = repository(parent, ["first", "second"]);
    if (first === undefined) throw new Error("The fixture has no linked worktree");
    const project = join(first.root, "project");
    mkdirSync(project);
    const marker = join(first.root, ".git");
    const { observation: { grants } } = observeMxcShellFilesystem({ closedFiles: undefined, cwd: project, filesystem: shellLists([project]),
      gitDiscovery: { project, vacantWriteDenies: [join(project, ".git")] },
      enclosingRepository: { root: first.root, marker, markerFile: true, gitdir: first.store, common,
        rows: enclosingGitMetadataRows(first.store, common, []), movementPins: [marker, first.store, common], verify: () => {} } });
    const own = [config(common), config(first.store)].sort();
    expect(worktreeConfigs(grants.readonly)).toEqual(own);
    expect(worktreeConfigs(grants.watched?.map(({ path }) => path))).toEqual(own);
  }));
});

describe.runIf(process.platform === "win32")("contained Git discovery rows", () => {
  function rank(project: string, parent: string, denied: string[] = [], independent: string[] = []) {
    const marker = join(project, ".git");
    return rankMxcFilesystem(shellPolicyModel({
      allowWrite: [project, parent], allowRead: [], denyRead: [], denyWrite: [marker],
      independentWriteDenies: independent, protectedFloor: [], userDenyRead: denied,
    }), undefined, { project, cwd: project, vacantWriteDenies: [marker], independentWriteDenies: independent });
  }

  it("keeps the local vacant row and watches the denied ancestor marker", () => withMxcWorkspace(parent => {
    vi.spyOn(gitDiscovery, "hostSupportsVacantGitRows").mockReturnValue(true);
    const project = join(parent, "project");
    mkdirSync(project);
    const marker = join(project, ".git");
    const ancestor = join(parent, ".git");
    const result = rank(project, parent);
    expect(result.readonly).toContain(marker);
    expect(result.readonly).not.toContain(ancestor);
    expect(result.denied).toContain(ancestor);
    expect(result.denied).not.toContain(marker);
    expect(result.watched).toEqual([watchedUnder(project)(marker), watchedUnder(parent)(ancestor)]);
    expect(result.readwrite).toEqual(expect.arrayContaining([project, parent]));
  }));

  it("keeps a distinct vacant working-directory marker and its watch", () => withMxcWorkspace(parent => {
    vi.spyOn(gitDiscovery, "hostSupportsVacantGitRows").mockReturnValue(true);
    const project = join(parent, "project");
    const cwd = join(project, "nested");
    const projectMarker = join(project, ".git");
    const cwdMarker = join(cwd, ".git");
    const paths = [projectMarker, cwdMarker];
    mkdirSync(cwd, { recursive: true });
    const result = rankMxcFilesystem(shellPolicyModel({
      allowWrite: [project], allowRead: [], denyRead: [], denyWrite: paths, protectedFloor: [],
    }), undefined, { project, cwd, vacantWriteDenies: paths, independentWriteDenies: [] });
    expect(result.readonly).toEqual(expect.arrayContaining(paths));
    expect(result.watched).toEqual(expect.arrayContaining([
      watchedUnder(project)(projectMarker),
      watchedUnder(cwd)(cwdMarker),
    ]));
  }));

  it("refuses an unproved host before ranking a vacant Git marker", () => withMxcWorkspace(parent => {
    vi.spyOn(gitDiscovery, "hostSupportsVacantGitRows").mockReturnValue(false);
    const project = join(parent, "project");
    mkdirSync(project);
    expect(() => rank(project, parent)).toThrow(t("sandboxPolicy.windowsGitDiscoveryUnsupported"));
  }));

  it("keeps an exact user read deny and an independent write deny above discovery", () => withMxcWorkspace(parent => {
    vi.spyOn(gitDiscovery, "hostSupportsVacantGitRows").mockReturnValue(true);
    const project = join(parent, "project");
    mkdirSync(project);
    const marker = join(project, ".git");
    for (const result of [rank(project, parent, [marker]), rank(project, parent, [], [marker])]) {
      expect(result.readonly).not.toContain(marker);
      expect(result.denied).toContain(marker);
    }
  }));

  it("refuses an unrepresentable descendant read deny under a vacant marker", () => withMxcWorkspace(parent => {
    vi.spyOn(gitDiscovery, "hostSupportsVacantGitRows").mockReturnValue(true);
    const project = join(parent, "project");
    mkdirSync(project);
    const deny = join(project, ".git", "blocked");
    expect(() => rank(project, parent, [deny])).toThrow(deny);
  }));

  it("names a missing or mismatched immediate parent before emitting a candidate", () => withMxcWorkspace(parent => {
    vi.spyOn(gitDiscovery, "hostSupportsVacantGitRows").mockReturnValue(true);
    const project = join(parent, "project");
    const marker = join(project, ".git");
    expect(() => rank(project, parent)).toThrow(t("sandboxPolicy.windowsGitDiscoveryParentRefused", { path: marker }));
    mkdirSync(project);
    const realPin = facts.pinWindowsPaths;
    vi.spyOn(facts, "pinWindowsPaths").mockImplementation((paths, options) => realPin(paths, options).map((row, index) =>
      paths[index] === marker ? { ...row, ancestors: row.ancestors.map((part, partIndex) =>
        partIndex === row.ancestors.length - 1 ? { ...part, canonical: parent } : part) } : row));
    expect(() => rank(project, parent)).toThrow(t("sandboxPolicy.windowsGitDiscoveryParentRefused", { path: marker }));
  }));

  it("rejects nonlocal spellings and a linked marker instead of ranking their targets", () => withMxcWorkspace(parent => {
    vi.spyOn(gitDiscovery, "hostSupportsVacantGitRows").mockReturnValue(true);
    const project = join(parent, "project");
    const marker = join(project, ".git");
    mkdirSync(project);
    for (const path of [String.raw`\\example.invalid\share`, join(parent, "PROJ~1"), join(parent, "project.")]) {
      expect(() => rank(path, parent)).toThrow(t("sandboxPolicy.windowsGitDiscoveryParentRefused", { path }));
    }
    symlinkSync(parent, marker, "junction");
    expect(() => rank(project, parent)).toThrow(t("sandboxPolicy.windowsGitDiscoveryParentRefused", { path: marker }));
  }));

  it("keeps an unrelated write root and a cwd outside the project out of discovery", () => withMxcWorkspace(parent => {
    vi.spyOn(gitDiscovery, "hostSupportsVacantGitRows").mockReturnValue(true);
    const project = join(parent, "project");
    const sibling = join(parent, "sibling");
    mkdirSync(project);
    mkdirSync(sibling);
    const unrelated = join(sibling, ".git");
    const policy = shellPolicyModel({
      allowWrite: [project, sibling], allowRead: [], denyRead: [], denyWrite: [unrelated], protectedFloor: [],
    });
    const scope = { project, vacantWriteDenies: [unrelated], independentWriteDenies: [] };
    const inside = rankMxcFilesystem(policy, undefined, { ...scope, cwd: project });
    expect(inside.readonly).not.toContain(unrelated);
    expect(inside.denied).toContain(unrelated);
    const outside = rankMxcFilesystem(policy, undefined, { ...scope, cwd: sibling });
    expect(outside.readonly).not.toContain(join(project, ".git"));
    expect(outside.denied).toContain(unrelated);
  }));

  it("refuses a pattern prefix spelled beneath a project grant that resolves into an ancestor marker", () => withMxcWorkspace(parent => {
    vi.spyOn(gitDiscovery, "hostSupportsVacantGitRows").mockReturnValue(true);
    const project = join(parent, "project");
    mkdirSync(project);
    const ancestor = join(parent, ".git");
    mkdirSync(ancestor);
    writeFileSync(join(ancestor, "hidden.txt"), "deny");
    symlinkSync(ancestor, join(project, "linked"), "junction");
    const policy = (denied: string) => shellPolicyModel({
      allowWrite: [project], allowRead: [], denyRead: [], denyWrite: [], protectedFloor: [], userDenyRead: [denied],
    });
    const scope = { project, cwd: project, vacantWriteDenies: [], independentWriteDenies: [] };
    const result = rankMxcFilesystem(policy(join(ancestor, "*.txt")), undefined, scope);
    expect(result.readonly).not.toContain(ancestor);
    expect(result.denied).not.toContain(join(ancestor, "hidden.txt"));
    expect(() => rankMxcFilesystem(policy(join(project, "linked", "*.txt")), undefined, scope))
      .toThrow("its literal prefix overlaps a grant but resolves outside every grant");
  }));

  it("uses an already reopened path beneath a read mask without reopening its siblings", () => withMxcWorkspace(parent => {
    vi.spyOn(gitDiscovery, "hostSupportsVacantGitRows").mockReturnValue(true);
    const project = join(parent, "project");
    mkdirSync(project);
    const result = rankMxcFilesystem(shellPolicyModel({
      allowWrite: [project], allowRead: [], denyRead: [parent], denyWrite: [], protectedFloor: [],
    }), undefined, { project, cwd: project, vacantWriteDenies: [], independentWriteDenies: [] });
    expect(result.readonly).toContain(join(project, ".git"));
    expect(result.readonly).not.toContain(join(parent, ".git"));
  }));

  it("applies the numeric revision floor within each supported build family", () => {
    expect(gitDiscovery.supportsVacantGitRows("25H2", "26200", 10074)).toBe(false);
    expect(gitDiscovery.supportsVacantGitRows("25H2", "26200", 10075)).toBe(true);
    expect(gitDiscovery.supportsVacantGitRows("26H2", "26300", 10251)).toBe(true);
    expect(gitDiscovery.supportsVacantGitRows("26H2", "26200", 10251)).toBe(false);
    expect(gitDiscovery.supportsVacantGitRows("27H2", "27000", 10251)).toBe(false);
    expect(gitDiscovery.supportsVacantGitRows("25H2", "26200", Number.NaN)).toBe(false);
  });
});
