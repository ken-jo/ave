import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { configureHostResources } from "../../main/host-resources.js";
import { findPowerShellAstPathViolation, type PowerShellAstSummary } from "../shell-tools.js";
import { findShellPathPolicyViolation, isGitSshRepository, isNetworkUrlOperand } from "../shell-path-policy.js";

const REMOTE = "git@example.invalid:me/repo.git";

describe("network operands", () => {
  let root = "";
  beforeAll(() => {
    if (process.platform === "win32") configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
    root = realpathSync(mkdtempSync(join(tmpdir(), "shell-network-")));
  });
  afterAll(() => cleanupTmpDir(root));

  const bash = (command: string) => findShellPathPolicyViolation(command, root, root, [], true)?.kind ?? null;
  const powershell = (command: string) => {
    const [name = "", ...words] = command.split(" ");
    const literals = [name, ...words].map((word) => ({ kind: "literal" as const, text: word, value: word }));
    const summary: PowerShellAstSummary = { errors: [], unsupported: [], members: [], redirections: [], commands: [{ name, text: name, arguments: literals }] };
    return findPowerShellAstPathViolation(summary, root, root, [], true)?.kind ?? null;
  };

  const passing = [
    "git clone https://example.invalid/me/repo.git", "git clone ssh://git@example.invalid:22/me/repo.git", "git clone git://example.invalid/me/repo.git",
    "git clone --depth 1 https://example.invalid/me/repo.git sub", "git -C sub fetch https://example.invalid/me/repo.git",
    "git fetch https://example.invalid/me/repo.git main", "git push https://example.invalid/me/repo.git main",
    "git ls-remote --heads https://example.invalid/me/repo.git", "git submodule add https://example.invalid/me/repo.git",
    "git remote add origin https://example.invalid/me/repo.git", "git remote set-url origin https://example.invalid/me/repo.git",
    `git clone ${REMOTE}`, `git clone --depth 1 ${REMOTE} sub`, `git -C sub fetch ${REMOTE}`, `git fetch --prune ${REMOTE}`, `git pull --rebase ${REMOTE} main`,
    `git push -u ${REMOTE} main`, `git push --force ${REMOTE} main`, `git ls-remote --heads ${REMOTE}`, `git remote add origin ${REMOTE}`, `git remote add -f origin ${REMOTE}`,
    `git remote set-url origin ${REMOTE}`, `git remote set-url --push origin ${REMOTE}`,
    "npm install https://example.invalid/a.tgz", "npm install git+https://example.invalid/me/repo.git", "npm install git+ssh://git@example.invalid/me/repo.git",
    "npm install --registry https://example.invalid/", "pip install git+https://example.invalid/me/repo.git", "pip install --index-url https://example.invalid/simple a",
    "gh repo clone https://example.invalid/me/repo.git",
  ];
  it.each(passing)("lets git bash run %s", (command) => expect(bash(command)).toBeNull());
  it.each(passing)("lets PowerShell run %s", (command) => expect(powershell(command)).toBeNull());

  it.each([
    "cd sub && git clone https://example.invalid/me/repo.git", "bash -c 'git clone https://example.invalid/me/repo.git'",
    `GIT_TERMINAL_PROMPT=0 git fetch "${REMOTE}"`,
  ])("lets git bash run %s", (command) => expect(bash(command)).toBeNull());

  // Elsewhere a folder may really be named "https:", and these stay inside the project.
  describe.runIf(process.platform === "win32")("that stay paths on Windows", () => {
    const refused = [
      "git clone ext::sh", "git clone file:///C:/x", "git clone file::x", "git clone https:/example.invalid/x", "git clone x:https", "git clone C:relative",
      "git clone https://-oProxyCommand=x/me", "git clone ssh://git@-oProxyCommand=x/me",
      "git clone https://example.invalid/../../../.ssh", "git clone https://example.invalid/a./b", "git clone https://example.invalid/nul", "git clone git@example.invalid:me/nul",
      "git clone example.invalid:me/repo.git", "git clone git@example.invalid::me", "git clone -git@example.invalid:me", "git clone git@-example.invalid:me",
      `git clone sub ${REMOTE}`, `git add ${REMOTE}`, `git remote add ${REMOTE} sub`, `git fetch origin ${REMOTE}`, `git clone --unknown ${REMOTE}`,
      `git clone --reference ${REMOTE} sub`, `scp a.txt ${REMOTE}`, `node ${REMOTE}`,
    ];
    it.each(refused)("git bash refuses %s", (command) => expect(bash(command)).not.toBeNull());
    it.each(refused)("PowerShell refuses %s", (command) => expect(powershell(command)).not.toBeNull());

    it.each([
      "cat https://example.invalid/a", "ls https://example.invalid/a", "head https://example.invalid/a", "rm https://example.invalid/a", "mkdir https://example.invalid/a", "touch https://example.invalid/a",
      "rmdir https://example.invalid/a", "tee https://example.invalid/a", "cp a https://example.invalid/a", "cp https://example.invalid/a b", "mv a https://example.invalid/a", "mv https://example.invalid/a b",
      "ln -s a https://example.invalid/a", "sed -i s/a/b/ https://example.invalid/a", "chmod +x https://example.invalid/a", "truncate -s 0 https://example.invalid/a", "dd if=a of=https://example.invalid/a",
      "echo a > https://example.invalid/a", "git diff --output https://example.invalid/a", "sort -o https://example.invalid/a b", "tar -xf https://example.invalid/a.tar",
      "gcc -o https://example.invalid/a b.c", "unzip https://example.invalid/a.zip", "install https://example.invalid/a b", "install a https://example.invalid/a", "rsync https://example.invalid/a b",
    ])("git bash refuses %s, where a file is meant", (command) => expect(bash(command)).not.toBeNull());
  });

  const quoted = (word: string) => bash(`git clone '${word}'`);
  it.each([
    "https://example.invalid/a..b/repo.git", "https://example.invalid/..a/repo.git", "https://example.invalid/%2e%2e/%2e%2e/repo.git", "ssh://git@example.invalid/a..b", "git@example.invalid:me/a..b",
  ])("reads %s, which has no parent segment, as an address", (word) => {
    expect([quoted(word), powershell(`git clone ${word}`), isNetworkUrlOperand(word) || isGitSshRepository(["git", "clone", word], 2)]).toEqual([null, null, true]);
  });

  const parents = [
    "https://example.invalid/../../../x", "https://example.invalid/a/../../../../x", "https://example.invalid/..", "https://../../../x", "ssh://git@example.invalid/../../../x",
    "https://example.invalid?/../../../x", "https://example.invalid#/../../../x",
    "https://example.invalid/..\\..\\..\\x", "https://example.invalid\\a", "https://example.invalid/a\\b", "ssh://git@example.invalid/a\\..\\..\\..\\x",
    "git@example.invalid:../x", "git@example.invalid:me/../../x", "git@example.invalid:..", "git@example.invalid:..\\x", "git@example.invalid:me\\x",
  ];
  it.each(parents)("keeps %s, with a parent segment or a backslash, a path", (word) => {
    expect([isNetworkUrlOperand(word), isGitSshRepository(["git", "clone", word], 2)]).toEqual([false, false]);
  });
  it.runIf(process.platform === "win32").each(parents)("git bash refuses %s on Windows", (word) => expect(quoted(word)).not.toBeNull());

  it("still asks about a folder outside the project beside an address", () => {
    for (const run of [bash, powershell]) {
      expect(run("git clone https://example.invalid/me/repo.git ../outside")).toBe("sandbox-boundary");
      expect(run(`git clone ${REMOTE} ../outside`)).toBe("sandbox-boundary");
    }
    expect(bash("curl -o ../outside https://example.invalid/a")).toBe("sandbox-boundary");
  });

  it("reads the address by its place in git's words", () => {
    expect(isNetworkUrlOperand("HTTPS://example.invalid/a?b=c#d")).toBe(true);
    expect(isGitSshRepository(["git", "clone", undefined, REMOTE], 3)).toBe(false);
    expect(isGitSshRepository(["git.exe", "clone", REMOTE], 2)).toBe(true);
    expect(isGitSshRepository(["hub", "clone", REMOTE], 2)).toBe(false);
  });
});
