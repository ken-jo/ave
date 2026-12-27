import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { configureHostResources } from "../../main/host-resources.js";
import { inspectShellPermissionPaths } from "../../permissions/rules/literal-shell-inspection.js";
import { findPowerShellAstPathViolation, type PowerShellAstSummary } from "../shell-tools.js";
import { findShellPathPolicyViolation, isGitSshRepository, isNetworkUrlOperand, isNonPathColonOperand } from "../shell-path-policy.js";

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

describe("git and docker colon operands", () => {
  let root = "";
  beforeAll(() => {
    if (process.platform === "win32") configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
    root = realpathSync(mkdtempSync(join(tmpdir(), "shell-colon-operands-")));
  });
  afterAll(() => cleanupTmpDir(root));

  const bash = (command: string) => findShellPathPolicyViolation(command, root, root, [], true)?.kind ?? null;
  const powershell = (command: string, extra?: { parameters?: ReadonlySet<string>; redirections?: readonly string[] }) => {
    const [name = "", ...words] = command.split(" ");
    const literals = [name, ...words].map((word) =>
      extra?.parameters?.has(word) && word.startsWith("-")
        ? { kind: "parameter" as const, text: word, name: word.slice(1) }
        : { kind: "literal" as const, text: word, value: word },
    );
    const redirections = (extra?.redirections ?? []).map((word) => ({ kind: "literal" as const, text: word, value: word }));
    const summary: PowerShellAstSummary = { errors: [], unsupported: [], members: [], redirections, commands: [{ name, text: name, arguments: literals }] };
    return findPowerShellAstPathViolation(summary, root, root, [], true)?.kind ?? null;
  };

  // Only Windows classifies these as Git operands before the PowerShell provider-path check.
  // POSIX still refuses the same drive-like prefixes, even when Git Bash accepts them.
  const providerPathDecision = process.platform === "win32" ? null : "dynamic-path";
  const providerLike = [
    "git push origin main:main",
    "git push origin HEAD:refs/heads/x",
    "git push -u origin main:main",
    "git fetch origin a:b",
    "git show HEAD:src/a.ts",
    "git show HEAD:.env",
    "git cat-file -p HEAD:src/a.ts",
    "git diff HEAD:a.ts HEAD:b.ts",
  ];
  const passing = [
    "git push origin @:refs/heads/main",
    "git push origin :old",
    "git log --format=%h:%s",
    "git log --pretty=%h:%s",
    "git log --pretty=format:%h:%s",
    "docker run -p 80:80 img",
    "docker run --publish 80:80 img",
    "docker run --publish=80:80 img",
    "docker pull a/b:tag",
    "docker run -p 80:80 a/b:tag",
  ];
  it.each([...providerLike, ...passing])("lets git bash run %s", (command) => expect(bash(command)).toBeNull());
  it.each(passing)("lets PowerShell run %s", (command) => expect(powershell(command)).toBeNull());

  it.each(providerLike)("keeps PowerShell's platform decision for %s", (command) => {
    expect(powershell(command)).toBe(providerPathDecision);
  });

  it("keeps PowerShell's platform decision for a parameter-typed cat-file -p", () => {
    expect(powershell("git cat-file -p HEAD:src/a.ts", { parameters: new Set(["-p"]) })).toBe(providerPathDecision);
  });

  it("lets PowerShell run docker with a parameter-typed -p", () => {
    expect(powershell("docker run -p 80:80 img", { parameters: new Set(["-p"]) })).toBeNull();
  });

  it("lets git bash run git show HEAD:src/a.ts after cd", () => {
    expect(bash("cd sub && git show HEAD:src/a.ts")).toBeNull();
  });

  it("keeps HEAD:src/a.ts in permission evidence", () => {
    const evidence = inspectShellPermissionPaths("git show HEAD:src/a.ts", root);
    expect(evidence.paths).toContainEqual(expect.objectContaining({
      lexical: expect.stringMatching(/HEAD:src\/a\.ts$/),
    }));
  });

  describe.runIf(process.platform === "win32")("that stay refused on Windows", () => {
    const refused = [
      "cat a.txt:s",
      "git add a.txt:s",
      "git diff -- a.txt:s",
      "git show --output=a.txt:s HEAD",
      "git push --receive-pack=a:b origin main",
      "docker run -v C:/x:/y img",
      "docker cp a:b c:d",
      "git push --unknown origin main:main",
      "git show --unknown HEAD:src/a.ts",
      "docker run --unknown -p 80:80 img",
    ];
    it.each(refused)("git bash refuses %s", (command) => expect(bash(command)).not.toBeNull());
    it.each(refused)("PowerShell refuses %s", (command) => expect(powershell(command)).not.toBeNull());

    it("refuses redirection to a colon name", () => {
      expect(bash("echo hi > a:b")).not.toBeNull();
      expect(bash("git show HEAD > a:b")).not.toBeNull();
      expect(powershell("echo hi", { redirections: ["a:b"] })).not.toBeNull();
    });
  });

  const parentCases: ReadonlyArray<{ argv: readonly string[]; bashCommand: string; psCommand: string; index: number }> = [
    { argv: ["git", "show", "HEAD:../x"], bashCommand: "git show 'HEAD:../x'", psCommand: "git show HEAD:../x", index: 2 },
    { argv: ["git", "show", "HEAD:a/../../x"], bashCommand: "git show 'HEAD:a/../../x'", psCommand: "git show HEAD:a/../../x", index: 2 },
    { argv: ["git", "show", "HEAD:..\\x"], bashCommand: "git show 'HEAD:..\\x'", psCommand: "git show HEAD:..\\x", index: 2 },
    { argv: ["git", "push", "origin", "main:../x"], bashCommand: "git push origin 'main:../x'", psCommand: "git push origin main:../x", index: 3 },
    { argv: ["git", "push", "origin", ":../x"], bashCommand: "git push origin ':../x'", psCommand: "git push origin :../x", index: 3 },
    { argv: ["git", "log", "--format=../a:b"], bashCommand: "git log '--format=../a:b'", psCommand: "git log --format=../a:b", index: 2 },
  ];
  it.each(parentCases)("keeps $bashCommand a path on every platform", ({ argv, index }) => {
    expect(isNonPathColonOperand(argv, index)).toBe(false);
  });
  it.runIf(process.platform === "win32").each(parentCases)("refuses $bashCommand on Windows in both shells", ({ bashCommand, psCommand }) => {
    expect(bash(bashCommand)).not.toBeNull();
    expect(powershell(psCommand)).not.toBeNull();
  });

  it("reads HEAD:a/..b, which has no parent segment, as a revision operand", () => {
    expect([bash("git show HEAD:a/..b"), powershell("git show HEAD:a/..b"), isNonPathColonOperand(["git", "show", "HEAD:a/..b"], 2)]).toEqual([null, providerPathDecision, true]);
  });

  it("still judges an outside folder with -C or cd", () => {
    expect(bash("git -C ../outside show HEAD:a")).toBe("sandbox-boundary");
    expect(powershell("git -C ../outside show HEAD:a")).toBe("sandbox-boundary");
    expect(powershell("git -C ../outside show HEAD:a", { parameters: new Set(["-C"]) })).toBe("sandbox-boundary");
    expect(bash("cd ../outside && git show HEAD:a")).toBe("sandbox-boundary");
  });

  it("recognizes the Git HEAD shorthand only in a refspec source position", () => {
    expect(isNonPathColonOperand(["git", "push", "origin", "@:refs/heads/main"], 3)).toBe(true);
    expect(isNonPathColonOperand(["git", "push", "origin", "+@:refs/heads/main"], 3)).toBe(true);
    expect(isNonPathColonOperand(["git", "push", "@:refs/heads/main"], 2)).toBe(false);
    expect(isNonPathColonOperand(["git", "push", "origin", "main:@"], 3)).toBe(false);
  });

  it("checks executable name, dynamic options, and fetch --multiple", () => {
    expect(isNonPathColonOperand(["git.exe", "push", "origin", "main:main"], 3)).toBe(true);
    expect(isNonPathColonOperand(["docker.exe", "pull", "a/b:tag"], 2)).toBe(true);
    expect(isNonPathColonOperand(["hub", "push", "origin", "main:main"], 3)).toBe(false);
    expect(isNonPathColonOperand(["git", "push", undefined, "origin", "main:main"], 4)).toBe(false);
    expect(isNonPathColonOperand(["git", "fetch", "--multiple", "a:b"], 3)).toBe(false);
    expect(isNonPathColonOperand(["git", "fetch", "origin", REMOTE], 3)).toBe(false);
    expect(isNonPathColonOperand(["git", "push", "origin", REMOTE], 3)).toBe(false);
    expect(isNonPathColonOperand(["git", "fetch", "origin", `+${REMOTE}`], 3)).toBe(false);
    expect(isNonPathColonOperand(["git", "push", "origin", "+main:refs/heads/main"], 3)).toBe(true);
  });
});
