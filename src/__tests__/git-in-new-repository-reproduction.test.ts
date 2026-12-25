/**
 * Reproduction, not a specification: in Allow mode, git commands in a repository that the same command creates bring up a
 * permission card, while the same kind of command in a repository that exists brings up none.
 *
 * It needs two things together: the working folder is itself a repository, and `cd` into the new folder is not tied to the
 * next command by `&&` or `set -e`. The check then also follows the case where `cd` fails. Git would run in the working
 * folder there, so the new repository's exception does not apply to it.
 *
 * `it.fails` marks the cases that ask today. When one of them stops asking, its test turns red: move its row to
 * ASKS_NOBODY. If asking turns out to be the intended answer, delete the row.
 *
 * It holds for macOS and Linux. Windows also asks for most rows of ASKS_NOBODY, for a reason this file does not cover.
 */
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PermissionManager } from "../permissions/permission-manager.js";
import { cleanupTmpDir } from "./support/tmp-dir-teardown.js";

type Folder = "a repository" | "a repository that holds the repository app" | "no repository";
type Row = readonly [command: string, folder: Folder];

const FOLDERS: Record<Folder, readonly string[]> = {
  "a repository": [".git"],
  "a repository that holds the repository app": [".git", "app/.git"],
  "no repository": [],
};

const ASKS_NOBODY: readonly Row[] = [
  // A repository that exists.
  ["cd app\ngit add .\ngit commit -m x", "a repository that holds the repository app"],
  ["cd app; git checkout -b dev", "a repository that holds the repository app"],
  // A new one, with `cd` tied to what follows or not needed.
  ["mkdir -p app && cd app && git init && git add . && git commit -m x", "a repository"],
  ["set -e\nmkdir -p app\ncd app\ngit init", "a repository"],
  ["git init app && cd app && git remote add origin https://example.test/a.git", "a repository"],
  ["git init app; git -C app remote add origin https://example.test/a.git", "a repository"],
  // A new one where the working folder is no repository.
  ["mkdir -p app\ncd app\ngit init\ngit add .\ngit commit -m x", "no repository"],
  ["git init app\ncd app\ngit remote add origin https://example.test/a.git", "no repository"],
];

const ASKS_TODAY: readonly Row[] = [
  ["mkdir -p app\ncd app\ngit init\ngit add .\ngit commit -m x", "a repository"],
  ["mkdir -p app && cd app\ngit init", "a repository"],
  ["mkdir app || exit 1; cd app || exit 1; git init", "a repository"],
  ["git init app\ncd app\ngit remote add origin https://example.test/a.git", "a repository"],
  ["git init app; cd app; git branch -M main", "a repository"],
];

const folders: string[] = [];
afterEach(async () => { await Promise.all(folders.splice(0).map((folder) => cleanupTmpDir(folder))); });

function decide(command: string, folder: Folder) {
  const cwd = realpathSync.native(mkdtempSync(join(tmpdir(), "ave-git-in-new-repository-")));
  folders.push(cwd);
  for (const path of FOLDERS[folder]) mkdirSync(join(cwd, path), { recursive: true });
  const manager = new PermissionManager(join(cwd, "permissions.json"));
  manager.setMode("allow");
  return manager.checkDetailed("bash", "builtin", "shell", null, {
    ruleSubject: { kind: "shell", dialect: "bash", command, cwd }, sessionId: "git-in-new-repository", shellExecution: { runsSandboxed: false },
  });
}

describe.skipIf(process.platform === "win32")("reproduction: git in a repository that the same command creates", () => {
  it.each(ASKS_NOBODY)("%j in %s asks nobody", (command, folder) => {
    expect(decide(command, folder).decision).toBe("allow");
  });

  it.fails.each(ASKS_TODAY)("%j in %s would ask nobody (it asks today)", (command, folder) => {
    expect(decide(command, folder).decision).toBe("allow");
  });
});
