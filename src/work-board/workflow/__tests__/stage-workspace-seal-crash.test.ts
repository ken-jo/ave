import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { withSourceHostResources } from "../../../__tests__/support/source-host-resources.js";
import { createStageWorkspaceProvider } from "../stage-workspaces.js";
import { writeUnder } from "./stage-fixtures.js";
import { gitFixture, stageRoot } from "./stage-git-fixture.js";

withSourceHostResources();

it("restores the staged blob after a process exits between the live index rename and the seal record", async () => {
  const fx = gitFixture();
  onTestFinished(() => fx.done());
  const handle = fx.start();
  expect(await handle.provider.open(handle.run, fx.repo)).toMatchObject({ ok: true });
  const root = await stageRoot(handle, "s1");
  const index = fx.userGit(root, "rev-parse", "--path-format=absolute", "--git-path", "index");
  const admin = dirname(index);
  const objects = fx.userGit(root, "rev-parse", "--path-format=absolute", "--git-path", "objects");
  writeUnder(root, "a.txt", "original staged blob");
  fx.userGit(root, "add", "--", "a.txt");
  const original = readFileSync(index);
  const replacement = join(fx.base, "replacement-index");
  copyFileSync(index, replacement);
  writeUnder(root, "a.txt", "unpublished output");
  execFileSync("git", ["add", "--", "a.txt"], { cwd: root, env: { ...fx.env, GIT_INDEX_FILE: replacement } });

  const node = process.env.AVE_TEST_NODE_EXEC_PATH ?? process.execPath;
  const child = spawnSync(node, ["--import", "tsx", "--input-type=module", "-e", `
    import { readFileSync, writeFileSync } from "node:fs";
    import { join } from "node:path";
    import { holdDir } from "./src/work-board/workflow/owned-fs.ts";
    import { withPrivateStageIndex } from "./src/work-board/workflow/worktree-seal.ts";
    const [admin, objects, replacement, runId] = process.argv.slice(1);
    await withPrivateStageIndex(holdDir(admin), holdDir(objects), async () => {
      throw new Error("Unexpected Git call");
    }, async (_git, scratch) => {
      writeFileSync(join(scratch.path, "index"), readFileSync(replacement));
    }, async (_git, _staged, publishIndex) => {
      publishIndex(() => process.exit(42), "a".repeat(64));
    }, { runId, stageId: "s1", attempt: 1, readSeal: () => null });
  `, admin, objects, replacement, handle.run.runId], {
    encoding: "utf8", env: { ...process.env, TSX_DISABLE_CACHE: "1" }, windowsHide: true,
  });
  expect(child.status, child.stderr).toBe(42);
  expect(fx.userGit(root, "show", ":a.txt")).toBe("unpublished output");

  const restarted = createStageWorkspaceProvider({ git: fx.git });
  await restarted.sweep([handle.run.runId], new Map([[handle.run.runId, fx.repo]]));
  expect(readFileSync(index)).toEqual(original);
  expect(fx.userGit(root, "show", ":a.txt")).toBe("original staged blob");
  expect(readdirSync(admin).filter(name => name === "index.lock" || name.startsWith("ave-seal-"))).toEqual([]);
});
