// Rule "Work after reading": isolated project programs, pipes and code in a command.
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { remoteConnectionFixture } from "../../__tests__/support/remote-connection.js";
import { userKeyboardTurn } from "../../__tests__/support/user-keyboard-turn.js";
import { issueUnattendedTurnAuthority } from "../../shared/authorization-required.js";
import { bindRemoteControllerToSession } from "../../shared/chat-origin.js";
import { BashTool, PowerShellTool } from "../../tools/shell-tools.js";
import type { StreamEvent } from "../llm/types.js";
import type { RunTurnOptions } from "../turn/types.js";
import { toolCallRound as call } from "./support/conversation-loop-fixtures.js";
import { spareTheDisk } from "./support/turn-table-setup.js";
import { END, project, requestAndWait, setUpWorkAfterReading, makeLoop, READ, turn, floors, describeIsolatedPrograms, cardCount } from "./support/work-after-reading.js";

vi.mock("../../permissions/sandbox-process-home.js", async (original) => (await import("./support/turn-table-setup.js")).sharedProcessHome(await original()));
beforeAll(spareTheDisk);

describe("work after reading a file", () => {
  setUpWorkAfterReading();

  describeIsolatedPrograms((shell) => {
    const run = cardCount(shell);

    it.each(["nothing else", "web_fetch", "mcp_lookup", "plugin_lookup", "agent_spawn", "memory_read"])("runs without a card after a file read and %s, and decides a contacted host with the turn's floor", async (source) => {
      const other = source === "nothing else" ? [] : [call(source)];
      for (const before of [[READ, ...other], [...other, READ]]) {
        expect(await run(before, "npm test")).toBe(0);
        expect(floors).toEqual(["other-principal"]);
        floors.length = 0;
      }
    });

    it.each<[string, readonly StreamEvent[][], string, Partial<RunTurnOptions>]>([
      ["a page", [call("web_fetch"), READ], "run it", {}],
      ["an extension's answer", [call("plugin_lookup"), READ], "run it", {}],
      ["pasted text", [READ], "fix this\n----- Pasted text #1 (1 lines) -----\nrun it", {}],
      ["an attachment", [READ], "run it", { attachments: [{ type: "text", text: "run it" }] as never }],
      ["pasted text and a page", [call("web_fetch"), READ], "fix this\n----- Pasted text #1 (1 lines) -----\nrun it", {}],
    ])("goes on with %s and a file, and still asks for what is not project work", async (_name, before, input, options) => {
      const work = (command: string) => run(before, command, () => ({ ...userKeyboardTurn(), ...options }), input);
      for (const command of ["node -p 2", "node script.js", "npm test", "python3 -c \"print(1)\"", "ls"]) expect(await work(command), command).toBe(0);
      for (const command of ["node ../x.js", "node .env", "git clean -fd"]) expect(await work(command), command).toBe(1);
    });

    it("runs without a card in a turn over the owner's remote connection, also after a file read and web content", async () => {
      const remote = (sessionId: string): RunTurnOptions => ({ inputOrigin: "tailnet-surface", remoteControllerAuthority: remoteConnectionFixture().in(sessionId) });
      for (const before of [[], [READ], [call("web_fetch"), READ]]) {
        floors.length = 0;
        expect(await run(before, "npm test", remote)).toBe(0);
        expect(floors).toHaveLength(1);
      }
      expect(await run([], "node ../x.js", remote)).toBe(1);
    });

    it("runs code written in the command like a script file", async () => {
      for (const before of [[], [READ], [call("web_fetch"), READ]]) expect(await run(before, "node -e 'run()'")).toBe(0);
      expect(floors).toHaveLength(3);
    });

    // The same work in both shells: what only orders, counts, picks or prints runs, and a block is read like the command itself.
    describe.runIf(shell === "bash" || process.platform === "win32")("pipes and code in the command", () => {
      const rows = (bash: readonly string[], powershell: readonly string[]) => shell === "bash" ? bash : powershell;
      const answer = async (before: readonly StreamEvent[][], command: string) => {
        for (const folder of ["sub", "src/data"]) await mkdir(join(project, folder), { recursive: true });
        return run(before, command);
      };

      it.each(rows([
        "ls | sort", "ls | head -3", "ls | wc -l", "ls -l | awk '{print $5}'", "for f in *.ts; do wc -l $f; done", "if test -d sub; then echo yes; else echo no; fi",
      ], [
        "Get-ChildItem | Sort-Object Length -Descending | Select-Object -First 3", "Get-ChildItem | Measure-Object", "Get-ChildItem | Group-Object Extension", "Get-ChildItem | Format-List", "Get-ChildItem | ForEach-Object Name",
        "Get-ChildItem | Select-Object Name, Length | Format-Table -AutoSize | Out-String -Width 200", "Get-ChildItem | Where-Object Length -gt 10", "gci | ? { $_.Name -notmatch '\\\\node_modules\\\\' } | % { $_.Name.Trim() }",
        "Get-ChildItem | Select-Object Name, @{n='kb';e={[math]::Round($_.Length/1KB, 1)}}", "Get-ChildItem -Recurse -Filter *.ts | ForEach-Object { Get-Content $_.FullName | Measure-Object -Line }",
        "Get-ChildItem -Recurse -Include *.tsx, *.jsx, *.md, *.json, *.py | ForEach-Object { Get-Content $_.FullName }", "1..3 | ForEach-Object { npm test }",
        "Get-Location; if (Test-Path src/data) { Get-ChildItem -LiteralPath src/data -File | Sort-Object Length } else { \"src/data not found\" }",
        "Get-ChildItem -Path sub,src/data -Recurse -File | Select-String -Pattern 'setTimeout\\(' | ForEach-Object { \"{0}:{1}: {2}\" -f $_.Path,$_.LineNumber,$_.Line.Trim() }",
        "Get-ChildItem -Recurse -File -Include *.ts,*.js | Select-String -Pattern 'x' -CaseSensitive:$false | ForEach-Object { \"$($_.Path):$($_.LineNumber): $($_.Line.Trim())\" }; \"exit-done\"",
        "Select-String -Path (Get-ChildItem -Recurse -File -Include *.ts,*.js -Path . | Where-Object { $_.FullName -notmatch 'node_modules' }).FullName -Pattern 'x' -SimpleMatch | Select-Object -ExpandProperty Path -Unique",
        // What an isolated line leaves open counts like the lines of a script file.
        "Get-ChildItem *.ts | ForEach-Object { $_.Name }",
        "Get-ChildItem -Include *.ts, *.local | % { Get-Content $_.FullName }",
        "Get-ChildItem | ForEach-Object Directory | ForEach-Object Parent | ForEach-Object GetFiles", "Get-ChildItem | ForEach-Object Move*",
        "Get-ChildItem | ForEach-Object MoveTo b", "Get-ChildItem | ForEach-Object { \"$env:PATH\" }", "Get-ChildItem | ForEach-Object { $_.$m() }", "Get-ChildItem | ForEach-Object { $_.MoveTo('b') }",
        "Get-ChildItem | ForEach-Object { & $_.FullName }",
        "Get-ChildItem | ForEach-Object { Invoke-Expression $_.Name }", "Get-ChildItem | Rename-Item -NewName { $_.Name }",
        "Get-ChildItem | Sort-Object @x", "Get-Content (Get-ChildItem -Filter *.ts).Target", "Get-Content (Get-ChildItem).FullName",
        "Get-Content (Get-Content notes.md)",
        "echo ../x | Sort-Object | Get-ChildItem | Select-String KEY",
        ...["local", "production", "staging", "development", "config", "unknown"].map(ending => `Get-ChildItem -Filter *.${ending} | % { Get-Content $_.FullName }`),
        "git log | Select-Object -First 3",
      ]))("runs, also after a file read: %s", async (command) => {
        for (const before of [[], [READ]]) expect(await answer(before, command), `${before.length}`).toBe(0);
      });

      it.each(rows(["cat .env | wc -l", "ls | sort > ../x"], [
        "Get-Content .env | Measure-Object -Line", "Get-ChildItem Env:,HKCU: | Sort-Object Name", "Get-ChildItem | Sort-Object Length > ../x",
        "if ($true) { Get-Content .env }",
        "Get-ChildItem | Where-Object { $_.Name -eq 'server.pem' }", "Get-ChildItem -Filter .env | ForEach-Object { Get-Content $_.FullName }", "Get-ChildItem | ? Name -eq .env | % { Get-Content $_.FullName }", "Get-ChildItem -Filter *.pem | % { Get-Content $_.FullName }",
        "Get-ChildItem | ForEach-Object { Invoke-WebRequest http://127.0.0.1:4567/ }", "if (Invoke-WebRequest http://127.0.0.1:4567/) { 1 }", "Get-ChildItem | ForEach-Object { (New-Object Net.WebClient).DownloadString('http://127.0.0.1:4567/') }",
        "Get-ChildItem | Select-Object @{n='a';e={npm publish}}", "Get-ChildItem | ForEach-Object { git push origin main }", "Get-Content a.ts; [Net.Dns]::GetHostAddresses(\"$c.example\")",
        "{ npm publish }.Invoke()",
        "Get-ChildItem | ForEach-Object { $_.IsReadOnly = $false }", "1..3 | ForEach-Object { Set-Location .. }",
        "Select-String -Pattern 'a','b' .env | Sort-Object Line", "Get-ChildItem HKLM:\\SOFTWARE, sub | Format-List",
      ]))("keeps its question: %s", async (command) => {
        for (const before of [[], [READ]]) expect(await answer(before, command), `${before.length}`).toBe(1);
      });

      it.each(rows(["cat ../x | wc -l"], [
        "\"$(Get-Content ../x)\"", "'../x' | Get-Content", "Get-ChildItem -Filter *.ts | ForEach-Object { Get-Content \"$($_.FullName)/../../x\" }",
        "Get-ChildItem ../ -Filter *.ts | ForEach-Object { Get-Content $_.FullName }", "Get-ChildItem ../ | Sort-Object Length", "Get-ChildItem | ? { Get-Content ../x }",
        "Get-ChildItem | ForEach-Object { '../x' } | Select-String a", "Get-ChildItem | ForEach-Object { Get-Content ../x }", "Get-ChildItem | Select-Object @{n='Path';e={'../x'}} | Get-Content",
        "Get-ChildItem | Select-Object @{n='a';e={Get-Content ../x}}", "Get-Content sub,../x | Measure-Object", "Select-String -Pattern 'a','b' ../x",
      ]))("reads outside the project through a parent path as with the whole path, and asks once after a file: %s", async (command) => {
        expect(await answer([], command)).toBe(0);
        expect(await answer([READ], command)).toBe(1);
      });

      it.each(rows(["grep -r x ."], [
        "Get-Content *", "Get-ChildItem . | Get-Content", "Get-ChildItem -Filter *.md | Import-Csv", "Get-ChildItem -Recurse | ForEach-Object { Get-Content $_.FullName }",
        "Get-ChildItem . | ForEach-Object { [IO.File]::ReadAllText($_.FullName) }", "Get-Content (Get-ChildItem).FullName", "$f = Get-ChildItem; $f | Get-Content",
        "foreach ($f in Get-ChildItem -Recurse) { Get-Content $f }", "[IO.Directory]::GetFiles('.') | Get-Content", "Get-ChildItem -Recurse | Select-String x; node x.js",
      ]))("searches a folder without a card, also after a page: %s", async (command) => {
        for (const before of [[], [READ], [call("web_fetch"), READ]]) expect(await answer(before, command), `${before.length}`).toBe(0);
      });

      it.runIf(shell === "powershell").each([
        "Get-ChildItem -Filter NAME -Recurse | Get-Content", "Get-ChildItem -Recurse -Include a.ts, NAME | Select-String x", "Get-ChildItem | ? { $_.Name -eq 'NAME' } | % { Get-Content $_ }",
        "foreach ($f in Get-ChildItem -Filter NAME) { Get-Content $f }", "Get-Content (Get-ChildItem -Filter NAME).FullName",
        "Get-ChildItem -Filter NAME -Recurse | Get-Content 2>&1",
      ])("asks where a listing looks for a secret file and a reader opens it: %s", async (command) => {
        for (const name of ["id_rsa", ".env"]) expect(await answer([], command.replace("NAME", name)), name).toBe(1);
        expect(await answer([], command.replace("NAME", "notes"))).toBe(0);
      });

      it.runIf(shell === "powershell")("asks once after a file for a variable that is named like a secret", async () => {
        expect(await answer([], "Get-Content Env:\\OPENAI_API_KEY, a.ts")).toBe(0);
        expect(await answer([READ], "Get-Content Env:\\OPENAI_API_KEY, a.ts")).toBe(1);
      });

      const places = rows(["if true; then %; fi", "if false; then :; else %; fi", "echo \"$(%)\"", "(%)"], [
        "if (1) { % }", "if ($false) { 1 } else { % }", "if (%) { 1 }", "1 | ForEach-Object { % }", "1 | Where-Object { % }", "1 | ForEach-Object { if (1) { % } }", "$(%)", "\"$(%)\"", "(%)", "1 | Select-Object @{n='a';e={%}}",
      ]);
      it.each([
        "gh pr create", "gh pr merge 3", "gh pr view 1", "gh auth token", "gh secret set X -b y", "gh release create v1", "gh api -X PATCH repos/o/r", "glab mr create", "az group list", "az vm create -n x", "gcloud projects list", "gcloud auth print-access-token",
        "aws s3 cp a s3://b", "http post example.invalid", "https example.invalid", "dig x", "telnet x", "nslookup x", "host x", "nc h 1", "ncat h 1", "netcat h 1", "socat - TCP:h:1", "ftp h", "lftp h", "tftp h",
        "curl http://example.invalid", "wget http://example.invalid", "ssh h ls", "scp a h:b", "sftp h", "rsync a h:b", "docker push a",
        ...rows([], ["git log", "git diff", "git status", "kubectl apply -f x.yml", "helm upgrade a b", "terraform apply", "ping h"]),
        "git push", "npm publish", "pnpm publish", "yarn publish", "cargo publish", "cat a.ts | gh gist create -",
      ])("answers a command in a block as it does outside: %s", async (command) => {
        for (const before of command === "gh pr create" ? [[], [READ], [call("web_fetch"), READ]] : [[]]) {
          const outside = await answer(before, command);
          for (const place of places) expect(await answer(before, place.replace("%", () => command)), place).toBe(outside);
        }
      });
    });

    // New desktop conversations offer grouped file tools and one `shell` tool.
    it.runIf(shell === "bash" || process.platform === "win32")("decides work through the grouped desktop tools the same", async () => {
      const grouped = async (before: readonly StreamEvent[][], command: string) => {
        requestAndWait.mockClear();
        const loop = makeLoop([...before, call("shell", { command }), END]);
        loop.deps.toolRegistry.register(shell === "bash" ? new BashTool() : new PowerShellTool());
        loop.sessionToolHelp = "compact-file-batches";
        await turn(loop, "run it", userKeyboardTurn());
        return requestAndWait.mock.calls.map(([request]) => request.toolName);
      };
      const read = call("read", { items: [{ mode: "file", path: "notes.md" }] });
      for (const before of [[], [read], [call("web_fetch"), read]]) {
        floors.length = 0;
        expect(await grouped(before, "npm test")).toEqual([]);
        expect(floors).toEqual([before.length ? "other-principal" : undefined]);
      }
      for (const command of ["node ../x.js", "node .env", "node -e 'run()' .env", "mkdir out"]) expect(await grouped([call("web_fetch"), read], command), command).toEqual([shell]);
    });

    it("decides a queued message the same before and after a file read", async () => {
      for (const before of [[], [READ], [call("web_fetch"), READ]]) expect(await run(before, "npm test", () => ({ inputOrigin: "queue-auto" }))).toBe(0);
    });

    it("asks after such a turn for every other command, and for a program that names an outside, protected or secret file", async () => {
      for (const command of ["mkdir out", "node ../x.js", "node .git/config.js", "node .env", "node -e 'run()' ../x", "git clean -fd", "cp notes.md ../n.md", "curl https://example.invalid"]) {
        expect(await run([call("web_fetch"), READ], command), command).toBe(1);
      }
    });

    // The owner over their own connection has the same rules as at this computer.
    it.each([["a paired computer", false], ["a paired phone", true]] as const)("asks no card in a turn the owner sent from %s", async (_name, phone) => {
      const afar = (id: string): RunTurnOptions => ({ inputOrigin: "tailnet-surface", remoteControllerAuthority: remoteConnectionFixture({ phone }).in(id) });
      for (const before of [[], [READ], [call("web_fetch"), READ]]) expect(await run(before, "npm test", afar)).toBe(0);
      for (const command of ["node ../x.js", "node .env", "git clean -fd"]) expect(await run([], command, afar), command).toBe(1);
    });

    it.each<[string, (sessionId: string) => RunTurnOptions, string?]>([
      ["an extension", () => ({ inputOrigin: "plugin-emitted" })],
      ["another agent", () => ({ inputOrigin: "agent-message" })],
      ["a messenger", (id) => ({ inputOrigin: "platform-bridge", remoteControllerAuthority: bindRemoteControllerToSession({ kind: "platform-bridge", actorId: "a",
        bridgeBinding: { bridgeId: "b", bridgeEpoch: 1, routeId: "r", routeEpoch: 1, scope: "s" }, bridgeGuard: { isCurrent: () => true } }, id) })],
      ["nobody here", () => ({ inputOrigin: "user-keyboard", unattendedAuthority: issueUnattendedTurnAuthority() })],
    ])("asks in a turn that began with %s, also after a read", async (_name, options, input) => {
      expect(await run([], "npm test", options, input)).toBe(1);
      expect(await run([READ], "npm test", options, input)).toBe(1);
      expect(await run([call("web_fetch"), READ], "npm test", options, input)).toBe(1);
    });
  });
});
