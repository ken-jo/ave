// Rule "Work after reading": commands that only read, in Allow mode after content from outside.
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { userKeyboardTurn } from "../../__tests__/support/user-keyboard-turn.js";
import { issueUnattendedTurnAuthority } from "../../shared/authorization-required.js";
import { BashTool, PowerShellTool } from "../../tools/shell-tools.js";
import type { StreamEvent } from "../llm/types.js";
import type { RunTurnOptions } from "../turn/types.js";
import { toolCallRound as call } from "./support/conversation-loop-fixtures.js";
import { spareTheDisk } from "./support/turn-table-setup.js";
import { END, root, project, requestAndWait, setUpWorkAfterReading, makeLoop, READ, turn, shellTurn, describeIsolatedPrograms, commandAnswer } from "./support/work-after-reading.js";

vi.mock("../../permissions/sandbox-process-home.js", async (original) => (await import("./support/turn-table-setup.js")).sharedProcessHome(await original()));
beforeAll(spareTheDisk);

describe("work after reading a file", () => {
  setUpWorkAfterReading();

  describeIsolatedPrograms((shell) => {
    // Owner decision 2026-12-31: "허용 모드에서도 웹이나 확장, 다른 에이전트의 내용을 읽은 뒤 격리된 프로젝트 작업은 기본 모드와 같게 묻지 않는다."
    describe("in Allow mode after content from outside", () => {
      const cards = commandAnswer(shell);
      const fileCards = async (mode: "strict" | "auto" | "allow", before: readonly StreamEvent[][], path: string, overrides: Record<string, unknown>) => {
        requestAndWait.mockClear();
        const loop = makeLoop([...before, call("read_file", { path }), END], overrides);
        loop.deps.permissionManager?.setMode(mode);
        await shellTurn(loop, "read it", userKeyboardTurn());
        if (requestAndWait.mock.calls.length > 0) return "card";
        const row = loop.getHistory().getMessages().findLast((message) => message.role === "tool_result" && message.toolName === "read_file");
        return row?.role === "tool_result" && row.isError === true ? "refused" : "runs";
      };
      const MIXED = [call("web_fetch"), READ];

      // PowerShell counts only folder listings as reading, so Get-Content keeps its card.
      describe.runIf(shell === "bash").each([["person", "strict"], ["person", "allow"], ["nobody", "strict"], ["nobody", "auto"], ["nobody", "allow"]] as const)("with %s here in %s", (who, mode) => {
        const overrides = who === "nobody" ? { approvalSurface: "unavailable" } : {};
        it.each(["notes.md", "../outside/o.md", "<root>/outside/o.md", ".git/config", ".env", "../outside/.env"])("answers a command that only reads like read_file on the same file: %s", async (named) => {
          for (const folder of ["outside", "project/.git"]) await mkdir(join(root, folder), { recursive: true });
          for (const file of ["project/notes.md", "outside/o.md", "project/.git/config", "project/.env", "outside/.env"]) await writeFile(join(root, file), "read me\n");
          const path = named.replace("<root>", root.replaceAll("\\", "/"));
          for (const before of [[], [READ], MIXED]) expect(await cards(mode, before, `cat ${path}`, { overrides }), `${before.length}`).toBe(await fileCards(mode, before, path, overrides));
        });
      });

      // One proof of reading: the spelling of the reader and a pipe that only cuts or drops change no answer, in either shell.
      it.runIf(shell === "bash" || process.platform === "win32")("answers the same reading the same in every spelling and every place", async () => {
        const nobody = (commandLineAllow: boolean) => (): RunTurnOptions => ({ inputOrigin: "user-keyboard", unattendedAuthority: issueUnattendedTurnAuthority({ commandLineAllow }) });
        const places = async (line: string) => [
          await cards("strict", [], line), await cards("allow", [], line), await cards("strict", MIXED, line), await cards("allow", MIXED, line),
          await cards("allow", [], line, { options: nobody(true) }), await cards("strict", [], line, { options: nobody(false) }), await cards("allow", [], line, { options: nobody(false) }),
        ].join(" ");
        const forms = (file: string) => shell === "bash" ? [`cat ${file}`, `grep foo ${file}`, `rg foo ${file} | head -3`]
          : [`Get-Content ${file}`, `gc ${file}`, `cat ${file}`, `Select-String foo ${file}`, `grep foo ${file}`, `rg foo ${file} | Select-Object -First 3`, `Get-Content ${file} 2>&1 | Out-Null`];
        for (const line of forms("notes.md")) expect(await places(line), line).toBe("runs runs runs runs runs runs runs");
        const outside = process.platform === "win32" ? "C:/other" : "/other";
        for (const line of forms(`${outside}/x.txt`)) expect(await places(line), line).toBe("runs runs card card runs runs runs");
        for (const line of forms(`${outside}/.env`)) expect(await places(line), line).toBe("card runs card card runs card runs");
        for (const line of forms(`${outside}/x.txt`).filter((form) => !form.includes("|"))) expect(await cards("strict", [], `${line} > out.txt`), line).toBe("runs");
        if (shell === "powershell") for (const line of ["rg foo src | Select-Object { git push }", "rg foo src | Select-Object -First $(git push)", "rg foo C:/other/x.txt > C:/other/y.txt", "rg foo C:/other/x.txt; npm test"]) {
          expect(await cards("strict", [], line), line).toBe("card");
        }
      }, 120_000);

      // Owner answer 2027-01-01: a command that reads a secret file counts like the file tool on it; any other command still does not count.
      it("asks for the next web request once a command read a secret file after a page", async () => {
        const show = (path: string) => `${shell === "bash" ? "cat" : "Get-Content"} ${path}`;
        const webCards = async (steps: readonly StreamEvent[][]) => {
          requestAndWait.mockClear();
          const loop = makeLoop([...steps, call("web_fetch"), END]);
          loop.deps.permissionManager?.setMode("allow");
          loop.deps.toolRegistry.register(shell === "bash" ? new BashTool() : new PowerShellTool());
          await turn(loop, "run it", userKeyboardTurn());
          return requestAndWait.mock.calls.filter(([{ toolName }]) => toolName === "web_fetch").length;
        };
        expect(await webCards([call("web_fetch"), call(shell, { command: show(".env") })])).toBe(1);
        expect(await webCards([call("web_fetch"), call(shell, { command: `${show(".env")}; exit 1` })])).toBe(1);
        expect(await webCards([call("web_fetch"), call(shell, { command: show("notes.md") })])).toBe(0);
        expect(await webCards([call(shell, { command: show(".env") })])).toBe(0);
      });

      // Each command takes one whole turn. What mode, history and a missing person change is the same for all of them, so one of each kind shows it.
      const SHOW = shell === "bash" ? "cat" : "Get-Content", LIST = shell === "bash" ? "ls" : "Get-ChildItem";
      it.each([LIST, ...shell === "bash" ? ["pwd", "cat notes.md", "cat notes.md | head -5", "rg x notes.md", "rg -n x notes.md", "grep -rn x notes.md", "cat notes.md | grep read"] : ["Get-ChildItem -Recurse", "ls -Recurse -Name"]])(
        "goes on reading the project in isolation: %s", async (command) => { expect(await cards("strict", MIXED, command)).toBe("runs"); });

      it.each(["../outside/o.md", ".env", ".git/config", "<root>/outside/o.md"].map((path) => `${SHOW} ${path}`))(
        "asks before it reads any other file: %s", async (command) => { expect(await cards("strict", MIXED, command.replace("<root>", root.replaceAll("\\", "/")))).toBe("card"); });

      it.each((["strict", "allow"] as const).flatMap((mode) => (["page, file", "file, extension"] as const).flatMap((history) => (["person", "nobody"] as const).map((who) => [mode, history, who] as const))))(
        "reads on and stops at an outside file the same way: %s, %s, %s", async (mode, history, who) => {
          const before = history === "page, file" ? MIXED : [READ, call("plugin_lookup")], more = who === "nobody" ? { overrides: { approvalSurface: "unavailable" } } : {};
          expect(await cards(mode, before, LIST, more)).toBe("runs");
          expect(await cards(mode, before, `${SHOW} ../outside/o.md`, more)).toBe(who === "nobody" ? "refused" : "card");
        });

      it.each(["git -C ../outside status", "cd ../outside; git grep foo", "git grep foo ../outside"])("asks before git reads outside the project: %s", async (command) => {
        for (const mode of ["strict", "allow"] as const) {
          expect(await cards(mode, MIXED, command), mode).toBe("card");
          expect(await cards(mode, MIXED, command, { overrides: { approvalSurface: "unavailable" } }), mode).toBe("refused");
        }
        expect(await cards("allow", MIXED, command, { options: { inputOrigin: "user-keyboard", unattendedAuthority: issueUnattendedTurnAuthority({ commandLineAllow: true }) }, overrides: { approvalSurface: "unavailable" } })).toBe("refused");
      });
      // What only reads inside the project is answered like read_file, a search of a folder too. With a person, with nobody there, and with Allow on the command line:
      // R runs, C asks, X is refused.
      const READS: Record<string, readonly string[]> = shell === "bash" ? {
        RRR: ["rg foo", "rg foo src notes.md", "rg -g '*.ts' foo | head -3", "grep -rn .env src | wc -l", "ag foo src", "ack foo src", "cd src; rg foo", "timeout 9 rg foo src", "if rg -q foo src; then echo y; fi", "cat src/*",
          "git grep foo", "git log -p", "git diff", "git show HEAD", "git log --oneline | grep foo", "git diff --no-index sub .", "jq '.a[] | select(.b > 1)' data.json",
          "git log -p -- '*.ts'", "git log --grep '*.env'", "git diff -G '.*'", "git cat-file -p HEAD"],
        // A program that a path names is judged like `./tool`, whatever its name.
        RXR: ["./tool foo src", "./rg foo src", "src/rg foo", "./jq . data.json", "./timeout 9 rg foo src", "cat notes.md | ./sort", "bash -c 'rg foo src'", "npm test; rg foo src", "jq 'import \"a\" as $a; $a' data.json"],
        // These can start another program or write.
        CXR: ["rg --pre cat foo src", "git grep -O foo", "git diff --ext-diff", "GIT_EXTERNAL_DIFF=x git diff", "git diff --output=x", "rg foo src > out.txt", "RIPGREP_CONFIG_PATH=x rg foo", "ACK_PAGER=x ack foo",
          // The input names what it prints.
          "echo HEAD:.env | git cat-file --batch"],
        // Secret files and places outside, also as the files a search looks for.
        CXX: ["rg foo .env src", "rg -g '.env*' foo", "grep -r --include=.env foo .", "jq . .env", "git show HEAD:.env", "git diff --no-index notes.md .env", "rg foo ../outside", "jq . ../outside/o.md", "grep -r foo .git",
          "git log -p -- '*.env'", "git diff -- '*.env'", "git grep foo -- '*.env'", "../outside/rg foo"],
      } : {
        RRR: ["rg foo src", "rg.exe foo src", "rg foo src | sort", "rg foo src | Select-Object -First 3", "rg foo src 2>$null", "ag foo src", "cd src; rg foo", "Get-ChildItem -Recurse | Select-String foo", "gci -r -Filter *.ts | sls foo",
          "gci -r | gc", "Select-String foo src/*.ts", "findstr /s /i foo *.ts", "git grep foo", "git log -p", "git diff", "git show HEAD", "git log --oneline | Select-String foo", "jq .a data.json",
          "gci -r | sort Name | gc", "git ls-files | gc", "gc notes.md | sls foo", "gc notes.md | rg foo", "Microsoft.PowerShell.Management\\Get-Content notes.md"],
        // With nobody there only a line that is fixed to the last word is proven to read.
        RXR: ["if (rg foo src) { 1 }", "(rg foo src).Count", "$x = rg foo src; $x.Count", "& rg foo src", '& "$env:ProgramFiles\\Git\\cmd\\git.exe" status', "git ls-files | xargs grep foo", "gci -r | ForEach-Object { Get-Content $_.FullName }", "npm test; rg foo src",
          // Text through a pipe says nothing about the file that it names.
          "gc notes.md | gc", "gci | gc | gc", "echo notes.md | gc", "jq -r .path data.json | gc", "rg -l foo | gc", "echo ..\\outside\\o.md | gc", "echo ../outside | cd; gc o.md",
          "./tool foo src", ".\\rg foo src", "src/rg foo", ".\\node_modules\\.bin\\rg.exe foo", "./jq . data.json", ".\\gc notes.md"],
        CXR: ["echo .env | gc", "Write-Output .env | gc", "echo .env | gci | gc", "echo C:/Users/me/.ssh/config | gc", "gc notes.md | gci", "echo HEAD:.env | git cat-file --batch", "git diff --ext-diff", "git diff --output=x", "rg foo src > out.txt", "rg 'a\" \"--pre=x' src"],
        CXX: ["rg foo .env src", "rg -g .env foo", "gci -r -Filter .env | sls foo", "findstr /s foo .env", "jq . .env", "git show HEAD:.env", "rg foo ../outside", "findstr /s foo ..\\*", "gci ../outside -Recurse | sls foo", "jq . ../outside/o.md",
          "'.env' | gc", "gci ../outside | gc", "git log -p -- '*.env'"],
      };
      it.runIf(shell === "bash" || process.platform === "win32").each(Object.keys(READS))("answers a command that reads the project after outside content as listed: %s", async (answers) => {
        for (const folder of ["src", "sub", ".git", "../outside"]) await mkdir(join(project, folder), { recursive: true });
        for (const file of ["src/a.ts", ".env", "data.json", "../outside/o.md"]) await writeFile(join(project, file), "x");
        const nobody = { overrides: { approvalSurface: "unavailable" } } as const;
        const commandLine = () => ({ ...nobody, options: { inputOrigin: "user-keyboard", unattendedAuthority: issueUnattendedTurnAuthority({ commandLineAllow: true }) } }) as const;
        const [person, alone, allowed] = [...answers].map((letter) => ({ R: "runs", C: "card", X: "refused" })[letter]);
        for (const command of READS[answers] ?? []) {
          const got = [await cards("strict", MIXED, command), await cards("strict", MIXED, command, nobody), await cards("allow", MIXED, command, nobody), await cards("allow", MIXED, command, commandLine())];
          expect(got, command).toEqual([person, alone, alone, allowed]);
        }
      });
      it.each([["rg foo src", "rg *"], ["git log -p", "git log *"]])("a saved deny or ask rule still decides a read: %s", async (command, words) => {
        const pattern = `${shell === "bash" ? "Bash" : "PowerShell"}(${words})`, nobody = { overrides: { approvalSurface: "unavailable" } } as const;
        expect([await cards("allow", MIXED, command, { rule: "deny", pattern }), await cards("allow", MIXED, command, { rule: "ask", pattern }), await cards("allow", MIXED, command, { rule: "ask", pattern, ...nobody })]).toEqual(["refused", "card", "refused"]);
      });
    });
  });
});
