import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { findsSshOfGitRuntime, gitChildTrace, gitFailedWithoutSh, gitShNotStarted, gitWithoutShText, type GitWithoutSh } from "../git-sh-not-started.js";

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

describe("git's ssh", () => {
  const GIT = "C:\\Program Files\\Git";
  const WINDOWS = "C:\\Windows\\System32\\OpenSSH";
  const HOME_BIN = "C:\\Users\\example\\AppData\\Local\\ai.agent-connector.ave\\mxc-runtime\\homes\\ave-sandbox-home-ede67a62f362\\bin";
  // The PATH git recorded in the container, and the one the run got. The end of both is cut.
  const HOST = ["C:\\Users\\example\\bin", `${GIT}\\ucrt64\\bin`, `${GIT}\\usr\\local\\bin`, `${GIT}\\usr\\bin`, "C:\\Program Files\\OpenSSH", "C:\\Windows\\system32", WINDOWS, `${GIT}\\cmd`].join(";");
  const within = (host: string): string => `C:/Program Files/Git/ucrt64/libexec/git-core;${HOME_BIN};${GIT}\\ucrt64\\bin;${GIT}\\usr\\bin;${host}`;
  const WITHIN = within(HOST);
  const files = new Set([`${GIT}\\usr\\bin\\ssh.exe`, `${GIT}\\usr\\bin\\msys-2.0.dll`, `${WINDOWS}\\ssh.exe`, "D:\\own\\ssh"].map(file => file.toLowerCase()));
  const needsRuntime = (host: string) => (path: string): boolean => findsSshOfGitRuntime(path, host, file => files.has(file), HOME_BIN);
  const path = (value: string, sid = SID): string => line("def_param", { scope: "command", param: "PATH", value }, sid);
  const ssh = (program: string, service: string, shell = false, sid = SID): string => line("child_start",
    { child_id: 0, child_class: "transport/ssh", use_shell: shell, argv: [program, "git@example.test", `git-${service}-pack '/remote.git'`] }, sid);

  it.each<[string, string]>([
    ["push", trace(path(WITHIN), ssh("ssh", "receive"), exit(128))],
    ["push with Windows' OpenSSH first on the PATH of the run, which git puts its own before", trace(path(within(`${WINDOWS};${HOST}`)), ssh("ssh", "receive"), exit(128))],
    ["fetch, clone and ls-remote", trace(path(WITHIN), ssh("ssh", "upload"), exit(128))],
    ["pull, which starts a fetch", trace(path(WITHIN), line("child_start", { child_id: 0, child_class: "?", use_shell: false, argv: ["git", "fetch"] }),
      path(`C:/Program Files/Git/ucrt64/libexec/git-core;${WITHIN}`, BELOW), ssh("ssh", "upload", false, BELOW), exit(128, BELOW), ended(128), exit(1))],
  ])("is named as the cause for %s", (_case, text) => {
    expect(gitFailedWithoutSh(text, needsRuntime(HOST))).toBe("ssh");
  });

  it.each<[string, string, string?]>([
    ["a push that worked", trace(path(WITHIN), ssh("ssh", "receive"), ended(0), exit(0))],
    ["Windows' OpenSSH that was refused, first where MSYSTEM is set", trace(path(`C:/Program Files/Git/ucrt64/libexec/git-core;${WINDOWS};${HOST}`), ssh("ssh", "receive"), exit(128))],
    ["an ssh the person named", trace(path(WITHIN), ssh("D:\\own\\wssh.cmd", "receive"), exit(128))],
    ["an ssh command of the person", trace(path(WITHIN), ssh("ssh", "receive", true), exit(128))],
    ["an ssh that ended by itself", trace(path(WITHIN), ssh("ssh", "receive"), ended(255), exit(128))],
    ["a record without git's PATH", trace(ssh("ssh", "receive"), exit(128))],
    ["a folder first that only the command added", trace(path(`D:\\added;${WITHIN}`), ssh("ssh", "receive"), exit(128))],
    ["a script named ssh first", trace(path(`D:\\own;${WITHIN}`), ssh("ssh", "receive"), exit(128)), `D:\\own;${HOST}`],
  ])("is not named for %s", (_case, text, host = HOST) => {
    expect(gitFailedWithoutSh(text, needsRuntime(host))).toBeUndefined();
  });

  it("is found below the Git whose cmd folder alone is on the PATH", () => {
    const wrapped = `C:/Program Files/Git/ucrt64/libexec/git-core;${GIT}\\ucrt64\\bin;${GIT}\\usr\\bin;C:\\Users\\example\\bin;${GIT}\\cmd`;
    expect(needsRuntime(`${WINDOWS};${GIT}\\cmd`)(wrapped)).toBe(true);
  });

  it("is found behind the bin of the run's home, which git puts first, only while that does not exist", () => {
    const isFile = (file: string): boolean => files.has(file);
    expect(findsSshOfGitRuntime(WITHIN, HOST, isFile, HOME_BIN)).toBe(true);
    expect(findsSshOfGitRuntime(WITHIN, HOST, isFile)).toBe(false);
  });

  it("is looked up once, in each folder once, however long the record is", () => {
    const many = (text: string, count: number): string[] => Array.from({ length: count }, () => text);
    const asked: string[] = [];
    const lookup = (gitPath: string): boolean => findsSshOfGitRuntime(gitPath, `${WINDOWS};${GIT}\\cmd`, file => { asked.push(file); return false; });
    const long = path(many(`${WINDOWS};${WINDOWS.toUpperCase()}\\`, 500).join(";"));
    expect(gitFailedWithoutSh(trace(long, ...many(trace(ssh("ssh", "receive"), exit(128)), 500)), lookup)).toBeUndefined();
    expect(asked).toHaveLength(2);
    expect(gitFailedWithoutSh(trace(path(WITHIN), ssh("ssh", "receive"), exit(128), path(HOST), ssh("ssh", "receive"), exit(128)), lookup)).toBeUndefined();
    expect(asked).toHaveLength(2);
  });

  it("is looked for in no folder that the run alone names", () => {
    const asked: string[] = [];
    for (const first of ["\\\\server\\share", "D:\\added", "own"]) findsSshOfGitRuntime(`${first};${WITHIN}`, HOST, file => { asked.push(file); return false; });
    expect(asked).toEqual([]);
  });
});

// Recorded from the same git against a made-up server on 127.0.0.1, with made-up helpers. The helper's exit code 66 is the one a container recorded for it.
describe("git's sign-in over https", () => {
  const ADDRESS = "https://example.test/remote.git";
  const DASHED = `${SID}/20270101T000000.000002Z-H00000000-P00000002`;
  const HTTP = `${DASHED}/20270101T000000.000003Z-H00000000-P00000003`;
  const MANAGER = "git credential-manager";
  const started = line("child_start", { child_id: 0, child_class: "remote-https", use_shell: false, argv: ["git", "remote-https", ADDRESS, ADDRESS] })
    + `\n${line("child_start", { child_id: 0, child_class: "dashed", use_shell: false, argv: ["git-remote-https", ADDRESS, ADDRESS] }, DASHED)}`;
  const helper = (code: number, command = MANAGER, action = "get", id = 0): string => [
    line("child_start", { child_id: id, child_class: "?", use_shell: true, argv: [`${command} ${action}`] }, HTTP),
    line("child_exit", { child_id: id, pid: 1000, code, t_rel: 0.065146 }, HTTP)].join("\n");
  const error = (msg: string, fmt: string): string => line("error", { msg, fmt }, HTTP);
  const noPrompt = error("could not read Username for 'https://example.test': terminal prompts disabled", "could not read %s%s");
  const noAnswer = error("could not read Username for 'https://example.test': No such file or directory", "could not read %s%s");
  const refused = error(`Authentication failed for '${ADDRESS}/'`, "Authentication failed for '%s'");
  const forbidden = error(`unable to access '${ADDRESS}/': The requested URL returned error: 403`, "unable to access '%s': %s");
  const failed = [exit(128, HTTP), line("child_exit", { child_id: 0, pid: 1000, code: 128 }, DASHED), exit(128, DASHED), exit(128)];
  const prompt = (code: number): string => [
    line("child_start", { child_id: 1, child_class: "?", use_shell: false, argv: ["bash", "-c", "cat >/dev/tty && read -r line </dev/tty && echo \"$line\""] }, HTTP),
    line("child_exit", { child_id: 1, pid: 1000, code }, HTTP)].join("\n");

  it.each<[string, string]>([
    ["a helper that did not start", trace(started, helper(66), noPrompt, ...failed)],
    ["a helper of another program", trace(started, helper(66, "'C:/Program Files/GitHub CLI/gh.exe' auth git-credential"), noPrompt, ...failed)],
    ["two helpers that did not start", trace(started, helper(66), helper(66, "git credential-madeup", "get", 1), noPrompt, ...failed)],
    ["a question to the person that did not start either", trace(started, helper(66), prompt(66), noAnswer, ...failed)],
    ["git told not to ask", trace(started, helper(66), error("unable to get password from user", "unable to get password from user"), ...failed)],
    ["a helper that only the person's own settings name, which the isolation does not show", trace(started, noPrompt, ...failed)],
    ["a password for a name in the address", trace(started, error("could not read Password for 'https://alice@example.test': terminal prompts disabled", "could not read %s%s"), ...failed)],
  ])("is named as the cause for %s", (_case, text) => {
    expect(gitFailedWithoutSh(text)).toBe("sign-in");
  });

  it.each<[string, string]>([
    ["a sign-in the server refused", trace(started, helper(0), helper(0, MANAGER, "erase", 1), refused, ...failed)],
    ["a sign-in that may not write", trace(started, helper(0), forbidden, ...failed)],
    ["a sign-in in the address that the server refused", trace(started, helper(66, MANAGER, "erase"), refused, ...failed)],
    ["a sign-in that came another way and was refused", trace(started, helper(66), forbidden, ...failed)],
    ["a helper that ran and knew no sign-in", trace(started, helper(1), noPrompt, ...failed)],
    ["a public fetch that worked", trace(started, exit(0, HTTP), exit(0, DASHED), exit(0))],
    ["a server that cannot be reached", trace(started, error(`unable to access '${ADDRESS}/': CONNECT tunnel failed, response 502`, "unable to access '%s': %s"), ...failed)],
    ["a record cut before git ended", trace(started, helper(66), noPrompt)],
  ])("is not named for %s", (_case, text) => {
    expect(gitFailedWithoutSh(text)).toBeUndefined();
  });
});

it.each<[GitWithoutSh, string, open: string, attendedOnly: string, nobody: string]>([
  ["ssh", "gitNeedsSsh", "gitSignInOnHost", "gitSignInUnavailable", "gitSignInUnavailable"],
  ["sign-in", "gitNeedsSavedSignIn", "gitSignInOnHost", "gitSignInUnavailable", "gitSignInUnavailable"],
  ["proven", "gitNeedsSh", "gitShThroughBash", "gitShThroughBash", "gitShNobodyThere"],
  ["probable", "gitProbablyNeedsSh", "gitShThroughBash", "gitShThroughBash", "gitShNobodyThere"],
])("names the cause and the way that is open for %s", (kind, cause, open, attendedOnly, nobody) => {
  expect([gitWithoutShText(kind, true, true), gitWithoutShText(kind, true, false), gitWithoutShText(kind, false, false)])
    .toEqual([open, attendedOnly, nobody].map(way => [`sandboxPolicy.${cause}`, `sandboxPolicy.${way}`]));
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
    expect(gitShNotStarted(recorded(HOOK_NOT_STARTED + " ".repeat(256 * 1024)), 1)).toBeUndefined();
  });

  it.runIf(process.platform === "win32")("names git's ssh from the files on the disk, and not once the run made a bin in its home", () => {
    const git = join(home, "Git");
    mkdirSync(join(git, "usr", "bin"), { recursive: true });
    for (const name of ["ssh.exe", "msys-2.0.dll"]) writeFileSync(join(git, "usr", "bin", name), "");
    const text = trace(line("def_param", { param: "PATH", value: [join(git, "ucrt64", "libexec", "git-core"), join(home, "bin"), join(git, "usr", "bin")].join(";") }),
      line("child_start", { child_id: 0, child_class: "transport/ssh", use_shell: false, argv: ["ssh", "git@example.test"] }), exit(128));
    expect(gitShNotStarted(recorded(text), 1, join(git, "cmd"))).toBe("ssh");
    mkdirSync(join(home, "bin"));
    expect(gitShNotStarted(recorded(text), 1, join(git, "cmd"))).toBeUndefined();
  });

  it("keeps a target the person set", () => {
    expect(gitChildTrace(home, { Git_Trace2_Event: "D:\\own\\trace.json" })).toBeUndefined();
  });
});
