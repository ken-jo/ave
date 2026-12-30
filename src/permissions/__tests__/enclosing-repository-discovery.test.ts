import { linkSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { runGitProbeAsync } from "../../shared/host-git-probe.js";
import { setWindowsDriveQueryForTest } from "../../shared/windows-drive-locality.js";
import { configureEnclosingRepository, discoverEnclosingRepository, seatbeltSupportsEnclosingMetadata } from "../enclosing-repository-discovery.js";

vi.mock("../../shared/verified-executable.js", () => ({
  resolveVerifiedExecutable: () => ({ executable: "git" }),
}));
vi.mock("../../shared/host-git-probe.js", () => ({ runGitProbeAsync: vi.fn() }));
vi.mock("../../shared/windows-path-facts.js", async original => {
  const { windowsHandleMetadata } = await import("../../shared/verified-file-identity.js");
  const owned = (paths: string[]) => paths.map(path => ({
    exists: true, canonical: path, ...windowsHandleMetadata(path, true), reparseTag: 0, ancestors: [],
    currentUserSid: "owner", dacl: { owner: "owner" },
  }));
  return {
    ...await original<typeof import("../../shared/windows-path-facts.js")>(),
    readWindowsDacls: owned, readWindowsBootDacls: async (paths: string[]) => owned(paths),
  };
});

it.runIf(process.platform === "win32").each(["foreign", "linked", "wrong linked backlink", "submodule", "wrong submodule backlink"] as const)(
  "checks metadata association for a %s gitfile", async mode => {
    const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ave-gitfile-association-")));
    const superproject = join(base, "super");
    const superGitdir = join(superproject, ".git");
    const root = join(superproject, "checkout");
    const project = join(root, "project");
    const marker = join(root, ".git");
    const linked = mode === "linked" || mode === "wrong linked backlink";
    const common = linked || mode === "foreign" ? join(base, "other", ".git") : join(superGitdir, "modules", "module-name");
    const gitdir = linked ? join(common, "worktrees", "active") : common;
    setWindowsDriveQueryForTest(() => "\\Device\\HarddiskVolume1");
    configureEnclosingRepository(() => true);
    try {
      for (const path of [project, superGitdir, gitdir, join(common, "objects"), join(common, "refs")]) {
        mkdirSync(path, { recursive: true });
      }
      const worktree = relative(gitdir, mode === "wrong submodule backlink" ? superproject : root);
      writeFileSync(marker, `gitdir: ${relative(root, gitdir)}\n`);
      writeFileSync(join(common, "config"), linked || mode === "foreign" ? "[core]\n\tbare = false\n"
        : `[core]\n\tworktree = ${worktree.replaceAll("\\", "/")}\n`);
      writeFileSync(join(common, "HEAD"), "ref: refs/heads/main\n");
      if (linked) {
        const backlink = mode === "linked" ? marker : join(superproject, ".git");
        writeFileSync(join(gitdir, "gitdir"), `${backlink}\n`);
        writeFileSync(join(gitdir, "commondir"), "../..\n");
        writeFileSync(join(gitdir, "HEAD"), "ref: refs/heads/linked\n");
      }
      vi.mocked(runGitProbeAsync).mockImplementation(async (_executable, args) => {
        if (args.includes("--get-all")) return { exitCode: 0, stdout: `${worktree}\0` };
        if (args.includes("--file")) return { exitCode: 1, stdout: "" };
        return { exitCode: 0, stdout: `${[
          root, gitdir, common, join(gitdir, "HEAD"), join(common, "objects"), join(common, "config"), join(gitdir, "config.worktree"),
        ].join("\n")}\n` };
      });
      const grant = await discoverEnclosingRepository(project, project);
      if (mode === "linked" || mode === "submodule") {
        expect(grant).toMatchObject({ root, gitdir, common });
        expect(grant?.rows.writableRoots).toContain(gitdir);
      } else {
        expect(grant).toBeUndefined();
        if (mode === "foreign") expect(runGitProbeAsync).not.toHaveBeenCalled();
      }
    } finally {
      configureEnclosingRepository(() => false);
      setWindowsDriveQueryForTest();
      vi.mocked(runGitProbeAsync).mockReset();
      await cleanupTmpDir(base);
    }
  },
);

// A grant lets a sandboxed command write the enclosing repository's metadata, so anything Git could read differently refuses it.
describe.runIf(process.platform === "win32")("an ordinary repository above the project", () => {
  let base: string;
  let root: string;
  let project: string;
  let gitdir: string;
  let entries: string;
  let layout: { exitCode: number; stdout: string; stderr?: string };
  let onProbe: (args: readonly string[]) => void;
  const refusals: string[] = [];

  beforeEach(() => {
    base = realpathSync.native(mkdtempSync(join(tmpdir(), "ave-enclosing-")));
    root = join(base, "repository");
    project = join(root, "project");
    gitdir = join(root, ".git");
    for (const path of [project, join(gitdir, "objects", "info"), join(gitdir, "refs")]) mkdirSync(path, { recursive: true });
    writeFileSync(join(gitdir, "config"), "[core]\n\tbare = false\n");
    writeFileSync(join(gitdir, "HEAD"), "ref: refs/heads/main\n");
    entries = "";
    layout = { exitCode: 0, stdout: `${[
      root, gitdir, gitdir, join(gitdir, "HEAD"), join(gitdir, "objects"), join(gitdir, "config"), join(gitdir, "config.worktree"),
    ].join("\n")}\n` };
    onProbe = () => {};
    refusals.length = 0;
    setWindowsDriveQueryForTest(() => "\\Device\\HarddiskVolume1");
    configureEnclosingRepository(() => true);
    vi.mocked(runGitProbeAsync).mockImplementation(async (_executable, args) => {
      onProbe(args);
      if (args.includes("--file")) return { exitCode: entries === "" ? 1 : 0, stdout: entries };
      return layout;
    });
  });
  afterEach(async () => {
    configureEnclosingRepository(() => false);
    setWindowsDriveQueryForTest();
    vi.mocked(runGitProbeAsync).mockReset();
    await cleanupTmpDir(base);
  });

  const discover = (signal?: AbortSignal, cwd = project) => discoverEnclosingRepository(project, cwd, signal, reason => refusals.push(reason));

  it.each(["cancel", "setting", "layout", "owner clock"])("rejects a change in %s while reading owners before any Git probe", async kind => {
    const controller = new AbortController();
    const pending = discover(controller.signal);
    if (kind === "cancel") controller.abort();
    if (kind === "setting") configureEnclosingRepository(() => false);
    if (kind === "layout") mkdirSync(join(project, ".git"));
    if (kind === "owner clock") writeFileSync(join(gitdir, "new-entry"), "changed");
    expect(await pending).toBeUndefined();
    expect(runGitProbeAsync).not.toHaveBeenCalled();
    expect(refusals).toHaveLength(1);
  });

  it("grants it, and withdraws the grant when its configuration changes before launch", async () => {
    const grant = await discover();
    expect(refusals).toEqual([]);
    expect(grant).toMatchObject({ root, gitdir, common: gitdir });
    if (grant === undefined) throw new Error("No grant");
    expect(() => grant.verify()).not.toThrow();
    writeFileSync(join(gitdir, "config"), "[core]\n\tbare = false\n\thooksPath = elsewhere\n");
    expect(() => grant.verify()).toThrow("Enclosing repository changed before launch");
  });

  it.each([
    ["an include", () => { entries = "include.path\nother.config\0"; }, "Git config contains includes"],
    ["a hook path in a home directory", () => { entries = "core.hookspath\n~/hooks\0"; }, "Configured hook path cannot be verified"],
    ["an empty hook path", () => { entries = "core.hookspath\n\0"; }, "Configured hook path cannot be verified"],
    ["a hook path that holds the repository", () => { entries = `core.hookspath\n${base}\0`; }, "Configured hook path overlaps a required or protected path"],
    ["borrowed objects", () => { writeFileSync(join(gitdir, "objects", "info", "alternates"), `${base}\n`); }, "Git config is missing or object alternates are configured"],
    ["a configuration file shared by a hard link", () => { linkSync(join(gitdir, "config"), join(base, "other-name")); }, "Repository routing entry is not a regular file"],
    ["a layout Git reads elsewhere", () => { layout.stdout = layout.stdout.replace(root, base); }, "Git layout probe disagrees with the verified paths"],
    ["a layout Git cannot read", () => { layout = { exitCode: 1, stdout: "" }; }, "Git layout probe failed (exit 1)"],
    ["a configuration changed while it is read", () => {
      onProbe = args => { if (args.includes("--file")) writeFileSync(join(gitdir, "config"), "[core]\n\tbare = true\n\teditor = x\n"); };
    }, "Repository routing changed during probing"],
  ] as const)("refuses %s", async (_label, arrange, reason) => {
    arrange();
    expect(await discover()).toBeUndefined();
    expect(refusals).toEqual([expect.stringContaining(reason)]);
  });

  it("trusts a repository of another owner only by its exact path, for this one read", async () => {
    const readable = layout;
    layout = { exitCode: 128, stdout: "", stderr: `fatal: detected dubious ownership in repository at '${root}'` };
    onProbe = args => { if (args.some(arg => arg === `safe.directory=${root.replaceAll("\\", "/")}`)) layout = readable; };
    expect(await discover()).toMatchObject({ root, safeDirectory: root.replaceAll("\\", "/") });
  });

  it("refuses a cancelled launch, a folder outside the project and a disabled setting without asking Git", async () => {
    expect(await discover(AbortSignal.abort())).toBeUndefined();
    expect(await discover(undefined, base)).toBeUndefined();
    configureEnclosingRepository(() => false);
    expect(await discover()).toBeUndefined();
    expect(refusals).toEqual(["Launch cancelled", expect.stringContaining("Shell cwd is outside the project"), "Enclosing repository setting is off"]);
    expect(runGitProbeAsync).not.toHaveBeenCalled();
  });
});

it("requires both Seatbelt metadata directories to be inside the enclosing worktree", () => {
  const root = join(tmpdir(), "repo");
  const gitdir = join(root, ".git");
  const external = join(tmpdir(), "other", ".git");
  expect(seatbeltSupportsEnclosingMetadata({ root, gitdir, common: gitdir })).toBe(true);
  expect(seatbeltSupportsEnclosingMetadata({ root, gitdir, common: external })).toBe(false);
  expect(seatbeltSupportsEnclosingMetadata({ root, gitdir: external, common: gitdir })).toBe(false);
});
