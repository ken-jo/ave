import { describe, expect, it } from "vitest";


import { annotateWithSandboxViolations } from "../os-sandbox.js";

describe("protected Git metadata diagnostics", () => {
  it("preserves quarantine and narrowed-grant notices through the existing annotator", async () => {
    const notices = ['Project too large to scan; write access narrowed to "/project/child"',
      'Moved "/project/config" -> "/quarantine/slot/config". Restore it after inspecting it.'];
    const output = await annotateWithSandboxViolations("command", "completed", "true", notices);
    expect(output).toBe(["completed", ...notices].join("\n"));
  });

  it.each([
    "/project/.git: Operation not permitted",
    "fatal: cannot create /project/.git/config: Read-only file system",
    "fatal: .GIT/hooks/pre-commit: Permission denied",
    "fatal: invalid gitfile format: /project/.git",
    "fatal: cannot stat '/project/.git/hooks': Not a directory",
  ])("explains the existing approval route for %s", async message => {
    const output = await annotateWithSandboxViolations("command", message);
    expect(output).toContain("`.git` metadata is protected; rerun outside the sandbox after approval");
    expect(output).toContain('executionMode: "host"');
    expect(output).toContain("host approval is required");
    expect(await annotateWithSandboxViolations("command", output)).toBe(output);
  });

  it("explains the read-only missing-marker clone destination", async () => {
    const output = await annotateWithSandboxViolations("command",
      "fatal: destination path '.' already exists and is not an empty directory.",
      "git -c protocol.file.allow=always clone --local source .");
    expect(output).toContain("`.git` metadata is protected; rerun outside the sandbox after approval");
  });

  it("leaves a command that exited zero without the approval route", async () => {
    const warning = "warning: unable to access '.git/objects/info/alternates': Permission denied\nOn branch main";
    expect(await annotateWithSandboxViolations("command", warning, "git status", [], 0)).toBe(warning);
    expect(await annotateWithSandboxViolations("command", warning, "git status", [], 1))
      .toContain("`.git` metadata is protected; rerun outside the sandbox after approval");
  });

  it.each(["git status succeeded",".git/HEAD changed", "ordinary: Permission denied"])("preserves unrelated output: %s", async message => {
    expect(await annotateWithSandboxViolations("command", message)).toBe(message);
  });
});
