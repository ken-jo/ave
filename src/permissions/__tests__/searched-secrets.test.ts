import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { PermissionManager } from "../permission-manager.js";

let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "searched-secrets-")));
  for (const folder of ["src", "node_modules/a", "keys"]) mkdirSync(join(root, folder), { recursive: true });
  for (const file of ["notes.md", ".env.example", "src/a.ts", "node_modules/a/test.pem"]) writeFileSync(join(root, file), "read me\n");
});
afterEach(() => cleanupTmpDir(root));

function answer(command: string, { nobody = true }: { nobody?: boolean } = {}) {
  const manager = new PermissionManager(join(root, "..", "permissions-none.json"));
  manager.setMode("allow");
  return manager.checkDetailed("bash", "builtin", "shell", null, {
    ruleSubject: { kind: "shell", dialect: "bash", command, cwd: root }, shellExecution: { runsSandboxed: true, environmentSnapshot: {} }, headless: nobody,
  });
}

describe("a command that searches a folder (owner answers 11 and 12)", () => {
  const all = ["grep -r x .", "grep -rn x", "grep -Rn x .", "grep --recursive x .", "grep -d recurse x .", "rgrep x .", "grep -r --include='.env*' x .", "grep -r --exclude=*.md x .", "rg --hidden x .", "rg -uu x", "rg -g '.env' x", "timeout 5 grep -r x .", "bash -c 'grep -r x .'", "cat notes.md; grep -r x ."];
  const without = ["rg x .", "rg x", "rg -n x src", "grep -r x src", "grep -rn x --include='*.ts' .", "grep -r --include '*.{ts,tsx}' x .", "grep -r --exclude='.env' x .", "rg --hidden -g '*.ts' x", "rg --hidden -g '!.env' x .", "grep x notes.md", "grep -er notes.md", "ls -a .", "git status"];

  it("is refused with nobody there where it would read a secret file", () => {
    for (const command of [...all, ...without]) expect(answer(command).decision, command).toBe("allow");
    writeFileSync(join(root, ".env"), "A=1\n");
    for (const command of all) {
      expect(answer(command), command).toMatchObject({ decision: "deny", reasonCode: "no-approver", pipelineRequest: { searchesSecret: true } });
      // A person here is asked nothing new.
      expect(answer(command, { nobody: false }).decision, command).toBe("allow");
    }
    for (const command of without) expect(answer(command).decision, command).toBe("allow");
  });

  it("looks only where the command searches", () => {
    writeFileSync(join(root, "keys", "id_rsa"), "key\n");
    writeFileSync(join(root, "patterns"), "x\n");
    for (const command of ["rg x notes.md", "rg -e x notes.md", "rg -A 3 x notes.md", "grep -rn x notes.md", "git grep x notes.md", "git log | rg x", "git log | rg -i x | head", "rg --version", "rg x notes.md src", "rg x missing.md"]) {
      expect(answer(command).decision, command).toBe("allow");
    }
    // Each of these searches the whole folder: grep leaves a pipe alone, ripgrep does where its input is no pipe or it is given names.
    for (const command of [
      "rg x", "git log | grep -r x", "git log | rg x .", "git log | rg x < /dev/null", "git ls-files | xargs rg x", "git log; rg x", "rg x notes.md .", "rg notes.md", "cat notes.md; rg notes.md", "cat notes.md; rg -A 3 notes.md",
      "rg -f patterns", "grep -r -f patterns", "grep -rf patterns", "rg --ignore-file patterns x", "rg x notes.md $F", "git grep x",
    ]) expect(answer(command), command).toMatchObject({ decision: "deny", pipelineRequest: { searchesSecret: true } });
  });

  it("enters no folder that ripgrep leaves out because of a glob", () => {
    writeFileSync(join(root, ".gitignore"), "/keys/\nlocal.pem\n");
    for (const folder of ["keys", ".hidden"]) {
      mkdirSync(join(root, folder), { recursive: true });
      writeFileSync(join(root, folder, "a.pem"), "key\n");
    }
    for (const command of ["rg -g '*.pem' x", "rg -g '*.ts' x"]) expect(answer(command).decision, command).toBe("allow");
    expect(answer("rg --hidden -g '*.pem' x").decision).toBe("deny");
    expect(answer("rg -u -g '*.pem' x").decision).toBe("deny");
    // The glob goes before the ignore file for a file.
    writeFileSync(join(root, "local.pem"), "key\n");
    expect(answer("rg x").decision).toBe("allow");
    expect(answer("rg -g '*.pem' x").decision).toBe("deny");
  });

  it("knows what ripgrep leaves out by itself", () => {
    writeFileSync(join(root, "keys", "id_rsa"), "key\n");
    expect(answer("rg x .").decision).toBe("deny");
    writeFileSync(join(root, ".gitignore"), "# local\n/keys/\n*.log\n");
    expect(answer("rg x .").decision).toBe("allow");
    for (const command of ["rg -u x .", "rg --no-ignore x .", "grep -r x ."]) expect(answer(command).decision, command).toBe("deny");
    // A folder below is not the anchored one.
    mkdirSync(join(root, "src", "keys"));
    writeFileSync(join(root, "src", "keys", "id_rsa"), "key\n");
    expect(answer("rg x .").decision).toBe("deny");
  });

  it("counts a tree that is too large to look at as holding one", () => {
    for (let folder = 0; folder < 21; folder += 1) {
      mkdirSync(join(root, "src", `d${folder}`));
      for (let file = 0; file < 1000; file += 1) writeFileSync(join(root, "src", `d${folder}`, `${file}`), "");
    }
    expect(answer("grep -r x .").decision).toBe("deny");
    expect(answer("grep -r x src/d1").decision).toBe("allow");
  }, 120_000);

  it("judges a file of an earlier state by its path", () => {
    for (const command of ["git show HEAD:.env", "git show HEAD~2:src/.env", "git cat-file -p main:./.env", "git -C . show HEAD:.env"]) {
      expect(answer(command), command).toMatchObject({ decision: "deny", reasonCode: "no-approver", pipelineRequest: { secretRead: true } });
    }
    for (const command of ["git show HEAD:notes.md", "git show HEAD", "git show HEAD:.env.example"]) expect(answer(command).decision, command).toBe("allow");
  });
});
