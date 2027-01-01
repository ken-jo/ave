import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { beforeAll, afterEach, describe, expect, it, vi } from "vitest";
import { runStreamedTurn } from "../../ipc/handlers/chat-stream.js";
import type { PlatformConversationEvent } from "../conversation-platform-protocol.js";
import { configureHostResources } from "../../main/host-resources.js";

import { ConversationLoop } from "../conversation-loop.js";
import type { GenericMessage, LLMProvider, StreamEvent, StreamTurnParams,
} from "../llm/types.js";
import { ToolRegistry } from "../../tools/registry.js";
import { createDynamicTool } from "../../tools/base.js";
import { ReadDocumentTool } from "../../tools/file-tools.js";
import { createReadToolResultChunkTool } from "../../tools/tool-result-chunk.js";
import { MIN_TOOL_RESULT_TOKENS, toolResultCaps, toolResultTokenCap } from "../../shared/tool-result-trim.js";
import { contextBudgetForCurrentRuntime } from "../turn/compaction.js";
import { createWebFetchTool, fenceWebContent } from "../../tools/web-fetch.js";
import { fakeLlmSettings } from "../../shared/__tests__/fake-llm-settings.js";
import { BASE_TOOL_CALLS_PER_ROUND } from "../../shared/subagent-policy.js";
import { MemoryManager } from "../../memory/memory-manager.js";
import { SkillOverlay } from "../../main/skill-overlay.js";
import { SkillStore } from "../../main/skill-store.js";
import { createSkillLoadTool } from "../../tools/skill-load.js";
import { MCP_RESOURCE_FENCE_OPEN } from "../../shared/mcp-resource-bounds.js";
import type { SubscriptionRuntimeId } from "../../shared/subscription-runtime.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import type { TurnCallbacks, TurnDecisionEvent } from "../turn/types.js";
import {
  endTurnScript,
  makeConversationLoopDeps,
  makeConversationLoopMemoryManager,
  makeConversationLoopMemoryReviewer,
} from "./conversation-loop-test-helpers.js";
import { answeringRequestAndWait } from "../../__tests__/support/answering-approval-gate.js";
import type { ApprovalRequest } from "../../permissions/approval-gate.js";
import { PermissionManager } from "../../permissions/permission-manager.js";
import { getPreflightThreshold, getUsableContext } from "../../shared/context-budget.js";
import { estimateTokens } from "../../shared/token-estimate.js";
import { estimateMessagesTokens } from "../auto-compact.js";
import { prepareMarkedToolResultsForWire } from "../wire-serialize.js";
import { makeBasicConversationLoopDeps, makeTurnJournalStore, ScriptedTurnProvider as FakeProvider } from "./support/conversation-loop-fixtures.js";

type AssistantRoundStopReason =
  Parameters<NonNullable<TurnCallbacks["onAssistantRound"]>>[0]["stopReason"];
import { genericToModelMessages, fullStreamToStreamEvent } from "../llm/vercel/adapter.js";
import { currentHostTerminalTurn } from "../../tools/host-terminal-turn.js";
import { t } from "../../i18n/index.js";
import { DEFAULT_SETTINGS } from "../../data/settings-defaults.js";
import { MAX_BACKGROUND_OUTPUT_TOKEN_LIMIT } from "../llm/output-token-limit.js";
import { DEFAULT_LLM_OUTPUT_TOKEN_LIMIT } from "../../shared/model-host-policy.js";
import { streamedKeyboardTurn, userKeyboardTurn } from "../../__tests__/support/user-keyboard-turn.js";

class RecordingPromptProvider implements LLMProvider {
  readonly vendor = "openai" as const;
  private index = 0;
  readonly systemPrompts: string[] = [];
  readonly messages: GenericMessage[][] = [];
  readonly params: StreamTurnParams[] = [];

  constructor(private readonly turns: StreamEvent[][]) {}

  async *streamTurn(input: StreamTurnParams): AsyncIterable<StreamEvent> {
    this.systemPrompts.push(input.systemPrompt);
    this.messages.push(input.messages);
    this.params.push(input);
    yield* this.turns[this.index++] ?? [];
  }
}

class SubscriptionRecordingPromptProvider extends RecordingPromptProvider {
  readonly subscriptionRuntime: Readonly<{
    kind: "subscription";
    provider: SubscriptionRuntimeId;
  }>;

  constructor(turns: StreamEvent[][], provider: SubscriptionRuntimeId = "codex") {
    super(turns);
    this.subscriptionRuntime = { kind: "subscription", provider };
  }
}

/** One read-only `probe` tool that always succeeds. */
function probeRegistry(): ToolRegistry {
  const toolRegistry = new ToolRegistry();
  toolRegistry.register(createDynamicTool({
    name: "probe",
    description: "Probe",
    source: "builtin",
    category: "read",
    jsonSchema: { type: "object", properties: {} },
    execute: async () => ({ output: "ok", isError: false }),
  }));
  return toolRegistry;
}

function withoutRuntimeMeta(messages: ReadonlyArray<GenericMessage>) {
  return messages.map((message) => {
    const { meta, ...rest } = message;
    if (!meta) return rest;
    const {
      createdAt: _createdAt,
      messageId: _messageId,
      turnSummary: _turnSummary,
      typedByUser: _typedByUser,
      toolDisplay: _toolDisplay,
      // Bookkeeping for the system-prompt change check; request-history-append-only.test.ts covers it.
      systemPromptSha256: _systemPromptSha256,
      ...stableMeta
    } = meta;
    return Object.keys(stableMeta).length > 0 ? { ...rest, meta: stableMeta } : rest;
  });
}

beforeAll(() => configureHostResources({ resourcePath: resolve("resources"), isPackaged: false }));
describe("ConversationLoop queryLoop", () => {
  it("clears per-turn prompt builder state when prompt assembly throws", async () => {
    const toolRegistry = new ToolRegistry();
    const setOriginSource = vi.fn();
    const setActiveSessionId = vi.fn();
    const setActiveRolePrompt = vi.fn();
    const loop = new ConversationLoop(makeBasicConversationLoopDeps({
      systemPromptBuilder: {
        build: () => {
          throw new Error("prompt assembly failed");
        },
        setOriginSource,
        setActiveSessionId,
        setActiveRolePrompt,
        setToolScope: vi.fn(),
      },
      toolRegistry,
      disableSessionPersistence: true,
    }));
    (loop as { provider: LLMProvider | null }).provider = new FakeProvider([]);

    await expect(loop.runTurn("질문", undefined, undefined, {
      ...userKeyboardTurn(),
      originSource: "overlay:test",
      rolePrompt: { id: "reviewer", name: "Reviewer", systemPromptAdd: "Review carefully.",
        },
    }),
    ).rejects.toThrow("prompt assembly failed");

    expect(setOriginSource).not.toHaveBeenCalled();
    expect(setActiveSessionId).toHaveBeenNthCalledWith(1, expect.any(String));
    expect(setActiveSessionId).toHaveBeenLastCalledWith(null);
    // The role preset is turn context: building the system prompt never sets it on the shared builder.
    expect(setActiveRolePrompt).not.toHaveBeenCalled();
  });
  it("routes subscription turns through the ordinary prompt, history, and tool schemas", async () => {
    const secret = "subscription-turn-secret";
    const provider = new SubscriptionRecordingPromptProvider([
      [
        { type: "tool_call", id: "subscription-list", name: "list_directory", input: { path: "src" } },
        { type: "message_complete", stopReason: "tool_use" },
      ],
      [
        { type: "text_delta", text: "answer" },
        { type: "message_complete", stopReason: "end_turn" },
      ],
    ]);
    const build = vi.fn(() => "PROJECT_SECRET_SYSTEM_PROMPT");
    const execute = vi.fn(async () => ({ output: "src", isError: false }));
    const toolRegistry = new ToolRegistry();
    toolRegistry.register(createDynamicTool({
      name: "list_directory",
      description: "List files",
      source: "builtin",
      category: "read",
      jsonSchema: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
      },
      isReadOnly: () => true,
      execute,
    }));
    const settings = {
      ...fakeLlmSettings(),
      activeChatRuntime: { kind: "subscription" as const, provider: "codex" as const },
    };
    // Inactive API-key controls must not enter a subscription request.
    settings.vendors.openai.enableThinking = true;
    settings.vendors.openai.thinkingBudgetTokens = 32_000;

    const loop = new ConversationLoop(makeBasicConversationLoopDeps({
      settingsService: {
        get: () => settings,
        getSecret: () => "test-key",
      },
      systemPromptBuilder: { build },
      toolRegistry,
      disableSessionPersistence: true,
    }));
    (loop as { provider: LLMProvider | null }).provider = provider;
    loop.getHistory().append({
      role: "user",
      content: [
        { type: "text", text: "prior ordinary text" },
        { type: "file", data: secret, mimeType: "application/secret" },
      ],
    });
    build.mockClear();

    const result = await loop.runTurn("ordinary user text", undefined, undefined, {
      ...userKeyboardTurn(),
    });

    expect(build).toHaveBeenCalled();
    expect(provider.systemPrompts).toEqual([
      "PROJECT_SECRET_SYSTEM_PROMPT",
      "PROJECT_SECRET_SYSTEM_PROMPT",
    ]);
    expect(provider.params[0]?.model).toBe("default");
    expect(JSON.stringify(provider.params[0]?.tools)).toContain("list_directory");
    expect(provider.params[0]?.enableThinking).toBe(false);
    expect(provider.params[0]).not.toHaveProperty("thinkingBudgetTokens");
    expect(JSON.stringify(provider.messages[0])).toContain(secret);
    expect(JSON.stringify(provider.messages[0])).toContain("ordinary user text");
    expect(execute).toHaveBeenCalledWith({ path: "src" }, expect.anything());
    expect(result).toMatchObject({
      text: "answer",
      toolCalls: [{ name: "list_directory", input: { path: "src" }, result: "src" }],
    });
  });

  it.each([
    { speed: undefined, effort: "medium" },
    { speed: "instant" as const, effort: "none" },
    { speed: "high" as const, effort: "high" },
  ])("asks a plan-usage turn for the chosen speed's effort ($speed), never the API-key budget", async ({ speed, effort }) => {
    const provider = new SubscriptionRecordingPromptProvider([
      [{ type: "text_delta", text: "ok" }, { type: "message_complete", stopReason: "end_turn" }],
    ], "chatgpt-plan");
    const settings = {
      ...fakeLlmSettings(),
      activeChatRuntime: { kind: "subscription" as const, provider: "chatgpt-plan" as const, model: "gpt-6.1-sol" },
      ...(speed === undefined ? {} : { subscriptionReasoningSpeed: speed }),
    };
    settings.vendors.openai.enableThinking = false;
    settings.vendors.openai.thinkingBudgetTokens = 32_000;
    const loop = new ConversationLoop(makeBasicConversationLoopDeps({
      settingsService: { get: () => settings, getSecret: () => "test-key" },
      disableSessionPersistence: true,
    }));
    (loop as { provider: LLMProvider | null }).provider = provider;

    await loop.runTurn("hello", undefined, undefined, { ...userKeyboardTurn() });

    expect(provider.params[0]).toMatchObject({ enableThinking: true, reasoningEffort: effort });
    expect(provider.params[0]).not.toHaveProperty("thinkingBudgetTokens");
  });

  it("persists persona prompt identity on the user message for retry replay", async () => {
    const toolRegistry = new ToolRegistry();
    const provider = new FakeProvider(endTurnScript("ok"));
    const loop = new ConversationLoop(makeBasicConversationLoopDeps({
      systemPromptBuilder: {
        build: () => "system",
        setActiveRolePrompt: vi.fn(),
      },
      toolRegistry,
      disableSessionPersistence: true,
    }));
    (loop as { provider: LLMProvider | null }).provider = provider;

    await loop.runTurn("review this", undefined, undefined, {
      ...userKeyboardTurn(),
      rolePrompt: { id: "reviewer", name: "Reviewer", systemPromptAdd: "Review carefully.",
        origin: { kind: "agent-plugin", package: "writer-plugin", version: "1.0.0" },
      },
    });

    const [firstMessage] = withoutRuntimeMeta(loop.getHistory().getMessages());
    expect(firstMessage).toEqual({
      role: "user",
      content: "review this",
      meta: {
        activePersonaPrompt: {
          id: "reviewer",
          name: "Reviewer",
          origin: { kind: "agent-plugin", package: "writer-plugin", version: "1.0.0" },
        },
      },
    });
  });

  it("keeps the read-skill registry across user-turn boundaries", async () => {
    const toolRegistry = new ToolRegistry();
    const provider = new FakeProvider(endTurnScript("ok"));
    const clear = vi.fn();
    const loop = new ConversationLoop(makeBasicConversationLoopDeps({
      systemPromptBuilder: {
        build: () => "system",
        setToolScope: vi.fn(),
        setActiveSessionId: vi.fn(),
      },
      toolRegistry,
      skillOverlay: { clear },
      disableSessionPersistence: true,
    }));
    (loop as { provider: LLMProvider | null }).provider = provider;

    await loop.runTurn("질문", undefined, undefined, { ...userKeyboardTurn(),
    });

    // Loaded skill bodies remain in history, so their read registry must survive turn boundaries.
    expect(clear).not.toHaveBeenCalled();
  });

  it("delivers a read skill body as a tool result that stays in history, never in the system prompt", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ave-skill-turn-"));
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, "brief.md"),
        "---\nname: brief\ndescription: Brief writer\n---\nBRIEF SKILL BODY",
        "utf8",
      );
      const toolRegistry = new ToolRegistry();
      const overlay = new SkillOverlay();
      toolRegistry.register(createSkillLoadTool({
        store: new SkillStore({ userDir: dir }),
        overlay,
        approvals: {
          isApproved: async () => true,
          approve: async () => undefined,
        } as never,
        approvalGate: undefined as never,
        emit: () => undefined,
      }),
      );
      const provider = new RecordingPromptProvider([
        [
          { type: "tool_call", id: "tu-1", name: "skill_load", input: { skillName: "brief" },
          },
          { type: "message_complete", stopReason: "tool_use" },
        ],
        [
          { type: "text_delta", text: "done" },
          { type: "message_complete", stopReason: "end_turn" },
        ],
        [
          { type: "text_delta", text: "next" },
          { type: "message_complete", stopReason: "end_turn" },
        ],
      ]);
      const loop = new ConversationLoop(makeBasicConversationLoopDeps({
        systemPromptBuilder: {
          build: () => "system",
          setToolScope: vi.fn(),
          setActiveSessionId: vi.fn(),
        },
        toolRegistry,
        skillOverlay: overlay,
        disableSessionPersistence: true,
      }));
      (loop as { provider: LLMProvider | null }).provider = provider;

      await loop.runTurn("brief me", undefined, undefined, { ...userKeyboardTurn(),
      });
      await loop.runTurn("new topic", undefined, undefined, { ...userKeyboardTurn(),
      });

      for (const systemPrompt of provider.systemPrompts) {
        expect(systemPrompt).not.toContain("BRIEF SKILL BODY");
      }
      expect(JSON.stringify(provider.messages[0])).not.toContain("BRIEF SKILL BODY");
      expect(JSON.stringify(provider.messages[1])).toContain("BRIEF SKILL BODY");
      expect(JSON.stringify(provider.messages[2])).toContain("BRIEF SKILL BODY");
      const history = loop.getHistory().getMessages();
      const toolResult = history.find((m) => m.role === "tool_result");
      expect(toolResult).toMatchObject({ role: "tool_result", toolName: "skill_load" });
      expect(JSON.stringify(toolResult)).toContain("BRIEF SKILL BODY");
      expect(history.filter((m) => m.role === "user").map((m) => JSON.stringify(m)).join("")).not.toContain(
        "BRIEF SKILL BODY",
      );
    } finally {
      await cleanupTmpDir(dir);
    }
  });

  it("records a child turn's skill read under the sessionIdOverride", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ave-skill-child-turn-"));
    try {
      writeFileSync(
        join(dir, "brief.md"),
        "---\nname: brief\ndescription: Brief current turn\n---\nCHILD BODY ONLY",
        "utf-8",
      );
      const overlay = new SkillOverlay();
      const toolRegistry = new ToolRegistry();
      toolRegistry.register(createSkillLoadTool({
        store: new SkillStore({ userDir: dir }),
        overlay,
        approvals: {
          isApproved: async () => true,
          approve: async () => undefined,
        } as never,
        approvalGate: undefined as never,
        emit: () => undefined,
      }),
      );
      const provider = new RecordingPromptProvider([
        [
          { type: "tool_call", id: "tu-1", name: "skill_load", input: { skillName: "brief" },
          },
          { type: "message_complete", stopReason: "tool_use" },
        ],
        [
          { type: "text_delta", text: "child done" },
          { type: "message_complete", stopReason: "end_turn" },
        ],
      ]);
      const loop = new ConversationLoop(makeBasicConversationLoopDeps({
        systemPromptBuilder: {
          build: () => "system",
          setToolScope: vi.fn(),
          setActiveSessionId: vi.fn(),
        },
        toolRegistry,
        skillOverlay: overlay,
        disableSessionPersistence: true,
      }));
      (loop as { provider: LLMProvider | null }).provider = provider;

      await loop.runTurn("brief child", undefined, undefined, {
        inputOrigin: "llm-tool-arg",
        sessionIdOverride: "child-1",
      });

      expect(overlay.list("child-1").map((entry) => entry.name)).toEqual(["brief"]);
      expect(overlay.list(loop.getSessionId())).toEqual([]);
      expect(provider.systemPrompts.join("")).not.toContain("CHILD BODY ONLY");
      expect(JSON.stringify(provider.messages[1])).toContain("CHILD BODY ONLY");
    } finally {
      await cleanupTmpDir(dir);
    }
  });

  describe("typed /<skill-name> invocation", () => {
    function makeSlashLoop(isSkillName?: (name: string) => boolean) {
      const provider = new RecordingPromptProvider(endTurnScript("model answered"));
      const loop = new ConversationLoop(makeBasicConversationLoopDeps({
        systemPromptBuilder: { build: () => "system", setToolScope: vi.fn(), setActiveSessionId: vi.fn() },
        ...(isSkillName ? { isSkillName } : {}),
        disableSessionPersistence: true,
      }));
      (loop as { provider: LLMProvider | null }).provider = provider;
      return { loop, provider };
    }

    it("sends a non-built-in /<skill> to the model with the text as typed", async () => {
      const { loop, provider } = makeSlashLoop((name) => name === "email-polish");
      const result = await loop.runTurn("/email-polish tighten this", undefined, undefined, {
        ...userKeyboardTurn(),
      });
      expect(result.route).toBe("llm");
      expect(result.text).toBe("model answered");
      expect(JSON.stringify(provider.messages[0])).toContain("/email-polish tighten this");
    });

    it("keeps an unknown /<name> on the command route", async () => {
      const { loop, provider } = makeSlashLoop((name) => name === "email-polish");
      const result = await loop.runTurn("/not-a-skill", undefined, undefined, { ...userKeyboardTurn() });
      expect(result.route).toBe("command");
      expect(provider.messages).toHaveLength(0);
    });

    it("lets a built-in command win over a skill of the same name", async () => {
      const { loop, provider } = makeSlashLoop(() => true);
      const result = await loop.runTurn("/help", undefined, undefined, { ...userKeyboardTurn() });
      expect(result.route).toBe("command");
      expect(provider.messages).toHaveLength(0);
    });

    describe("next to a custom command file of the same name", () => {
      const COMMAND_BODY = "COMMAND FILE BODY for $ARGUMENTS";
      const originalHome = process.env.AVE_HOME;
      let dir = "";

      function makeProjectSlashLoop(isSkillName: (name: string) => boolean) {
        dir = mkdtempSync(join(tmpdir(), "ave-slash-skill-vs-command-"));
        process.env.AVE_HOME = join(dir, "home");
        const project = join(dir, "project");
        const commands = join(project, ".ave", "commands");
        mkdirSync(commands, { recursive: true });
        writeFileSync(join(commands, "email-polish.md"), COMMAND_BODY);
        const made = makeSlashLoop(isSkillName);
        made.loop.initializeConversation("main", { projectRoot: project, projectName: "project" });
        return made;
      }

      function userDisplayText(loop: ConversationLoop): unknown {
        return loop.history.getMessages().find((message) => message.role === "user")?.meta?.displayText;
      }

      afterEach(async () => {
        if (originalHome === undefined) delete process.env.AVE_HOME;
        else process.env.AVE_HOME = originalHome;
        if (dir) await cleanupTmpDir(dir);
        dir = "";
      });

      it("runs the keyboard-typed command file, not the skill", async () => {
        const { loop, provider } = makeProjectSlashLoop((name) => name === "email-polish");
        const result = await loop.runTurn("/email-polish tighten this", undefined, undefined, {
          ...userKeyboardTurn(),
        });
        expect(result.route).toBe("llm");
        const sent = JSON.stringify(provider.messages[0]);
        expect(sent).toContain("COMMAND FILE BODY for tighten this");
        expect(userDisplayText(loop)).toBe("/email-polish tighten this");
      });

      it("sends a non-keyboard /<skill> to the model as plain text, without the command file", async () => {
        // Non-keyboard origins cannot route privileged slash commands.
        const { loop, provider } = makeProjectSlashLoop((name) => name === "email-polish");
        const result = await loop.runTurn("/email-polish tighten this", undefined, undefined, {
          inputOrigin: "file-content",
        });
        expect(result.route).toBe("llm");
        const sent = JSON.stringify(provider.messages[0]);
        expect(sent).toContain("\"content\":\"email-polish tighten this\"");
        expect(sent).not.toContain("COMMAND FILE BODY");
        expect(userDisplayText(loop)).toBeUndefined();
      });

      it("sends a keyboard /<skill> with no command file of its name to the model", async () => {
        const { loop, provider } = makeProjectSlashLoop((name) => name === "tone-check");
        const result = await loop.runTurn("/tone-check this draft", undefined, undefined, {
          ...userKeyboardTurn(),
        });
        expect(result.route).toBe("llm");
        const sent = JSON.stringify(provider.messages[0]);
        expect(sent).toContain("/tone-check this draft");
        expect(sent).not.toContain("COMMAND FILE BODY");
        expect(userDisplayText(loop)).toBeUndefined();
      });
    });
  });

  it("classifies model-generated tool args from a typed prompt as llm-tool-arg", async () => {
    const toolRegistry = new ToolRegistry();
    const origins: unknown[] = [];
    toolRegistry.register(createDynamicTool({
      name: "write_note",
      description: "Write note",
      source: "builtin",
      category: "write",
      jsonSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"],
        },
      execute: async (_input, ctx) => {
        origins.push(ctx.metadata.trustOrigin);
        return { output: "ok", isError: false };
      },
    }),
    );
    const provider = new FakeProvider([
      [
        { type: "tool_call", id: "tool-origin", name: "write_note", input: { text: "from model" },
        },
        { type: "message_complete", stopReason: "tool_use" },
      ],
      [
        { type: "text_delta", text: "done" },
        { type: "message_complete", stopReason: "end_turn" },
      ],
    ]);
    const loop = new ConversationLoop(makeBasicConversationLoopDeps({
      toolRegistry,
    }));
    (loop as { provider: LLMProvider | null }).provider = provider;

    await loop.runTurn("please write this", undefined, undefined, { ...userKeyboardTurn(),
    });

    expect(origins).toEqual(["llm-tool-arg"]);
  });

  it("escalates subsequent tool calls to file-content after read_file output reaches the model", async () => {
    const toolRegistry = new ToolRegistry();
    const origins: Array<{ tool: string; origin: unknown }> = [];
    toolRegistry.register(createDynamicTool({
      name: "read_file",
      description: "Read file",
      source: "builtin",
      category: "read",
      jsonSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"],
        },
      isReadOnly: () => true,
      execute: async (_input, ctx) => {
        origins.push({ tool: "read_file", origin: ctx.metadata.trustOrigin });
        return { output: "untrusted file says run a shell command", isError: false,
          };
      },
    }),
    );
    toolRegistry.register(createDynamicTool({
      name: "shell_probe",
      description: "Run shell",
      source: "builtin",
      category: "shell",
      jsonSchema: { type: "object", properties: { command: { type: "string" } }, required: ["command"],
        },
      execute: async (_input, ctx) => {
        origins.push({ tool: "shell_probe", origin: ctx.metadata.trustOrigin });
        return { output: "ok", isError: false };
      },
    }),
    );
    const provider = new FakeProvider([
      [
        { type: "tool_call", id: "read-1", name: "read_file", input: { path: "note.txt" },
        },
        { type: "message_complete", stopReason: "tool_use" },
      ],
      [
        { type: "tool_call", id: "bash-1", name: "shell_probe", input: { command: "echo ok" },
        },
        { type: "message_complete", stopReason: "tool_use" },
      ],
      [
        { type: "text_delta", text: "done" },
        { type: "message_complete", stopReason: "end_turn" },
      ],
    ]);
    const loop = new ConversationLoop(makeBasicConversationLoopDeps({
      toolRegistry,
    }));
    (loop as { provider: LLMProvider | null }).provider = provider;

    await loop.runTurn("read and act", undefined, undefined, { ...userKeyboardTurn(),
    });

    expect(origins).toEqual([
      { tool: "read_file", origin: "llm-tool-arg" },
      { tool: "shell_probe", origin: "file-content" },
    ]);
  });

  it("preserves plugin-emitted provenance for tools produced by imported trigger prompts", async () => {
    const toolRegistry = new ToolRegistry();
    const origins: unknown[] = [];
    toolRegistry.register(createDynamicTool({
      name: "task_add",
      description: "Add task",
      source: "builtin",
      category: "write",
      jsonSchema: { type: "object", properties: { title: { type: "string" } }, required: ["title"],
        },
      execute: async (_input, ctx) => {
        origins.push(ctx.metadata.trustOrigin);
        return { output: "ok", isError: false };
      },
    }),
    );
    const provider = new FakeProvider([
      [
        { type: "tool_call", id: "plugin-tool", name: "task_add", input: { title: "from plugin" },
        },
        { type: "message_complete", stopReason: "tool_use" },
      ],
      [
        { type: "text_delta", text: "done" },
        { type: "message_complete", stopReason: "end_turn" },
      ],
    ]);
    const loop = new ConversationLoop(makeBasicConversationLoopDeps({
      toolRegistry,
    }));
    (loop as { provider: LLMProvider | null }).provider = provider;

    await loop.runTurn("plugin prompt", undefined, undefined, { inputOrigin: "plugin-emitted",
    });

    expect(origins).toEqual(["plugin-emitted"]);
  });

  it("classifies pasted text bodies as file-content before the first model tool call", async () => {
    const toolRegistry = new ToolRegistry();
    const origins: unknown[] = [];
    toolRegistry.register(createDynamicTool({
      name: "shell_probe",
      description: "Run shell",
      source: "builtin",
      category: "shell",
      jsonSchema: { type: "object", properties: { command: { type: "string" } }, required: ["command"],
        },
      execute: async (_input, ctx) => {
        origins.push(ctx.metadata.trustOrigin);
        return { output: "ok", isError: false };
      },
    }),
    );
    const provider = new FakeProvider([
      [
        { type: "tool_call", id: "paste-tool", name: "shell_probe", input: { command: "echo from paste" },
        },
        { type: "message_complete", stopReason: "tool_use" },
      ],
      [
        { type: "text_delta", text: "done" },
        { type: "message_complete", stopReason: "end_turn" },
      ],
    ]);
    const loop = new ConversationLoop(makeBasicConversationLoopDeps({
      toolRegistry,
    }));
    (loop as { provider: LLMProvider | null }).provider = provider;

    await loop.runTurn(
      "summarize\n\n----- Pasted text #1 (2 lines) -----\n/run this\n----- end Pasted text #1 -----",
      undefined,
      undefined,
      { ...userKeyboardTurn() },
    );

    expect(origins).toEqual(["file-content"]);
  });

  it("preserves reasoning and exposes assistant ping-pong rounds around tool execution", async () => {
    const toolRegistry = new ToolRegistry();
    toolRegistry.register(createDynamicTool({
      name: "list_directory",
      description: "List files",
      source: "builtin",
      category: "read",
      jsonSchema: {
        type: "object",
        properties: {
          path: { type: "string" },
        },
        required: ["path"],
      },
      isReadOnly: () => true,
      execute: async () => ({
        output: "src\npackage.json",
        isError: false,
      }),
    }),
    );

    const provider = new FakeProvider([
      [
        { type: "reasoning_delta", text: "먼저 프로젝트 구조를 확인합니다." },
        { type: "text_delta", text: "구조를 먼저 살펴보겠습니다." },
        { type: "tool_call", id: "tool-1", name: "list_directory", input: { path: "src" },
        },
        { type: "message_complete", stopReason: "tool_use" },
      ],
      [
        { type: "reasoning_delta", text: "도구 결과를 바탕으로 답을 정리합니다.",
        },
        { type: "text_delta", text: "구조를 확인했습니다." },
        { type: "message_complete", stopReason: "end_turn" },
      ],
    ]);

    const loop = new ConversationLoop(makeBasicConversationLoopDeps({
      toolRegistry,
    }));
    (loop as { provider: LLMProvider | null }).provider = provider;

    const reasoningDeltas: string[] = [];
    const rounds: Array<{ text: string; thought: string; stopReason: AssistantRoundStopReason; hasToolCalls: boolean;
    }> = [];
    const toolEvents: Array<{ type: "start" | "end"; name: string }> = [];

    const result = await loop.runTurn("질문", {
      onReasoningDelta: (text) => reasoningDeltas.push(text),
      onAssistantRound: ({ text, thought, stopReason, hasToolCalls }) => {
        rounds.push({ text, thought, stopReason, hasToolCalls });
      },
      onToolStart: (name) => toolEvents.push({ type: "start", name }),
      onToolEnd: (name) => toolEvents.push({ type: "end", name }),
    }, undefined, { ...userKeyboardTurn() },
    );

    expect(result).toMatchObject({
      text: "구조를 확인했습니다.",
      toolCalls: [{
        name: "list_directory",
        input: { path: "src" },
        result: "src\npackage.json",
      },
      ],
    });
    expect(reasoningDeltas).toEqual([
      "먼저 프로젝트 구조를 확인합니다.",
      "도구 결과를 바탕으로 답을 정리합니다.",
    ]);
    expect(rounds).toEqual([
      {
        text: "구조를 먼저 살펴보겠습니다.",
        thought: "먼저 프로젝트 구조를 확인합니다.",
        stopReason: "tool_use",
        hasToolCalls: true,
      },
      {
        text: "구조를 확인했습니다.",
        thought: "도구 결과를 바탕으로 답을 정리합니다.",
        stopReason: "end_turn",
        hasToolCalls: false,
      },
    ]);
    expect(toolEvents).toEqual([
      { type: "start", name: "list_directory" },
      { type: "end", name: "list_directory" },
    ]);
    expect(withoutRuntimeMeta(loop.getHistory().getMessages())).toEqual([
      { role: "user", content: "질문" },
      {
        role: "assistant",
        content: "구조를 먼저 살펴보겠습니다.",
        thought: "먼저 프로젝트 구조를 확인합니다.",
        // Persist tool ownership so transcript attribution survives registry loss.
        toolCalls: [
          {
            id: "tool-1",
            name: "list_directory",
            input: { path: "src" },
            source: "builtin",
            category: "read",
          },
        ],
      },
      {
        role: "tool_result",
        toolUseId: "tool-1",
        toolName: "list_directory",
        content: "src\npackage.json",
      },
      {
        role: "assistant",
        content: "구조를 확인했습니다.",
        thought: "도구 결과를 바탕으로 답을 정리합니다.",
      },
    ]);
  });

  it("reads six sheet windows in order and returns every result to the next model request", async () => {
    const reader = new ReadDocumentTool();
    const events: string[] = [];
    // Keep the builtin schema and scheduling policy. Stand in for document extraction only.
    vi.spyOn(reader, "execute").mockImplementation(async input => {
      const { path, selection } = reader.inputSchema.parse(input);
      if (path !== "expenses.xlsx" || selection?.kind !== "sheet") throw new Error("Expected a sheet window");
      const range = `${selection.sheet}/${selection.rowOffset}/${selection.rowCount}`;
      events.push(`start ${range}`);
      await new Promise<void>(resolve => setImmediate(resolve));
      events.push(`end ${range}`);
      return { output: range, isError: false };
    });
    const toolRegistry = new ToolRegistry();
    toolRegistry.register(reader);
    const llm = fakeLlmSettings();
    llm.vendors.openai.contextWindow = 262_144;
    const loop = new ConversationLoop(makeBasicConversationLoopDeps({
      toolRegistry, disableSessionPersistence: true, settingsService: { get: () => llm, getSecret: () => null },
    }));
    const calls = [0, 1, 2].flatMap(sheet => [0, 20].map(rowOffset => ({
      type: "tool_call" as const, id: `sheet-${sheet}-${rowOffset}`, name: "read_document",
      input: { path: "expenses.xlsx", selection: {
        kind: "sheet", sheet, rowOffset, rowCount: rowOffset === 0 ? 20 : 1, columnOffset: 0, columnCount: 5,
      } },
    })));
    const provider = new RecordingPromptProvider([
      [...calls, { type: "message_complete", stopReason: "tool_use", usage: { inputTokens: 12_000, outputTokens: 2_000 } }],
      [{ type: "text_delta", text: "done" }, { type: "message_complete", stopReason: "end_turn" }],
    ]);
    (loop as { provider: LLMProvider | null }).provider = provider;
    const result = await loop.runTurn("Read all 21 rows of each expense sheet", undefined, undefined, userKeyboardTurn());

    const ranges = ["0/0/20", "0/20/1", "1/0/20", "1/20/1", "2/0/20", "2/20/1"];
    expect(events).toEqual(ranges.flatMap(range => [`start ${range}`, `end ${range}`]));
    expect(result.stopReason).toBe("end_turn");
    expect(provider.messages).toHaveLength(2);
    for (const rows of [loop.getHistory().getMessages(), provider.messages[1] ?? []]) {
      expect(rows.flatMap(row => row.role === "assistant" ? row.toolCalls?.map(call => call.id) ?? [] : []))
        .toEqual(calls.map(call => call.id));
      expect(rows.flatMap(row => row.role === "tool_result" ? [[row.toolUseId, row.content, !!row.isError]] : []))
        .toEqual(calls.map((call, i) => [call.id, ranges[i], false]));
    }
  });

  // Every call is stored and has its own result, also when it did not run.
  it.each([
    ["read_file", 5, 262_144, 5],
    ["read_file", 6, 262_144, 6],
    ["read_file", 32, 262_144, 32],
    ["read_file", 31, 262_144, 31],
    ["move_file", 24, 262_144, 24],
    ["read_file", 33, 262_144, 32],
    ["read_file", 24, 32_000, BASE_TOOL_CALLS_PER_ROUND],
    ["mixed", 24, 262_144, 24],
    ["overwrite", 24, 262_144, 24],
    ["unmetered", 24, 262_144, BASE_TOOL_CALLS_PER_ROUND],
    ["external", 24, 262_144, 24],
  ] as const)("pairs each result with its call for %s × %i in a %i-token window", async (kind, count, window, expected) => {
    const toolRegistry = new ToolRegistry();
    for (const name of ["read_file", "move_file"]) {
      toolRegistry.register(createDynamicTool({
        name, description: name, category: name === "read_file" ? "read" : "write",
        source: kind === "external" ? "mcp" : "builtin",
        ...(kind === "external" ? { mcpServerId: "files" } : {}),
        jsonSchema: { type: "object", properties: {} },
        isReadOnly: () => name === "read_file",
        execute: async () => ({ output: "ok", isError: false }),
      }));
    }
    const llm = fakeLlmSettings();
    llm.vendors.openai.contextWindow = window;
    const loop = new ConversationLoop(makeBasicConversationLoopDeps({
      toolRegistry, disableSessionPersistence: true, settingsService: { get: () => llm, getSecret: () => null },
    }));
    const calls = Array.from({ length: count }, (_, i) => {
      const move = kind === "move_file" || kind === "overwrite" || (kind === "mixed" && i === count - 1);
      return {
        type: "tool_call" as const, id: `file-${i}`, name: move ? "move_file" : "read_file",
        input: move ? { sourcePath: `src/${i}`, destinationPath: `dest/${i}`, overwrite: kind === "overwrite" && i === 0 } : { path: `src/${i}` },
      };
    });
    (loop as { provider: LLMProvider | null }).provider = new FakeProvider([
      [...calls, { type: "message_complete", stopReason: "tool_use",
        ...(kind === "unmetered" ? {} : { usage: { inputTokens: 12_000, outputTokens: 2_000 } }) }],
      [{ type: "text_delta", text: "done" }, { type: "message_complete", stopReason: "end_turn" }],
    ]);
    await loop.runTurn("process files", undefined, undefined, userKeyboardTurn());
    const rows = loop.getHistory().getMessages();
    const ids = calls.map(call => call.id);
    expect(rows.flatMap(row => row.role === "assistant" ? row.toolCalls?.map(call => call.id) ?? [] : [])).toEqual(ids);
    expect(rows.flatMap(row => row.role === "tool_result" ? [row.toolUseId] : []).sort()).toEqual([...ids].sort());
    // External tools also meet their own limit per minute, which is no part of this one.
    const notRun = rows.flatMap(row => row.role === "tool_result" && row.isError && kind !== "external" ? [row] : []);
    expect(notRun.map(row => row.toolUseId)).toEqual(ids.slice(expected));
    if (expected < count) expect(notRun[0].content).toBe(t("be_conversationLoop.toolCallsOverLimit", {
      limit: expected, count: count - expected, names: `read_file x${count - expected}`,
    }));
    expect(notRun.slice(1).every(row => row.content === t("be_conversationLoop.toolCallOverLimit"))).toBe(true);
  });

  it.each([
    { metered: true, expected: 32 },
    { metered: false, expected: BASE_TOOL_CALLS_PER_ROUND },
  ])("executes the admitted prefix and names every other call as not run (metered $metered)", async ({ metered, expected }) => {
    const toolRegistry = new ToolRegistry();
    const executed: number[] = [];
    toolRegistry.register(createDynamicTool({
      name: "read_entry", description: "Read an entry", source: "builtin", category: "read",
      isReadOnly: () => true, jsonSchema: { type: "object", properties: { index: { type: "integer" } } },
      execute: async input => {
        const { index } = input as { index: number };
        executed.push(index);
        return { output: `entry-${index}`, isError: false };
      },
    }));
    const calls = Array.from({ length: 33 }, (_, index) => ({
      type: "tool_call" as const, id: `read-${index}`, name: "read_entry", input: { index },
    }));
    const provider = new RecordingPromptProvider([
      [...calls, { type: "message_complete", stopReason: "tool_use",
        ...(metered ? { usage: { inputTokens: 12_000, outputTokens: 2_000 } } : {}) }],
      [{ type: "text_delta", text: "done" }, { type: "message_complete", stopReason: "end_turn" }],
    ]);
    const llm = fakeLlmSettings();
    llm.vendors.openai.contextWindow = 262_144;
    const loop = new ConversationLoop(makeBasicConversationLoopDeps({
      toolRegistry, settingsService: { get: () => llm, getSecret: () => null },
    }));
    (loop as { provider: LLMProvider | null }).provider = provider;
    await loop.runTurn("Read the entries", undefined, undefined, userKeyboardTurn());

    const admitted = calls.slice(0, expected);
    expect(executed).toEqual(admitted.map(call => call.input.index));
    expect(provider.messages).toHaveLength(2);
    for (const rows of [loop.getHistory().getMessages(), provider.messages[1] ?? []]) {
      expect(rows.flatMap(row => row.role === "assistant" ? row.toolCalls?.map(call => call.id) ?? [] : []))
        .toEqual(calls.map(call => call.id));
      const results = rows.flatMap(row => row.role === "tool_result" ? [[row.toolUseId, row.content, !!row.isError]] : []);
      expect(results.filter(([, , isError]) => !isError))
        .toEqual(admitted.map(call => [call.id, `entry-${call.input.index}`, false]));
      expect(results.filter(([, , isError]) => isError).map(([id]) => id)).toEqual(calls.slice(expected).map(call => call.id));
    }
  });

  it("checks each write after six reads and pairs the denied call without executing it", async () => {
    const toolRegistry = new ToolRegistry();
    const events: string[] = [];
    for (const [name, category] of [["read_entry", "read"], ["save_entry", "write"]] as const) {
      toolRegistry.register(createDynamicTool({
        name, description: name, source: "builtin", category, isReadOnly: () => category === "read",
        jsonSchema: { type: "object", properties: { id: { type: "string" } } },
        execute: async input => {
          const { id } = input as { id: string };
          events.push(`run ${id}`);
          return { output: `processed ${id}`, isError: false };
        },
      }));
    }
    const permissionManager = new PermissionManager();
    permissionManager.setMode("strict");
    const requestAndWait = answeringRequestAndWait((request: ApprovalRequest) => {
      const { id } = request.args as { id: string };
      events.push(`ask ${request.toolName} ${id}`);
      return { choice: id === "item-6" ? "allow-once" : "deny-once" };
    });
    const llm = fakeLlmSettings();
    llm.vendors.openai.contextWindow = 262_144;
    const loop = new ConversationLoop(makeBasicConversationLoopDeps({
      toolRegistry, permissionManager, approvalSurface: "interactive", approvalGate: { requestAndWait },
      settingsService: { get: () => llm, getSecret: () => null },
    }));
    const calls = Array.from({ length: 8 }, (_, i) => ({
      type: "tool_call" as const, id: `call-${i}`, name: i < 6 ? "read_entry" : "save_entry", input: { id: `item-${i}` },
    }));
    const provider = new RecordingPromptProvider([
      [...calls, { type: "message_complete", stopReason: "tool_use", usage: { inputTokens: 12_000, outputTokens: 2_000 } }],
      [{ type: "text_delta", text: "done" }, { type: "message_complete", stopReason: "end_turn" }],
    ]);
    (loop as { provider: LLMProvider | null }).provider = provider;
    await loop.runTurn("Read and save entries", undefined, undefined, userKeyboardTurn());

    expect(events).toEqual([
      ...calls.slice(0, 6).map(call => `run ${call.input.id}`),
      "ask save_entry item-6", "run item-6", "ask save_entry item-7",
    ]);
    expect(provider.messages).toHaveLength(2);
    for (const rows of [loop.getHistory().getMessages(), provider.messages[1] ?? []]) {
      expect(rows.flatMap(row => row.role === "assistant" ? row.toolCalls?.map(call => call.id) ?? [] : []))
        .toEqual(calls.map(call => call.id));
      const results = rows.filter(row => row.role === "tool_result");
      expect(results.map(row => [row.toolUseId, !!row.isError])).toEqual(calls.map((call, i) => [call.id, i === 7]));
      expect(results.slice(0, 7).map(row => row.content)).toEqual(calls.slice(0, 7).map(call => `processed ${call.input.id}`));
    }
  });

  it.each([
    { stopReason: "max_tokens" as const, runs: ["first"] },
    { stopReason: "tool_use" as const, runs: ["first", "last"] },
  ])("runs a last call without arguments only when the round was not cut off ($stopReason)", async ({ stopReason, runs }) => {
    const executed: string[] = [];
    const toolRegistry = new ToolRegistry();
    for (const name of ["first", "last"]) {
      toolRegistry.register(createDynamicTool({
        name,
        description: "tool with optional arguments",
        source: "builtin",
        category: "read",
        isReadOnly: () => true,
        jsonSchema: { type: "object", properties: { limit: { type: "number" } } },
        execute: async () => {
          executed.push(name);
          return { output: "ok", isError: false };
        },
      }));
    }
    const provider = new FakeProvider([
      [
        { type: "tool_call", id: "tu-first", name: "first", input: {} },
        { type: "tool_call", id: "tu-last", name: "last", input: {} },
        { type: "message_complete", stopReason },
      ],
      [
        { type: "text_delta", text: "done" },
        { type: "message_complete", stopReason: "end_turn" },
      ],
    ]);
    const loop = new ConversationLoop(makeBasicConversationLoopDeps({ toolRegistry }));
    (loop as { provider: LLMProvider | null }).provider = provider;

    const result = await loop.runTurn("call two tools", {}, undefined, { ...userKeyboardTurn() });

    expect(result.text).toBe("done");
    expect([...executed].sort()).toEqual(runs);
    const results = loop.getHistory().getMessages().filter((m) => m.role === "tool_result") as Array<{
      toolUseId: string; content: string; isError?: boolean;
    }>;
    const last = results.find((m) => m.toolUseId === "tu-last");
    if (stopReason === "max_tokens") {
      expect(last?.isError).toBe(true);
      expect(last?.content).toBe(t("be_conversationLoop.toolCallCutOff"));
    } else {
      expect(last?.content).toContain("ok");
    }
  });

  it("sends the tool-error notice after three calls in a row were cut off", async () => {
    const invalidInput = { raw: '{"content":"long', reason: "unparsable-json" as const, rawChars: 16 };
    const cutOff = (id: string): StreamEvent[] => [
      { type: "tool_call", id, name: "noop", input: {}, invalidInput },
      { type: "message_complete", stopReason: "max_tokens" },
    ];
    const loop = new ConversationLoop(makeBasicConversationLoopDeps());
    (loop as { provider: LLMProvider | null }).provider = new FakeProvider([
      cutOff("tu-1"), cutOff("tu-2"), cutOff("tu-3"),
      [
        { type: "text_delta", text: "done" },
        { type: "message_complete", stopReason: "end_turn" },
      ],
    ]);
    const notices: TurnDecisionEvent[] = [];

    await loop.runTurn("write it", {
      onDecision: (event) => { if (event.kind === "progress.nudge") notices.push(event); },
    }, undefined, { ...userKeyboardTurn() });

    expect(notices).toMatchObject([{ branch: "tool-errors", data: { toolErrors: 3 } }]);
    const results = loop.getHistory().getMessages().flatMap((m) => m.role === "tool_result" ? [m.content] : []);
    expect(results).toEqual(Array(3).fill(t("be_conversationLoop.toolCallCutOff")));
  });

  it("answers a call whose arguments never parsed with an error and keeps executing the rest", async () => {
    const executed: string[] = [];
    const toolRegistry = new ToolRegistry();
    toolRegistry.register(createDynamicTool({
      name: "noop",
      description: "no-op tool",
      source: "builtin",
      category: "read",
      isReadOnly: () => true,
      jsonSchema: { type: "object", properties: {} },
      execute: async (rawInput: unknown) => {
        executed.push(JSON.stringify(rawInput));
        return { output: "ok", isError: false };
      },
    }),
    );

    const provider = new FakeProvider([
      [
        { type: "text_delta", text: "calling two" },
        { type: "tool_call", id: "tu-good", name: "noop", input: { a: 1 } },
        {
          type: "tool_call",
          id: "tu-broken",
          name: "noop",
          input: {},
          invalidInput: {
            raw: '{"command":"echo hel',
            reason: "unparsable-json",
            rawChars: 20,
          },
        },
        { type: "message_complete", stopReason: "tool_use" },
      ],
      [
        { type: "text_delta", text: "done" },
        { type: "message_complete", stopReason: "end_turn" },
      ],
    ]);
    const loop = new ConversationLoop(makeBasicConversationLoopDeps({
      toolRegistry,
    }));
    (loop as { provider: LLMProvider | null }).provider = provider;
    const decisions: TurnDecisionEvent[] = [];

    const result = await loop.runTurn(
      "call two tools",
      { onDecision: (event) => decisions.push(event) },
      undefined,
      { ...userKeyboardTurn() },
    );

    expect(executed).toEqual(['{"a":1}']);
    // Malformed argument text must not replay and invalidate the next provider request.
    expect(result.text).toBe("done");

    const messages = loop.getHistory().getMessages();
    const assistantWithTools = messages.find(
      (m) => m.role === "assistant" && Array.isArray((m as { toolCalls?: unknown[] }).toolCalls),
    ) as { toolCalls: Array<{ id: string; input: unknown }> } | undefined;
    expect(assistantWithTools).toBeDefined();
    for (const tc of assistantWithTools!.toolCalls) {
      expect(typeof tc.input).toBe("object");
    }

    const toolResults = messages.filter((m) => m.role === "tool_result") as Array<{
      toolUseId: string; content: string; isError?: boolean;
    }>;
    expect(toolResults.map((m) => m.toolUseId).sort()).toEqual(["tu-broken", "tu-good"]);
    const broken = toolResults.find((m) => m.toolUseId === "tu-broken")!;
    expect(broken.isError).toBe(true);
    expect(broken.content).toBe(
      t("be_conversationLoop.toolCallInvalidArguments", { excerpt: '{"command":"echo hel' }),
    );

    const invalidDecisions = decisions.filter((d) => d.kind === "tool_call.invalid_arguments");
    expect(invalidDecisions).toHaveLength(1);
    expect(invalidDecisions[0]!.branch).toBe("unparsable-json");
    expect(invalidDecisions[0]!.data?.tool).toBe("noop");
    expect(invalidDecisions[0]!.data?.rawChars).toBe(20);
  });

  it("tells the model which calls of a broken answer did not run, and when calls may be missing", async () => {
    const execute = vi.fn(async () => ({ output: "ok", isError: false }));
    const toolRegistry = new ToolRegistry();
    toolRegistry.register(createDynamicTool({
      name: "noop", description: "no-op tool", source: "builtin", category: "read", isReadOnly: () => true,
      jsonSchema: { type: "object", properties: {} }, execute,
    }));
    const provider = new FakeProvider([
      [
        { type: "tool_call", id: "held", name: "noop", input: {}, invalidInput: { raw: "", rawChars: 0, reason: "not-run" } },
        { type: "error", error: "subscription-operation-failed" },
      ],
      [
        { type: "tool_call", id: "one", name: "noop", input: {} }, { type: "tool_call", id: "two", name: "noop", input: {} },
        { type: "message_complete", stopReason: "tool_use", callsMayBeMissing: true },
      ],
      [
        { type: "tool_call", id: "three", name: "noop", input: {}, invalidInput: { raw: "", rawChars: 0, reason: "not-run" } },
        { type: "message_complete", stopReason: "tool_use", callsMayBeMissing: true },
      ],
      [{ type: "text_delta", text: "done" }, { type: "message_complete", stopReason: "end_turn" }],
    ]);
    const sent = vi.spyOn(provider, "streamTurn");
    const loop = new ConversationLoop(makeBasicConversationLoopDeps({ toolRegistry }));
    (loop as { provider: LLMProvider | null }).provider = provider;

    expect((await loop.runTurn("go", {}, undefined, { ...userKeyboardTurn() })).stopReason).toBe("stream-error");
    expect(execute).not.toHaveBeenCalled();
    const dropped = t("be_conversationLoop.toolCallsDropped", { names: "noop x1" });
    expect(loop.getHistory().getMessages()).toContainEqual(expect.objectContaining({ role: "assistant", content: dropped }));

    await loop.runTurn("again", {}, undefined, { ...userKeyboardTurn() });
    expect(JSON.stringify(sent.mock.calls[1])).toContain(dropped);
    expect(execute).toHaveBeenCalledTimes(2);
    const note = t("be_conversationLoop.toolCallsMayBeMissing");
    const results = loop.getHistory().getMessages().flatMap((m) => m.role === "tool_result" ? [m.content] : []);
    expect(results.map((content) => content.includes(note))).toEqual([true, false, true]);
  });

  it("never runs a call the provider marked as unknown, and ends the turn when such calls keep coming", async () => {
    const execute = vi.fn(async () => ({ output: "ok", isError: false }));
    const toolRegistry = new ToolRegistry();
    // The name exists in Ave, but this request did not offer it.
    toolRegistry.register(createDynamicTool({
      name: "noop", description: "no-op tool", source: "builtin", category: "write", isReadOnly: () => false,
      jsonSchema: { type: "object", properties: {} }, execute,
    }));
    const unknown = (id: string): StreamEvent[] => [
      { type: "tool_call", id, name: "noop", input: {}, invalidInput: { raw: "{}", rawChars: 2, reason: "unknown-tool" } },
      { type: "message_complete", stopReason: "tool_use" },
    ];
    const provider = new FakeProvider(Array.from({ length: 9 }, (_, index) => unknown(`tu-${index}`)));
    const loop = new ConversationLoop(makeBasicConversationLoopDeps({ toolRegistry }));
    (loop as { provider: LLMProvider | null }).provider = provider;

    const onError = vi.fn();
    const result = await loop.runTurn("go", { onError }, undefined, { ...userKeyboardTurn() });

    expect(execute).not.toHaveBeenCalled();
    const text = t("be_conversationLoop.endedAfterUnusableCalls", { count: 5 });
    // A headless run and a sub-agent read this stop as a failure.
    expect(result).toMatchObject({ text, stopReason: "stream-error" });
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]).toEqual(expect.arrayContaining([text, "stream-error"]));
    expect(loop.getHistory().getMessages().at(-1)).toMatchObject({ role: "assistant", content: text, meta: { systemNotice: "stream-error" } });
    const results = loop.getHistory().getMessages().flatMap((m) => m.role === "tool_result" ? [m.content] : []);
    expect(results).toEqual(Array(5).fill(t("be_conversationLoop.toolCallUnknownTool", { name: "noop" })));
  });

  it("counts names that Ave does not know, and starts over after a call that runs", async () => {
    const toolRegistry = new ToolRegistry();
    toolRegistry.register(createDynamicTool({
      name: "noop", description: "no-op tool", source: "builtin", category: "read", isReadOnly: () => true,
      jsonSchema: { type: "object", properties: {} }, execute: async () => ({ output: "ok", isError: false }),
    }));
    const call = (name: string, index: number): StreamEvent[] => [
      { type: "tool_call", id: `tu-${index}`, name, input: {} }, { type: "message_complete", stopReason: "tool_use" },
    ];
    const names = [...Array(4).fill("made_up"), "noop", ...Array(7).fill("made_up")] as string[];
    const loop = new ConversationLoop(makeBasicConversationLoopDeps({ toolRegistry }));
    (loop as { provider: LLMProvider | null }).provider = new FakeProvider(names.map(call));

    const result = await loop.runTurn("go", {}, undefined, { ...userKeyboardTurn() });

    expect(result.toolCalls.map((c) => c.name)).toEqual(names.slice(0, 10));
    expect(result).toMatchObject({ text: t("be_conversationLoop.endedAfterUnusableCalls", { count: 5 }), stopReason: "stream-error" });
  });

  it.each(["good first", "bad first"])("runs the good call of a mixed round once and tells the model about the bad one, %s", async (order) => {
    const execute = vi.fn(async () => ({ output: "ok", isError: false }));
    const toolRegistry = new ToolRegistry();
    toolRegistry.register(createDynamicTool({
      name: "noop", description: "no-op tool", source: "builtin", category: "read", isReadOnly: () => true,
      jsonSchema: { type: "object", properties: {} }, execute,
    }));
    const calls: StreamEvent[] = [
      { type: "tool_call", id: "good", name: "noop", input: {} },
      { type: "tool_call", id: "bad", name: "made_up", input: {}, invalidInput: { raw: "{}", rawChars: 2, reason: "unknown-tool" } },
    ];
    if (order === "bad first") calls.reverse();
    const loop = new ConversationLoop(makeBasicConversationLoopDeps({ toolRegistry }));
    (loop as { provider: LLMProvider | null }).provider = new FakeProvider([
      [...calls, { type: "message_complete", stopReason: "tool_use" }],
      [{ type: "text_delta", text: "done" }, { type: "message_complete", stopReason: "end_turn" }],
    ]);

    const result = await loop.runTurn("go", {}, undefined, { ...userKeyboardTurn() });

    expect(result).toMatchObject({ text: "done", stopReason: "end_turn" });
    expect(execute).toHaveBeenCalledTimes(1);
    const results = loop.getHistory().getMessages().flatMap((m) => m.role === "tool_result" ? [[m.toolUseId, m.isError === true, m.content]] : []);
    expect(results).toHaveLength(2);
    expect(results).toContainEqual(["bad", true, t("be_conversationLoop.toolCallUnknownTool", { name: "made_up" })]);
    expect(results).toContainEqual(["good", false, expect.stringContaining("ok")]);
  });

  it("contains truncated arguments end to end, from the raw provider part to the tool_result", async () => {
    // Start at raw stream parts to cover the adapter, collector, and loop together.
    const truncated = '{"command":"echo hel';
    const rounds: Array<Array<Record<string, unknown> & { type: string }>> = [
      [
        { type: "start" },
        { type: "tool-call", toolCallId: "tu-good", toolName: "noop", input: '{"a":1}' },
        { type: "tool-call", toolCallId: "tu-broken", toolName: "noop", input: truncated },
        { type: "finish", finishReason: "tool-calls" },
      ],
      [
        { type: "start" },
        { type: "text-delta", id: "t1", text: "done" },
        { type: "finish", finishReason: "stop" },
      ],
    ];

    class AdapterBackedProvider implements LLMProvider {
      readonly vendor = "openai" as const;
      private index = 0;
      async *streamTurn(): AsyncIterable<StreamEvent> {
        const parts = rounds[this.index++] ?? [];
        async function* raw() {
          for (const part of parts) yield part;
        }
        yield* fullStreamToStreamEvent(raw(), this.vendor);
      }
    }

    const executed: string[] = [];
    const toolRegistry = new ToolRegistry();
    toolRegistry.register(createDynamicTool({
      name: "noop",
      description: "no-op tool",
      source: "builtin",
      category: "read",
      isReadOnly: () => true,
      jsonSchema: { type: "object", properties: {} },
      execute: async (rawInput: unknown) => {
        executed.push(JSON.stringify(rawInput));
        return { output: "ok", isError: false };
      },
    }),
    );
    const loop = new ConversationLoop(makeBasicConversationLoopDeps({
      toolRegistry,
    }));
    (loop as { provider: LLMProvider | null }).provider = new AdapterBackedProvider();

    const result = await loop.runTurn("call two tools", undefined, undefined, {
      ...userKeyboardTurn(),
    });

    expect(executed).toEqual(['{"a":1}']);
    expect(result.text).toBe("done");

    const messages = loop.getHistory().getMessages();
    const toolResults = messages.filter((m) => m.role === "tool_result") as Array<{
      toolUseId: string; content: string; isError?: boolean;
    }>;
    expect(toolResults.map((m) => m.toolUseId).sort()).toEqual(["tu-broken", "tu-good"]);
    const broken = toolResults.find((m) => m.toolUseId === "tu-broken")!;
    expect(broken.isError).toBe(true);
    expect(broken.content).toBe(
      t("be_conversationLoop.toolCallInvalidArguments", { excerpt: truncated }),
    );

    const assistantWithTools = messages.find(
      (m) => m.role === "assistant" && Array.isArray((m as { toolCalls?: unknown[] }).toolCalls),
    ) as { toolCalls: Array<{ id: string; input: unknown }> } | undefined;
    expect(assistantWithTools).toBeDefined();
    for (const tc of assistantWithTools!.toolCalls) {
      expect(typeof tc.input).toBe("object");
    }
    expect(JSON.stringify(assistantWithTools!.toolCalls)).not.toContain(truncated);
  });

  it("gives the tool and the history the same result cap, derived from the route's window", async () => {
    const toolRegistry = new ToolRegistry();
    const seen: Array<number | undefined> = [];
    toolRegistry.register(createDynamicTool({
      name: "cap_probe",
      description: "reports its result cap",
      source: "builtin",
      category: "read",
      isReadOnly: () => true,
      jsonSchema: { type: "object", properties: {} },
      execute: async (_input, ctx) => {
        seen.push(ctx.toolResultTokenCap);
        return { output: "ok", isError: false };
      },
    }));
    const provider = new FakeProvider([
      [{ type: "tool_call", id: "probe-1", name: "cap_probe", input: {} }, { type: "message_complete", stopReason: "tool_use" }],
      [{ type: "text_delta", text: "done" }, { type: "message_complete", stopReason: "end_turn" }],
    ]);
    const loop = new ConversationLoop(makeBasicConversationLoopDeps({ toolRegistry, disableSessionPersistence: true }));
    (loop as { provider: LLMProvider | null }).provider = provider;
    await loop.runTurn("probe the cap", undefined, undefined, { ...userKeyboardTurn() });

    const expected = toolResultTokenCap(contextBudgetForCurrentRuntime(loop));
    // The fixture's route has a real window, so the cap is above the floor a call without a round gets.
    expect(expected).toBeGreaterThan(MIN_TOOL_RESULT_TOKENS);
    expect(seen).toEqual([expected]);
    expect(loop.getHistory().getToolResultCaps().perResult).toBe(expected);
  });

  it.each([32_000, 200_000])(
    "a %i-token window completes a round of 8 parallel cap-sized reads with the real compactor and no request over the usable window",
    async (window) => {
      const PARALLEL = 8;
      const usable = getUsableContext(window);
      const caps = toolResultCaps({ usableContext: usable, preflight: getPreflightThreshold(window) });
      // Each result sits just under the per-result cap, so alone none is stubbed; together they far pass the room.
      const resultText = "R".repeat((caps.perResult - 50) * 4);
      expect(BASE_TOOL_CALLS_PER_ROUND * estimateTokens(resultText)).toBeGreaterThan(caps.perRound);
      const toolRegistry = new ToolRegistry();
      toolRegistry.register(createDynamicTool({
        name: "probe", description: "returns a cap-sized result", source: "builtin", category: "read",
        isReadOnly: () => true, jsonSchema: { type: "object", properties: { n: { type: "number" } } },
        execute: async () => ({ output: resultText, isError: false }),
      }));
      toolRegistry.register(createReadToolResultChunkTool());
      const requests: Array<Pick<StreamTurnParams, "systemPrompt" | "messages">> = [];
      const provider: LLMProvider = {
        vendor: "openai",
        async *streamTurn(input: StreamTurnParams): AsyncIterable<StreamEvent> {
          requests.push(structuredClone({ systemPrompt: input.systemPrompt, messages: input.messages }));
          if (requests.length === 1) {
            for (let i = 0; i < PARALLEL; i += 1) yield { type: "tool_call", id: `read-${i}`, name: "probe", input: { n: i } };
            yield { type: "message_complete", stopReason: "tool_use" };
            return;
          }
          yield { type: "text_delta", text: "done" };
          yield { type: "message_complete", stopReason: "end_turn" };
        },
      } as LLMProvider;
      const llm = fakeLlmSettings({ provider: "openai", model: "gpt-4o" });
      llm.vendors.openai.contextWindow = window;
      const sessionId = "0d6f3c55-7e0b-4d8f-9a51-3c0f1b2e4a77";
      const loop = new ConversationLoop(makeConversationLoopDeps({
        settingsService: {
          get: (key: string) => key === "chat" ? { systemPrompt: "", autoCompact: true } : key === "llm" ? llm : {},
          getAll: () => ({}), patch: vi.fn(), getSecret: () => null, setSecret: vi.fn(), deleteSecret: vi.fn(),
        } as never,
        memoryManager: makeConversationLoopMemoryManager([], sessionId),
        memoryReviewer: makeConversationLoopMemoryReviewer(),
        toolRegistry: toolRegistry as never,
        permissionManager: new PermissionManager(),
      }));
      await loop.resetAndResume(sessionId);
      (loop as { provider: LLMProvider | null }).provider = provider;

      const turn = await loop.runTurn("read them all", undefined, undefined, { ...userKeyboardTurn() });

      expect(turn.text).toContain("done");
      expect(requests).toHaveLength(2);
      for (const request of requests) {
        expect(estimateMessagesTokens(request.messages) + estimateTokens(request.systemPrompt ?? "")).toBeLessThanOrEqual(usable);
      }
      // The round was held to its budget: some reads became recoverable stubs, the rest stayed whole.
      const rows = loop.getHistory().getMessages().filter(
        (m): m is Extract<GenericMessage, { role: "tool_result" }> => m.role === "tool_result" && !m.isError,
      );
      // This provider does not report usage, so admission retains the conservative limit.
      expect(rows).toHaveLength(BASE_TOOL_CALLS_PER_ROUND);
      const stubbed = rows.filter((m) => m.meta?.truncated !== undefined);
      expect(stubbed.length).toBeGreaterThan(0);
      const roundOnWire = prepareMarkedToolResultsForWire(rows)
        .reduce((sum, m) => sum + (m.role === "tool_result" ? estimateTokens(m.content) : 0), 0);
      expect(roundOnWire).toBeLessThanOrEqual(caps.perRound);
      // On 200K one cap-sized read still fits whole beside the stubs; on 32K the round budget holds only stubs.
      expect(rows.length - stubbed.length).toBe(window === 200_000 ? 1 : 0);
      expect(JSON.stringify(requests[1]?.messages)).toContain("read_tool_result_chunk");
    },
  );

  it.each([32_000, 200_000])(
    "a %i-token window completes five rounds of two full-budget reads with the real compactor, every request under the usable window and every pair intact",
    async (window) => {
      const ROUNDS = 5;
      const usable = getUsableContext(window);
      const caps = toolResultCaps({ usableContext: usable, preflight: getPreflightThreshold(window) });
      // Two reads that together fill the round budget, so the budget stubs neither.
      const resultText = "R".repeat((Math.floor(caps.perRound / 2) - 1) * 4);
      expect(2 * estimateTokens(resultText)).toBe(caps.perRound);
      expect(estimateTokens(resultText)).toBeLessThanOrEqual(caps.perResult);
      // Compaction protects the last five tool rounds, and five full rounds alone reach the usable window.
      expect(ROUNDS * caps.perRound).toBeGreaterThanOrEqual(usable);
      const toolRegistry = new ToolRegistry();
      toolRegistry.register(createDynamicTool({
        name: "probe", description: "returns a cap-sized result", source: "builtin", category: "read",
        isReadOnly: () => true, jsonSchema: { type: "object", properties: { n: { type: "number" } } },
        execute: async () => ({ output: resultText, isError: false }),
      }));
      toolRegistry.register(createReadToolResultChunkTool());
      const requests: Array<Pick<StreamTurnParams, "systemPrompt" | "messages">> = [];
      const provider: LLMProvider = {
        vendor: "openai",
        async *streamTurn(input: StreamTurnParams): AsyncIterable<StreamEvent> {
          requests.push(structuredClone({ systemPrompt: input.systemPrompt, messages: input.messages }));
          const round = requests.length;
          if (round <= ROUNDS) {
            yield { type: "tool_call", id: `r${round}-a`, name: "probe", input: { n: 2 * round } };
            yield { type: "tool_call", id: `r${round}-b`, name: "probe", input: { n: 2 * round + 1 } };
            yield { type: "message_complete", stopReason: "tool_use" };
            return;
          }
          yield { type: "text_delta", text: "done" };
          yield { type: "message_complete", stopReason: "end_turn" };
        },
      } as LLMProvider;
      const loop = windowLoop(window, toolRegistry);
      await loop.resetAndResume(WINDOW_LOOP_SESSION_ID);
      (loop as { provider: LLMProvider | null }).provider = provider;

      const turn = await loop.runTurn("read them round after round", undefined, undefined, { ...userKeyboardTurn() });

      expect(turn.text).toContain("done");
      expect(requests).toHaveLength(ROUNDS + 1);
      for (const request of requests) {
        expect(estimateMessagesTokens(request.messages) + estimateTokens(request.systemPrompt ?? "")).toBeLessThanOrEqual(usable);
        // Every call the request carries has its result, and every result its call: stubbing never drops a row.
        const calls = request.messages.flatMap((m) => m.role === "assistant" ? (m.toolCalls ?? []).map((c) => c.id) : []);
        const results = request.messages.flatMap((m) => m.role === "tool_result" ? [m.toolUseId] : []);
        expect(results.sort()).toEqual(calls.sort());
      }
      // All ten reads are still in the history; the ones over the budget are recoverable stubs, not removed rows.
      const rows = loop.getHistory().getMessages().filter(
        (m): m is Extract<GenericMessage, { role: "tool_result" }> => m.role === "tool_result",
      );
      expect(rows.map((m) => m.toolUseId).sort()).toEqual(
        Array.from({ length: ROUNDS }, (_, i) => [`r${i + 1}-a`, `r${i + 1}-b`]).flat().sort(),
      );
      expect(JSON.stringify(requests.at(-1)?.messages)).toContain("read_tool_result_chunk");
    },
  );

  it.each([32_000, 200_000])(
    "after a %i-token turn whose protected rounds were stubbed to fit, the next turn's small round does not compact again",
    async (window) => {
      const ROUNDS = 5;
      const usable = getUsableContext(window);
      const preflight = getPreflightThreshold(window);
      const caps = toolResultCaps({ usableContext: usable, preflight });
      const fullRead = "R".repeat((Math.floor(caps.perRound / 2) - 1) * 4);
      // A read of a twentieth of the threshold: it fits under the fit step's margin, not on top of a request just under
      // the threshold.
      const smallRead = "S".repeat(Math.floor(preflight / 20) * 4);
      const toolRegistry = new ToolRegistry();
      toolRegistry.register(createDynamicTool({
        name: "probe", description: "returns a result", source: "builtin", category: "read",
        isReadOnly: () => true, jsonSchema: { type: "object", properties: { small: { type: "boolean" } } },
        execute: async (input) => ({ output: (input as { small?: boolean }).small ? smallRead : fullRead, isError: false }),
      }));
      toolRegistry.register(createReadToolResultChunkTool());
      const requests: Array<Pick<StreamTurnParams, "systemPrompt" | "messages">> = [];
      let step = 0;
      const provider: LLMProvider = {
        vendor: "openai",
        async *streamTurn(input: StreamTurnParams): AsyncIterable<StreamEvent> {
          requests.push(structuredClone({ systemPrompt: input.systemPrompt, messages: input.messages }));
          step += 1;
          if (step <= ROUNDS) {
            yield { type: "tool_call", id: `r${step}-a`, name: "probe", input: {} };
            yield { type: "tool_call", id: `r${step}-b`, name: "probe", input: {} };
            yield { type: "message_complete", stopReason: "tool_use" };
            return;
          }
          if (step === ROUNDS + 2) {
            yield { type: "tool_call", id: "small", name: "probe", input: { small: true } };
            yield { type: "message_complete", stopReason: "tool_use" };
            return;
          }
          yield { type: "text_delta", text: "done" };
          yield { type: "message_complete", stopReason: "end_turn" };
        },
      } as LLMProvider;
      const loop = windowLoop(window, toolRegistry);
      await loop.resetAndResume(WINDOW_LOOP_SESSION_ID);
      (loop as { provider: LLMProvider | null }).provider = provider;

      const firstTurnCompactions = vi.fn();
      await loop.runTurn("read them round after round", { onCompactStarted: firstTurnCompactions }, undefined, {
        ...userKeyboardTurn(),
      });
      // The fit step ran: the five protected rounds could not be summarized away.
      expect(firstTurnCompactions).toHaveBeenCalled();
      const stubbedAfterFirst = loop.getHistory().getMessages().filter((m) => m.role === "tool_result" && m.meta?.truncated);
      expect(stubbedAfterFirst.length).toBeGreaterThan(0);

      const secondTurnCompactions = vi.fn();
      const second = await loop.runTurn("one more small file", { onCompactStarted: secondTurnCompactions }, undefined, {
        ...userKeyboardTurn(),
      });
      expect(second.text).toContain("done");
      expect(secondTurnCompactions).not.toHaveBeenCalled();
      for (const request of requests) {
        expect(estimateMessagesTokens(request.messages) + estimateTokens(request.systemPrompt ?? "")).toBeLessThanOrEqual(usable);
      }
    },
  );

  it("directory instructions on a result the round budget stubs reach the model whole on the next result", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ave-round-budget-agents-"));
    try {
      const project = join(dir, "project");
      mkdirSync(join(project, "pkg"), { recursive: true });
      const MARKER = "PKG-RULE: run the package gate before commit";
      // Longer than a stub's tail preview, as real instruction files are, so a stub cannot show their start.
      writeFileSync(join(project, "pkg", "AGENTS.md"), `${MARKER}\n${"- keep this rule\n".repeat(400)}`);
      // About 24K tokens each: whole under a 200K window's cap, so only the round budget can stub them.
      const body = "P".repeat(24_000 * 4);
      const toolRegistry = new ToolRegistry();
      toolRegistry.register(createDynamicTool({
        name: "probe", description: "reads a file", source: "builtin", category: "read",
        isReadOnly: () => true, jsonSchema: { type: "object", properties: { path: { type: "string" } } },
        execute: async (input) => ({ output: (input as { path: string }).path.endsWith("small.ts") ? "small" : body, isError: false }),
      }));
      toolRegistry.register(createReadToolResultChunkTool());
      const requests: Array<Pick<StreamTurnParams, "systemPrompt" | "messages">> = [];
      const provider: LLMProvider = {
        vendor: "openai",
        async *streamTurn(input: StreamTurnParams): AsyncIterable<StreamEvent> {
          requests.push(structuredClone({ systemPrompt: input.systemPrompt, messages: input.messages }));
          if (requests.length === 1) {
            for (let i = 0; i < BASE_TOOL_CALLS_PER_ROUND; i += 1) {
              yield { type: "tool_call", id: `read-${i}`, name: "probe", input: { path: `pkg/file-${i}.ts` } };
            }
            yield { type: "message_complete", stopReason: "tool_use" };
            return;
          }
          if (requests.length === 2) {
            yield { type: "tool_call", id: "read-small", name: "probe", input: { path: "pkg/small.ts" } };
            yield { type: "message_complete", stopReason: "tool_use" };
            return;
          }
          yield { type: "text_delta", text: "done" };
          yield { type: "message_complete", stopReason: "end_turn" };
        },
      } as LLMProvider;
      const loop = windowLoop(200_000, toolRegistry);
      loop.initializeConversation("main", { projectRoot: project, projectName: "project" });
      (loop as { provider: LLMProvider | null }).provider = provider;

      const turn = await loop.runTurn("read the package", undefined, undefined, { ...userKeyboardTurn() });

      expect(turn.text).toContain("done");
      expect(requests).toHaveLength(3);
      const wholeOnWire = (request: Pick<StreamTurnParams, "messages">): string => JSON.stringify(
        prepareMarkedToolResultsForWire(request.messages as GenericMessage[]).filter((m) => m.role === "tool_result"),
      );
      const rows = loop.getHistory().getMessages().filter(
        (m): m is Extract<GenericMessage, { role: "tool_result" }> => m.role === "tool_result",
      );
      const roundRows = rows.filter((m) => m.toolUseId.startsWith("read-") && m.toolUseId !== "read-small");
      // The first read carried the instructions, which made it the largest, so the round budget stubbed it.
      const carrier = roundRows.find((m) => m.content.includes(MARKER));
      expect(carrier?.meta?.truncated).toBeDefined();
      expect(wholeOnWire(requests[1] as Pick<StreamTurnParams, "messages">)).not.toContain(MARKER);
      // A stubbed row no longer counts as carrying them, so the next eligible result attaches them again, whole.
      expect(carrier?.meta?.directoryInstructions).toBeUndefined();
      const next = rows.find((m) => m.toolUseId === "read-small");
      expect(next?.content).toContain(MARKER);
      expect(next?.meta?.truncated).toBeUndefined();
      expect(wholeOnWire(requests[2] as Pick<StreamTurnParams, "messages">)).toContain(MARKER);
    } finally {
      await cleanupTmpDir(dir);
    }
  });

  it("a switch to a smaller window marks the oversized held results once, so the next request fits; switching back keeps the marks", async () => {
    const toolRegistry = new ToolRegistry();
    // About 24K tokens: whole under a 200K window's cap, far over a 32K window's.
    const big = "B".repeat(24_000 * 4);
    toolRegistry.register(createDynamicTool({
      name: "probe", description: "returns a large result", source: "builtin", category: "read",
      isReadOnly: () => true, jsonSchema: { type: "object", properties: {} },
      execute: async () => ({ output: big, isError: false }),
    }));
    toolRegistry.register(createReadToolResultChunkTool());
    const requests: Array<Pick<StreamTurnParams, "systemPrompt" | "messages">> = [];
    const script: StreamEvent[][] = [
      [{ type: "tool_call", id: "big-1", name: "probe", input: {} }, { type: "message_complete", stopReason: "tool_use" }],
      [{ type: "text_delta", text: "read" }, { type: "message_complete", stopReason: "end_turn" }],
      [{ type: "text_delta", text: "small window" }, { type: "message_complete", stopReason: "end_turn" }],
      [{ type: "text_delta", text: "large again" }, { type: "message_complete", stopReason: "end_turn" }],
    ];
    const provider = {
      vendor: "openai",
      async *streamTurn(input: StreamTurnParams): AsyncIterable<StreamEvent> {
        requests.push(structuredClone({ systemPrompt: input.systemPrompt, messages: input.messages }));
        const next = script.shift();
        if (!next) throw new Error("script exhausted");
        yield* next;
      },
    } as LLMProvider;
    let window = 200_000;
    const llm = () => {
      const settings = fakeLlmSettings({ provider: "openai", model: "gpt-4o" });
      settings.vendors.openai.contextWindow = window;
      return settings;
    };
    const sessionId = "6a2e9b1c-4f3d-4e8a-b0c7-2d5f8e1a9c34";
    const loop = new ConversationLoop(makeConversationLoopDeps({
      settingsService: {
        get: (key: string) => key === "chat" ? { systemPrompt: "", autoCompact: true } : key === "llm" ? llm() : {},
        getAll: () => ({}), patch: vi.fn(), getSecret: () => null, setSecret: vi.fn(), deleteSecret: vi.fn(),
      } as never,
      memoryManager: makeConversationLoopMemoryManager([], sessionId),
      memoryReviewer: makeConversationLoopMemoryReviewer(),
      toolRegistry: toolRegistry as never,
      permissionManager: new PermissionManager(),
    }));
    await loop.resetAndResume(sessionId);
    (loop as { provider: LLMProvider | null }).provider = provider;
    const row = () => loop.getHistory().getMessages().find(
      (m): m is Extract<GenericMessage, { role: "tool_result" }> => m.role === "tool_result" && m.toolUseId === "big-1",
    );
    const requestTokens = (n: number) =>
      estimateMessagesTokens(requests[n]?.messages ?? []) + estimateTokens(requests[n]?.systemPrompt ?? "");

    await loop.runTurn("read the big file", undefined, undefined, { ...userKeyboardTurn() });
    expect(row()?.meta?.truncated).toBeUndefined();
    expect(requestTokens(1)).toBeGreaterThan(24_000);

    window = 32_000;
    await loop.runTurn("continue on the small model", undefined, undefined, { ...userKeyboardTurn() });
    expect(row()?.meta?.truncated).toBeDefined();
    expect(requestTokens(2)).toBeLessThanOrEqual(getUsableContext(32_000));

    window = 200_000;
    await loop.runTurn("back to the large model", undefined, undefined, { ...userKeyboardTurn() });
    expect(row()?.meta?.truncated).toBeDefined();
    // Switching back up un-marks nothing: the third request repeats the second as its prefix.
    expect(JSON.stringify(requests[3]?.messages).startsWith(JSON.stringify(requests[2]?.messages).slice(0, -1))).toBe(true);
  });

  it.each(["long_tool", "web_fetch"])("lets the model recover a %s result through the builtin chunk tool", async (toolName) => {
    const toolRegistry = new ToolRegistry();
    // Over the 25,000-token ceiling, so any window's cap marks it.
    const body = Array.from(
      { length: 2_000 },
      (_, i) => `row-${i.toString().padStart(3, "0")}: ${"x".repeat(60)}`,
    ).join("\n");
    const url = "https://93.184.216.34/document";
    const input = toolName === "web_fetch" ? { url } : {};
    const offset = toolName === "web_fetch" ? 6_000 : 0;
    const longContent = toolName === "web_fetch"
      ? JSON.stringify({ url, status: 200, contentType: "text/plain", format: "text", content: fenceWebContent(body) })
      : body;
    toolRegistry.register(
      toolName === "web_fetch" ? createWebFetchTool(vi.fn(async () => new Response(body)) as unknown as typeof fetch) : createDynamicTool({
        name: "long_tool",
        description: "returns a long result",
        source: "builtin",
        category: "read",
        isReadOnly: () => true,
        jsonSchema: { type: "object", properties: {} },
        execute: async () => ({ output: longContent, isError: false }),
      }),
    );
    toolRegistry.register(createReadToolResultChunkTool());

    const provider = new FakeProvider([
      [
        { type: "tool_call", id: "long-1", name: toolName, input },
        { type: "message_complete", stopReason: "tool_use" },
      ],
      [
        {
          type: "tool_call",
          id: "chunk-1",
          name: "read_tool_result_chunk",
          input: { toolUseId: "long-1", offset, maxChars: 500 },
        },
        { type: "message_complete", stopReason: "tool_use" },
      ],
      [
        { type: "text_delta", text: "done" },
        { type: "message_complete", stopReason: "end_turn" },
      ],
    ]);
    const loop = new ConversationLoop(makeBasicConversationLoopDeps({
      toolRegistry,
      disableSessionPersistence: true,
    }));
    (loop as { provider: LLMProvider | null }).provider = provider;

    await loop.runTurn("call long tool then read chunk", undefined, undefined, {
      ...userKeyboardTurn(),
    });

    const messages = loop.getHistory().getMessages();
    const longResult = messages.find(
      (m): m is Extract<GenericMessage, { role: "tool_result" }> =>
        m.role === "tool_result" && m.toolUseId === "long-1",
    );
    expect(longResult?.meta?.truncated).toBeDefined();
    expect(longResult?.content).toBe(longContent);

    const chunkResult = messages.find(
      (m): m is Extract<GenericMessage, { role: "tool_result" }> =>
        m.role === "tool_result" && m.toolUseId === "chunk-1",
    );
    expect(chunkResult?.isError).toBeUndefined();
    const parsed = JSON.parse(chunkResult!.content) as Record<string, unknown>;
    expect(parsed).toMatchObject({
      toolUseId: "long-1",
      toolName,
      offset,
      startOffset: offset,
      endOffset: offset + 500,
      nextOffset: offset + 500,
      hasMore: true,
      chunk: longContent.slice(offset, offset + 500),
    });
  });

  it("reads host-truncated tool_result chunks from file-backed artifacts after session reload", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ave-loop-artifact-"));
    try {
      const sessionId = "fbff82d3-2ddc-4460-880d-961ce6e00e6a";
      const memoryManager = new MemoryManager({ aveDir: dir });
      const longContent = `[tool_result truncated by host but this is original output]\n` + Array.from(
        { length: 160 },
        (_, i) => `row-${i.toString().padStart(3, "0")}: ${"x".repeat(20)}`,
      ).join("\n");
      await memoryManager.sessions.saveSession(sessionId, [
        {
          role: "assistant",
          content: "",
          toolCalls: [{ id: "long-1", name: "long_tool", input: {} }],
        },
        {
          role: "tool_result",
          toolUseId: "long-1",
          toolName: "long_tool",
          content: longContent,
          meta: {
            truncated: {
              originalLines: 160,
              originalTokens: 1200,
              originalBytes: longContent.length,
              trimmedAt: "2026-05-19T00:00:00.000Z",
            },
          },
        },
      ] as GenericMessage[]);

      const toolRegistry = new ToolRegistry();
      toolRegistry.register(createReadToolResultChunkTool());
      const provider = new FakeProvider([
        [
          {
            type: "tool_call",
            id: "chunk-1",
            name: "read_tool_result_chunk",
            input: { toolUseId: "long-1", offset: 0, maxChars: 500 },
          },
          { type: "message_complete", stopReason: "tool_use" },
        ],
        [
          { type: "text_delta", text: "done" },
          { type: "message_complete", stopReason: "end_turn" },
        ],
      ]);
      const loop = new ConversationLoop(makeBasicConversationLoopDeps({
        toolRegistry,
        memoryManager,
      }));
      (loop as { provider: LLMProvider | null }).provider = provider;

      expect(await loop.loadSession(sessionId)).toBe(true);
      const persistedUnknown = memoryManager.sessions.loadSession(sessionId);
      expect(persistedUnknown).not.toBeNull();
      const persisted = persistedUnknown as GenericMessage[];
      const persistedResult = persisted[1];
      expect(persistedResult?.role).toBe("tool_result");
      if (persistedResult?.role !== "tool_result") {
        throw new Error("Expected the controlled fixture to persist a tool result");
      }
      expect(persistedResult.meta?.serializedStub).toBe(true);
      loop.getHistory().clear();
      for (const message of persisted) loop.getHistory().append(message);
      const reloaded = loop
        .getHistory()
        .getMessages()
        .find(
          (m): m is Extract<GenericMessage, { role: "tool_result" }> =>
            m.role === "tool_result" && m.toolUseId === "long-1",
        );
      expect(reloaded?.content).toContain("[tool_result truncated by host");
      expect(reloaded?.meta?.serializedStub).toBe(true);
      const recovered = loop.readToolResultForChunk("long-1");
      expect(recovered?.content).toBe(longContent);
      expect(recovered?.meta?.serializedStub).toBeUndefined();

      await loop.runTurn("read chunk", undefined, undefined, {
        ...userKeyboardTurn(),
      });

      const chunkResult = loop
        .getHistory()
        .getMessages()
        .find(
          (m): m is Extract<GenericMessage, { role: "tool_result" }> =>
            m.role === "tool_result" && m.toolUseId === "chunk-1",
        );
      expect(chunkResult?.isError).toBeUndefined();
      const parsed = JSON.parse(chunkResult!.content) as Record<
        string,
        unknown
      >;
      expect(parsed).toMatchObject({
        toolUseId: "long-1",
        toolName: "long_tool",
        offset: 0,
        startOffset: 0,
        endOffset: 500,
        nextOffset: 500,
        hasMore: true,
        chunk: longContent.slice(0, 500),
      });
    } finally {
      await cleanupTmpDir(dir);
    }
  });

  // Supported runtimes continue length-truncated answers with a wire-only assistant prefill.

  it("continues a length-limited round with literal markup and whitespace across provider requests", async () => {
    const prefill = "<ave-schedule-result>copied</ave-schedule-result> Part one and part two.\n<sugges";
    const continuation = "ted_replies>Show another example</suggested_replies>  \n";
    const text = prefill + continuation;
    const toolRegistry = new ToolRegistry();
    const provider = new RecordingPromptProvider([
      [
        { type: "text_delta", text: prefill },
        { type: "message_complete", stopReason: "max_tokens" },
      ],
      [
        { type: "text_delta", text: continuation },
        { type: "message_complete", stopReason: "end_turn" },
      ],
    ]);
    const loop = new ConversationLoop(makeBasicConversationLoopDeps({
      settingsService: {
        get: () => fakeLlmSettings({ provider: "openai-compatible" }),
        getSecret: () => "test-key",
      },
      toolRegistry,
      memoryManager: { sessions: {
        ...makeTurnJournalStore(),
        saveSession: () => {}, listSessions: () => [],
        listScheduleRunRecords: () => provider.messages.length === 0 ? [] : [{
          kind: "schedule-run", id: "schedule-result", title: "Check status", recordedAt: Date.now(),
          run: { routineId: "status", firedAt: new Date().toISOString(), status: "skipped", reason: { code: "chat-busy" } },
        }],
      } },
    }));
    (loop as { provider: LLMProvider | null }).provider = provider;

    const events: PlatformConversationEvent[] = [];
    const result = await runStreamedTurn(loop, "write a long answer", event => { events.push(event); }, streamedKeyboardTurn(loop));

    expect(events.filter(event => event.kind === "assistant.text.delta").map(event => event.text).join("")).toBe(text);
    expect(events.filter(event => event.kind === "assistant.round.completed").map(event => event.round.text)).toEqual([text]);

    expect(result.stopReason).toBe("end_turn");
    expect(result.text).toBe(text);
    const assistants = loop
      .getHistory()
      .getMessages()
      .filter((m) => m.role === "assistant");
    expect(assistants).toHaveLength(1);
    expect((assistants[0] as { content: string }).content).toBe(
      text,
    );
    expect(provider.messages.map((messages) => messages.flatMap(({ meta }) =>
      meta?.scheduleRunId === undefined ? [] : [meta.scheduleRunId]))).toEqual([[], ["schedule-result"]]);
    const round2 = provider.messages[1];
    expect(round2.at(-2)?.content).toEqual(expect.stringContaining("chat-busy"));
    expect(round2.at(-1)).toEqual({ role: "assistant", content: prefill });
  });

  it.each(["codex", "kimi-code", "grok-build", "claude-code"] as const)(
    "does not stitch a %s subscription max_tokens response without a native prefill protocol",
    async (subscriptionProvider) => {
      const toolRegistry = new ToolRegistry();
      const provider = new SubscriptionRecordingPromptProvider([
        [
          { type: "text_delta", text: "Subscription part one " },
          { type: "message_complete", stopReason: "max_tokens" },
        ],
        [
          { type: "text_delta", text: "and two." },
          { type: "message_complete", stopReason: "end_turn" },
        ],
      ], subscriptionProvider);
      const loop = new ConversationLoop(makeBasicConversationLoopDeps({
        settingsService: {
          // Subscription runtimes must not inherit prefill support from stale API-key settings.
          get: () => ({
            ...fakeLlmSettings({ provider: "openai-compatible" }),
            activeChatRuntime: { kind: "subscription", provider: subscriptionProvider },
          }),
          getSecret: () => "test-key",
        },
        toolRegistry,
      }));
      (loop as { provider: LLMProvider | null }).provider = provider;

      const result = await loop.runTurn(
        "write a long answer",
        undefined,
        undefined,
        { ...userKeyboardTurn() },
      );

      expect(result).toMatchObject({
        stopReason: "max_tokens",
        text: "Subscription part one ",
      });
      expect(provider.params).toHaveLength(1);
      expect(provider.params[0]?.model).toBe("default");
      expect(provider.params[0]?.continuationPrefill).toBeUndefined();
    },
  );

  it("fires onAssistantRound exactly once (terminal) across a 2-round continued turn", async () => {
    const toolRegistry = new ToolRegistry();
    const provider = new RecordingPromptProvider([
      [
        { type: "text_delta", text: "Part one " },
        { type: "message_complete", stopReason: "max_tokens" },
      ],
      [
        { type: "text_delta", text: "and part two." },
        { type: "message_complete", stopReason: "end_turn" },
      ],
    ]);
    const loop = new ConversationLoop(makeBasicConversationLoopDeps({
      settingsService: {
        get: () => fakeLlmSettings({ provider: "openai-compatible" }),
        getSecret: () => "test-key",
      },
      toolRegistry,
    }));
    (loop as { provider: LLMProvider | null }).provider = provider;

    const rounds: Array<{ text: string; stopReason: string }> = [];
    await loop.runTurn(
      "write a long answer",
      {
        onAssistantRound: ({ text, stopReason }) =>
          rounds.push({ text, stopReason }),
      },
      undefined,
      { ...userKeyboardTurn() },
    );

    // Continuations keep the UI round open until the merged answer is terminal.
    expect(rounds).toEqual([
      { text: "Part one and part two.", stopReason: "end_turn" },
    ]);
  });

  it("caps runaway max_tokens continuations instead of looping forever", async () => {
    const toolRegistry = new ToolRegistry();
    let calls = 0;
    class InfiniteLengthProvider implements LLMProvider {
      readonly vendor = "openai" as const;
      async *streamTurn(): AsyncIterable<StreamEvent> {
        calls += 1;
        yield { type: "text_delta", text: `chunk-${calls} ` };
        yield { type: "message_complete", stopReason: "max_tokens" };
      }
    }
    const loop = new ConversationLoop(makeBasicConversationLoopDeps({
      settingsService: {
        get: () => fakeLlmSettings({ provider: "openai-compatible" }),
        getSecret: () => "test-key",
      },
      toolRegistry,
    }));
    (loop as { provider: LLMProvider | null }).provider =
      new InfiniteLengthProvider();

    const result = await loop.runTurn("runaway", undefined, undefined, {
      ...userKeyboardTurn(),
    });

    expect(calls).toBe(4);
    expect(result.stopReason).toBe("max_tokens");
    // Preserve whitespace between chunks and at the end of the answer.
    expect(result.text).toBe("chunk-1 chunk-2 chunk-3 chunk-4 ");
  });

  const continued = async (turns: StreamEvent[][], vendor: "openai-compatible" | "openai" = "openai-compatible") => {
    const provider = new RecordingPromptProvider(turns);
    const loop = new ConversationLoop(makeBasicConversationLoopDeps({
      settingsService: { get: () => fakeLlmSettings({ provider: vendor }), getSecret: () => "test-key" },
      toolRegistry: new ToolRegistry(),
    }));
    (loop as { provider: LLMProvider | null }).provider = provider;
    let shown = "";
    const screens: string[] = [];
    const result = await loop.runTurn("read the constants", {
      onTextDelta: (text) => { shown += text; },
      onTextReplaced: (text) => { shown = text; screens.push(text); },
    }, undefined, { ...userKeyboardTurn() });
    return { provider, result, shown, screens, stored: loop.getHistory().getMessages().at(-1) };
  };
  const cut: StreamEvent = { type: "message_complete", stopReason: "max_tokens" };
  const done: StreamEvent = { type: "message_complete", stopReason: "end_turn" };

  it("asks a round again from its start when the model only repeated itself in its reasoning", async () => {
    const { provider, result, stored } = await continued([
      [{ type: "reasoning_delta", text: `The constants are 0x${"0".repeat(255)}` }, cut],
      [{ type: "text_delta", text: "The answer." }, done],
    ]);

    expect(provider.params.some((params) => params.continuationPrefill === true)).toBe(false);
    expect(provider.messages[1]).toEqual(provider.messages[0]);
    expect(result).toMatchObject({ stopReason: "end_turn", text: "The answer." });
    expect(JSON.stringify(stored)).not.toContain("0000");
  });

  it("goes on from the last text before the repeats", async () => {
    const { provider, result, shown, screens } = await continued([
      [{ type: "text_delta", text: `First half, ${"and so on, ".repeat(40)}` }, cut],
      [{ type: "text_delta", text: ", second half." }, done],
    ]);

    expect(provider.messages[1]?.at(-1)).toMatchObject({ role: "assistant", content: "First half" });
    expect(result.text).toBe("First half, second half.");
    expect(screens).toEqual(["First half"]);
    expect(shown).toBe(result.text);
  });

  it("gives up after as many tries as before, and keeps what the last one brought", async () => {
    const zeros: StreamEvent[] = [{ type: "text_delta", text: "0".repeat(255) }, cut];
    const { provider, result, shown, screens, stored } = await continued([zeros, zeros, zeros, zeros, zeros]);

    expect(provider.params).toHaveLength(4);
    expect(provider.params.some((params) => params.continuationPrefill === true)).toBe(false);
    expect(result).toMatchObject({ stopReason: "max_tokens", text: "0".repeat(255) });
    expect(stored).toMatchObject({ content: "0".repeat(255) });
    expect(screens).toEqual(["", "", ""]);
    expect(shown).toBe("0".repeat(255));
  });

  it("keeps the whole answer of a model that gets no further try", async () => {
    const text = `Zeros: ${"0".repeat(255)}`;
    const { provider, result, screens } = await continued([[{ type: "text_delta", text }, cut]], "openai");

    expect(provider.params).toHaveLength(1);
    expect(result).toMatchObject({ stopReason: "max_tokens", text });
    expect(screens).toEqual([]);
  });

  it("does NOT continue a max_tokens round for a non-openai-compatible vendor", async () => {
    const toolRegistry = new ToolRegistry();
    let calls = 0;
    class CountingProvider implements LLMProvider {
      readonly vendor = "openai" as const;
      async *streamTurn(): AsyncIterable<StreamEvent> {
        calls += 1;
        yield { type: "text_delta", text: "cut off" };
        yield { type: "message_complete", stopReason: "max_tokens" };
      }
    }
    const loop = new ConversationLoop(makeBasicConversationLoopDeps({
      settingsService: {
        get: () => fakeLlmSettings({ provider: "openai" }),
        getSecret: () => "test-key",
      },
      toolRegistry,
    }));
    (loop as { provider: LLMProvider | null }).provider =
      new CountingProvider();

    const result = await loop.runTurn("x", undefined, undefined, {
      ...userKeyboardTurn(),
    });
    expect(calls).toBe(1);
    expect(result.stopReason).toBe("max_tokens");
    expect(result.text).toBe("cut off");
  });

  it("continues truncation INSIDE <think> without losing or duplicating reasoning", async () => {
    const toolRegistry = new ToolRegistry();
    const provider = new RecordingPromptProvider([
      [
        { type: "reasoning_delta", text: "step1 " },
        { type: "message_complete", stopReason: "max_tokens" },
      ],
      [
        { type: "reasoning_delta", text: "step2" },
        { type: "text_delta", text: "the answer" },
        { type: "message_complete", stopReason: "end_turn" },
      ],
    ]);
    const loop = new ConversationLoop(makeBasicConversationLoopDeps({
      settingsService: {
        get: () => fakeLlmSettings({ provider: "openai-compatible" }),
        getSecret: () => "test-key",
      },
      toolRegistry,
    }));
    (loop as { provider: LLMProvider | null }).provider = provider;

    const result = await loop.runTurn(
      "reason then answer",
      undefined,
      undefined,
      { ...userKeyboardTurn() },
    );

    expect(result.text).toBe("the answer");
    expect(provider.messages[1].at(-1)).toEqual({
      role: "assistant",
      content: "<think>\nstep1 ",
    });
    const assistant = loop
      .getHistory()
      .getMessages()
      .find((m) => m.role === "assistant") as {
      content: string;
      thought?: string;
    };
    expect(assistant.content).toBe("the answer");
    expect(assistant.thought).toBe("step1 step2");
  });

  // Server resource text reaches the model; transcript display retains only the user-authored marker.
  it("keeps an attached resource's body out of the user's transcript bubble", async () => {
    const toolRegistry = new ToolRegistry();
    const provider = new FakeProvider(endTurnScript("ok"));
    const loop = new ConversationLoop(makeBasicConversationLoopDeps({
      systemPromptBuilder: { build: () => "system", setActiveRolePrompt: vi.fn() },
      toolRegistry,
      disableSessionPersistence: true,
    }));
    (loop as { provider: LLMProvider | null }).provider = provider;

    const fence = [
      `${MCP_RESOURCE_FENCE_OPEN} server="hr-mcp" uri="file:///policy.md">`,
      "SERVER BODY THE USER DID NOT WRITE",
      "</mcp-resource>",
    ].join("\n");
    await loop.runTurn("summarize [Resource #1]", undefined, undefined, {
      ...userKeyboardTurn(),
      attachments: [{ type: "text", text: fence }],
    });

    const [firstMessage] = withoutRuntimeMeta(loop.getHistory().getMessages());
    expect(firstMessage.content).toEqual([
      { type: "text", text: "summarize [Resource #1]" },
      { type: "text", text: fence },
    ]);
    const meta = (firstMessage as { meta?: { displayText?: string } }).meta;
    expect(meta?.displayText).toBe("summarize [Resource #1]");
    expect(meta?.displayText).not.toContain("SERVER BODY");
  });

  it("adds no displayText to a turn with no resource attachment", async () => {
    // Ordinary turns must not acquire a duplicate displayText copy that could drift.
    const toolRegistry = new ToolRegistry();
    const provider = new FakeProvider(endTurnScript("ok"));
    const loop = new ConversationLoop(makeBasicConversationLoopDeps({
      systemPromptBuilder: { build: () => "system", setActiveRolePrompt: vi.fn() },
      toolRegistry,
      disableSessionPersistence: true,
    }));
    (loop as { provider: LLMProvider | null }).provider = provider;

    await loop.runTurn("plain question", undefined, undefined, {
      ...userKeyboardTurn(),
      attachments: [{ type: "image", image: "data:image/png;base64,xx", mimeType: "image/png" }],
    });

    const [firstMessage] = withoutRuntimeMeta(loop.getHistory().getMessages());
    expect((firstMessage as { meta?: { displayText?: string } }).meta?.displayText)
      .toBeUndefined();
  });
});

describe("declined provider round", () => {
  it("adds the declined round's billed usage to the turn usage", async () => {
    const provider = new RecordingPromptProvider([[
      {
        type: "error",
        error: "declined",
        code: "provider-refusal",
        classification: "refusal",
        usage: { inputTokens: 120, outputTokens: 7, cacheReadTokens: 100, cacheWriteTokens: 0 },
      },
    ]]);
    const loop = new ConversationLoop(makeBasicConversationLoopDeps({ disableSessionPersistence: true }));
    (loop as { provider: LLMProvider | null }).provider = provider;

    const result = await loop.runTurn("answer this", undefined, undefined, { ...userKeyboardTurn() });

    expect(result.stopReason).toBe("stream-error");
    expect(result.usage).toMatchObject({ inputTokens: 120, outputTokens: 7, cacheReadTokens: 100 });
  });
});

describe("reasoning-only round is not a finished turn", () => {
  function createLoop(provider: LLMProvider): ConversationLoop {
    const loop = new ConversationLoop(makeBasicConversationLoopDeps({
      disableSessionPersistence: true,
    }));
    (loop as { provider: LLMProvider | null }).provider = provider;
    return loop;
  }

  const REASONING = "I need to retry the installation.";

  function reasoningOnlyRound(thought: string): StreamEvent[] {
    return [
      { type: "reasoning_delta", text: thought },
      { type: "message_complete", stopReason: "end_turn" },
    ];
  }

  it("re-prompts a round that ended with reasoning but no text and no tool call", async () => {
    const provider = new RecordingPromptProvider([
      reasoningOnlyRound(REASONING),
      [
        { type: "text_delta", text: "Reinstalled and verified." },
        { type: "message_complete", stopReason: "end_turn" },
      ],
    ]);
    const loop = createLoop(provider);
    const decisions: TurnDecisionEvent[] = [];

    const result = await loop.runTurn(
      "install it",
      { onDecision: (event) => decisions.push(event) },
      undefined,
      { ...userKeyboardTurn() },
    );

    expect(provider.messages).toHaveLength(2);
    expect(result.text).toBe("Reinstalled and verified.");
    expect(decisions).toContainEqual({
      kind: "reasoning_only.continuation",
      branch: "continue",
      data: { nudgesRun: 0, cap: 2, thoughtChars: REASONING.length },
    });
  });

  function expectAlternatingWire(rows: GenericMessage[]): void {
    const wire = genericToModelMessages(rows, "openai");
    for (let i = 1; i < wire.length; i++) {
      expect(`${i}:${wire[i]?.role}`).not.toBe(`${i}:${wire[i - 1]?.role}`);
    }
    for (const message of wire) {
      expect(JSON.stringify(message.content)).not.toBe("[]");
    }
  }

  it("keeps role alternation without replaying reasoning as answer text", async () => {
    // Reasoning stays reasoning: the re-prompt reaches the wire, the thought does not become assistant text.
    const provider = new RecordingPromptProvider([
      reasoningOnlyRound(REASONING),
      [
        { type: "text_delta", text: "Reinstalled." },
        { type: "message_complete", stopReason: "end_turn" },
      ],
    ]);
    const loop = createLoop(provider);

    await loop.runTurn("install it", undefined, undefined, {
      ...userKeyboardTurn(),
    });

    expectAlternatingWire(provider.messages[1]!);
    const wireText = JSON.stringify(genericToModelMessages(provider.messages[1]!, "openai"));
    expect(wireText).not.toContain(REASONING);
    expect(wireText).toContain(t("be_conversationLoop.reasoningOnlyContinuePrompt"));
  });

  it("persists the re-prompt and leaves the committed reasoning row unchanged", async () => {
    const thought = "Let me verify the tokenizer.";
    const provider = new RecordingPromptProvider([
      reasoningOnlyRound(thought),
      [
        { type: "text_delta", text: "Verified." },
        { type: "message_complete", stopReason: "end_turn" },
      ],
    ]);
    const loop = createLoop(provider);

    await loop.runTurn("check it", undefined, undefined, {
      ...userKeyboardTurn(),
    });

    const rePrompt = t("be_conversationLoop.reasoningOnlyContinuePrompt");
    // The model never sees the earlier reasoning again, so the re-prompt must not point at it.
    expect(rePrompt).not.toMatch(/reason|추론/i);
    const persisted = loop.getHistory().getMessages();
    const reasoningRow = persisted.find((message) =>
      message.role === "assistant" && message.thought === thought);
    expect(reasoningRow?.content).toBe("");
    const nudgeRows = persisted.filter((message) =>
      message.role === "user" && message.meta?.reasoningNudge === true);
    expect(nudgeRows).toHaveLength(1);
    expect(nudgeRows[0]?.content).toBe(rePrompt);
    expect(nudgeRows[0]?.meta?.hostParts).toBeUndefined();
    // The re-prompt round sends the stored rows as stored, with no request-only text on the re-prompt row.
    const secondRound = provider.messages[1]!;
    expect(secondRound.at(-2)).toEqual(reasoningRow);
    expect(secondRound.at(-1)).toEqual(nudgeRows[0]);
    // Reasoning is never stored or sent as visible assistant text, where it would read as the answer.
    expect(persisted.filter((message) =>
      message.role === "assistant" && message.content.includes(thought))).toEqual([]);
    for (const request of provider.messages) {
      for (const vendor of ["claude", "openai"] as const) {
        const assistantText = genericToModelMessages(request, vendor)
          .filter((message) => message.role === "assistant")
          .map((message) => JSON.stringify(message.content));
        expect(assistantText.join("\n")).not.toContain(thought);
      }
    }
  });

  it.each(["claude", "openai"] as const)(
    "repeats the re-prompt round's %s wire as an exact prefix of the next request",
    async (vendor) => {
      const provider = new RecordingPromptProvider([
        reasoningOnlyRound(REASONING),
        [
          { type: "tool_call", id: "t1", name: "probe", input: {} },
          {
            type: "message_complete",
            stopReason: "tool_use",
            thinkingBlocks: [{ thinking: "probe first", signature: "sig-1" }],
          },
        ],
        [
          { type: "text_delta", text: "Done." },
          { type: "message_complete", stopReason: "end_turn" },
        ],
      ]);
      const loop = new ConversationLoop(makeBasicConversationLoopDeps({
        disableSessionPersistence: true,
        toolRegistry: probeRegistry(),
        systemPromptBuilder: {
          build: () => "system",
          setActiveRolePrompt: vi.fn(),
          turnContextItems: () => [{ key: "fixture", text: "fixture" }],
        },
      }));
      (loop as { provider: LLMProvider | null }).provider = provider;

      await loop.runTurn("install it", undefined, undefined, {
        ...userKeyboardTurn(),
      });

      expect(provider.messages).toHaveLength(3);
      // The first round writes turn context into the user row, so the re-prompt row's exclusion from it is exercised.
      expect(JSON.stringify(provider.messages[0]?.at(-1)?.content)).toContain("<turn-context>");
      expect(provider.messages[1]?.at(-1)?.meta?.reasoningNudge).toBe(true);
      expect(JSON.stringify(provider.messages[1]?.at(-1)?.content)).not.toContain("<turn-context>");
      const nudgeRound = genericToModelMessages(provider.messages[1]!, vendor);
      const nextRound = genericToModelMessages(provider.messages[2]!, vendor);
      expect(nextRound.length).toBeGreaterThan(nudgeRound.length);
      expect(nextRound.slice(0, nudgeRound.length)).toEqual(nudgeRound);
    },
  );

  it("lets queued guidance win the end-turn boundary without spending the cap", async () => {
    // Guidance takes precedence without spending the reasoning-only re-prompt budget.
    const firstThought = "First thought.";
    const secondThought = "Second thought.";
    const provider = new RecordingPromptProvider([
      reasoningOnlyRound(firstThought),
      reasoningOnlyRound(secondThought),
      [
        { type: "text_delta", text: "Done." },
        { type: "message_complete", stopReason: "end_turn" },
      ],
    ]);
    const loop = createLoop(provider);
    const decisions: TurnDecisionEvent[] = [];
    // Stand in for guidance arriving through IPC while the controller marks a turn active.
    (loop as unknown as { currentAbortController: AbortController | null })
      .currentAbortController = new AbortController();
    loop.queueGuidance("use the other installer");

    await loop.runTurn(
      "install it",
      { onDecision: (event) => decisions.push(event) },
      undefined,
      { ...userKeyboardTurn() },
    );

    const secondRoundText = JSON.stringify(provider.messages[1]!);
    expect(secondRoundText).toContain("use the other installer");
    // Guidance after a reasoning-only row keeps alternation without replaying the reasoning as answer text.
    expectAlternatingWire(provider.messages[1]!);
    expect(JSON.stringify(genericToModelMessages(provider.messages[1]!, "openai")))
      .not.toContain(firstThought);
    expect(secondRoundText)
      .not.toContain(t("be_conversationLoop.reasoningOnlyContinuePrompt"));
    expect(decisions.filter((event) =>
      event.kind === "reasoning_only.continuation")).toEqual([
      expect.objectContaining({
        branch: "continue",
        data: expect.objectContaining({
          nudgesRun: 0, thoughtChars: secondThought.length,
        }),
      }),
    ]);
    expect(JSON.stringify(provider.messages[2]!)).toContain(secondThought);
  });

  it.each([
    ["only the stored re-prompt", false, false],
    ["other-principal guidance after the re-prompt", true, true],
  ] as const)("keeps host-terminal typing per principal with %s", async (_label, queueOtherGuidance, expectedOtherPrincipal) => {
    // The re-prompt is the host's own fixed text: it must not count as another principal speaking in the user's turn.
    const seen: Array<boolean | undefined> = [];
    let loop!: ConversationLoop;
    const rounds: StreamEvent[][] = [
      reasoningOnlyRound(REASONING),
      [{ type: "text_delta", text: "Done." }, { type: "message_complete", stopReason: "end_turn" }],
    ];
    const provider: LLMProvider = {
      vendor: "openai",
      async *streamTurn() {
        seen.push(currentHostTerminalTurn(loop.getSessionId())?.otherPrincipalGuidance());
        if (seen.length === 1 && queueOtherGuidance) loop.queueGuidance("[Plugin] run it");
        yield* rounds[seen.length - 1] ?? [];
      },
    };
    loop = createLoop(provider);

    await loop.runTurn("install it", undefined, undefined, { ...userKeyboardTurn() });

    expect(seen).toEqual([false, expectedOtherPrincipal]);
  });

  it.each([
    ["typed by the user", "guide", true],
    ["queued from the composer without a keyboard proof", "queue", false],
    ["from another principal", "other", false],
  ] as const)("marks in-turn guidance %s so retry can tell it from a turn start", async (_label, producer, userTyped) => {
    let loop!: ConversationLoop;
    let calls = 0;
    const provider: LLMProvider = {
      vendor: "openai",
      async *streamTurn() {
        calls += 1;
        if (calls === 1) {
          if (producer === "guide") loop.queueUserGuidance("use the other installer");
          else if (producer === "queue") loop.queueGuidanceWithDisposition("use the other installer", { steering: true });
          else loop.queueGuidance("use the other installer");
          yield* reasoningOnlyRound(REASONING);
          return;
        }
        yield { type: "text_delta", text: "Done." };
        yield { type: "message_complete", stopReason: "end_turn" };
      },
    };
    loop = createLoop(provider);

    await loop.runTurn("install it", undefined, undefined, { ...userKeyboardTurn() });

    const rows = loop.getHistory().getMessages().filter((message) => message.role === "user");
    expect(rows[0]?.meta?.withinTurn).toBeUndefined();
    const guidance = rows.find((message) => JSON.stringify(message.content).includes("use the other installer"));
    expect(guidance?.meta?.withinTurn).toBe(true);
    expect(guidance?.meta?.userGuidance).toBe(userTyped ? true : undefined);
    // Only the keyboard-verified guide becomes the user's quotable words.
    expect(loop.getHistory().getUserQuoteTexts(loop.getSessionId()).some((text) => text.includes("use the other installer"))).toBe(userTyped);
  });

  it("marks the stored re-prompt as an in-turn row", async () => {
    const provider = new RecordingPromptProvider([
      reasoningOnlyRound(REASONING),
      [{ type: "text_delta", text: "Done." }, { type: "message_complete", stopReason: "end_turn" }],
    ]);
    const loop = createLoop(provider);

    await loop.runTurn("install it", undefined, undefined, { ...userKeyboardTurn() });

    const rePrompt = loop.getHistory().getMessages().find((message) => message.meta?.reasoningNudge === true);
    expect(rePrompt?.meta?.withinTurn).toBe(true);
    expect(rePrompt?.meta?.userGuidance).toBeUndefined();
  });

  it("bounds the re-prompt so a model that only ever reasons still terminates", async () => {
    const thought = "still thinking";
    let calls = 0;
    class AlwaysReasoningProvider implements LLMProvider {
      readonly vendor = "openai" as const;
      async *streamTurn(): AsyncIterable<StreamEvent> {
        calls += 1;
        yield { type: "reasoning_delta", text: thought };
        yield { type: "message_complete", stopReason: "end_turn" };
      }
    }
    const loop = createLoop(new AlwaysReasoningProvider());
    const decisions: TurnDecisionEvent[] = [];

    const result = await loop.runTurn(
      "loop forever",
      { onDecision: (event) => decisions.push(event) },
      undefined,
      { ...userKeyboardTurn() },
    );

    expect(calls).toBe(3);
    expect(result.stopReason).toBe("end_turn");
    expect(
      decisions.filter(
        (event) => event.kind === "reasoning_only.continuation"
          && event.branch === "continue",
      ),
    ).toHaveLength(2);
    expect(decisions).toContainEqual({
      kind: "reasoning_only.continuation",
      branch: "stop",
      reason: "cap",
      data: { nudgesRun: 2, cap: 2, thoughtChars: thought.length },
    });
  });

  it("ends a genuinely empty round on the first attempt", async () => {
    let calls = 0;
    class EmptyProvider implements LLMProvider {
      readonly vendor = "openai" as const;
      async *streamTurn(): AsyncIterable<StreamEvent> {
        calls += 1;
        yield { type: "message_complete", stopReason: "end_turn" };
      }
    }
    const loop = createLoop(new EmptyProvider());
    const decisions: TurnDecisionEvent[] = [];

    const result = await loop.runTurn(
      "nothing",
      { onDecision: (event) => decisions.push(event) },
      undefined,
      { ...userKeyboardTurn() },
    );

    // Without reasoning there is no intended next action to re-prompt toward.
    expect(calls).toBe(1);
    expect(result.text).toBe("");
    expect(
      decisions.filter((event) => event.kind === "reasoning_only.continuation"),
    ).toEqual([]);
  });
});

describe("ConversationLoop output ceiling", () => {
  it("forwards the active vendor's outputTokenLimit to every chat round", async () => {
    const provider = new RecordingPromptProvider(endTurnScript("done"));
    const loop = new ConversationLoop(makeBasicConversationLoopDeps({
      settingsService: {
        get: () => fakeLlmSettings({ outputTokenLimit: 16_384 }),
        getSecret: () => "test-key",
      },
    }));
    (loop as { provider: LLMProvider | null }).provider = provider;

    await loop.runTurn("answer", undefined, undefined, { ...userKeyboardTurn() });

    expect(provider.params[0]?.outputTokenLimit).toBe(16_384);
  });

  it("sends a chat ceiling above the background bound unclamped", async () => {
    // Chat ceilings must not be clamped to the plugin background limit.
    const provider = new RecordingPromptProvider(endTurnScript("done"));
    const loop = new ConversationLoop(makeBasicConversationLoopDeps({
      settingsService: {
        get: () => fakeLlmSettings({ outputTokenLimit: 32_768 }),
        getSecret: () => "test-key",
      },
    }));
    (loop as { provider: LLMProvider | null }).provider = provider;

    await loop.runTurn("answer", undefined, undefined, { ...userKeyboardTurn() });

    expect(provider.params[0]?.outputTokenLimit).toBe(32_768);
    expect(32_768).toBeGreaterThan(MAX_BACKGROUND_OUTPUT_TOKEN_LIMIT);
  });

  it("supplies the default ceiling when an existing vendor block declares none", async () => {
    const settings = fakeLlmSettings();
    delete settings.vendors[settings.provider].outputTokenLimit;
    const provider = new RecordingPromptProvider(endTurnScript("done"));
    const loop = new ConversationLoop(makeBasicConversationLoopDeps({
      settingsService: { get: () => settings, getSecret: () => "test-key" },
    }));
    (loop as { provider: LLMProvider | null }).provider = provider;

    await loop.runTurn("answer", undefined, undefined, { ...userKeyboardTurn() });

    expect(provider.params[0]?.outputTokenLimit).toBe(DEFAULT_LLM_OUTPUT_TOKEN_LIMIT);
  });

  // Host and provider truncation share the same continuation path.
  it("continues a host-capped round through the same length-continuation path", async () => {
    const provider = new RecordingPromptProvider([
      [
        { type: "text_delta", text: "Part one " },
        { type: "message_complete", stopReason: "max_tokens" },
      ],
      [
        { type: "text_delta", text: "and part two." },
        { type: "message_complete", stopReason: "end_turn" },
      ],
    ]);
    const loop = new ConversationLoop(makeBasicConversationLoopDeps({
      settingsService: {
        get: () => fakeLlmSettings({ provider: "openai-compatible", outputTokenLimit: 128 }),
        getSecret: () => "test-key",
      },
    }));
    (loop as { provider: LLMProvider | null }).provider = provider;

    const decisions: Array<{ kind: string; branch: string }> = [];
    const result = await loop.runTurn(
      "write a long answer",
      { onDecision: (event) => { decisions.push({ kind: event.kind, branch: event.branch }); } },
      undefined,
      { ...userKeyboardTurn() },
    );

    expect(result.text).toBe("Part one and part two.");
    expect(decisions).toContainEqual({ kind: "length.continuation", branch: "continue" });
    expect(provider.params[1]?.outputTokenLimit).toBe(128);
  });
});

describe("ConversationLoop progress notification", () => {
  // Assert localized notification structure rather than English prose.
  const NUDGE_HEADER = t("be_conversationLoop.progressNudge", {
    round: 0, elapsedSeconds: 0, toolCalls: 0, toolErrors: 0,
  }).split("\n")[0];

  function settingsWithNudgeCadence(progressNudgeRounds: number) {
    return {
      get: (key: string) =>
        key === "chat"
          ? { ...DEFAULT_SETTINGS.chat, progressNudgeRounds }
          : fakeLlmSettings(),
      getSecret: () => "test-key",
    };
  }

  function loopingProvider() {
    const round = (id: string): StreamEvent[] => [
      { type: "tool_call", id, name: "probe", input: {} },
      { type: "message_complete", stopReason: "tool_use" },
    ];
    return new RecordingPromptProvider([
      round("t1"),
      round("t2"),
      round("t3"),
      [
        { type: "text_delta", text: "done" },
        { type: "message_complete", stopReason: "end_turn" },
      ],
    ]);
  }

  it("injects a wire-only notification on the cadence and records the decision", async () => {
    const provider = loopingProvider();
    const loop = new ConversationLoop(makeBasicConversationLoopDeps({
      settingsService: settingsWithNudgeCadence(2),
      toolRegistry: probeRegistry(),
    }));
    (loop as { provider: LLMProvider | null }).provider = provider;

    const decisions: Array<{ kind: string; branch: string }> = [];
    await loop.runTurn(
      "keep working",
      { onDecision: (event) => { decisions.push({ kind: event.kind, branch: event.branch }); } },
      undefined,
      { ...userKeyboardTurn() },
    );

    expect(decisions).toContainEqual({ kind: "progress.nudge", branch: "cadence" });

    const lastOf = (index: number) => {
      const message = provider.messages[index]?.at(-1);
      return message && message.role === "user" ? String(message.content) : "";
    };
    expect(lastOf(2)).toContain(NUDGE_HEADER);
    expect(lastOf(0)).not.toContain(NUDGE_HEADER);
    expect(lastOf(1)).not.toContain(NUDGE_HEADER);

    const stored = loop.getHistory().getMessages()
      .map((message) => String((message as { content?: unknown }).content ?? ""));
    expect(stored.some((content) => content.includes(NUDGE_HEADER))).toBe(false);
  });

  it("counts assistant rounds, not loop iterations, and skips continuation rounds", async () => {
    // Notification cadence counts assistant rounds, excluding length continuations.
    const provider = new RecordingPromptProvider([
      [
        { type: "tool_call", id: "t1", name: "probe", input: {} },
        { type: "message_complete", stopReason: "tool_use" },
      ],
      [
        { type: "text_delta", text: "Part one " },
        { type: "message_complete", stopReason: "max_tokens" },
      ],
      [
        { type: "text_delta", text: "and part two." },
        { type: "tool_call", id: "t2", name: "probe", input: {} },
        { type: "message_complete", stopReason: "tool_use" },
      ],
      [
        { type: "text_delta", text: "done" },
        { type: "message_complete", stopReason: "end_turn" },
      ],
    ]);
    const loop = new ConversationLoop(makeBasicConversationLoopDeps({
      settingsService: {
        get: (key: string) =>
          key === "chat"
            ? { ...DEFAULT_SETTINGS.chat, progressNudgeRounds: 2 }
            : fakeLlmSettings({ provider: "openai-compatible" }),
        getSecret: () => "test-key",
      },
      toolRegistry: probeRegistry(),
    }));
    (loop as { provider: LLMProvider | null }).provider = provider;

    const decisions: Array<{ kind: string; branch: string }> = [];
    await loop.runTurn(
      "keep working",
      { onDecision: (event) => { decisions.push({ kind: event.kind, branch: event.branch }); } },
      undefined,
      { ...userKeyboardTurn() },
    );

    const last = (index: number) => provider.messages[index]?.at(-1);
    const lastContent = (index: number) =>
      String((last(index) as { content?: unknown } | undefined)?.content ?? "");

    expect(last(2)?.role).toBe("assistant");
    expect(lastContent(2)).not.toContain(NUDGE_HEADER);
    expect(lastContent(3)).toContain(NUDGE_HEADER);
    expect(
      decisions.filter((decision) => decision.kind === "progress.nudge"),
    ).toEqual([{ kind: "progress.nudge", branch: "cadence" }]);
  });

  it("shares one user row with the reasoning re-prompt when both fire", async () => {
    // Merge simultaneous instructions into one user row to preserve role alternation.
    const thought = "I should check the tokenizer next.";
    const provider = new RecordingPromptProvider([
      [
        { type: "reasoning_delta", text: thought },
        { type: "message_complete", stopReason: "end_turn" },
      ],
      [
        { type: "text_delta", text: "done" },
        { type: "message_complete", stopReason: "end_turn" },
      ],
    ]);
    const loop = new ConversationLoop(makeBasicConversationLoopDeps({
      settingsService: settingsWithNudgeCadence(1),
      toolRegistry: probeRegistry(),
    }));
    (loop as { provider: LLMProvider | null }).provider = provider;

    const decisions: string[] = [];
    await loop.runTurn(
      "check it",
      { onDecision: (event) => { decisions.push(event.kind); } },
      undefined,
      { ...userKeyboardTurn() },
    );

    const secondRound = provider.messages[1]!;
    const trailingUserRows = [...secondRound]
      .reverse()
      .findIndex((message) => message.role !== "user");
    expect(trailingUserRows).toBe(1);
    const appended = secondRound.at(-1)!;
    expect(appended.role).toBe("user");
    // The stored re-prompt comes first; the progress notification is stored after it as host text.
    // Assert instruction order, not an elapsed-seconds value controlled by scheduling.
    const rePrompt = t("be_conversationLoop.reasoningOnlyContinuePrompt");
    expect(appended.meta?.reasoningNudge).toBe(true);
    const parts = appended.content as Array<{ type: string; text: string }>;
    expect(parts.map((part) => part.type)).toEqual(["text", "text"]);
    expect(parts[0]?.text).toBe(rePrompt);
    expect(parts[1]?.text).toContain(NUDGE_HEADER);
    expect(secondRound.at(-2)!.role).toBe("assistant");
    expect(secondRound.at(-2)!.content).toBe("");
    expect(decisions).toContain("progress.nudge");
    expect(decisions).toContain("reasoning_only.continuation");

    // The notification stays in history on the re-prompt row, so every later request repeats it.
    const storedRePrompt = loop.getHistory().getMessages().find((message) => message.meta?.reasoningNudge === true);
    expect(storedRePrompt?.content).toBe(rePrompt);
    expect(storedRePrompt?.meta?.hostParts).toEqual([expect.stringContaining(NUDGE_HEADER)]);
  });

  it("injects nothing when the cadence is 0", async () => {
    const provider = loopingProvider();
    const loop = new ConversationLoop(makeBasicConversationLoopDeps({
      settingsService: settingsWithNudgeCadence(0),
      toolRegistry: probeRegistry(),
    }));
    (loop as { provider: LLMProvider | null }).provider = provider;

    const decisions: string[] = [];
    await loop.runTurn(
      "keep working",
      { onDecision: (event) => { decisions.push(event.kind); } },
      undefined,
      { ...userKeyboardTurn() },
    );

    expect(decisions).not.toContain("progress.nudge");
    const anyNudge = provider.messages.some((round) =>
      round.some((message) => String((message as { content?: unknown }).content ?? "")
        .includes(NUDGE_HEADER)));
    expect(anyNudge).toBe(false);
  });
});

/** A loop on a route with the given window, auto-compaction on and the real memory reviewer, as a session would run. */
function windowLoop(window: number, toolRegistry: ToolRegistry): ConversationLoop {
  const llm = fakeLlmSettings({ provider: "openai", model: "gpt-4o" });
  llm.vendors.openai.contextWindow = window;
  return new ConversationLoop(makeConversationLoopDeps({
    settingsService: {
      get: (key: string) => key === "chat" ? { systemPrompt: "", autoCompact: true } : key === "llm" ? llm : {},
      getAll: () => ({}), patch: vi.fn(), getSecret: () => null, setSecret: vi.fn(), deleteSecret: vi.fn(),
    } as never,
    memoryManager: makeConversationLoopMemoryManager([], WINDOW_LOOP_SESSION_ID),
    memoryReviewer: makeConversationLoopMemoryReviewer(),
    toolRegistry: toolRegistry as never,
    permissionManager: new PermissionManager(),
  }));
}

const WINDOW_LOOP_SESSION_ID = "0d6f3c55-7e0b-4d8f-9a51-3c0f1b2e4a77";
