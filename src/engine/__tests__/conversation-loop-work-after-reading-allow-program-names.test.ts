// Rule "Work after reading": how a line names or calls its program, in Allow mode after content from outside.
import { beforeAll, describe, expect, it, vi } from "vitest";
import { issueUnattendedTurnAuthority } from "../../shared/authorization-required.js";
import type { StreamEvent } from "../llm/types.js";
import { toolCallRound as call } from "./support/conversation-loop-fixtures.js";
import { spareTheDisk } from "./support/turn-table-setup.js";
import { setUpWorkAfterReading, READ, describeIsolatedPrograms, commandAnswer } from "./support/work-after-reading.js";

vi.mock("../../permissions/sandbox-process-home.js", async (original) => (await import("./support/turn-table-setup.js")).sharedProcessHome(await original()));
beforeAll(spareTheDisk);

describe("work after reading a file", () => {
  setUpWorkAfterReading();

  describeIsolatedPrograms((shell) => {
    // Owner decision 2026-12-31: "허용 모드에서도 웹이나 확장, 다른 에이전트의 내용을 읽은 뒤 격리된 프로젝트 작업은 기본 모드와 같게 묻지 않는다."
    describe("in Allow mode after content from outside", () => {
      const cards = commandAnswer(shell);

      // A program is named the same way for the decision and for saved rules, however the line gives its name.
      describe.runIf(shell === "powershell" && process.platform === "win32").each<[string, readonly ("strict" | "auto" | "allow")[], Parameters<typeof cards>[3]]>([
        ["a person", ["strict", "auto", "allow"], {}],
        ["nobody", ["strict", "auto", "allow"], { overrides: { approvalSurface: "unavailable" } }],
        ["the command line with Allow", ["allow"], { options: () => ({ inputOrigin: "user-keyboard", unattendedAuthority: issueUnattendedTurnAuthority({ commandLineAllow: true }) }) }],
      ])("with %s", (_place, modes, at) => {
        const PROGRAMS = "$env:ProgramFiles";
        it.each([
          [`& "${PROGRAMS}\\GitHub CLI\\gh.exe" pr merge 1`, "gh pr merge 1"], [`& "${PROGRAMS}\\GitHub CLI\\gh.exe" pr create --fill`, "gh pr create --fill"],
          [`& "${PROGRAMS}\\Git\\cmd\\git.exe" push`, "git push"], [`& "${PROGRAMS}\\Git\\cmd\\git.exe" push --force origin main`, "git push --force origin main"],
          [`& "${PROGRAMS}\\Git\\cmd\\git.exe" reset --hard`, "git reset --hard"], [`& "${PROGRAMS}\\nodejs\\npm.cmd" publish`, "npm publish"],
          [`$gh = "${PROGRAMS}\\GitHub CLI\\gh.exe"; & $gh pr merge 1`, "gh pr merge 1"], ['$git = "git"; & $git push', "git push"],
          ["$git = 'C:\\Program Files\\Git\\cmd\\git.exe'; & $git push", "git push"], ["$c = 'git push'; iex $c", "git push"],
          ['powershell -Command "git push origin $b"', "git push origin $b"], ["cmd /c git push origin $b", "git push origin $b"],
          ['cmd /c "git push origin $b"', "git push origin $b"], ['bash -c "git push origin $b"', "git push origin $b"],
          ["& 'C:\\Program Files\\GitHub CLI\\gh.exe' pr merge 1", "gh pr merge 1"],
          ["& 'C:\\Program Files\\GitHub CLI\\gh.exe' pr create --body-file C:/outside/x.md", "gh pr create --body-file C:/outside/x.md"],
          // Project work stays project work.
          [`& "${PROGRAMS}\\nodejs\\npm.cmd" test`, "npm test"], [`& "${PROGRAMS}\\nodejs\\node.exe" build.js`, "node build.js"],
          ["$n = 'node'; & $n build.js", "node build.js"],
          // A name that may have changed is no name.
          ["$git = 'git'; if ($x) { $git = $y }; & $git push", "& $x push"], ["$git = 'git'; Set-Variable git $y; & $git push", "Set-Variable git $y; & $x push"],
        ])("answers %s like %s", async (line, plain) => {
          const answer = (mode: "strict" | "auto" | "allow", before: readonly StreamEvent[][], command: string, rule = {}) => cards(mode, before, command, { ...at, ...rule })
            .catch((error: Error) => { if (error.message !== "Permission judge is not wired") throw error; return "reviewer"; });
          for (const mode of modes) for (const before of [[], [READ], [call("web_fetch")]]) expect(await answer(mode, before, line), `${mode} ${before.length}`).toBe(await answer(mode, before, plain));
          const deny = { rule: "deny", pattern: "PowerShell(git push *)" };
          expect(await answer("allow", [], line, deny)).toBe(await answer("allow", [], plain, deny));
        });
      });

      // `&` behind an assignment or a return calls a program; only behind a command it starts something in the background.
      describe.runIf(shell === "powershell" && process.platform === "win32")("where a called program gives a value", () => {
        const PLACES = { git: "Git\\cmd\\git.exe", gh: "GitHub CLI\\gh.exe", node: "nodejs\\node.exe" };
        const nobody = { overrides: { approvalSurface: "unavailable" } }, push = "PowerShell(git push *)";
        const answers = async (line: string) => {
          const got: string[] = [];
          for (const [mode, at] of [["strict", {}], ["allow", {}], ["allow", nobody], ["allow", { rule: "deny", pattern: push }], ["allow", { rule: "ask", pattern: push }]] as const) got.push(await cards(mode, [], line, at));
          return got.join(" ");
        };
        it.each([
          ["git push", "card runs runs refused card"], ["gh pr merge 1", "card runs runs runs runs"], ["gh pr create --fill", "card runs runs runs runs"],
          ["git status", "runs runs runs runs runs"], ["node build.js", "runs runs runs runs runs"],
        ])("answers every form like %s", async (plain, expected) => {
          const [name = "", ...rest] = plain.split(" "), args = rest.join(" "), place = PLACES[name as keyof typeof PLACES];
          const full = `'C:\\Program Files\\${place}'`, open = `"$env:ProgramFiles\\${place}"`;
          expect(await answers(plain)).toBe(expected);
          const forms = [`& ${full} ${args}`, `$r = & ${full} ${args}`, `$r = & ${open} ${args}`, `$p = ${full}; $r = & $p ${args}`, `$p = ${open}; $r += & $p ${args}`, `$r=& ${name} ${args}`, `$r=& ${full} ${args}`,
            `return & ${name} ${args}`, `return & ${full} ${args}`, `[void](& ${name} ${args})`, `$null = & ${name} ${args}`, `if (& ${name} ${args}) {}`, `$a = $b = & ${full} ${args}`,
            `$h = @{ 'k' = & ${full} ${args} }`, `param($x) $r = & ${full} ${args}`, `foreach ($l in & ${full} ${args}) {}`];
          const got: [string, string][] = [];
          for (const form of forms) got.push([form, await answers(form)]);
          expect(got).toEqual(forms.map((form) => [form, expected]));
        }, 240_000);

        it("counts the file of a program as its own, and a file it is given as read", async () => {
          const node = "'C:\\Program Files\\nodejs\\node.exe'", gh = "'C:\\Program Files\\GitHub CLI\\gh.exe'";
          const got: Record<string, string> = {}, expected: Record<string, string> = {
            [`& ${node} build.js`]: "runs runs runs runs runs", [`$p = ${node}; & $p build.js`]: "runs runs runs runs runs", [`powershell -Command "& ${node} build.js"`]: "runs runs runs runs runs",
            [`& ${node} C:/other/x.js`]: await answers("node C:/other/x.js"), [`$p = ${node}; & $p C:/other/x.js`]: await answers("node C:/other/x.js"),
            "& 'C:\\other\\helm.bat' uninstall web": "card runs runs runs runs", "$p = 'C:\\other\\helm.bat'; & $p uninstall web": "card runs runs runs runs", "& 'C:\\other\\helm.exe' uninstall web": "card runs runs runs runs",
            "& 'C:\\other\\.env' x": "card runs refused runs runs", "& .git\\hooks\\pre-commit": "card runs runs runs runs",
            [`$p = ${gh}; & $p pr merge 1`]: "card runs runs runs runs", [`$p = ${gh}; & $p pr create --body-file $p`]: "card runs refused runs runs",
            "foreach ($l in git push) {}": "card runs runs refused card", "$a, $b = & git push": "card card refused refused card", "$o.x = & git push": "card card refused refused card",
          };
          for (const line of Object.keys(expected)) got[line] = await answers(line);
          expect(got).toEqual(expected);
        }, 240_000);

        it("keeps the known program when a text it gets speaks of variables", async () => {
          const title = (word: string) => `pr create --title "Fix ${word} handling"`, program = "$gh = \"$env:ProgramFiles\\GitHub CLI\\gh.exe\"; & $gh ";
          const expected = await answers(`gh ${title("x")}`);
          const got: [string, string][] = [], words = ["function", "class", "filter", "using", "variable", "-ov"];
          for (const word of words) got.push([word, await answers(program + title(word))]);
          const unknown = await answers("& $x push"), changes = [
            "Set-Variable git $y", "& 'Set-Variable' git $y", "Set-Item 'variable:git' $y", "$s = 'Set-Variable'; & $s git $y", "iex 'Set-Variable git $y'", "& ([scriptblock]::Create('Set-Variable git $y'))",
            "$h = @{ 'OutVariable' = 'git' }; Get-Item x @h", "$c = 'iex'; & $c 'Set-Variable git 1'", "echo \"$(Set-Variable git $y)\""];
          for (const change of changes) got.push([change, (await answers(`$git = 'git'; ${change}; & $git push`)).split(" ").slice(3).join(" ")]);
          expect(got).toEqual([...words.map((word) => [word, expected]), ...changes.map((change) => [change, unknown.split(" ").slice(3).join(" ")])]);
        }, 240_000);

        it("keeps what a background sign starts a command of its own", async () => {
          const got: [string, string][] = [], lines = ["npm test & git push", "git push & echo x", "git config x = & git push", "echo = & git push", "echo return & git push", "$r = git push --x= & echo x", "$r = git push = & echo x", "$r = npm test & git push", "$r = & npm test & git push"];
          for (const line of lines) got.push([line, await answers(line)]);
          expect(got).toEqual(lines.map((line) => [line, /^(?:git config|echo) .*= &|--x=/u.test(line) ? "card card refused refused card" : "card runs runs refused card"]));
        }, 240_000);
      });
    });
  });
});
