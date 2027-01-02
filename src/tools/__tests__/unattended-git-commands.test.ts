// Every command Ave builds for an unattended git line goes through the same check as a command of the model, in both shells, and then really runs.
// Only the isolation itself is left out; unattended-git.native.test.ts has it on macOS.
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { runWithEffectGateContext } from "../../permissions/effect-enforcement.js";
import { configureHostResources } from "../../main/host-resources.js";
import { resolveShell } from "../../lib/shell-resolver.js";
import { toForwardSlashes } from "../../permissions/sandbox-path-spelling.js";
import { createSandboxWriteTest } from "../../permissions/sandbox-write-policy.js";
import * as powerShellInstallation from "../../shared/powershell-executable.js";
import * as powerShellStartup from "../../shared/powershell-startup-policy.js";
import { win32SystemBinary } from "../../shared/windows-system-path.js";
import { findShellPathPolicyViolation } from "../shell-path-policy.js";
import { captureShellWorkingDirectoryIdentity } from "../../permissions/shell-working-directory-identity.js";
import { checkedShellFolders, findPowerShellCommandPathViolation, unattendedGitPartContext, unattendedGitRun } from "../shell-tools.js";
import type { ToolExecutionContext, ToolExecutionResult } from "../types.js";
import { runUnattendedGitLine, type UnattendedGitRun } from "../unattended-git.js";
import type { UnattendedGitLine } from "../unattended-git-line.js";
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

/** The programs that git started through a shell in the isolated commands. The hooks are the person's own. */
const throughShell = (): unknown[] => {
  const started = readFileSync(join(root, "trace"), "utf8").split("\n").filter(line => line.includes('"child_start"')).map(line => JSON.parse(line) as { use_shell: boolean; child_class?: string; argv: string[] });
  expect(started.length).toBeGreaterThan(0);
  return started.filter(child => child.use_shell && child.child_class !== "hook").map(({ argv }) => argv);
};
/** A commit at the remote that the project does not have. */
const theirs = (name: string, ...more: string[]): string => {
  const other = join(root, "other");
  if (!existsSync(other)) git(root, "clone", "-q", remote, other);
  writeFileSync(join(other, name), `${name}\n`);
  git(other, "add", name);
  git(other, "commit", "-q", "-m", name);
  git(other, "push", "-q", "origin", "HEAD:main", ...more);
  return git(other, "rev-parse", "HEAD");
};

/** What a shell tool does with the command, without the isolation: the check of its text, then the run. */
const execute = (dialect: UnattendedGitRun["dialect"]): UnattendedGitRun["execute"] => async (command, folder, privateRead): Promise<ToolExecutionResult> => {
  built.push(command);
  const folders = checkedShellFolders({ extraAllowedDirectories: [], ...(privateRead === undefined ? {} : { privateRead }) });
  const violation = dialect === "bash" ? findShellPathPolicyViolation(command, folder, project, folders, true)
    : await findPowerShellCommandPathViolation(command, folder, project, folders, true);
  if (violation) return { output: violation.reason, isError: true };
  const [program, args] = dialect === "bash" ? [windows ? resolveShell().cmd : "bash", ["-c", command]] as const : ["powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command]] as const;
  const { status, stdout, stderr } = spawnSync(program, args, { cwd: folder, encoding: "utf8", env: { ...process.env, GIT_TRACE2_EVENT: join(root, "trace") } });
  return { output: `${stdout}${stderr}`, isError: status !== 0, metadata: { returncode: status ?? 1 } };
};
const run = (dialect: UnattendedGitRun["dialect"], step: UnattendedGitStep, over: Partial<UnattendedGitRun> = {}): Promise<ToolExecutionResult> =>
  runUnattendedGitLine({ kind: "remote", folders: [], step }, { cwd: project, dialect, timeoutMs: 60_000, signal: undefined, folderViolation: () => null, isolatedCanWrite: createSandboxWriteTest([project]), contacts: () => undefined,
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
      expect(pushed.output).not.toContain("could not all be moved");
      expect(git(project, "rev-parse", "refs/remotes/origin/main"), pushed.output).toBe(git(project, "rev-parse", "HEAD"));
    }
    const head = git(project, "rev-parse", "HEAD");
    expect(git(remote, "for-each-ref", "--format=%(refname) %(objectname)")).toBe(`refs/heads/main ${head}\nrefs/heads/unmapped ${head}`);
    expect(git(project, "for-each-ref", "--format=%(refname) %(objectname)", "refs/remotes")).toBe(`refs/remotes/origin/main ${head}`);
  });

  it("keep a push that arrived a push when the refs of the project cannot be moved", async () => {
    git(project, "remote", "add", "origin", "ssh://git@example.test/remote.git");
    const pushed = await run(dialect, push(), { execute: async () => ({ output: "the isolation did not start", isError: true }) });
    expect(pushed).toMatchObject({ isError: false, metadata: { returncode: 0 } });
    expect(pushed.output).toMatch(/^To ssh:[\s\S]*The push arrived at the remote, so do not push again\. Only the remote-tracking refs of the project could not all be moved\.\nthe isolation did not start\nNot moved: refs\/remotes\/origin\/main$/u);
    expect(git(remote, "rev-parse", "refs/heads/main")).toBe(git(project, "rev-parse", "HEAD"));
  });

  it.each(["ssh://git@example.test/a/remote.git", "git@example.test:a/remote.git", "work-alias:remote.git"])("pass the check of the shell tool and do their work: %s", async (address) => {
    git(project, "remote", "add", "origin", address);
    // On Windows a hook for sh is refused, so this one is for a program of its own.
    hook(windows ? `#!/usr/bin/node\nrequire("node:fs").writeFileSync("hook-input", require("node:fs").readFileSync(0, "utf8") + process.argv.slice(2).join(" ") + "\\n");\n`
      : "#!/bin/sh\ncat > hook-input\necho \"$1 $2\" >> hook-input\n");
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
    expect(built.map(command => /^git '(?:-c' '[^']*' ')?(\w+)'/u.exec(command)?.[1])).toEqual(expect.arrayContaining(["hook", "fetch", "merge"]));
    expect(throughShell()).toEqual([]);
  });

  const fetched = async (cwd: string, over: Partial<Extract<UnattendedGitStep, { kind: "fetch" }>> = {}): Promise<void> => {
    const result = await run(dialect, fetch(over), { cwd });
    expect(result, result.output).toMatchObject({ isError: false });
    expect(result.output).not.toContain("FETCH_HEAD was not written");
  };
  const pushedWithHousekeeping = (): void => {
    git(project, "remote", "add", "origin", "ssh://git@example.test/remote.git");
    for (const name of ["a", "b", "c"]) git(project, "commit", "-q", "--allow-empty", "-m", name);
    git(project, "push", "-q", "origin", "HEAD:main", "HEAD:old");
    // Housekeeping is due each time.
    for (const key of ["gc.autoDetach", "maintenance.autoDetach"]) git(root, "config", "--global", key, "false");
    git(root, "config", "--global", "gc.auto", "1");
  };
  const shallowClone = (): string => {
    const shallow = join(project, "shallow");
    git(project, "clone", "-q", "--depth", "1", `file://${toForwardSlashes(remote).replace(/^(?!\/)/u, "/")}`, shallow);
    git(shallow, "remote", "set-url", "origin", "ssh://git@example.test/remote.git");
    return shallow;
  };

  it("bring what was fetched into the project, also nothing, and into a shallow one", async () => {
    pushedWithHousekeeping();
    await fetched(project);
    expect(git(project, "rev-parse", "origin/old")).toBe(git(project, "rev-parse", "HEAD"));
    await fetched(project);
    const shallow = shallowClone();
    const tip = theirs("new.txt", ":old");
    await fetched(shallow);
    expect(git(shallow, "rev-list", "--count", "origin/main")).toBe("2");
    git(project, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    await fetched(project);
    expect(git(project, "for-each-ref", "--format=%(refname) %(objectname)", "refs/remotes").split("\n"))
      .toEqual([`refs/remotes/origin/HEAD ${tip}`, `refs/remotes/origin/main ${tip}`, `refs/remotes/origin/old ${git(project, "rev-parse", "HEAD")}`]);
    await fetched(project, { refs: ["main"] });
    expect(git(project, "rev-parse", "FETCH_HEAD")).toBe(tip);
    await fetched(project, { refs: ["main"] });
    expect(readFileSync(join(project, ".git", "FETCH_HEAD"), "utf8")).toBe(`${tip}\t\tbranch 'main' of ssh://example.test/remote\n`);
    expect(git(project, "fsck", "--connectivity-only")).toBe("");
    expect(throughShell()).toEqual([]);
  });

  // A linked working tree and a nested repository have a file of their own, and the shallow one asks for one branch only.
  it("list everything fetched where no name was given, with each object in the project, its linked working tree and a shallow one", async () => {
    pushedWithHousekeeping();
    git(project, "fetch", "-q", "origin");
    const shallow = shallowClone();
    theirs("new.txt", ":old");
    for (const cwd of [project, shallow]) git(cwd, "fetch", "-q", "origin");
    git(project, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    git(project, "worktree", "add", "-q", "--detach", "tree");
    const other = join(root, "other");
    git(other, "tag", "-a", "-m", "one", "one");
    git(other, "commit", "-q", "--allow-empty", "-m", "beside");
    git(other, "push", "-q", "origin", "HEAD:side", "one");
    for (const cwd of [project, join(project, "tree"), shallow]) {
      await fetched(cwd, { flags: ["--tags"] });
      const lines = readFileSync(git(cwd, "rev-parse", "--path-format=absolute", "--git-path", "FETCH_HEAD"), "utf8").trimEnd().split("\n");
      expect(lines.map(line => line.split("\t").at(-1)).sort(), cwd).toEqual(["branch 'main'", ...cwd === shallow ? [] : ["branch 'side'"], "tag 'one'"].map(what => `${what} of ssh://example.test/remote`));
      for (const line of lines) git(cwd, "cat-file", "-e", line.split("\t")[0] ?? "");
    }
    expect(git(project, "for-each-ref", "--format=%(refname)", "refs/remotes", "refs/tags").split("\n"))
      .toEqual(["refs/remotes/origin/HEAD", "refs/remotes/origin/main", "refs/remotes/origin/old", "refs/remotes/origin/side", "refs/tags/one"]);
    expect(git(project, "fsck", "--connectivity-only")).toBe("");
    expect(throughShell()).toEqual([]);
  });

  it.each([
    ["nothing", [], [], "refused"], ["--no-rebase", [], ["--no-rebase"], "merged"], ["--ff-only over a rebase", [["pull.rebase", "true"]], ["--ff-only"], "refused"],
    ["pull.rebase", [["pull.rebase", "true"]], [], "rebased"], ["pull.rebase=merges", [["pull.rebase", "merges"]], [], "rebased"], ["pull.rebase=false", [["pull.rebase", "false"]], [], "merged"],
    ["the branch over pull.rebase", [["pull.rebase", "true"], ["branch.main.rebase", "false"]], [], "merged"], ["pull.ff=only", [["pull.ff", "only"]], [], "refused"], ["a rebase by hand", [["pull.rebase", "interactive"]], [], "refused"],
  ] as const)("end a pull as git pull does, with the choice in %s", async (_name, settings, merge, end) => {
    git(project, "remote", "add", "origin", "ssh://git@example.test/remote.git");
    git(project, "push", "-q", "-u", "origin", "HEAD:main");
    const tip = theirs("theirs.txt");
    git(project, "commit", "-q", "--allow-empty", "-m", "ours");
    const ours = git(project, "rev-parse", "HEAD");
    for (const [key, value] of settings) git(root, "config", "--global", key, value);
    const pulled = await run(dialect, fetch({ merge }));
    expect(pulled, pulled.output).toMatchObject({ isError: end === "refused" });
    expect(git(project, "log", "-1", "--format=%P|%s")).toBe({ refused: `${git(project, "rev-parse", `${ours}^`)}|ours`, merged: `${ours} ${tip}|Merge remote-tracking branch 'origin/main'`, rebased: `${tip}|ours` }[end]);
    expect(throughShell()).toEqual([]);
  });

  it.each(["the person's settings", "the project's settings"])("change only the refs the remote changed, also where others change meanwhile and %s prune", async (where) => {
    git(project, "remote", "add", "origin", "ssh://git@example.test/remote.git");
    git(project, "commit", "-q", "--allow-empty", "-m", "second");
    const [first, second] = [git(project, "rev-parse", "HEAD^"), git(project, "rev-parse", "HEAD")];
    git(project, "push", "-q", "origin", ...["main", "gone", "kept", "forced", "back"].map(name => `HEAD:${name}`), "HEAD:refs/tags/moved");
    git(project, "config", "--add", "remote.origin.fetch", "+refs/heads/forced:refs/mine/forced");
    git(project, "config", "--add", "remote.origin.fetch", "+refs/tags/moved:refs/tags/moved");
    git(project, "fetch", "-q");
    for (const key of ["fetch.prune", "fetch.pruneTags"]) git(project, "config", ...where === "the project's settings" ? [] : ["--global"], key, "true");
    const tip = theirs("new.txt", ":gone", ":back", "HEAD:refs/tags/new", "HEAD:refs/tags/same", `+${first}:forced`, `+${first}:refs/tags/moved`, "HEAD:kept");
    const before = execute(dialect);
    const result = await run(dialect, fetch(), {
      // Once while the remote is asked, and once more when the isolated git is about to start.
      work: { runBegan: undefined, addressRule: async () => {
        git(project, "update-ref", "refs/remotes/origin/kept", first);
        git(project, "update-ref", "refs/remotes/origin/back", first);
        git(project, "tag", "early");
        return "allow";
      } },
      execute: async (...command) => { if (built.length === 0) git(project, "tag", "late"); return before(...command); },
    });
    expect(result, result.output).toMatchObject({ isError: false });
    expect(result.output).toContain("left as it is: refs/remotes/origin/kept");
    expect(Object.fromEntries(git(project, "for-each-ref", "--format=%(refname) %(objectname)", "refs/remotes", "refs/tags", "refs/mine").split("\n")
      .filter(line => !line.includes("/origin/HEAD ")).map(line => line.split(" ")))).toEqual({
      "refs/remotes/origin/gone": second,
      "refs/mine/forced": first, "refs/remotes/origin/back": first, "refs/remotes/origin/forced": first, "refs/remotes/origin/kept": first, "refs/remotes/origin/main": tip,
      "refs/tags/early": second, "refs/tags/late": second, "refs/tags/moved": first, "refs/tags/new": tip, "refs/tags/same": tip,
    });
    const noted = join(project, ".git", "FETCH_HEAD"), text = readFileSync(noted, "utf8");
    theirs("newer.txt");
    const dry = await run(dialect, fetch({ flags: ["--dry-run"] }));
    expect(dry, dry.output).toMatchObject({ isError: false });
    expect(readFileSync(noted, "utf8")).toBe(text);
    expect(git(project, "rev-parse", "origin/main")).toBe(tip);
    expect(throughShell()).toEqual([]);
  });

  it.each([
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

  it.each([["merge", "--no-rebase"], ["rebase", undefined]])("%s the commit that was fetched, wherever its name points by then", async (verb, flag) => {
    git(project, "remote", "add", "origin", "ssh://git@example.test/remote.git");
    git(project, "push", "-q", "-u", "origin", "HEAD:main");
    git(project, "config", "pull.rebase", "true");
    const tip = theirs("theirs.txt"), other = git(project, "commit-tree", "-m", "another", "HEAD^{tree}"), really = execute(dialect);
    git(project, "commit", "-q", "--allow-empty", "-m", "ours");
    const pulled = await run(dialect, fetch({ merge: flag === undefined ? [] : [flag] }), {
      execute: async (...command) => { if (command[0].includes(`git ${verb}`) || command[0].includes(`'${verb}'`)) git(project, "update-ref", "refs/remotes/origin/main", other); return really(...command); },
    });
    expect(pulled, pulled.output).toMatchObject({ isError: false });
    expect(git(project, "rev-parse", "origin/main")).toBe(other);
    expect(git(project, "rev-list", "HEAD").split("\n")).toContain(tip);
    expect(git(project, "rev-list", "HEAD").split("\n")).not.toContain(other);
  });

  it.each(["a folder of the repository", "a repository in a folder of the project"])("fetch and pull from %s", async (place) => {
    const folder = join(project, "sub");
    git(project, "remote", "add", "origin", "ssh://git@example.test/remote.git");
    git(project, "push", "-q", "-u", "origin", "HEAD:main");
    const head = git(project, "rev-parse", "HEAD"), nested = place !== "a folder of the repository";
    if (nested) git(project, "clone", "-q", "ssh://git@example.test/remote.git", "sub");
    else mkdirSync(folder);
    const first = theirs("first.txt");
    const fetched = await run(dialect, fetch(), { cwd: folder });
    expect(fetched, fetched.output).toMatchObject({ isError: false });
    expect(git(folder, "rev-parse", "origin/main", "HEAD")).toBe(`${first}\n${head}`);
    const tip = theirs("second.txt"), pulled = await run(dialect, fetch({ merge: ["--ff-only"] }), { cwd: folder });
    expect(pulled, pulled.output).toMatchObject({ isError: false });
    expect(git(folder, "rev-parse", "origin/main", "HEAD")).toBe(`${tip}\n${tip}`);
    expect(git(project, "rev-parse", "HEAD")).toBe(nested ? head : tip);
  });

  it("move no branch that changed in the last moment or that is in use, and name what is in the way", async () => {
    git(project, "remote", "add", "origin", "ssh://git@example.test/remote.git");
    git(project, "push", "-q", "origin", "HEAD:main", "HEAD:old");
    git(project, "fetch", "-q");
    git(project, "branch", "side");
    git(project, "branch", "held");
    theirs("new.txt", ":old");
    const last = git(project, "commit-tree", "-p", "HEAD", "-m", "last moment", "HEAD^{tree}"), really = execute(dialect);
    const late = await run(dialect, fetch({ refs: ["main:early", "main:side"] }), {
      execute: async (...command) => { git(project, "update-ref", "refs/heads/side", last); return really(...command); },
    });
    expect(late).toMatchObject({ isError: true, output: expect.stringMatching(/cannot lock ref 'refs\/heads\/side'[\s\S]*\nMoved: refs\/heads\/early\nNot moved: refs\/heads\/side, refs\/remotes\/origin\/main\n/u) });
    expect(late.output).not.toContain("->");
    expect(git(project, "rev-parse", "side")).toBe(last);
    // Checked out in another working tree, then only held by a bisect there.
    git(project, "worktree", "add", "-q", "tree", "held");
    const inUse = { isError: true, output: expect.stringMatching(/^From \S+\nrefusing to fetch into refs\/heads\/held: .*\nNot moved: refs\/heads\/held, refs\/remotes\/origin\/main\n/u) };
    expect(await run(dialect, fetch({ refs: ["main:held"] }))).toMatchObject(inUse);
    git(join(project, "tree"), "bisect", "start");
    git(join(project, "tree"), "checkout", "-q", "--detach");
    expect(await run(dialect, fetch({ refs: ["main:held"] }))).toMatchObject(inUse);
    expect(git(project, "rev-parse", "held")).toBe(git(project, "rev-parse", "HEAD"));
    git(project, "config", "fetch.prune", "true");
    expect(await run(dialect, fetch())).toMatchObject({ isError: false, output: expect.stringContaining("Ave removes no refs here") });
    theirs("newer.txt", "HEAD:old/x");
    expect(await run(dialect, fetch())).toMatchObject({ isError: true, output: expect.stringContaining("refs/remotes/origin/old is in the way of origin/old/x") });
  });

  it.runIf(!windows)("say why the hook stopped the push, and claim no more than is known", async () => {
    git(project, "remote", "add", "origin", "ssh://git@example.test/remote.git");
    hook("#!/bin/sh\necho no; exit 1\n");
    const failed = await run(dialect, push());
    expect(failed).toMatchObject({ isError: true, output: expect.stringMatching(/^no\nThe pre-push hook could not be started or did not pass\. Nothing was pushed\.$/u) });
    expect(await run(dialect, push(), { execute: async () => ({ output: "refused here", isError: true }) }))
      .toMatchObject({ isError: true, output: "refused here\nThe pre-push hook could not be started. Nothing was pushed." });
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

  it("are refused the private folder without the one-call read", async () => {
    git(project, "remote", "add", "origin", "ssh://git@example.test/remote.git");
    const without = execute(dialect);
    git(project, "push", "-q", "origin", "HEAD:main");
    const fetched = await run(dialect, fetch({ refs: ["main"] }), { execute: (command, folder) => without(command, folder) });
    expect(fetched.output).toMatch(/outside[\s\S]*What was fetched could not all be brought into the project/u);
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
  expect(unattendedGitPartContext(line, project, join(project, "sub"))).toMatchObject({ ...none, windowsContainerShellCwd: undefined });
  // Leave to read a private folder is for the one part it was issued to.
  const [grant, other] = [{ folder: root }, { folder: root }];
  expect(unattendedGitPartContext({ ...line, privateRead: other }, project, project, grant).privateRead).toBe(grant);
  expect(unattendedGitPartContext({ ...line, privateRead: other }, project, project)).toMatchObject({ privateRead: undefined });
});

// The turn then counts what came from outside, as after an isolated command that the proxy let through.
describe("a git line that Ave runs itself counts as a contact", () => {
  const line = (step: UnattendedGitStep): UnattendedGitLine => ({ kind: "remote", folders: [], step });
  const contactsOf = async (at: UnattendedGitLine, onNetworkContact: () => void = () => undefined, rule: "allow" | "refuse" = "allow"): Promise<{ result: ToolExecutionResult; contacts: number }> => {
    const contact = vi.fn(onNetworkContact), context = { cwd: project, extraAllowedDirectories: [], metadata: {} } as unknown as ToolExecutionContext;
    const result = await runWithEffectGateContext({ toolName: "bash", headless: true, onNetworkContact: contact }, () => runUnattendedGitLine(at, {
      ...unattendedGitRun(context, { runBegan: undefined, addressRule: async () => rule }, project, 60, "bash", async () => ({ output: "", isError: true })), execute: execute("bash") }));
    return { result, contacts: contact.mock.calls.length };
  };
  beforeEach(() => {
    git(project, "remote", "add", "origin", "ssh://git@example.test/remote.git");
    git(project, "push", "-q", "-u", "origin", "HEAD:main");
  });

  it.each([["fetch", fetch()], ["pull", fetch({ merge: ["--ff-only"] })]])("%s", async (_name, step) => {
    theirs("new.txt");
    expect(await contactsOf(line(step))).toMatchObject({ result: { isError: false }, contacts: 1 });
  });

  it("from just before git starts, so also when it fails on the way", async () => {
    // The remote goes away at the report. A git that had started before it would still find the remote.
    expect(await contactsOf(line(fetch()), () => renameSync(remote, `${remote}.gone`))).toMatchObject({ result: { isError: true }, contacts: 1 });
  });

  it("when the answer of the remote is what stops a push", async () => {
    theirs("new.txt");
    git(project, "commit", "-q", "--allow-empty", "-m", "ours");
    expect(await contactsOf(line(push()))).toMatchObject({ result: { isError: true }, contacts: 1 });
  });

  it("but not a push refused before, or a line with no remote part", async () => {
    expect(await contactsOf(line(push({ skipsHook: true })))).toMatchObject({ result: { isError: true }, contacts: 0 });
    expect(await contactsOf(line(push()), undefined, "refuse")).toMatchObject({ result: { isError: true }, contacts: 0 });
    expect(await contactsOf({ kind: "isolated", text: "git status" })).toMatchObject({ result: { isError: false }, contacts: 0 });
  });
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

/** One pull: what both sides have, the word on the line, the settings. */
interface PullCase { state: string; flag?: string; settings: Record<string, string | undefined> }
// `taken` is what the remote has withdrawn: a rebase leaves it out.
// Starting programs is slow on Windows, and the choice is the same everywhere: there only what the settings choose where both sides have commits.
const pulls = new Map<string, PullCase[]>();
const pull = (kind: string, one: PullCase): void => { pulls.set(kind, [...pulls.get(kind) ?? [], one]); };
for (const state of !windows ? ["behind", "diverged", "on what was withdrawn"] : ["diverged"]) for (const ff of [undefined, "true", "false", "only"]) for (const rebase of [undefined, "true", "merges"])
  for (const flag of !windows && state !== "on what was withdrawn" ? [undefined, "--ff-only", "--no-ff", "--ff", "--no-rebase"] : [undefined]) for (const mergeFf of state === "behind" && flag === undefined ? [undefined, "false"] : [undefined]) {
    pull(`${state}, ${flag ?? (mergeFf === undefined ? "no word" : `merge.ff ${mergeFf}`)}`, { state, flag, settings: { "pull.ff": ff, "pull.rebase": rebase, "merge.ff": mergeFf } });
  }
// What a value means is git's to say.
for (const state of ["behind", "diverged"]) for (const [key, value] of [["pull.rebase", ""], ["pull.rebase", "Merges"], ["pull.rebase", "2"], ["pull.rebase", "other"], ["branch.main.rebase", "other"], ["pull.ff", ""], ["pull.ff", "ONLY"]] as const) {
  pull(`${state}, unusual values`, { state, settings: { [key]: value } });
}

describe("end every pull as git pull does, whatever the settings and words choose", () => {
  /** The remote and the project before a pull, built once. Nothing in them names the folder they lie in. */
  let prepared: { folder: string; taken: string; starts: Record<string, string> } | undefined;
  const prepare = (): NonNullable<typeof prepared> => {
    git(project, "remote", "add", "origin", "ssh://git@example.test/remote.git");
    git(project, "commit", "-q", "--allow-empty", "-m", "base");
    const base = git(project, "rev-parse", "HEAD");
    git(project, "push", "-q", "-u", "origin", "HEAD:main");
    const taken = theirs("taken.txt");
    git(project, "fetch", "-q");
    git(join(root, "other"), "reset", "-q", "--hard", base);
    git(join(root, "other"), "push", "-q", "-f", "origin", "HEAD:main");
    theirs("theirs.txt");
    const ours = (on: string): string => {
      git(project, "reset", "-q", "--hard", on);
      git(project, "commit", "-q", "--allow-empty", "-m", "ours");
      return git(project, "rev-parse", "HEAD");
    };
    const starts = { behind: base, diverged: ours(base), "on what was withdrawn": ours(taken) };
    const folder = mkdtempSync(join(tmpdir(), "ave-git-pulls-"));
    cpSync(project, join(folder, "project"), { recursive: true });
    cpSync(remote, join(folder, "remote.git"), { recursive: true });
    return { folder, taken, starts };
  };
  afterAll(async () => {
    if (prepared) await cleanupTmpDir(prepared.folder);
  });

  it.each([...pulls])("%s", { timeout: 300_000 }, async (_kind, cases) => {
    prepared ??= prepare();
    const { folder: from, taken, starts } = prepared;
    const twin = join(root, "twin"), config = join(root, "home", ".gitconfig"), plainConfig = readFileSync(config, "utf8");
    for (const [name, to] of [["project", project], ["project", twin], ["remote.git", remote]] as const) {
      if (existsSync(to)) renameSync(to, `${to}-fresh`);
      cpSync(join(from, name), to, { recursive: true });
    }
    const shown = (folder: string) => git(folder, "log", "--graph", "--format=%s", "HEAD").replaceAll(/Merge .*/gu, "merge") + git(folder, "status", "--porcelain");
    for (const { state, flag, settings } of cases) {
      for (const folder of [project, twin]) {
        git(folder, "reset", "-q", "--hard", starts[state] ?? "");
        git(folder, "update-ref", "refs/remotes/origin/main", taken);
      }
      writeFileSync(config, plainConfig);
      for (const [key, value] of Object.entries(settings)) if (value !== undefined) git(root, "config", "--global", key, value);
      const plain = spawnSync("git", ["pull", "--no-edit", ...flag === undefined ? [] : [flag]], { cwd: twin, encoding: "utf8" });
      const ours = await run("bash", fetch({ merge: flag === undefined ? [] : [flag] }));
      expect.soft({ failed: ours.isError, shown: shown(project) }, `${state}, ${JSON.stringify(settings)} ${flag}\n${ours.output}\n${plain.stderr}`)
        .toEqual({ failed: plain.status !== 0, shown: shown(twin) });
    }
  });
});
