import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { PermissionManager } from "../permission-manager.js";

let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "history-secrets-")));
});
afterEach(() => cleanupTmpDir(root));

function answer(command: string) {
  const manager = new PermissionManager(join(root, "..", "permissions-none.json"));
  manager.setMode("allow");
  return manager.checkDetailed("bash", "builtin", "shell", null, {
    ruleSubject: { kind: "shell", dialect: "bash", command, cwd: root }, shellExecution: { runsSandboxed: true, environmentSnapshot: {} }, headless: true,
  });
}

describe("a secret file that a command names, with nobody there", () => {
  it("is not read, also where a glob names it", () => {
    writeFileSync(join(root, ".env"), "A=1\n");
    for (const command of ["cat .env", "grep x .env", "grep -rn x .env", "rg x .env", "cat .env*", "git log; cat .env"]) {
      expect(answer(command), command).toMatchObject({ decision: "deny", reasonCode: "no-approver", pipelineRequest: { secretRead: true } });
    }
  });

  it("is judged by its path in an earlier state of the repository", () => {
    for (const command of ["git show HEAD:.env", "git show HEAD~2:src/.env", "git cat-file -p main:./.env", "git -C . show HEAD:.env"]) {
      expect(answer(command), command).toMatchObject({ decision: "deny", reasonCode: "no-approver", pipelineRequest: { secretRead: true } });
    }
    for (const command of ["git show HEAD:notes.md", "git show HEAD", "git show HEAD:.env.example"]) expect(answer(command).decision, command).toBe("allow");
  });
});
