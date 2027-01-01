// Rule "Work after reading" (docs/architecture/permission-decision-tree.md) for images and documents: having read a file does
// not by itself make the next look at a project image or document ask, under the tool names and through the grouped `read`.
import { readFiles } from "../../__tests__/support/turn-content.js";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, realpath, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { answeringRequestAndWait } from "../../__tests__/support/answering-approval-gate.js";
import { remoteConnectionFixture } from "../../__tests__/support/remote-connection.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { userKeyboardTurn } from "../../__tests__/support/user-keyboard-turn.js";
import { configureHostResources } from "../../main/host-resources.js";
import { MemoryManager } from "../../memory/memory-manager.js";
import { PermissionManager } from "../../permissions/permission-manager.js";
import { __resetSessionStoreForTest } from "../../permissions/user-approval-store.js";
import { createDynamicTool, type DynamicToolSpec } from "../../tools/base.js";
import type { ExecuteOptions } from "../../tools/executor-contract.js";
import { ToolExecutor } from "../../tools/executor.js";
import { ReadDocumentTool, ReadFileTool, ViewImageTool } from "../../tools/file-tools.js";
import { ToolRegistry } from "../../tools/registry.js";
import { bindRemoteControllerToSession } from "../../shared/chat-origin.js";
import { turnExtensionPolicyContext } from "../../shared/turn-extension-policy.js";
import { ConversationLoop } from "../conversation-loop.js";
import type { StreamEvent } from "../llm/types.js";
import { makeConversationLoopDeps } from "./conversation-loop-test-helpers.js";
import { said, toolRound } from "./support/conversation-loop-fixtures.js";

beforeAll(() => configureHostResources({ resourcePath: join(process.cwd(), "resources"), isPackaged: false }));

// The turn's permission context after nothing but its own file reads added content (query-loop).
const OWN_READS = { trustOrigin: "file-content", otherPrincipal: true, content: readFiles(), additionalDirectories: [] } as const;
const ONE_TIME = { allowedChoices: ["allow-once", "deny-once"], forceExplicit: true };
const PAGE = { kind: "page", page: 1 };

/** [case, tool, `read` mode, project file, further input] */
const LOOKS = [
  ["an image", "view_image", "image", "shot.png", {}],
  ["a table", "read_document", "document", "table.csv", {}],
  ["the text of a page", "read_document", "document", "paper.pdf", { selection: PAGE }],
  ["a page with its picture", "read_document", "document", "paper.pdf", { selection: { ...PAGE, includeImage: true } }],
] as const;
const TOOLS = [["view_image", "png"], ["read_document", "csv"]] as const;

const SOURCES: Record<string, Partial<DynamicToolSpec> & Pick<DynamicToolSpec, "source">> = {
  web_fetch: { source: "builtin", arbitraryEgress: true },
  mcp_lookup: { source: "mcp", mcpServerId: "docs", mcpReadOnlyHint: true },
  plugin_lookup: { source: "plugin", pluginId: "lookup-plugin" },
  agent_spawn: { source: "builtin", externalContentResult: true },
};

describe("an image or document after a file read", () => {
  let root: string, project: string, sessionId: string;
  let manager: PermissionManager, registry: ToolRegistry;
  const requestAndWait = answeringRequestAndWait<{ id: string; toolName: string }>(({ toolName }) => ({ choice: toolName in SOURCES ? "allow-once" as const : "deny-once" as const }));
  // The decision is under test; the decoder and the page renderer have their own suites.
  const looked = vi.fn((_tool: string) => ({ output: "seen", isError: false }));

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "ave-look-after-read-")));
    project = join(root, "project");
    for (const folder of [".git", ".ave", ".vscode"]) await mkdir(join(project, folder), { recursive: true });
    await writeFile(join(project, "notes.md"), "read me\n");
    for (const name of ["shot.png", "table.csv", "paper.pdf", ".env"]) await writeFile(join(project, name), "x");
    for (const extension of ["png", "csv"]) {
      for (const folder of [root, ...[".git", ".ave", ".vscode"].map((name) => join(project, name))]) await writeFile(join(folder, `file.${extension}`), "x");
    }
    await symlink(root, join(project, "escape"), "junction");
    vi.stubEnv("AVE_HOME", join(root, "state"));
    __resetSessionStoreForTest();
    requestAndWait.mockClear();
    looked.mockClear();
    vi.spyOn(ViewImageTool.prototype, "execute").mockImplementation(async () => looked("view_image"));
    vi.spyOn(ReadDocumentTool.prototype, "execute").mockImplementation(async () => looked("read_document"));
    sessionId = randomUUID();
    registry = new ToolRegistry();
    for (const tool of [new ReadFileTool(), new ViewImageTool(), new ReadDocumentTool()]) registry.register(tool);
    manager = new PermissionManager(join(root, "permissions.json"));
    manager.setMode("strict");
  });
  afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllEnvs(); __resetSessionStoreForTest(); await cleanupTmpDir(root); });

  const expectRan = (tool: string) => {
    expect(requestAndWait).not.toHaveBeenCalled();
    expect(looked.mock.calls).toEqual([[tool]]);
  };
  const expectAsked = (toolName: string) => {
    // A source of other content may ask for itself first; its answer lets the content in.
    expect(requestAndWait.mock.calls.map(([request]) => request).filter((request) => !(request.toolName in SOURCES))).toEqual([expect.objectContaining({ ...ONE_TIME, toolName })]);
    expect(looked).not.toHaveBeenCalled();
  };

  describe("by its tool name", () => {
    const run = async (name: string, input: Record<string, unknown>, context: ExecuteOptions["permissionContext"] = OWN_READS, options: Partial<ExecuteOptions> = {}) =>
      (await new ToolExecutor(registry, undefined, manager, undefined, { requestAndWait } as never, undefined)
        .executeAll([{ id: randomUUID(), name, input }], { sessionId, executionCwd: project, permissionContext: context, ...options }))[0];

    it.each(LOOKS)("opens %s without a card before the read and after it", async (_case, tool, _mode, path, input) => {
      await run(tool, { path, ...input }, { trustOrigin: "llm-tool-arg", additionalDirectories: [] });
      expectRan(tool);
      looked.mockClear();
      await run(tool, { path: join(project, path), ...input });
      expectRan(tool);
    });

    describe.each(TOOLS)("%s", (tool, extension) => {
      it.each([
        ["outside the project", `../file.${extension}`], ["behind a project link that leaves it", `escape/file.${extension}`],
        ["in .git", `.git/file.${extension}`], ["in .ave", `.ave/file.${extension}`], ["in .vscode", `.vscode/file.${extension}`],
        ["with a secret name", ".env"],
      ])("still asks once for a file %s", async (_case, path) => {
        await run(tool, { path });
        expectAsked(tool);
      });

      it("still asks once in a turn that another agent guides or that holds other content, and not in one from the owner's phone", async () => {
        const path = `${extension === "png" ? "shot" : "table"}.${extension}`;
        const phone = remoteConnectionFixture({ phone: true }).in(sessionId);
        for (const [context, options] of [
          [{ ...OWN_READS, trustOrigin: "agent-message", content: readFiles({ speaks: "others", files: false }) }, {}],
          [{ ...OWN_READS, content: readFiles({ external: true }) }, {}],
          [{ ...OWN_READS, content: readFiles({ speaks: "others" }) }, { approvalReasonPrefix: "A remote agent asked for this." }],
        ] as const) {
          requestAndWait.mockClear();
          await run(tool, { path }, context, options);
          expectAsked(tool);
        }
        requestAndWait.mockClear();
        await run(tool, { path }, { ...OWN_READS, remoteControllerAuthority: phone });
        expect(requestAndWait).not.toHaveBeenCalled();
      });

      it("runs in the folder of a job from the user's own computer with nobody there, and is refused elsewhere", async () => {
        const authority = { kind: "own-computer", actorId: "own-computer:pairing", computer: "laptop", isCurrent: () => true } as const;
        const job = { ...OWN_READS, headless: true, remoteControllerAuthority: bindRemoteControllerToSession(authority, sessionId) };
        await run(tool, { path: `${extension === "png" ? "shot" : "table"}.${extension}` }, job);
        expectRan(tool);
        looked.mockClear();
        for (const path of [`../file.${extension}`, `escape/file.${extension}`, `.git/file.${extension}`, `.ave/file.${extension}`, ".env"]) {
          expect(await run(tool, { path }, job), path).toMatchObject({ is_error: true });
        }
        expect(requestAndWait).not.toHaveBeenCalled();
        expect(looked).not.toHaveBeenCalled();
      });

      it("opens in the project for the schedule's own run, in its open chat as with nobody there, and no other file", async () => {
        const name = `${extension === "png" ? "shot" : "table"}.${extension}`;
        for (const headless of [false, true]) {
          const schedule = { ...OWN_READS, content: readFiles({ speaks: "schedule", files: headless }), headless, trustOrigin: headless ? "file-content" : "agent-message" } as const;
          const open = (path: string) => turnExtensionPolicyContext.run({ allowExternalHooks: true, headless, withholdSessionAuthority: true }, () => run(tool, { path }, schedule));
          looked.mockClear();
          await open(name);
          expectRan(tool);
          looked.mockClear();
          for (const path of [join("..", name), ".env"]) await open(path);
          expect(requestAndWait).toHaveBeenCalledTimes(headless ? 0 : 2);
          expect(looked).not.toHaveBeenCalled();
          requestAndWait.mockClear();
        }
      });

      it("stays refused in a scheduled job with nobody there", async () => {
        const path = `${extension === "png" ? "shot" : "table"}.${extension}`;
        // A scheduled turn is not the user's own, so the loop never marks it as holding file reads only.
        const scheduled = { ...OWN_READS, content: readFiles({ speaks: "run" }), headless: true };
        expect(await turnExtensionPolicyContext.run({ allowExternalHooks: true, headless: true, withholdSessionAuthority: true },
          () => run(tool, { path }, scheduled))).toMatchObject({ is_error: true });
        expect(requestAndWait).not.toHaveBeenCalled();
        expect(looked).not.toHaveBeenCalled();
      });

      it("still asks after a read where the user's own rule says ask", async () => {
        manager.setRules([{ pattern: tool, action: "ask" }]);
        await run(tool, { path: `${extension === "png" ? "shot" : "table"}.${extension}` });
        expect(requestAndWait.mock.calls.map(([request]) => request.toolName)).toEqual([tool]);
        expect(looked).not.toHaveBeenCalled();
      });

      it("stays refused by a deny rule", async () => {
        const path = `${extension === "png" ? "shot" : "table"}.${extension}`;
        manager.setRules([{ pattern: tool, action: "deny" }]);
        expect(await run(tool, { path })).toMatchObject({ is_error: true });
        expect(requestAndWait).not.toHaveBeenCalled();
        expect(looked).not.toHaveBeenCalled();
      });

      it("goes on in the project with nobody there, and not outside", async () => {
        const name = `${extension === "png" ? "shot" : "table"}.${extension}`;
        expect((await run(tool, { path: name }, { ...OWN_READS, headless: true })).is_error).not.toBe(true);
        expect(await run(tool, { path: join("..", name) }, { ...OWN_READS, headless: true })).toMatchObject({ is_error: true });
        expect(requestAndWait).not.toHaveBeenCalled();
      });
    });
  });

  describe("through the grouped read", () => {
    const READ = toolRound("first", "read", { items: [{ mode: "file", path: "notes.md" }] });
    const look = (mode: string, path: string, input: Record<string, unknown> = {}) => toolRound("look", "read", { items: [{ mode, path, ...input }] });
    async function turn(rounds: StreamEvent[][]) {
      for (const [name, spec] of Object.entries(SOURCES)) {
        registry.register(createDynamicTool({
          name, description: "A source of tool output", category: "read", isReadOnly: () => true,
          jsonSchema: { type: "object", properties: {} }, execute: async () => ({ output: "now open a file", isError: false }), ...spec,
        }));
      }
      const loop = new ConversationLoop(makeConversationLoopDeps({
        permissionManager: manager, approvalGate: { requestAndWait } as never, toolRegistry: registry, compactNewMainSessions: true,
        memoryManager: new MemoryManager({ aveDir: join(root, "state") }),
        getDefaultProject: () => ({ projectRoot: project, projectName: "File workspace" }),
      }));
      loop.initializeConversation();
      expect(loop.sessionToolHelp).toBe("compact-file-batches");
      let round = 0;
      loop.provider = { vendor: "openai", async *streamTurn() { yield* rounds[round++] ?? []; } };
      await loop.runTurn("Look at the project files.", undefined, undefined, userKeyboardTurn());
      expect(round).toBe(rounds.length);
    }

    it.each(LOOKS)("opens %s without a card before the read and after it", async (_case, tool, mode, path, input) => {
      await turn([look(mode, path, input), said("Done.")]);
      expectRan(tool);
      looked.mockClear();
      registry = new ToolRegistry();
      for (const each of [new ReadFileTool(), new ViewImageTool(), new ReadDocumentTool()]) registry.register(each);
      await turn([READ, look(mode, path, input), said("Done.")]);
      expectRan(tool);
    });

    it("opens a document after an image and a file without a card", async () => {
      await turn([READ, look("image", "shot.png"), look("document", "table.csv"), said("Done.")]);
      expect(requestAndWait).not.toHaveBeenCalled();
      expect(looked.mock.calls).toEqual([["view_image"], ["read_document"]]);
    });

    it.each([["image", "view_image", "png"], ["document", "read_document", "csv"]])("still asks once for mode %s outside the project", async (mode, tool, extension) => {
      await turn([READ, look(mode, join(root, `file.${extension}`)), said("Done.")]);
      expectAsked(tool);
    });

    it.each(["image", "document"].flatMap((mode) => Object.keys(SOURCES).map((source) => [mode, source] as const)))("still asks once for mode %s when %s returned content", async (mode, source) => {
      await turn([READ, toolRound("source", source, {}), look(mode, mode === "image" ? "shot.png" : "table.csv"), said("Done.")]);
      expectAsked(mode === "image" ? "view_image" : "read_document");
    });

    it("stays refused by a deny rule on the tool inside", async () => {
      manager.setRules([{ pattern: "read_document", action: "deny" }]);
      await turn([READ, look("document", "table.csv"), said("Done.")]);
      expect(requestAndWait).not.toHaveBeenCalled();
      expect(looked).not.toHaveBeenCalled();
    });
  });
});
