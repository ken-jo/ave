// A hook that cannot run on Windows is refused before the remote is asked. The platform is made up elsewhere, so every system runs this.
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanupTmpDir } from "../../../__tests__/support/tmp-dir-teardown.js";
import { createHostGit, type HostGit } from "../host-git.js";
import { runUnattendedGitStep, type UnattendedGitStep } from "../repository-remote.js";

const platform = process.platform;
const as = (value: NodeJS.Platform): void => { Object.defineProperty(process, "platform", { value }); };
const push: UnattendedGitStep = { kind: "push", remote: "origin", refs: ["HEAD:refs/heads/main"], flags: [], upstream: false, dryRun: false, skipsHook: false };
const hook = (): string => join(project, ".git", "hooks", "pre-push");
let root = "", project = "", asked: string[] = [];
const run = (step: UnattendedGitStep) => {
  const git = createHostGit();
  const counted: HostGit = { ...git, run: (cwd, args, options) => {
    asked.push(args[0] ?? "");
    // git itself runs on the real system.
    as(platform);
    return git.run(cwd, args, options).finally(() => as("win32"));
  } };
  const isolated = vi.fn(async () => ({ ok: true, output: "", started: true }));
  as("win32");
  return runUnattendedGitStep({ git: counted, cwd: project, privateFolder: join(root, "private"), timeoutMs: 20_000, runBegan: undefined, addressRule: async () => "allow",
    isolatedCanWrite: () => false, contacts: () => undefined, runPrePush: isolated, runIsolatedGit: isolated }, step).finally(() => {
    as(platform);
    expect(isolated).not.toHaveBeenCalled();
  });
};

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "ave-remote-windows-")));
  project = join(root, "project");
  asked = [];
  mkdirSync(join(root, "private"));
  execFileSync("git", ["init", "-q", project]);
  execFileSync("git", ["-C", project, "remote", "add", "origin", "ssh://git@nowhere.invalid/remote.git"]);
  mkdirSync(join(project, ".git", "hooks"), { recursive: true });
  writeFileSync(hook(), "");
  chmodSync(hook(), 0o755);
});
afterEach(() => cleanupTmpDir(root));

it.each([["sh", "#!/bin/sh\nexit 0\n"], ["env", "#!/usr/bin/env node\n"], ["bash", "#!C:/Program Files/Git/bin/bash.exe -e\r\n"], ["no program", "exit 0\n"], ["fish", "#!/usr/bin/fish\n"], ["busybox", "#!/bin/busybox sh\n"], ["sh and a tab", "#!/bin/sh\t-e\n"], ["a line longer than git reads", `#!/${"long/".repeat(25)}node\n`]])(
  "refuses a push whose pre-push hook starts through %s", async (_name, text) => {
    writeFileSync(hook(), text);
    expect(await run(push)).toEqual({ ok: false, output: "The project's pre-push hook needs sh, which does not run on Windows when nobody is there. Nothing was pushed." });
    expect(asked).not.toContain("push");
    expect(asked).not.toContain("init");
  });

it.each([["a program", "MZ\0"], ["another program", "#!/usr/bin/python3 -u\n"], ["a program by its Windows path", "#!C:\\tools\\node.exe\r\n"]])("goes on to the remote with a hook that is %s", async (_name, text) => {
  writeFileSync(hook(), text);
  expect((await run(push)).output).not.toContain("needs sh");
  expect(asked).toContain("push");
});
