import { describe, expect, it } from "vitest";
import { inspectPowerShellPermissionPaths } from "../../permissions/rules/powershell-exfiltration.js";
import { analyzeShell } from "../../shared/shell-analysis.js";
import type { ToolExecutionResult } from "../types.js";
import { prePushCommand, runUnattendedGitLine } from "../unattended-git.js";
import { PIPED_POWERSHELL_GIT_PUSH, pipesGitPush, readUnattendedGitLine, readUnattendedPowerShellGitLine, type UnattendedGitLine } from "../unattended-git-line.js";

const parsed = (command: string) => {
  const analysis = analyzeShell(command);
  if (!analysis.ok) throw new Error(analysis.reason);
  return analysis.program;
};
const bash = (command: string) => readUnattendedGitLine(parsed(command));
const powershell = (command: string) => {
  const facts = inspectPowerShellPermissionPaths(command, process.cwd(), {}, undefined,
    { everydayGit: { allowed: true, environment: {}, settings: false, onHostSettings: () => undefined, absent: () => false } });
  return facts.gitWorkOnly ? readUnattendedPowerShellGitLine(command, facts.work ?? facts.shown) : undefined;
};
const shape = (line: UnattendedGitLine | undefined): unknown => line === undefined ? undefined
  : line.kind === "sequence" ? line.parts.map(shape)
    : "left" in line ? { [line.kind]: [shape(line.left), shape(line.right)] }
      : "step" in line ? line.step.kind : line.text;

describe("a line of git work that nobody watches", () => {
  it.each([
    ["git add -A && git commit -m 'a b' && git push", { and: ["git add -A && git commit -m 'a b'", "push"] }],
    ["cd sub && git -C x fetch origin; git status", [{ and: ["cd sub", "fetch"] }, "git status"]],
    ["git push origin main || git pull", { or: ["push", "fetch"] }],
    ["git config --local user.name 'A B'", "author"],
    ["git commit -m push", undefined],
    ["git push | cat", undefined],
    ["(git push)", undefined],
    ["git push > out", undefined],
    ["GIT_AUTHOR_NAME=x git push", undefined],
    ["git -c http.proxy=x push", undefined],
    ["git push origin \"$BRANCH\"", undefined],
    ["git push --force", undefined],
    ["cd ~ && git push", undefined],
    ["git fetch --depth 1 origin", undefined],
    ["git commit -F - <<X && git push\nmessage\nX", undefined],
  ])("reads %s", (command, expected) => expect(shape(bash(command))).toEqual(expected));

  it("keeps what each remote part asks for", () => {
    expect(bash('git -C a push -u origin "$(git branch --show-current)" --tags')).toEqual({ kind: "remote", folders: ["a"],
      step: { kind: "push", remote: "origin", refs: ["HEAD"], flags: ["--tags"], upstream: true, dryRun: false, skipsHook: false } });
    expect(bash("git pull --ff-only --tags origin main")).toEqual({ kind: "remote", folders: [],
      step: { kind: "fetch", remote: "origin", refs: ["main"], all: false, flags: ["--tags"], merge: ["--ff-only"] } });
  });

  it("reads the same line in PowerShell and writes its isolated parts again with every word quoted", () => {
    expect(shape(powershell("git add -A; git commit -m 'all done'; git push origin main"))).toEqual(["git 'add' '-A'", "git 'commit' '-m' 'all done'", "push"]);
    expect(shape(powershell("git commit -m done && git push"))).toEqual({ and: ["git 'commit' '-m' 'done'", "push"] });
    for (const command of ["git push origin main | Out-Null", "git add -A; git commit -m done && git push", "git push || git status"]) expect(powershell(command), command).toBeUndefined();
  });

  it("knows a push that only a pipe keeps from running", () => {
    for (const command of ["git push | cat", "git push 2>&1 | tail -5", "git add -A && git push origin main 2>&1 | tail -5"]) expect(pipesGitPush(parsed(command)), command).toBe(true);
    for (const command of ["git push", "git push --force | cat", "git log | head", "git commit -m push | cat"]) expect(pipesGitPush(parsed(command)), command).toBe(false);
    for (const command of ["git push | Out-Null", "git add -A; git push origin main 2>&1 | Select-Object -Last 5"]) expect(PIPED_POWERSHELL_GIT_PUSH.test(command), command).toBe(true);
    for (const command of ["git push || git status", "git status | Out-Null; git push", "git commit -m 'git push' | Out-Null"]) expect(PIPED_POWERSHELL_GIT_PUSH.test(command), command).toBe(false);
  });

  it("runs the parts as the shell would and stops when one was refused", async () => {
    const ran: string[] = [];
    const run = (command: string, answer: (text: string) => Partial<ToolExecutionResult>) => {
      ran.length = 0;
      const line = bash(command);
      if (line === undefined) throw new Error("The line has no remote part");
      return runUnattendedGitLine(line, { cwd: "/work", dialect: "bash", timeoutMs: 1_000, work: { runBegan: undefined, addressRule: async () => undefined }, signal: undefined, folderViolation: folder => `outside: ${folder}`, isolatedCanWrite: () => false,
        execute: async (text, folder) => { ran.push(`${folder}: ${text}`); return { output: text, isError: false, metadata: { returncode: 0 }, ...answer(text) }; } });
    };
    const moved = await run("cd sub && git push; git status", () => ({}));
    expect(ran).toEqual([expect.stringMatching(/work: cd sub$/u), expect.stringMatching(/work[\\/]sub: git status$/u)]);
    expect(moved).toMatchObject({ output: expect.stringMatching(/^cd sub\noutside: .*sub\ngit status$/u), isError: false });
    expect(await run("git add a && git push", () => ({ isError: true, metadata: { returncode: 3 } }))).toMatchObject({ output: "git add a", isError: true, metadata: { returncode: 3 } });
    expect(await run("git add a; git push || git status", () => ({ isError: true, metadata: {} }))).toMatchObject({ output: "git add a", isError: true });
    expect(ran).toHaveLength(1);
  });

  it("gives a hook its list and its arguments as plain words in both shells", () => {
    const hook = { folder: "/h's", remote: "origin", url: "ssh://x.test/a b", updates: ["$(a) 1 b 2"] };
    expect(prePushCommand(hook, "bash")).toBe("git -c 'core.hooksPath=/h'\\''s' hook run --to-stdin=/dev/stdin pre-push '--' 'origin' 'ssh://x.test/a b' <<'AVE_PUSH'\n$(a) 1 b 2\nAVE_PUSH");
    expect(prePushCommand(hook, "powershell")).toContain("WriteAllText($list.FullName, '$(a) 1 b 2\n'); git -c 'core.hooksPath=/h''s' hook run \"--to-stdin=$($list.FullName)\" pre-push '--' 'origin' 'ssh://x.test/a b'; exit $LASTEXITCODE");
  });
});
