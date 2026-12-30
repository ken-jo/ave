import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, readFileSync, readdirSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { withSourceHostResources } from "../../../__tests__/support/source-host-resources.js";
import { createStageWorkspaceProvider } from "../stage-workspaces.js";
import { stageOf, writeUnder } from "./stage-fixtures.js";
import { gitFixture, stageRoot } from "./stage-git-fixture.js";

withSourceHostResources();

it.each([
  { boundary: "before the index rename", stop: "before-rename", absent: false, unexpected: false },
  { boundary: "after the verified restore", stop: "after-restore", absent: false, unexpected: false },
  { boundary: "before the index rename with no original index", stop: "before-rename", absent: true, unexpected: false },
  { boundary: "after the verified removal of an originally absent index", stop: "after-restore", absent: true, unexpected: false },
  { boundary: "after the index rename and before the seal record", stop: "before-record", absent: false, unexpected: false },
  { boundary: "before the index rename with an unrelated index now live", stop: "before-rename", absent: false, unexpected: true },
])("recovers or retains the journal after a process exits $boundary", async ({ stop, absent, unexpected }) => {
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
  if (absent) unlinkSync(index);

  const node = process.env.AVE_TEST_NODE_EXEC_PATH ?? process.execPath;
  const child = spawnSync(node, ["--import", "tsx", "--input-type=module", "-e", `
    import { readFileSync, writeFileSync } from "node:fs";
    import { join } from "node:path";
    import { holdDir } from "./src/work-board/workflow/owned-fs.ts";
    import { withPrivateStageIndex } from "./src/work-board/workflow/worktree-seal.ts";
    const [admin, objects, replacement, runId, stop] = process.argv.slice(1);
    const directory = holdDir(admin);
    const replacementBytes = readFileSync(replacement);
    let publishedIndexWasLive = false;
    const replaceFileFrom = directory.replaceFileFrom.bind(directory);
    directory.replaceFileFrom = (...args) => {
      if (stop === "before-rename") process.exit(42);
      return replaceFileFrom(...args);
    };
    await withPrivateStageIndex(directory, holdDir(objects), async () => {
      throw new Error("Unexpected Git call");
    }, async (_git, scratch) => {
      writeFileSync(join(scratch.path, "index"), replacementBytes);
      const remove = scratch.remove.bind(scratch);
      scratch.remove = (name, id) => {
        if (stop === "after-restore" && name === "publication-intent") {
          if (!publishedIndexWasLive) throw new Error("The replacement index was never live");
          process.exit(42);
        }
        return remove(name, id);
      };
    }, async (_git, _staged, publishIndex) => {
      await publishIndex(() => {
        if (stop === "before-record") process.exit(42);
        publishedIndexWasLive = readFileSync(join(admin, "index")).equals(replacementBytes);
        throw new Error("The seal record could not be written");
      }, "a".repeat(64));
    }, { runId, stageId: "s1", attempt: 1, readSeal: () => null });
  `, admin, objects, replacement, handle.run.runId, stop], {
    encoding: "utf8", env: { ...process.env, TSX_DISABLE_CACHE: "1" }, windowsHide: true,
  });
  expect(child.status, child.stderr).toBe(42);
  const scratches = readdirSync(admin).filter(name => name.startsWith("ave-seal-"));
  expect(scratches).toHaveLength(1);
  const [scratchName] = scratches;
  if (scratchName === undefined) throw new Error("Expected the seal scratch to remain");
  const scratch = join(admin, scratchName);
  const intent = readFileSync(join(scratch, "publication-intent"));
  expect(existsSync(join(admin, "index.lock"))).toBe(true);
  expect(existsSync(join(scratch, "previous-index"))).toBe(!absent);
  if (stop === "before-record") {
    expect(fx.userGit(root, "show", ":a.txt")).toBe("unpublished output");
  } else if (absent) {
    expect(existsSync(index)).toBe(false);
  } else {
    expect(readFileSync(index)).toEqual(original);
  }

  const restarted = createStageWorkspaceProvider({ git: fx.git });
  const sweep = () => restarted.sweep([handle.run.runId], new Map([[handle.run.runId, fx.repo]]));
  if (unexpected) {
    execFileSync("git", ["read-tree", "HEAD"], { cwd: root, env: { ...fx.env, GIT_INDEX_FILE: replacement } });
    try {
      copyFileSync(replacement, index);
      expect(fx.userGit(root, "show", ":a.txt")).toBe("one");
      await sweep();
      const refused = { ok: false, code: "workspace-unavailable" };
      expect(await restarted.prepare(handle.run, stageOf("s1"), 1)).toEqual(refused);
      expect(await restarted.seal(handle.run, "s1")).toEqual(refused);
      expect(existsSync(join(admin, "index.lock"))).toBe(true);
      expect(readFileSync(index)).toEqual(readFileSync(replacement));
      expect(readFileSync(join(scratch, "publication-intent"))).toEqual(intent);
      expect(readFileSync(join(scratch, "previous-index"))).toEqual(original);
    } finally {
      copyFileSync(join(scratch, "previous-index"), index);
    }
  } else {
    await sweep();
    expect(existsSync(join(admin, "index.lock"))).toBe(false);
    expect(existsSync(scratch)).toBe(false);
    if (absent) {
      expect(existsSync(index)).toBe(false);
    } else {
      expect(readFileSync(index)).toEqual(original);
      expect(fx.userGit(root, "show", ":a.txt")).toBe("original staged blob");
    }
    expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("unpublished output");
    expect(await restarted.prepare(handle.run, stageOf("s1"), 1)).toMatchObject({ ok: true });
    expect(await restarted.seal(handle.run, "s1")).toMatchObject({ ok: true });
    fx.userGit(root, "add", "--", "a.txt");
  }
  expect(JSON.parse(intent.toString("utf8"))).toMatchObject({
    beforeDigest: absent ? "absent" : createHash("sha256").update(original).digest("hex"),
  });
});
