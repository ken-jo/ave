import "../../__tests__/support/trusted-powershell.js";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { checkShellPermission } from "../../__tests__/support/permission-lane.js";
import { configureHostResources } from "../../main/host-resources.js";
import type { ShellRuleDialect } from "../../shared/permissions-events.js";
import { approvalReasonFields } from "../approval-gate.js";
import { allowedOnlyAtComputer } from "../page-approval-card.js";
import { PermissionManager } from "../permission-manager.js";

let cwd: string;
let manager: PermissionManager;
// A command that changes folder reads the path kind through the shipped helper.
beforeAll(() => configureHostResources({ resourcePath: join(process.cwd(), "resources"), isPackaged: false }));
beforeEach(() => {
  cwd = realpathSync(mkdtempSync(join(tmpdir(), "shell-ask-reasons-")));
  vi.stubEnv("AVE_HOME", join(cwd, "state"));
  manager = new PermissionManager(join(cwd, "permissions.json"));
  manager.setMode("strict");
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(cwd, { recursive: true, force: true });
});

function allFieldsFor(dialect: ShellRuleDialect, command: string, runsSandboxed = true) {
  const result = checkShellPermission(manager, cwd, "11111111-1111-4111-8111-111111111111", command, dialect, runsSandboxed, false);
  expect(result.decision).toBe("ask");
  return approvalReasonFields(result, { fileTarget: false, shell: true, commandText: { command, powerShell: dialect === "powershell" } });
}

/** What the card words. */
function fieldsFor(...asked: Parameters<typeof allFieldsFor>) {
  const { protectedWrite: _found, ...worded } = allFieldsFor(...asked);
  return worded;
}

describe("what a shell card says about why it asks", () => {
  it.each([["bash", "cat .env"], ["powershell", "Get-Content .env"]] as const)("names the secret file of %s %s", (dialect, command) => {
    const fields = fieldsFor(dialect, command);
    expect(fields).toMatchObject({ reasonCode: "secret-read", shellReasons: [{ code: "secret-read", names: [expect.stringMatching(/[\\/]\.env$/u)] }] });
    // The risk level reads `reasonDetail.secretPattern`; the reason must not change it.
    expect(fields.reasonDetail).toBeUndefined();
  });

  it("names the secret file, not an ordinary one read beside it", () => {
    expect(fieldsFor("bash", "cat notes.txt .env").shellReasons).toEqual([{ code: "secret-read", names: [expect.stringMatching(/[\\/]\.env$/u)] }]);
  });

  it.each([
    ["bash", "rm .git/hooks/pre-commit", ".git/hooks"],
    ["bash", "echo x > .git/config", ".git/config"],
    ["powershell", "Remove-Item .git/hooks/pre-commit", ".git/hooks"],
    ["bash", "rm .npmrc", ".npmrc"],
    ["bash", "git config core.hooksPath hooks", ".git/config"],
    ["powershell", "git config core.hooksPath hooks", ".git/config"],
  ] as const)("names the protected place of %s %s", (dialect, command, name) => {
    expect(fieldsFor(dialect, command)).toMatchObject({ reasonCode: "protected-path", shellReasons: [{ code: "protected-path", names: [name] }] });
  });

  it.each([
    ["bash", "rm *.txt", [{ code: "uncertain-target", names: ["*.txt"] }]],
    ["bash", 'rm "$X"', [{ code: "uncertain-target", names: ['"$X"'] }]],
    ["bash", "rm ~/.npmrc", [{ code: "uncertain-target", names: ["~/.npmrc"] }]],
    ["powershell", "Remove-Item *.txt", [{ code: "uncertain-target" }]],
    ["bash", 'rm "$X" .npmrc', [{ code: "uncertain-target", names: ['"$X"'] }, { code: "protected-path", names: [".npmrc"] }]],
    ["powershell", "Remove-Item $x, .npmrc", [{ code: "uncertain-target" }, { code: "protected-path", names: [".npmrc"] }]],
    ["powershell", "Remove-PSDrive Z; Remove-Item .git/config", [{ code: "drive-removal" }, { code: "protected-path", names: [".git/config"] }]],
  ] as const)("says that the target of %s %s is not certain beside a known place", (dialect, command, shellReasons) => {
    expect(fieldsFor(dialect, command)).toMatchObject({ reasonCode: "protected-path", shellReasons });
  });

  it("names every protected place and every secret file", () => {
    expect(fieldsFor("bash", "touch .vscode/a .git/hooks/b").shellReasons).toEqual([{ code: "protected-path", names: [".vscode/a", ".git/hooks"] }]);
    const files = fieldsFor("powershell", "Get-Content .env, ~/.ssh/id_rsa").shellReasons;
    expect(files).toEqual([{ code: "secret-read", names: [expect.stringMatching(/[\\/]\.env$/u), expect.stringMatching(/[\\/]\.ssh[\\/]id_rsa$/u)] }]);
  });

  // The card masks `git@host` as it masks an e-mail address.
  it.each([
    ["git@x.y:me/z.git", /:me\/z\.git$/u], ["ssh://git@x.y/z", /^ssh:\/\/.+\/z$/u], ["git://x.y/z", /^git:\/\/x\.y\/z$/u],
  ])("names a clone of %s as a clone", (address, shown) => {
    expect(fieldsFor("bash", `git clone ${address}`, false).shellReasons).toEqual([{ code: "repository-clone", names: [expect.stringMatching(shown), join(cwd, "z")] }]);
  });

  it.each(["bash", "powershell"] as const)("names the settings that git remote add changes in %s", (dialect) => {
    expect(fieldsFor(dialect, "git remote add o2 https://x.y/z").shellReasons).toEqual([{ code: "protected-path", names: [".git/config"] }]);
  });

  it.each([
    ["git clone https://x.y/z", ["z"], []],
    ["cd x && git clone https://x.y/z", ["x", "z"], []],
    ["git clone https://x.y/z && rm .npmrc", ["z"], [".npmrc"]],
    ["git clone https://x.y/z && rm -rf .git", ["z"], [".git"]],
    ["git clone https://x.y/z && rm z/.npmrc", ["z"], [".npmrc"]],
    ["git clone https://x.y/z && rm -rf z/.git/hooks", ["z"], [".git/hooks"]],
    ["git clone --bare https://x.y/z && rm .npmrc", ["z.git"], [".npmrc"]],
  ])("names the source and the folder of %s", (command, folder, places) => {
    expect(fieldsFor("bash", command, false)).toEqual({ reasonCode: "protected-path", shellReasons: [
      { code: "repository-clone", names: ["https://x.y/z", join(cwd, ...folder)] }, ...(places.length > 0 ? [{ code: "protected-path", names: places }] : [])] });
  });

  it.each([
    ["git init sub", []],
    ["git init sub && rm -rf .git/hooks", [".git/hooks"]],
    ["git init sub && rm -rf sub/.vscode", [".vscode"]],
    ["git init sub && rm sub/.git/config", [".git/config"]],
  ])("names the folder of %s", (command, places) => {
    expect(fieldsFor("bash", command, false)).toEqual({ reasonCode: "protected-path", shellReasons: [
      { code: "repository-create", names: [join(cwd, "sub")] }, ...(places.length > 0 ? [{ code: "protected-path", names: places }] : [])] });
  });

  // A pattern is judged under a stand-in name (`.vscode/_`), which must not look like a file.
  it.each([
    ["bash", "rm .vscode/*", [".vscode"]],
    ["powershell", "Remove-Item .vscode/*", [".vscode"]],
    ["bash", "rm .vscode/* _", [".vscode"]],
    ["bash", "rm .vscode/a*", [".vscode"]],
    ["bash", "rm link/*", [".vscode"]],
    ["bash", "P=a; rm .vscode/$P*", [".vscode"]],
    ["bash", "rm .vscode/a* .vscode/a_", [".vscode/a_"]],
    ["bash", "sh -c 'rm .vscode/* && ls'", [".vscode"]],
    ["bash", "rm link/a_b", [".vscode/a_b"]],
    ["powershell", "Remove-Item .npmrc, .vscode/a*", [".npmrc", ".vscode"]],
    ["bash", "rm .vscode/a_b", [".vscode/a_b"]],
    ["bash", "rm '.vscode/a_b'", [".vscode/a_b"]],
    ["bash", String.raw`rm .vscode/a\_b`, [".vscode/a_b"]],
    ["bash", "cd .vscode && rm a_b", [".vscode/a_b"]],
    ["powershell", "Remove-Item '.vscode/a_b'", [".vscode/a_b"]],
  ] as const)("names no stand-in and keeps every real name for %s %s", (dialect, command, names) => {
    mkdirSync(join(cwd, ".vscode"));
    // A real file can have the stand-in name.
    writeFileSync(join(cwd, ".vscode", "a_"), "");
    symlinkSync(join(cwd, ".vscode"), join(cwd, "link"), "junction");
    expect(fieldsFor(dialect, command).shellReasons?.find(({ code }) => code === "protected-path")?.names).toEqual(names);
  });

  it.each([["bash", "cat .env.*"], ["powershell", "Get-Content .env.*"]] as const)("names the files that %s %s finds, and no others", (dialect, command) => {
    writeFileSync(join(cwd, ".env.local"), "");
    expect(fieldsFor(dialect, command).shellReasons).toEqual([{ code: "secret-read", names: [expect.stringMatching(/[\\/]\.env\.local$/u)] }]);
  });

  it.each([["bash", "cat keys/id_*"], ["powershell", "Get-Content keys/id_*"]] as const)("names the keys that %s %s finds", (dialect, command) => {
    mkdirSync(join(cwd, "keys"));
    for (const name of ["id_rsa", "id_ed25519"]) writeFileSync(join(cwd, "keys", name), "");
    expect(fieldsFor(dialect, command).shellReasons).toEqual([{ code: "secret-read",
      names: [expect.stringMatching(/[\\/]id_ed25519$/u), expect.stringMatching(/[\\/]id_rsa$/u)] }]);
  });

  it.each(["cat keys/id_rsa; echo id?rsa", "cd keys && cat id_rsa; echo x/id?rsa", 'cat "$PWD/keys/id_rsa"; echo id?rsa'])("names the key that the command writes: %s", (command) => {
    mkdirSync(join(cwd, "keys"));
    expect(fieldsFor("bash", command).shellReasons).toContainEqual({ code: "secret-read", names: [expect.stringMatching(/[\\/]id_rsa$/u)] });
  });

  it("says that Remove-PSDrive can remove a drive", () => {
    expect(fieldsFor("powershell", "Remove-PSDrive Z").shellReasons).toEqual([{ code: "drive-removal" }]);
  });

  it("says that a command leaves the project folder, also on its folder card", () => {
    const result = { reasonCode: "project-escape", pipelineRequest: { floor: { code: "project-escape" as const, reason: "The shell target escapes the project boundary." } } };
    for (const folderCard of [undefined, true] as const) {
      expect(approvalReasonFields(result, { fileTarget: false, shell: true, folderCard })).toEqual({ reasonCode: "project-escape", shellReasons: [{ code: "project-escape" }] });
    }
  });

  it("adds no reason to a command that asks for none of these", () => {
    expect(fieldsFor("bash", "npm test")).not.toHaveProperty("shellReasons");
  });
});

describe("what a paired page may allow of a shell command", () => {
  const onPage = (dialect: ShellRuleDialect, command: string) => allowedOnlyAtComputer({
    sessionId: "chat", kind: "tool", source: "builtin", toolName: dialect, toolCategory: "shell", args: { command }, ...allFieldsFor(dialect, command, false),
  });
  const bothOrders = (first: string, second: string) => [`${first}; ${second}`, `${second}; ${first}`];

  // The shell fills in a home folder, a variable, a brace, a pattern or a substitution itself.
  it.each([
    "cp a.json ~/.ave/settings.json",
    'cp a.json "$HOME/.ave/settings.json"',
    `cp a.json $${"{AVE_HOME}"}/settings.json`,
    "echo x > .mcp*.json",
    "echo x > .m*.json",
    "rm .*",
    "rm ../*.json",
    "rm */settings.json",
    "shopt -s dotglob; rm *.json",
    "cp a.json $HOME/.{ave,x}/settings.json",
    "cp a.json $HOME/*/settings.json",
    'D=ave; cp a.json "$HOME/.$D/settings.json"',
    'cp a "$X/settings.json"',
    'cp a "$X/b"',
    'cp a "$X"',
    "D=~/.ave; cp a $D/settings.json",
    "cd ~/.ave && cp a settings.json",
    "D=~/.ave; echo x > $D/settings.json",
    "bash -c 'cp a ~/.ave/settings.json'",
    "tar -xf a.tar -C ~/.ave",
    "ln -s a ~/.ave/settings.json",
    'git submodule add https://x.y/z "$HOME/.ave/x"',
    'git clone https://x.y/z "$HOME/.ave/x"',
    `bash -c 'rm *.txt; cp c "$Y"'`,
    ...bothOrders('cp a "$X/b"', 'cp c "$HOME/.ave/settings.json"'),
    ...bothOrders("rm *.txt", 'cp c "$Y/d"'),
    ...bothOrders("git config core.hooksPath x", 'cp a "$HOME/.ave/s.json"'),
    ...bothOrders("git remote add o https://x.y/z", "cp a ~/.ave/settings.json"),
    ...bothOrders("git clone https://x.y/z", "cp a ~/.ave/settings.json"),
    ...bothOrders("rm .npmrc", 'cp a "$HOME/.ave/s.json"'),
    "git checkout other -- ~/.ave/settings.json",
    'git checkout other -- "$X"',
    "git checkout other -- .m*.json",
    "git mv a $(cat b)",
    'git archive --output="$X" HEAD',
    'git mv a "$X"',
    'git archive -o "$X" HEAD',
    `bash -c 'git checkout other -- "$X"'`,
    'cd "$X" && git restore settings.json',
    "cd ~/.ave && git restore settings.json",
    'git log HEAD > "$X"',
    'git -C "$X" commit -m a',
    'git commit -m "$(cp a ~/.ave/settings.json)"',
    'git config core.editor "$X"',
  ])("leaves %s to the computer", (command) => {
    expect(onPage("bash", command)).toBe("open-target");
  });

  it.each([
    "Copy-Item a $env:USERPROFILE\\.ave\\settings.json",
    "Remove-Item *.json",
    ...bothOrders("git config core.hooksPath x", "Copy-Item a $env:USERPROFILE\\.ave\\settings.json"),
    "git mv a $x",
    "git mv a ~/.ave/x",
  ])("leaves the PowerShell command %s to the computer", (command) => {
    expect(onPage("powershell", command)).toBe("open-target");
  });

  it("leaves a write to a settings place that is written out to the computer", () => {
    const home = join(cwd, "state").replaceAll("\\", "/");
    for (const command of [`cp a "${home}/settings.json"`, "echo x > $PWD/.mcp.json", `git clone https://x.y/z "${home}/plugins/x"`, `rm .npmrc; cp a "${home}/settings.json"`]) {
      expect(onPage("bash", command), command).toBe("settings");
    }
  });

  const namesSettings = [
    "git checkout other -- .mcp.json",
    "git restore --source=x .mcp.json",
    "git mv a .mcp.json",
    "git mv a x/.agents/skills/b",
    "git archive -o .mcp.json HEAD",
    "git archive -o.mcp.json HEAD",
    "git archive --output=.mcp.json HEAD",
    "git diff --output=.mcp.json HEAD",
  ];
  it.each([...namesSettings, "O=--output=.mcp.json; git log $O", "export O=--output=.mcp.json; git log $O HEAD", "git mv a .{mcp,x}.json", `bash -c 'git mv a ".mcp".json'`])("leaves %s to the computer, as it names a settings place", (command) => {
    expect(onPage("bash", command)).toBe("settings");
  });
  it.each(namesSettings)("leaves the PowerShell command %s to the computer, as it names a settings place", (command) => {
    expect(onPage("powershell", command)).toBe("settings");
  });

  const harmlessGit = [
    "git reset --hard HEAD~1",
    "git rebase -i HEAD~3",
    "git commit -m 'costs $5 [x]'",
    "git config user.email a@b.c; git log --pretty=format:%h",
    "git config core.hooksPath x",
  ];
  it.each([
    "rm *.txt", "rm build/*.js", "rm ./build/*.js", "rm .npmrc", "git clone https://x.y/z", "git config user.name 'A {b}?'",
    "git stash drop stash@{0}", "git config user.email a@b.c && git log --pretty=format:%h", "git worktree add x HEAD~1", `npm run note "don't use git"`, ...harmlessGit,
    // Everyday work and reads write no file that they name.
    `git commit -m "$(cat <<'EOF'\nKeep the text\n\nIt costs $5.\nEOF\n)"`, 'git commit -am "$MSG"', "git add *.ts", "git add .mcp.json",
    'git push origin "$(git branch --show-current)"', 'git push -u origin "$(git branch --show-current)"',
    "git log $BASE..HEAD", "BASE=$(git merge-base main HEAD); git log $BASE..HEAD", "git diff .mcp.json", 'git add a.ts && git commit -m "$MSG"',
  ])("lets the page answer %s", (command) => {
    expect(onPage("bash", command)).toBeUndefined();
  });
  it.each(harmlessGit)("lets the page answer the PowerShell command %s", (command) => {
    expect(onPage("powershell", command)).toBeUndefined();
  });

  it("knows of the write also when another reason asked first", () => {
    const command = "cp a.json ~/.ave/settings.json";
    const result = manager.checkDetailed("bash", "builtin", "shell", null, {
      ruleSubject: { kind: "shell", dialect: "bash", command, cwd }, shellExecution: { runsSandboxed: true }, sessionId: "chat", headless: false,
      floor: { code: "other-principal", reason: "After external content" },
    });
    const fields = approvalReasonFields(result, { fileTarget: false, shell: true, commandText: { command } });
    expect(result.reasonCode).not.toBe("protected-path");
    expect(fields.protectedWrite).toMatchObject({ openTarget: true });
  });
});
