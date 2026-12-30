import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { withSourceHostResources } from "../../../__tests__/support/source-host-resources.js";
import { deferred } from "../../../__tests__/support/deferred.js";
import { within } from "../../../__tests__/support/signal-wait.js";
import * as atomicFile from "../../../lib/atomic-file.js";
import { allowKeyMaterialInspection, isSensitivePath } from "../../../permissions/sensitive-paths.js";
import { aveHome } from "../../../shared/ave-home.js";
import { GIT_LFS_SCAN_WARNING } from "../../../shared/workflow-template-types.js";
import { createHostGit, type HostGit } from "../host-git.js";
import { boardRunState } from "../run-state.js";
import { createStageWorkspaceProvider } from "../stage-workspaces.js";
import { holdDir } from "../owned-fs.js";
import * as ownedFs from "../owned-fs.js";
import { RUN_FILE } from "../workspace-layout.js";
import { vetRecordPath } from "../workspace-record.js";
import { recoverPrivateStageIndexes, type StageIndexPublication, withPrivateStageIndex } from "../worktree-seal.js";
import { autoStageOf, stageOf, writeUnder } from "./stage-fixtures.js";
import { type GitFixture, sealed, seedGitFixtures, stageRoot } from "./stage-git-fixture.js";
import { stageRunHarness } from "./stage-run-harness.js";

withSourceHostResources();
const createFixture = seedGitFixtures();
let fx: GitFixture;

beforeEach(() => {
  fx = createFixture();
  writeUnder(fx.repo, ".gitignore", "*.local\n.env\nnode_modules/\nmixed/\nchild/\n");
  fx.commitAll("ignore stage inputs");
  writeUnder(fx.repo, "keep.local", "included");
  writeUnder(fx.repo, "skip.local", "excluded");
  writeUnder(fx.repo, ".env", "FIXTURE_VALUE=sample\n");
  writeUnder(fx.repo, "node_modules/lib/index.js", "dependency");
  writeUnder(fx.repo, "mixed/nested/matched.local", "matched");
});
afterEach(async () => {
  await fx.done();
  vi.unstubAllEnvs();
});

it("copies only ignored files selected by Git patterns, including a listed secret", async () => {
  writeUnder(fx.repo, "untracked.txt", "ordinary");
  writeUnder(fx.repo, "nested/keep.local", "nested");
  const handle = fx.start({ seedPatterns: () => ({
    worktreeIncludeFiles: ["/*.local", "!skip.local", ".env", "a.txt", "untracked.txt"],
  }) });
  expect(await handle.provider.open(handle.run, fx.repo)).toMatchObject({ ok: true });
  const root = await stageRoot(handle, "s1");
  expect(readFileSync(join(root, "keep.local"), "utf8")).toBe("included");
  expect(readFileSync(join(root, ".env"), "utf8")).toBe("FIXTURE_VALUE=sample\n");
  for (const name of ["skip.local", "nested/keep.local", "untracked.txt"]) expect(existsSync(join(root, name)), name).toBe(false);
  expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("one\n");
});

it("keeps empty defaults for both kinds of seed material", async () => {
  const handle = fx.start();
  expect(await handle.provider.open(handle.run, fx.repo)).toMatchObject({ ok: true });
  const root = await stageRoot(handle, "s1");
  for (const name of ["keep.local", ".env", "node_modules"]) expect(existsSync(join(root, name)), name).toBe(false);
});

it("checks the checkout for LFS pointers without reading a seed moved to a tracked path", async () => {
  const pointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${"a".repeat(64)}\nsize 42\n`;
  writeUnder(fx.repo, ".gitattributes", "*.txt filter=lfs\n*.local filter=lfs\n");
  fx.commitAll("declare pointer attributes");
  writeUnder(fx.repo, "keep.local", pointer);
  const handle = fx.start({ seedPatterns: () => ({ worktreeIncludeFiles: ["keep.local"] }) });
  expect(await handle.provider.open(handle.run, fx.repo)).toMatchObject({ ok: true });
  const stage = stageOf("s1");
  const first = await handle.provider.prepare(handle.run, stage, 1);
  expect(first).toMatchObject({ ok: true, workspace: { kind: "git" } });
  if (!first.ok) throw new Error("Expected a stage worktree");
  expect(first.workspace.gitLfsScanWarning).toBeUndefined();
  expect(first.workspace.gitLfsPointerFiles).toBeUndefined();
  const { root } = first.workspace;
  expect(readFileSync(join(root, "keep.local"), "utf8")).toBe(pointer);
  renameSync(join(root, "keep.local"), join(root, "a.txt"));
  const repeated = await handle.provider.prepare(handle.run, stage, 1);
  expect(repeated).toEqual(first);
  writeUnder(root, "b.txt", pointer);
  expect(await handle.provider.prepare(handle.run, stage, 1)).toMatchObject({
    ok: true, workspace: { gitLfsPointerFiles: true },
  });
});

it("warns for a pointer committed to the current stage HEAD on a former seed inode", async () => {
  const pointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${"a".repeat(64)}\nsize 42\n`;
  writeUnder(fx.repo, ".gitattributes", "*.txt filter=lfs\n");
  fx.commitAll("declare pointer attribute");
  writeUnder(fx.repo, "keep.local", pointer);
  const handle = fx.start({ seedPatterns: () => ({ worktreeIncludeFiles: ["keep.local"] }) });
  expect(await handle.provider.open(handle.run, fx.repo)).toMatchObject({ ok: true });
  const stage = stageOf("s1");
  const first = await handle.provider.prepare(handle.run, stage, 1);
  if (!first.ok) throw new Error("Expected a stage worktree");
  const root = first.workspace.root;
  const seedId = lstatSync(join(root, "keep.local"), { bigint: true }).ino;
  expect(first.workspace.gitLfsPointerFiles).toBeUndefined();
  renameSync(join(root, "keep.local"), join(root, "a.txt"));
  fx.userGit(root, "add", "--", "a.txt");
  fx.userGit(root, "commit", "-qm", "track the pointer");
  expect(fx.userGit(root, "show", "HEAD:a.txt")).toBe(pointer.trim());
  expect(fx.userGit(root, "check-attr", "--source=HEAD", "filter", "--", "a.txt")).toBe("a.txt: filter: lfs");
  expect(lstatSync(join(root, "a.txt"), { bigint: true }).ino).toBe(seedId);
  const reopened = await handle.provider.prepare(handle.run, stage, 2);
  expect(reopened).toMatchObject({ ok: true, workspace: { gitLfsPointerFiles: true } });
});

it("leaves an uncommitted seed unread when its tracked path holds no pointer at HEAD", async () => {
  const pointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${"a".repeat(64)}\nsize 42\n`;
  writeUnder(fx.repo, ".gitattributes", "*.txt filter=lfs\n");
  fx.commitAll("declare pointer attribute");
  writeUnder(fx.repo, "keep.local", pointer);
  const handle = fx.start({ seedPatterns: () => ({ worktreeIncludeFiles: ["keep.local"] }) });
  expect(await handle.provider.open(handle.run, fx.repo)).toMatchObject({ ok: true });
  const root = await stageRoot(handle, "s1");
  const path = join(root, "a.txt");
  renameSync(join(root, "keep.local"), path);
  expect(fx.userGit(root, "show", "HEAD:a.txt")).toBe("one");
  expect(readFileSync(path, "utf8")).toBe(pointer);

  const openSource = ownedFs.openSource;
  const read = vi.fn(() => { throw new Error("Seed bytes must remain unread"); });
  const spy = vi.spyOn(ownedFs, "openSource").mockImplementation(async (parent, segments) => {
    const source = await openSource(parent, segments);
    if (join(parent.path, ...segments) === path) vi.spyOn(source, "read").mockImplementation(read);
    return source;
  });
  try {
    const reopened = await handle.provider.prepare(handle.run, stageOf("s1"), 2);
    if (!reopened.ok) throw new Error("Expected a reopened stage worktree");
    expect(reopened.workspace.gitLfsPointerFiles).toBeUndefined();
    expect(reopened.workspace.gitLfsScanWarning).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
  } finally {
    spy.mockRestore();
  }
});

it("reports a tracked certificate LFS pointer in a workspace with a key-inspection grant", async () => {
  const withdraw = allowKeyMaterialInspection(path => basename(path) === "public-certificate.pem");
  try {
    const pointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${"a".repeat(64)}\nsize 42\n`;
    writeUnder(fx.repo, ".gitattributes", "*.pem filter=lfs\n");
    writeUnder(fx.repo, "public-certificate.pem", pointer);
    fx.commitAll("track certificate pointer");
    const handle = fx.start();
    expect(await handle.provider.open(handle.run, fx.repo)).toMatchObject({ ok: true });
    const result = await handle.provider.prepare(handle.run, stageOf("s1"), 1);
    if (!result.ok) throw new Error("Expected a stage worktree");
    expect(readFileSync(join(result.workspace.root, "public-certificate.pem"), "utf8")).toBe(pointer);
    expect(result.workspace.gitLfsScanWarning).toBeUndefined();
    expect(result.workspace.gitLfsPointerFiles).toBe(true);
  } finally {
    withdraw();
  }
});

it("keeps LFS guidance for an ordinary pointer when a protected directory is replaced", async context => {
  const pointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${"a".repeat(64)}\nsize 42\n`;
  writeUnder(fx.repo, ".gitattributes", "*.bin filter=lfs\n");
  writeUnder(fx.repo, ".ssh/blocked.bin", "fixture\n");
  writeUnder(fx.repo, "z.bin", pointer);
  fx.commitAll("track LFS candidates");
  const handle = fx.start();
  expect(await handle.provider.open(handle.run, fx.repo)).toMatchObject({ ok: true });
  const stage = stageOf("s1");
  const first = await handle.provider.prepare(handle.run, stage, 1);
  expect(first).toMatchObject({ ok: true, workspace: { gitLfsPointerFiles: true } });
  if (!first.ok) throw new Error("Expected a stage worktree");
  const protectedDir = join(first.workspace.root, ".ssh");
  if (existsSync(protectedDir)) renameSync(protectedDir, join(first.workspace.root, "saved-dir"));
  try {
    symlinkSync("missing-fixture-directory", protectedDir, "dir");
  } catch (error) {
    if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM") context.skip();
    throw error;
  }
  const reopened = await handle.provider.prepare(handle.run, stage, 2);
  if (!reopened.ok) throw new Error("Expected a reopened stage worktree");
  expect(reopened.workspace.gitLfsPointerFiles).toBe(true);
  expect(reopened.workspace.gitLfsScanWarning).toBeUndefined();
});

it("seals an empty checkout without creating a commit", async () => {
  fx.userGit(fx.repo, "rm", "--", ".gitignore", "a.txt", "b.txt");
  fx.userGit(fx.repo, "commit", "-qm", "empty checkout");
  const handle = fx.start();
  expect(await handle.provider.open(handle.run, fx.repo)).toMatchObject({ ok: true });
  await stageRoot(handle, "s1");
  expect(await handle.provider.seal(handle.run, "s1")).toEqual({ ok: true });
});

it.each([false, true])("rehashes a same-size edit whose timestamp matches the original index (split: %s)", async split => {
  fx.userGit(fx.repo, "config", "core.trustctime", "false");
  const handle = fx.start({ seedPatterns: () => ({ worktreeIncludeFiles: ["keep.local"] }) });
  expect(await handle.provider.open(handle.run, fx.repo)).toMatchObject({ ok: true });
  const root = await stageRoot(handle, "s1");
  const path = join(root, "a.txt");
  const time = new Date("2001-02-03T04:05:06Z");
  utimesSync(path, time, time);
  fx.userGit(root, "update-index", "--refresh", "a.txt");
  if (split) splitStageIndex(root);
  const index = fx.userGit(root, "rev-parse", "--path-format=absolute", "--git-path", "index");
  utimesSync(index, time, time);
  writeUnder(root, "a.txt", "two\n");
  utimesSync(path, time, time);
  expect(await sealed(handle, "s1")).toBeDefined();
  expect(fx.userGit(root, "show", "HEAD:a.txt")).toBe("two");
});

/** Commit `.gitignore` as given, so the stage checks it out. */
function commitIgnores(text: string): void {
  writeUnder(fx.repo, ".gitignore", text);
  fx.userGit(fx.repo, "add", ".gitignore");
  fx.userGit(fx.repo, "commit", "-qm", "track stage ignore rules");
}
const missingObject = async (oid: string): Promise<void> => {
  expect(oid).toMatch(/^[a-f0-9]{40,64}$/u);
  expect((await fx.git.run(fx.repo, ["cat-file", "-e", oid])).code).toBe(1);
};
const isStageIgnoreCheck = (args: readonly string[], call?: Parameters<HostGit["run"]>[2]): boolean =>
  args[0] === "check-ignore" && args.includes("--no-index") && call?.isolated === true;

it("copies and links nothing that only local or user rules ignore, and says so", async () => {
  commitIgnores("*.local\n");
  writeUnder(fx.repo, ".gitignore", "*.local\n.env\nnode_modules/\n");
  writeUnder(fx.repo, ".git/info/exclude", "/shared.input\n");
  writeUnder(fx.repo, "shared.input", "excluded by the shared info/exclude");
  writeUnder(fx.repo, "user.input", "excluded by the user's default excludes file");
  const xdg = join(fx.base, "xdg");
  writeUnder(xdg, "git/ignore", "/user.input\n");
  const userGit = createHostGit({ env: { ...fx.env, XDG_CONFIG_HOME: xdg } });
  // The control: the user's Git does see all three rules.
  expect((await userGit.run(fx.repo, ["check-ignore", "-z", "--stdin"], { stdin: ".env\0shared.input\0user.input\0" })).stdout)
    .toBe(".env\0shared.input\0user.input\0");
  const run = vi.fn<HostGit["run"]>((cwd, args, call) => userGit.run(cwd, args, call));
  const handle = fx.start({ git: { ...userGit, run }, seedPatterns: () => ({
    worktreeIncludeFiles: [".env", "shared.input", "user.input", "keep.local"], worktreeSymlinkFolders: ["node_modules/"],
  }) });
  expect(await handle.provider.open(handle.run, fx.repo)).toMatchObject({ ok: true });
  const prepared = await handle.provider.prepare(handle.run, stageOf("s1"), 1);
  if (!prepared.ok) throw new Error("Expected a prepared stage");
  expect(prepared.seedFailures).toEqual([
    { kind: "link", code: "not-ignored-in-run", path: "node_modules" },
    { kind: "copy", code: "not-ignored-in-run", path: ".env" },
    { kind: "copy", code: "not-ignored-in-run", path: "shared.input" },
    { kind: "copy", code: "not-ignored-in-run", path: "user.input" },
  ]);
  const root = prepared.workspace.root;
  expect(readFileSync(join(root, "keep.local"), "utf8")).toBe("included");
  for (const name of [".env", "shared.input", "user.input", "node_modules"]) expect(existsSync(join(root, name)), name).toBe(false);
  const checks = run.mock.calls.filter(([, args, call]) => isStageIgnoreCheck(args, call));
  expect(checks.length).toBeGreaterThan(0);
  for (const [cwd, , call] of checks) {
    expect(cwd).toBe(root);
    expect(call?.worktree?.workTree).toBe(root);
    expect(call?.worktree?.gitDir).toMatch(/[/\\]rules[/\\]\.git$/u);
    expect(call?.drivers).toEqual(expect.arrayContaining([expect.stringMatching(/^core\.excludesFile=.+excludes$/u)]));
  }
});

it("seals ordinary changes without hashing files and links the run ignores, whatever the source does later", async () => {
  writeUnder(fx.repo, "redirect/kept.txt", "tracked");
  fx.commitAll("track a directory the source later swaps");
  const handle = fx.start({ seedPatterns: () => ({ worktreeIncludeFiles: [".env"], worktreeSymlinkFolders: ["node_modules/"] }) });
  expect(await handle.provider.open(handle.run, fx.repo)).toMatchObject({ ok: true });
  const root = await stageRoot(handle, "s1");
  expect(readFileSync(join(root, ".env"), "utf8")).toBe("FIXTURE_VALUE=sample\n");
  expect(lstatSync(join(root, "node_modules")).isSymbolicLink()).toBe(true);
  // Git lists the directory symlink itself and omits the ignored Windows junction.
  expect(fx.userGit(root, "ls-files", "--others", "--exclude-standard")).toBe(process.platform === "win32" ? "" : "node_modules");
  const blobIds = [".env", "node_modules/lib/index.js"].map(path => fx.userGit(fx.repo, "hash-object", "--", join(root, path)));
  const linkBlob = await fx.git.run(fx.repo, ["hash-object", "--stdin"], { stdin: readlinkSync(join(root, "node_modules")) });
  expect(linkBlob.code).toBe(0);
  blobIds.push(linkBlob.stdout.trim());
  // The source drops its rules, adds exceptions and turns a directory into a link. The seal asks it nothing.
  writeUnder(fx.repo, ".gitignore", "*.local\n");
  writeUnder(fx.repo, ".git/info/exclude", "!.env\n!node_modules/\n");
  renameSync(join(fx.repo, "redirect"), join(fx.base, "redirect-original"));
  symlinkSync(join(fx.base, "redirect-original"), join(fx.repo, "redirect"), "junction");
  writeUnder(root, "a.txt", "stage output\n");
  writeUnder(root, "redirect/output.txt", "output below a source link\n");
  const commit = await sealed(handle, "s1");
  expect(fx.userGit(fx.repo, "show", `${commit}:a.txt`)).toBe("stage output");
  expect(fx.userGit(fx.repo, "ls-tree", "-r", "--name-only", commit ?? "")).toBe(".gitignore\na.txt\nb.txt\nredirect/kept.txt\nredirect/output.txt");
  for (const oid of blobIds) await missingObject(oid);
  await handle.provider.release(handle.run, ["s1"]);
  expect(readFileSync(join(fx.base, "redirect-original/kept.txt"), "utf8")).toBe("tracked");
  expect(readFileSync(join(fx.repo, "node_modules/lib/index.js"), "utf8")).toBe("dependency");
});

it.for([
  { seed: ".env", replacement: ".env" },
  { seed: "inputs/settings.local", replacement: "inputs/settings.local" },
  { seed: ".env", replacement: ".ENV" },
  { seed: "inputs/settings.local", replacement: "inputs/Settings.LOCAL" },
])("excludes a seed saved by atomic replacement as $replacement", async ({ seed, replacement }, { skip }) => {
  if (replacement !== seed) {
    mkdirSync(join(fx.base, "CaseProbe"));
    if (!existsSync(join(fx.base, "caseprobe"))) skip();
  }
  commitIgnores(`/*.local\n/node_modules/\n/mixed/\n/${seed}\n`);
  writeUnder(fx.repo, seed, "seed fixture input\n");
  const handle = fx.start({ seedPatterns: () => ({ worktreeIncludeFiles: [seed] }) });
  expect(await handle.provider.open(handle.run, fx.repo)).toMatchObject({ ok: true });
  const root = await stageRoot(handle, "s1");
  const original = join(root, seed);
  const input = readFileSync(original, "utf8");
  expect(input).toBe("seed fixture input\n");
  const originalId = lstatSync(original, { bigint: true }).ino;
  const temporary = join(dirname(original), "replacement.tmp");
  if (replacement !== seed) {
    renameSync(original, temporary);
    renameSync(temporary, join(root, replacement));
  }
  writeFileSync(temporary, `${input}saved fixture edit\n`);
  renameSync(temporary, join(root, replacement));
  expect(lstatSync(original, { bigint: true }).ino).not.toBe(originalId);
  const listed = fx.userGit(root, "ls-files", "--others").split("\n");
  const saved = listed.find(path => path.toLowerCase() === seed.toLowerCase());
  if (saved === undefined) throw new Error("Expected the replacement in Git's untracked list");
  if (replacement !== seed) expect(saved).not.toBe(seed);
  const oid = fx.userGit(root, "hash-object", "--", saved);
  // The source drops the rule and adds an exception after the stage was seeded.
  writeUnder(fx.repo, ".gitignore", "/node_modules/\n");
  writeUnder(fx.repo, ".git/info/exclude", `!/${seed}\n`);
  writeUnder(root, "a.txt", "stage output\n");
  const commit = await sealed(handle, "s1");
  expect(commit).toBeDefined();
  await missingObject(oid);
  expect(fx.userGit(root, "ls-tree", "-r", "--name-only", commit ?? "")).toBe(".gitignore\na.txt\nb.txt");
});

it("holds out seeds the stage stops ignoring, and says so where output replaced one", async () => {
  commitIgnores("/.env\n/*.local\n/node_modules/\n");
  writeUnder(fx.repo, "kept.local", "unchanged seed");
  const handle = fx.start({ seedPatterns: () => ({ worktreeIncludeFiles: [".env", "kept.local"] }) });
  expect(await handle.provider.open(handle.run, fx.repo)).toMatchObject({ ok: true });
  const root = await stageRoot(handle, "s1");
  writeUnder(root, ".gitignore", "/node_modules/\n");
  writeUnder(root, "env.tmp", "FIXTURE_VALUE=sample\nEDITED=1\n");
  renameSync(join(root, "env.tmp"), join(root, ".env"));
  const blobs = [".env", "kept.local"].map(path => fx.userGit(root, "hash-object", "--", path));
  writeUnder(root, "a.txt", "stage output\n");
  const result = await handle.provider.seal(handle.run, "s1");
  if (!result.ok) throw new Error(`seal refused: ${result.code}`);
  expect(result.seedFailures).toEqual([{ kind: "output", code: "seed-location-output-omitted", path: ".env" }]);
  expect(fx.userGit(root, "ls-tree", "-r", "--name-only", result.sealCommit ?? "")).toBe(".gitignore\na.txt\nb.txt");
  expect(fx.userGit(root, "show", `${result.sealCommit}:.gitignore`)).toBe("/node_modules/");
  for (const oid of blobs) await missingObject(oid);
});

it("excludes moved seeds and keeps output written below ignored seed locations out", async () => {
  commitIgnores("/.env\n/*.local\n/mixed/\n/node_modules/\n/inputs/settings\n");
  writeUnder(fx.repo, "inputs/settings", "seed fixture input");
  const handle = fx.start({ seedPatterns: () => ({
    worktreeIncludeFiles: ["inputs/settings"], worktreeSymlinkFolders: ["node_modules/"],
  }) });
  expect(await handle.provider.open(handle.run, fx.repo)).toMatchObject({ ok: true });
  const root = await stageRoot(handle, "s1");
  expect(readFileSync(join(root, "inputs/settings"), "utf8")).toBe("seed fixture input");
  expect(lstatSync(join(root, "node_modules")).isSymbolicLink()).toBe(true);
  renameSync(join(root, "inputs"), join(root, "moved-inputs"));
  renameSync(join(root, "node_modules"), join(root, "moved-link"));
  writeUnder(root, "inputs/settings", "new file at an ignored seed location");
  writeUnder(root, "node_modules/replacement", "new file below an ignored link location");
  const oids = ["moved-inputs/settings", "inputs/settings", "node_modules/replacement"].map(path => fx.userGit(root, "hash-object", "--", path));
  writeUnder(root, "a.txt", "ordinary output");
  const result = await handle.provider.seal(handle.run, "s1");
  if (!result.ok) throw new Error(`seal refused: ${result.code}`);
  expect(result.seedFailures).toBeUndefined();
  for (const oid of oids) await missingObject(oid);
  expect(fx.userGit(root, "ls-tree", "-r", "--name-only", result.sealCommit ?? "")).toBe(".gitignore\na.txt\nb.txt");
});

it.skipIf(process.platform !== "darwin")("excludes an NFD save of an NFC seed under Git's byte spelling", async ({ skip }) => {
  const seed = "café.input";
  const replacement = "café.input";
  fx.userGit(fx.repo, "config", "core.ignorecase", "false");
  fx.userGit(fx.repo, "config", "core.precomposeUnicode", "false");
  commitIgnores(`/${seed}\n`);
  writeUnder(fx.repo, seed, "private input");
  if (!existsSync(join(fx.repo, replacement))) skip();
  const handle = fx.start({ seedPatterns: () => ({ worktreeIncludeFiles: [seed] }) });
  expect(await handle.provider.open(handle.run, fx.repo)).toMatchObject({ ok: true });
  const root = await stageRoot(handle, "s1");
  expect(readFileSync(join(root, seed), "utf8")).toBe("private input");
  const original = lstatSync(join(root, seed), { bigint: true }).ino;
  renameSync(join(root, seed), join(root, "previous"));
  writeUnder(root, "save.tmp", "private input with edits");
  renameSync(join(root, "save.tmp"), join(root, replacement));
  expect(lstatSync(join(root, seed), { bigint: true }).ino).not.toBe(original);
  // Git keeps the two spellings apart under these name rules, and lists the replacement as output.
  expect(fx.userGit(root, "ls-files", "--others", "--exclude-standard", "-z").split("\0")).toContain(replacement);
  const oids = [replacement, "previous"].map(path => fx.userGit(root, "hash-object", "--", path));
  writeUnder(root, "a.txt", "ordinary output");
  const result = await handle.provider.seal(handle.run, "s1");
  if (!result.ok) throw new Error(`seal refused: ${result.code}`);
  expect(result.seedFailures).toEqual([{ kind: "output", code: "seed-location-output-omitted", path: replacement }]);
  expect(fx.userGit(root, "ls-tree", "-r", "--name-only", result.sealCommit ?? "")).toBe(".gitignore\na.txt\nb.txt");
  for (const oid of oids) await missingObject(oid);
});

it("projects omitted output at a seed location even without a seal commit", async () => {
  const projectRoot = realpathSync(fx.repo);
  commitIgnores("*.input\n");
  writeUnder(fx.repo, "notes/seed.input", "seeded fixture");
  const workspace = createStageWorkspaceProvider({ git: fx.git, seedPatterns: () => ({ worktreeIncludeFiles: ["notes/seed.input"] }) });
  const h = await stageRunHarness({ observeRunWork: true, wiring: () => ({ workspace }) });
  vi.stubEnv("AVE_HOME", join(h.dir, "home"));
  mkdirSync(join(h.dir, "home"), { mode: 0o700 });
  await h.runThenEnd(async () => {
    const version = await h.confirm([autoStageOf("a")], { scope: { kind: "project", projectRoot } });
    const id = await h.addItem(version, projectRoot);
    const started = h.start(id, h.local(version, projectRoot));
    const [child] = await h.untilLive(1, id);
    const root = (await h.stageRun(id, "a")).workspace?.root;
    if (!root) throw new Error("Expected a prepared stage");
    const path = "notes/seed.input";
    // A nested rule file that ignores itself stops the stage ignoring the seed, and nothing else changes.
    writeUnder(root, "notes/.gitignore", ".gitignore\n!seed.input\n");
    writeUnder(root, "notes/save.tmp", "edited output");
    renameSync(join(root, "notes/save.tmp"), join(root, path));
    expect(fx.userGit(root, "ls-files", "--others", "--exclude-standard")).toBe(path);
    const oid = fx.userGit(root, "hash-object", "--", path);
    child.finish();
    await started;
    await h.drainRunWork();
    const saved = await h.item(id);
    expect(saved.record?.settled?.status).toBe("completed");
    const attempts = [{ attempt: 1, failures: [{ kind: "output", code: "seed-location-output-omitted", path }] }];
    expect(saved.stageRuns[0]?.seedAttempts).toEqual(attempts);
    h.makeEngine();
    const [item] = await h.engine.projectTemplateRuns([saved], { runId: saved.record?.runId });
    expect(item.workflowRun?.stages[0]?.seedAttempts).toEqual(attempts);
    expect((await h.stageRun(id, "a")).workspace?.sealCommit).toBeUndefined();
    await missingObject(oid);
  });
});

it("projects a local-only ignored .env as not copied after the run completes", async () => {
  const projectRoot = realpathSync(fx.repo);
  commitIgnores("*.local\n");
  writeUnder(fx.repo, ".gitignore", "*.local\n.env\n");
  const workspace = createStageWorkspaceProvider({ git: fx.git, seedPatterns: () => ({ worktreeIncludeFiles: [".env", "keep.local"] }) });
  const h = await stageRunHarness({ observeRunWork: true, wiring: () => ({ workspace }) });
  vi.stubEnv("AVE_HOME", join(h.dir, "home"));
  mkdirSync(join(h.dir, "home"), { mode: 0o700 });
  await h.runThenEnd(async () => {
    const version = await h.confirm([autoStageOf("a")], { scope: { kind: "project", projectRoot } });
    const id = await h.addItem(version, projectRoot);
    const started = h.start(id, h.local(version, projectRoot));
    const [child] = await h.untilLive(1, id);
    const root = (await h.stageRun(id, "a")).workspace?.root;
    if (!root) throw new Error("Expected a prepared stage");
    expect(existsSync(join(root, ".env"))).toBe(false);
    expect(readFileSync(join(root, "keep.local"), "utf8")).toBe("included");
    const failures = [{ kind: "copy", code: "not-ignored-in-run", path: ".env" }];
    expect(h.events.filter(event => event.itemId === id && event.reasonCode === "workspace-seed-warning").map(event => event.seedFailures))
      .toEqual([failures]);
    child.finish();
    await started;
    await h.drainRunWork();
    const saved = await h.item(id);
    expect(saved.record?.settled?.status).toBe("completed");
    h.makeEngine();
    const [item] = await h.engine.projectTemplateRuns([saved], { runId: saved.record?.runId });
    expect(item.workflowRun?.stages[0]?.seedAttempts).toEqual([{ attempt: 1, failures }]);
  });
});

it("seals with the stage's own rules and the Git name config pinned at preparation", async () => {
  const omitted = "KEPT.OUT";
  const allowed = "allowed.out";
  fx.userGit(fx.repo, "config", "core.ignorecase", "true");
  fx.userGit(fx.repo, "config", "core.precomposeUnicode", "true");
  commitIgnores("/kept.out\n");
  writeUnder(fx.repo, "kept.out", "seed input");
  const run = vi.fn<HostGit["run"]>((cwd, args, call) => fx.git.run(cwd, args, call));
  const handle = fx.start({ git: { ...fx.git, run }, seedPatterns: () => ({ worktreeIncludeFiles: ["kept.out"] }) });
  expect(await handle.provider.open(handle.run, fx.repo)).toMatchObject({ ok: true });
  const root = await stageRoot(handle, "s1");
  expect(readFileSync(join(root, "kept.out"), "utf8")).toBe("seed input");
  fx.userGit(fx.repo, "config", "core.ignorecase", "false");
  fx.userGit(fx.repo, "config", "core.precomposeUnicode", "false");
  renameSync(join(root, "kept.out"), join(root, "previous.in"));
  writeUnder(root, "save.tmp", "seed input with edits");
  renameSync(join(root, "save.tmp"), join(root, omitted));
  writeUnder(root, allowed, "published output");
  const oid = fx.userGit(root, "hash-object", "--", omitted);
  run.mockClear();
  const result = await handle.provider.seal(handle.run, "s1");
  expect(result).toMatchObject({ ok: true });
  expect(result.ok && result.seedFailures).toBeUndefined();
  const pinned = ["-c", "core.ignorecase=true", "-c", "core.precomposeUnicode=true"];
  const checks = run.mock.calls.filter(([, args, call]) => isStageIgnoreCheck(args, call));
  expect(checks.map(([cwd, , call]) => [cwd, call?.stdin])).toEqual([[root, "kept.out\0"], [root, "allowed.out\0"]]);
  expect(checks[0][2]?.drivers).toEqual([...pinned, "-c", expect.stringMatching(/^core\.excludesFile=.+excludes$/u)]);
  expect(run).toHaveBeenCalledWith(root, ["add", "-A", "--pathspec-from-file=-", "--pathspec-file-nul"],
    expect.objectContaining({ drivers: expect.arrayContaining(pinned), stdin: ".\0:(exclude,literal)previous.in\0" }));
  // No ignore query reaches the source checkout.
  expect(run.mock.calls.filter(([cwd, args]) => cwd === realpathSync(fx.repo) && args[0] === "check-ignore")).toEqual([]);
  expect(fx.userGit(root, "show", `HEAD:${allowed}`)).toBe("published output");
  expect(fx.userGit(root, "ls-tree", "-r", "--name-only", "HEAD")).toBe(`.gitignore\na.txt\n${allowed}\nb.txt`);
  await missingObject(oid);
});

it("seals a stage with no seeds through the plain add", async () => {
  commitIgnores("/generated.txt\n");
  fx.userGit(fx.repo, "config", "extensions.worktreeConfig", "true");
  fx.userGit(fx.repo, "config", "core.ignorecase", "false");
  fx.userGit(fx.repo, "config", "--worktree", "core.ignorecase", "true");
  const run = vi.fn<HostGit["run"]>(withStageIgnoreCaseDisabled);
  const handle = fx.start({ git: { ...fx.git, run } });
  expect(await handle.provider.open(handle.run, fx.repo)).toMatchObject({ ok: true });
  const root = await stageRoot(handle, "s1");
  expect(fx.userGit(root, "config", "--get", "core.ignorecase")).toBe("false");
  expect(fx.userGit(fx.repo, "config", "--get", "core.ignorecase")).toBe("true");
  writeUnder(root, "Generated.txt", "stage output\n");
  run.mockClear();
  expect(await sealed(handle, "s1")).toBeDefined();
  expect(run.mock.calls.filter(([, args]) => args[0] === "add")).toEqual([[root, ["add", "-A"],
    expect.objectContaining({ drivers: expect.not.arrayContaining([expect.stringMatching(/^core\.(?:ignorecase|precomposeUnicode)=/u)]) })]]);
  expect(run.mock.calls.filter(([, args]) => args[0] === "check-ignore" || args[0] === "ls-files")).toEqual([]);
  expect(fx.userGit(root, "show", "HEAD:Generated.txt")).toBe("stage output");
});

function sharedIndexFiles(index: string): string[] {
  return readdirSync(dirname(index)).filter(name => name.startsWith("sharedindex.")).sort();
}

function splitStageIndex(root: string) {
  fx.userGit(root, "config", "core.splitIndex", "true");
  fx.userGit(root, "config", "splitIndex.maxPercentChange", "0");
  fx.userGit(root, "config", "splitIndex.sharedIndexExpire", "now");
  fx.userGit(root, "update-index", "--split-index");
  const index = fx.userGit(root, "rev-parse", "--path-format=absolute", "--git-path", "index");
  const entries = fx.userGit(root, "ls-files", "--stage");
  const shared = sharedIndexFiles(index);
  expect(shared).toHaveLength(1);
  const backing = join(dirname(index), shared[0]);
  // Detect even a metadata-only refresh of the live backing file.
  const past = new Date(2000, 0, 1);
  utimesSync(backing, past, past);
  const modified = lstatSync(backing, { bigint: true }).mtimeNs;
  const bytes = readFileSync(index);
  return {
    checkBacking: () => {
      expect(sharedIndexFiles(index)).toEqual(shared);
      expect(lstatSync(backing, { bigint: true }).mtimeNs).toBe(modified);
    },
    checkRollback: () => {
      expect(readFileSync(index)).toEqual(bytes);
      const backingBeforeRead = lstatSync(backing, { bigint: true, throwIfNoEntry: false });
      expect(fx.userGit(root, "ls-files", "--stage")).toBe(entries);
      expect(sharedIndexFiles(index)).toEqual(shared);
      expect(backingBeforeRead?.mtimeNs).toBe(modified);
    },
  };
}

it.each(["an empty inventory", "a pre-feature record"] as const)("commits output privately with a split index and %s", async evidence => {
  fx.userGit(fx.repo, "config", "core.splitIndex", "true");
  const run = vi.fn<HostGit["run"]>((cwd, args, call) => fx.git.run(cwd, args, call));
  const handle = fx.start({ git: { ...fx.git, run } });
  expect(await handle.provider.open(handle.run, fx.repo)).toMatchObject({ ok: true });
  const root = await stageRoot(handle, "s1");
  if (evidence === "a pre-feature record") {
    const path = join(dirname(root), RUN_FILE);
    const record = JSON.parse(readFileSync(path, "utf8"));
    delete record.stages.s1.seedEvidence;
    writeFileSync(path, JSON.stringify(record));
  }
  const gitDir = vetRecordPath("link", readFileSync(join(root, ".git"), "utf8"), {
    root: fx.repo,
    gitDir: realpathSync.native(join(fx.repo, ".git")),
  });
  if (gitDir === undefined) throw new Error("The stage link does not name a repository worktree");
  const worktree = { gitDir, workTree: root };
  const drivers = (await fx.git.drivers(root, worktree, { requiresFloor: true })).config;
  const mainCall = [root, ["add", "-A"], { drivers, worktree, requiresFloor: true }] as const;
  expect((await fx.git.run(...mainCall)).code).toBe(0);
  const { checkBacking } = splitStageIndex(root);
  writeUnder(root, "output.txt", "ordinary output");
  run.mockClear();
  expect(await sealed(handle, "s1")).toBe(fx.userGit(root, "rev-parse", "HEAD"));
  expect(fx.userGit(root, "show", "HEAD:output.txt")).toBe("ordinary output");
  expect(fx.userGit(root, "ls-files", "--stage")).toContain("\toutput.txt");
  expect(fx.userGit(root, "diff", "--cached", "--name-only")).toBe("");
  expect(run.mock.calls.filter(([, args]) => args[0] === "add")).toEqual([[root, ["add", "-A"],
    expect.objectContaining({ worktree, requiresFloor: true, staging: expect.objectContaining({
      index: expect.stringMatching(/ave-seal-[^/\\]+[/\\]index$/u),
    }) })]]);
  expect(fx.userGit(root, "rev-parse", "--shared-index-path")).toMatch(/^(?:.*sharedindex\.0+)?$/u);
  checkBacking();
  for (const [, , call] of run.mock.calls) {
    if (call?.staging === undefined && call?.repository === undefined) continue;
    expect(call.drivers).toEqual(expect.arrayContaining(["core.splitIndex=false", "splitIndex.sharedIndexExpire=never"]));
  }
  const conversion = run.mock.calls.find(([, args]) => args[0] === "update-index")?.[2]?.repository;
  expect(conversion?.gitDir).toMatch(/ave-seal-[^/\\]+$/u);
  expect(conversion?.commonDir).toBe(conversion?.gitDir);
  fx.userGit(root, "update-index", "--refresh");
  expect(fx.userGit(root, "rev-parse", "--shared-index-path")).toMatch(/sharedindex\.[0-9a-f]+$/u);
});

it("keeps the live index and worktree when Git refuses the seal commit", async () => {
  const run: HostGit["run"] = (cwd, args, call) => args[0] === "commit"
    ? Promise.resolve({ code: 1, stdout: "", stderr: "fixture commit failure" })
    : fx.git.run(cwd, args, call);
  const handle = fx.start({ git: { ...fx.git, run } });
  expect(await handle.provider.open(handle.run, fx.repo)).toMatchObject({ ok: true });
  const root = await stageRoot(handle, "s1");
  const head = fx.userGit(root, "rev-parse", "HEAD");
  const index = fx.userGit(root, "rev-parse", "--path-format=absolute", "--git-path", "index");
  const before = readFileSync(index);
  writeUnder(root, "a.txt", "ordinary output");
  expect(await handle.provider.seal(handle.run, "s1")).toEqual({ ok: false, code: "workspace-unavailable" });
  expect(fx.userGit(root, "rev-parse", "HEAD")).toBe(head);
  expect(readFileSync(index).equals(before)).toBe(true);
  expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("ordinary output");
});

it.each([false, true])("keeps the live index when writing the seal record fails and reuses the commit on retry (split: %s)", async split => {
  const run: HostGit["run"] = async (cwd, args, call) => {
    const result = await fx.git.run(cwd, args, call);
    if (args[0] === "commit" && result.code === 0) mkdirSync(join(dirname(cwd), `${RUN_FILE}.tmp`));
    return result;
  };
  const handle = fx.start({ git: { ...fx.git, run } });
  expect(await handle.provider.open(handle.run, fx.repo)).toMatchObject({ ok: true });
  const root = await stageRoot(handle, "s1");
  const splitIndex = split ? splitStageIndex(root) : undefined;
  const index = fx.userGit(root, "rev-parse", "--path-format=absolute", "--git-path", "index");
  const before = readFileSync(index);
  writeUnder(root, "a.txt", "ordinary output");
  expect(await handle.provider.seal(handle.run, "s1")).toEqual({ ok: false, code: "workspace-unavailable" });
  renameSync(join(dirname(root), `${RUN_FILE}.tmp`), join(fx.base, "blocked-record"));
  expect(readFileSync(index).equals(before)).toBe(true);
  splitIndex?.checkRollback();
  expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("ordinary output");
  const commit = fx.userGit(root, "rev-parse", "HEAD");
  expect(fx.userGit(root, "show", "HEAD:a.txt")).toBe("ordinary output");
  expect(await sealed(handle, "s1")).toBe(commit);
  expect(fx.userGit(root, "diff", "--cached", "--name-only")).toBe("");
});

it("preserves the original staged blob and lock through sweep, seal and prepare when restoring fails", async () => {
  const run: HostGit["run"] = async (cwd, args, call) => {
    const result = await fx.git.run(cwd, args, call);
    if (args[0] === "commit" && result.code === 0) mkdirSync(join(dirname(cwd), `${RUN_FILE}.tmp`));
    return result;
  };
  const handle = fx.start({ git: { ...fx.git, run } });
  expect(await handle.provider.open(handle.run, fx.repo)).toMatchObject({ ok: true });
  const root = await stageRoot(handle, "s1");
  const index = fx.userGit(root, "rev-parse", "--path-format=absolute", "--git-path", "index");
  const admin = dirname(index);
  const lock = join(admin, "index.lock");
  writeUnder(root, "a.txt", "original staged blob");
  fx.userGit(root, "add", "--", "a.txt");
  const original = readFileSync(index);
  writeUnder(root, "a.txt", "different worktree output");
  const replace = atomicFile.replaceStagedFileAsync;
  const restore = vi.fn(() => { throw Object.assign(new Error("Index is busy"), { code: "EPERM" }); });
  const replaceSpy = vi.spyOn(atomicFile, "replaceStagedFileAsync").mockImplementation((...args) => {
    if (["restore-index", "previous-index"].includes(basename(args[0]))) return restore();
    if (restore.mock.calls.length > 0) throw new Error("Scratch writes unavailable after failed restore");
    return replace(...args);
  });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const blocker = join(dirname(root), `${RUN_FILE}.tmp`);
  try {
    expect(await handle.provider.seal(handle.run, "s1")).toEqual({ ok: false, code: "workspace-unavailable" });
    expect(restore).toHaveBeenCalledOnce();
    expect(existsSync(lock)).toBe(true);
    const scratches = readdirSync(admin).filter(name => name.startsWith("ave-seal-"));
    expect(scratches).toHaveLength(1);
    const [scratch] = scratches;
    if (scratch === undefined) throw new Error("Expected the seal scratch to remain");
    const scratchPath = join(admin, scratch);
    const backup = join(scratchPath, "previous-index");
    expect(readFileSync(backup)).toEqual(original);
    expect(execFileSync("git", ["show", ":a.txt"], {
      cwd: root, env: { ...fx.env, GIT_INDEX_FILE: backup }, encoding: "utf8",
    })).toBe("original staged blob");
    const retained = readdirSync(scratchPath);
    const published = readFileSync(index);
    renameSync(blocker, join(fx.base, "blocked-record"));

    const restarted = createStageWorkspaceProvider({ git: fx.git });
    const refused = { ok: false, code: "workspace-unavailable" };
    await restarted.sweep([handle.run.runId], new Map([[handle.run.runId, fx.repo]]));
    expect(existsSync(lock)).toBe(true);
    expect(await restarted.seal(handle.run, "s1")).toEqual(refused);
    expect(await restarted.prepare(handle.run, stageOf("s1"), 1)).toEqual(refused);
    expect(restore).toHaveBeenCalledTimes(4);
    const movedLock = join(fx.base, "held-index-lock");
    renameSync(lock, movedLock);
    try {
      expect(await restarted.prepare(handle.run, stageOf("s1"), 1)).toEqual(refused);
      expect(await restarted.seal(handle.run, "s1")).toEqual(refused);
      expect(restore).toHaveBeenCalledTimes(4);
    } finally {
      renameSync(movedLock, lock);
    }
    expect(readFileSync(index)).toEqual(published);
    expect(existsSync(lock)).toBe(true);
    expect(readFileSync(backup)).toEqual(original);
    expect(readdirSync(scratchPath)).toEqual(retained);
    expect(existsSync(join(scratchPath, "publication-intent"))).toBe(true);
    expect(warn.mock.calls.filter(([message]) => String(message).includes("Scratch retained"))).toEqual(
      Array.from({ length: 6 }, () => ["[worktree-seal] Stage index publication unresolved. Scratch retained at %s", scratch]),
    );
  } finally {
    warn.mockRestore();
    replaceSpy.mockRestore();
    if (existsSync(blocker)) renameSync(blocker, join(fx.base, "blocked-record"));
  }
});

it("pins the stage name rules when a seed is present", async () => {
  fx.userGit(fx.repo, "config", "extensions.worktreeConfig", "true");
  fx.userGit(fx.repo, "config", "core.ignorecase", "false");
  fx.userGit(fx.repo, "config", "--worktree", "core.ignorecase", "true");
  const run = vi.fn<HostGit["run"]>(withStageIgnoreCaseDisabled);
  const handle = fx.start({ git: { ...fx.git, run }, seedPatterns: () => ({ worktreeIncludeFiles: [".env"] }) });
  expect(await handle.provider.open(handle.run, fx.repo)).toMatchObject({ ok: true });
  const root = await stageRoot(handle, "s1");
  writeUnder(root, "a.txt", "output");
  await sealed(handle, "s1");
  expect(run).toHaveBeenCalledWith(root, ["add", "-A"], expect.objectContaining({
    drivers: expect.arrayContaining(["core.ignorecase=false"]),
  }));
});

const withStageIgnoreCaseDisabled: HostGit["run"] = async (cwd, args, call) => {
  const result = await fx.git.run(cwd, args, call);
  if (args[0] === "worktree" && args[1] === "add" && args.includes("--no-checkout") && result.code === 0) {
    const root = args.at(-2);
    if (root === undefined) throw new Error("Expected a stage worktree path");
    fx.userGit(root, "config", "--worktree", "core.ignorecase", "false");
  }
  return result;
};

it.each(["unchanged bytes", "changed bytes"] as const)("refuses a seed renamed just before add with %s", async bytes => {
  const privateObjects: string[] = [];
  let seed = "";
  let hashedPrivately = false;
  let stagedSeed = "";
  const run = vi.fn<HostGit["run"]>(async (cwd, args, call) => {
    if (args[0] === "add" && call?.staging !== undefined && call.objectDirectory !== undefined) {
      privateObjects.push(call.objectDirectory);
      renameSync(join(cwd, "keep.local"), join(cwd, "exposed.txt"));
      if (bytes === "changed bytes") writeFileSync(join(cwd, "exposed.txt"), "in-place edit of the same seed");
      stagedSeed = fx.userGit(cwd, "hash-object", "--", "exposed.txt");
      const result = await fx.git.run(cwd, args, call);
      hashedPrivately = result.code === 0 && existsSync(join(call.objectDirectory, stagedSeed.slice(0, 2), stagedSeed.slice(2)));
      return result;
    }
    return fx.git.run(cwd, args, call);
  });
  const handle = fx.start({ git: { ...fx.git, run }, seedPatterns: () => ({ worktreeIncludeFiles: ["keep.local"] }) });
  expect(await handle.provider.open(handle.run, fx.repo)).toMatchObject({ ok: true });
  const root = await stageRoot(handle, "s1");
  seed = fx.userGit(root, "hash-object", "--", "keep.local");
  writeUnder(root, "a.txt", "independent staged output");
  const output = fx.userGit(root, "hash-object", "--", "a.txt");
  const head = fx.userGit(root, "rev-parse", "HEAD");
  expect(await handle.provider.seal(handle.run, "s1")).toEqual({ ok: false, code: "workspace-unavailable" });
  expect(fx.userGit(root, "rev-parse", "HEAD")).toBe(head);
  expect(fx.userGit(root, "diff", "--cached", "--name-only")).toBe("");
  expect(hashedPrivately).toBe(true);
  expect(privateObjects).toHaveLength(1);
  expect(existsSync(privateObjects[0])).toBe(false);
  expect(run.mock.calls.some(([, args]) => args[0] === "index-pack")).toBe(false);
  await missingObject(seed);
  if (bytes === "changed bytes") {
    expect(stagedSeed).not.toBe(seed);
    await missingObject(stagedSeed);
  }
  await missingObject(output);
});

it("seals an ordinary output written from a seed and omits the seeded entry", async () => {
  const handle = fx.start({ seedPatterns: () => ({ worktreeIncludeFiles: ["keep.local"] }) });
  expect(await handle.provider.open(handle.run, fx.repo)).toMatchObject({ ok: true });
  const root = await stageRoot(handle, "s1");
  copyFileSync(join(root, "keep.local"), join(root, "copied.txt"));
  await sealed(handle, "s1");
  expect(fx.userGit(root, "show", "HEAD:copied.txt")).toBe("included");
  expect(fx.userGit(root, "ls-tree", "--name-only", "HEAD", "--", "keep.local")).toBe("");
});

it("seals changes under an ignored directory for paths tracked at HEAD or in the index", async () => {
  commitIgnores("*.local\n/dist/\n");
  writeUnder(fx.repo, "dist/manifest.json", '{"version":1}\n');
  fx.userGit(fx.repo, "add", "-f", "--", "dist/manifest.json");
  fx.userGit(fx.repo, "commit", "-qm", "track generated manifest");
  const handle = fx.start({ seedPatterns: () => ({ worktreeIncludeFiles: ["keep.local"] }) });
  expect(await handle.provider.open(handle.run, fx.repo)).toMatchObject({ ok: true });
  const root = await stageRoot(handle, "s1");
  writeUnder(root, "dist/manifest.json", '{"version":2}\n');
  writeUnder(root, "dist/current.json", '{"version":1}\n');
  fx.userGit(root, "add", "-f", "--", "dist/current.json");
  writeUnder(root, "dist/current.json", '{"version":2}\n');
  writeUnder(root, "dist/next.json", '{"version":2}\n');
  fx.userGit(root, "add", "-N", "-f", "--", "dist/next.json");
  await sealed(handle, "s1");
  expect(fx.userGit(root, "show", "HEAD:dist/manifest.json")).toBe('{"version":2}');
  expect(fx.userGit(root, "show", "HEAD:dist/current.json")).toBe('{"version":2}');
  expect(fx.userGit(root, "show", "HEAD:dist/next.json")).toBe('{"version":2}');
});

it.each(["owned", "foreign"] as const)("after an interrupted publication recovery handles the %s lock", async owner => {
  const locked = deferred<string>();
  const stop = deferred<void>();
  const run: HostGit["run"] = async (cwd, args, call) => {
    if (args[0] === "index-pack" && call?.worktree !== undefined) {
      const result = await fx.git.run(cwd, args, call);
      expect(result.code).toBe(0);
      locked.resolve(call.worktree.gitDir);
      await stop.promise;
      return result;
    }
    if (args[0] === "add" && call?.staging !== undefined) {
      expect(existsSync(join(call.worktree?.gitDir ?? "", "index.lock"))).toBe(false);
    }
    return fx.git.run(cwd, args, call);
  };
  const handle = fx.start({ git: { ...fx.git, run }, seedPatterns: () => ({ worktreeIncludeFiles: ["keep.local"] }) });
  expect(await handle.provider.open(handle.run, fx.repo)).toMatchObject({ ok: true });
  const root = await stageRoot(handle, "s1");
  writeUnder(root, "a.txt", "validated output");
  const oid = fx.userGit(root, "hash-object", "--", "a.txt");
  const oldIndex = readFileSync(fx.userGit(root, "rev-parse", "--path-format=absolute", "--git-path", "index"));
  const sealing = handle.provider.seal(handle.run, "s1");
  const restarted = createStageWorkspaceProvider({ git: fx.git });
  try {
    // Hold the former invocation at the crash boundary. The restarted provider sees only the on-disk state.
    const admin = await within(locked.promise, "stage index lock");
    const lock = join(admin, "index.lock");
    expect(existsSync(lock)).toBe(true);
    expect(readFileSync(join(admin, "index"))).toEqual(oldIndex);
    expect((await fx.git.run(fx.repo, ["cat-file", "-e", oid])).code).toBe(0);
    if (owner === "foreign") {
      unlinkSync(lock);
      writeFileSync(lock, "unrelated Git", { flag: "wx" });
    }
    await restarted.sweep([handle.run.runId], new Map([[handle.run.runId, fx.repo]]));
    if (owner === "foreign") {
      expect(readFileSync(lock, "utf8")).toBe("unrelated Git");
      expect(await restarted.seal(handle.run, "s1")).toEqual({ ok: false, code: "workspace-unavailable" });
      expect(readFileSync(lock, "utf8")).toBe("unrelated Git");
      unlinkSync(lock);
    } else {
      expect(existsSync(lock)).toBe(false);
    }
    expect(readFileSync(join(admin, "index"))).toEqual(oldIndex);
  } finally {
    stop.resolve();
    await expect(sealing).resolves.toEqual({ ok: false, code: "workspace-unavailable" });
  }
  expect(await restarted.seal(handle.run, "s1")).toMatchObject({ ok: true, sealCommit: expect.any(String) });
  expect(fx.userGit(root, "show", "HEAD:a.txt")).toBe("validated output");
});

function stagePublication(runId: string, readSeal: StageIndexPublication["readSeal"] = () => null): StageIndexPublication {
  return { runId, stageId: "s1", attempt: 1, readSeal };
}

it("leaves the live index untouched when writing the publication intent fails", async () => {
  const handle = fx.start();
  expect(await handle.provider.open(handle.run, fx.repo)).toMatchObject({ ok: true });
  const root = await stageRoot(handle, "s1");
  const index = fx.userGit(root, "rev-parse", "--path-format=absolute", "--git-path", "index");
  const original = readFileSync(index);
  writeUnder(root, "a.txt", "different worktree output");
  const replace = atomicFile.replaceStagedFileAsync;
  const writeIntent = vi.fn(() => { throw new Error("Cannot write stage publication intent"); });
  const interrupt = vi.spyOn(atomicFile, "replaceStagedFileAsync").mockImplementation((...args) => {
    if (basename(args[1]) === "publication-intent") return writeIntent();
    return replace(...args);
  });
  try {
    expect(await handle.provider.seal(handle.run, "s1")).toEqual({ ok: false, code: "workspace-unavailable" });
    expect(writeIntent).toHaveBeenCalledOnce();
  } finally {
    interrupt.mockRestore();
  }
  expect(readFileSync(index)).toEqual(original);
  expect(readdirSync(dirname(index)).filter(name => name === "index.lock" || name.startsWith("ave-seal-"))).toEqual([]);
  await sealed(handle, "s1");
  expect(readdirSync(dirname(index)).filter(name => name === "index.lock" || name.startsWith("ave-seal-"))).toEqual([]);
});

it("retires a journal and its backup when the saved seal matches", async () => {
  const handle = fx.start();
  expect(await handle.provider.open(handle.run, fx.repo)).toMatchObject({ ok: true });
  const root = await stageRoot(handle, "s1");
  const admin = holdDir(fx.userGit(root, "rev-parse", "--absolute-git-dir"));
  const shared = holdDir(fx.userGit(root, "rev-parse", "--path-format=absolute", "--git-path", "objects"));
  const original = admin.readFile("index");
  const expectedSeal = "a".repeat(64);
  const publication = stagePublication(handle.run.runId, () => admin.readFile("test-seal-record")?.toString() ?? null);
  const failUnlink = vi.fn(() => { throw new Error("Interrupted intent unlink"); });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const scratch = await withPrivateStageIndex(admin, shared, async () => {
    throw new Error("Unexpected Git call");
  }, async (_git, scratch) => scratch, async (_git, scratch, publishIndex) => {
    const remove = scratch.remove.bind(scratch);
    scratch.remove = async (name, id) => {
      if (name === "publication-intent") return failUnlink();
      return remove(name, id);
    };
    await publishIndex(() => admin.writeFileAtomic("test-seal-record", expectedSeal), expectedSeal);
    return scratch;
  }, publication).finally(() => warn.mockRestore());

  expect(failUnlink).toHaveBeenCalledOnce();
  expect(admin.entryId("index.lock")).toBeDefined();
  expect(scratch.readFile("previous-index")).toEqual(original);
  expect(scratch.entryId("publication-intent")).toBeDefined();
  const restarted = holdDir(admin.path);
  const warnMismatch = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    expect(await recoverPrivateStageIndexes(restarted, { ...publication, readSeal: () => "b".repeat(64) })).toBe(false);
    expect(warnMismatch).toHaveBeenCalledExactlyOnceWith(
      "[worktree-seal] Stage index publication unresolved. Scratch retained at %s", basename(scratch.path),
    );
  } finally {
    warnMismatch.mockRestore();
  }
  expect(restarted.entryId("index.lock")).toBeDefined();
  expect(scratch.readFile("previous-index")).toEqual(original);
  expect(scratch.entryId("publication-intent")).toBeDefined();
  expect(await recoverPrivateStageIndexes(restarted, publication)).toBe(true);
  expect(restarted.entryId("index.lock")).toBeUndefined();
  expect(restarted.entryId(basename(scratch.path))).toBeUndefined();
  expect(restarted.readFile("test-seal-record")?.toString()).toBe(expectedSeal);
});

it("sweeps an owned lock interrupted after backup creation and before index replacement", async () => {
  const handle = fx.start();
  expect(await handle.provider.open(handle.run, fx.repo)).toMatchObject({ ok: true });
  const root = await stageRoot(handle, "s1");
  const admin = holdDir(fx.userGit(root, "rev-parse", "--absolute-git-dir"));
  const scratch = admin.makeTemp("ave-seal-");
  const token = randomUUID();
  await scratch.writeFileAtomic(token, "");
  await scratch.writeFileAtomic("index-lock.json", JSON.stringify({ token, id: scratch.entryId(token) }));
  linkSync(join(scratch.path, token), join(admin.path, "index.lock"));
  const index = join(admin.path, "index");
  const original = readFileSync(index);
  copyFileSync(index, join(scratch.path, "previous-index"));
  expect(scratch.entryId("publication-intent")).toBeUndefined();

  const restarted = createStageWorkspaceProvider({ git: fx.git });
  await restarted.sweep([handle.run.runId], new Map([[handle.run.runId, fx.repo]]));
  expect(admin.entryId("index.lock")).toBeUndefined();
  expect(admin.entryId(basename(scratch.path))).toBeUndefined();
  expect(readFileSync(index)).toEqual(original);
});

it("seals on the first retry after scratch cleanup stops partway", async () => {
  const handle = fx.start({ seedPatterns: () => ({ worktreeIncludeFiles: ["keep.local"] }) });
  expect(await handle.provider.open(handle.run, fx.repo)).toMatchObject({ ok: true });
  const root = await stageRoot(handle, "s1");
  writeUnder(root, "a.txt", "validated output");
  const admin = holdDir(fx.userGit(root, "rev-parse", "--absolute-git-dir"));
  const scratch = admin.makeTemp("ave-seal-");
  const token = randomUUID();
  await scratch.writeFileAtomic(token, "");
  await scratch.writeFileAtomic("index-lock.json", JSON.stringify({ token, id: scratch.entryId(token) }));
  const lock = join(admin.path, "index.lock");
  linkSync(join(scratch.path, token), lock);
  const remove = admin.remove.bind(admin);
  const interrupt = vi.spyOn(admin, "remove").mockImplementation(async (name, id) => {
    if (id !== scratch.id) return remove(name, id);
    // Stop after the recursive cleanup has removed the receipt but before it removes the directory.
    unlinkSync(join(scratch.path, token));
    throw new Error("Interrupted scratch cleanup");
  });
  try {
    await expect(recoverPrivateStageIndexes(admin, stagePublication(handle.run.runId))).rejects.toThrow("Interrupted scratch cleanup");
    expect(existsSync(lock)).toBe(false);
    expect(existsSync(scratch.path)).toBe(true);
  } finally {
    interrupt.mockRestore();
  }
  await sealed(handle, "s1");
  expect(existsSync(scratch.path)).toBe(false);
  expect(fx.userGit(root, "show", "HEAD:a.txt")).toBe("validated output");
});

it("refuses publication when native Git changes the real index during private staging", async () => {
  const run = vi.fn<HostGit["run"]>(async (cwd, args, call) => {
    if (args[0] === "add" && call?.staging !== undefined) fx.userGit(cwd, "update-index", "--assume-unchanged", "b.txt");
    return fx.git.run(cwd, args, call);
  });
  const handle = fx.start({ git: { ...fx.git, run }, seedPatterns: () => ({ worktreeIncludeFiles: ["keep.local"] }) });
  expect(await handle.provider.open(handle.run, fx.repo)).toMatchObject({ ok: true });
  const root = await stageRoot(handle, "s1");
  writeUnder(root, "a.txt", "unpublished output");
  const oid = fx.userGit(root, "hash-object", "--", "a.txt");
  expect(await handle.provider.seal(handle.run, "s1")).toEqual({ ok: false, code: "workspace-unavailable" });
  expect(fx.userGit(root, "ls-files", "-v", "b.txt")).toBe("h b.txt");
  expect(run.mock.calls.some(([, args]) => args[0] === "index-pack")).toBe(false);
  await missingObject(oid);
});

it("publishes the identical commit produced by a plain add", async () => {
  const commitCalls: Parameters<HostGit["run"]>[1][] = [];
  const run: HostGit["run"] = (cwd, args, call) => {
    if (args[0] === "commit") commitCalls.push(args);
    return fx.git.run(cwd, args, call);
  };
  const handle = fx.start({ git: { ...fx.git, run }, seedPatterns: () => ({ worktreeIncludeFiles: ["keep.local"] }) });
  expect(await handle.provider.open(handle.run, fx.repo)).toMatchObject({ ok: true });
  const root = await stageRoot(handle, "s1");
  const base = fx.userGit(root, "rev-parse", "HEAD");
  writeUnder(root, "a.txt", "published change");
  writeUnder(root, "new.txt", "published addition");
  const commit = await sealed(handle, "s1");
  const control = join(fx.base, "control");
  fx.userGit(fx.repo, "worktree", "add", "--detach", control, base);
  writeUnder(control, "a.txt", "published change");
  writeUnder(control, "new.txt", "published addition");
  fx.userGit(control, "add", "-A");
  const [authorDate, committerDate] = fx.userGit(root, "show", "-s", "--format=%aI%n%cI", commit ?? "").split("\n");
  const [args] = commitCalls;
  if (args === undefined) throw new Error("Expected a seal commit");
  execFileSync("git", args, { cwd: control, env: { ...fx.env, GIT_AUTHOR_DATE: authorDate, GIT_COMMITTER_DATE: committerDate } });
  expect(fx.userGit(control, "rev-parse", "HEAD")).toBe(commit);
});

it("skips a tracked symlink destination and still links its eligible sibling", async () => {
  commitIgnores("/deps/\n/cache/\n");
  writeUnder(fx.base, "link-target", "target");
  const oid = fx.userGit(fx.repo, "hash-object", "-w", "--", join(fx.base, "link-target"));
  fx.userGit(fx.repo, "update-index", "--add", "--cacheinfo", `120000,${oid},deps`);
  fx.userGit(fx.repo, "commit", "-qm", "track the stage symlink");
  const run = vi.fn<HostGit["run"]>((cwd, args, call) => fx.git.run(cwd, args, call));
  const handle = fx.start({ git: { ...fx.git, run }, seedPatterns: () => ({ worktreeSymlinkFolders: ["deps/", "cache/"] }) });
  expect(await handle.provider.open(handle.run, fx.repo)).toMatchObject({ ok: true });
  fx.userGit(fx.repo, "rm", "--cached", "--", "deps");
  fx.userGit(fx.repo, "commit", "-qm", "remove the source symlink");
  writeUnder(fx.repo, "deps/package.txt", "ignored dependency");
  writeUnder(fx.repo, "cache/entry.txt", "ignored cache");
  const prepared = await handle.provider.prepare(handle.run, stageOf("s1"), 1);
  if (!prepared.ok) throw new Error("Expected a prepared stage");
  expect(prepared.seedFailures).toEqual([{ kind: "link", code: "materialization-failed", path: "deps" }]);
  expect(lstatSync(join(prepared.workspace.root, "cache")).isSymbolicLink()).toBe(true);
  expect(fx.userGit(prepared.workspace.root, "ls-files", "--stage", "deps")).toMatch(/^120000 /u);
  expect(run.mock.calls.filter(([, args, call]) => isStageIgnoreCheck(args, call)).map(([, , call]) => call?.stdin)).toEqual(["cache/\0"]);
});

it("rechecks independent folder candidates when the stage ignore batch refuses one", async () => {
  commitIgnores("/cache/\n/deps/\n");
  writeUnder(fx.repo, "cache/entry.txt", "ignored cache");
  writeUnder(fx.repo, "deps/package.txt", "ignored dependency");
  const run: HostGit["run"] = (cwd, args, call) => {
    if (isStageIgnoreCheck(args, call) && call?.stdin?.includes("deps/\0")) {
      return Promise.resolve({ code: 128, stdout: "", stderr: "refused fixture path" });
    }
    return fx.git.run(cwd, args, call);
  };
  const handle = fx.start({ git: { ...fx.git, run }, seedPatterns: () => ({ worktreeSymlinkFolders: ["deps/", "cache/"] }) });
  expect(await handle.provider.open(handle.run, fx.repo)).toMatchObject({ ok: true });
  const prepared = await handle.provider.prepare(handle.run, stageOf("s1"), 1);
  if (!prepared.ok) throw new Error("Expected a prepared stage");
  expect(prepared.seedFailures).toEqual([{ kind: "link", code: "materialization-failed", path: "deps" }]);
  expect(lstatSync(join(prepared.workspace.root, "cache")).isSymbolicLink()).toBe(true);
});

it.each(["unavailable", "truncated", "unexpected"] as const)("refuses to seal with an %s stage ignore response", async failure => {
  let sealing = false;
  const run: HostGit["run"] = async (cwd, args, call) => {
    if (!sealing || !isStageIgnoreCheck(args, call)) return fx.git.run(cwd, args, call);
    if (failure === "unavailable") throw new Error("Fixture ignore check failed");
    return failure === "truncated" ? { code: 0, stdout: ".env", stderr: "" } : { code: 0, stdout: "other\0", stderr: "" };
  };
  const handle = fx.start({ git: { ...fx.git, run }, seedPatterns: () => ({ worktreeIncludeFiles: [".env"] }) });
  expect(await handle.provider.open(handle.run, fx.repo)).toMatchObject({ ok: true });
  const root = await stageRoot(handle, "s1");
  expect(existsSync(join(root, ".env"))).toBe(true);
  writeUnder(root, "a.txt", "ordinary output");
  const oid = fx.userGit(root, "hash-object", "--", "a.txt");
  sealing = true;
  expect(await handle.provider.seal(handle.run, "s1")).toEqual({ ok: false, code: "workspace-unavailable" });
  await missingObject(oid);
});

it("seals the same outputs as one sensitivity check per staged name", async () => {
  const seedPatterns = () => ({ worktreeIncludeFiles: [".env", "keep.local"], worktreeSymlinkFolders: ["node_modules/"] });
  const legacy = fx.start({ seedPatterns, sensitive: path => isSensitivePath(path, "read") !== null });
  const beforeRecheck = vi.fn();
  const recheck = { seedPatterns, _beforeSensitivityRecheckForTest: beforeRecheck };
  const batched = fx.start(recheck);
  const expected = ["generated/.env.example", "generated/report.txt"];
  if (process.platform !== "win32") expected.push("generated/report-link");

  for (const handle of [legacy, batched]) {
    expect(await handle.provider.open(handle.run, fx.repo)).toMatchObject({ ok: true });
    const root = await stageRoot(handle, "s1");
    expect(lstatSync(join(root, "node_modules")).isSymbolicLink()).toBe(true);
    renameSync(join(root, "keep.local"), join(root, "renamed-seed.txt"));
    writeUnder(root, "generated/.env.example", "template");
    writeUnder(root, "generated/report.txt", "output");
    writeUnder(root, "generated/.npmrc", "fixture secret");
    writeUnder(root, "generated/.ssh/notes.txt", "fixture store");
    if (process.platform !== "win32") symlinkSync("report.txt", join(root, "generated/report-link"));
    beforeRecheck.mockClear();
    const commit = await sealed(handle, "s1");
    const published = fx.userGit(root, "diff", "--name-only", "HEAD^", commit ?? "").split("\n");
    expect(published).toEqual(expected.toSorted());
    expect(beforeRecheck).toHaveBeenCalledTimes(handle === batched ? 1 : 0);
  }
});

it.each([
  { change: "retargeted", seeded: false, split: false },
  { change: "retargeted", seeded: false, split: true },
  { change: "retargeted", seeded: true, split: false },
  { change: "replaced", seeded: false, split: false },
])("preserves the stage index when an application anchor is $change after scanning (seeded: $seeded, split: $split)", async ({ change, seeded, split }) => {
  const initial = join(fx.base, "initial-target");
  mkdirSync(initial);
  const anchor = join(aveHome(), "subscription-runtimes");
  const link = (target: string) => symlinkSync(target, anchor, "junction");
  link(initial);
  let changeAnchor: (() => void) | undefined;
  const recheck = {
    _beforeSensitivityRecheckForTest: () => changeAnchor?.(),
    ...(seeded && { seedPatterns: () => ({ worktreeIncludeFiles: ["keep.local"] }) }),
  };
  try {
    const handle = fx.start(recheck);
    expect(await handle.provider.open(handle.run, fx.repo)).toMatchObject({ ok: true });
    const root = await stageRoot(handle, "s1");
    const head = fx.userGit(root, "rev-parse", "HEAD");
    if (seeded) expect(readFileSync(join(root, "keep.local"), "utf8")).toBe("included");
    writeUnder(root, "previously-staged.txt", "existing index entry");
    fx.userGit(root, "add", "previously-staged.txt");
    writeUnder(root, "previously-staged.txt", "unstaged edit");
    const splitIndex = split ? splitStageIndex(root) : undefined;
    const index = fx.userGit(root, "rev-parse", "--path-format=absolute", "--git-path", "index");
    const before = readFileSync(index);
    writeUnder(root, "generated/output.txt", "ordinary output");
    changeAnchor = vi.fn(() => {
      if (change === "retargeted") {
        unlinkSync(anchor);
        link(join(root, "generated"));
      } else {
        renameSync(initial, join(fx.base, "previous-target"));
        mkdirSync(initial);
      }
    });
    expect(await handle.provider.seal(handle.run, "s1")).toEqual({ ok: false, code: "workspace-unavailable" });
    expect(changeAnchor).toHaveBeenCalledOnce();
    expect(fx.userGit(root, "rev-parse", "HEAD")).toBe(head);
    expect(readFileSync(join(root, "generated/output.txt"), "utf8")).toBe("ordinary output");
    expect(readFileSync(join(root, "previously-staged.txt"), "utf8")).toBe("unstaged edit");
    expect(readFileSync(index).equals(before)).toBe(true);
    splitIndex?.checkRollback();
  } finally {
    unlinkSync(anchor);
  }
});

it("scans all tracked names before preparation removes the same paths as the per-name check", async () => {
  const trackedSecrets = [".npmrc", "nested/.ssh/key"];
  for (const path of trackedSecrets) writeUnder(fx.repo, path, "tracked secret");
  fx.commitAll("track sensitive names");
  let checkout: string | undefined;
  const run: HostGit["run"] = (cwd, args, call) => {
    if (args[0] === "ls-files" && call?.worktree !== undefined) checkout = cwd;
    return fx.git.run(cwd, args, call);
  };
  const beforeRecheck = vi.fn(() => {
    if (checkout === undefined) throw new Error("The checkout was not listed");
    for (const path of trackedSecrets) expect(existsSync(join(checkout, path))).toBe(true);
  });
  const recheck = { git: { ...fx.git, run }, _beforeSensitivityRecheckForTest: beforeRecheck };
  const legacy = fx.start({ sensitive: path => isSensitivePath(path, "read") !== null });
  const batched = fx.start(recheck);
  const tracked = fx.userGit(fx.repo, "ls-files", "-z").slice(0, -1).split("\0");
  for (const handle of [legacy, batched]) {
    expect(await handle.provider.open(handle.run, fx.repo)).toMatchObject({ ok: true });
    const root = await stageRoot(handle, "s1");
    expect(tracked.filter(path => !existsSync(join(root, path)))).toEqual(trackedSecrets);
  }
  expect(beforeRecheck).toHaveBeenCalledOnce();
});

it("seals many outputs within the Git output cap", async () => {
  const names = Array.from({ length: 2000 }, (_, index) => `generated/${"deep-folder-name/".repeat(6)}output-${index}.txt`);
  const bytes = names.reduce((sum, name) => sum + Buffer.byteLength(name) + 1, 0);
  // Room for the names Git lists, but not for twice as much.
  const git = createHostGit({ env: fx.env, maxOutputBytes: Math.ceil(bytes * 1.5) });
  const run = vi.fn<HostGit["run"]>((cwd, args, call) => git.run(cwd, args, call));
  const handle = fx.start({ git: { ...git, run }, seedPatterns: () => ({ worktreeIncludeFiles: [".env"] }) });
  expect(await handle.provider.open(handle.run, fx.repo)).toMatchObject({ ok: true });
  const root = await stageRoot(handle, "s1");
  const oid = fx.userGit(root, "hash-object", "--", ".env");
  for (const name of names) writeUnder(root, name, "generated\n");
  run.mockClear();
  const commit = await sealed(handle, "s1");
  expect(fx.userGit(root, "ls-tree", "-r", "--name-only", commit ?? "", "generated").split("\n")).toHaveLength(names.length);
  const [guard, checked] = run.mock.calls.filter(([, args, call]) => isStageIgnoreCheck(args, call)).map(([, , call]) => call?.stdin);
  expect(guard).toBe(".env\0");
  expect(checked?.slice(0, -1).split("\0").sort()).toEqual(names.sort());
  await missingObject(oid);
});

it.skipIf(process.platform !== "darwin")("excludes seeds when a checkout parent has another case spelling", async ({ skip }) => {
  mkdirSync(join(fx.base, "CaseProbe"));
  if (!existsSync(join(fx.base, "caseprobe"))) skip();
  commitIgnores("/inputs/settings\n/inputs/deps/\n");
  writeUnder(fx.repo, "inputs/settings", "private input");
  writeUnder(fx.repo, "inputs/deps/library", "linked input");
  let createdParent = false;
  const run: HostGit["run"] = async (cwd, args, call) => {
    const result = await fx.git.run(cwd, args, call);
    if (!createdParent && args[0] === "ls-files" && call?.worktree !== undefined) {
      mkdirSync(join(cwd, "Inputs"));
      createdParent = true;
    }
    return result;
  };
  const handle = fx.start({
    git: { ...fx.git, run }, seedPatterns: () => ({ worktreeIncludeFiles: ["/inputs/settings"], worktreeSymlinkFolders: ["/inputs/deps/"] }),
  });
  expect(await handle.provider.open(handle.run, fx.repo)).toMatchObject({ ok: true });
  const root = await stageRoot(handle, "s1");
  expect(createdParent).toBe(true);
  expect(readFileSync(join(root, "Inputs/settings"), "utf8")).toBe("private input");
  expect(lstatSync(join(root, "Inputs/deps")).isSymbolicLink()).toBe(true);
  const status = fx.userGit(root, "status", "--porcelain=v1", "--untracked-files=all", "--ignored");
  expect(status).toContain("!! Inputs/settings");
  expect(status).toContain("?? Inputs/deps");
  const blobs = ["Inputs/settings", "Inputs/deps/library"].map(path => fx.userGit(root, "hash-object", "--", path));
  const link = await fx.git.run(fx.repo, ["hash-object", "--stdin"], { stdin: readlinkSync(join(root, "Inputs/deps")) });
  expect(link.code).toBe(0);
  blobs.push(link.stdout.trim());
  writeUnder(root, "Inputs/output[1]", "result");
  const commit = await sealed(handle, "s1");
  expect(fx.userGit(root, "show", `${commit}:Inputs/output[1]`)).toBe("result");
  expect(fx.userGit(root, "ls-tree", "-r", "--name-only", commit ?? "", "Inputs")).toBe("Inputs/output[1]");
  for (const oid of blobs) await missingObject(oid);
});

it.each([
  { title: "pre-feature entry", evidence: undefined, expected: { ok: true } },
  { title: "marker without identities", evidence: {}, expected: { ok: false, code: "seed-unreadable" } },
  { title: "marker with an invalid identity", evidence: { entries: [{ path: "input", kind: "copy", id: "invalid" }], nameRules: { ignoreCase: true, precomposeUnicode: true } }, expected: { ok: false, code: "seed-unreadable" } },
  { title: "marker without name rules", evidence: { entries: [{ path: "input", kind: "copy", id: "1:2" }] }, expected: { ok: false, code: "seed-unreadable" } },
])("seals a workspace record with $title according to its seed evidence", async ({ evidence, expected }) => {
  const handle = fx.start();
  expect(await handle.provider.open(handle.run, fx.repo)).toMatchObject({ ok: true });
  const root = await stageRoot(handle, "s1");
  const path = join(dirname(root), RUN_FILE);
  const record = JSON.parse(readFileSync(path, "utf8"));
  expect(record.stages.s1.seedEvidence).toEqual({ entries: [] });
  record.stages.s1.seedEvidence = evidence;
  writeFileSync(path, JSON.stringify(record));
  const head = fx.userGit(root, "rev-parse", "HEAD");
  // A tracked file replaced by a directory still seals the deletion and the literal child.
  renameSync(join(root, "a.txt"), join(fx.base, "previous-a"));
  writeUnder(root, "a.txt/output[1]", "stage output");
  const result = await handle.provider.seal(handle.run, "s1");
  expect(result).toMatchObject(expected);
  if (result.ok) {
    expect(fx.userGit(root, "show", `${result.sealCommit}:a.txt/output[1]`)).toBe("stage output");
  } else {
    const oid = fx.userGit(root, "hash-object", "--", "a.txt/output[1]");
    await missingObject(oid);
    expect(fx.userGit(root, "rev-parse", "HEAD")).toBe(head);
  }
});

it("filters seed identities when a passed stage is sealed on recovery", async () => {
  commitIgnores("/recovery-seed\n");
  writeUnder(fx.repo, "recovery-seed", "recovery private input");
  const root = realpathSync(fx.repo);
  const withholding = deferred<void>();
  let withheld = false;
  const h = await stageRunHarness({
    observeRunWork: true,
    wiring: store => {
      const records = boardRunState(store);
      return {
        workspace: createStageWorkspaceProvider({ git: fx.git, seedPatterns: () => ({ worktreeIncludeFiles: ["recovery-seed"] }) }),
        runs: { ...records, update: async (...args) => {
          const stored = await records.update(...args);
          if (stored.ok && !withheld && stored.run.stageRuns.some(stage => stage.stageId === "a" && stage.status === "passed")) {
            withheld = true;
            withholding.resolve();
            return { ok: false, reason: "board-unread" };
          }
          return stored;
        } },
      };
    },
  });
  vi.stubEnv("AVE_HOME", join(h.dir, "home"));
  mkdirSync(join(h.dir, "home"), { mode: 0o700 });
  await h.runThenEnd(async () => {
    const version = await h.confirm([autoStageOf("a")], { scope: { kind: "project", projectRoot: root } });
    const id = await h.addItem(version, root);
    void h.start(id, h.local(version, root));
    const [child] = await h.untilLive(1, id);
    const stage = (await h.stageRun(id, "a")).workspace?.root;
    if (!stage) throw new Error("Expected a prepared stage");
    renameSync(join(stage, "recovery-seed"), join(stage, "moved-seed"));
    const oid = fx.userGit(stage, "hash-object", "--", "moved-seed");
    writeUnder(stage, "a.txt", "recovered output\n");
    child.finish();
    await within(withholding.promise, "the withheld seal");
    expect((await h.stageRun(id, "a")).workspace?.sealCommit).toBeUndefined();
    h.makeEngine();
    await h.engine.adoptParkedTemplateRuns();
    await h.until(id, item => item.runStatus === "completed");
    const sealedStage = await h.stageRun(id, "a");
    expect(fx.userGit(root, "show", `${sealedStage.workspace?.sealCommit}:a.txt`)).toBe("recovered output");
    expect((await fx.git.run(root, ["cat-file", "-e", oid])).code).toBe(1);
  });
});

it("links only matching wholly ignored folders and removes the link without touching the original", async () => {
  writeUnder(fx.repo, "part/tracked.txt", "tracked");
  fx.commitAll("tracked child");
  writeUnder(fx.repo, ".git/info/exclude", "part/\n");
  writeUnder(fx.repo, "part/matched.local", "matched");
  const handle = fx.start({ seedPatterns: () => ({
    worktreeSymlinkFolders: ["node_modules/", "*.local", "part/"],
    worktreeIncludeFiles: ["node_modules/"],
  }) });
  expect(await handle.provider.open(handle.run, fx.repo)).toMatchObject({ ok: true });
  const root = await stageRoot(handle, "s1");
  const link = join(root, "node_modules");
  expect(lstatSync(link).isSymbolicLink()).toBe(true);
  expect(realpathSync(link)).toBe(realpathSync(join(fx.repo, "node_modules")));
  expect(existsSync(join(root, "mixed"))).toBe(false);
  expect(lstatSync(join(root, "part")).isSymbolicLink()).toBe(false);
  expect(JSON.parse(readFileSync(join(dirname(root), RUN_FILE), "utf8")).stages.s1.seedFailures).toBeUndefined();
  await handle.provider.release(handle.run, ["s1"]);
  expect(existsSync(root)).toBe(false);
  expect(readFileSync(join(fx.repo, "node_modules/lib/index.js"), "utf8")).toBe("dependency");
});

it("refuses an ignored folder containing the stage worktree", async () => {
  const { readGitNameRules, seedGitWorktree } = await import("../worktree-seed.js");
  const run = holdDir(fx.base);
  const source = holdDir(fx.repo);
  writeUnder(source.path, "child/cache.local", "cache");
  const target = source.ensure("child").make("..worktree");
  writeUnder(target.path, ".gitignore", "child/\n");
  const sourceGit = (args: readonly string[], call?: Parameters<HostGit["run"]>[2]) => fx.git.run(source.path, args, call);
  const names = await readGitNameRules(sourceGit);
  const { failures } = await seedGitWorktree(source, target, run, fx.git, sourceGit, { source: names, stage: names }, [], { worktreeSymlinkFolders: ["child/"] }, () => target.check());
  expect(failures).toEqual([{ kind: "link", code: "materialization-failed", path: "child" }]);
  expect(existsSync(join(target.path, "child"))).toBe(false);
});

it("refuses a symlinked destination parent and still copies independent files", async () => {
  writeUnder(fx.repo, "child/sub/cache.local", "cache");
  writeUnder(fx.repo, "child/settings.local", "settings");
  const outside = join(fx.base, "outside");
  mkdirSync(outside);
  let stage: string | undefined;
  const run: HostGit["run"] = async (cwd, args, call) => {
    const result = await fx.git.run(cwd, args, call);
    if (args[0] === "ls-files" && call?.worktree !== undefined && stage === undefined) {
      stage = cwd;
      symlinkSync(outside, join(stage, "child"), "junction");
    }
    return result;
  };
  const handle = fx.start({
    git: { ...fx.git, run },
    seedPatterns: () => ({ worktreeSymlinkFolders: ["child/sub/"], worktreeIncludeFiles: ["keep.local", "child/settings.local"] }),
  });
  expect(await handle.provider.open(handle.run, fx.repo)).toMatchObject({ ok: true });
  const prepared = await handle.provider.prepare(handle.run, stageOf("s1"), 1);
  expect(prepared).toMatchObject({ ok: true, seedFailures: [
    { kind: "link", code: "materialization-failed", path: "child/sub" },
    { kind: "copy", code: "materialization-failed", path: "child/settings.local" },
  ] });
  if (prepared.ok) expect(readFileSync(join(prepared.workspace.root, "keep.local"), "utf8")).toBe("included");
  expect(existsSync(join(outside, "sub"))).toBe(false);
  expect(existsSync(join(outside, "settings.local"))).toBe(false);
});

it("refuses traversal and absolute paths returned by matching and keeps valid matches", async () => {
  writeUnder(fx.base, "outside.local", "outside");
  const unsafe = `../outside.local\0${join(fx.base, "outside.local")}\0`;
  const run: HostGit["run"] = async (cwd, args, call) => {
    const result = await fx.git.run(cwd, args, call);
    return args.includes("--others") ? { ...result, stdout: result.stdout + unsafe } : result;
  };
  const handle = fx.start({
    git: { ...fx.git, run },
    seedPatterns: () => ({ worktreeIncludeFiles: ["keep.local", "../outside.local", join(fx.base, "outside.local")] }),
  });
  expect(await handle.provider.open(handle.run, fx.repo)).toMatchObject({ ok: true });
  const prepared = await handle.provider.prepare(handle.run, stageOf("s1"), 1);
  expect(prepared).toMatchObject({ ok: true, seedFailures: expect.arrayContaining([{ kind: "copy", code: "unsafe-path", path: null }]) });
  if (prepared.ok) {
    expect(readFileSync(join(prepared.workspace.root, "keep.local"), "utf8")).toBe("included");
    expect(existsSync(join(prepared.workspace.root, "outside.local"))).toBe(false);
    expect(existsSync(join(dirname(prepared.workspace.root), "outside.local"))).toBe(false);
  }
  expect(readFileSync(join(fx.base, "outside.local"), "utf8")).toBe("outside");
});

it.each(["ignore removed", "file replaced", "parent swapped"] as const)("refuses a selected copy when its %s", async (change) => {
  const file = "nested/input.local";
  const parent = join(fx.repo, "nested");
  writeUnder(fx.repo, file, "selected bytes");
  writeUnder(fx.base, "outside/input.local", "outside bytes");
  const mutate = vi.fn(() => {
    if (change === "ignore removed") {
      writeUnder(fx.repo, ".gitignore", ".env\nnode_modules/\n");
    } else if (change === "file replaced") {
      renameSync(join(fx.repo, file), join(fx.base, "original"));
      writeUnder(fx.repo, file, "replacement bytes");
    } else {
      renameSync(parent, join(fx.base, "original"));
      symlinkSync(join(fx.base, "outside"), parent, "junction");
    }
  });
  const run: HostGit["run"] = async (cwd, args, call) => {
    const recheck = args[0] === "check-ignore" && call?.isolated !== true && call?.stdin === `${file}\0`;
    if (recheck && change === "ignore removed") mutate();
    const result = await fx.git.run(cwd, args, call);
    if (recheck && change !== "ignore removed") mutate();
    return result;
  };
  const handle = fx.start({ git: { ...fx.git, run }, seedPatterns: () => ({ worktreeIncludeFiles: [file] }) });
  expect(await handle.provider.open(handle.run, fx.repo)).toMatchObject({ ok: true });
  const prepared = await handle.provider.prepare(handle.run, stageOf("s1"), 1);
  expect(mutate).toHaveBeenCalledOnce();
  expect(prepared).toMatchObject({ ok: true, seedFailures: [{
    kind: "copy", path: file, code: change === "ignore removed" ? "ignore-changed" : "materialization-failed",
  }] });
  if (!prepared.ok) throw new Error("Expected a prepared stage");
  expect(existsSync(join(prepared.workspace.root, file))).toBe(false);
  expect(readFileSync(join(fx.base, "outside/input.local"), "utf8")).toBe("outside bytes");
});

it("refuses to link a selected folder after its parent is replaced", async () => {
  writeUnder(fx.repo, "child/sub/input.local", "selected bytes");
  writeUnder(fx.base, "outside/sub/input.local", "outside bytes");
  let selected = false;
  const swap = vi.fn(() => {
    renameSync(join(fx.repo, "child"), join(fx.base, "original"));
    symlinkSync(join(fx.base, "outside"), join(fx.repo, "child"), "junction");
  });
  const run: HostGit["run"] = async (cwd, args, call) => {
    const result = await fx.git.run(cwd, args, call);
    if (args.includes("--cached") && call?.paths?.includes("child/sub/")) selected = true;
    if (selected && args[0] === "check-ignore" && call?.isolated !== true && call?.stdin === "child/sub/\0") swap();
    return result;
  };
  const handle = fx.start({ git: { ...fx.git, run }, seedPatterns: () => ({ worktreeSymlinkFolders: ["child/sub/"] }) });
  expect(await handle.provider.open(handle.run, fx.repo)).toMatchObject({ ok: true });
  const prepared = await handle.provider.prepare(handle.run, stageOf("s1"), 1);
  expect(swap).toHaveBeenCalledOnce();
  expect(prepared).toMatchObject({ ok: true, seedFailures: [{ kind: "link", code: "materialization-failed", path: "child/sub" }] });
  if (!prepared.ok) throw new Error("Expected a prepared stage");
  expect(existsSync(join(prepared.workspace.root, "child/sub"))).toBe(false);
});

it("retains seed failures across stages and retries after the run completes", async () => {
  const root = realpathSync(fx.repo);
  const source = join(fx.base, "outside.local");
  writeUnder(fx.base, "outside.local", "outside");
  symlinkSync(source, join(root, "failed.local"), "file");
  symlinkSync(source, join(root, "second.local"), "file");
  symlinkSync(source, join(root, "retry.local"), "file");
  const refusedPaths = ["failed.local", "second.local", "retry.local"];
  let preparedStages = 0;
  const workspace = createStageWorkspaceProvider({
    git: fx.git,
    seedPatterns: () => ({ worktreeIncludeFiles: [refusedPaths[preparedStages++], "keep.local"] }),
  });
  const h = await stageRunHarness({ observeRunWork: true, wiring: () => ({ workspace }) });
  vi.stubEnv("AVE_HOME", join(h.dir, "home"));
  mkdirSync(join(h.dir, "home"), { mode: 0o700 });
  await h.runThenEnd(async () => {
    const version = await h.confirm([autoStageOf("a"), autoStageOf("b")], { scope: { kind: "project", projectRoot: root } });
    const id = await h.addItem(version, root);
    const started = h.start(id, h.local(version, root));
    const children = await h.untilLive(2, id);
    const notices = h.events.filter(event => event.itemId === id && event.reasonCode === "workspace-seed-warning");
    expect(notices).toHaveLength(2);
    expect(notices.flatMap(event => event.seedFailures?.map(({ path }) => path) ?? []).sort()).toEqual(["failed.local", "second.local"]);
    for (const { stageId, seedFailures } of notices) {
      const stage = await h.stageRun(id, stageId ?? "");
      const target = stage.workspace?.root;
      if (!target || !stageId) throw new Error("Expected a prepared stage");
      expect(JSON.parse(readFileSync(join(dirname(target), RUN_FILE), "utf8")).stages[stageId].seedFailures).toEqual(seedFailures);
      expect(readFileSync(join(target, "keep.local"), "utf8")).toBe("included");
      expect(existsSync(join(target, "failed.local"))).toBe(false);
      expect(existsSync(join(target, "second.local"))).toBe(false);
    }
    children[0].finish({ ok: false, error: "retry fixture" });
    children[1].finish();
    await started;
    await h.drainRunWork();
    const paused = await h.item(id);
    const failed = paused.stageRuns.find(stage => stage.status === "failed");
    if (!paused.record || !failed) throw new Error("Expected a failed first attempt");
    expect(await h.engine.retryStage(id, { runId: paused.record.runId, stageId: failed.stageId, attempt: 1 })).toEqual({ ok: true });
    (await h.untilLive(1, id))[0].finish();
    await h.drainRunWork();
    const saved = await h.item(id);
    expect(saved.record?.settled).toMatchObject({ status: "completed" });
    h.makeEngine();
    const [item] = await h.engine.projectTemplateRuns([saved], { runId: paused.record.runId });
    expect(item.workflowRun?.stages).toHaveLength(2);
    for (const { stageId, seedFailures } of notices) {
      expect(item.workflowRun?.stages.find(stage => stage.stageId === stageId)).toMatchObject({
        status: "passed", seedAttempts: [
          { attempt: 1, failures: seedFailures },
          ...(stageId === failed.stageId ? [{
            attempt: 2, failures: [{ code: "materialization-failed", kind: "copy", path: "retry.local" }],
          }] : []),
        ],
      });
    }
  });
});

it("keeps policy removals out of scan warnings", async () => {
  const pointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${"a".repeat(64)}\nsize 42\n`;
  writeUnder(fx.repo, ".gitattributes", "*.pem filter=lfs\n*.bin filter=lfs\n");
  writeUnder(fx.repo, "a.pem", "fixture\n");
  writeUnder(fx.repo, "z.bin", pointer);
  fx.commitAll("track LFS candidates");
  const handle = fx.start();
  expect(await handle.provider.open(handle.run, fx.repo)).toMatchObject({ ok: true });
  const prepared = await handle.provider.prepare(handle.run, stageOf("s1"), 1);
  if (!prepared.ok) throw new Error("Expected a stage worktree");
  expect(existsSync(join(prepared.workspace.root, "a.pem"))).toBe(false);
  expect(prepared.workspace.gitLfsPointerFiles).toBe(true);
  expect(prepared.workspace.gitLfsScanWarning).toBeUndefined();
  const reopened = await handle.provider.prepare(handle.run, stageOf("s1"), 2);
  expect(reopened).toMatchObject({ ok: true, workspace: { gitLfsPointerFiles: true } });
  if (!reopened.ok) throw new Error("Expected a reopened stage worktree");
  expect(reopened.workspace.gitLfsScanWarning).toBeUndefined();
});

it("warns when a granted LFS candidate disappears after checkout", async () => {
  const withdraw = allowKeyMaterialInspection(path => basename(path) === "a.pem");
  try {
    writeUnder(fx.repo, ".gitattributes", "a.pem filter=lfs\n");
    writeUnder(fx.repo, "a.pem", "fixture\n");
    fx.commitAll("track a granted LFS candidate");
    const git: HostGit = {
      ...fx.git,
      run: async (cwd, args, options) => {
        const result = await fx.git.run(cwd, args, options);
        if (args[0] === "check-attr" && options?.committedAttributes !== undefined && result.code === 0) {
          unlinkSync(join(cwd, "a.pem"));
        }
        return result;
      },
    };
    const handle = fx.start({ git });
    expect(await handle.provider.open(handle.run, fx.repo)).toMatchObject({ ok: true });
    expect(await handle.provider.prepare(handle.run, stageOf("s1"), 1)).toMatchObject({
      ok: true, workspace: { gitLfsScanWarning: GIT_LFS_SCAN_WARNING },
    });
  } finally {
    withdraw();
  }
});
