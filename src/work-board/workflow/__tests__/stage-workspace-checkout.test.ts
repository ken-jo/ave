import { mkdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { withSourceHostResources } from "../../../__tests__/support/source-host-resources.js";
import { createStageWorkspaceProvider } from "../stage-workspaces.js";
import { RUN_FILE } from "../workspace-layout.js";
import { stageOf, writeUnder } from "./stage-fixtures.js";
import { gitFixture, type GitFixture } from "./stage-git-fixture.js";
import { stageRunHarness } from "./stage-run-harness.js";

withSourceHostResources();
afterEach(() => vi.unstubAllEnvs());

async function withGitRun(
  body: (fixture: GitFixture, harness: Awaited<ReturnType<typeof stageRunHarness>>, projectRoot: string) => Promise<void>,
  configureGit: (git: GitFixture["git"]) => GitFixture["git"] = git => git,
): Promise<void> {
  const fixture = gitFixture();
  try {
    const provider = createStageWorkspaceProvider({ git: configureGit(fixture.git) });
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
