// Rule "Work after reading": commands in Allow mode after content from outside. What only reads is in the file -allow-reading.
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { buildIssuedHostShellExecutionPlan } from "../../__tests__/support/issued-host-shell-plan.js";
import { remoteConnectionFixture } from "../../__tests__/support/remote-connection.js";
import * as sandboxCapability from "../../permissions/sandbox-capability.js";
import { issueUnattendedTurnAuthority } from "../../shared/authorization-required.js";
import type { StreamEvent } from "../llm/types.js";
import { toolCallRound as call } from "./support/conversation-loop-fixtures.js";
import { spareTheDisk } from "./support/turn-table-setup.js";
import { root, project, setUpWorkAfterReading, READ, floors, describeIsolatedPrograms, commandAnswer } from "./support/work-after-reading.js";

vi.mock("../../permissions/sandbox-process-home.js", async (original) => (await import("./support/turn-table-setup.js")).sharedProcessHome(await original()));
beforeAll(spareTheDisk);

describe("work after reading a file", () => {
  setUpWorkAfterReading();

  describeIsolatedPrograms((shell) => {
    // Owner decision 2026-12-31: "허용 모드에서도 웹이나 확장, 다른 에이전트의 내용을 읽은 뒤 격리된 프로젝트 작업은 기본 모드와 같게 묻지 않는다."
    describe("in Allow mode after content from outside", () => {
      const cards = commandAnswer(shell);
      const MIXED = [call("web_fetch"), READ];

      it("gives a command the same answer with a checkpoint around the turn", async () => {
        const show = shell === "bash" ? "cat" : "Get-Content", nobody = { overrides: { approvalSurface: "unavailable" } };
        await writeFile(join(project, ".env"), "A=1\n");
        for (const [command, where, answer] of [["npm test", {}, "runs"], [`${show} .env`, {}, "card"], [`${show} .env`, nobody, "refused"]] as const) {
          expect([command, await cards("allow", MIXED, command, { ...where, checkpoint: true }), await cards("allow", MIXED, command, where)]).toEqual([command, answer, answer]);
        }
      });

      describe.runIf(shell === "powershell" && process.platform === "win32").each<[string, readonly StreamEvent[][], Parameters<typeof cards>[3]]>([
        ["a person", [], {}],
        ["a person, after a page", [call("web_fetch")], {}],
        ["nobody", [], { overrides: { approvalSurface: "unavailable" } }],
        ["the command line with Allow", [], { options: () => ({ inputOrigin: "user-keyboard", unattendedAuthority: issueUnattendedTurnAuthority({ commandLineAllow: true }) }) }],
        ["an own computer", [], { options: (id) => ({ inputOrigin: "tailnet-surface", remoteControllerAuthority: remoteConnectionFixture().in(id) }) }],
      ])("with %s", (_place, before, at) => {
        it.each(["strict", "auto", "allow"] as const)("answers what a line leaves open like a script file in %s", async (mode) => {
          const answer = (line: string, rule: { rule?: "deny"; pattern?: string }) => cards(mode, before, line, { ...at, ...rule })
            .catch((error: Error) => { if (error.message !== "Permission judge is not wired") throw error; return "reviewer"; });
          for (const rule of [{}, { rule: "deny", pattern: "Edit(notes.md)" }, { rule: "deny" }] as const) {
            const file = await answer("node build.js", rule);
            expect(await answer("$m = Get-Date; $m.$name()", rule)).toBe(file);
            // A deny rule for a command cannot be decided for a program without a name.
            for (const line of ["Get-ChildItem | ForEach-Object { & $_.FullName }", "& $tool x"]) expect(await answer(line, rule), line).toBe("rule" in rule && !("pattern" in rule) ? "refused" : file);
          }
        });
      });

      it.runIf(shell === "powershell" && process.platform === "win32").each(["strict", "allow"] as const)("answers a line like the line with a merged or dropped output in %s", async (mode) => {
        for (const line of ["rg -n foo src", "rg -n foo C:/other/x.txt", "Get-Content C:/other/x.txt", "npm test", "git push", "Get-Content .env", "& $x a"]) {
          const plain = await cards(mode, [], line);
          for (const end of ["2>&1", "| Out-Null"]) expect(await cards(mode, [], `${line} ${end}`), `${line} ${end}`).toBe(plain);
        }
      });

      it.runIf(shell === "powershell" && process.platform === "win32")("takes an escape in piped code for no other computer", async () => {
        for (const line of ["'print(\"\\\\n\")' | python -", "$code = 'x.split(/\\s/)'; $code | node -"]) expect(await cards("allow", [], line), line).toBe("runs");
        expect(await cards("allow", [], "'open(r\"\\\\host\\share\\a.txt\")' | python -")).toBe("card");
      });

      // The temporary folder is the isolation's own, so a place outside it shows the answer of a project elsewhere.
      it.runIf(shell === "bash" && process.platform !== "win32")("asks for a change outside the project, however its path is written", async () => {
        const outside = "/opt/ave-none";
        for (const place of [outside, relative(project, outside)]) for (const command of [`echo x > ${place}/out.txt`, `rm ${place}/x`, `cp notes.md ${place}/x`]) {
          expect(await cards("strict", [], command), command).toBe("card");
        }
      });

      it.runIf(shell === "bash")("asks for a command over the analysis limit instead of ending the turn with an error", async () => {
        const command = `${Array.from({ length: 40 }, (_, at) => `cd d${at} || cd e${at}`).join("; ")}; cat x`;
        for (const mode of ["strict", "allow"] as const) for (const before of [[], MIXED]) expect(await cards(mode, before, command), mode).toBe("card");
        expect(await cards("allow", [], command, { overrides: { approvalSurface: "unavailable" } })).toBe("refused");
      });

      it.each(["web_fetch", "mcp_lookup", "plugin_lookup", "agent_spawn"])("runs isolated project work without a card after a file read and %s", async (source) => {
        for (const before of [[READ, call(source)], [call(source), READ]]) {
          expect(await cards("allow", before, "npm test")).toBe("runs");
          expect(floors).toEqual(["other-principal"]);
        }
      });

      it.each(["npm test", "python x.py", "node -e 'run()'", "python3 -c 'run()'", ...shell === "bash" ? ["mv x.py y.py", "cp x.py y.py", "cd . && npm test", "bash x.sh", "bash -c 'npm test'", "npm test &"] : []])("runs what Default runs there: %s", async (command) => {
        for (const mode of ["strict", "allow"] as const) expect(await cards(mode, MIXED, command), mode).toBe("runs");
      });

      it.each([
        "node ../x.js", "node .env", "node .git/config", "npm publish", "docker build .", "git push origin main", "terraform destroy -auto-approve",
        ...shell === "bash" ? ["rm -rf sub", "echo x > out.txt", "mv x.py ../y.py", "mv *.py sub", "npm test && mkdir out", "npm test > out.txt", "for i in 1; do npm test; done", "zsh -c 'npm test'"] : [],
      ])("keeps the card that Default gives there: %s", async (command) => {
        for (const mode of ["strict", "allow"] as const) expect(await cards(mode, MIXED, command), mode).toBe("card");
      });

      // A new folder holds nothing that could be lost, and it runs with nobody there, so Allow does not ask the person either (owner answers 2026-12-31
      // and 2027-01-01). Default keeps its card.
      it("makes a folder inside the project without a card, and asks for every other form", async () => {
        await mkdir(join(root, "outside"), { recursive: true });
        await symlink(join(root, "outside"), join(project, "link"), "junction");
        expect(await cards("allow", MIXED, "mkdir out")).toBe("runs");
        expect(await cards("strict", MIXED, "mkdir out")).toBe("card");
        expect(await cards("allow", MIXED, "mkdir out", { options: { inputOrigin: "agent-message" } })).toBe("card");
        for (const command of ["mkdir ../out", "mkdir link/out", "mkdir .vscode", "mkdir .git/hooks", "mkdir out > notes.md", "mkdir out; npm publish", "mkdir $HOME", ...(shell === "bash" ? ["mkdir -m 777 out"] : [])]) {
          expect(await cards("allow", MIXED, command), command).toBe("card");
        }
      });

      it("keeps rules, other principals, a missing person and a missing isolation as they are", async () => {
        expect(await cards("allow", MIXED, "npm test", { rule: "deny" })).toBe("refused");
        expect(await cards("allow", MIXED, "npm test", { rule: "ask" })).toBe("card");
        expect(await cards("allow", MIXED, "npm test", { background: true })).toBe("runs");
        expect(await cards("allow", MIXED, "npm test", { options: { inputOrigin: "agent-message" } })).toBe("card");
        expect(await cards("allow", MIXED, "npm test", { overrides: { approvalSurface: "unavailable" } })).toBe("refused");
        vi.mocked(sandboxCapability.getHostShellExecutionPlan).mockImplementation(() =>
          buildIssuedHostShellExecutionPlan({ platform: "win32", requestedSandbox: true, activeCapability: { kind: "none", confidence: "verified", platform: "win32", reason: "fixture unavailable" } }));
        expect(await cards("allow", MIXED, "npm test")).toBe("card");
      });
    });
  });
});
