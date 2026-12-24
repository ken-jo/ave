import { describe, expect, it, vi } from "vitest";


import { getLocale, setLocale } from "../../i18n/index.js";
import { absentGitMarkerNote, annotateWithSandboxViolations } from "../os-sandbox.js";

const relay = vi.hoisted(() => ({ lines: [] as string[] }));
vi.mock("../egress-relay/relay.js", async (original) => ({
  ...await original<typeof import("../egress-relay/relay.js")>(),
  egressRelayViolationLines: () => relay.lines,
}));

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
    "mkdir: cannot create directory ‘.git/hooks’: Read-only file system",
    "cp: cannot create regular file ‘C:\\project\\.git’: Permission denied",
    "GIT_DIR=.git/x: Operation not permitted",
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

  it.each([["modules/sub", true], ["worktrees\\\\linked", true], ["refs/heads", false]])("names the read-only folder as a reason for .git/%s: %s", async (folder, named) => {
    const output = await annotateWithSandboxViolations("command", `fatal: Unable to create '/p/.git/${folder}/index.lock': Operation not permitted`);
    expect(output.includes("cannot add, move or remove a linked worktree")).toBe(named);
  });

  it.each(["git status succeeded",".git/HEAD changed", "ordinary: Permission denied"])("preserves unrelated output: %s", async message => {
    expect(await annotateWithSandboxViolations("command", message)).toBe(message);
  });

  it.each([
    "fatal: unable to access 'https://git.example.com/team/app.git/': Failed to connect to 127.0.0.1 port 9: Operation not permitted",
    "fatal: unable to access 'https://git.example.com/team/app.git/': CONNECT tunnel failed, response 403",
    "git@git.example.com:team/app.git: Permission denied (publickey).",
  ])("does not blame the repository's metadata for a failed connection: %s", async message => {
    expect(await annotateWithSandboxViolations("command", message, "git fetch", [], 128)).toBe(message);
  });

  it("does not take the relay's own refusal for a protected file", async () => {
    relay.lines = ["deny http-request CONNECT git.example.com:443"];
    try {
      const message = "warning: .git/config names a proxy\nfatal: unable to access 'https://git.example.com/team/app.git/': CONNECT tunnel failed";
      const output = await annotateWithSandboxViolations("command", message, "git fetch", [], 128);
      expect(output).toContain("<sandbox_violations>");
      expect(output).not.toContain("metadata is protected");
    } finally {
      relay.lines = [];
    }
  });
});

describe("absent repository marker note", () => {
  const project = "C:\\work\\alice\\project";
  const marker = `${project}\\.git`;
  const fatal = "fatal: error reading 'C:/work/alice/project/.git'";
  const absent = (): boolean => false;

  it("adds one Ave note when git could not read the absent marker this launch denied", () => {
    const previous = getLocale();
    setLocale("en");
    try {
      expect(absentGitMarkerNote(`${fatal}\n`, 128, [marker, `${project}\\.vscode`], absent)).toBe(
        "Ave: this folder is not a git repository, and the isolated shell cannot look above it for one. "
        + "`git init` or `git clone` here runs outside the sandbox after approval.");
    } finally { setLocale(previous); }
  });

  it.each([
    ["the marker exists on the host", fatal, 128, [marker], (): boolean => true],
    ["the marker was not denied", fatal, 128, [`${project}\\.vscode`], absent],
    ["another marker was unreadable", "fatal: error reading 'C:/work/alice/other/.git'", 128, [marker], absent],
    ["the exit code is unknown", fatal, undefined, [marker], absent],
    ["the command succeeded", fatal, 0, [marker], absent],
    ["the line is not git's own", `echo ${fatal}x`, 128, [marker], absent],
    ["git failed for another reason", "fatal: not a git repository (or any of the parent directories): .git\n", 128, [marker], absent],
  ] as const)("adds nothing when %s", (_case, output, code, denied, exists) => {
    expect(absentGitMarkerNote(output, code, denied, exists)).toBeUndefined();
  });
});
