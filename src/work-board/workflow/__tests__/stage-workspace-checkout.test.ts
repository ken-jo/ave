import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { withSourceHostResources } from "../../../__tests__/support/source-host-resources.js";
import { GIT_LFS_SCAN_WARNING } from "../../../shared/workflow-template-types.js";
import { createHostGit } from "../host-git.js";
import { createStageWorkspaceProvider } from "../stage-workspaces.js";
import { RUN_FILE, stageDirName } from "../workspace-layout.js";
import { stageOf, writeUnder } from "./stage-fixtures.js";
import { gitFixture, type GitFixture } from "./stage-git-fixture.js";
import { stageRunHarness } from "./stage-run-harness.js";

withSourceHostResources();
afterEach(() => vi.unstubAllEnvs());

async function withGitRun(
  body: (fixture: GitFixture, harness: Awaited<ReturnType<typeof stageRunHarness>>, projectRoot: string) => Promise<void>,
  configureGit: (git: GitFixture["git"], fixture: GitFixture) => GitFixture["git"] = git => git,
): Promise<void> {
  const fixture = gitFixture();
  try {
    const provider = createStageWorkspaceProvider({ git: configureGit(fixture.git, fixture) });
    const harness = await stageRunHarness({ wiring: () => ({ workspace: provider }), observeRunWork: true });
    await harness.runThenEnd(async () => {
      const home = join(harness.dir, "home");
      mkdirSync(home);
      vi.stubEnv("AVE_HOME", home);
      await body(fixture, harness, realpathSync(fixture.repo));
    });
  } finally {
    await fixture.done();
  }
}

const POINTER = `version https://git-lfs.github.com/spec/v1\noid sha256:${"a".repeat(64)}\nsize 42\n`;

it("keeps LFS pointer guidance when .git is a symlink to a gitfile", async context => {
  await withGitRun(async (fixture, harness, projectRoot) => {
    writeUnder(fixture.repo, "pointer.bin", POINTER);
    writeUnder(fixture.repo, ".gitattributes", "pointer.bin filter=lfs\n");
    const head = fixture.commitAll("pointer with committed attributes");
    const marker = join(fixture.repo, ".git");
    renameSync(marker, join(fixture.base, "separate.git"));
    writeFileSync(join(fixture.base, "git-marker"), "gitdir: ../separate.git\n");
    try {
      symlinkSync("../git-marker", marker, "file");
    } catch (error) {
      if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM") context.skip();
      throw error;
    }
    expect(fixture.userGit(projectRoot, "rev-parse", "HEAD")).toBe(head);

    const version = await harness.confirm([stageOf("inspect")], { scope: { kind: "project", projectRoot } });
    const id = await harness.addItem(version, projectRoot);
    const started = harness.start(id, harness.local(version, projectRoot));
    const [child] = await harness.untilLive(1, id);
    child.finish();
    const item = await harness.untilStage(id, "inspect", "awaiting_gate");
    await started;

    const workspace = (await harness.stageRun(id, "inspect")).workspace;
    const [details] = await harness.engine.projectTemplateRuns([item], {});
    expect({
      kind: workspace?.kind,
      guidance: child.input.instructions.includes("<git_lfs_pointer_files>"),
      warning: workspace?.gitLfsScanWarning,
      detailsWarning: details?.workflowRun?.stages[0]?.gitLfsScanWarning,
    }).toEqual({ kind: "git", guidance: true, warning: undefined, detailsWarning: undefined });
  });
});

it("reads only committed attributes when selecting stage LFS candidates", async () => {
  const responses = vi.fn();
  const systemSource = vi.fn();
  await withGitRun(async (fixture, harness, projectRoot) => {
    for (const path of ["committed.bin", "global.bin", "system.bin", "info.bin", "local.bin"]) writeUnder(fixture.repo, path, POINTER);
    writeUnder(fixture.repo, ".gitattributes", "committed.bin filter=lfs\n");
    fixture.commitAll("pointer fixtures");
    const version = await harness.confirm([stageOf("inspect")], { scope: { kind: "project", projectRoot } });
    const id = await harness.addItem(version, projectRoot);
    const started = harness.start(id, harness.local(version, projectRoot));
    const [child] = await harness.untilLive(1, id);
    expect(child.input.instructions).toContain("<git_lfs_pointer_files>");
    expect(systemSource).toHaveBeenCalledExactlyOnceWith({ code: 1, stdout: "", stderr: "" });
    expect(responses).toHaveBeenCalledExactlyOnceWith({
      code: 0, stderr: "",
      stdout: [".gitattributes", "a.txt", "b.txt", "committed.bin", "global.bin", "info.bin", "local.bin", "system.bin"]
        .map(path => `${path}\0filter\0${path === "committed.bin" ? "lfs" : "unspecified"}\0`).join(""),
    });
    child.finish();
    await started;
  }, (_git, fixture) => {
    const hostile = (path: string) => `${path} filter=lfs\ncommitted.bin -filter\n*.bin invalid?\n`;
    writeUnder(fixture.repo, ".git/info/attributes", hostile("info.bin"));
    const global = join(fixture.base, "global-attributes");
    const system = join(fixture.base, "system-attributes");
    writeFileSync(global, hostile("global.bin"));
    writeFileSync(system, hostile("system.bin"));
    fixture.userGit(fixture.repo, "config", "--global", "core.attributesFile", global);
    const git = createHostGit({ env: { ...fixture.env, GIT_ATTR_SYSTEM: system } });
    return {
      ...git,
      run: async (cwd, args, options) => {
        if (args[0] === "ls-tree") writeUnder(cwd, ".gitattributes", hostile("local.bin"));
        if (args[0] === "check-attr") {
          systemSource(await git.run(cwd, ["var", "GIT_ATTR_SYSTEM"], options));
        }
        const result = await git.run(cwd, args, options);
        if (args[0] === "check-attr") responses(result);
        return result;
      },
    };
  });
});

it("starts the stage and records an unknown LFS scan for a Latin-1 filter name", async () => {
  await withGitRun(async (fixture, harness, projectRoot) => {
    writeFileSync(join(fixture.repo, ".gitattributes"), Buffer.from("latin.bin filter=café\n", "latin1"));
    writeUnder(fixture.repo, "latin.bin", POINTER);
    fixture.commitAll("non-UTF-8 attribute value");
    const version = await harness.confirm([stageOf("inspect")], { scope: { kind: "project", projectRoot } });
    const id = await harness.addItem(version, projectRoot);
    const started = harness.start(id, harness.local(version, projectRoot));
    const [child] = await harness.untilLive(1, id);
    expect(child.input.instructions).not.toContain("<git_lfs_pointer_files>");
    child.finish();
    await started;
    const workspace = (await harness.stageRun(id, "inspect")).workspace;
    expect(workspace).toHaveProperty("gitLfsScanWarning", GIT_LFS_SCAN_WARNING);
    expect(workspace).not.toHaveProperty("gitLfsPointerFiles");
    expect(await harness.engine.projectTemplateRuns([await harness.item(id)], {})).toMatchObject([{
      workflowRun: { stages: [{ gitLfsScanWarning: GIT_LFS_SCAN_WARNING }] },
    }]);
  });
});

it.each([
  { pointerPath: "z.bin", failure: "a vanished file" },
  { pointerPath: "a.bin", failure: "a replaced parent" },
])("reports the LFS pointer at $pointerPath alongside a warning for $failure", async ({ pointerPath, failure }) => {
  await withGitRun(async (fixture, harness, projectRoot) => {
    writeUnder(fixture.repo, ".gitattributes", "*.bin filter=lfs\n");
    for (const path of ["a.bin", "mid/input.bin", "z.bin"]) {
      writeUnder(fixture.repo, path, path === pointerPath ? POINTER : "fixture\n");
    }
    fixture.commitAll("track LFS candidates");
    const version = await harness.confirm([stageOf("inspect")], { scope: { kind: "project", projectRoot } });
    const id = await harness.addItem(version, projectRoot);
    const started = harness.start(id, harness.local(version, projectRoot));
    const [child] = await harness.untilLive(1, id);
    child.finish();
    await started;
    expect(child.input.instructions).toContain("<git_lfs_pointer_files>");
    expect((await harness.stageRun(id, "inspect")).workspace).toMatchObject({
      gitLfsPointerFiles: true,
      gitLfsScanWarning: GIT_LFS_SCAN_WARNING,
    });
    expect(await harness.engine.projectTemplateRuns([await harness.item(id)], {})).toMatchObject([{
      workflowRun: { stages: [{ gitLfsScanWarning: GIT_LFS_SCAN_WARNING }] },
    }]);
  }, git => ({
    ...git,
    run: async (cwd, args, options) => {
      const result = await git.run(cwd, args, options);
      if (args[0] === "check-attr" && options?.committedAttributes !== undefined && result.code === 0) {
        if (failure === "a vanished file") {
          unlinkSync(join(cwd, "mid", "input.bin"));
        } else {
          renameSync(join(cwd, "mid"), join(cwd, "saved-dir"));
          writeUnder(cwd, "mid", "fixture\n");
        }
      }
      return result;
    },
  }));
});

it("reports an unknown LFS scan without asking Git to read from an alternate object store", async () => {
  const scan = vi.fn();
  await withGitRun(async (fixture, harness, projectRoot) => {
    writeUnder(fixture.repo, ".gitattributes", "large.bin filter=lfs\n");
    writeUnder(fixture.repo, "large.bin", POINTER);
    fixture.commitAll("pointer with committed attributes");
    const version = await harness.confirm([stageOf("inspect")], { scope: { kind: "project", projectRoot } });
    const id = await harness.addItem(version, projectRoot);
    const started = harness.start(id, harness.local(version, projectRoot));
    const [child] = await harness.untilLive(1, id);
    expect(child.input.instructions).not.toContain("<git_lfs_pointer_files>");
    child.finish();
    await started;
    expect(scan).not.toHaveBeenCalled();
    expect((await harness.stageRun(id, "inspect")).workspace).toHaveProperty("gitLfsScanWarning", GIT_LFS_SCAN_WARNING);
    expect(await harness.engine.projectTemplateRuns([await harness.item(id)], {})).toMatchObject([{
      workflowRun: { stages: [{ gitLfsScanWarning: GIT_LFS_SCAN_WARNING }] },
    }]);
  }, (git, fixture) => ({
    ...git,
    run: async (cwd, args, call) => {
      if (call?.committedAttributes !== undefined) scan(args);
      const result = await git.run(cwd, args, call);
      if (args[0] === "ls-files" && basename(cwd) === stageDirName("inspect")) {
        const hash = fixture.userGit(fixture.repo, "rev-parse", "HEAD:.gitattributes");
        const objects = join(fixture.repo, ".git", "objects");
        const outside = join(fixture.base, "outside-objects");
        const prefix = hash.slice(0, 2);
        const filename = hash.slice(2);
        mkdirSync(join(outside, prefix), { recursive: true });
        renameSync(join(objects, prefix, filename), join(outside, prefix, filename));
        expect(existsSync(join(objects, prefix, filename))).toBe(false);
        writeUnder(fixture.repo, ".git/objects/info/alternates", `${outside.replaceAll("\\", "/")}\n`);
      }
      return result;
    },
  }));
});

it.each([
  { contents: "pointer", hydrated: false },
  { contents: "hydrated file", hydrated: true },
])("rescans the retained checkout with a $contents after Request changes", async ({ hydrated }) => {
  const attributes = vi.fn();
  await withGitRun(async (fixture, harness, projectRoot) => {
    writeUnder(fixture.repo, ".gitattributes", "large.bin filter=lfs\n");
    writeUnder(fixture.repo, "large.bin", POINTER);
    fixture.commitAll("pointer to hydrate");
    const version = await harness.confirm([stageOf("inspect")], { scope: { kind: "project", projectRoot } });
    const id = await harness.addItem(version, projectRoot);
    const started = harness.start(id, harness.local(version, projectRoot));
    const [first] = await harness.untilLive(1, id);
    expect(first.input.instructions).toContain("<git_lfs_pointer_files>");
    first.finish();
    await harness.untilStage(id, "inspect", "awaiting_gate");
    await started;
    const root = (await harness.stageRun(id, "inspect")).workspace?.root;
    if (!root) throw new Error("Expected a stage checkout");
    if (hydrated) writeUnder(root, "large.bin", "Hydrated contents\n");
    expect(await harness.decide(id, "inspect", "request_changes", "Inspect the file again")).toMatchObject({ ok: true });
    const [second] = await harness.untilLive(1, id);
    expect(second.input.instructions.includes("<git_lfs_pointer_files>")).toBe(!hydrated);
    second.finish();
    const item = await harness.untilStage(id, "inspect", "awaiting_gate");
    const stage = await harness.stageRun(id, "inspect");
    expect(stage).toMatchObject({ attempt: 2, workspace: { root } });
    expect(stage.workspace?.gitLfsPointerFiles).toBe(hydrated ? undefined : true);
    expect(stage.workspace).not.toHaveProperty("gitLfsScanWarning");
    expect(attributes).toHaveBeenCalledTimes(2);
    expect(attributes).toHaveBeenLastCalledWith({
      code: 0,
      stderr: "",
      stdout: [".gitattributes", "a.txt", "b.txt", "large.bin"]
        .map(path => `${path}\0filter\0${path === "large.bin" ? "lfs" : "unspecified"}\0`).join(""),
    });
    const runRoot = item.record?.runWorkspace?.runRoot;
    if (!runRoot) throw new Error("Expected a run workspace");
    const record = JSON.parse(readFileSync(join(runRoot, RUN_FILE), "utf8"));
    expect(record.stages.inspect.gitLfsPointerFiles).toBe(hydrated ? undefined : true);
  }, git => ({
    ...git,
    run: async (cwd, args, call) => {
      const result = await git.run(cwd, args, call);
      if (args[0] === "check-attr" && call?.committedAttributes !== undefined) attributes(result);
      return result;
    },
  }));
});

it("resolves retained HEAD only in the guarded object store", async () => {
  const headReads = vi.fn();
  await withGitRun(async (fixture, harness, projectRoot) => {
    const version = await harness.confirm([stageOf("inspect")], { scope: { kind: "project", projectRoot } });
    const id = await harness.addItem(version, projectRoot);
    const started = harness.start(id, harness.local(version, projectRoot));
    const [first] = await harness.untilLive(1, id);
    first.finish();
    const item = await harness.untilStage(id, "inspect", "awaiting_gate");
    await started;
    const runRoot = item.record?.runWorkspace?.runRoot;
    if (runRoot === undefined) throw new Error("Expected a run workspace");
    const { registrations } = JSON.parse(readFileSync(join(runRoot, RUN_FILE), "utf8"));
    const admin = registrations.inspect.admin;
    const outside = join(fixture.base, "outside.git");
    fixture.userGit(fixture.repo, "clone", "-q", "--bare", "--no-local", ".", outside);
    const tree = fixture.userGit(outside, "rev-parse", "HEAD^{tree}");
    const head = fixture.userGit(outside, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "commit-tree", tree, "-m", "Outside commit");
    writeFileSync(join(admin, "HEAD"), `${head}\n`);
    writeFileSync(join(admin, "commondir"), `${outside.replaceAll("\\", "/")}\n`);
    expect(() => fixture.userGit(fixture.repo, "cat-file", "-e", `${head}^{commit}`)).toThrow();
    expect(fixture.userGit(fixture.repo, `--git-dir=${admin}`, "rev-parse", "--verify", "HEAD^{commit}")).toBe(head);

    expect(await harness.decide(id, "inspect", "request_changes", "Inspect again")).toMatchObject({ ok: true });
    const [second] = await harness.untilLive(1, id);
    second.finish();
    await harness.untilStage(id, "inspect", "awaiting_gate");
    expect(headReads).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ stdout: "" }));
    expect((await harness.stageRun(id, "inspect")).workspace).toHaveProperty("gitLfsScanWarning", GIT_LFS_SCAN_WARNING);
  }, git => ({
    ...git,
    run: async (cwd, args, call) => {
      const result = await git.run(cwd, args, call);
      if (args[0] === "rev-parse" && args.includes("--end-of-options") && args.includes("HEAD^{commit}")) headReads(result);
      return result;
    },
  }));
});

it("records Git LFS pointers and warns only stages whose checkout contains one", async () => {
  await withGitRun(async (fixture, harness, projectRoot) => {
    const version = await harness.confirm([stageOf("inspect")], { scope: { kind: "project", projectRoot } });
    const launch = async (expectsPointer: boolean) => {
      const id = await harness.addItem(version, projectRoot);
      const started = harness.start(id, harness.local(version, projectRoot));
      const [child] = await harness.untilLive(1, id);
      child.finish();
      await started;
      const runRoot = (await harness.item(id)).record?.runWorkspace?.runRoot;
      if (runRoot === undefined) throw new Error("Expected a run workspace");
      const record = JSON.parse(readFileSync(join(runRoot, RUN_FILE), "utf8"));
      if (expectsPointer) {
        expect(record.stages.inspect).toHaveProperty("gitLfsPointerFiles", true);
        expect((await harness.stageRun(id, "inspect")).workspace).toHaveProperty("gitLfsPointerFiles", true);
        expect(child.input.instructions).toContain("<git_lfs_pointer_files>");
        expect(child.input.instructions).toContain("Do not edit, regenerate, or delete");
        expect(child.input.instructions).toContain("git lfs pull");
      } else {
        expect(record.stages.inspect).not.toHaveProperty("gitLfsPointerFiles");
        expect((await harness.stageRun(id, "inspect")).workspace).not.toHaveProperty("gitLfsPointerFiles");
        expect(child.input.instructions).not.toContain("<git_lfs_pointer_files>");
      }
    };

    await launch(false);
    writeUnder(fixture.repo, "assets/.gitattributes", "*.bin filter=lfs\n");
    writeUnder(fixture.repo, "assets/content.bin", "Actual file contents\n");
    writeUnder(fixture.repo, "unattributed.bin", POINTER);
    fixture.commitAll("ordinary content and an unattributed pointer");
    await launch(false);
    writeUnder(fixture.repo, "assets/large file.bin", POINTER);
    fixture.commitAll("tracked pointer");
    await launch(true);
    writeUnder(fixture.repo, "assets/large file.bin", POINTER.replace("git-lfs.github.com", "hawser.github.com"));
    fixture.commitAll("historical pointer version");
    await launch(true);
  });
});

it("keeps a failed stage worktree add on the run and never spawns the stage", async () => {
  const failedAdd = vi.fn();
  await withGitRun(async (_fixture, harness, projectRoot) => {
    const version = await harness.confirm([stageOf("inspect")], { scope: { kind: "project", projectRoot } });
    const id = await harness.addItem(version, projectRoot);
    const started = harness.start(id, harness.local(version, projectRoot));
    await harness.untilStage(id, "inspect", "failed");
    await started;
    expect(failedAdd).toHaveBeenCalledExactlyOnceWith(expect.not.objectContaining({ code: 0 }));
    expect(harness.children).toHaveLength(0);
    const item = await harness.item(id);
    expect(item.stageRuns[0]).toMatchObject({ status: "failed", failure: "error", failureReason: "reasonCodes.git-unavailable" });
    expect(await harness.engine.projectTemplateRuns([item])).toMatchObject([{ templateRunState: "awaiting_retry" }]);
  }, git => ({
    ...git,
    run: async (cwd, args, call) => {
      if (args[0] !== "worktree" || args[1] !== "add" || !args.includes("--detach")) return git.run(cwd, args, call);
      const result = await git.run(cwd, [...args.slice(0, -1), "missing-test-ref"], call);
      failedAdd(result);
      return result;
    },
  }));
});
