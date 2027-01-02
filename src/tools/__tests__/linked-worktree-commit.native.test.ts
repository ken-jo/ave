// Owner decision 2027-01-01: an isolated command may commit in a linked worktree whose main repository lies outside the project, when both name each other.
// Real git in the real container.
import { savedFileDenies } from "../../permissions/rules/scoped-rule-matcher.js";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { detectNativePosixShellSupport, initializeRequiredPosixShell } from "../../__tests__/support/native-sandbox.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { resetOsSandbox } from "../../permissions/os-sandbox.js";
import { BashTool } from "../shell-tools.js";

const posix = process.platform === "darwin" || process.platform === "linux";

describe.runIf(posix)("an isolated command in a linked worktree", () => {
  let root = "", main = "", store = "", project = "", other = "", available = false;
  const git = (cwd: string, ...args: string[]): string => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } }).trim();
  /** Saved `Edit` denies, by path or pattern. */
  let closed: readonly string[] = [];
  const run = (command: string) => {
    const denies = savedFileDenies(project, closed.map(path => ({ pattern: `Edit(${path})`, action: "deny" as const })));
    return new BashTool().execute({ command, timeoutSeconds: 60 }, { cwd: project, extraAllowedDirectories: [], metadata: {}, ...(denies === undefined ? {} : { savedFileDenies: denies }) });
  };
  const succeed = async (command: string): Promise<string> => {
    const result = await run(command);
    expect(result, result.output).toMatchObject({ isError: false, metadata: { sandboxed: true } });
    return result.output;
  };
  /** From a script, because the check of a command's own text refuses these paths before the isolation is asked. */
  const inScript = (command: string) => {
    writeFileSync(join(project, "try.sh"), `${command}\n`);
    return run("sh ./try.sh");
  };
  /** Every file below `folder` with its text, so that nothing that changed goes unseen. */
  const contents = (folder: string): Record<string, string> => Object.fromEntries(readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name)).sort().map(path => [path, readFileSync(path, "latin1")]));
  const leftovers = (): string[] => Object.keys(contents(store)).filter(path => /\.lock$|\/tmp_|\/\.tmp-/u.test(path));

  beforeAll(async () => {
    const { platform, support } = await detectNativePosixShellSupport();
    available = support.state === "available";
    if (!available && process.env.AVE_REQUIRE_SANDBOX_CASES === "1") {
      throw new Error(`AVE_REQUIRE_SANDBOX_CASES=1 but the ${platform} native shell detector refused the route: ${JSON.stringify(support)}`);
    }
  });

  beforeEach(async (test) => {
    if (!available) test.skip("The native confinement route is unavailable");
    // Linux sets its runtime folder up anew for every test.
    await initializeRequiredPosixShell({ allowedDomains: [] });
    root = realpathSync(mkdtempSync(join(tmpdir(), "ave-linked-worktree-")));
    main = join(root, "main");
    store = join(main, ".git");
    project = join(root, "project");
    other = join(root, "other");
    mkdirSync(main);
    git(main, "init", "-q", "-b", "trunk");
    git(main, "config", "user.name", "Alice Example");
    git(main, "config", "user.email", "alice@example.invalid");
    writeFileSync(join(main, "a.txt"), "a\n");
    git(main, "add", "a.txt");
    git(main, "commit", "-q", "-m", "first");
    git(main, "worktree", "add", "-q", "-b", "topic", project);
    git(main, "worktree", "add", "-q", "-b", "side", other);
  });
  afterEach(async () => {
    try { if (available) await resetOsSandbox(); } finally { if (root !== "") await cleanupTmpDir(root); root = ""; }
  });

  it("commits, amends and makes branches while another worktree is open", async () => {
    const trunk = git(main, "rev-parse", "trunk"), side = git(other, "rev-parse", "side");
    await succeed("echo b > b.txt && git add b.txt && git commit -q -m second && git commit -q --amend -m better");
    expect(git(main, "log", "-1", "--format=%s", "topic")).toBe("better");
    await succeed("git checkout -q -b feat/x && echo c > c.txt && git add c.txt && git commit -q -m third");
    expect(git(main, "log", "-1", "--format=%s", "feat/x")).toBe("third");
    // The branch stands in packed-refs alone: git writes its loose file again.
    git(main, "pack-refs", "--all", "--prune");
    expect(existsSync(join(store, "refs", "heads", "feat", "x"))).toBe(false);
    await succeed("git commit -q --allow-empty -m fourth");
    expect(readFileSync(join(store, "refs", "heads", "feat", "x"), "utf8").trim()).toBe(git(project, "rev-parse", "HEAD"));
    expect([git(main, "rev-parse", "trunk"), git(other, "rev-parse", "side"), git(main, "status", "--porcelain"), git(other, "status", "--porcelain")]).toEqual([trunk, side, "", ""]);
    expect(git(main, "fsck", "--strict")).not.toMatch(/error|missing|corrupt/u);
    expect(leftovers()).toEqual([]);
  });

  it("leaves a branch whole that only packed-refs could delete", async () => {
    git(main, "branch", "old");
    git(main, "pack-refs", "--all", "--prune");
    const refs = git(main, "for-each-ref"), before = contents(store);
    const refused = await run("git branch -D old");
    expect(refused.isError).toBe(true);
    expect(refused.output).toMatch(/packed-refs/u);
    expect(git(main, "for-each-ref")).toBe(refs);
    expect(contents(store)).toEqual(before);
  });

  it.each([["gc", "project"], ["geometric", "project"], ["gc", "main"], ["geometric", "main"]])("leaves nothing half done when a commit starts git's own clean-up: %s, in %s", async (strategy, where) => {
    // The same in the main checkout as an ordinary project.
    if (where === "main") project = main;
    // Git guesses the number of loose objects from this one folder, so a few that fall into it are enough.
    const few = Array.from({ length: 2000 }, (_, index) => `loose ${index}`)
      .filter(text => createHash("sha1").update(`blob ${text.length}\0${text}`).digest("hex").startsWith("17"));
    for (const text of few) execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: main, input: text });
    expect(readdirSync(join(store, "objects", "17")).length).toBeGreaterThan(1);
    for (const key of ["gc.auto", "maintenance.geometric-repack.auto"]) git(main, "config", key, "1");
    git(main, "config", "maintenance.strategy", strategy);
    await succeed("GIT_TRACE=$PWD/trace git commit -q --allow-empty -m second");
    expect(readFileSync(join(project, "trace"), "utf8")).toMatch(/(?:gc|maintenance).*--auto/u);
    expect(git(project, "log", "-1", "--format=%s")).toBe("second");
    expect(git(main, "fsck", "--strict")).not.toMatch(/error|missing|corrupt/u);
    expect(leftovers()).toEqual([]);
  });

  it("writes nothing else of the main repository", async () => {
    mkdirSync(join(store, "objects", "info"), { recursive: true });
    git(main, "pack-refs", "--all");
    const own = join(store, "worktrees", "project"), before = { ...contents(main), ...contents(other) };
    for (const path of [join(store, "hooks", "pre-commit"), join(store, "config"), join(store, "config.worktree"), join(store, "packed-refs"), join(store, "HEAD"), join(store, "index"),
      join(store, "logs", "HEAD"), join(store, "refs", "tags", "v1"), join(store, "objects", "info", "alternates"), join(store, "worktrees", "other", "HEAD"), join(own, "config.worktree"), join(own, "commondir"),
      join(own, "gitdir"), join(own, "hooks"), join(main, "a.txt"), join(other, "a.txt"), join(root, "new.txt")]) {
      const result = await inScript(`printf x > '${path}'`);
      // Linux cannot close a name that does not exist. What appears there is taken away after the command.
      if (process.platform === "darwin") expect(result, path).toMatchObject({ isError: true });
      expect({ ...contents(main), ...contents(other) }, path).toEqual(before);
    }
    for (const folder of [own, join(store, "objects"), join(store, "refs", "heads"), join(store, "logs", "refs", "heads")]) {
      // The same way of writing works in the folders that are open.
      expect(await inScript(`printf x > '${join(folder, "probe")}' && rm '${join(folder, "probe")}'`), folder).toMatchObject({ isError: false });
      expect(await inScript(`perl -e 'rename(shift, shift) or exit 1' '${folder}' moved`), folder).toMatchObject({ isError: true });
      expect(existsSync(folder), folder).toBe(true);
    }
    expect(existsSync(join(root, "new.txt"))).toBe(false);
  });

  it("writes nowhere through a link in the four folders", async () => {
    const outside = join(root, "outside");
    mkdirSync(outside);
    for (const folder of [join(store, "objects"), join(store, "refs", "heads"), join(store, "logs", "refs", "heads"), join(store, "worktrees", "project")]) {
      symlinkSync(outside, join(folder, "away"));
      expect(await inScript(`printf x > '${join(folder, "away", "x")}'`), folder).toMatchObject({ isError: true });
      expect(await inScript(`ln -s '${outside}' '${join(folder, "own")}'`), folder).toMatchObject({ isError: false });
      expect(await inScript(`printf x > '${join(folder, "own", "x")}'`), folder).toMatchObject({ isError: true });
    }
    expect(readdirSync(outside)).toEqual([]);
  });

  it.each<[string, () => void]>([
    ["the repository names another worktree", () => writeFileSync(join(store, "worktrees", "project", "gitdir"), `${join(other, ".git")}\n`)],
    ["one of the folders is a link", () => { renameSync(join(store, "refs", "heads"), join(root, "heads")); symlinkSync(join(root, "heads"), join(store, "refs", "heads")); }],
    ["the folder of its alternates is a link", () => { const info = join(store, "objects", "info"); mkdirSync(join(root, "info")); rmSync(info, { recursive: true, force: true }); symlinkSync(join(root, "info"), info); }],
  ])("keeps everything closed when %s", async (_name, change) => {
    change();
    const before = contents(store);
    expect(await run("git commit --allow-empty -m second")).toMatchObject({ isError: true });
    expect(await inScript(`printf x > '${join(store, "objects", "x")}'`)).toMatchObject({ isError: true });
    expect(contents(store)).toEqual(before);
  });

  it("holds what the person closed for writing in the main repository", async () => {
    const commit = () => run("git commit -q --allow-empty -m second");
    try {
      for (const denied of [main, join(store, "refs", "heads")]) {
        closed = [denied];
        expect(await commit(), denied).toMatchObject({ isError: true });
      }
      // One closed branch stays as it is, also by a pattern that begins above the folder, and the others go on.
      const trunk = join(store, "refs", "heads", "trunk"), before = readFileSync(trunk, "utf8");
      for (const denied of [trunk, join(main, "**", "trunk")]) {
        closed = [denied];
        expect(await inScript(`printf x > '${trunk}'`), denied).toMatchObject({ isError: true });
        expect(await inScript("git branch -f trunk HEAD"), denied).toMatchObject({ isError: true });
        expect(readFileSync(trunk, "utf8"), denied).toBe(before);
        expect(await commit(), denied).toMatchObject({ isError: false });
      }
    } finally { closed = []; }
    expect(await commit()).toMatchObject({ isError: false });
  });
});
