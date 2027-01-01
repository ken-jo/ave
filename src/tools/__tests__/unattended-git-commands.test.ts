// Every command Ave builds for an unattended git line goes through the same check as a command of the model, in both shells, and then really runs.
// Only the isolation itself is left out; unattended-git.native.test.ts has it on macOS.
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { configureHostResources } from "../../main/host-resources.js";
import { resolveShell } from "../../lib/shell-resolver.js";
import { toForwardSlashes } from "../../permissions/sandbox-path-spelling.js";
import { createSandboxWriteTest } from "../../permissions/sandbox-write-policy.js";
import * as powerShellInstallation from "../../shared/powershell-executable.js";
import * as powerShellStartup from "../../shared/powershell-startup-policy.js";
import { win32SystemBinary } from "../../shared/windows-system-path.js";
import { findShellPathPolicyViolation } from "../shell-path-policy.js";
import { captureShellWorkingDirectoryIdentity } from "../../permissions/shell-working-directory-identity.js";
import { checkedShellFolders, findPowerShellCommandPathViolation, unattendedGitPartContext } from "../shell-tools.js";
import type { ToolExecutionContext, ToolExecutionResult } from "../types.js";
import { runUnattendedGitLine, type UnattendedGitRun } from "../unattended-git.js";
import type { UnattendedGitStep } from "../../work-board/workflow/repository-remote.js";

const windows = process.platform === "win32";
const SHELLS: readonly UnattendedGitRun["dialect"][] = windows ? ["bash", "powershell"] : ["bash"];
let root = "", project = "", remote = "", built: string[] = [];
const git = (cwd: string, ...args: string[]): string => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const hook = (text: string): void => {
  const file = join(project, ".git", "hooks", "pre-push");
  mkdirSync(join(project, ".git", "hooks"), { recursive: true });
  writeFileSync(file, text);
  chmodSync(file, 0o755);
};

/** What a shell tool does with the command, without the isolation: the check of its text, then the run. */
const execute = (dialect: UnattendedGitRun["dialect"]): UnattendedGitRun["execute"] => async (command, folder, readable): Promise<ToolExecutionResult> => {
  built.push(command);
  const folders = checkedShellFolders({ extraAllowedDirectories: [], ...(readable === undefined ? {} : { isolatedRead: readable }) });
  const violation = dialect === "bash" ? findShellPathPolicyViolation(command, folder, project, folders, true)
    : await findPowerShellCommandPathViolation(command, folder, project, folders, true);
  if (violation) return { output: violation.reason, isError: true };
  const [program, args] = dialect === "bash" ? [windows ? resolveShell().cmd : "bash", ["-c", command]] as const : ["powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command]] as const;
  const { status, stdout, stderr } = spawnSync(program, args, { cwd: folder, encoding: "utf8" });
  return { output: `${stdout}${stderr}`, isError: status !== 0, metadata: { returncode: status ?? 1 } };
};
const run = (dialect: UnattendedGitRun["dialect"], step: UnattendedGitStep, over: Partial<UnattendedGitRun> = {}): Promise<ToolExecutionResult> =>
  runUnattendedGitLine({ kind: "remote", folders: [], step }, { cwd: project, dialect, timeoutMs: 60_000, signal: undefined, folderViolation: () => null, isolatedCanWrite: () => false,
    work: { runBegan: undefined, addressRule: async () => "allow" }, execute: execute(dialect), ...over });
const push = (over: Partial<Extract<UnattendedGitStep, { kind: "push" }>> = {}): UnattendedGitStep =>
  ({ kind: "push", remote: "origin", refs: ["HEAD:refs/heads/main"], flags: [], upstream: false, dryRun: false, skipsHook: false, ...over });
const fetch = (over: Partial<Extract<UnattendedGitStep, { kind: "fetch" }>> = {}): UnattendedGitStep => ({ kind: "fetch", remote: "origin", refs: [], flags: [], all: false, ...over });

beforeEach(() => {
  // The shell tool checks a command only on a launch it has pinned. Here the check is called without that launch.
  vi.spyOn(powerShellStartup, "isPowerShellStartupPinned").mockReturnValue(true);
  // A CI machine runs as administrator, where Ave trusts no installation.
  if (windows) vi.spyOn(powerShellInstallation, "resolveTrustedPowerShellExecutable").mockReturnValue({ executable: win32SystemBinary("WindowsPowerShell/v1.0/powershell.exe"), kind: "windows-powershell" });
  configureHostResources({ resourcePath: join(process.cwd(), "resources"), isPackaged: false });
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "ave-git-commands-")));
  project = join(root, "project");
  remote = join(root, "remote.git");
  built = [];
  const home = join(root, "home"), server = join(home, "ssh.cjs");
  mkdirSync(home);
  writeFileSync(server, `const service = /^git-((?:receive|upload)-pack) /.exec(process.argv.at(-1))[1];
process.exit(require("node:child_process").spawnSync("git", [service, ${JSON.stringify(remote)}], { stdio: "inherit" }).status ?? 1);`);
  const node = process.env.AVE_TEST_NODE_EXEC_PATH ?? "node";
  writeFileSync(join(home, ".gitconfig"), `[core]\n\tsshCommand = ${JSON.stringify(`'${toForwardSlashes(node)}' '${toForwardSlashes(server)}'`)}\n\tautocrlf = false\n[ssh]\n\tvariant = simple\n[init]\n\tdefaultBranch = main\n[user]\n\tname = Bob Example\n\temail = bob@example.invalid\n`);
  for (const [name, value] of Object.entries({ HOME: home, USERPROFILE: home, AVE_HOME: join(root, "state"), GIT_CONFIG_NOSYSTEM: "1" })) vi.stubEnv(name, value);
  git(root, "init", "-q", "--bare", remote);
  git(root, "init", "-q", project);
  git(project, "commit", "-q", "--allow-empty", "-m", "first");
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await cleanupTmpDir(root);
});

describe.each(SHELLS)("the commands Ave builds for git in %s", (dialect) => {
  it("push and set the remote-tracking refs the remote's settings map, without reading Ave's folder", async () => {
    git(project, "remote", "add", "-t", "main", "origin", "ssh://git@example.test/remote.git");
    const without = execute(dialect);
    const over: Partial<UnattendedGitRun> = { execute: (command, folder) => without(command, folder) };
    for (const message of ["second", "third"]) {
      git(project, "commit", "-q", "--allow-empty", "-m", message);
      const pushed = await run(dialect, push({ refs: ["HEAD:refs/heads/main", "HEAD:refs/heads/unmapped"], upstream: true }), over);
      expect(pushed, pushed.output).toMatchObject({ isError: false });
      // The answer first: it names what stopped the refs.
      expect(pushed.output).not.toContain("could not be moved");
      expect(git(project, "rev-parse", "refs/remotes/origin/main"), pushed.output).toBe(git(project, "rev-parse", "HEAD"));
    }
    const head = git(project, "rev-parse", "HEAD");
    expect(git(remote, "for-each-ref", "--format=%(refname) %(objectname)")).toBe(`refs/heads/main ${head}\nrefs/heads/unmapped ${head}`);
    expect(git(project, "for-each-ref", "--format=%(refname) %(objectname)", "refs/remotes")).toBe(`refs/remotes/origin/main ${head}`);
  });

  it("keep a push that arrived a push when the refs of the project cannot be moved", async () => {
    git(project, "remote", "add", "origin", "ssh://git@example.test/remote.git");
    const real = execute(dialect);
    const pushed = await run(dialect, push(), { execute: async (command, folder, readable) => command.includes("update-ref") ? { output: "the isolation did not start", isError: true } : real(command, folder, readable) });
    expect(pushed).toMatchObject({ isError: false, metadata: { returncode: 0 } });
    expect(pushed.output).toMatch(/^To ssh:[\s\S]*The push arrived at the remote, so do not push again\. Only the remote-tracking refs of the project could not be moved\.\nthe isolation did not start$/u);
    expect(git(remote, "rev-parse", "refs/heads/main")).toBe(git(project, "rev-parse", "HEAD"));
  });

  it("push nothing when the isolated half of the push could not run", async () => {
    git(project, "remote", "add", "origin", "ssh://git@example.test/remote.git");
    const pushed = await run(dialect, push(), { execute: async () => ({ output: "the isolation did not start", isError: true }) });
    expect(pushed).toMatchObject({ isError: true });
    expect(pushed.output).toContain("the isolation did not start");
    expect(git(remote, "for-each-ref")).toBe("");
  });

  it.runIf(!windows).each(["ssh://git@example.test/a/remote.git", "git@example.test:a/remote.git", "work-alias:remote.git"])("pass the check of the shell tool and do their work: %s", async (address) => {
    git(project, "remote", "add", "origin", address);
    hook("#!/bin/sh\ncat > hook-input\necho \"$1 $2\" >> hook-input\n");
    const pushed = await run(dialect, push({ upstream: true }));
    expect(pushed, pushed.output).toMatchObject({ isError: false });
    const head = git(project, "rev-parse", "HEAD");
    expect(git(remote, "rev-parse", "refs/heads/main")).toBe(head);
    expect(git(project, "rev-parse", "refs/remotes/origin/main")).toBe(head);
    expect(readFileSync(join(project, "hook-input"), "utf8")).toBe(`HEAD ${head} refs/heads/main ${"0".repeat(40)}\norigin ${address}\n`);

    const other = join(root, "other");
    git(root, "clone", "-q", remote, other);
    writeFileSync(join(other, "b.txt"), "b\n");
    git(other, "add", "b.txt");
    git(other, "commit", "-q", "-m", "theirs");
    git(other, "tag", "v1");
    git(other, "push", "-q", "origin", "HEAD:main", "v1");
    const pulled = await run(dialect, fetch({ refs: ["main"], merge: ["--no-rebase"] }));
    expect(pulled, pulled.output).toMatchObject({ isError: false });
    expect(existsSync(join(project, "b.txt"))).toBe(true);
    const fetched = await run(dialect, fetch({ flags: ["--tags"] }));
    expect(fetched, fetched.output).toMatchObject({ isError: false });
    expect(git(project, "rev-parse", "v1")).toBe(git(other, "rev-parse", "HEAD"));
    // A hook, what was pushed, what was pulled and its merge.
    expect(built.map(command => /^git '(?:-c' '[^']*' ')?(\w+)'/u.exec(command)?.[1])).toEqual(expect.arrayContaining(["hook", "fetch", "pull"]));
  });

  it.runIf(!windows).each([
    ["the person's settings", "--global", "fetch.prune", "fetch.pruneTags"],
    ["the project's settings", "--local", "fetch.prune", "fetch.pruneTags"],
    ["the remote's settings", "--local", "remote.origin.prune", "remote.origin.pruneTags"],
  ])("delete no ref of the project in a fetch or a pull when %s ask for it", async (_name, scope, ...keys) => {
    git(project, "remote", "add", "origin", "ssh://git@example.test/remote.git");
    git(project, "push", "-q", "origin", "HEAD:main", "HEAD:gone");
    git(project, "remote", "add", "other", "ssh://git@other.test/remote.git");
    for (const name of ["refs/remotes/origin/mine", "refs/remotes/other/main", "refs/heads/side", "refs/tags/mine"]) git(project, "update-ref", name, "HEAD");
    const other = join(root, "other");
    git(root, "clone", "-q", remote, other);
    git(other, "commit", "-q", "--allow-empty", "-m", "theirs");
    git(other, "tag", "theirs");
    git(other, "push", "-q", "origin", "HEAD:main", "theirs", ":gone");
    for (const key of keys) git(project, "config", scope, key, "true");
    const names = (): string[] => git(project, "for-each-ref", "--format=%(refname)").split("\n");
    const before = names();
    for (const step of [fetch(), fetch({ flags: ["--tags"] }), fetch({ refs: ["main"] }), fetch({ merge: ["--no-rebase"], refs: ["main"] })]) {
      const fetched = await run(dialect, step);
      expect(fetched, fetched.output).toMatchObject({ isError: false });
      expect(fetched.output).not.toContain("deleted");
      expect(names()).toEqual(expect.arrayContaining(before));
    }
    expect(git(project, "rev-parse", "origin/main", "theirs", "HEAD").split("\n")).toEqual(Array(3).fill(git(other, "rev-parse", "HEAD")));
  });

  it.runIf(!windows)("say why the hook stopped the push, and claim no more than is known", async () => {
    git(project, "remote", "add", "origin", "ssh://git@example.test/remote.git");
    hook("#!/bin/sh\necho no; exit 1\n");
    const failed = await run(dialect, push());
    expect(failed).toMatchObject({ isError: true, output: expect.stringMatching(/^no\nThe pre-push hook could not be started or did not pass\. Nothing was pushed\.$/u) });
    expect(await run(dialect, push(), { execute: async () => ({ output: "refused here", isError: true }) }))
      .toMatchObject({ isError: true, output: "refused here\nGit could not be run in isolation, which a push needs. Nothing was pushed." });
    hook("#!/no/such/program\n");
    expect((await run(dialect, push())).output).toMatch(/The pre-push hook could not be started or did not pass\. Nothing was pushed\.$/u);
    // What git itself answers: 2.36 to 2.39, before 2.36, and without the hook.
    for (const answer of ["error: unknown option `to-stdin'", "git: 'hook' is not a git command. See 'git --help'.", "error: cannot find a hook named pre-push"]) {
      const real = execute(dialect);
      const told = await run(dialect, push(), { execute: async (command, folder, readable) => command.includes("--to-stdin") ? { output: answer, isError: true, metadata: { returncode: 1 } } : real(command, folder, readable) });
      expect(told).toMatchObject({ isError: true, output: `${answer}\nThe pre-push hook could not be started or did not pass. Nothing was pushed.` });
    }
    expect(git(remote, "for-each-ref")).toBe("");
  });

  it.runIf(!windows)("need Git 2.40 for a hook, and only then", async () => {
    git(project, "remote", "add", "origin", "ssh://git@example.test/remote.git");
    hook("#!/bin/sh\nexit 0\n");
    const real = execute(dialect);
    const older = (version: string) => run(dialect, push(), { execute: async (command, folder, readable) => command.includes("--version") ? { output: `git version ${version}`, isError: false, metadata: { returncode: 0 } } : real(command, folder, readable) });
    for (const version of ["1.99.0", "2.34.1", "2.39.5 (Apple Git-154)"]) {
      expect(await older(version)).toMatchObject({ isError: true, output: `Pushing with nobody there needs Git 2.40 or newer for a project with a pre-push hook. The isolated shell finds ${version.split(" ")[0]}. Nothing was pushed.` });
    }
    expect(git(remote, "for-each-ref")).toBe("");
    for (const version of ["2.40.0", "3.0.1"]) expect((await older(version)).output).not.toContain("needs Git");
    git(project, "update-ref", "-d", "refs/remotes/origin/main");
    rmSync(join(project, ".git", "hooks", "pre-push"));
    git(project, "commit", "-q", "--allow-empty", "-m", "second");
    expect(await older("2.34.1")).toMatchObject({ isError: false });
  });

  it.runIf(!windows)("are refused the private folder without the one-call read", async () => {
    git(project, "remote", "add", "origin", "ssh://git@example.test/remote.git");
    const without = execute(dialect);
    git(project, "push", "-q", "origin", "HEAD:main");
    const fetched = await run(dialect, fetch({ refs: ["main"] }), { execute: (command, folder) => without(command, folder) });
    expect(fetched.output).toMatch(/outside[\s\S]*What was fetched could not be brought into the project/u);
  });
});

it("starts a part with the identity of its own folder and no other proof of the line", () => {
  const identity = captureShellWorkingDirectoryIdentity(project);
  const ofLine = { windowsNativeInvocation: {}, verifiedHostRead: true, hostShellExecutionPermit: {}, verifiedShellCommand: {}, preparedShellInvocation: {}, preCardPowerShellParse: {}, unattendedGit: {} };
  const line = { cwd: project, extraAllowedDirectories: [], metadata: {}, windowsContainerShellCwd: identity, ...ofLine } as unknown as ToolExecutionContext;
  const none = Object.fromEntries(Object.keys(ofLine).map(key => [key, undefined]));
  expect(unattendedGitPartContext(line, project, project)).toMatchObject({ ...none, windowsContainerShellCwd: identity });
  expect(unattendedGitPartContext(line, project, join(project, "sub", "..")).windowsContainerShellCwd).toBe(identity);
  // An admission without a usable proof stays one.
  expect(unattendedGitPartContext({ ...line, windowsContainerShellCwd: null }, project, project).windowsContainerShellCwd).toBeNull();
  mkdirSync(join(project, "sub"));
  expect(unattendedGitPartContext(line, project, join(project, "sub"), root)).toMatchObject({ ...none, windowsContainerShellCwd: undefined, isolatedRead: root });
});

// Settings of an earlier conversation: the time they were written says nothing here, only who can write them.
describe("the address of a repository with nobody there", () => {
  const address = "ssh://git@example.test/remote.git";
  const places: Record<string, () => string> = {
    "the project": () => project,
    "a working tree linked to it": () => { git(project, "worktree", "add", "-q", "tree", "-b", "tree"); return join(project, "tree"); },
    "a repository nested in it": () => { git(project, "init", "-q", "nested"); return join(project, "nested"); },
    "a repository nested in it that names another working tree": () => {
      git(project, "init", "-q", "nested");
      mkdirSync(join(root, "elsewhere"));
      git(join(project, "nested"), "config", "core.worktree", toForwardSlashes(join(root, "elsewhere")));
      return join(project, "nested");
    },
    "a repository nested in it with its store beside it": () => { git(project, "init", "-q", "--separate-git-dir", "store", "nested"); return join(project, "nested"); },
  };
  const closedToCommands = (name: string): boolean => name === "the project" || name.startsWith("a working tree") || name.startsWith("a repository nested in it") && !name.includes("store") && process.platform === "darwin";

  it.each(Object.entries(places))("counts as its own only where isolated commands cannot write it: %s", async (name, place) => {
    const cwd = place();
    if (!git(cwd, "remote").includes("origin")) git(cwd, "remote", "add", "origin", address);
    git(cwd, "commit", "-q", "--allow-empty", "-m", "here");
    const from = (rule: "allow" | undefined) => run("bash", push(), { cwd, isolatedCanWrite: createSandboxWriteTest([project]), work: { runBegan: Date.now() + 60_000, addressRule: async () => rule } });
    const without = await from(undefined);
    if (closedToCommands(name)) expect(without, without.output).toMatchObject({ isError: false });
    else {
      expect(without).toMatchObject({ isError: true, output: "The settings of this repository lie where isolated commands can write, so its address is a new connection, and nobody is there to allow it. A saved allow rule for the host allows it: WebFetch(domain:example.test)" });
      expect(git(remote, "for-each-ref")).toBe("");
      const allowed = await from("allow");
      expect(allowed, allowed.output).toMatchObject({ isError: false });
    }
    expect(git(remote, "rev-parse", "refs/heads/main")).toBe(git(cwd, "rev-parse", "HEAD"));
  });
});
