import "../../__tests__/support/trusted-powershell.js";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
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
  return approvalReasonFields(result, { fileTarget: false, shell: true });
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

  it.each([
    ["git clone https://x.y/z", "Clones https://x.y/z into", ["z"]],
    ["cd x && git clone https://x.y/z", "Clones https://x.y/z into", ["x", "z"]],
    ["git init sub", "Creates a git repository (.git) at", ["sub"]],
  ])("keeps the host's sentence with the destination of %s", (command, start, folder) => {
    expect(fieldsFor("bash", command, false)).toMatchObject({ reasonCode: "protected-path",
      shellReasons: [{ code: "host-sentence", names: [expect.stringContaining(`${start} ${join(cwd, ...folder)}`)] }] });
  });

  it("names another protected place beside a new repository", () => {
    expect(fieldsFor("bash", "git clone https://x.y/z && rm .npmrc", false).shellReasons)
      .toEqual([expect.objectContaining({ code: "host-sentence" }), { code: "protected-path", names: [".git", ".npmrc"] }]);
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
