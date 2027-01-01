// The settings file of a repository on another disk than Ave's private folder. The second disk is made up: the private folder reports another device.
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, type Stats, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanupTmpDir } from "../../../__tests__/support/tmp-dir-teardown.js";
import { createHostGit } from "../host-git.js";
import { runUnattendedGitStep, type UnattendedGitStep } from "../repository-remote.js";

const test = vi.hoisted(() => ({ otherDisk: "", waitedIn: [] as string[], afterSwap: [] as ((path: string) => void)[] }));
vi.mock("node:fs", async importOriginal => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const lstat = (path: string, options?: never) => {
    const stat = actual.lstatSync(path, options) as Stats | undefined;
    if (stat && options === undefined && test.otherDisk !== "" && String(path).startsWith(test.otherDisk)) Object.assign(stat, { dev: Number(stat.dev) + 1 });
    return stat;
  };
  return { ...actual, lstatSync: lstat };
});
vi.mock("../owned-fs.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../owned-fs.js")>();
  return { ...actual, holdDir: (path: string) => {
    const dir = actual.holdDir(path), replace = dir.replaceFileFrom.bind(dir);
    dir.replaceFileFrom = async (name, staged, ...rest) => {
      test.waitedIn.push(staged.path);
      await replace(name, staged, ...rest);
      test.afterSwap.shift()?.(join(dir.path, name));
    };
    return dir;
  } };
});

let root = "", project = "", privateFolder = "";
const config = (): string => readFileSync(join(project, ".git", "config"), "utf8");
const plant = (path: string): void => appendFileSync(path, "[core]\n\tfsmonitor = planted\n");
const run = (step: UnattendedGitStep) => runUnattendedGitStep({
  git: createHostGit(), cwd: project, privateFolder, timeoutMs: 20_000, runBegan: Date.now(), addressRule: async () => "allow", isolatedCanWrite: () => false, contacts: () => undefined,
  runPrePush: async () => ({ ok: false, output: "", started: true }), runIsolatedGit: async () => ({ ok: true, output: "", started: true }),
}, step);
const setName = () => run({ kind: "author", key: "user.name", value: "Alice Example" });

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "ave-settings-disk-")));
  project = join(root, "project");
  privateFolder = join(root, "private");
  mkdirSync(privateFolder);
  execFileSync("git", ["init", "-q", project]);
  Object.assign(test, { otherDisk: privateFolder, waitedIn: [], afterSwap: [] });
});
afterEach(() => {
  vi.unstubAllEnvs();
  return cleanupTmpDir(root);
});

it.each([["there", false], ["missing", true]])("lets the new file wait in the hooks folder, which isolated commands cannot write: %s", async (_name, missing) => {
  if (missing) rmSync(join(project, ".git", "hooks"), { recursive: true });
  expect(await setName()).toMatchObject({ ok: true });
  expect(config()).toContain("name = Alice Example");
  expect(test.waitedIn).toEqual([join(project, ".git", "hooks")]);
  expect(existsSync(join(project, ".git", "hooks", "config.ave"))).toBe(false);
});

it("lets it wait in the private folder on the same disk", async () => {
  test.otherDisk = "";
  expect(await setName()).toMatchObject({ ok: true });
  expect(test.waitedIn).toEqual([expect.stringContaining(privateFolder)]);
});

it("puts the old settings back when another program changed the new file, and says so", async () => {
  const before = config();
  test.afterSwap = [plant];
  expect(await setName()).toEqual({ ok: false, output: expect.stringMatching(/Another program changed.*put the old settings back/u) });
  expect(config()).toBe(before);
});

it("says so when the old settings cannot be put back", async () => {
  test.afterSwap = [plant, plant];
  expect(await setName()).toEqual({ ok: false, output: expect.stringContaining("could not put the old settings back") });
});

it("leaves what was written after Ave's own file on the same disk", async () => {
  test.otherDisk = "";
  test.afterSwap = [plant];
  expect(await setName()).toEqual({ ok: false, output: "The settings of the repository changed meanwhile." });
  expect(config()).toMatch(/Alice Example[\s\S]*planted/u);
});

it.runIf(process.platform !== "win32")("refuses a linked hooks folder on another disk, and only there", async () => {
  const shared = join(root, "shared"), before = config();
  mkdirSync(shared);
  rmSync(join(project, ".git", "hooks"), { recursive: true });
  symlinkSync(shared, join(project, ".git", "hooks"));
  expect(await setName()).toEqual({ ok: false, output: expect.stringMatching(/another disk.*\.git\/hooks is a link/u) });
  expect([config(), readdirSync(shared), test.waitedIn]).toEqual([before, [], []]);
  test.otherDisk = "";
  expect(await setName()).toMatchObject({ ok: true });
});

it.runIf(process.platform !== "win32")("says that a push went through when only its upstream could not be set", async () => {
  const remote = join(root, "remote.git"), home = join(root, "home"), ssh = join(home, "ssh.sh");
  mkdirSync(home);
  writeFileSync(ssh, `for last; do :; done\nexec git "$(echo "$last" | sed "s/^git-//; s/ .*//")" '${remote}'\n`);
  writeFileSync(join(home, ".gitconfig"), `[core]\n\tsshCommand = sh '${ssh}'\n[ssh]\n\tvariant = simple\n[user]\n\tname = Bob Example\n\temail = bob@example.invalid\n`);
  for (const [name, value] of Object.entries({ HOME: home, GIT_CONFIG_NOSYSTEM: "1" })) vi.stubEnv(name, value);
  const git = (cwd: string, ...args: string[]): string => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  git(root, "init", "-q", "--bare", remote);
  git(project, "commit", "-q", "--allow-empty", "-m", "first");
  git(project, "remote", "add", "origin", "ssh://git@example.test/remote.git");
  rmSync(join(project, ".git", "hooks"), { recursive: true });
  symlinkSync(home, join(project, ".git", "hooks"));
  const pushed = await run({ kind: "push", remote: "origin", refs: ["HEAD:refs/heads/main"], flags: [], upstream: true, dryRun: false, skipsHook: false });
  expect(pushed).toEqual({ ok: false, output: expect.stringMatching(/\[new branch\][\s\S]*The push went through, but the upstream was not set\. .*hooks is a link/u) });
  expect(git(remote, "rev-parse", "refs/heads/main")).toBe(git(project, "rev-parse", "HEAD"));
});
