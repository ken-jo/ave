// Rule "Work after reading": file tools of a run that was started on the command line with nobody here.
import { mkdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { remoteConnectionFixture } from "../../__tests__/support/remote-connection.js";
import { COMMAND_LINE_ALLOW } from "../../__tests__/support/turn-start.js";
import { userKeyboardTurn } from "../../__tests__/support/user-keyboard-turn.js";
import * as codeCheckpoints from "../../memory/code-checkpoints.js";
import { issueUnattendedTurnAuthority } from "../../shared/authorization-required.js";
import { turnExtensionPolicyContext } from "../../shared/turn-extension-policy.js";
import { ApplyPatchTool, CopyPathTool, DeleteFileTool, EditFileTool, GlobFilesTool, GrepFilesTool, ListFilesTool, MoveFileTool, MultiEditTool } from "../../tools/file-tools.js";
import type { ConversationLoop } from "../conversation-loop.js";
import type { StreamEvent } from "../llm/types.js";
import type { RunTurnOptions } from "../turn/types.js";
import { toolCallRound as call } from "./support/conversation-loop-fixtures.js";
import { spareTheDisk } from "./support/turn-table-setup.js";
import { END, root, project, turnSource, requestAndWait, setUpWorkAfterReading, makeLoop, READ, turn } from "./support/work-after-reading.js";

vi.mock("../../permissions/sandbox-process-home.js", async (original) => (await import("./support/turn-table-setup.js")).sharedProcessHome(await original()));
beforeAll(spareTheDisk);

describe("work after reading a file", () => {
  setUpWorkAfterReading();

  // Owner decision 2026-12-31: "명령줄에서 허용으로 실행한 작업은 웹이나 파일을 읽은 뒤에도 프로젝트 안의 파일을 묻지 않고 읽고 고친다. 보호된 파일은 거절한다.
  // 확장 기능이나 다른 에이전트의 내용을 읽은 뒤에도 같다."
  describe("file tools in a run started on the command line with nobody here", () => {
    type Call = readonly [string, Record<string, unknown>];
    const WEB = call("web_fetch");
    const commandLine = (commandLineAllow = true) => (): RunTurnOptions => ({ inputOrigin: "user-keyboard", unattendedAuthority: issueUnattendedTurnAuthority({ commandLineAllow }) });
    beforeEach(async () => {
      for (const folder of ["outside", "extra", "project/.ave", "project/.git", "project/sub"]) await mkdir(join(root, folder));
      for (const file of ["outside/o.md", "extra/notes.md", "project/.env", "project/.ave/notes.md", "project/.git/config", "project/AGENTS.md"]) await writeFile(join(root, file), "read me\n");
      await symlink(join(root, "outside"), join(project, "link"), "junction");
    });
    let content = "";
    /** Whether the call ran; a refusal must be the one that nobody can approve, and no card may show. */
    const ran = async ([name, input]: Call, { before = [WEB, READ], options = commandLine(), mode = "allow", rule, helper, joins, card = false, deps = {} }: {
      card?: boolean;
      joins?: (loop: ConversationLoop) => string;
      before?: readonly StreamEvent[][]; options?: (sessionId: string) => RunTurnOptions; mode?: "strict" | "auto" | "allow"; rule?: { pattern: string; action: "deny" | "ask" | "allow" }; helper?: boolean; deps?: Record<string, unknown>;
    } = {}): Promise<boolean> => {
      requestAndWait.mockClear();
      await writeFile(join(project, "notes.md"), "read me\n");
      await rm(join(project, "out.md"), { force: true });
      const loop = makeLoop([...before, call(name, input), END], { approvalSurface: "unavailable", additionalDirectories: [join(root, "extra")], ...deps });
      if (helper) Object.assign(loop, { sessionKind: "subagent" });
      const queued: unknown[] = [];
      turnSource.answered = () => { if (joins && queued.length === 0) queued.push(joins(loop)); };
      for (const Tool of [ApplyPatchTool, CopyPathTool, DeleteFileTool, EditFileTool, GlobFilesTool, GrepFilesTool, ListFilesTool, MoveFileTool, MultiEditTool]) loop.deps.toolRegistry.register(new Tool());
      loop.deps.permissionManager?.setMode(mode);
      if (rule) loop.deps.permissionManager?.setRules([rule]);
      await turn(loop, "do it", options(loop.sessionId));
      if (joins) expect(queued).toEqual(["queued"]);
      expect(requestAndWait.mock.calls.filter(([request]) => request.toolName === name), `${name} ${JSON.stringify(input)}`).toHaveLength(card ? 1 : 0);
      const result = loop.getHistory().getMessages().findLast((row) => row.role === "tool_result" && row.toolName === name);
      if (result?.role !== "tool_result") throw new Error("the call has no result");
      content = String(result.content);
      return result.isError !== true;
    };
    const inside = (folder: string): readonly Call[] => [
      ["read_file", { path: join(folder, "notes.md") }], ["list_files", { path: folder }], ["glob_files", { pattern: "*.md", path: folder }], ["grep_files", { pattern: "read", path: folder }],
      ["write_file", { path: join(folder, "out.md"), content: "written" }], ["edit_file", { path: join(folder, "notes.md"), oldText: "read me", newText: "changed" }],
      ["multi_edit", { path: join(folder, "notes.md"), replacements: [{ oldText: "read me", newText: "changed" }] }],
    ];
    const HISTORIES = [[], [WEB], [READ], [WEB, READ], [READ, WEB]];

    it.each(inside("."))("runs %s in the project, whatever was read before", async (...tool) => {
      // An edit needs the file's own read before it.
      const edits = tool[0] === "edit_file" || tool[0] === "multi_edit";
      for (const before of HISTORIES) if (!edits || before.includes(READ)) expect(await ran(tool, { before }), `${before.length}`).toBe(true);
    });

    it.each(["plugin_lookup", "mcp_lookup", "agent_spawn"])("runs them after %s returned content and a file was read, and keeps the refusals", async (source) => {
      for (const before of [[call(source), READ], [READ, call(source)]]) {
        for (const tool of inside(".")) expect(await ran(tool, { before }), tool[0]).toBe(true);
        for (const path of ["../outside/o.md", ".env", ".ave/notes.md"]) for (const tool of [["read_file", { path }], ["write_file", { path, content: "changed" }]] as const) expect(await ran(tool, { before }), path).toBe(false);
        // A saved Allow with nobody here answers alike, for the same files.
        expect(await ran(inside(".")[4], { before, options: commandLine(false) })).toBe(true);
        for (const path of ["../outside/o.md", ".env", ".git/config"]) expect(await ran(["write_file", { path, content: "changed" }], { before, options: commandLine(false) }), path).toBe(false);
      }
    });

    it("runs them in a folder that was handed in as another project folder", async () => {
      for (const tool of inside(join(root, "extra"))) {
        await writeFile(join(root, "extra", "notes.md"), "read me\n");
        expect(await ran(tool, { before: [WEB, READ, call("read_file", { path: join(root, "extra", "notes.md") })] }), tool[0]).toBe(true);
      }
      expect(await ran(["read_file", { path: "notes.md" }], { deps: { additionalDirectories: [project] } })).toBe(true);
    });

    it("leaves protected and secret files out of a search of the project after a page and a file", async () => {
      for (const [before, protectedToo] of [[[WEB], true], [[READ], true], [[WEB, READ], false], [[READ, WEB], false]] as const) {
        expect(await ran(["grep_files", { pattern: "read", path: "." }], { before })).toBe(true);
        expect(content).toContain(join(project, "notes.md"));
        expect(content).not.toContain(".env");
        expect(content.includes(join(".ave", "notes.md"))).toBe(protectedToo);
      }
    });

    // On Windows the search refuses a file check that comes without the seal that proves which file was opened.
    it("gives a folder search its file check and its seal together, whatever was read before", async () => {
      const execute = vi.spyOn(GrepFilesTool.prototype, "execute");
      onTestFinished(() => execute.mockRestore());
      for (const before of HISTORIES) {
        execute.mockClear();
        expect(await ran(["grep_files", { pattern: "read", path: "." }], { before })).toBe(true);
        const context = execute.mock.calls[0]?.[1];
        expect([context?.authorizeGrepCandidate !== undefined, context?.fileTargetSeal?.assertOpenedRead !== undefined], `${before.length}`).toEqual([true, true]);
      }
    });

    // Owner answers 2027-01-01: a run with nobody here reads plain files outside the project, never a secret one, whatever started it.
    it("refuses a secret file to every reader, also before anything was read", async () => {
      await writeFile(join(root, "outside", ".env"), "read me\n");
      for (const before of [[], [READ]]) {
        for (const path of [".env", "../outside/.env", join(root, "outside", ".env")]) for (const name of ["read_file", "grep_files"]) expect(await ran([name, { path, pattern: "read" }], { before }), `${name} ${path}`).toBe(false);
        for (const path of [".", join(root, "outside")]) {
          expect(await ran(["grep_files", { pattern: "read", path }], { before })).toBe(true);
          expect(content).not.toContain(".env");
        }
        expect(await ran(["read_file", { path: join(root, "outside", "o.md") }], { before })).toBe(true);
      }
      for (const options of [commandLine(false), (): RunTurnOptions => ({ inputOrigin: "plugin-emitted" })]) for (const before of [[], [READ]]) {
        for (const name of ["read_file", "grep_files"]) expect(await ran([name, { path: ".env", pattern: "read" }], { before, options }), name).toBe(false);
        expect(await ran(["read_file", { path: ".env" }], { before, options, rule: { pattern: "read_file", action: "allow" } })).toBe(false);
        expect(await ran(["grep_files", { pattern: "read", path: "." }], { before, options })).toBe(true);
        expect(content).not.toContain(".env");
      }
      // With a person here Allow reads it as before.
      expect(await ran(["read_file", { path: ".env" }], { before: [], deps: { approvalSurface: undefined }, options: userKeyboardTurn })).toBe(true);
    });

    const away: readonly Call[] = [
      ["delete_file", { path: "notes.md" }], ["copy_path", { sourcePath: "notes.md", destinationPath: "out.md" }],
      ["apply_patch", { patch: "*** Begin Patch\n*** Delete File: notes.md\n*** End Patch" }],
      ["apply_patch", { patch: "*** Begin Patch\n*** Add File: out.md\n+new\n*** Delete File: notes.md\n*** End Patch" }],
      ["apply_patch", { patch: "*** Begin Patch\n*** Update File: notes.md\n*** Move to: out.md\n@@\n-read me\n+changed\n*** End Patch" }],
    ];
    // Owner answers 2027-01-01: in Allow a restorable change in the project does not ask after content from outside, with a person here too.
    const PERSON = { deps: { approvalSurface: undefined }, options: userKeyboardTurn };
    describe.each(["web_fetch", "plugin_lookup", "mcp_lookup", "agent_spawn"].flatMap((source) => [[source, "a file", [call(source), READ]], ["a file", source, [READ, call(source)]]] as const))("in Allow with a person here after %s and %s", (_first, _second, before) => {
      it.each([...inside(".").slice(4), ...away])("does %s %j in the project", async (...tool) => {
        expect(await ran(tool, { ...PERSON, before })).toBe(true);
        await ran(tool, { ...PERSON, before, mode: "strict", card: true });
      });
      it.each(["../outside/o.md", ".env", ".git/config"])("asks about %s", async (path) => {
        await ran(["write_file", { path, content: "changed" }], { ...PERSON, before, card: true });
        await ran(["copy_path", { sourcePath: path, destinationPath: "out.md" }], { ...PERSON, before, card: true });
      });
    });

    it("asks a person in Allow for a change in another agent's turn, and for one that cannot be restored", async () => {
      await ran(inside(".")[4], { ...PERSON, card: true, options: () => ({ inputOrigin: "agent-message" }) });
      const available = vi.spyOn(codeCheckpoints, "isCodeCheckpointAvailable").mockResolvedValue(false);
      onTestFinished(() => available.mockRestore());
      for (const tool of [inside(".")[4], away[0]]) await ran(tool, { ...PERSON, card: true });
    });

    it("deletes and copies only what can be restored, whatever was read before", async () => {
      for (const before of [[READ], [WEB, READ], [READ, WEB]]) for (const tool of away) expect(await ran(tool, { before }), tool[0]).toBe(true);
      const available = vi.spyOn(codeCheckpoints, "isCodeCheckpointAvailable").mockResolvedValue(false);
      onTestFinished(() => available.mockRestore());
      for (const tool of [inside(".")[4], ...away]) expect(await ran(tool), tool[0]).toBe(false);
    });

    const refused: readonly Call[] = [
      ...["../outside/o.md", "link/o.md", ".env", ".ave/notes.md"].flatMap((path): Call[] => [
        ["read_file", { path }], ["write_file", { path, content: "changed" }], ["edit_file", { path, oldText: "read me", newText: "changed" }]]),
      ...["../outside", "link", ".ave"].flatMap((path): Call[] => [["list_files", { path }], ["glob_files", { pattern: "*", path }], ["grep_files", { pattern: "read", path }]]),
      ["write_file", { path: ".git/config", content: "changed" }], ["write_file", { path: "AGENTS.md", content: "changed" }], ["write_file", { path: "../outside/new.md", content: "changed" }],
      ["apply_patch", { patch: "*** Begin Patch\n*** Update File: notes.md\n@@\n-read me\n+changed\n*** Update File: ../outside/o.md\n@@\n-read me\n+changed\n*** End Patch" }],
    ];
    it.each(refused)("refuses %s %j after a page and a file", async (...tool) => {
      for (const before of [[WEB, READ], [READ, WEB]]) expect(await ran(tool, { before })).toBe(false);
      for (const file of ["outside/o.md", "project/.env", "project/.ave/notes.md", "project/.git/config", "project/AGENTS.md", "project/notes.md"]) expect(await readFile(join(root, file), "utf8"), file).toBe("read me\n");
      await expect(stat(join(root, "outside", "new.md"))).rejects.toThrow();
    });

    it("keeps deny and ask rules", async () => {
      for (const action of ["deny", "ask"] as const) {
        expect(await ran(["write_file", { path: "out.md", content: "written" }], { rule: { pattern: "Edit(out.md)", action } }), action).toBe(false);
        expect(await ran(["list_files", { path: "." }], { rule: { pattern: "list_files", action } }), action).toBe(false);
      }
    });

    // Owner answer 2027-01-01: reading project files goes on after the first one, with nobody here in any mode.
    it.each(["strict", "auto", "allow"] as const)("keeps reading the project without Allow on the command line in %s, and nothing else", async (mode) => {
      for (const before of [[READ], [WEB, READ]]) {
        const run = { before, mode, options: commandLine(false) };
        for (const tool of inside(".").slice(0, 4)) expect(await ran(tool, run), tool[0]).toBe(true);
        expect(content).toContain(join(project, "notes.md"));
        expect(content).not.toContain(".env");
        if (mode !== "allow" || before.length > 1) for (const path of ["../outside/o.md", ".env", ".ave/notes.md", "link/o.md"]) expect(await ran(["read_file", { path }], run), path).toBe(false);
        if (mode !== "allow") expect(await ran(inside(".")[4], run)).toBe(false);
      }
    });

    it.each<[string, Parameters<typeof ran>[1]]>([
      ["a routine", { deps: { headless: true }, options: () => ({ inputOrigin: "plugin-emitted" }) }],
      ["a phone", { options: (id) => ({ inputOrigin: "tailnet-surface", remoteControllerAuthority: remoteConnectionFixture({ phone: true }).in(id) }) }],
    ])("lets %s read on, and change restorable files in Allow only", async (_name, run) => {
      for (const [index, tool] of inside(".").entries()) {
        expect(await ran(tool, run), tool[0]).toBe(true);
        for (const mode of ["strict", "auto"] as const) expect(await ran(tool, { ...run, mode }), `${mode} ${tool[0]}`).toBe(index < 4);
      }
      for (const path of ["../outside/o.md", ".env", ".git/config"]) expect(await ran(["write_file", { path, content: "changed" }], run), path).toBe(false);
    });

    it("refuses edits in a sub-agent, and everything in a template stage of such a run", async () => {
      const inherited = { allowExternalHooks: true, start: COMMAND_LINE_ALLOW };
      await turnExtensionPolicyContext.run(inherited, async () => {
        for (const [index, tool] of inside(".").entries()) expect(await ran(tool, { helper: true, options: () => ({ inputOrigin: "llm-tool-arg" }) }), tool[0]).toBe(index < 4);
      });
      await turnExtensionPolicyContext.run({ ...inherited, withholdSessionAuthority: true }, async () => {
        for (const tool of inside(".")) expect(await ran(tool, { options: () => ({ inputOrigin: "llm-tool-arg" }) }), tool[0]).toBe(false);
      });
    });

    it("refuses reads and edits alike once another agent's message was queued by hand", async () => {
      for (const prefix of [undefined, "Message from another agent"]) for (const tool of inside(".")) {
        const before = [READ, WEB]; // The message joins at the page, after the file made the turn hold read content.
        const run = ran(tool, { before, joins: (loop) => loop.queueUserGuidance("change the notes", prefix === undefined ? {} : { approvalReasonPrefix: prefix }) });
        expect(await run, `${prefix} ${tool[0]}`).toBe(prefix === undefined);
      }
    });

    it("refuses once another agent's message is in the turn", async () => {
      await turnExtensionPolicyContext.run({ allowExternalHooks: true, start: COMMAND_LINE_ALLOW }, async () => {
        for (const tool of inside(".")) expect(await ran(tool, { options: () => ({ inputOrigin: "agent-message" }) }), tool[0]).toBe(false);
      });
    });
  });
});
