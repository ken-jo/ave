import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { withSourceHostResources } from "../../../__tests__/support/source-host-resources.js";
import { deferred } from "../../../__tests__/support/deferred.js";
import { within } from "../../../__tests__/support/signal-wait.js";
import type { HostGit } from "../host-git.js";
import { boardRunState } from "../run-state.js";
import { createStageWorkspaceProvider } from "../stage-workspaces.js";
import { holdDir } from "../owned-fs.js";
import { RUN_FILE } from "../workspace-layout.js";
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

it("seals ordinary changes without hashing files and links ignored only in the source checkout", async () => {
  writeUnder(fx.repo, ".gitignore", "*.local\nmixed/\nchild/\n");
  fx.userGit(fx.repo, "add", ".gitignore");
  fx.userGit(fx.repo, "commit", "-qm", "track independent ignore rules");
  writeUnder(fx.repo, ".gitignore", "*.local\nmixed/\nchild/\n.env\nnode_modules/\n");
  const handle = fx.start({ seedPatterns: () => ({ worktreeIncludeFiles: [".env"], worktreeSymlinkFolders: ["node_modules/"] }) });
  expect(await handle.provider.open(handle.run, fx.repo)).toMatchObject({ ok: true });
  const root = await stageRoot(handle, "s1");
  expect(readFileSync(join(root, ".env"), "utf8")).toBe("FIXTURE_VALUE=sample\n");
  expect(lstatSync(join(root, "node_modules")).isSymbolicLink()).toBe(true);
  const blobIds = [".env", "node_modules/lib/index.js"].map(path => fx.userGit(fx.repo, "hash-object", "--", join(root, path)));
  const linkBlob = await fx.git.run(fx.repo, ["hash-object", "--stdin"], { stdin: readlinkSync(join(root, "node_modules")) });
  expect(linkBlob.code).toBe(0);
  blobIds.push(linkBlob.stdout.trim());
  writeUnder(root, "a.txt", "stage output\n");
  const commit = await sealed(handle, "s1");
  expect(commit).toBeDefined();
  expect(fx.userGit(fx.repo, "show", `${commit}:a.txt`)).toBe("stage output");
  expect(fx.userGit(fx.repo, "ls-tree", "-r", "--name-only", commit ?? "")).toBe(".gitignore\na.txt\nb.txt");
  for (const oid of blobIds) {
    expect(oid).toMatch(/^[a-f0-9]{40,64}$/u);
    expect((await fx.git.run(fx.repo, ["cat-file", "-e", oid])).code).toBe(1);
  }
  await handle.provider.release(handle.run, ["s1"]);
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
  const trackedIgnores = "/*.local\n/node_modules/\n/mixed/\n";
  writeUnder(fx.repo, ".gitignore", trackedIgnores);
  fx.userGit(fx.repo, "add", ".gitignore");
  fx.userGit(fx.repo, "commit", "-qm", "track independent ignore rules");
  writeUnder(fx.repo, seed, "seed fixture input\n");
  writeUnder(fx.repo, ".gitignore", `${trackedIgnores}/${seed}\n`);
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
  const candidates = fx.userGit(root, "ls-files", "--others", "--exclude-standard").split("\n");
  const saved = candidates.find(path => path.toLowerCase() === seed.toLowerCase());
  if (saved === undefined) throw new Error("Expected the replacement in Git's candidate list");
  if (replacement !== seed) expect(saved).not.toBe(seed);
  const oid = fx.userGit(root, "hash-object", "--", saved);
  writeUnder(root, "a.txt", "stage output\n");
  const commit = await sealed(handle, "s1");
  expect(commit).toBeDefined();
  expect.soft((await fx.git.run(fx.repo, ["cat-file", "-e", oid])).code).toBe(1);
  expect(fx.userGit(root, "ls-tree", "-r", "--name-only", commit ?? "")).toBe(".gitignore\na.txt\nb.txt");
});

it("excludes replacement output at locations the source still ignores", async () => {
  writeUnder(fx.repo, ".gitignore", "/.env\n/*.local\n/mixed/\n");
  fx.userGit(fx.repo, "add", ".gitignore");
  fx.userGit(fx.repo, "commit", "-qm", "track independent ignore rules");
  writeUnder(fx.repo, ".gitignore", "/.env\n/*.local\n/mixed/\n/node_modules/\n/inputs/settings\n");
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
  writeUnder(root, "inputs/settings", "independent output in a new directory");
  writeUnder(root, "node_modules/replacement", "input below the recorded link location");
  const oid = fx.userGit(root, "hash-object", "--", "node_modules/replacement");
  writeUnder(root, "a.txt", "ordinary output");
  const commit = await sealed(handle, "s1");
  expect(commit).toBeDefined();
  expect((await fx.git.run(fx.repo, ["cat-file", "-e", oid])).code).toBe(1);
  expect(fx.userGit(root, "ls-tree", "-r", "--name-only", commit ?? "")).toBe(".gitignore\na.txt\nb.txt");
});

it.skipIf(process.platform !== "darwin")("excludes an NFD save of an NFC seed under Git's byte spelling", async ({ skip }) => {
  const seed = "caf\u00e9.input";
  const replacement = "cafe\u0301.input";
  fx.userGit(fx.repo, "config", "core.ignorecase", "false");
  fx.userGit(fx.repo, "config", "core.precomposeUnicode", "false");
  writeUnder(fx.repo, ".gitignore", `/${seed}\n`);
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
  expect(fx.userGit(root, "ls-files", "--others", "-z").split("\0")).toContain(replacement);
  const oid = fx.userGit(root, "hash-object", "--", replacement);
  writeUnder(root, "a.txt", "ordinary output");
  const commit = await sealed(handle, "s1");
  expect(fx.userGit(root, "ls-tree", "-r", "--name-only", commit ?? "")).toBe(".gitignore\na.txt\nb.txt");
  expect((await fx.git.run(fx.repo, ["cat-file", "-e", oid])).code).toBe(1);
});

it("projects omitted output at a former link location even without a seal commit", async () => {
  const projectRoot = realpathSync(fx.repo);
  writeUnder(fx.repo, ".gitignore", "*.local\n.env\n");
  fx.userGit(fx.repo, "add", ".gitignore");
  fx.userGit(fx.repo, "commit", "-qm", "track independent ignore rules");
  writeUnder(fx.repo, ".gitignore", "*.local\n.env\n/reports/\n");
  writeUnder(fx.repo, "reports/input", "linked fixture");
  const workspace = createStageWorkspaceProvider({ git: fx.git, seedPatterns: () => ({ worktreeSymlinkFolders: ["reports/"] }) });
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
    expect(lstatSync(join(root, "reports")).isSymbolicLink()).toBe(true);
    renameSync(join(root, "reports"), join(root, "moved-link"));
    const path = "reports/deliverable.md";
    writeUnder(root, path, "independent output");
    const oid = fx.userGit(root, "hash-object", "--", path);
    child.finish();
    await started;
    await h.drainRunWork();
    const saved = await h.item(id);
    expect(saved.record?.settled?.status).toBe("completed");
    expect(saved.stageRuns[0]?.seedAttempts).toEqual([{
      attempt: 1, failures: [{ kind: "output", code: "seed-location-output-omitted", path }],
    }]);
    h.makeEngine();
    const [item] = await h.engine.projectTemplateRuns([saved], { runId: saved.record?.runId });
    expect(item.workflowRun?.stages[0]?.seedAttempts).toEqual([{
      attempt: 1, failures: [{ kind: "output", code: "seed-location-output-omitted", path }],
    }]);
    expect((await h.stageRun(id, "a")).workspace?.sealCommit).toBeUndefined();
    expect((await fx.git.run(fx.repo, ["cat-file", "-e", oid])).code).toBe(1);
  });
});

it("seals with the source exclude rules and the Git config pinned at preparation", async () => {
  const omitted = "KEPT.OUT";
  const allowed = "allowed.out";
  writeUnder(fx.repo, ".gitignore", `!/${omitted}\n!/${allowed}\n`);
  fx.userGit(fx.repo, "add", ".gitignore");
  fx.userGit(fx.repo, "commit", "-qm", "track stage ignore exceptions");
  writeUnder(fx.repo, ".gitignore", `!/${allowed}\n`);
  writeUnder(fx.repo, ".git/info/exclude", "/*.out\n");
  fx.userGit(fx.repo, "config", "core.ignorecase", "true");
  fx.userGit(fx.repo, "config", "core.precomposeUnicode", "true");
  const run = vi.fn<HostGit["run"]>((cwd, args, call) => fx.git.run(cwd, args, call));
  const handle = fx.start({ git: { ...fx.git, run } });
  expect(await handle.provider.open(handle.run, fx.repo)).toMatchObject({ ok: true });
  const root = await stageRoot(handle, "s1");
  fx.userGit(fx.repo, "config", "core.ignorecase", "false");
  fx.userGit(fx.repo, "config", "core.precomposeUnicode", "false");
  writeUnder(root, omitted, "omitted output");
  writeUnder(root, allowed, "published output");
  const oid = fx.userGit(root, "hash-object", "--", omitted);
  const result = await handle.provider.seal(handle.run, "s1");
  expect(result).toMatchObject({
    ok: true, seedFailures: [{ kind: "output", code: "seed-location-output-omitted", path: omitted }],
  });
  expect(run).toHaveBeenCalledWith(realpathSync(fx.repo),
    ["check-ignore", "--no-index", "--stdin", "-z", "--verbose", "--non-matching"],
    expect.objectContaining({ drivers: ["-c", "core.ignorecase=true", "-c", "core.precomposeUnicode=true"] }));
  expect(fx.userGit(root, "show", `HEAD:${allowed}`)).toBe("published output");
  expect((await fx.git.run(fx.repo, ["cat-file", "-e", oid])).code).toBe(1);
});

it.each(["unavailable", "truncated"] as const)("refuses to seal with an %s source ignore response", async failure => {
  const run: HostGit["run"] = async (cwd, args, call) => {
    if (args[0] !== "check-ignore" || !args.includes("--non-matching")) return fx.git.run(cwd, args, call);
    if (failure === "unavailable") throw new Error("Fixture source lookup failed");
    return { code: 1, stdout: "", stderr: "" };
  };
  const handle = fx.start({ git: { ...fx.git, run } });
  expect(await handle.provider.open(handle.run, fx.repo)).toMatchObject({ ok: true });
  const root = await stageRoot(handle, "s1");
  writeUnder(root, "a.txt", "ordinary output");
  const oid = fx.userGit(root, "hash-object", "--", "a.txt");
  expect(await handle.provider.seal(handle.run, "s1")).toEqual({ ok: false, code: "workspace-unavailable" });
  expect((await fx.git.run(fx.repo, ["cat-file", "-e", oid])).code).toBe(1);
});

it.skipIf(process.platform !== "darwin")("excludes seeds when a checkout parent has another case spelling", async ({ skip }) => {
  mkdirSync(join(fx.base, "CaseProbe"));
  if (!existsSync(join(fx.base, "caseprobe"))) skip();
  writeUnder(fx.repo, "inputs/settings", "private input");
  writeUnder(fx.repo, "inputs/deps/library", "linked input");
  writeUnder(fx.repo, ".gitignore", "/inputs/settings\n/inputs/deps/\n");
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
  const status = fx.userGit(root, "status", "--porcelain=v1", "--untracked-files=all");
  expect(status).toContain("?? Inputs/settings");
  expect(status).toContain("?? Inputs/deps");
  const blobs = ["Inputs/settings", "Inputs/deps/library"].map(path => fx.userGit(root, "hash-object", "--", path));
  const link = await fx.git.run(fx.repo, ["hash-object", "--stdin"], { stdin: readlinkSync(join(root, "Inputs/deps")) });
  expect(link.code).toBe(0);
  blobs.push(link.stdout.trim());
  writeUnder(root, "Inputs/output[1]", "result");
  const commit = await sealed(handle, "s1");
  expect(fx.userGit(root, "show", `${commit}:Inputs/output[1]`)).toBe("result");
  expect(fx.userGit(root, "ls-tree", "-r", "--name-only", commit ?? "", "Inputs")).toBe("Inputs/output[1]");
  for (const oid of blobs) expect((await fx.git.run(fx.repo, ["cat-file", "-e", oid])).code).toBe(1);
});

it.each([
  { title: "pre-feature entry", evidence: undefined, expected: { ok: true } },
  { title: "marker without identities", evidence: {}, expected: { ok: false, code: "seed-unreadable" } },
  { title: "marker with an invalid identity", evidence: { entries: [{ path: "input", kind: "copy", id: "invalid", parentId: "1:2", foldsCase: false }] }, expected: { ok: false, code: "seed-unreadable" } },
  { title: "marker with an identity but no location", evidence: { entries: [{ path: "input", kind: "copy", id: "1:2" }] }, expected: { ok: false, code: "seed-unreadable" } },
])("seals a workspace record with $title according to its seed evidence", async ({ evidence, expected }) => {
  const handle = fx.start();
  expect(await handle.provider.open(handle.run, fx.repo)).toMatchObject({ ok: true });
  const root = await stageRoot(handle, "s1");
  const path = join(dirname(root), RUN_FILE);
  const record = JSON.parse(readFileSync(path, "utf8"));
  expect(record.stages.s1.seedEvidence).toMatchObject({ entries: [], nameRules: { ignoreCase: expect.any(Boolean), precomposeUnicode: expect.any(Boolean) } });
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
    expect((await fx.git.run(fx.repo, ["cat-file", "-e", oid])).code).toBe(1);
    expect(fx.userGit(root, "rev-parse", "HEAD")).toBe(head);
  }
});

it("filters seed identities when a passed stage is sealed on recovery", async () => {
  writeUnder(fx.repo, ".gitignore", "/recovery-seed\n");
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
  const sourceGit = (args: readonly string[], call?: Parameters<HostGit["run"]>[2]) => fx.git.run(source.path, args, call);
  const { failures } = await seedGitWorktree(source, target, run, fx.git, sourceGit, await readGitNameRules(sourceGit), [], { worktreeSymlinkFolders: ["child/"] }, () => target.check());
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
    const recheck = args[0] === "check-ignore" && call?.stdin === `${file}\0`;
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
    if (selected && args[0] === "check-ignore" && call?.stdin === "child/sub/\0") swap();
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
