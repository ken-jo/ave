import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";

import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { configureHostResources } from "../../main/host-resources.js";
import { inspectPowerShellPermissionPaths, parsePowerShellCommand, powerShellStartedCommands } from "../../permissions/rules/powershell-exfiltration.js";
import { cmdTextPrograms } from "../../shared/windows-native-command-operands.js";
import * as powerShellInstallation from "../../shared/powershell-executable.js";
import * as powerShellStartup from "../../shared/powershell-startup-policy.js";
import { win32SystemBinary } from "../../shared/windows-system-path.js";
import { findPowerShellAstPathViolation, findPowerShellCommandPathViolation, type PowerShellAstSummary } from "../shell-tools.js";

describe.runIf(process.platform === "win32")("switches of Windows programs in PowerShell", () => {
  let root = "";
  beforeAll(() => {
    configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
    root = realpathSync(mkdtempSync(join(tmpdir(), "windows-switches-")));
  });
  afterAll(() => cleanupTmpDir(root));

  /** A word starting with `$` stands for a value known only when the command runs. */
  const check = ([name = "", ...words]: readonly string[]) => {
    const summary: PowerShellAstSummary = { errors: [], unsupported: [], members: [], redirections: [], commands: [{ name, text: name,
      arguments: [name, ...words].map((word) => word.startsWith("$") ? { kind: "dynamic" as const, text: word } : { kind: "literal" as const, text: word, value: word }) }] };
    return findPowerShellAstPathViolation(summary, root, root, [], true);
  };

  it.each([
    ["cmd", "/c", "npm", "test"], ["cmd.exe", "/C", "npm test"], ["cmd", "/d", "/s", "/c", "npm run build"], ["cmd", "/c", "cmd", "/c", "npm", "test"],
    ["cmd", "/c", "echo hi > .\\x"], ["cmd", "/c", "type src\\a.txt & echo done"], ["cmd", "/c", "type a.txt | findstr /i word"], ["cmd", "/c", "npm test 2>nul"], ["cmd", "/c", "npm test >nul 2>nul & echo done"], ["cmd", "/c", "dir /b | findstr /i /v word"],
    ["cmd", "/c", "dir", "/b"], ["cmd", "/c", "dir/b src"], ["cmd", "/c", "copy /y a b"], ["cmd", "/c", "type \"my notes\\a.txt\""],
    ["tree", "/F"], ["tree", "src", "/f", "/a"], ["where.exe", "/r", ".", "a.js"], ["findstr", "/i", "/n", "word", "a.txt"], ["findstr", "/c:two words", "a.txt"],
    ["tasklist", "/fi", "IMAGENAME eq a.exe"], ["robocopy", "a", "b", "/NFL", "/R:1"], ["xcopy", "a", "b", "/i", "/y"], ["ipconfig", "/all"], ["whoami", "/groups"],
  ])("runs %s %s %s %s %s", (...command) => expect(check(command)).toBeNull());

  it.each([
    // Real paths, switches that carry one and switches the program does not have.
    ["cmd", "/c", "type", "/temp/x"], ["cmd", "/c", "type", "\\x"], ["cmd", "/c", "type", "..\\x"], ["cmd", "/temp", "/c", "npm"], ["cmd", "/c/Users"],
    ["tree", "/c/Users"], ["tree", "/temp/x"], ["tree", "/temp"], ["tree", "\\x"], ["tree", "D:\\x", "/f"], ["tree", "..", "/f"], ["where.exe", "/r", "..", "a.js"],
    ["findstr", "/g:..\\x", "a.txt"], ["findstr", "/d:..", "word", "a.txt"], ["robocopy", "a", "b", "/log:..\\x"], ["robocopy", "a", "..\\b", "/l"], ["xcopy", "a", "b", "/exclude:..\\x"],
    ["link", "/OUT:..\\x"], ["node", "/c"], ["cat", "/f"], [".\\tree", "/f"], ["dir", "/b"], ["robocopy", "a", "b", "/mir"], ["tasklist", "/s", "server"],
    // Text that cmd runs.
    ["cmd", "/c", "echo hi > ..\\x"], ["cmd", "/c", "echo hi >..\\x"], ["cmd", "/c", "type ..\\x"], ["cmd", "/c", "type a ..\\..\\x"], ["cmd", "/c", "type..\\x"], ["cmd", "/c", "type .\".\\x\""],
    ["cmd", "/c", "copy a+..\\x b"], ["cmd", "/c", "type,..\\x"], ["cmd", "/c", "npm test&type \\x"], ["cmd", "/c", "(type ..\\x)"], ["cmd", "/c", "cmd /c type ..\\x"], ["cmd", "/c", "cmd", "/c", "type ..\\x"],
    ["cmd", "/c", "type", "%USERPROFILE%\\x"], ["cmd", "/c", "type %USERPROFILE%\\x"], ["cmd", "/c", "type .^.\\x"], ["cmd", "/c", "type", "$x"],
    ["cmd", "/c", "node -e \"require('fs').readFileSync('../x')\""], ["cmd", "/c", "npm test 2>nul\\..\\..\\x"], ["cmd", "/c", "findstr /i a b & type /i"], ["cmd", "/c", "type a.txt | findstr /i word ..\\x"],
    ["cmd", "/c", "powershell -enc AAAA"], ["cmd", "/c", "powershell", "-EncodedCommand", "AAAA"], ["cmd", "/c", "type a | powershell"], ["cmd", "/c", "sudo npm test"], ["cmd", "/c", "start npm test"],
    ["cmd", "/c", "if exist a powershell -enc AAAA"], ["cmd", "/c", "call powershell -enc AAAA"],
    ["cmd", "/c", "cd sub && type a"], ["cmd", "/c", "cd.."], ["cmd", "/c", "pushd sub & type a"], ["cmd", "/c", "findstr /s word a.txt"], ["cmd", "/c", "findstr", "-s", "word", "a.txt"],
    ["cmd", "/c", "xcopy a b /e"], ["cmd", "/c", "robocopy a b -e"], ["cmd", "/c", "rd /s /q sub"], ["cmd", "/c", "del /q a"], ["cmd", "/c", "start /d .. a"], ["cmd", "/k", "npm test"], ["cmd", "/v:on", "/c", "type a"],
  ])("keeps %s %s %s %s %s", (...command) => expect(check(command)).not.toBeNull());

  it("names the file outside the project, not the switch", () => {
    expect(check(["cmd", "/c", "echo hi > ..\\x"])).toMatchObject({ kind: "sandbox-boundary", candidate: "..\\x" });
  });

  it("reads a redirection of cmd as PowerShell hands it over", async () => {
    const pinned = vi.spyOn(powerShellStartup, "isPowerShellStartupPinned").mockReturnValue(true);
    // An elevated runner trusts no installation of its own accord.
    const installation = vi.spyOn(powerShellInstallation, "resolveTrustedPowerShellExecutable")
      .mockReturnValue({ executable: win32SystemBinary("WindowsPowerShell/v1.0/powershell.exe"), kind: "windows-powershell" });
    onTestFinished(() => { installation.mockRestore(); pinned.mockRestore(); });
    const read = (command: string) => findPowerShellCommandPathViolation(command, root, root, [], true);
    expect(await read('cmd /c "echo hi > .\\x"')).toBeNull();
    expect(await read('cmd /c "echo hi > ..\\neighbour\\x"')).toMatchObject({ kind: "sandbox-boundary", reason: expect.stringContaining("outside the sandbox boundary") });
    expect(await read("cmd /c npm test")).toBeNull();
  });

  describe("a program's name that cmd ends at a slash", () => {
    it.each([
      ["node/temp/x.js", "node /temp/x.js"], ["python/temp/x.py", "python /temp/x.py"], ["more/temp/x", "more /temp/x"], ["node.exe/temp/x.js a", "node.exe /temp/x.js a"],
      ["powershell/enc AAAA", "powershell /enc AAAA"], ["taskkill/im node.exe", "taskkill /im node.exe"], ["findstr/s word a.txt", "findstr /s word a.txt"],
      ["robocopy/mir a b", "robocopy /mir a b"], ["sudo/x a", "sudo /x a"], ["echo a & node/temp/x.js", "echo a & node /temp/x.js"], ["(@node/temp/x.js)", "(@node /temp/x.js)"],
      ["cmd/c node/temp/x.js", "cmd /c node /temp/x.js"], ["cmd /c cmd /c powershell/enc AAAA", "cmd /c cmd /c powershell /enc AAAA"],
    ])("refuses %s as it refuses %s", (glued, spaced) => {
      expect(check(["cmd", "/c", spaced])).not.toBeNull();
      expect(check(["cmd", "/c", glued])?.reason.replaceAll(glued, spaced)).toBe(check(["cmd", "/c", spaced])?.reason);
      expect(check(["cmd", "/c", ...glued.split(" ")])).not.toBeNull();
      const shown = (text: string) => inspectPowerShellPermissionPaths(`cmd /c "${text}"`, root).paths.map(({ lexical, effect }) => [lexical, effect]);
      expect(shown(glued)).toEqual(shown(spaced));
      const started = (text: string) => powerShellStartedCommands(parsePowerShellCommand(`cmd /c "${text}"`));
      expect(started(glued)?.slice(1)).toEqual(started(spaced)?.slice(1));
    });

    // Every way to start the text leads to the same card, the same started programs and the same check.
    it.each([["/r"], ["/d/c"], ["/s/c"], ["/d /s /r"], ["/C"]])("reads the text behind cmd %s", (switches) => {
      for (const text of ["type ..\\x", "type src\\a.txt", "cd /d src && type a.txt", "set A=1&& type ..\\x"]) {
        const shown = (line: string) => inspectPowerShellPermissionPaths(line, root).paths.map(({ lexical, effect }) => [lexical, effect]);
        expect(shown(`cmd ${switches} "${text}"`)).toEqual(shown(`cmd /c "${text}"`));
        const started = (line: string) => powerShellStartedCommands(parsePowerShellCommand(line))?.slice(1);
        expect(started(`cmd ${switches} "${text}"`)).toEqual(started(`cmd /c "${text}"`));
        expect(check(["cmd", ...switches.split(" "), text])).toEqual(check(["cmd", "/c", text]));
      }
    });

    it.each([["/d/c"], ["/r"], ["/s/r"]])("judges the command behind cmd %s", (switches) => {
      expect(check(["cmd", switches, "dir"])).toBeNull();
      expect(check(["cmd", switches, "type ..\\x"])).not.toBeNull();
      expect(check(["cmd", switches, "type", "..\\x"])).not.toBeNull();
      expect(check(["cmd", `${switches} type ..\\x`])).not.toBeNull();
    });

    it.each([["/k"], ["/v:on /c"], ["//c"], ["/temp /c"], ["word /c"]])("keeps cmd %s", (switches) => expect(check(["cmd", ...switches.split(" "), "npm test"])).not.toBeNull());

    it("reads many delimiters in a row in step with their number", () => {
      const from = performance.now();
      cmdTextPrograms([`x${" ,".repeat(50_000)}`]);
      expect(performance.now() - from).toBeLessThan(1_000);
    });

    it.each([["tasklist/v"], ["findstr/i word a.txt"], ["dir/b src"], ["cmd/c npm test"]])("runs %s", (text) => expect(check(["cmd", "/c", text])).toBeNull());

    it.each([[">nul powershell -enc AAAA"], ["2>nul node /temp/x.js"], ["src\\tool.exe/temp/x"], ["./tool/temp/x"],
      ["\"C:\\a b\\node.exe\"/temp/x"], ["no\"de\"/temp/x"], ["if 1==1 node/temp/x.js"], ["if exist a node/temp/x.js"], ["start node/temp/x.js"], ["call node/temp/x.js"],
      ["cmd /cnode/temp/x.js"], ["cmd /s /c node/temp/x.js"], ["cmd.exe/d/s/c node/temp/x.js"], ["C:/a/node.exe/temp/x"],
      // cmd starts the whole path when that file exists.
      ["C:\\Windows\\System32\\WindowsPowerShell\\v1.0/powershell -enc AAAA"], ["tools\\bin/powershell -enc AAAA"], ["C:\\Windows\\System32/taskkill /im node.exe"],
      ["tools\\findstr/i word a.txt"], ["\"findstr/i\" word a.txt"], ["cmd /c \"C:\\a b\\node.exe\"/temp/x"], ["\"C:\\a b\"\\node/temp/x"], ["\"tasklist/v\""]])("keeps %s", (text) => expect(check(["cmd", "/c", text])).not.toBeNull());
  });

  describe("words that are names for a native program", () => {
    beforeAll(() => {
      writeFileSync(join(root, "kept.txt"), "");
      mkdirSync(join(root, "test"));
      symlinkSync(realpathSync(tmpdir()), join(root, "PROGRA~1"), "junction");
    });

    it.each([
      ["npm", "run", "build:web"], ["pnpm", "run", "test:unit", "--", "--watch=false"], ["cmd", "/c", "npm run build:web"], ["cmd", "/c", "npm", "run", "test:unit"],
      ["git", "diff", "HEAD~1"], ["git", "log", "HEAD~3..HEAD~1"], ["git", "show", "HEAD~2:src/a.ts"], ["git", "log", "main..dev"], ["cmd", "/c", "git diff HEAD~1"],
      ["git", "commit", "-m", "fix: one thing."], ["podman", "pull", "image:tag"], ["nc", "localhost:8080"], ["pytest", "kept.txt::TestCase"],
    ])("runs %s %s %s %s %s", (...command) => expect(check(command)).toBeNull());

    it.each([
      "C:x", "c:/x", "@C:x", "kept.txt:stream", "me@host:a", "web:..\\..\\x", "web:a\\..\\..\\x", "..\\web:x", "web:\\x", "web:C:x", "~\\x", "~/x", "~", "web:~\\x", "PROGRA~1", "PROGRA~1\\x", "PROGRA~1:x", "web:PROGRA~1\\x",
      "file:..\\x", "shell:startup", "::{0}", "\\\\?\\C:\\x", "//server/share", "/c/x", "name=kept.txt:stream", "name=..\\x", "-opt:..\\x", "web::$DATA", "HEAD:.git/config", "HEAD:.git\\hooks\\x", "fix: see ..\\x",
    ])("keeps %s, bare and in cmd text", (word) => {
      expect(check(["tool", word])).not.toBeNull();
      expect(check(["cmd", "/c", "tool", word])).not.toBeNull();
    });

    it.each([["Get-Content", "web:x"], ["Get-Content", "HEAD~1"], ["Get-Content", "~"], [".\\run.ps1", "env:x"], ["Use-Tool", "env:x"]])("keeps PowerShell's own reading for %s %s", (...command) =>
      expect(check(command)).not.toBeNull());
  });
});

describe.runIf(process.platform !== "win32")("a colon in a file name outside Windows", () => {
  it("judges the whole name, which may be a link out of the project", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "colon-names-")));
    onTestFinished(() => cleanupTmpDir(root));
    symlinkSync("/", join(root, "web:x"));
    const summary: PowerShellAstSummary = { errors: [], unsupported: [], members: [], redirections: [], commands: [{ name: "tool", text: "tool web:x",
      arguments: ["tool", "web:x"].map((text) => ({ kind: "literal" as const, text, value: text })) }] };
    expect(findPowerShellAstPathViolation(summary, root, root, [], true)).not.toBeNull();
  });
});
