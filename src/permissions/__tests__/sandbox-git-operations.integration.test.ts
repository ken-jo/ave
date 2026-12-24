import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initializeRequiredPosixShell, runNativePosixShell, shouldSkipNativeSandboxTests } from "../../__tests__/support/native-sandbox.js";
import { shellQuote } from "../../lib/shell-resolver.js";
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";
import { isOsSandboxActive, resetOsSandbox } from "../os-sandbox.js";
import { getLocale, setLocale } from "../../i18n/index.js";
import { isHostGitWorkspaceAvailable } from "../../shared/host-git.js";

// Without background maintenance: it prunes the hand-made linked worktrees while a test runs.
const gitEnv = {
  ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "maintenance.auto", GIT_CONFIG_VALUE_0: "false",
};
const GIT_IDENTITY = "-c user.name=Fixture -c user.email=fixture@example.invalid";
const PROTECTED_METADATA_FILES = [
  "hooks/pre-commit", "config", "config.worktree", "commondir", "gitdir",
  "modules/child/hooks/pre-commit", "modules/child/config", "modules/child/config.worktree",
  "modules/child/modules/grandchild/hooks/pre-commit", "modules/child/modules/grandchild/config",
  "modules/child/modules/grandchild/config.worktree",
  // Patterns cover sibling worktrees and nested repositories on macOS only.
  ...(process.platform === "darwin" ? ["worktrees/linked/config.worktree", "worktrees/linked/commondir", "worktrees/linked/gitdir"] : []),
  "objects/info/alternates", "objects/info/http-alternates", "remotes/origin", "branches/origin",
  ...(process.platform === "linux" ? ["info/attributes"] : []),
] as const;
const REPOSITORY_DEPTHS = process.platform === "darwin" ? [0, 1, 4] : [0];

describe.skipIf(shouldSkipNativeSandboxTests())("native repository metadata operations", () => {
  let root: string;
  let previousLocale: ReturnType<typeof getLocale>;

  function hostGit(cwd: string, ...args: string[]): string {
    const result = spawnSync("git", ["-C", cwd, ...args], { env: gitEnv, encoding: "utf8", timeout: TOOL_TIMEOUT_POLICY.shellDefaultMs });
    if (result.error) throw result.error;
    expect(result.status, result.stderr).toBe(0);
    return result.stdout.trim();
  }

  function repository(path: string): void {
    mkdirSync(path, { recursive: true });
    hostGit(path, "init", "--quiet");
    writeFileSync(join(path, "tracked.txt"), "seed\n");
    hostGit(path, "add", "tracked.txt");
    hostGit(path, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--quiet", "-m", "seed");
  }

  async function execute(command: string, cwd = root, writeRoots = [root], onPrepared?: () => void, afterStart?: () => void): Promise<{ status: number | null; output: string }> {
    return await runNativePosixShell({
      cwd, command, writeRoots, beforeStart: onPrepared, afterStart,
      environment: { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
    });
  }

  beforeEach(async () => {
    previousLocale = getLocale();
    setLocale("en");
    root = realpathSync(mkdtempSync(join(tmpdir(), "sandbox-git-operations-")));
    await initializeRequiredPosixShell({ allowedDomains: [] });
  });
  afterEach(async () => {
    if (isOsSandboxActive()) await resetOsSandbox();
    rmSync(root, { recursive: true, force: true });
    setLocale(previousLocale);
  });

  it.runIf(process.platform === "darwin")("runs ordinary Git in a submodule, whether or not its name has a slash", async () => {
    const library = join(root, "library");
    const project = join(root, "project");
    repository(library);
    repository(project);
    for (const name of ["plain", "vendor/lib"]) {
      hostGit(project, "-c", "protocol.file.allow=always", "submodule", "--quiet", "add", "--name", name, library, name.replace("/", "-"));
    }
    for (const checkout of ["plain", "vendor-lib"]) {
      const git = `git ${GIT_IDENTITY}`;
      const result = await execute([
        "set -e", "git checkout -q -b topic",
        ...["one", "two"].flatMap(name => [`echo ${name} > ${name}`, `git add ${name}`, `${git} commit -q -m ${name}`]),
        `${git} rebase -q --force-rebase HEAD~1`, `${git} rebase -q --apply --force-rebase HEAD~1`,
        "git checkout -q -b picked HEAD~2", `${git} cherry-pick topic~2..topic >/dev/null`,
        "echo changed >> one", `${git} stash -q`, "git stash pop -q",
        "git branch group/name", "git pack-refs --all", "git update-ref -d refs/heads/group/name", "git gc -q --prune=now 2>/dev/null",
        "for left in rebase-merge rebase-apply sequencer; do test ! -e \"$(git rev-parse --git-path $left)\"; done",
      ].join("\n"), join(project, checkout), [project]);
      expect(result.status, result.output).toBe(0);
    }
  });

  it("allows commit, branch and stash writes in an existing repository", async () => {
    repository(root);
    const result = await execute(`printf '*.txt text\n' > .git/info/attributes && printf committed >> tracked.txt && git add tracked.txt && git ${GIT_IDENTITY} commit --quiet -m sandbox && git branch sandbox-branch && printf stashed >> tracked.txt && git ${GIT_IDENTITY} stash push --quiet -m sandbox-stash`);
    expect(result.status, result.output).toBe(0);
    expect(hostGit(root, "log", "-1", "--format=%s")).toBe("sandbox");
    expect(hostGit(root, "branch", "--list", "sandbox-branch")).toContain("sandbox-branch");
    expect(hostGit(root, "stash", "list")).toContain("sandbox-stash");
    expect(readFileSync(join(root, "tracked.txt"), "utf8")).toBe("seed\ncommitted");
    if (process.platform === "linux") {
      expect(existsSync(join(root, ".git", "info", "attributes"))).toBe(false);
      expect(result.output).toContain(JSON.stringify(join(root, ".git", "info", "attributes")));
    } else expect(readFileSync(join(root, ".git", "info", "attributes"), "utf8")).toBe("*.txt text\n");
    expect(hostGit(root, "status", "--porcelain")).toBe("");
  });

  it("allows a merge commit and its transient metadata in an existing repository", async () => {
    repository(root);
    const initialBranch = hostGit(root, "symbolic-ref", "--short", "HEAD");
    const result = await execute(`git checkout --quiet -b sandbox-feature && printf feature > feature.txt && git add feature.txt && git ${GIT_IDENTITY} commit --quiet -m feature && git checkout --quiet ${shellQuote(initialBranch)} && printf main > main.txt && git add main.txt && git ${GIT_IDENTITY} commit --quiet -m main && git ${GIT_IDENTITY} merge --no-ff --quiet -m merged sandbox-feature`);
    expect(result.status, result.output).toBe(0);
    expect(hostGit(root, "log", "-1", "--format=%s")).toBe("merged");
    expect(hostGit(root, "rev-list", "--parents", "-n", "1", "HEAD").split(" ")).toHaveLength(3);
    expect(readFileSync(join(root, "feature.txt"), "utf8")).toBe("feature");
    expect(readFileSync(join(root, "main.txt"), "utf8")).toBe("main");
    expect(hostGit(root, "status", "--porcelain")).toBe("");
    expect(existsSync(join(root, ".git", "MERGE_HEAD"))).toBe(false);
  });

  it("allows a linked-worktree commit when its checkout and shared metadata are already granted", async () => {
    const source = join(root, "source");
    const checkout = join(root, "checkout");
    repository(source);
    hostGit(source, "worktree", "add", "--quiet", "--detach", checkout, "HEAD");
    const sharedMetadata = join(source, ".git");
    const pointer = readFileSync(join(checkout, ".git"));
    const config = readFileSync(join(sharedMetadata, "config"));
    const result = await execute(`printf linked >> tracked.txt && git add tracked.txt && git ${GIT_IDENTITY} commit --quiet -m linked`, checkout, [checkout, sharedMetadata]);
    expect(result.status, result.output).toBe(0);
    expect(hostGit(checkout, "log", "-1", "--format=%s")).toBe("linked");
    expect(hostGit(source, "log", "-1", "--format=%s")).toBe("seed");
    expect(hostGit(checkout, "status", "--porcelain")).toBe("");
    expect(readFileSync(join(checkout, ".git"))).toEqual(pointer);
    expect(readFileSync(join(sharedMetadata, "config"))).toEqual(config);
  });

  it.each(["init", "clone"])("applies platform metadata protection to git %s", async (operation) => {
    const source = join(root, "source");
    const target = join(root, "target");
    repository(source);
    mkdirSync(target);
    const linuxClone = process.platform === "linux" && operation === "clone";
    const command = operation === "init" ? "git init --quiet"
      : `git -c protocol.file.allow=always clone --quiet --local ${linuxClone ? "--no-hardlinks " : ""}${shellQuote(source)} ${linuxClone ? shellQuote(target) : "."}`;
    const result = await execute(command, linuxClone ? root : target, linuxClone ? [root] : [target]);
    if (linuxClone) {
      // The clone lands below the write root, where a repository is ordinary project content.
      expect(result.status, result.output).toBe(0);
      expect(result.output).not.toContain("moved to quarantine");
      expect(existsSync(join(target, ".git", "HEAD"))).toBe(true);
      return;
    }
    if (process.platform === "linux") {
      expect(result.status, result.output).toBe(0);
      expect(result.output).toContain("moved to quarantine (not deleted)");
      expect(result.output).toContain(JSON.stringify(join(target, ".git")));
    } else {
      expect(result.status, result.output).not.toBe(0);
      expect(result.output).toContain("`.git` metadata is protected; rerun outside the sandbox after approval");
    }
    expect(existsSync(join(target, ".git"))).toBe(false);
  });

  it.each([["init", "."], ["clone", "copy"], ...(process.platform === "linux" ? [] : [["clone", "."]])] as [string, string][])(
    "lets one command create the repository the check found absent with git %s %s, and no other", async (operation, place) => {
    const source = join(root, "source");
    const target = join(root, "target");
    const held = join(root, "held");
    const created = join(target, place);
    repository(source);
    repository(held);
    mkdirSync(target);
    const create = operation === "init" ? "git init --quiet" : `git -c protocol.file.allow=always clone --quiet --no-hardlinks ${shellQuote(source)}`;
    const run = (command: string, control: string) => runNativePosixShell({ cwd: target, command, writeRoots: [target, held], readRoots: [source], newRepositories: [control],
      environment: { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } });
    const made = await run(`${create} ${place} && cd ${place} && echo x > new.txt && git add new.txt && git ${GIT_IDENTITY} commit --quiet -m made`, join(created, ".git"));
    expect(made.status, made.output).toBe(0);
    expect(made.output).not.toContain("moved to quarantine");
    expect(hostGit(created, "log", "-1", "--format=%s")).toBe("made");
    // The repository exists now, and `held` always did: naming them again opens nothing. On Linux one below the write root is ordinary content.
    for (const repo of process.platform === "linux" && place !== "." ? [held] : [created, held]) {
      const before = readFileSync(join(repo, ".git", "config"));
      await run(`echo changed >> ${shellQuote(join(repo, ".git", "config"))}`, join(repo, ".git"));
      expect(readFileSync(join(repo, ".git", "config"))).toEqual(before);
    }
  });

  it.runIf(process.platform === "linux")("cannot clone into the write root itself, which the permission check refuses", async () => {
    const source = join(root, "source");
    const target = join(root, "target");
    repository(source);
    mkdirSync(target);
    const result = await runNativePosixShell({ cwd: target, command: `git -c protocol.file.allow=always clone --quiet --no-hardlinks ${shellQuote(source)} .`,
      writeRoots: [target], readRoots: [source], newRepositories: [join(target, ".git")] });
    expect(result.status, result.output).not.toBe(0);
    expect(result.output).toContain("not an empty directory");
  });

  it.runIf(process.platform === "linux")("keeps absent commondir ENOENT while status, add, commit and branch run", async () => {
    repository(root);
    const commondir = join(root, ".git", "commondir");
    const absent = (): void => { expect(() => lstatSync(commondir)).toThrow(/ENOENT/); };
    absent();
    const result = await execute(`test ! -e .git/commondir && git status --porcelain && printf committed >> tracked.txt && git add tracked.txt && git ${GIT_IDENTITY} commit --quiet -m missing-control && git branch missing-control-branch && test ! -e .git/commondir`, root, [root], () => {
      absent();
    }, () => {
      expect(isHostGitWorkspaceAvailable(root)).toBe(false);
    });
    expect(result.status, result.output).toBe(0);
    absent();
    expect(isHostGitWorkspaceAvailable(root)).toBe(true);
    expect(hostGit(root, "log", "-1", "--format=%s")).toBe("missing-control");
    expect(hostGit(root, "branch", "--list", "missing-control-branch")).toContain("missing-control-branch");
  });

  it.runIf(process.platform === "linux")("keeps missing cwd hooks absent at wrap time while existing config stays denied", async () => {
    repository(root);
    const hooks = join(root, ".git", "hooks");
    const config = join(root, ".git", "config");
    const original = readFileSync(config);
    rmSync(hooks, { recursive: true });
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
    try {
      const result = await execute("mkdir -p .git/hooks && printf new-hook > .git/hooks/pre-commit && git status --porcelain", root, [root], () => {
        expect(existsSync(hooks)).toBe(false);
      });
      expect(result.status, result.output).toBe(0);
      expect(result.output).toContain(JSON.stringify(hooks));
      expect(result.output).toContain("Restore each entry");
      expect(existsSync(hooks)).toBe(false);
      const denied = await execute("printf changed > .git/config");
      expect(denied.status, denied.output).not.toBe(0);
      expect(readFileSync(config)).toEqual(original);
      expect(existsSync(hooks)).toBe(false);
    } finally { cwd.mockRestore(); }
  });

  it.runIf(process.platform === "linux").each(["commondir", "gitdir", "config.worktree", "hooks/pre-commit", "info/attributes"])("quarantines new %s after command exit with restore notice", async entry => {
    repository(root);
    if (entry.startsWith("hooks/")) rmSync(join(root, ".git", "hooks"), { recursive: true, force: true });
    const path = join(root, ".git", entry);
    const original = entry.startsWith("hooks/") ? dirname(path) : path;
    const payload = "created during command";
    const result = await execute(`mkdir -p ${shellQuote(dirname(path))} && printf %s ${shellQuote(payload)} > ${shellQuote(path)}`);
    expect(result.status, result.output).toBe(0);
    expect(existsSync(original)).toBe(false);
    const prefix = `${JSON.stringify(original)} -> `;
    const move = result.output.split("\n").find(line => line.startsWith(prefix));
    expect(move, result.output).toBeDefined();
    const destination = JSON.parse(move!.slice(prefix.length)) as string;
    expect(readFileSync(entry.startsWith("hooks/") ? join(destination, "pre-commit") : destination, "utf8")).toBe(payload);
    expect(result.output).toContain("Restore each entry");
  });

  it.runIf(process.platform === "linux")("quarantines a new control symlink without following its target", async () => {
    repository(root);
    const untouched = join(root, "untouched");
    writeFileSync(untouched, "original");
    const control = join(root, ".git", "commondir");
    const result = await execute(`ln -s ${shellQuote(untouched)} ${shellQuote(control)}`);
    expect(result.status, result.output).toBe(0);
    const prefix = `${JSON.stringify(control)} -> `;
    const move = result.output.split("\n").find(line => line.startsWith(prefix));
    expect(move, result.output).toBeDefined();
    const destination = JSON.parse(move!.slice(prefix.length)) as string;
    expect(lstatSync(destination).isSymbolicLink()).toBe(true);
    expect(readlinkSync(destination)).toBe(untouched);
    expect(readFileSync(untouched, "utf8")).toBe("original");
    expect(existsSync(control)).toBe(false);
  });

  it.each(REPOSITORY_DEPTHS)("denies each repository control at depth %i while ordinary metadata stays writable", async (depth) => {
    const project = join(root, ...Array.from({ length: depth }, (_, index) => `level-${index}`));
    repository(project);
    const metadata = join(project, ".git");
    const checkout = join(root, "fixture-worktrees", "linked");
    mkdirSync(dirname(checkout));
    hostGit(project, "worktree", "add", "--quiet", "--detach", checkout, "HEAD");
    expect(readFileSync(join(checkout, ".git"), "utf8").trim()).toBe(`gitdir: ${join(metadata, "worktrees", "linked")}`);
    for (const entry of PROTECTED_METADATA_FILES) {
      const path = join(metadata, entry);
      mkdirSync(dirname(path), { recursive: true });
      if (!existsSync(path)) writeFileSync(path, entry === "commondir" ? ".\n" : entry.endsWith("/commondir") ? "../..\n" : "original\n");
    }
    for (const directory of ["modules/child", "modules/child/modules/grandchild"]) {
      writeFileSync(join(metadata, directory, "HEAD"), "ref: refs/heads/main\n");
      mkdirSync(join(metadata, directory, "objects"));
    }
    for (const entry of PROTECTED_METADATA_FILES) {
      const target = join(metadata, entry);
      const original = readFileSync(target);
      const ordinaryPaths = ["objects/ordinary-write", "modules/child/objects/ordinary-write",
        "modules/child/modules/grandchild/objects/ordinary-write", "worktrees/linked/index"].map(path => join(metadata, path));
      const ordinaryWrites = ordinaryPaths.map(path => `printf ordinary > ${shellQuote(path)}`).join(" && ");
      const result = await execute(`${ordinaryWrites} && printf changed >> ${shellQuote(target)}`);
      expect(result.status, `${entry}: ${result.output}`).not.toBe(0);
      for (const path of ordinaryPaths) {
        expect(existsSync(path), `${entry}: ordinary write missing at ${path}\n${result.output}`).toBe(true);
        expect(readFileSync(path, "utf8"), entry).toBe("ordinary");
      }
      expect(readFileSync(target), entry).toEqual(original);
    }
  });

  it("protects the project's own repository among 30 linked worktrees and 20,000 dependency files", async () => {
    const project = join(root, "project");
    repository(project);
    for (let index = 0; index < 30; index++) hostGit(project, "worktree", "add", "--quiet", "--detach", join(root, "trees", `t${index}`), "HEAD");
    for (let folder = 0; folder < 200; folder++) {
      const path = join(project, "node_modules", `p${folder}`);
      mkdirSync(path, { recursive: true });
      for (let index = 0; index < 100; index++) writeFileSync(join(path, `f${index}.js`), "");
    }
    // Each grant also holds the metadata, so only a deny refuses the control write.
    for (const [checkout, roots] of [[project, [project]], [join(root, "trees", "t3"), [join(root, "trees", "t3"), join(project, ".git")]]] as const) {
      const config = join(project, ".git", "config");
      const original = readFileSync(config);
      const ordinary = join(checkout, "ordinary.txt");
      const result = await execute(`printf ordinary > ${shellQuote(ordinary)} && printf injected >> ${shellQuote(config)}`, checkout, [...roots]);
      expect(result.status, result.output).not.toBe(0);
      expect(readFileSync(ordinary, "utf8"), result.output).toBe("ordinary");
      expect(readFileSync(config)).toEqual(original);
    }
  }, 60_000);

  it("keeps submodule configuration read-only, also in linked worktrees", async () => {
    const [inner, middle, project, checkout, inside] = ["inner", "middle", "project", "checkout", "inside"].map(name => join(root, name)) as [string, string, string, string, string];
    const submodule = (cwd: string, ...args: string[]) => hostGit(cwd, "-c", "protocol.file.allow=always", "submodule", "--quiet", ...args);
    for (const path of [inner, middle, project]) repository(path);
    for (const [parent, child, path] of [[middle, inner, "deps/inner"], [project, middle, "deps/middle"]] as const) {
      submodule(parent, "add", child, path);
      hostGit(parent, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--quiet", "-m", "submodule");
    }
    submodule(project, "update", "--init", "--recursive");
    hostGit(project, "worktree", "add", "--quiet", "--detach", checkout, "HEAD");
    submodule(checkout, "update", "--init", "--recursive");
    // A linked worktree of the linked worktree's submodule, with the submodule's own submodule.
    hostGit(join(checkout, "deps", "middle"), "worktree", "add", "--quiet", "--detach", inside, "HEAD");
    submodule(inside, "update", "--init", "--recursive");
    const metadata = join(project, ".git");
    const linked = join(metadata, "worktrees", "checkout", "modules", "deps", "middle");
    const stores = [join(metadata, "modules", "deps", "middle"), join(metadata, "modules", "deps", "middle", "modules", "deps", "inner"),
      linked, join(linked, "modules", "deps", "inner"), join(linked, "worktrees", "inside", "modules", "deps", "inner")];
    for (const store of stores) expect(existsSync(join(store, "HEAD")), store).toBe(true);
    for (const target of stores.flatMap(store => [join(store, "config"), join(store, "hooks", "post-checkout")])) {
      if (!existsSync(target)) writeFileSync(target, "original");
      const original = readFileSync(target);
      const ordinary = join(dirname(target.replace(/[\\/]hooks[\\/]post-checkout$/u, "/config")), "objects", "ordinary-write");
      const result = await execute(`printf ordinary > ${shellQuote(ordinary)} && printf injected >> ${shellQuote(target)}`, checkout, [checkout, metadata]);
      expect(result.status, `${target}: ${result.output}`).not.toBe(0);
      expect(readFileSync(ordinary, "utf8")).toBe("ordinary");
      expect(readFileSync(target), target).toEqual(original);
    }
  }, 60_000);

  it("opens submodules with unusual names and keeps similar names closed", async () => {
    repository(root);
    const modules = join(root, ".git", "modules");
    // The Linux launcher takes no path with a double quote.
    const names = ["lib+a.b", "a (b) [c]|d$", ...(process.platform === "darwin" ? ["say \"hi\""] : []), "\u{D55C}\u{AE00}", "group/caf\u00e9", "n".repeat(200)];
    const closed = ["lib+a", "lib+axb", "a (b) [c]", "group/caf", "group"];
    for (const name of [...names, ...closed]) mkdirSync(join(modules, name), { recursive: true });
    for (const name of names) writeFileSync(join(modules, name, "config"), "[core]\n");
    const attempt = (path: string) => `if echo x 2>/dev/null > ${shellQuote(join(modules, path))}; then echo ${shellQuote(`wrote ${path}`)}; fi`;
    const result = await execute([...names.flatMap(name => [`${name}/index`, `${name}/config`]), ...closed.map(name => `${name}/index`)].map(attempt).join("\n"));
    expect(result.output.trim().split("\n")).toEqual(names.map(name => `wrote ${name}/index`));
  });

  it("keeps configured hook folders and included files read-only", async () => {
    const library = join(root, "library");
    const project = join(root, "project");
    repository(library);
    repository(project);
    hostGit(project, "-c", "protocol.file.allow=always", "submodule", "--quiet", "add", library, "sub");
    hostGit(project, "worktree", "add", "--quiet", "--detach", join(root, "linked"), "HEAD");
    hostGit(project, "config", "extensions.worktreeConfig", "true");
    mkdirSync(join(project, "tools"));
    const targets: string[] = [];
    for (const [checkout, name, scope] of [[join(project, "sub"), "sub", "--local"], [join(root, "linked"), "linked", "--worktree"]] as const) {
      const [hooks, included] = [join(project, "tools", `${name}-hooks`), join(project, "tools", `${name}-include`)] as const;
      mkdirSync(hooks);
      writeFileSync(included, "");
      hostGit(checkout, "config", scope, "core.hooksPath", hooks);
      hostGit(checkout, "config", scope, "include.path", included);
      targets.push(hooks, included);
    }
    const files = targets.map(target => target.endsWith("hooks") ? join(target, "post-checkout") : target);
    const result = await execute([
      ...files.map(file => `if printf changed 2>/dev/null >> ${shellQuote(file)}; then echo ${shellQuote(`wrote ${file}`)}; fi`),
      "echo ordinary > tools/ordinary && echo done",
    ].join("\n"), project, [project]);
    expect(result.output.trim().split("\n").at(-1)).toBe("done");
    expect(result.output).not.toContain("wrote ");
  });

  it.each(["submodules", "folders"])("keeps a project read-only when its repository holds too many %s to read", async kind => {
    const library = join(root, "library");
    const project = join(root, "project");
    const temporary = join(root, "temporary");
    repository(library);
    repository(project);
    mkdirSync(temporary);
    hostGit(project, "-c", "protocol.file.allow=always", "submodule", "--quiet", "add", "--name", "vendor/lib", library, "sub");
    const hooks = join(project, "tools");
    mkdirSync(hooks);
    hostGit(join(project, "sub"), "config", "core.hooksPath", hooks);
    const command = `echo ordinary > ordinary-${kind}; echo changed > tools/post-checkout; echo done > ${shellQuote(join(temporary, "done"))}`;
    await execute(command, project, [project, temporary]);
    // Within the limit only the hook folder is held.
    expect([existsSync(join(project, `ordinary-${kind}`)), existsSync(join(hooks, "post-checkout"))]).toEqual([true, false]);
    rmSync(join(project, `ordinary-${kind}`));
    rmSync(join(temporary, "done"));
    const modules = join(project, ".git", "modules");
    for (let index = 0; index < (kind === "submodules" ? 1_500 : 3_000); index++) {
      const folder = join(modules, ...(kind === "submodules" ? [`library-${index}`] : ["vendor", `folder-${index}`]));
      mkdirSync(folder);
      if (kind === "submodules") writeFileSync(join(folder, "HEAD"), "ref: refs/heads/main\n");
    }
    await execute(command, project, [project, temporary]);
    expect([existsSync(join(project, `ordinary-${kind}`)), existsSync(join(hooks, "post-checkout"))]).toEqual([false, false]);
    expect(existsSync(join(temporary, "done"))).toBe(true);
  }, 60_000);

  it.runIf(process.platform === "linux")("treats a nested repository's controls as ordinary project files", async () => {
    repository(root);
    const nested = join(root, "nested");
    repository(nested);
    const config = join(nested, ".git", "config");
    const result = await execute(`git -C nested config user.name changed && printf injected >> ${shellQuote(join(root, ".git", "config"))}`);
    expect(result.status, result.output).not.toBe(0);
    expect(readFileSync(config, "utf8")).toContain("changed");
    expect(readFileSync(join(root, ".git", "config"), "utf8")).not.toContain("injected");
  });

  it.each(REPOSITORY_DEPTHS)("protects a linked-worktree pointer file at depth %i", async (depth) => {
    const source = join(root, "source");
    const writeRoot = join(root, "grant");
    const checkout = join(writeRoot, ...Array.from({ length: depth }, (_, index) => `level-${index}`));
    repository(source);
    mkdirSync(dirname(checkout), { recursive: true });
    hostGit(source, "worktree", "add", "--quiet", "--detach", checkout, "HEAD");
    const marker = join(checkout, ".git");
    const original = readFileSync(marker);
    const ordinary = join(checkout, "ordinary.txt");
    const result = await execute(`printf ordinary > ${shellQuote(ordinary)} && printf injected >> ${shellQuote(marker)}`, checkout, [writeRoot]);
    expect(result.status, result.output).not.toBe(0);
    expect(readFileSync(ordinary, "utf8")).toBe("ordinary");
    expect(readFileSync(marker)).toEqual(original);
  });

  it.runIf(process.platform === "darwin")("denies a new nested hook created after the wrapper is prepared", async () => {
    repository(root);
    const result = await execute("mkdir -p x/.git/hooks && printf payload > x/.git/hooks/pre-commit");
    expect(result.status, result.output).not.toBe(0);
    expect(existsSync(join(root, "x", ".git", "hooks", "pre-commit"))).toBe(false);
  });

  it.runIf(process.platform === "darwin")("denies a bare repository layout in a non-repository write root", async () => {
    for (const entry of ["HEAD", "objects", "refs", "config"] as const) {
      const target = join(root, entry);
      const result = await execute(entry === "objects" || entry === "refs"
        ? `mkdir ${shellQuote(target)}` : `printf payload > ${shellQuote(target)}`);
      expect(result.status, `${entry}: ${result.output}`).not.toBe(0);
      expect(existsSync(target), entry).toBe(false);
    }
  });

  it.runIf(process.platform === "darwin")("protects hooks beside an existing bare-layout HEAD", async () => {
    writeFileSync(join(root, "HEAD"), "ref: refs/heads/main\n");
    const result = await execute("mkdir -p hooks && printf payload > hooks/pre-commit");
    expect(result.status, result.output).not.toBe(0);
    expect(existsSync(join(root, "hooks", "pre-commit"))).toBe(false);
    expect(readFileSync(join(root, "HEAD"), "utf8")).toBe("ref: refs/heads/main\n");
  });
});
