// What does not work on Windows yet is refused before the remote is asked. The platform is made up elsewhere, so every system runs this.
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
    isolatedCanWrite: () => false, runPrePush: isolated, runIsolatedGit: isolated }, step).finally(() => {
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
  writeFileSync(join(project, ".git", "hooks", "pre-push"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(project, ".git", "hooks", "pre-push"), 0o755);
});
afterEach(() => cleanupTmpDir(root));

it.each([["fetch", undefined], ["pull", []]])("refuses git %s", async (_name, merge) => {
  expect(await run({ kind: "fetch", remote: "origin", refs: [], flags: [], all: false, ...(merge === undefined ? {} : { merge }) }))
    .toEqual({ ok: false, output: "On Windows, git fetch and git pull do not work yet when nobody is there. Nothing was fetched." });
  expect(asked).toEqual([]);
});

it("refuses a push from a project with a pre-push hook", async () => {
  expect(await run({ kind: "push", remote: "origin", refs: ["HEAD:refs/heads/main"], flags: [], upstream: false, dryRun: false, skipsHook: false }))
    .toEqual({ ok: false, output: "On Windows, pushing from a project with a pre-push hook does not work yet when nobody is there. Nothing was pushed." });
  expect(asked).not.toContain("push");
  expect(asked).not.toContain("init");
});
