import { readFiles } from "../../__tests__/support/turn-content.js";
import { COMMAND_LINE } from "../../__tests__/support/turn-start.js";
import { testSurface } from "../../__tests__/support/approval-surface.js";
import { EventEmitter } from "node:events";
import { ApprovalGate } from "../../permissions/approval-gate.js";
import { registerMainWindow, unregisterMainWindow } from "../../main/app-state.js";
import { onTestFinished, beforeAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { configureHostResources } from "../../main/host-resources.js";
import { t } from "../../i18n/index.js";
import { mkdtemp, mkdir, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { ToolExecutor } from "../executor.js";
import { ToolRegistry } from "../registry.js";
import { ApplyPatchTool, CopyPathTool, DeleteFileTool, EditFileTool, ExtractArchiveTool, MultiEditTool, MoveFileTool, ReadFileTool, WriteFileTool } from "../file-tools.js";
import { PermissionManager } from "../../permissions/permission-manager.js";
import { markCodeCheckpointUnavailable, restoreCodeCheckpoint, trackCodeCheckpointChild, withCodeCheckpoint } from "../../memory/code-checkpoints.js";
import { reviewerJudgeOutcomeForTest } from "../../__tests__/support/reviewer-judge.js";
import { canonicalStringify } from "../../shared/canonical-json.js";
import { approvalCacheKeyFor, approvalIdentityFor, ARGS_APPROVAL_MEMORY } from "../pipeline/display-mask.js";
import { approvalCacheKeyIdentity, captureApprovalWorkingDirectory, recordApproval, revokeApproval, __resetSessionStoreForTest } from "../../permissions/user-approval-store.js";
import type { ExecuteOptions } from "../executor-contract.js";
import { answeringRequestAndWait } from "../../__tests__/support/answering-approval-gate.js";
import { resolveTurnExtensionPolicy, turnExtensionPolicyContext } from "../../shared/turn-extension-policy.js";
import type { TurnCallbacks } from "../../engine/turn/types.js";
import { RoutineEngine } from "../../routines/routine-engine.js";
import { activateUnattendedAdmission, endUnattendedStage, unattendedLaneHooks } from "../../permissions/unattended-lane-registry.js";

// Windows path admission pins through the shipped path-kind helper; boot configures its resources first.
beforeAll(() => configureHostResources({ resourcePath: join(process.cwd(), "resources"), isPackaged: false }));

describe("checkpointed project file writes", () => {
  let root: string, project: string, sessionId: string;
  let manager: PermissionManager, executor: ToolExecutor, registry: ToolRegistry;
  const requestAndWait = answeringRequestAndWait<{ id: string }>(() => ({ choice: "allow-once" as const }));
  const hasToolApprovalRecipient = vi.fn<(sessionId: string | undefined) => boolean>();
  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "ave-project-write-")));
    project = join(root, "project");
    await mkdir(project);
    vi.stubEnv("AVE_HOME", join(root, "state"));
    sessionId = randomUUID();
    __resetSessionStoreForTest();
    requestAndWait.mockClear();
    hasToolApprovalRecipient.mockReset().mockReturnValue(true);
    registry = new ToolRegistry();
    for (const tool of [new WriteFileTool(), new ReadFileTool(), new EditFileTool(), new MultiEditTool(), new ApplyPatchTool(), new DeleteFileTool(), new MoveFileTool(), new CopyPathTool(), new ExtractArchiveTool()]) registry.register(tool);
    manager = new PermissionManager(join(root, "permissions.json"));
    // Fresh installs select Default, which runs restorable in-folder writes in chat turns.
    manager.setMode("strict");
    executor = new ToolExecutor(registry, undefined, manager, undefined, { requestAndWait, hasToolApprovalRecipient } as never, undefined);
  });
  afterEach(async () => {  vi.restoreAllMocks(); vi.unstubAllEnvs(); __resetSessionStoreForTest(); await rm(root, { recursive: true, force: true }); });
  const run = (name: string, input: Record<string, unknown>, opts: Partial<ExecuteOptions> = {}) => executor.executeAll([{ id: randomUUID(), name, input }], {
    sessionId, executionCwd: project, permissionContext: { trustOrigin: "user-keyboard", additionalDirectories: [] }, ...opts,
  });
  const turn = <T>(fn: () => Promise<T>) => withCodeCheckpoint({ sessionId, messageId: "turn" }, fn);


  describe("headless project edits", () => {
    const context = { trustOrigin: "user-keyboard" as const, headless: true };
    const savedEdit = async () => manager.addRulePersist({ action: "allow", pattern: "Edit(**)" },
      { kind: "project", projectCwd: project });
    const remember = async (path: string, scope: "persistent" | "session",
      trustOrigin: "user-keyboard" | "llm-tool-arg" = context.trustOrigin, decision: "allow" | "deny" = "allow") => {
      const input = { path, content: scope === "session" || !path.startsWith(project) ? "headless write" : "approved" };
      const identity = await approvalIdentityFor(new WriteFileTool(), input, project, undefined, sessionId);
      const key = approvalCacheKeyIdentity(identity.approvalCacheKey, identity.approvalMemory);
      await recordApproval("write_file", canonicalStringify(input), "builtin", {
        decision, scope, ...(scope === "persistent" ? { projectCwd: project } : { sessionId }),
        workingDirectoryIdentity: captureApprovalWorkingDirectory(project).identity,
        approvalCacheKey: key,
        verdictAtApproval: "high", nlJustification: null, trustOrigin,
      });
      return { args: canonicalStringify(input), key };
    };
    const write = async (path: string, extra: Partial<NonNullable<ExecuteOptions["permissionContext"]>> = {}) =>
      (await turn(() => run("write_file", { path, content: "headless write" }, { permissionContext: { ...context, ...extra } })))[0];

    it.each([true, false])("requires fresh approval for a Strict routine wake write (live recipient %s)", async live => {
      manager.setMode("strict");
      hasToolApprovalRecipient.mockReturnValue(live);
      const path = join(project, "notes.txt");
      await remember(path, "session");
      const result = await turnExtensionPolicyContext.run({
        allowExternalHooks: true, withholdSessionAuthority: true, autonomousHostCommands: true,
      }, () => write(path, { headless: false, approvalSurface: "interactive" }));
      if (live) {
        expect(requestAndWait).toHaveBeenCalledTimes(1);
        expect(result.is_error, String(result.content)).toBeFalsy();
        expect(await readFile(path, "utf8")).toBe("headless write");
      } else {
        expect(requestAndWait).not.toHaveBeenCalled();
        expect(result).toMatchObject({ is_error: true, content: expect.stringContaining("do not retry") });
        await expect(readFile(path)).rejects.toMatchObject({ code: "ENOENT" });
      }
    });

    it("refuses a routine wake write with an exact saved project approval when its recipient hangs", async () => {
      manager.setMode("strict");
      const path = join(project, "notes.txt");
      await remember(path, "persistent", "llm-tool-arg");
      const send = vi.fn();
      const contents = Object.assign(new EventEmitter(), { isDestroyed: () => false, getOSProcessId: () => 42, send });
      const window = { id: 1, isDestroyed: () => false, webContents: contents } as never;
      registerMainWindow(window, "primary");
      const gate = new ApprovalGate(testSurface(contents), undefined, 100);
      onTestFinished(() => { gate.disposeAll(); unregisterMainWindow(window); });
      executor = new ToolExecutor(registry, undefined, manager, undefined, gate);
      contents.emit("unresponsive");
      const result = await turnExtensionPolicyContext.run({
        allowExternalHooks: true, withholdSessionAuthority: true, autonomousHostCommands: true,
      }, () => write(path, { trustOrigin: "plugin-emitted", headless: false, approvalSurface: "interactive" }));
      expect(result).toMatchObject({ is_error: true, hostRefused: true, content: t("reasonCodes.approval-recipient-unresponsive") });
      expect(send).not.toHaveBeenCalled();
      expect(gate.pendingCount).toBe(0);
      await expect(readFile(path)).rejects.toMatchObject({ code: "ENOENT" });
    });

    // Owner decisions 2026-12-24 and 2026-12-31: with nobody there, files outside the project, protected and secret ones are refused.
    it.each([
      ["delete in the project", "delete_file", ["notes.md"], true],
      ["delete in a folder handed in", "delete_file", ["../extra/o.md"], true],
      ["delete outside", "delete_file", ["../outside/o.md"], false],
      ["delete a secret file", "delete_file", [".env"], false],
      ["delete a protected file", "delete_file", [".vscode/tasks.json"], false],
      ["delete AGENTS.md", "delete_file", ["AGENTS.md"], false],
      ["move in the project", "move_file", ["notes.md", "new.md"], true],
      ["move to a folder handed in", "move_file", ["notes.md", "../extra/new.md"], true],
      ["move outside", "move_file", ["notes.md", "../outside/new.md"], false],
      ["move in from outside", "move_file", ["../outside/o.md", "new.md"], false],
      ["move a secret file", "move_file", [".env", "new.md"], false],
      ["copy in the project", "copy_path", ["notes.md", "new.md"], true],
      ["copy in from outside, which only reads there", "copy_path", ["../outside/o.md", "new.md"], true],
      ["copy outside", "copy_path", ["notes.md", "../outside/new.md"], false],
      ["copy over a secret file", "copy_path", ["notes.md", ".env"], false],
      ["copy a secret file", "copy_path", [".env", "new.md"], false],
      ["copy a secret file from outside", "copy_path", ["../outside/.env", "new.md"], false],
      ["copy a protected file", "copy_path", [".vscode/tasks.json", "new.md"], true],
      ["unpack in the project", "extract_archive", ["notes.md", "new"], true],
      ["unpack an archive from outside in the project", "extract_archive", ["../outside/o.md", "new"], true],
      ["unpack outside", "extract_archive", ["notes.md", "../outside/new"], false],
    ] as const)("%s", async (_name, tool, spelled, runs) => {
      const extra = join(root, "extra");
      for (const folder of [extra, join(root, "outside"), join(project, ".vscode")]) await mkdir(folder);
      for (const file of ["notes.md", ".env", ".vscode/tasks.json", "AGENTS.md", "../extra/o.md", "../outside/o.md", "../outside/.env"]) await writeFile(join(project, file), "kept");
      const [path, destinationPath] = spelled.map((name) => join(project, name));
      const input = destinationPath === undefined ? { path } : tool === "extract_archive" ? { archivePath: path, destinationPath } : { sourcePath: path, destinationPath };
      // The decision is under test; a real move needs a native helper that a checkout may lack.
      const execute = vi.spyOn({ delete_file: DeleteFileTool, move_file: MoveFileTool, copy_path: CopyPathTool, extract_archive: ExtractArchiveTool }[tool].prototype, "execute").mockResolvedValue({ output: "done", isError: false });
      const attempt = async (mode: "strict" | "auto" | "allow") => {
        manager.setMode(mode);
        const [answer] = await turn(() => run(tool, input, { permissionContext: { ...context, additionalDirectories: [extra], projectDirectories: [extra] } }));
        return answer;
      };
      // Without a saved grant only Allow changes a file.
      for (const mode of ["strict", "auto"] as const) expect((await attempt(mode)).is_error, mode).toBe(true);
      expect(execute).not.toHaveBeenCalled();
      const result = await attempt("allow");
      expect(result.is_error === true, result.content).toBe(!runs);
      expect(execute).toHaveBeenCalledTimes(runs ? 1 : 0);
      expect(requestAndWait).not.toHaveBeenCalled();
    });

    // Owner answer 2027-01-01: the switch on a schedule lets its runs change restorable files in its project, whether or not someone is here.
    describe("the files switch of a schedule", () => {
      const files = ["notes.md", ".env", ".vscode/tasks.json", "AGENTS.md", "../extra/o.md", "../outside/o.md"];
      let holds: boolean;
      beforeEach(async () => {
        holds = true;
        for (const folder of [join(root, "extra"), join(root, "outside"), join(project, ".vscode")]) await mkdir(folder);
        for (const file of files) await writeFile(join(project, file), "kept");
      });
      const scheduled = (live: boolean, name: string, input: Record<string, unknown>, options: {
        permissionContext?: Partial<NonNullable<ExecuteOptions["permissionContext"]>>; grantSession?: string; web?: boolean;
      } = {}) => turnExtensionPolicyContext.run(resolvePolicy(live, options.grantSession ?? sessionId), async () => (await turn(() => run(name, input, {
        permissionContext: { trustOrigin: "plugin-emitted", headless: !live, additionalDirectories: [join(root, "extra")], projectDirectories: [join(root, "extra")], ...options.permissionContext },
      })))[0]);
      const resolvePolicy = (live: boolean, grantSession: string) => ({
        allowExternalHooks: true, headless: !live, ...(live ? { withholdSessionAuthority: true, autonomousHostCommands: true as const } : {}),
        scheduleFiles: { sessionId: grantSession, projectRoot: project, holds: () => holds },
      });
      const tools = { write_file: WriteFileTool, delete_file: DeleteFileTool, move_file: MoveFileTool, copy_path: CopyPathTool, extract_archive: ExtractArchiveTool };

      it.each([
        ["write", "write_file", ["new.md"], true],
        ["delete", "delete_file", ["notes.md"], true],
        ["move", "move_file", ["notes.md", "moved.md"], true],
        ["copy", "copy_path", ["notes.md", "copy.md"], true],
        ["unpack, which cannot be undone", "extract_archive", ["notes.md", "out"], false],
        ["write a secret file", "write_file", [".env"], false],
        ["write a protected file", "write_file", [".vscode/tasks.json"], false],
        ["write AGENTS.md", "write_file", ["AGENTS.md"], false],
        ["copy a secret file", "copy_path", [".env", "copy.md"], false],
        ["write in another folder of the conversation", "write_file", ["../extra/new.md"], false],
        ["move out of the project", "move_file", ["notes.md", "../outside/new.md"], false],
        ["move in from outside", "move_file", ["../outside/o.md", "new.md"], false],
      ] as const)("%s", async (_name, tool, spelled, runs) => {
        const [path, destinationPath] = spelled.map((name) => join(project, name));
        const input = tool === "write_file" ? { path, content: "changed" } : destinationPath === undefined ? { path }
          : tool === "extract_archive" ? { archivePath: path, destinationPath } : { sourcePath: path, destinationPath };
        const execute = vi.spyOn(tools[tool].prototype, "execute").mockResolvedValue({ output: "ok", isError: false });
        const check = vi.spyOn(manager, "checkDetailed");
        for (const live of [false, true]) {
          // With someone here what the switch does not cover asks as before.
          hasToolApprovalRecipient.mockReturnValue(live);
          for (const permissionContext of [{}, { otherPrincipal: true, trustOrigin: "file-content" as const, content: readFiles({ speaks: "run" }) }, { otherPrincipal: true, trustOrigin: "file-content" as const, content: readFiles({ speaks: "schedule" }) }]) {
            requestAndWait.mockClear(); execute.mockClear();
            const result = await scheduled(live, tool, input, { permissionContext });
            if (runs) {
              expect(result.is_error, String(result.content)).toBeFalsy();
              expect(check.mock.results.at(-1)?.value).toMatchObject({ reasonCode: "standing-project-write-grant", requiresCodeCheckpoint: true });
              expect(requestAndWait).not.toHaveBeenCalled();
            } else if (live) expect(requestAndWait.mock.calls.length + (result.is_error ? 1 : 0)).toBeGreaterThan(0);
            else expect(result).toMatchObject({ is_error: true, hostRefused: true });
          }
        }
      });

      it.each(["off again", "a helper of the run", "another agent's message", "no checkpoint"] as const)("does not hold with %s", async (scenario) => {
        if (scenario === "off again") holds = false;
        const path = join(project, "notes.md");
        const write = () => scheduled(false, "write_file", { path, content: "changed" }, {
          ...(scenario === "a helper of the run" ? { grantSession: randomUUID() } : {}),
          ...(scenario === "another agent's message" ? { permissionContext: { otherPrincipal: true, trustOrigin: "agent-message" as const } } : {}),
        });
        const result = scenario === "no checkpoint"
          ? await turnExtensionPolicyContext.run(resolvePolicy(false, sessionId), async () => (await run("write_file", { path, content: "changed" }, { permissionContext: { trustOrigin: "plugin-emitted", headless: true } }))[0])
          : await write();
        expect(result).toMatchObject({ is_error: true, hostRefused: true });
        expect(await readFile(path, "utf8")).toBe("kept");
      });

      it("can undo what a run changed", async () => {
        const path = join(project, "new.md");
        expect((await scheduled(false, "write_file", { path, content: "changed" })).is_error).toBeFalsy();
        expect(await readFile(path, "utf8")).toBe("changed");
        expect(await restoreCodeCheckpoint(sessionId, "turn", { cwd: project, extraAllowedDirectories: [] })).toEqual({ ok: true });
        await expect(readFile(path)).rejects.toMatchObject({ code: "ENOENT" });
      });

      it.each([true, false])("lets a template stage edit in its range (switch %s)", async (on) => {
        const envelope = { tools: ["write_file"], writePaths: ["out/**"], readRoots: [], network: [], commands: [], mcpReadOnlyTools: [], mcpGenerationTools: [], pluginGenerationTools: [], outputs: [], budget: { rounds: 1, minutes: 1, costUsd: 0 } };
        const release = activateUnattendedAdmission("run", "stage", {
          envelope, workspaceRoot: project, prove: () => ({ proven: true, profile: {} as never }), changesFiles: () => on,
        });
        onTestFinished(() => { endUnattendedStage(sessionId); release(); });
        manager.setUnattendedToolEffectResolver({ effectOf: () => "safe" });
        expect(unattendedLaneHooks.sessionLinked({ runKey: "run", stageId: "stage", sessionId, envelope, workspaceRoot: project })).toBeUndefined();
        const attempt = async (name: string, permissionContext = {}) => (await turn(() => run("write_file", { path: join(project, name), content: "changed" }, { permissionContext: { trustOrigin: "plugin-emitted", headless: true, ...permissionContext } })))[0];
        const inside = await attempt("out/a.md");
        expect(inside.is_error === true, String(inside.content)).toBe(!on);
        expect((await attempt("out/b.md", { otherPrincipal: true, trustOrigin: "file-content", content: readFiles({ speaks: "run" }) })).is_error === true).toBe(!on);
        expect(await attempt("notes.md")).toMatchObject({ is_error: true, hostRefused: true });
      });
    });

    it("reads the source of a copy where read_file may read", async () => {
      manager.setMode("allow");
      const outside = join(root, "outside", "o.md");
      await mkdir(dirname(outside));
      await writeFile(outside, "from outside");
      const attempts = async (name: string) => [
        (await turn(() => run("read_file", { path: outside }, { permissionContext: context })))[0].is_error === true,
        (await turn(() => run("copy_path", { sourcePath: outside, destinationPath: join(project, name) }, { permissionContext: context })))[0].is_error === true,
      ];
      expect(await attempts("new.md")).toEqual([false, false]);
      expect(await readFile(join(project, "new.md"), "utf8")).toBe("from outside");
      manager.setBlockReadsOutsideWorkingDirectories(true);
      expect(await attempts("other.md")).toEqual([true, true]);
    });

    it("writes with a saved project Edit rule", async () => {
      manager.setMode("strict");
      await savedEdit();
      const path = join(project, "notes.txt");
      expect((await write(path)).is_error).toBeFalsy();
      expect(await readFile(path, "utf8")).toBe("headless write");
      expect(requestAndWait).not.toHaveBeenCalled();
    });

    it("writes with a persistent project path approval", async () => {
      manager.setMode("strict");
      const path = join(project, "notes.txt");
      await remember(path, "persistent");
      const review = vi.spyOn(manager, "dispatchReviewer");
      expect((await write(path)).is_error).toBeFalsy();
      expect(review).not.toHaveBeenCalled();
      expect(await readFile(path, "utf8")).toBe("headless write");
      expect(requestAndWait).not.toHaveBeenCalled();
    });

    it("uses a chat-saved project approval in a standalone scheduled routine", async () => {
      manager.setMode("strict");
      const path = join(project, "scheduled.txt");
      await remember(path, "persistent", "llm-tool-arg");
      const engine = new RoutineEngine({ createConversationLoop: () => ({
        deps: { settingsService: { get: () => ({ piiRedactEnabled: false }) } },
        startRoutineConversation: async () => sessionId,
        runTurn: (_prompt: string, callbacks: TurnCallbacks) => turnExtensionPolicyContext.run(resolveTurnExtensionPolicy(undefined, true), async () => {
          callbacks.onInputAdmitted?.();
          const result = await write(path, { trustOrigin: "plugin-emitted" });
          expect(result.is_error, String(result.content)).toBeFalsy();
          return { text: "<summary>Finished</summary>" };
        }),
        cleanupSession: async () => {},
      }) as never });
      expect((await engine.runRoutine({ id: "project-update", trigger: "schedule", prePrompt: "Update notes" })).summary).toBe("Finished");
      expect(await readFile(path, "utf8")).toBe("headless write");
      expect(requestAndWait).not.toHaveBeenCalled();
    });

    it.each(["approved", "grantless", "revoked", "protected", "tainted", "deny rule", "saved denial", "different target", "plain headless"] as const)(
      "checks the chat-saved project approval before writing under %s", async scenario => {
        manager.setMode("strict");
        hasToolApprovalRecipient.mockReturnValue(false);
        const path = join(project, scenario === "protected" ? "AGENTS.md" : "notes.txt");
        if (scenario !== "grantless") {
          const { args, key } = await remember(scenario === "different target" ? join(project, "other.txt") : path, "persistent", "llm-tool-arg");
          if (scenario === "revoked") await revokeApproval("write_file", args, "builtin", "llm-tool-arg", key, project);
        }
        if (scenario === "deny rule") manager.setRules([{ action: "deny", pattern: "write_file" }]);
        if (scenario === "saved denial") await remember(path, "persistent", "user-keyboard", "deny");
        const check = vi.spyOn(manager, "checkDetailed");
        const runWrite = () => write(path, {
          trustOrigin: "plugin-emitted", otherPrincipal: scenario === "tainted", headless: scenario === "plain headless",
        });
        const result = await (scenario === "plain headless" ? runWrite() : turnExtensionPolicyContext.run({
          allowExternalHooks: true, withholdSessionAuthority: true, autonomousHostCommands: true,
        }, runWrite));
        expect(requestAndWait).not.toHaveBeenCalled();
        if (scenario === "approved") {
          expect(result.is_error, String(result.content)).toBeFalsy();
          expect(check.mock.results.at(-1)?.value).toMatchObject({ reasonCode: "standing-project-write-grant" });
          expect(await readFile(path, "utf8")).toBe("headless write");
        } else {
          expect(result).toMatchObject({ is_error: true, hostRefused: true });
          await expect(readFile(path)).rejects.toMatchObject({ code: "ENOENT" });
        }
      },
    );

    it.runIf(process.platform === "win32").each([
      { scenario: "uppercase grant for lowercase target", targetDrive: "lower", allowDrive: "upper", allowed: true },
      { scenario: "lowercase grant for uppercase target", targetDrive: "upper", allowDrive: "lower", allowed: true },
      { scenario: "uppercase deny over lowercase grant", targetDrive: "lower", allowDrive: "lower", denyDrive: "upper", allowed: false },
      { scenario: "lowercase deny over uppercase grant", targetDrive: "upper", allowDrive: "upper", denyDrive: "lower", allowed: false },
      { scenario: "Everywhere grant", targetDrive: "lower", allowDrive: "upper", global: true, allowed: false },
      { scenario: "different path segment case", targetDrive: "lower", allowDrive: "upper", path: "note.txt", allowed: false },
      { scenario: "different project for the same target", targetDrive: "lower", allowDrive: "upper", otherProject: true, allowed: false },
    ] as const)("checks W3 exact project authority with a $scenario", async (testCase) => {
      manager.setMode("strict");
      hasToolApprovalRecipient.mockReturnValue(false);
      const drive = (path: string, spelling: "upper" | "lower") =>
        path.replace(/^[a-z]:/iu, (prefix) => spelling === "upper" ? prefix.toUpperCase() : prefix.toLowerCase());
      const target = join(project, "Note.txt");
      const projectCwd = "otherProject" in testCase ? root : project;
      const input = { path: drive(target, testCase.allowDrive), content: "approved content" };
      const tool = new WriteFileTool();
      const save = async (spelling: "upper" | "lower", decision: "allow" | "deny") => {
        const savedInput = { ...input, path: drive(target, spelling) };
        const { approvalCacheKey, approvalMemory } = await approvalIdentityFor(tool, savedInput, projectCwd);
        if (approvalMemory.kind !== "key" || approvalMemory.scope.kind !== "path") throw new Error("Expected file-write memory");
        expect(approvalMemory.scope.path).toBe(savedInput.path);
        await recordApproval(tool.name, canonicalStringify(savedInput), tool.source, {
          scope: "global" in testCase ? "global" : "persistent", decision,
          ...("global" in testCase ? {} : { projectCwd, workingDirectoryIdentity: captureApprovalWorkingDirectory(projectCwd).identity }),
          approvalCacheKey: { key: approvalCacheKey, memoryKey: approvalMemory.key },
          verdictAtApproval: "high", nlJustification: null, trustOrigin: "llm-tool-arg",
        });
      };
      await save(testCase.allowDrive, "allow");
      if (testCase.denyDrive !== undefined) await save(testCase.denyDrive, "deny");
      __resetSessionStoreForTest();

      const check = vi.spyOn(manager, "checkDetailed");
      const path = drive(join(project, testCase.path ?? "Note.txt"), testCase.targetDrive);
      const policy = resolveTurnExtensionPolicy(undefined, true, { routineProjectApprovalSessionId: sessionId });
      const [result] = await turnExtensionPolicyContext.run(policy, () =>
        turn(() => run(tool.name, { path, content: "headless write" }, {
          executionCwd: drive(project, testCase.targetDrive),
          permissionContext: { headless: true, trustOrigin: "plugin-emitted" },
        })));
      expect(requestAndWait).not.toHaveBeenCalled();
      if (testCase.allowed) {
        expect(result.is_error, String(result.content)).toBeFalsy();
        expect(check.mock.results.at(-1)?.value).toMatchObject({ reasonCode: "standing-project-write-grant" });
        expect(await readFile(target, "utf8")).toBe("headless write");
      } else {
        expect(result).toMatchObject({ is_error: true, hostRefused: true });
        await expect(readFile(target)).rejects.toMatchObject({ code: "ENOENT" });
      }
    });

    it.runIf(process.platform === "win32").each([
      ["upper", "same origin"], ["lower", "same origin"],
      ["upper", "scheduled routine"], ["lower", "scheduled routine"],
    ] as const)(
      "enforces an alternate-spelling per-tool project deny before a %s-drive headless write from a %s",
      async (invocationDrive, scenario) => {
        manager.setMode("strict");
        hasToolApprovalRecipient.mockReturnValue(false);
        const execute = vi.spyOn(WriteFileTool.prototype, "execute");
        const upper = (path: string) => path.replace(/^[a-z]:/iu, drive => drive.toUpperCase());
        const lower = (path: string) => path.replace(/^[a-z]:/iu, drive => drive.toLowerCase());
        const invocationSpelling = invocationDrive === "upper" ? upper : lower;
        const savedSpelling = invocationDrive === "upper" ? lower : upper;
        const target = join(project, "Note.txt");
        const savedInput = { path: savedSpelling(target), content: "approved content" };
        const tool = new WriteFileTool();
        const { approvalCacheKey, approvalMemory } = await approvalIdentityFor(tool, savedInput, project);
        if (approvalMemory.kind !== "key" || approvalMemory.scope.kind !== "path") throw new Error("Expected file-write memory");
        expect(approvalMemory.scope.path).toBe(savedInput.path);
        const args = canonicalStringify(savedInput);
        const approval = {
          scope: "persistent" as const, projectCwd: project,
          workingDirectoryIdentity: captureApprovalWorkingDirectory(project).identity,
          verdictAtApproval: "high" as const, nlJustification: null, trustOrigin: context.trustOrigin,
        };
        const legacyKey = { key: approvalCacheKey, memoryKey: approvalMemory.key.replace(/^file-write-path:/u, "write_file:") };
        await recordApproval(tool.name, args, tool.source, {
          ...approval, approvalCacheKey: { key: approvalCacheKey, memoryKey: approvalMemory.key },
        });
        await recordApproval(tool.name, args, tool.source, { ...approval, decision: "deny", approvalCacheKey: legacyKey });
        __resetSessionStoreForTest();

        const policy = scenario === "scheduled routine"
          ? resolveTurnExtensionPolicy(undefined, true, { routineProjectApprovalSessionId: sessionId }) : undefined;
        const permissionContext = policy === undefined ? context : { ...context, trustOrigin: "plugin-emitted" as const };
        const invoke = async () => {
          const executeWrite = () => run(tool.name, { ...savedInput, path: invocationSpelling(target) }, {
            executionCwd: invocationSpelling(project), permissionContext,
          });
          return (await (policy === undefined ? executeWrite() : turnExtensionPolicyContext.run(policy, executeWrite)))[0];
        };
        expect(await invoke()).toMatchObject({ is_error: true, hostRefused: true });
        expect(execute).not.toHaveBeenCalled();
        await revokeApproval(tool.name, args, tool.source, context.trustOrigin, legacyKey, project);

        const accepted = await invoke();
        expect(accepted.is_error, String(accepted.content)).toBeFalsy();
        expect(execute).toHaveBeenCalledTimes(1);
        expect(await readFile(target, "utf8")).toBe(savedInput.content);
        expect(requestAndWait).not.toHaveBeenCalled();
      },
    );

    it.each(["same origin", "scheduled routine"] as const)("applies only the approved exact path set for a %s", async scenario => {
      manager.setMode("strict");
      const trustOrigin = scenario === "scheduled routine" ? "llm-tool-arg" : context.trustOrigin;
      const tool = new ApplyPatchTool();
      const patch = (...paths: string[]) => ({
        patch: ["*** Begin Patch", ...paths.map(path => `*** Add File: ${path}\n+updated`), "*** End Patch"].join("\n"),
      });
      const rememberPatch = async (input: { patch: string }) => {
        const identity = await approvalIdentityFor(tool, input, project, undefined, sessionId);
        const key = approvalCacheKeyIdentity(identity.approvalCacheKey, identity.approvalMemory);
        await recordApproval(tool.name, canonicalStringify(input), "builtin", {
          scope: "persistent", projectCwd: project, trustOrigin,
          workingDirectoryIdentity: captureApprovalWorkingDirectory(project).identity,
          approvalCacheKey: key, verdictAtApproval: "high", nlJustification: null,
        });
        return key;
      };
      const apply = async (input: { patch: string }) => {
        if (scenario === "same origin") return (await run(tool.name, input, { permissionContext: context }))[0];
        return turnExtensionPolicyContext.run({ allowExternalHooks: true, routineProjectApprovalSessionId: sessionId }, async () =>
          (await run(tool.name, input, { permissionContext: { ...context, trustOrigin: "plugin-emitted" } }))[0]);
      };
      const approved = patch("notes.txt", "summary.txt");
      const key = await rememberPatch(approved);
      const accepted = await apply(patch("summary.txt", "notes.txt"));
      expect(accepted.is_error, String(accepted.content)).toBeFalsy();
      for (const path of ["notes.txt", "summary.txt"]) {
        expect(await readFile(join(project, path), "utf8")).toBe("updated\n");
      }
      expect(await apply(patch("notes.txt", "other.txt"))).toMatchObject({ is_error: true, hostRefused: true });
      const protectedPatch = patch("notes.txt", "AGENTS.md");
      await rememberPatch(protectedPatch);
      expect(await apply(protectedPatch)).toMatchObject({ is_error: true, hostRefused: true });
      await revokeApproval(tool.name, canonicalStringify(approved), "builtin", trustOrigin, key, project);
      expect(await apply(approved)).toMatchObject({ is_error: true, hostRefused: true });
    });

    it.each(["strict", "auto"] as const)("%s requires a grant for checkpointed headless writes and edits", async (mode) => {
      manager.setMode(mode);
      const path = join(project, "notes.txt");
      const review = vi.spyOn(manager, "dispatchReviewer");
      expect(await write(path)).toMatchObject({ is_error: true, content: expect.stringContaining("do not retry") });
      await expect(readFile(path)).rejects.toMatchObject({ code: "ENOENT" });

      await savedEdit();
      await turn(async () => {
        expect((await run("write_file", { path, content: "before" }, { permissionContext: context }))[0].is_error).toBeFalsy();
        await run("read_file", { path }, { permissionContext: context });
        expect((await run("edit_file", { path, oldText: "before", newText: "after" }, { permissionContext: context }))[0].is_error).toBeFalsy();
      });
      expect(await readFile(path, "utf8")).toBe("after");
      expect(await restoreCodeCheckpoint(sessionId, "turn", { cwd: project, extraAllowedDirectories: [] })).toEqual({ ok: true });
      await expect(readFile(path)).rejects.toMatchObject({ code: "ENOENT" });
      expect(requestAndWait).not.toHaveBeenCalled();
      expect(review).not.toHaveBeenCalled();
    });

    it("allow edits the working and allowed folders without a grant, and still refuses protected, secret and outside targets", async () => {
      manager.setMode("allow");
      const extra = join(root, "extra"); await mkdir(extra);
      const permissionContext = { ...context, additionalDirectories: [root], projectDirectories: [extra] };
      const attempt = async (path: string) => (await turn(() => run("write_file", { path, content: "headless write" }, { permissionContext })))[0];
      for (const path of [join(project, "notes.txt"), join(extra, "file.txt")]) {
        expect((await attempt(path)).is_error, path).toBeFalsy();
        expect(await readFile(path, "utf8")).toBe("headless write");
      }
      for (const path of [join(project, ".env"), join(project, "AGENTS.md"), join(project, ".git", "config"), join(root, "outside.txt")]) {
        expect(await attempt(path), path).toMatchObject({ is_error: true, content: expect.stringContaining("do not retry") });
        await expect(readFile(path), path).rejects.toMatchObject({ code: "ENOENT" });
      }
      expect(requestAndWait).not.toHaveBeenCalled();
    });

    it("reports that an explicit ask needs a person even when a saved Edit rule matches", async () => {
      await savedEdit();
      await manager.addRulePersist({ action: "ask", pattern: "Edit(notes.txt)" }, { kind: "project", projectCwd: project });
      const path = join(project, "notes.txt");
      const onToolEnd = vi.fn();
      const [result] = await run("write_file", { path, content: "blocked" }, {
        permissionContext: context,
        callbacks: { onToolEnd },
      });

      expect(result).toMatchObject({ is_error: true, hostRefused: true });
      expect(onToolEnd).toHaveBeenCalledExactlyOnceWith(
        "write_file", expect.stringMatching(/A person must approve|사람이 승인해야/), true,
        expect.objectContaining({ hostDenial: "no-approver", hostDenialReason: "rule-ask-no-approver" }),
        undefined, expect.any(Number),
      );
      await expect(readFile(path)).rejects.toMatchObject({ code: "ENOENT" });
      expect(requestAndWait).not.toHaveBeenCalled();
    });

    it("writes without a checkpoint with a saved project Edit rule", async () => {
      await savedEdit();
      const path = join(project, "notes.txt");
      expect((await run("write_file", { path, content: "headless write" }, { permissionContext: context }))[0].is_error).toBeFalsy();
      expect(await readFile(path, "utf8")).toBe("headless write");
      expect(requestAndWait).not.toHaveBeenCalled();
    });

    it.each([
      { label: "Strict without a grant", mode: "strict", checkpoint: true, conversation: false },
      { label: "Default without a checkpoint or grant", mode: "strict", checkpoint: false, conversation: false },
      { label: "Auto without a checkpoint or grant", mode: "auto", checkpoint: false, conversation: false },
      { label: "conversation approval alone", mode: "strict", checkpoint: true, conversation: true },
    ] as const)("denies $label", async ({ mode, checkpoint, conversation }) => {
      manager.setMode(mode);
      const path = join(project, "notes.txt");
      if (conversation) await remember(path, "session");
      const review = vi.spyOn(manager, "dispatchReviewer");
      const result = checkpoint ? await write(path) : (await run("write_file", { path, content: "headless write" }, { permissionContext: context }))[0];
      expect(result).toMatchObject({ is_error: true, content: expect.stringContaining("do not retry") });
      await expect(readFile(path)).rejects.toMatchObject({ code: "ENOENT" });
      expect(requestAndWait).not.toHaveBeenCalled();
      expect(review).not.toHaveBeenCalled();
    });

    it.each([
      { label: "protected path", target: ".git/config" },
      { label: "instruction file", target: "AGENTS.md" },
      { label: "application home", target: ".ave/notes.txt" },
      { label: "outside path", target: "../outside.txt" },
      { label: "secret", target: ".env" },
      { label: "tainted turn", target: "tainted.txt", otherPrincipal: true },
      { label: "link out", target: "escape/linked.txt", link: true },
    ])("denies $label even with a project grant", async ({ target, otherPrincipal, link }) => {
      const path = join(project, target);
      if (link) await symlink(root, join(project, "escape"), "junction");
      else await mkdir(dirname(path), { recursive: true });
      await savedEdit();
      if (target === "../outside.txt") await remember(path, "persistent");
      manager.setMode("auto");
      const review = vi.spyOn(manager, "dispatchReviewer");
      expect(await write(path, { additionalDirectories: [root], otherPrincipal })).toMatchObject({ is_error: true, content: expect.stringContaining("do not retry") });
      await expect(readFile(path)).rejects.toMatchObject({ code: "ENOENT" });
      expect(requestAndWait).not.toHaveBeenCalled();
      expect(review).not.toHaveBeenCalled();
    });
  });

  it.each(["strict", "auto"] as const)("%s writes and rewinds without a card", async (mode) => {
    manager.setMode(mode);

    const path = join(project, "source.txt");
    await turn(async () => {
      expect((await run("write_file", { path, content: "before\n" }))[0].is_error).toBeFalsy();
      await run("read_file", { path });
      expect((await run("edit_file", { path, oldText: "before", newText: "after" }))[0].is_error).toBeFalsy();
      await run("read_file", { path });
      expect((await run("multi_edit", { path, replacements: [{ oldText: "after", newText: "patched" }] }))[0].is_error).toBeFalsy();
      await run("read_file", { path });
      expect((await run("apply_patch", { patch: `*** Begin Patch\n*** Update File: ${path}\n@@\n-patched\n+final\n*** End Patch` }))[0].is_error).toBeFalsy();
      await run("read_file", { path });
      expect((await run("delete_file", { path }))[0].is_error).toBeFalsy();
    });
    expect(requestAndWait).not.toHaveBeenCalled();
    expect(await restoreCodeCheckpoint(sessionId, "turn", { cwd: project, extraAllowedDirectories: [] })).toEqual({ ok: true });
  });

  it("checkpoints both ends of an in-project move", async () => {
    const sourcePath = join(project, "source"); const destinationPath = join(project, "destination");
    await writeFile(sourcePath, "original");
    await turn(async () => {
      await run("read_file", { path: sourcePath });
      expect((await run("move_file", { sourcePath, destinationPath }))[0].is_error).toBeFalsy();
    });
    expect(requestAndWait).not.toHaveBeenCalled();
    expect(await readFile(destinationPath, "utf8")).toBe("original");
    expect(await restoreCodeCheckpoint(sessionId, "turn", { cwd: project, extraAllowedDirectories: [] })).toEqual({ ok: true });
    expect(await readFile(sourcePath, "utf8")).toBe("original");
    await expect(readFile(destinationPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("does not auto-allow a patch with one outside target", async () => {
    const input = { patch: `*** Begin Patch\n*** Add File: ${join(project, "inside")}\n+inside\n*** Add File: ${join(root, "outside")}\n+outside\n*** End Patch` };
    expect((await turn(() => run("apply_patch", input)))[0].is_error).toBeFalsy();
    expect(requestAndWait).toHaveBeenCalledTimes(1);
  });

  it("names the root a delete_file card would delete instead of its host sentence", async () => {
    await run("delete_file", { path: project });
    expect(requestAndWait).toHaveBeenCalledTimes(1);
    const request = requestAndWait.mock.calls[0]?.[0] as { reasonCode?: string; reason?: string; reasonDetail?: { deletedRoot?: string } } | undefined;
    expect(request).toMatchObject({ reasonCode: "critical-delete" });
    expect(request?.reasonDetail?.deletedRoot).toBe(project);
  });

  it.each(["add", "update", "delete"])("preserves a legacy exact patch deny for %s", async (operation) => {
    const path = join(project, "denied");
    if (operation !== "add") await writeFile(path, "before\n");
    const section = operation === "add" ? `*** Add File: ${path}\n+after`
      : operation === "delete" ? `*** Delete File: ${path}`
      : `*** Update File: ${path}\n@@\n-before\n+after`;
    const input = { patch: `*** Begin Patch\n${section}\n*** End Patch` };
    const legacyKey = approvalCacheKeyFor(new ApplyPatchTool(), input, project);
    await recordApproval("apply_patch", canonicalStringify(input), "builtin", {
      decision: "deny", scope: "persistent", verdictAtApproval: "low", nlJustification: null,
      trustOrigin: "user-keyboard", workingDirectoryIdentity: captureApprovalWorkingDirectory(project).identity,
      approvalCacheKey: approvalCacheKeyIdentity(legacyKey, ARGS_APPROVAL_MEMORY),
    });
    expect((await turn(() => run("apply_patch", input)))[0].is_error).toBe(true);
    expect(requestAndWait).not.toHaveBeenCalled();
  });

  it.each([false, true])("applies attendance and grant requirements at configured project roots (headless=%s)", async (headless) => {
    const extra = join(root, "extra"); await mkdir(extra);
    const permissionContext = { trustOrigin: "user-keyboard" as const, headless, additionalDirectories: [root], projectDirectories: [extra] };
    await turn(async () => {
      const projectPath = join(extra, "file");
      const [projectWrite] = await run("write_file", { path: projectPath, content: "ok" }, { permissionContext });
      if (headless) {
        expect(projectWrite).toMatchObject({ is_error: true, content: expect.stringContaining("do not retry") });
        await expect(readFile(projectPath)).rejects.toMatchObject({ code: "ENOENT" });
      } else {
        expect(projectWrite.is_error).toBeFalsy();
        expect(await readFile(projectPath, "utf8")).toBe("ok");
      }
      expect(requestAndWait).not.toHaveBeenCalled();
      const [result] = await run("write_file", { path: join(root, "temp-only"), content: "ok" }, { permissionContext });
      expect(result.is_error === true).toBe(headless);
      expect(requestAndWait).toHaveBeenCalledTimes(headless ? 0 : 1);
    });
  });

  // Owner decision 2026-12-11 ("코덱스에 맞춤. 작업폴더로 이미 설정되었으니 추가권한문의 없이 수행할 것"): Default runs in-folder work without a card.
  it("sorts eleven files into new folders in Default without a card and rewinds them", async () => {
    manager.setMode("strict");
    const names = ["a.heic", "b.heic", "c.icns", "d.icns", "e.pdf", "f.txt", "g.md", "h.csv", "i.txt", "j.heic", "k.heic"];
    for (const name of names) await writeFile(join(project, name), name);
    const moves = names.map((name) => ({
      name,
      sourcePath: join(project, name),
      destinationPath: join(project, /\.(heic|icns)$/.test(name) ? "images" : "docs", name),
    }));
    await turn(async () => {
      for (const { sourcePath, destinationPath } of moves) expect((await run("move_file", { sourcePath, destinationPath }))[0].is_error).toBeFalsy();
    });
    expect(requestAndWait).not.toHaveBeenCalled();
    for (const move of moves) expect(await readFile(move.destinationPath, "utf8")).toBe(move.name);
    expect(await restoreCodeCheckpoint(sessionId, "turn", { cwd: project, extraAllowedDirectories: [] })).toEqual({ ok: true });
    for (const move of moves) expect(await readFile(move.sourcePath, "utf8")).toBe(move.name);
  });

  it.each(["strict"] as const)("approves a %s outside write with exactly one directory card", async (mode) => {
    manager.setMode(mode);
    const path = join(root, "outside.txt");
    await turn(async () => expect((await run("write_file", { path, content: "ok" }))[0].is_error).toBeFalsy());
    expect(requestAndWait).toHaveBeenCalledTimes(1);
    expect(requestAndWait).toHaveBeenCalledWith(expect.objectContaining({ kind: "out-of-allowed-dir" }));
    expect(await readFile(path, "utf8")).toBe("ok");
  });

  // The approval card says which side of a move lies outside the project from the paths the host found outside, compared with
  // the move's remembered source and destination. The gate hands both to the card as the runner made them, so they must
  // be spelled alike here, and the list must name every side that is outside, not only the one the host asks about.
  it.each([
    ["the file to move", "../outside.md", "moved.md", ["sourcePath"]],
    ["the place it moves to", "notes.md", "../moved.md", ["destinationPath"]],
    ["both", "../outside.md", "../moved.md", ["sourcePath", "destinationPath"]],
  ] as const)("names the sides of a move that lie outside the project in the move's own spelling: %s", async (_name, from, to, sides) => {
    manager.setMode("strict");
    for (const file of ["../outside.md", "notes.md"]) await writeFile(join(project, file), "kept");
    vi.spyOn(MoveFileTool.prototype, "execute").mockResolvedValue({ output: "done", isError: false });
    await turn(() => run("move_file", { sourcePath: from, destinationPath: to }));
    const request = requestAndWait.mock.calls[0]?.[0] as unknown as {
      kind?: string; outOfAllowedDir?: { candidatePath: string; outsidePaths?: readonly string[] };
      approvalMemory?: { kind: string; scope?: { kind: string; sourcePath?: string; destinationPath?: string } };
    } | undefined;
    expect(request?.kind).toBe("out-of-allowed-dir");
    expect(request?.approvalMemory?.scope?.kind).toBe("transfer");
    // The host asks about the first path outside, and lists all of them for the card.
    expect(request?.outOfAllowedDir?.candidatePath).toBe(request?.approvalMemory?.scope?.[sides[0]]);
    expect(request?.outOfAllowedDir?.outsidePaths).toEqual(sides.map((side) => request?.approvalMemory?.scope?.[side]));
  });

  it.each([".git/config", ".vscode/settings.json", ".husky/pre-commit", ".zshrc"].flatMap((relative) => (["strict"] as const).map((mode) => [relative, mode] as const)))("keeps %s behind a forced modal in %s", async (relative, mode) => {
    manager.setMode(mode);
    const path = join(project, relative);
    const review = vi.spyOn(manager, "dispatchReviewer");
    await turn(() => run("write_file", { path, content: "ok" }));
    expect(requestAndWait).toHaveBeenCalledTimes(1);
    expect(requestAndWait).toHaveBeenCalledWith(expect.objectContaining({ allowedChoices: ["allow-once", "deny-once"], forceExplicit: true, durableApprovalRecordAllowed: false, reason: relative.split("/")[0] }));
    expect(review).not.toHaveBeenCalled();
  });

  it("keeps a symlink escape behind a forced modal", async () => {
    const review = vi.spyOn(manager, "dispatchReviewer");
    await symlink(root, join(project, "escape"));
    await turn(() => run("write_file", { path: join(project, "escape/outside.txt"), content: "ok" }));
    expect(requestAndWait).toHaveBeenCalledTimes(1);
    expect(requestAndWait).toHaveBeenCalledWith(expect.objectContaining({ allowedChoices: ["allow-once", "deny-once"], forceExplicit: true, durableApprovalRecordAllowed: false, kind: "out-of-allowed-dir", reason: expect.stringMatching(/escapes the project/) }));
    expect(review).not.toHaveBeenCalled();
  });

  it("allows checkpointed secret writes but asks for secret reads and allows environment templates", async () => {
    const secretPath = join(project, ".env");
    const templatePath = join(project, ".env.example");
    await turn(async () => {
      expect((await run("write_file", { path: secretPath, content: "SECRET=value" }))[0].is_error).toBeFalsy();
      expect((await run("write_file", { path: templatePath, content: "EXAMPLE=value" }))[0].is_error).toBeFalsy();
      expect(requestAndWait).not.toHaveBeenCalled();
      expect((await run("read_file", { path: secretPath }))[0].is_error).toBeFalsy();
      expect(requestAndWait).toHaveBeenCalledTimes(1);
      expect(requestAndWait).toHaveBeenCalledWith(expect.objectContaining({ toolName: "read_file", target: { filePath: secretPath } }));
      expect((await run("read_file", { path: templatePath }))[0].is_error).toBeFalsy();
    });
    expect(requestAndWait).toHaveBeenCalledTimes(1);
    expect(await restoreCodeCheckpoint(sessionId, "turn", { cwd: project, extraAllowedDirectories: [] })).toEqual({ ok: true });
    await expect(readFile(secretPath)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(readFile(templatePath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each(["ask-rule", "staged", "unavailable", "no-turn"].flatMap((guard) => (["strict"] as const).map((mode) => [guard, mode] as const)))("still asks for %s in %s", async (guard, mode) => {
    manager.setMode(mode);
    if (guard === "ask-rule") manager.setRules([{ pattern: "write_file", action: "ask" }]);
    const action = async () => {
      if (guard === "unavailable") await markCodeCheckpointUnavailable();
      await run("write_file", { path: join(project, "guard.txt"), content: "ok" }, guard === "staged" ? { overlayTriggerOrigin: "overlay:meeting-detection" } : {});
    };
    if (guard === "no-turn") await action(); else await turn(action);
    expect(requestAndWait).toHaveBeenCalledTimes(1);
  });

  it("auto-allows and rewinds a regular file copy when both endpoints are in project", async () => {
    const sourcePath = join(project, "source"); await writeFile(sourcePath, "ok");
    const destinationPath = join(project, "copy");
    expect((await turn(() => run("copy_path", { sourcePath, destinationPath })))[0].is_error).toBeFalsy();
    expect(requestAndWait).not.toHaveBeenCalled();
    expect(await readFile(destinationPath, "utf8")).toBe("ok");
    expect(await restoreCodeCheckpoint(sessionId, "turn", { cwd: project, extraAllowedDirectories: [] })).toEqual({ ok: true });
    await expect(readFile(destinationPath)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(sourcePath, "utf8")).toBe("ok");
  });

  it("keeps directory copies on the ordinary approval route", async () => {
    const sourcePath = join(project, "tree"); await mkdir(sourcePath); await writeFile(join(sourcePath, "file"), "ok");
    expect((await turn(() => run("copy_path", { sourcePath, destinationPath: join(project, "copy") })))[0].is_error).toBeFalsy();
    expect(requestAndWait).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])("uses attended Auto review for an owner-away write only with a live recipient (%s)", async live => {
    manager.setMode("auto");
    hasToolApprovalRecipient.mockReturnValue(live);
    const review = vi.spyOn(manager, "dispatchReviewer").mockResolvedValue({
      verdict: { level: "low", reason: "reviewed write" }, outcome: "host-determined",
      cacheReason: "miss-not-found", judge: reviewerJudgeOutcomeForTest("allow", "reviewed write"),
    });
    const path = join(project, "notes.txt");
    const [result] = await run("write_file", { path, content: "reviewed" }, {
      permissionContext: { trustOrigin: "user-keyboard", start: COMMAND_LINE, approvalSurface: "interactive" },
    });
    expect(requestAndWait).not.toHaveBeenCalled();
    if (live) {
      expect(review).toHaveBeenCalledTimes(1);
      expect(result.is_error, String(result.content)).toBeFalsy();
      expect(await readFile(path, "utf8")).toBe("reviewed");
    } else {
      expect(review).not.toHaveBeenCalled();
      expect(result).toMatchObject({ is_error: true, content: expect.stringContaining("do not retry") });
      await expect(readFile(path)).rejects.toMatchObject({ code: "ENOENT" });
    }
  });

  it.each(["unavailable", "no-turn", "child-alive"])("preserves auto reviewer routing with %s checkpoint", async (reason) => {
    manager.setMode("auto");
    const review = vi.spyOn(manager, "dispatchReviewer").mockResolvedValue({
      verdict: { level: "low", reason: "reviewed write" }, outcome: "host-determined",
      cacheReason: "miss-not-found", judge: reviewerJudgeOutcomeForTest("allow", "reviewed write"),
    });
    const action = async () => {
      let release: (() => void) | undefined;
      if (reason === "unavailable") await markCodeCheckpointUnavailable();
      if (reason === "child-alive") release = await trackCodeCheckpointChild(sessionId);
      try {
        expect((await run("write_file", { path: join(project, "unrecoverable"), content: "approved" }))[0].is_error).toBeFalsy();
      } finally { release?.(); }
    };
    if (reason === "no-turn") await action(); else await turn(action);
    expect(review).toHaveBeenCalledTimes(1);
    expect(requestAndWait).not.toHaveBeenCalled();
    expect(await readFile(join(project, "unrecoverable"), "utf8")).toBe("approved");
  });

  it.each(["strict", "auto"] as const)("%s refuses a copy source replaced by a directory after permission admission", async (mode) => {
    manager.setMode(mode);
    const sourcePath = join(project, "source");
    const destinationPath = join(project, "copy");
    const priorPath = join(project, "prior-edit");
    await writeFile(sourcePath, "original");
    const execute = CopyPathTool.prototype.execute;
    vi.spyOn(CopyPathTool.prototype, "execute").mockImplementation(async function (this: CopyPathTool, input, context) {
      await rename(sourcePath, join(project, "original-source"));
      await mkdir(sourcePath);
      await writeFile(join(sourcePath, "child"), "must not copy this tree");
      return execute.call(this, input, context);
    });
    await turn(async () => {
      expect((await run("write_file", { path: priorPath, content: "recoverable" }))[0].is_error).toBeFalsy();
      const result = await run("copy_path", { sourcePath, destinationPath });
      expect(result[0].is_error).toBe(true);
      expect(result[0].content).toMatch(process.platform === "win32" ? t("be_executor.fileTargetChanged") : /checkpoint unavailable/i);
    });
    expect(requestAndWait).not.toHaveBeenCalled();
    await expect(readFile(destinationPath)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await restoreCodeCheckpoint(sessionId, "turn", { cwd: project, extraAllowedDirectories: [] })).toEqual({ ok: true });
    await expect(readFile(priorPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("enforces the required checkpoint at the executor mutation boundary", async () => {
    const execute = WriteFileTool.prototype.execute;
    vi.spyOn(WriteFileTool.prototype, "execute").mockImplementation(async function (this: WriteFileTool, input, context) {
      await markCodeCheckpointUnavailable();
      return execute.call(this, input, context);
    });
    const path = join(project, "checkpoint-lost");
    const result = await turn(() => run("write_file", { path, content: "must not write" }));
    expect(result[0].is_error).toBe(true);
    expect(result[0].content).toMatch(/checkpoint unavailable/i);
    expect(requestAndWait).not.toHaveBeenCalled();
    await expect(readFile(path)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("refuses a parent symlink swap after automatic permission admission", async () => {
    const parent = join(project, "parent");
    const outside = join(root, "external");
    await mkdir(parent); await mkdir(outside);
    const execute = WriteFileTool.prototype.execute;
    vi.spyOn(WriteFileTool.prototype, "execute").mockImplementation(async function (this: WriteFileTool, input, context) {
      await rename(parent, join(project, "original-parent"));
      await symlink(outside, parent);
      return execute.call(this, input, context);
    });
    const result = await turn(() => run("write_file", { path: join(parent, "new.txt"), content: "blocked" }, {
      permissionContext: { trustOrigin: "user-keyboard", additionalDirectories: [root] },
    }));
    expect(result[0].is_error).toBe(true);
    expect(result[0].content).toMatch(process.platform === "win32" ? t("be_executor.fileTargetChanged") : /project/i);
    expect(requestAndWait).not.toHaveBeenCalled();
    await expect(readFile(join(outside, "new.txt"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("preserves the existing reviewer lane for supported writes outside project roots", () => {
    manager.setMode("auto");
    const result = manager.checkDetailed("write_file", "builtin", "write", undefined, {
      fileWritePolicy: { insideProject: false, directoryApproved: false },
    });
    expect(result.decision).toBe("ask");
    expect(result.reviewer?.route).toBe("foreground-auto");
  });

  it("denies a Default-mode write in headless execution without a card", async () => {
    manager.setMode("strict");
    const path = join(project, "background");
    const onToolEnd = vi.fn();
    const results = await turn(() => run("write_file", { path, content: "no" }, { permissionContext: { trustOrigin: "user-keyboard", headless: true }, callbacks: { onToolEnd } }));
    expect(results[0].is_error).toBe(true);
    // The routine summary and a paired recipient get the no-approver notice from this marker.
    expect(onToolEnd).toHaveBeenCalledExactlyOnceWith("write_file", t("be_executor.headlessEditNoApprover"), true, expect.objectContaining({ hostDenial: "no-approver" }), undefined, expect.any(Number));
    expect(requestAndWait).not.toHaveBeenCalled();
    await expect(readFile(path)).rejects.toMatchObject({ code: "ENOENT" });
  });

  // The permission matching form lowercases the win32 drive letter. The checkpoint
  // identity must resolve the realpath-native spelling anyway, or every in-project
  // write shows a card. (win32-only: POSIX has no drive letter.)
  const lowerDrive = (p: string) => p.replace(/^([A-Za-z]:)/, (m) => m.toLowerCase());

  it.runIf(process.platform === "win32")("auto-allows an in-project write whose path carries a lowercase drive letter", async () => {
    await turn(async () => {
      expect((await run("write_file", { path: lowerDrive(join(project, "lower.txt")), content: "ok" }))[0].is_error).toBeFalsy();
    });
    expect(requestAndWait).not.toHaveBeenCalled();
    expect(await restoreCodeCheckpoint(sessionId, "turn", { cwd: project, extraAllowedDirectories: [] })).toEqual({ ok: true });
    await expect(readFile(join(project, "lower.txt"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.runIf(process.platform === "win32")("auto-allows an edit whose path carries a lowercase drive letter (covers the edit branch)", async () => {
    const path = join(project, "edit.txt");
    await writeFile(path, "before\n");
    await turn(async () => {
      await run("read_file", { path: lowerDrive(path) });
      expect((await run("edit_file", { path: lowerDrive(path), oldText: "before", newText: "after" }))[0].is_error).toBeFalsy();
    });
    expect(requestAndWait).not.toHaveBeenCalled();
    expect(await readFile(path, "utf8")).toBe("after\n");
    // Prove the edit branch actually recorded a checkpoint, not just that no card showed.
    expect(await restoreCodeCheckpoint(sessionId, "turn", { cwd: project, extraAllowedDirectories: [] })).toEqual({ ok: true });
    expect(await readFile(path, "utf8")).toBe("before\n");
  });

  it("asks before writing through a leaf symlink because the checkpoint cannot snapshot it", async () => {
    const realTarget = join(project, "real.txt");
    await writeFile(realTarget, "orig");
    const linkPath = join(project, "link.txt");
    await symlink(realTarget, linkPath);
    await turn(() => run("write_file", { path: linkPath, content: "via link" }));
    expect(requestAndWait).toHaveBeenCalledTimes(1);
  });

  it.runIf(process.platform === "win32")("keeps a junction escape behind the out-of-project card (B: membership denies)", async () => {
    await symlink(root, join(project, "jxescape"), "junction");
    await turn(() => run("write_file", { path: join(project, "jxescape", "outside.txt"), content: "ok" }));
    expect(requestAndWait).toHaveBeenCalledWith(expect.objectContaining({ kind: "out-of-allowed-dir" }));
  });

  it.runIf(process.platform === "win32")("auto-allows a write through an in-project junction (B: followed because it stays undoable)", async () => {
    const sub = join(project, "sub"); await mkdir(sub);
    await symlink(sub, join(project, "projlink"), "junction");
    await turn(async () => {
      expect((await run("write_file", { path: join(project, "projlink", "auto.txt"), content: "ok" }))[0].is_error).toBeFalsy();
    });
    expect(requestAndWait).not.toHaveBeenCalled();
    expect(await restoreCodeCheckpoint(sessionId, "turn", { cwd: project, extraAllowedDirectories: [] })).toEqual({ ok: true });
    await expect(readFile(join(sub, "auto.txt"))).rejects.toMatchObject({ code: "ENOENT" });
  });
});
