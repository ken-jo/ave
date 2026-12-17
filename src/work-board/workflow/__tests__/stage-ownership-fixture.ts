import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { nodeIdOf } from "../owned-fs.js";
import { createStageWorkspaceProvider } from "../stage-workspaces.js";
import { JOIN_DIR, RUN_FILE, runBranch } from "../workspace-layout.js";
import { writeUnder as write } from "./stage-fixtures.js";
import { type GitFixture, type GitHandle, sealed, stageRoot } from "./stage-git-fixture.js";

/** The exit code of plain git, for a call that may fail. */
export const gitExitCode = (fx: GitFixture, cwd: string, ...args: string[]): number | null =>
  spawnSync("git", args, { cwd, env: fx.env, encoding: "utf8" }).status;

/** The admin folder a worktree's `.git` file names. */
export const adminOf = (worktree: string): string =>
  resolve(worktree, readFileSync(join(worktree, ".git"), "utf8").replace(/^gitdir: /u, "").trim());

/**
 * Item 7's run, parked with a sealed stage and nothing collected, so that a release takes its branch too; item 8's run of the same
 * project with a stage collected onto its branch; and the user's own branch, worktree and second repository.
 */
export interface OwnershipScene {
  target: GitHandle;
  runRoot: string;
  record: string;
  written: string;
  stage: string;
  admin: string;
  branch: string;
  base: string;
  other: GitHandle;
  otherRoot: string;
  userwt: string;
  userAdmin: string;
  elsewhere: string;
}

export async function createOwnershipScene(fx: GitFixture): Promise<OwnershipScene> {
  const { repo, userGit } = fx;
  const base = userGit(repo, "rev-parse", "HEAD");
  userGit(repo, "branch", "keep");
  const userwt = join(fx.base, "userwt");
  userGit(repo, "worktree", "add", "-q", "--detach", userwt);
  const elsewhere = join(fx.base, "elsewhere");
  mkdirSync(elsewhere);
  userGit(elsewhere, "init", "-q");
  userGit(elsewhere, "-c", "user.name=Bob Example", "-c", "user.email=bob@example.com", "commit", "-q", "--allow-empty", "-m", "first");

  const target = fx.start();
  const open = await target.provider.open(target.run, repo);
  if (!open.ok) throw new Error(open.code);
  const runRoot = open.workspace.runRoot;
  const stage = await stageRoot(target, "s1");
  await sealed(target, "s1");

  const other = fx.start({}, 8);
  const otherOpen = await other.provider.open(other.run, repo);
  if (!otherOpen.ok) throw new Error(otherOpen.code);
  write(await stageRoot(other, "s1"), "new.txt", "new\n");
  await sealed(other, "s1");
  expect(await other.provider.integrate(other.run, "j1", ["s1"])).toEqual({ ok: true });

  const record = join(runRoot, RUN_FILE);
  return {
    target, runRoot, record, written: readFileSync(record, "utf8"), stage, admin: adminOf(join(runRoot, JOIN_DIR)), branch: runBranch(target.run.runId),
    base, other, otherRoot: otherOpen.workspace.runRoot, userwt, userAdmin: adminOf(userwt), elsewhere,
  };
}

/** A run's project as the host's run file named it when its record went. */
export const namedRun = (fx: GitFixture, { run }: GitHandle): [string, { projectRoot: string; itemId: number }] =>
  [run.runId, { projectRoot: fx.repo, itemId: run.itemId }];

export async function operateOwnership(
  fx: GitFixture,
  operation: "discard" | "sweep" | "release" | "swept" | "discarded",
  at?: OwnershipScene,
): Promise<void> {
  const provider = createStageWorkspaceProvider({ git: fx.git, removable: async () => run => run.itemId !== 8 });
  if (operation === "release") await provider.release((at as OwnershipScene).target.run, "all");
  else if (operation === "swept") await provider.sweep([], new Map([[(at as OwnershipScene).target.run.runId, fx.repo]]));
  else if (operation === "discarded") await provider.discard(new Map([namedRun(fx, (at as OwnershipScene).target)]));
  else await (operation === "discard" ? provider.discard(new Map()) : provider.sweep([]));
}

export function expectUsersOwn(fx: GitFixture, at: OwnershipScene): void {
  const { repo, userGit } = fx;
  expect(userGit(repo, "rev-parse", "keep")).toBe(at.base);
  expect(existsSync(join(at.userwt, "a.txt"))).toBe(true);
  expect(existsSync(at.userAdmin)).toBe(true);
  expect(userGit(repo, "show", `${runBranch(at.other.run.runId)}:new.txt`)).toBe("new");
}

function expectRepositoryUntouched(fx: GitFixture, at: OwnershipScene): void {
  expect(fx.userGit(fx.repo, "rev-parse", `refs/heads/${at.branch}`)).toBe(at.base);
  expect(existsSync(at.admin)).toBe(true);
}

export const keptFile = (fx: GitFixture): string => join(fx.base, "kept.txt");

type OwnershipTamperRow = [field: string, path: (string | number)[], value: (fx: GitFixture, at: OwnershipScene) => unknown];

/** One field of the record, changed in place: the run folder is then not the one the record names, and nothing of the run goes. */
const REFUSED_ROWS: OwnershipTamperRow[] = [
  ["v", ["v"], () => 1],
  ["runId", ["runId"], (_fx, at) => `${at.target.run.runId}-other`],
  ["itemId", ["itemId"], () => 99],
  ["kind", ["kind"], () => "folder"],
  ["self", ["self"], () => "1:1"],
  ["project.root", ["project", "root"], (_fx, at) => at.elsewhere],
  ["branch", ["branch"], () => "keep"],
  ["joinDir", ["joinDir"], () => "1:1"],
  ["stages.s1.dir", ["stages", "s1", "dir"], () => "1:1"],
  ["baseCommit", ["baseCommit"], (fx, at) => fx.userGit(fx.repo, "rev-parse", runBranch(at.other.run.runId))],
  ["refs[0].name", ["refs", 0, "name"], () => "refs/heads/keep"],
  ["refs[0].oid", ["refs", 0, "oid"], (fx, at) => fx.userGit(fx.repo, "rev-parse", runBranch(at.other.run.runId))],
  ["registrations._join.gitdir", ["registrations", "_join", "gitdir"], (_fx, at) => join(at.otherRoot, JOIN_DIR, ".git")],
  // A commit the record would hand to git, written as an option that names a file to write.
  ...[["stages", "s1", "base"], ["stages", "s1", "sealCommit"], ["merging"]].map(
    (path): OwnershipTamperRow => [path.join("."), path, (fx) => `--output=${keptFile(fx)}`],
  ),
  ["baseCommit, as such an option,", ["baseCommit"], (fx) => `--output=${keptFile(fx)}`],
  ["refs[0].oid, as such an option,", ["refs", 0, "oid"], (fx) => `--output=${keptFile(fx)}`],
];

/** A field that names the project or its repository: the run folder is still the run's and goes; the repository is left as it is. */
const REPOSITORY_LEFT_ROWS: OwnershipTamperRow[] = [
  ["project.id", ["project", "id"], () => "1:1"],
  ["repo.id", ["repo", "id"], () => "1:1"],
  ["registrations._join.admin", ["registrations", "_join", "admin"], (_fx, at) => at.userAdmin],
  ["registrations._join.id", ["registrations", "_join", "id"], () => "1:1+ave.id:1"],
  // As where a removed admin folder's id was handed to the one now there: the folder's id is reused, its anchor is not the one recorded.
  ["registrations._join.id (a reused folder id)", ["registrations", "_join", "id"], (_fx, at) => `${nodeIdOf(at.admin)}+ave.id:1`],
];

/** A path of the record that is not the open project's by text: nothing is asked of it, and the run stays whole with its record. */
const UNVERIFIED_ROWS: OwnershipTamperRow[] = [
  ["repo.gitDir", ["repo", "gitDir"], (_fx, at) => join(at.elsewhere, ".git")],
  ["registrations._join.admin", ["registrations", "_join", "admin"], (_fx, at) => join(at.elsewhere, ".git", "worktrees", "_join")],
];

export function expectLeftWhole(fx: GitFixture, warned: readonly string[], at: OwnershipScene, field: string): void {
  expect(existsSync(at.record)).toBe(true);
  expect(existsSync(join(at.stage, "a.txt"))).toBe(true);
  expect(existsSync(join(at.runRoot, JOIN_DIR, "a.txt"))).toBe(true);
  expectRepositoryUntouched(fx, at);
  expectUsersOwn(fx, at);
  expect(warned.filter(line => line.includes("cleanup is unverified") && line.includes(at.target.run.runId))).toEqual([expect.stringContaining(field.split(".").slice(0, 2).join("."))]);
}

export function registerCleanupOperationsSuite(
  operations: readonly ("release" | "swept" | "discarded")[],
  getFx: () => GitFixture,
  warned: readonly string[],
  setPath: (file: string, path: (string | number)[], value: unknown) => void,
): void {
  describe.each(operations)("what a %s with its project open may remove of a git run", (operation) => {
    it("with every field as it was written, the run's folder, registration and branch go and nothing else", async () => {
      const fx = getFx();
      const at = await createOwnershipScene(fx);
      await operateOwnership(fx, operation, at);
      expect(existsSync(at.runRoot)).toBe(false);
      expect(existsSync(at.admin)).toBe(false);
      expect(fx.userGit(fx.repo, "branch", "--list", at.branch)).toBe("");
      expectUsersOwn(fx, at);
    });

    describe("a record changed in place", () => {
      it.each(REFUSED_ROWS)("a record whose %s no longer matches stops it: nothing of the run goes", async (_field, path, value) => {
        const fx = getFx();
        const at = await createOwnershipScene(fx);
        const kept = keptFile(fx);
        writeFileSync(kept, "kept\n");
        setPath(at.record, path, value(fx, at));
        try {
          await operateOwnership(fx, operation, at);
          expect(readFileSync(kept, "utf8")).toBe("kept\n");
          expect(existsSync(join(at.stage, "a.txt"))).toBe(true);
          expect(existsSync(join(at.runRoot, JOIN_DIR, "a.txt"))).toBe(true);
          expectRepositoryUntouched(fx, at);
          expectUsersOwn(fx, at);
        } finally {
          writeFileSync(at.record, at.written);
        }
      });
    });

    it.each(REPOSITORY_LEFT_ROWS)("a record whose %s no longer matches leaves the repository as it is: the run folder goes, and the field is named", async (field, path, value) => {
      const fx = getFx();
      const at = await createOwnershipScene(fx);
      setPath(at.record, path, value(fx, at));
      await operateOwnership(fx, operation, at);
      expect(existsSync(at.runRoot)).toBe(false);
      expectRepositoryUntouched(fx, at);
      expectUsersOwn(fx, at);
      expect(warned.filter(line => line.includes("repository is left as it is"))).toEqual([expect.stringContaining(field.split(".").slice(0, 2).join("."))]);
    });

    it.each(UNVERIFIED_ROWS)("a record whose %s is not the open project's by text leaves the run whole, its cleanup unverified", async (field, path, value) => {
      const fx = getFx();
      const at = await createOwnershipScene(fx);
      setPath(at.record, path, value(fx, at));
      await operateOwnership(fx, operation, at);
      expectLeftWhole(fx, warned, at, field);
    });
  });
}
