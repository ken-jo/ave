import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { withSourceHostResources } from "../../../__tests__/support/source-host-resources.js";
import type { HostGit } from "../host-git.js";
import { createStageWorkspaceProvider } from "../stage-workspaces.js";
import { holdDir } from "../owned-fs.js";
import { RUN_FILE } from "../workspace-layout.js";
import { stageOf, writeUnder } from "./stage-fixtures.js";
import { type GitFixture, seedGitFixtures, stageRoot } from "./stage-git-fixture.js";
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
  expect(JSON.parse(readFileSync(join(dirname(root), RUN_FILE), "utf8")).stages.s1.warnings).toBeUndefined();
  await handle.provider.release(handle.run, ["s1"]);
  expect(existsSync(root)).toBe(false);
  expect(readFileSync(join(fx.repo, "node_modules/lib/index.js"), "utf8")).toBe("dependency");
});

it("refuses an ignored folder containing the stage worktree", async () => {
  const { seedGitWorktree } = await import("../worktree-seed.js");
  const run = holdDir(fx.base);
  const source = holdDir(fx.repo);
  writeUnder(source.path, "child/cache.local", "cache");
  const target = source.ensure("child").make("..worktree");
  const warnings = await seedGitWorktree(source, target, run, fx.git, [], { worktreeSymlinkFolders: ["child/"] }, () => target.check());
  expect(warnings).toEqual([expect.stringContaining('link "child"')]);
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
  expect(prepared).toMatchObject({ ok: true, warnings: [
    expect.stringContaining('link "child/sub"'), expect.stringContaining('copy "child/settings.local"'),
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
  expect(prepared).toMatchObject({ ok: true, warnings: expect.arrayContaining([expect.stringContaining("unsafe path")]) });
  if (prepared.ok) {
    expect(readFileSync(join(prepared.workspace.root, "keep.local"), "utf8")).toBe("included");
    expect(existsSync(join(prepared.workspace.root, "outside.local"))).toBe(false);
    expect(existsSync(join(dirname(prepared.workspace.root), "outside.local"))).toBe(false);
  }
  expect(readFileSync(join(fx.base, "outside.local"), "utf8")).toBe("outside");
});

it("records a failed copy and surfaces its name on a run that starts", async () => {
  const root = realpathSync(fx.repo);
  const source = join(fx.base, "outside.local");
  writeUnder(fx.base, "outside.local", "outside");
  symlinkSync(source, join(root, "failed.local"), "file");
  const workspace = createStageWorkspaceProvider({
    git: fx.git,
    seedPatterns: () => ({ worktreeIncludeFiles: ["failed.local", "keep.local"] }),
  });
  const h = await stageRunHarness({ wiring: () => ({ workspace }) });
  vi.stubEnv("AVE_HOME", join(h.dir, "home"));
  mkdirSync(join(h.dir, "home"), { mode: 0o700 });
  await h.runThenEnd(async () => {
    const version = await h.confirm([stageOf("a")], { scope: { kind: "project", projectRoot: root } });
    const id = await h.addItem(version, root);
    const started = h.start(id, h.local(version, root));
    const [child] = await h.untilLive(1, id);
    const warning = expect.stringContaining('copy "failed.local"');
    expect(h.events).toEqual(expect.arrayContaining([
      expect.objectContaining({ itemId: id, reasonCode: "workspace-seed-warning", message: warning }),
    ]));
    const stage = await h.stageRun(id, "a");
    const target = stage?.workspace?.root;
    if (!target) throw new Error("Expected a prepared stage");
    expect(JSON.parse(readFileSync(join(dirname(target), RUN_FILE), "utf8")).stages.a.warnings).toEqual([warning]);
    expect(readFileSync(join(target, "keep.local"), "utf8")).toBe("included");
    expect(existsSync(join(target, "failed.local"))).toBe(false);
    child.finish();
    await started;
  });
});
