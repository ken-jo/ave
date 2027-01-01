import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { gitChildTrace, gitFailedWithoutSh, gitShNotStarted, type GitWithoutSh } from "../git-sh-not-started.js";

// Recorded from git 2.56.0.windows.4: in the container, and on the host where sh runs. Times, files and lines are cut.
const SID = "20270101T000000.000001Z-H00000000-P00000001";
const BELOW = `${SID}/20270101T000000.000002Z-H00000000-P00000002`;
const line = (event: string, fields: object, sid = SID): string => JSON.stringify({ event, sid, thread: "main", ...fields });
const trace = (...lines: string[]): string => `${lines.join("\n")}\n`;
const hook = line("child_start", { child_id: 0, child_class: "hook", hook_name: "pre-commit", use_shell: false, argv: [".git/hooks/pre-commit"] });
const ended = (code: number): string => line("child_exit", { child_id: 0, pid: 1000, code, t_rel: 0.060741 });
const exit = (code: number, sid = SID): string => line("exit", { t_abs: 0.106237, code }, sid);
const fetched = line("child_start", { child_id: 0, child_class: "transport/file", use_shell: true, argv: ["git-upload-pack 'C:/made up/remote.git'"] });
const HOOK_NOT_STARTED = trace(line("cmd_name", { name: "commit", hierarchy: "commit" }), hook, ended(66), exit(1));

describe("what git recorded about the programs it started", () => {
  it.each<[GitWithoutSh, string, string]>([
    ["probable", "a hook", HOOK_NOT_STARTED],
    ["probable", "a script of the person's own", trace(line("child_start", { child_id: 0, child_class: "dashed", use_shell: false, argv: ["git-mine"] }), ended(66), exit(66))],
    ["proven", "git submodule", trace(line("child_start", { child_id: 0, child_class: "dashed", use_shell: false, argv: ["git-submodule", "status"] }), ended(66), exit(66))],
    ["proven", "a fetch from a local repository", trace(line("cmd_name", { name: "fetch", hierarchy: "fetch" }), fetched, exit(128))],
    ["probable", "a hook after a line that is cut", `{"event":"child_start","sid":"20\n${HOOK_NOT_STARTED}{"event":"exit","si`],
  ])("finds it %s that sh is missing for %s", (certainty, _case, text) => {
    expect(gitFailedWithoutSh(text)).toBe(certainty);
  });

  it.each<[string, string]>([
    ["a hook that refused", trace(hook, ended(1), exit(1))],
    ["a hook that passed", trace(hook, ended(0), exit(1))],
    ["a hook that did not start and left git successful", trace(hook, ended(66), exit(0))],
    ["another program that ended with the same code", trace(line("child_start", { child_id: 0, child_class: "?", use_shell: false, argv: ["git", "maintenance"] }), ended(66), exit(1))],
    ["a local repository that is missing, where sh ran", trace(fetched, line("cmd_name", { name: "upload-pack", hierarchy: "fetch/upload-pack" }, BELOW), exit(128, BELOW), exit(128))],
    ["an ssh repository", trace(line("child_start", { child_id: 0, child_class: "transport/ssh", use_shell: true, argv: ["ssh", "git@example.invalid"] }), exit(128))],
    ["a record cut before git ended", trace(hook, ended(66))],
    ["something that is no record", "{\"event\":\"exit\"\n[]\nnull\n"],
  ])("says nothing about %s", (_case, text) => {
    expect(gitFailedWithoutSh(text)).toBeUndefined();
  });
});

describe("the record of a run", () => {
  let home = "";
  beforeEach(() => { home = mkdtempSync(join(tmpdir(), "ave-git-children-")); });
  afterEach(() => cleanupTmpDir(home));
  const recorded = (text: string): string => {
    const file = gitChildTrace(home, {})?.file ?? "";
    writeFileSync(file, text);
    return file;
  };

  it("is read after a failure only, and not when it is missing or too large", () => {
    expect(gitShNotStarted(recorded(HOOK_NOT_STARTED), 1)).toBe("probable");
    expect(gitShNotStarted(recorded(HOOK_NOT_STARTED), 0)).toBeUndefined();
    expect(gitShNotStarted(join(home, "none"), 1)).toBeUndefined();
    expect(gitShNotStarted(recorded(HOOK_NOT_STARTED + " ".repeat(1024 * 1024)), 1)).toBeUndefined();
  });

  it("keeps a target the person set", () => {
    expect(gitChildTrace(home, { Git_Trace2_Event: "D:\\own\\trace.json" })).toBeUndefined();
  });
});
