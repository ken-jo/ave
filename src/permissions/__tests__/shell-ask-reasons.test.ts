import "../../__tests__/support/trusted-powershell.js";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { checkShellPermission } from "../../__tests__/support/permission-lane.js";
import { configureHostResources } from "../../main/host-resources.js";
import type { ShellRuleDialect } from "../../shared/permissions-events.js";
import { approvalReasonFields } from "../approval-gate.js";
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

function fieldsFor(dialect: ShellRuleDialect, command: string, runsSandboxed = true) {
  const result = checkShellPermission(manager, cwd, "11111111-1111-4111-8111-111111111111", command, dialect, runsSandboxed, false);
  expect(result.decision).toBe("ask");
  return approvalReasonFields(result, { fileTarget: false, shell: true, commandText: { command, powerShell: dialect === "powershell" } });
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
