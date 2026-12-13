import { join, resolve, win32 } from "node:path";
import { describe, expect, it } from "vitest";
import { crossesEnclosingRootFloor, enclosingRepositoryFitsWrites, isEnclosingPath } from "../enclosing-repository-discovery.js";
import { buildMxcShellRequest, mxcRequestArgs, selectMxcEnclosingRequest } from "../mxc-windows.js";
import { WINDOWS_COMMAND_LINE_LIMIT, WINDOWS_COMMAND_LINE_MARGIN, windowsCommandLineLength } from "../../shared/windows-command-line.js";
import { ENCLOSING_GIT_DENIES, enclosingGitMetadataRows } from "../enclosing-repository-policy.js";

const COMMON = resolve("fixture", "repository", ".git");

describe("enclosing repository metadata rows", () => {
  it("covers each protected layout and control name with an exact lock row", () => {
    const names = [
      "config", "config.worktree", "hooks", "info", "objects/info", "description", "shallow", "commondir", "gitdir",
      "modules", "branches", "remotes", "worktrees", "rebase-merge", "rebase-apply", "sequencer", "rr-cache", "common",
      "BISECT_ANCESTORS_OK", "BISECT_EXPECTED_REV", "BISECT_FIRST_PARENT", "BISECT_HEAD", "BISECT_LOG", "BISECT_NAMES",
      "BISECT_RESET_WHEN_FOUND", "BISECT_RUN", "BISECT_START", "BISECT_TERMS", "NOTES_MERGE_PARTIAL",
      "NOTES_MERGE_REF", "NOTES_MERGE_WORKTREE", "MERGE_RR", "MERGE_AUTOSTASH", "SQUASH_MSG",
      "gc.pid", "gc.log", "objects/maintenance.lock", "fsmonitor--daemon.ipc", "fsmonitor--daemon",
    ];
    expect(ENCLOSING_GIT_DENIES.map(({ name }) => name)).toEqual(names.flatMap((name) => [name, `${name}.lock`]));
    const { controls } = enclosingGitMetadataRows(COMMON, COMMON, []);
    for (const name of ["hooks", "info", "objects/info", "worktrees", "NOTES_MERGE_PARTIAL", "NOTES_MERGE_WORKTREE", "fsmonitor--daemon"]) {
      expect(controls).toContainEqual({ path: join(COMMON, name), extent: "subtree" });
    }
  });

  it("keeps file publication pairs and ref stores writable", () => {
    const rows = enclosingGitMetadataRows(COMMON, COMMON, []);
    const slots = ["index", "HEAD", "ORIG_HEAD", "FETCH_HEAD", "COMMIT_EDITMSG", "MERGE_HEAD", "MERGE_MSG",
      "MERGE_MODE", "AUTO_MERGE", "CHERRY_PICK_HEAD", "REVERT_HEAD", "packed-refs"];
    expect(new Set(rows.fileSlots)).toEqual(new Set(slots.flatMap((name) => [join(COMMON, name), join(COMMON, `${name}.lock`)])));
    expect(rows.subtreeSlots).toEqual(["objects", "refs", "logs", "reftable"].map((name) => join(COMMON, name)));
    expect(rows.writableRoots).toEqual([COMMON]);
    for (const name of ["reftable", "sharedindex.1234", "sharedindex_1234", "next-index-1234"]) {
      expect(rows.controls.map(({ path }) => path)).not.toContain(join(COMMON, name));
    }
  });

  it("carves out the active worktree while protecting its routing files", () => {
    const carrier = join(COMMON, "worktrees");
    const active = join(carrier, "active");
    const hooks = resolve("fixture", "hooks");
    const rows = enclosingGitMetadataRows(active, COMMON, [hooks]);
    expect(rows.writableRoots).toEqual([COMMON, active]);
    expect(rows.readonlyCarrier).toBe(carrier);
    expect(rows.fileSlots).toContain(join(active, "index.lock"));
    expect(rows.fileSlots).toContain(join(COMMON, "packed-refs.lock"));
    expect(rows.controls).toEqual(expect.arrayContaining([
      { path: join(COMMON, "index"), extent: "literal" },
      { path: join(active, "gitdir"), extent: "literal" },
      { path: join(active, "commondir"), extent: "literal" },
      { path: join(active, "config.worktree.lock"), extent: "literal" },
      { path: hooks, extent: "subtree" },
    ]));
    expect(rows.controls.some(({ path }) => path === carrier || path === join(active, "index"))).toBe(false);
    expect(() => enclosingGitMetadataRows(join(COMMON, "other"), COMMON, [])).toThrow("Invalid active worktree entry");
  });
});

describe("enclosing repository admission", () => {
  it("refuses a drive, home, and application state boundary", () => {
    const root = resolve("fixture");
    const home = join(root, "account");
    const state = join(home, ".app");
    expect(crossesEnclosingRootFloor(root, [home], state)).toBe(true);
    expect(crossesEnclosingRootFloor(home, [home], state)).toBe(true);
    expect(crossesEnclosingRootFloor(join(state, "repo"), [home], state)).toBe(true);
    expect(crossesEnclosingRootFloor(join(home, "work", "repo"), [home], state)).toBe(false);
    expect(crossesEnclosingRootFloor(join(state, "ab", "repo"), [home], state)).toBe(true);
    expect(crossesEnclosingRootFloor(home, [], join(home, "ab", "state"))).toBe(true);
    expect(isEnclosingPath(join(home, "ab"), home)).toBe(true);
    expect(isEnclosingPath(join(home, "ab", "file"), home)).toBe(true);
    expect(isEnclosingPath(join(root, "ab"), home)).toBe(false);
  });

  it("accepts existing project writes and rejects sibling and metadata overlaps", () => {
    const root = resolve("fixture", "repo");
    const project = join(root, "project");
    const marker = join(root, ".git");
    const grant = {
      root, marker, gitdir: marker, common: marker, markerFile: false, movementPins: [marker],
      rows: enclosingGitMetadataRows(marker, marker, []), verify() {},
    };
    expect(enclosingRepositoryFitsWrites(grant, project, [project, resolve("fixture", "scratch")])).toBe(true);
    expect(enclosingRepositoryFitsWrites(grant, project, [join(project, "ab"), resolve("fixture", "scratch")])).toBe(true);
    for (const extra of [root, join(root, "sibling"), join(root, "ab"), marker]) {
      expect(enclosingRepositoryFitsWrites(grant, project, [project, extra])).toBe(false);
    }
  });

  it.runIf(process.platform === "win32")("selects long plain and linked requests even when linked needs the policy pipe", () => {
    const root = win32.join("C:\\workspace", "department".padEnd(52, "a"), "repository".padEnd(53, "b"));
    expect(root.length).toBeGreaterThanOrEqual(117);
    const project = win32.join(root, "app");
    const marker = win32.join(root, ".git");
    const launcher = "C:\\Program Files\\App\\wxc-exec.exe";
    const build = (gitdir?: string, common?: string) => {
      const rows = gitdir === undefined || common === undefined ? undefined : enclosingGitMetadataRows(gitdir, common, []);
      return buildMxcShellRequest({
        commandLine: "powershell.exe -NoProfile -Command git status",
        cwd: project, env: { SystemRoot: "C:\\Windows", LocalAppData: "C:\\Temp", PATH: "C:\\Windows\\System32" },
        proxyUrl: "http://127.0.0.1:10000", timeoutMs: 10_000,
        gitDiscovery: { ceiling: rows === undefined ? root : win32.dirname(root) },
        grants: {
          readwrite: [project, ...(rows?.writableRoots ?? [])],
          readonly: rows === undefined ? [] : [root, ...(rows.readonlyCarrier === undefined ? [] : [rows.readonlyCarrier, marker])],
          denied: rows === undefined ? [marker] : rows.controls.map(control => control.path),
        },
      });
    };
    const baseline = build();
    const plain = build(marker, marker);
    const common = win32.join(win32.dirname(root), "primary".padEnd(53, "c"), ".git");
    const linked = build(win32.join(common, "worktrees", "active-worktree"), common);
    const inlineLimit = WINDOWS_COMMAND_LINE_LIMIT - WINDOWS_COMMAND_LINE_MARGIN;
    expect(windowsCommandLineLength(launcher, mxcRequestArgs(plain, launcher))).toBeLessThan(inlineLimit - 3_000);
    expect(selectMxcEnclosingRequest(baseline, plain)).toBe(plain);
    expect(() => mxcRequestArgs(linked, launcher)).toThrow(/policy is too large/u);
    expect(selectMxcEnclosingRequest(baseline, linked)).toBe(linked);
  });
});
