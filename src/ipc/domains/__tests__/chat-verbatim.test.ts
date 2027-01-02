import { EventEmitter } from "node:events";
import { spendUserKeyboardIntent } from "../../../shared/keyboard-intent.js";
import { installNativeChatWindow, invokeNativeChatHandler as invokeRegisteredHandler } from "../../../__tests__/support/native-chat-window.js";
import { afterAll, afterEach, beforeAll, onTestFinished, describe, it, expect, vi, beforeEach } from "vitest";
import { withSourceHostResources } from "../../../__tests__/support/source-host-resources.js";
import { withInProcessFileQueue } from "../../../lib/with-file-lock.js";
import { SessionRepository } from "../../../memory/session-repository.js";
import { ConversationLoop } from "../../../engine/conversation-loop.js";
import { makeBasicConversationLoopDeps, ScriptedTurnProvider } from "../../../engine/__tests__/support/conversation-loop-fixtures.js";
import { t } from "../../../i18n/index.js";
import path from "node:path";
import os from "node:os";
import { existsSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { cleanupTmpDir } from "../../../__tests__/support/tmp-dir-teardown.js";
import { fakeLlmSettings } from "../../../shared/__tests__/fake-llm-settings.js";
import { formatAppMessageEnvelope } from "../../../shared/mcp-app-message-source.js";
import { formatQueueDisplay } from "../../../shared/conversation-input-grouping.js";
import { CONVERSATION_INPUT_MAX_CHARS, CONVERSATION_INPUT_MAX_ROWS } from "../../../shared/conversation-input-limits.js";
import { CHANNELS } from "../../../contract/app-contract.js";
import { createConversationSurfaceRuntime } from "../../../engine/conversation-surface-runtime.js";
import type { ConversationInputCommand, ConversationInputReply } from "../../../shared/conversation-input-command.js";
import { deferred } from "../../../__tests__/test-helpers.js";
import type { IpcDeps } from "../../types.js";
import { BRANCH_CONTINUATION_REFUSED, RETRY_STEERING_NOT_RESENT, USER_KEYBOARD_REQUIRED } from "../../../shared/chat-origin.js";
import * as shellTasks from "../../../tools/shell-tools.js";
import * as permissionLog from "../../../lib/permission-log.js";
import * as fileMentionContext from "../../handlers/file-mention-context.js";
import {
  MCP_RESOURCE_ATTACHMENTS_PER_TURN,
  MCP_RESOURCE_FENCE_OPEN,
} from "../../../shared/mcp-resource-bounds.js";
import { metadataIfReadable } from "../../../memory/session-metadata-read.js";
import { storedMetadata } from "../../../__tests__/support/stored-metadata.js";

// What preload sends once it consumed the click's gesture token: main runs a replay as the user's turn only with it.
const KEYBOARD_GESTURE = { inputOrigin: "user-keyboard", userActivation: true } as const;

const handlers = new Map<string, (...args: unknown[]) => unknown>();

vi.mock("electron", () => ({
  ipcMain: {
    handle: vi.fn((channel: string, fn: (...args: unknown[]) => unknown) => {
      handlers.set(channel, fn);
    }),
  },
}));

vi.mock("../../../audit/dlp-filter.js", () => ({
  redactForLLM: vi.fn((s: string) => ({ redacted: s, totalCount: 0, counts: {} })),
  redactFsPath: vi.fn((s: string) => s),
  redactAuditPayload: vi.fn((p: unknown) => p),
  maskSensitiveData: vi.fn((s: string) => ({ masked: s, findings: [] })),
  isPiiRedactionEnabled: vi.fn(() => false),
  initDlpAudit: vi.fn(),
  initPiiRedactionPolicy: vi.fn(),
}));
vi.mock("../../../engine/wire-serialize.js", () => ({ prepareMarkedToolResultsForWire: vi.fn((m: unknown) => m) }));
vi.mock("../../../boot/dev-flags.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../../boot/dev-flags.js")>(),
  isDevModeUnlocked: vi.fn(() => false),
}));
vi.mock("../../../lib/logger.js", () => ({
  createLogger: vi.fn(() => ({ debug: vi.fn(), warn: vi.fn(), info: vi.fn(), error: vi.fn() })),
}));
vi.mock("../../../shared/chat-history.js", () => ({
  serializeHistoryMessage: vi.fn((m: unknown, i: number) => ({ ...m as object, index: i })),
}));
// Authorize an explicit project so metadata tests exercise the real workspace authority.
let explicitTestProjectRoot: string | undefined;
withSourceHostResources();
afterAll(() => {
  if (explicitTestProjectRoot !== undefined) {
    expect(existsSync(explicitTestProjectRoot), "Explicit project fixture must be removed").toBe(false);
  }
});

vi.mock("../../../permissions/permission-settings-store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../permissions/permission-settings-store.js")>();
  return {
    ...actual,
    readPermissionSettings: vi.fn((...args: Parameters<typeof actual.readPermissionSettings>) => {
      const real = actual.readPermissionSettings(...args);
      return {
        ...real,
        permissions: {
          ...real.permissions,
          additionalDirectories: [
            ...(real.permissions.additionalDirectories ?? []),
            ...(explicitTestProjectRoot === undefined ? [] : [explicitTestProjectRoot]),
          ],
        },
      };
    }),
  };
});

function makeToolResultMsg(opts: {
  toolUseId: string;
  content: string;
  toolName?: string;
  compactedAt?: string;
  truncated?: {
    originalLines: number;
    originalTokens: number;
    originalBytes: number;
    trimmedAt: string;
  };
  serializedStub?: boolean;
}) {
  return {
    role: "tool_result" as const,
    toolUseId: opts.toolUseId,
    toolName: opts.toolName ?? "Read",
    content: opts.content,
    ...(opts.compactedAt !== undefined || opts.truncated !== undefined || opts.serializedStub === true
      ? {
          meta: {
            ...(opts.compactedAt !== undefined ? { compactedAt: opts.compactedAt } : {}),
            ...(opts.truncated !== undefined ? { truncated: opts.truncated } : {}),
            ...(opts.serializedStub === true ? { serializedStub: true } : {}),
          },
        }
      : {}),
  };
}

function makeConversationLoop(
  sessionId: string,
  messages: Array<ReturnType<typeof makeToolResultMsg> | Record<string, unknown>>,
) {
  const history = {
    length: messages.length,
    getMessages: vi.fn(() => messages),
    truncate: vi.fn((count: number) => {
      messages.splice(count);
      history.length = messages.length;
    }),
    restore: vi.fn((restoredMessages: typeof messages) => {
      messages.splice(0, messages.length, ...restoredMessages);
      history.length = messages.length;
    }),
  };
  return {
    getSessionId: vi.fn(() => sessionId),
    getSessionKind: vi.fn(() => "main"),
    getSessionRoutineId: vi.fn(() => null),
    getSessionRoutineTitle: vi.fn(() => null),
    // Default false models an explicit project; override for default-project cases.
    getSessionProjectIsDefault: vi.fn(() => false),
    getHistory: vi.fn(() => history),
    hasProvider: vi.fn(() => true),
    runTurn: vi.fn(),
    newConversation: vi.fn(),
    listSessions: vi.fn(() => []),
    loadSession: vi.fn(),
    listSubAgentSessionsForOrigin: vi.fn(() => []),
    refreshProvider: vi.fn(),
    abortCurrentTurn: vi.fn(),
    resetAndResume: vi.fn(),
    manualCompact: vi.fn(),
    startRoutineConversation: vi.fn(),
  };
}

// Successful sends admit the input before the model replies. Startup failures and replay use their own paths.
function admittedTurn<T>(result: T) {
  return async (_input: string, callbacks: Parameters<ConversationLoop["runTurn"]>[1]) => {
    callbacks?.onInputAdmitted?.();
    return result;
  };
}

async function acceptReplay(...args: Parameters<ConversationLoop["runTurn"]>) {
  args[3]?.replay?.accept();
  return { text: "ok", toolCalls: [], stopReason: "end_turn" };
}

function makeMinimalDeps(
  loop: ReturnType<typeof makeConversationLoop>,
  opts: { getMainWindow?: () => unknown; personaPromptStore?: unknown; getSubAgentRunner?: () => unknown } = {},
) {
  return {
    conversationLoop: loop as any,
    settingsService: {
      get: vi.fn((key?: string) => {
        if (key === "llm") return fakeLlmSettings();
        if (key === "privacy") return { piiRedactEnabled: false };
        return {};
      }),
      patch: vi.fn(async () => undefined),
    } as any,
    memoryManager: {
      sessions: {
        listSessionsPage: vi.fn(() => []),
        listSessions: vi.fn(() => []),
        loadSession: vi.fn(),
        loadToolResultArtifact: vi.fn(() => null),
        readSessionMetadataStrict: vi.fn(() => storedMetadata(null)),
        listSubAgentSessionsForOrigin: vi.fn(() => []),
        saveSessionMetadata: vi.fn(),
        rehydrateToolResultArtifacts: vi.fn((_sessionId: string, messages: unknown[]) => messages),
        loadMainActiveSessionState: vi.fn(() => null),
        markMainActiveFresh: vi.fn(async () => undefined),
        markMainActiveResume: vi.fn(async () => undefined),
        saveSession: vi.fn(),
        searchSessions: vi.fn(() => []),
        listSessionEntries: vi.fn(() => []),
      },
      listMemoryEntries: vi.fn(() => []),
      saveMemory: vi.fn(),
      deleteMemory: vi.fn(),
      searchMemoryEntries: vi.fn(() => []),
      getUserPreferences: vi.fn(),
      updateUserPreferences: vi.fn(),
    } as any,
    routineEngine: undefined,
    triggerExecutor: undefined,
    starredStore: undefined,
    personaPromptStore: opts.personaPromptStore,
    getSubAgentRunner: opts.getSubAgentRunner,
    askUserQuestionGate: undefined,
    notificationService: undefined,
    getMainWindow: opts.getMainWindow ?? vi.fn(() => null),
  };
}

async function setupHandlers(
  loop: ReturnType<typeof makeConversationLoop>,
  opts: { getMainWindow?: () => unknown; personaPromptStore?: unknown; getSubAgentRunner?: () => unknown } = {},
  overrides?: Partial<IpcDeps>,
) {
  handlers.clear();
  vi.clearAllMocks();
  const { registerChatHandlers } = await import("../chat.js");
  const deps = { ...makeMinimalDeps(loop, opts), ...overrides };
  await installNativeChatWindow(deps.getMainWindow());
  registerChatHandlers(deps as any);
  return deps;
}

class SessionMutationGate<T> {
  readonly promise: Promise<T>;
  resolve!: (value: T | PromiseLike<T>) => void;

  constructor() {
    this.promise = new Promise<T>((resolve) => {
      this.resolve = resolve;
    });
  }
}

describe("session command controls", () => {
  it("only treats a stop target as a host session when its shell matches", async () => {
    await setupHandlers(makeConversationLoop("commands-session", []));
    const sessionId = "498de11f-b804-4018-9843-0371a35faec9";
    const target = { sessionId, shellId: "owned-shell" };
    const audit = vi.spyOn(permissionLog, "logPermissionEvent");
    const control = vi.spyOn(shellTasks, "controlShellTask")
      .mockReturnValueOnce({ ok: false, error: "shell-not-found" })
      .mockReturnValueOnce({ ok: true, shellId: target.shellId });
    try {
      await invokeRegisteredHandler(handlers, CHANNELS.chat.stopShellTasks, target);
      expect(audit).toHaveBeenLastCalledWith("shell_task_control", { sessionId: undefined, action: "stop", ok: false });
      await invokeRegisteredHandler(handlers, CHANNELS.chat.stopShellTasks, target);
      expect(audit).toHaveBeenLastCalledWith("shell_task_control", { sessionId, action: "stop", ok: true });
    } finally { audit.mockRestore(); control.mockRestore(); }
  });

  it("binds list and control to the active group session and refuses malformed input", async () => {
    const loop = makeConversationLoop("commands-session", []);
    await setupHandlers(loop);
    const list = vi.spyOn(shellTasks, "listShellTasks").mockReturnValue([]);
    const control = vi.spyOn(shellTasks, "controlShellTask").mockReturnValue({ ok: true, shellId: "owned-shell" });
    try {
      expect(await invokeRegisteredHandler(handlers, "ave:chat:list-shell-tasks", "main", "commands-session")).toEqual([]);
      expect(list).toHaveBeenLastCalledWith("commands-session", null);
      expect(await invokeRegisteredHandler(handlers, "ave:chat:list-shell-tasks", "main", "commands-session", "owned-shell")).toEqual([]);
      expect(list).toHaveBeenLastCalledWith("commands-session", "owned-shell");
      expect(await invokeRegisteredHandler(handlers, "ave:chat:list-shell-tasks", "main", "commands-session", { shellId: "owned-shell" })).toEqual([]);
      expect(list).toHaveBeenLastCalledWith("commands-session", null);
      expect(await invokeRegisteredHandler(handlers, "ave:chat:control-shell-task", "main", "commands-session", "background")).toEqual({ ok: true, shellId: "owned-shell" });
      expect(control).toHaveBeenCalledWith("commands-session", "background", undefined);
      expect(await invokeRegisteredHandler(handlers, "ave:chat:control-shell-task", "main", "commands-session", "start", "foreign")).toEqual({ ok: false, error: "invalid-shell-action" });
      expect(control).toHaveBeenCalledTimes(1);
      const unauthorized = handlers.get("ave:chat:control-shell-task")!;
      expect(unauthorized({ senderFrame: { url: "https://untrusted.example" } }, "main", "commands-session", "background")).toEqual({ ok: false, error: "unauthorized-frame" });
      expect(control).toHaveBeenCalledTimes(1);
      loop.getSessionId.mockReturnValue("switched-session");
      expect(await invokeRegisteredHandler(handlers, "ave:chat:control-shell-task", "main", "commands-session", "background")).toEqual({ ok: false, error: "session-changed" });
      expect(await invokeRegisteredHandler(handlers, "ave:chat:list-shell-tasks", "main", "commands-session")).toEqual([]);
      expect(control).toHaveBeenCalledTimes(1);
      expect(list).toHaveBeenCalledTimes(3);
    } finally { list.mockRestore(); control.mockRestore(); }
  });
});

describe("ave:chat:get-verbatim-tool-result", () => {
  const CHANNEL = "ave:chat:get-verbatim-tool-result";
  const SESSION_ID = "df98a854-4084-4ba1-8fbc-f00faea193bf";

  it("returns verbatim content + lineCount for matching in-session tool_result", async () => {
    const content = "line1\nline2\nline3";
    const loop = makeConversationLoop(SESSION_ID, [
      makeToolResultMsg({ toolUseId: "tu-1", content, compactedAt: "2026-05-08T00:00:00Z" }),
    ]);
    await setupHandlers(loop);

    const result = await invokeRegisteredHandler(handlers, CHANNEL, { sessionId: SESSION_ID, toolUseId: "tu-1" }, "main");
    expect(result).toEqual({ content, lineCount: 3 });
  });

  it("masks the complete expanded result before presenting display blocks", async () => {
    const prefix = "x".repeat(32736);
    const content = `${prefix} Authorization: Bearer ${"a".repeat(40)}\nsecond line`;
    await setupHandlers(makeConversationLoop(SESSION_ID, [
      makeToolResultMsg({ toolUseId: "tu-1", content, compactedAt: "2026-05-08T00:00:00Z" }),
    ]));
    const result = await invokeRegisteredHandler(handlers, CHANNEL, { sessionId: SESSION_ID, toolUseId: "tu-1" }, "main");
    expect(result).toEqual({ content: `${prefix} Authorization: [REDACTED:TOKEN]\nsecond line`, lineCount: 2 });
  });

  it("returns null when sessionId does not match active session", async () => {
    const loop = makeConversationLoop(SESSION_ID, [
      makeToolResultMsg({ toolUseId: "tu-1", content: "some content" }),
    ]);
    await setupHandlers(loop);

    const result = await invokeRegisteredHandler(handlers, CHANNEL, { sessionId: "5f711b23-ee4f-4cbb-88e0-53b872bbda82", toolUseId: "tu-1" }, "main");
    expect(result).toBeNull();
  });

  it("returns null when toolUseId not found in history", async () => {
    const loop = makeConversationLoop(SESSION_ID, [
      makeToolResultMsg({ toolUseId: "tu-1", content: "some content" }),
    ]);
    await setupHandlers(loop);

    const result = await invokeRegisteredHandler(handlers, CHANNEL, { sessionId: SESSION_ID, toolUseId: "tu-UNKNOWN" }, "main");
    expect(result).toBeNull();
  });

  it("returns null when content is already a stub (verbatim lost)", async () => {
    const loop = makeConversationLoop(SESSION_ID, [
      makeToolResultMsg({
        toolUseId: "tu-1",
        content: "[tool_result stripped: tool=Read, origLen=12345]",
        compactedAt: "2026-05-08T00:00:00Z",
        serializedStub: true,
      }),
    ]);
    await setupHandlers(loop);

    const result = await invokeRegisteredHandler(handlers, CHANNEL, { sessionId: SESSION_ID, toolUseId: "tu-1" }, "main");
    expect(result).toBeNull();
  });

  it("returns null when content is already a host-truncated stub (verbatim lost)", async () => {
    const loop = makeConversationLoop(SESSION_ID, [
      makeToolResultMsg({
        toolUseId: "tu-1",
        content: "[tool_result truncated by host (Issue #902): tool=Read, originalBytes=12345]",
        truncated: {
          originalLines: 200,
          originalTokens: 5000,
          originalBytes: 12345,
          trimmedAt: "2026-05-19T00:00:00.000Z",
        },
        serializedStub: true,
      }),
    ]);
    await setupHandlers(loop);

    const result = await invokeRegisteredHandler(handlers, CHANNEL, { sessionId: SESSION_ID, toolUseId: "tu-1" }, "main");
    expect(result).toBeNull();
  });

  it("returns artifact content when a host-truncated disk stub is backed by a file artifact", async () => {
    const loop = makeConversationLoop(SESSION_ID, [
      makeToolResultMsg({
        toolUseId: "tu-1",
        content: "[tool_result truncated by host (Issue #902): tool=Read, toolUseId=tu-1, originalBytes=12345]",
      }),
    ]);
    const deps = await setupHandlers(loop);
    const artifactContent = "artifact line one\nartifact line two";
    deps.memoryManager.sessions.loadToolResultArtifact.mockReturnValue({
      toolUseId: "tu-1",
      toolName: "Read",
      content: artifactContent,
      truncated: {
        originalLines: 2,
        originalTokens: 20,
        originalBytes: artifactContent.length,
        trimmedAt: "2026-05-19T00:00:00.000Z",
      },
      sha256: "sha",
      createdAt: "2026-05-19T00:00:00.000Z",
    });

    const result = await invokeRegisteredHandler(handlers, CHANNEL, { sessionId: SESSION_ID, toolUseId: "tu-1" }, "main");
    expect(result).toEqual({ content: artifactContent, lineCount: 2 });
    expect(deps.memoryManager.sessions.loadToolResultArtifact).toHaveBeenCalledWith(SESSION_ID, "tu-1");
  });

  it("returns null for non-compacted tool_result (meta.compactedAt not set)", async () => {
    // Only compacted tool results may use this IPC.
    const loop = makeConversationLoop(SESSION_ID, [
      makeToolResultMsg({ toolUseId: "tu-1", content: "verbatim content no compact" }),
    ]);
    await setupHandlers(loop);

    const result = await invokeRegisteredHandler(handlers, CHANNEL, { sessionId: SESSION_ID, toolUseId: "tu-1" }, "main");
    expect(result).toBeNull();
  });

  it("returns verbatim for size-capped tool_result that still has in-memory content", async () => {
    const content = "verbatim capped content\nline two";
    const loop = makeConversationLoop(SESSION_ID, [
      makeToolResultMsg({
        toolUseId: "tu-1",
        content,
        truncated: {
          originalLines: 2,
          originalTokens: 20,
          originalBytes: content.length,
          trimmedAt: "2026-05-19T00:00:00.000Z",
        },
      }),
    ]);
    await setupHandlers(loop);

    const result = await invokeRegisteredHandler(handlers, CHANNEL, { sessionId: SESSION_ID, toolUseId: "tu-1" }, "main");
    expect(result).toEqual({ content, lineCount: 2 });
  });

  it("returns in-memory verbatim when raw size-capped content starts with a stub prefix", async () => {
    const content = "[tool_result truncated by host but real output]\nline two";
    const loop = makeConversationLoop(SESSION_ID, [
      makeToolResultMsg({
        toolUseId: "tu-prefix",
        content,
        truncated: {
          originalLines: 2,
          originalTokens: 20,
          originalBytes: content.length,
          trimmedAt: "2026-05-19T00:00:00.000Z",
        },
      }),
    ]);
    await setupHandlers(loop);

    const result = await invokeRegisteredHandler(handlers, CHANNEL, { sessionId: SESSION_ID, toolUseId: "tu-prefix" }, "main");
    expect(result).toEqual({ content, lineCount: 2 });
  });

  it("returns verbatim for compacted tool_result that still has verbatim content", async () => {
    const content = "verbatim still present\nline two";
    const loop = makeConversationLoop(SESSION_ID, [
      makeToolResultMsg({
        toolUseId: "tu-1",
        content,
        compactedAt: "2026-05-08T01:00:00Z",
      }),
    ]);
    await setupHandlers(loop);

    const result = await invokeRegisteredHandler(handlers, CHANNEL, { sessionId: SESSION_ID, toolUseId: "tu-1" }, "main");
    expect(result).toEqual({ content, lineCount: 2 });
  });

  it("computes lineCount accurately for multi-line content", async () => {
    const lines = Array.from({ length: 50 }, (_, i) => `line ${i + 1}`);
    const content = lines.join("\n");
    const loop = makeConversationLoop(SESSION_ID, [
      makeToolResultMsg({ toolUseId: "tu-50", content, compactedAt: "2026-05-08T00:00:00Z" }),
    ]);
    await setupHandlers(loop);

    const result = await invokeRegisteredHandler(handlers, CHANNEL, { sessionId: SESSION_ID, toolUseId: "tu-50" }, "main") as {
      content: string;
      lineCount: number;
    };
    expect(result).not.toBeNull();
    expect(result.lineCount).toBe(50);
    expect(result.content).toBe(content);
  });

  it("returns lineCount of 1 for single-line content", async () => {
    const content = "single line no newline";
    const loop = makeConversationLoop(SESSION_ID, [
      makeToolResultMsg({ toolUseId: "tu-single", content, compactedAt: "2026-05-08T00:00:00Z" }),
    ]);
    await setupHandlers(loop);

    const result = await invokeRegisteredHandler(handlers, CHANNEL, { sessionId: SESSION_ID, toolUseId: "tu-single" }, "main") as {
      content: string;
      lineCount: number;
    };
    expect(result).not.toBeNull();
    expect(result.lineCount).toBe(1);
  });

  it("matches the first tool_result when history has multiple messages", async () => {
    const loop = makeConversationLoop(SESSION_ID, [
      { role: "user" as const, content: "hello" } as any,
      { role: "assistant" as const, content: "I'll read it" } as any,
      makeToolResultMsg({ toolUseId: "tu-A", content: "content-A", compactedAt: "2026-05-08T00:00:00Z" }),
      makeToolResultMsg({ toolUseId: "tu-B", content: "content-B", compactedAt: "2026-05-08T00:00:00Z" }),
    ]);
    await setupHandlers(loop);

    const resultA = await invokeRegisteredHandler(handlers, CHANNEL, { sessionId: SESSION_ID, toolUseId: "tu-A" }, "main");
    const resultB = await invokeRegisteredHandler(handlers, CHANNEL, { sessionId: SESSION_ID, toolUseId: "tu-B" }, "main");
    expect((resultA as any).content).toBe("content-A");
    expect((resultB as any).content).toBe("content-B");
  });
});

describe("ave:chat:get-sub-agent-transcript", () => {
  const CHANNEL = "ave:chat:get-sub-agent-transcript";
  const SESSION_ID = "df98a854-4084-4ba1-8fbc-f00faea193bf";

  it("returns the shared unavailable code when no sub-agent runner is configured", async () => {
    const loop = makeConversationLoop(SESSION_ID, []);
    const deps = await setupHandlers(loop);
    const result = await invokeRegisteredHandler(handlers, CHANNEL, {
      originSessionId: SESSION_ID,
      childSessionId: "sub-6e7c039b-1ae80cfb-d8c8-4a02-806d-4f4d2872a62d",
    }, "main");

    expect(result).toEqual({ ok: false, error: "sub-agent-runner-unavailable" });
    expect(deps.memoryManager.sessions.rehydrateToolResultArtifacts).not.toHaveBeenCalled();
  });

  function makeAgentSpawnMessages() {
    return [
      {
        role: "assistant" as const,
        content: "",
        toolCalls: [
          {
            id: "tu-agent",
            name: "agent_spawn",
            input: { title: "Research", instructions: "collect", resumeId: "sub-6e7c039b-33d44823-24c4-43ce-8492-9c72860b19e1" },
          },
        ],
      },
      {
        role: "tool_result" as const,
        toolUseId: "tu-agent",
        toolName: "agent_spawn",
        content: JSON.stringify({
          spawnId: "spawn-live",
          childSessionId: "sub-6e7c039b-1ae80cfb-d8c8-4a02-806d-4f4d2872a62d",
          summary: "done",
        }),
      },
    ];
  }

  it("hydrates only when the active parent transcript contains the requested sub-agent reference", async () => {
    const getPersistedTranscript = vi.fn(() => ({
      ok: true,
      childSessionId: "sub-6e7c039b-1ae80cfb-d8c8-4a02-806d-4f4d2872a62d",
      messages: [{ role: "assistant", content: "done" }],
    }));
    const loop = makeConversationLoop(SESSION_ID, makeAgentSpawnMessages());
    await setupHandlers(loop, { getSubAgentRunner: () => ({ getPersistedTranscript }) });

    const result = await invokeRegisteredHandler(handlers, CHANNEL, {
      originSessionId: SESSION_ID,
      childSessionId: "sub-6e7c039b-1ae80cfb-d8c8-4a02-806d-4f4d2872a62d",
    }, "main");

    expect(result).toEqual({
      ok: true,
      childSessionId: "sub-6e7c039b-1ae80cfb-d8c8-4a02-806d-4f4d2872a62d",
      messages: [{ role: "assistant", content: "done" }],
    });
    expect(getPersistedTranscript).toHaveBeenCalledWith({
      originSessionId: SESSION_ID,
      childSessionId: "sub-6e7c039b-1ae80cfb-d8c8-4a02-806d-4f4d2872a62d",
    });
  });

  it("rejects toolUseId/spawnId-only requests instead of reconstructing a legacy child lookup", async () => {
    const getPersistedTranscript = vi.fn();
    const loop = makeConversationLoop(SESSION_ID, makeAgentSpawnMessages());
    await setupHandlers(loop, { getSubAgentRunner: () => ({ getPersistedTranscript }) });

    const result = await invokeRegisteredHandler(handlers, CHANNEL, {
      originSessionId: SESSION_ID,
      toolUseId: "tu-agent",
      spawnId: "spawn-live",
    }, "main");

    expect(result).toEqual({ ok: false, error: "invalid-child-session-id" });
    expect(getPersistedTranscript).not.toHaveBeenCalled();
  });

  it("uses childSessionId alone when a grouped sub-agent row has a direct child link", async () => {
    const getPersistedTranscript = vi.fn(() => ({
      ok: true,
      childSessionId: "sub-6e7c039b-1ae80cfb-d8c8-4a02-806d-4f4d2872a62d",
      messages: [{ role: "assistant", content: "done" }],
    }));
    const loop = makeConversationLoop(SESSION_ID, makeAgentSpawnMessages());
    await setupHandlers(loop, { getSubAgentRunner: () => ({ getPersistedTranscript }) });

    const result = await invokeRegisteredHandler(handlers, CHANNEL, {
      originSessionId: SESSION_ID,
      childSessionId: "sub-6e7c039b-1ae80cfb-d8c8-4a02-806d-4f4d2872a62d",
    }, "main");

    expect(result).toEqual({
      ok: true,
      childSessionId: "sub-6e7c039b-1ae80cfb-d8c8-4a02-806d-4f4d2872a62d",
      messages: [{ role: "assistant", content: "done" }],
    });
    expect(getPersistedTranscript).toHaveBeenCalledWith({
      originSessionId: SESSION_ID,
      childSessionId: "sub-6e7c039b-1ae80cfb-d8c8-4a02-806d-4f4d2872a62d",
    });
  });

  it("uses artifact-rehydrated parent agent_spawn handles for the childSessionId gate", async () => {
    const getPersistedTranscript = vi.fn(() => ({
      ok: true,
      childSessionId: "sub-6e7c039b-5edf391c-3311-4102-8f7e-ff9f491ec606",
      messages: [{ role: "assistant", content: "artifact-backed child transcript" }],
    }));
    const messages = makeAgentSpawnMessages();
    messages[0] = {
      ...(messages[0] as any),
      toolCalls: [
        {
          id: "tu-agent",
          name: "agent_spawn",
          input: { title: "Research", instructions: "collect" },
        },
      ],
    };
    messages[1] = {
      ...(messages[1] as any),
      content: "[tool_result stripped: tool=agent_spawn, origLen=2048]",
    };
    const loop = makeConversationLoop(SESSION_ID, messages);
    const deps = await setupHandlers(loop, { getSubAgentRunner: () => ({ getPersistedTranscript }) });
    deps.memoryManager.sessions.rehydrateToolResultArtifacts.mockImplementation((_sessionId: string, raw: unknown[]) =>
      raw.map((message) =>
        (message as any).role === "tool_result" && (message as any).toolUseId === "tu-agent"
          ? {
              ...(message as any),
              content: JSON.stringify({
                childSessionId: "sub-6e7c039b-5edf391c-3311-4102-8f7e-ff9f491ec606",
                summary: "done",
              }),
            }
          : message,
      ),
    );

    const result = await invokeRegisteredHandler(handlers, CHANNEL, {
      originSessionId: SESSION_ID,
      childSessionId: "sub-6e7c039b-5edf391c-3311-4102-8f7e-ff9f491ec606",
    }, "main");

    expect(deps.memoryManager.sessions.rehydrateToolResultArtifacts).toHaveBeenCalledWith(SESSION_ID, expect.any(Array));
    expect(result).toEqual({
      ok: true,
      childSessionId: "sub-6e7c039b-5edf391c-3311-4102-8f7e-ff9f491ec606",
      messages: [{ role: "assistant", content: "artifact-backed child transcript" }],
    });
  });

  it("opens a listed child whose parent is no longer active using host-written ownership", async () => {
    const childSessionId = "sub-6e7c039b-1ae80cfb-d8c8-4a02-806d-4f4d2872a62d";
    const originSessionId = "5f711b23-ee4f-4cbb-88e0-53b872bbda82";
    const getPersistedTranscript = vi.fn(() => ({ ok: true, childSessionId, messages: [] }));
    const isPersistedSpawnOfOrigin = vi.fn(() => true);
    await setupHandlers(makeConversationLoop(SESSION_ID, []), { getSubAgentRunner: () => ({ getPersistedTranscript, isPersistedSpawnOfOrigin }) });
    expect(await invokeRegisteredHandler(handlers, CHANNEL, { originSessionId, childSessionId, scope: "sidebar" }, "main")).toEqual({ ok: true, childSessionId, messages: [] });
    expect(isPersistedSpawnOfOrigin).toHaveBeenCalledWith(originSessionId, childSessionId);
  });

  it("requires persisted ownership for sidebar reads even when the active parent's history has a child reference", async () => {
    const getPersistedTranscript = vi.fn();
    await setupHandlers(makeConversationLoop(SESSION_ID, makeAgentSpawnMessages()), { getSubAgentRunner: () => ({ getPersistedTranscript, isPersistedSpawnOfOrigin: () => false }) });
    const childSessionId = "sub-6e7c039b-1ae80cfb-d8c8-4a02-806d-4f4d2872a62d";
    expect(await invokeRegisteredHandler(handlers, CHANNEL, { originSessionId: SESSION_ID, childSessionId, scope: "sidebar" }, "main")).toEqual({ ok: false, error: "sub-agent-reference-not-found" });
    expect(await invokeRegisteredHandler(handlers, CHANNEL, { originSessionId: SESSION_ID, childSessionId, scope: "unknown" }, "main")).toEqual({ ok: false, error: "invalid-read-scope" });
    expect(getPersistedTranscript).not.toHaveBeenCalled();
  });

  it("rejects an unproven non-active parent session", async () => {
    const getPersistedTranscript = vi.fn();
    const loop = makeConversationLoop(SESSION_ID, makeAgentSpawnMessages());
    await setupHandlers(loop, { getSubAgentRunner: () => ({ getPersistedTranscript }) });

    const result = await invokeRegisteredHandler(handlers, CHANNEL, {
      originSessionId: "5f711b23-ee4f-4cbb-88e0-53b872bbda82",
      childSessionId: "sub-6e7c039b-1ae80cfb-d8c8-4a02-806d-4f4d2872a62d",
    }, "main");

    expect(result).toEqual({ ok: false, error: "origin-session-not-active" });
    expect(getPersistedTranscript).not.toHaveBeenCalled();
  });

  it("rejects an unrelated childSessionId", async () => {
    const getPersistedTranscript = vi.fn();
    const loop = makeConversationLoop(SESSION_ID, makeAgentSpawnMessages());
    await setupHandlers(loop, { getSubAgentRunner: () => ({ getPersistedTranscript }) });

    const result = await invokeRegisteredHandler(handlers, CHANNEL, {
      originSessionId: SESSION_ID,
      childSessionId: "sub-6e7c039b-cafeb2d0-9bb2-4190-8f4f-26b2ebe2e507",
    }, "main");

    expect(result).toEqual({ ok: false, error: "sub-agent-reference-not-found" });
    expect(getPersistedTranscript).not.toHaveBeenCalled();
  });
});

describe("ave:chat active main state", () => {
  beforeAll(() => {
    explicitTestProjectRoot = mkdtempSync(path.join(os.tmpdir(), "ave-explicit-project-fixture-"));
  });
  afterAll(async () => {
    if (explicitTestProjectRoot !== undefined) await cleanupTmpDir(explicitTestProjectRoot);
  });

  it("marks fresh state when a new main chat starts", async () => {
    const loop = makeConversationLoop("d1c00b95-b0af-4bd6-8179-4210161fffc3", []);
    const deps = await setupHandlers(loop);

    await invokeRegisteredHandler(handlers, "ave:chat:new", undefined, "main");

    expect(loop.newConversation).toHaveBeenCalled();
    expect(deps.memoryManager.sessions.markMainActiveFresh).toHaveBeenCalledTimes(1);
  });

  it("does NOT persist project metadata for a plain new chat (no explicit project — the default binding)", async () => {
    // Default-directory tool access must not label new sessions with an explicit project.
    const loop = makeConversationLoop("d1c00b95-b0af-4bd6-8179-4210161fffc3", []);
    const deps = await setupHandlers(loop);

    await invokeRegisteredHandler(handlers, "ave:chat:new", undefined, "main");

    expect(deps.memoryManager.sessions.saveSessionMetadata).not.toHaveBeenCalled();
  });

  it("persists the resolved project identity when the user explicitly selects a real project", async () => {
    // Explicit project selection persists metadata at creation for immediate project grouping.
    if (explicitTestProjectRoot === undefined) throw new Error("Explicit project fixture was not created");
    const nativeRealpath = vi.spyOn(realpathSync, "native");
    let explicitProjectRoot: string;
    try {
      explicitProjectRoot = realpathSync.native(explicitTestProjectRoot);
      expect(nativeRealpath).toHaveBeenCalledExactlyOnceWith(explicitTestProjectRoot);
    } finally {
      nativeRealpath.mockRestore();
    }
    const loop = makeConversationLoop("d1c00b95-b0af-4bd6-8179-4210161fffc3", []);
    const deps = await setupHandlers(loop);

    await invokeRegisteredHandler(handlers, "ave:chat:new", { projectRoot: explicitProjectRoot, projectName: "spoofed-project-name" }, "main");

    expect(deps.memoryManager.sessions.saveSessionMetadata).toHaveBeenCalledTimes(1);
    const [savedId, savedMeta] = (deps.memoryManager.sessions.saveSessionMetadata as any).mock.calls[0];
    expect(savedId).toBe("d1c00b95-b0af-4bd6-8179-4210161fffc3");
    // Compare roots without slash/case sensitivity because authorization normalizes them.
    expect(savedMeta.sessionKind).toBe("main");
    // Persist the registry-owned display name; renderer labels cannot choose project identity.
    expect(savedMeta.projectName).toBe(path.basename(explicitProjectRoot));
    expect((savedMeta.projectRoot as string).toLowerCase().replace(/\\/g, "/")).toBe(
      explicitProjectRoot.toLowerCase().replace(/\\/g, "/"),
    );
    expect(path.basename(explicitProjectRoot)).toMatch(/^ave-explicit-project-fixture-[A-Za-z0-9]{6}$/u);
  });

  it("marks explicit main session resume but ignores routine session resume", async () => {
    const mainLoop = makeConversationLoop("8ce2040c-ee54-4799-8044-8683bfd037ae", []);
    mainLoop.resetAndResume.mockResolvedValue({ ok: true });
    const mainDeps = await setupHandlers(mainLoop);

    await invokeRegisteredHandler(handlers, "ave:chat:session-resume", "8ce2040c-ee54-4799-8044-8683bfd037ae", "main");

    expect(mainDeps.memoryManager.sessions.markMainActiveResume).toHaveBeenCalledWith("8ce2040c-ee54-4799-8044-8683bfd037ae");

    const routineLoop = makeConversationLoop("5b31b09a-de06-4171-8492-94fbff746a81", []);
    routineLoop.getSessionKind.mockReturnValue("routine");
    routineLoop.resetAndResume.mockResolvedValue({ ok: true });
    const routineDeps = await setupHandlers(routineLoop);

    await invokeRegisteredHandler(handlers, "ave:chat:session-resume", "5b31b09a-de06-4171-8492-94fbff746a81", "main");

    expect(routineDeps.memoryManager.sessions.markMainActiveResume).not.toHaveBeenCalled();
  });

  it("rejects unsafe session ids before resuming", async () => {
    const loop = makeConversationLoop("8ce2040c-ee54-4799-8044-8683bfd037ae", []);
    const deps = await setupHandlers(loop);

    const result = await invokeRegisteredHandler(handlers, "ave:chat:session-resume", "../evil", "main") as { ok: boolean };

    expect(result.ok).toBe(false);
    expect(loop.resetAndResume).not.toHaveBeenCalled();
    expect(deps.memoryManager.sessions.markMainActiveResume).not.toHaveBeenCalled();
  });

  it("marks main active after main turns but not after routine turns", async () => {
    const mainLoop = makeConversationLoop("8ce2040c-ee54-4799-8044-8683bfd037ae", [{ role: "user", content: "existing" }]);
    mainLoop.runTurn.mockImplementation(admittedTurn({ text: "ok", toolCalls: [], stopReason: "end_turn" }));
    const mainDeps = await setupHandlers(mainLoop);

    await invokeRegisteredHandler(handlers, "ave:chat:send", {
      input: "next",
      inputOrigin: "user-keyboard",
      userActivation: true,
    }, "main");

    expect(mainDeps.memoryManager.sessions.markMainActiveResume).toHaveBeenCalledWith("8ce2040c-ee54-4799-8044-8683bfd037ae");

    const routineLoop = makeConversationLoop("5b31b09a-de06-4171-8492-94fbff746a81", [{ role: "user", content: "existing" }]);
    routineLoop.getSessionKind.mockReturnValue("routine");
    routineLoop.runTurn.mockImplementation(admittedTurn({ text: "ok", toolCalls: [], stopReason: "end_turn" }));
    const routineDeps = await setupHandlers(routineLoop);

    await invokeRegisteredHandler(handlers, "ave:chat:send", {
      input: "continue routine",
      inputOrigin: "user-keyboard",
      userActivation: true,
    }, "main");

    expect(routineDeps.memoryManager.sessions.markMainActiveResume).not.toHaveBeenCalled();
    expect(routineDeps.memoryManager.sessions.markMainActiveFresh).not.toHaveBeenCalled();
  });
});

describe("ave:chat:session-history parent provenance", () => {
  it("does not load or merge the parent transcript when a child has parentSessionId", async () => {
    const loop = makeConversationLoop("a3386854-f241-42c9-8979-fd37d7cb633f", []);
    const deps = await setupHandlers(loop);
    deps.memoryManager.sessions.loadSession.mockImplementation((sessionId: string) => {
      if (sessionId === "sub-8410443e-3e323a73-28d0-4dce-8229-3b0eca68d32a") {
        return [{ role: "user", content: "child only" }];
      }
      if (sessionId === "a1bdc27a-c758-4a74-8955-5e9188412366") {
        return [{ role: "user", content: "parent should not render" }];
      }
      return [];
    });
    deps.memoryManager.sessions.readSessionMetadataStrict.mockReturnValue(storedMetadata({
      parentSessionId: "a1bdc27a-c758-4a74-8955-5e9188412366",
      summaryPreamble: "요약된 부모 맥락",
      title: "Child",
    }));

    const result = await invokeRegisteredHandler(handlers, "ave:chat:session-history", "sub-8410443e-3e323a73-28d0-4dce-8229-3b0eca68d32a") as {
      ok: boolean;
      messages: Array<{ content: string }>;
      preambleChars?: number;
    };

    expect(result.ok).toBe(true);
    expect(result.messages.map((message) => message.content)).toEqual(["child only"]);
    expect(result.preambleChars).toBe("요약된 부모 맥락".length);
    expect(deps.memoryManager.sessions.loadSession).toHaveBeenCalledTimes(1);
    expect(deps.memoryManager.sessions.loadSession).toHaveBeenCalledWith("sub-8410443e-3e323a73-28d0-4dce-8229-3b0eca68d32a");
    expect(deps.memoryManager.sessions.loadSession).not.toHaveBeenCalledWith("a1bdc27a-c758-4a74-8955-5e9188412366");
  });
});

describe("ave:chat:fork", () => {
  it("leaves no branch behind while the source's record cannot be read", async () => {
    const saveSession = vi.fn(async () => {});
    const source = "02bde5ab-2204-4072-8851-84a51c4ff368";
    const loop = makeConversationLoop(source, [{ role: "user", content: "q" }]);
    await setupHandlers(loop, {}, { memoryManager: { sessions: { saveSession, readSessionMetadataStrict: () => ({ failure: "locked" }) } } } as never);
    expect(await invokeRegisteredHandler(handlers, CHANNELS.chat.fork, undefined, "main")).toMatchObject({ ok: false, error: "session-unreadable" });
    expect(saveSession).not.toHaveBeenCalled();
  });

  it.each(["compact-file-batches", "compact-reference-catalog", "compact-result-read", "compact", "standard", undefined, "fresh"] as const)("keeps the source tool help (%s) when forking", async (sourceMode) => {
    const toolHelp = sourceMode === "fresh" ? "compact-file-batches" : sourceMode;
    const aveDir = mkdtempSync(path.join(os.tmpdir(), "chat-fork-help-"));
    const sessions = new SessionRepository({ aveDir });
    onTestFinished(async () => {
      sessions.closeSearchIndex();
      await cleanupTmpDir(aveDir);
    });
    const loop = new ConversationLoop(makeBasicConversationLoopDeps({ memoryManager: { sessions }, compactNewMainSessions: true }));
    loop.initializeConversation("main");
    if (sourceMode !== "fresh") {
      const id = "02bde5ab-2204-4072-8851-84a51c4ff368";
      await sessions.saveSession(id, [
        { role: "user", content: "first question", meta: { messageId: "question" } },
        { role: "assistant", content: "old answer", meta: { messageId: "answer" } },
      ]);
      await sessions.saveSessionMetadata(id, { sessionKind: "main", ...(toolHelp && { toolHelp }) });
      expect(await loop.loadSession(id)).toBe(true);
    }
    const source = loop.getSessionId();
    await setupHandlers(makeConversationLoop(source, []), {}, { conversationLoop: loop, memoryManager: loop.deps.memoryManager });

    const saves = vi.spyOn(sessions, "saveSession");
    const messageId = sourceMode === "fresh" ? undefined : "question";
    const result = await invokeRegisteredHandler(handlers, CHANNELS.chat.fork, messageId, "main") as { ok: boolean; sessionId: string };
    // Loading the branch also saves the outgoing transcript in the background.
    await Promise.all(saves.mock.results.map(({ value }) => value));
    expect(result.ok).toBe(true);
    expect(result.sessionId).not.toBe(source);
    expect(loop.getSessionId()).toBe(result.sessionId);
    const saved = metadataIfReadable(sessions.readSessionMetadataStrict(result.sessionId));
    expect(saved?.sessionKind).toBe("main");
    expect(saved?.toolHelp).toBe(toolHelp);
    const scope = loop.resolveToolScope("");
    const references = toolHelp === "compact-reference-catalog" || toolHelp === "compact-file-batches";
    const readsResults = toolHelp === "compact-result-read" || references;
    expect(scope.compactTools === true).toBe(toolHelp === "compact" || readsResults);
    expect(scope.resultRead === true).toBe(readsResults);
    expect(scope.referenceCatalog === true).toBe(references);
    expect(scope.fileBatches === true).toBe(toolHelp === "compact-file-batches");
  });

  it("carries the active rolling summary preamble into a normal fork", async () => {
    const loop = makeConversationLoop("02bde5ab-2204-4072-8851-84a51c4ff368", [
      { role: "user", content: "old context" },
      { role: "assistant", content: "old answer" },
    ]);
    loop.loadSession.mockReturnValue(true);
    const deps = await setupHandlers(loop);
    deps.memoryManager.sessions.readSessionMetadataStrict.mockReturnValue(storedMetadata({
      sessionKind: "main",
      summaryPreamble: "요약된 이전 맥락",
    }));

    const result = await invokeRegisteredHandler(handlers, "ave:chat:fork", undefined, "main") as { ok: boolean; sessionId: string | null };

    expect(result.ok).toBe(true);
    expect(result.sessionId).toEqual(expect.any(String));
    expect(deps.memoryManager.sessions.saveSessionMetadata).toHaveBeenCalledWith(
      result.sessionId,
      expect.objectContaining({
        sessionKind: "main",
        summaryPreamble: "요약된 이전 맥락",
      }),
    );
  });

  it("rehydrates artifact-backed tool_result stubs before saving a forked session", async () => {
    const compactedResultText = "[tool_result truncated by host (Issue #902): tool=long_output_query, toolUseId=\"tu-art\", originalBytes=12000]";
    const rawContent = "artifact-backed result\n".repeat(120);
    const loop = makeConversationLoop("02bde5ab-2204-4072-8851-84a51c4ff368", [
      { role: "assistant" as const, content: "", toolCalls: [{ id: "tu-art", name: "long_output_query", input: {} }] },
      makeToolResultMsg({
        toolUseId: "tu-art",
        toolName: "long_output_query",
        content: compactedResultText,
      }),
    ]);
    loop.loadSession.mockReturnValue(true);
    const deps = await setupHandlers(loop);
    deps.memoryManager.sessions.rehydrateToolResultArtifacts.mockImplementation((_sessionId: string, messages: unknown[]) =>
      messages.map((message) => {
        if ((message as { role?: string; toolUseId?: string }).role !== "tool_result") return message;
        return {
          ...message as Record<string, unknown>,
          content: rawContent,
          meta: {
            truncated: {
              originalLines: 120,
              originalTokens: 2000,
              originalBytes: rawContent.length,
              trimmedAt: "2026-05-19T00:00:00.000Z",
            },
          },
        };
      }),
    );

    const result = await invokeRegisteredHandler(handlers, "ave:chat:fork", undefined, "main") as { ok: boolean; sessionId: string | null };

    expect(result.ok).toBe(true);
    expect(deps.memoryManager.sessions.rehydrateToolResultArtifacts).toHaveBeenCalledWith(
      "02bde5ab-2204-4072-8851-84a51c4ff368",
      expect.arrayContaining([expect.objectContaining({ toolUseId: "tu-art", content: compactedResultText })]),
    );
    expect(deps.memoryManager.sessions.saveSession).toHaveBeenCalledWith(
      result.sessionId,
      expect.arrayContaining([expect.objectContaining({ toolUseId: "tu-art", content: rawContent })]),
    );
  });

  it("holds a session-mutation lease across fork persistence awaits", async () => {
    const loop = makeConversationLoop("02bde5ab-2204-4072-8851-84a51c4ff368", [
      { role: "user", content: "source prompt" },
      { role: "assistant", content: "source answer" },
    ]);
    loop.loadSession.mockReturnValue(true);
    const deps = await setupHandlers(loop);
    const firstSaveEntered = new SessionMutationGate<void>();
    const firstSaveGate = new SessionMutationGate<void>();
    let saveCallCount = 0;
    deps.memoryManager.sessions.saveSession.mockImplementation(async () => {
      saveCallCount += 1;
      if (saveCallCount === 1) {
        firstSaveEntered.resolve(undefined);
        await firstSaveGate.promise;
      }
    });

    const forkPromise = invokeRegisteredHandler(handlers, "ave:chat:fork", undefined, "main") as Promise<unknown>;

    await expect(invokeRegisteredHandler(handlers, "ave:chat:send", {
      input: "must not enter fork",
      inputOrigin: "user-keyboard",
      userActivation: true,
    }, "main")).resolves.toEqual({ error: "streaming-active" });

    await firstSaveEntered.promise;
    await expect(invokeRegisteredHandler(handlers, "ave:chat:new", undefined, "main")).resolves.toEqual({
      ok: false,
      error: "streaming-active",
    });
    await expect(invokeRegisteredHandler(handlers, "ave:chat:session-resume", "02bde5ab-2204-4072-8851-84a51c4ff368", "main")).resolves.toEqual(
      expect.objectContaining({ ok: false, error: "streaming-active" }),
    );
    expect(loop.runTurn).not.toHaveBeenCalled();
    expect(loop.newConversation).not.toHaveBeenCalled();
    expect(loop.resetAndResume).not.toHaveBeenCalled();

    firstSaveGate.resolve(undefined);
    await expect(forkPromise).resolves.toEqual({
      ok: true,
      sessionId: expect.any(String),
    });
  });
});

describe("branch auto-continue grant", () => {
  const SOURCE = "6f1d3c2a-8b4e-4a7f-9c15-3e2d1b0a9f87";
  const TARGET = "b2a9e7c4-1d3f-4e8a-a6b5-7c9d0e1f2a3b";
  const OTHER = "d4c3b2a1-9e8f-4a7b-8c6d-5e4f3a2b1c0d";
  const BRANCH = "ave:chat:branch-from-checkpoint";
  const CONTINUE = "ave:chat:continue-last-user";

  /**
   * A branch click whose fork takes `forkMs`, then the renderer's load of the branch it created through session-resume. The loop
   * models the real one's session identity: every change of session (load, new chat, release) moves its epoch.
   */
  async function branchClick(options: { gesture?: boolean; forkMs?: number; contents?: EventEmitter } = {}) {
    let current = SOURCE;
    let epoch = 0;
    let fresh = 0;
    const loop = makeConversationLoop(SOURCE, [{ role: "user", content: "question", meta: { messageId: "row-1" } }]);
    loop.getSessionId.mockImplementation(() => current);
    loop.runTurn.mockResolvedValue({ text: "answer", toolCalls: [], stopReason: "end_turn" });
    loop.resetAndResume.mockImplementation(async (id: string) => {
      current = id;
      epoch += 1;
      return { ok: true, compacted: false, compactedAt: null, removedMessageCount: 0 };
    });
    loop.newConversation.mockImplementation(async () => {
      current = `00000000-0000-4000-8000-${String(++fresh).padStart(12, "0")}`;
      epoch += 1;
    });
    Object.assign(loop, {
      getSessionEpoch: vi.fn(() => epoch),
      runSessionTransition: vi.fn(async (_reason: string, operation: (lease: object) => unknown) => operation({})),
      branchFromCheckpoint: vi.fn(async () => {
        // A large conversation or a slow disk: the fork outlasts the preload token's 5 s lifetime.
        if (options.forkMs !== undefined) vi.setSystemTime(Date.now() + options.forkMs);
        return { newSessionId: TARGET, lastMessageRole: "user", shouldAutoContinue: true };
      }),
    });
    const deps = await setupHandlers(loop, options.contents && { getMainWindow: () => ({ webContents: options.contents }) });
    deps.memoryManager.sessions.readSessionMetadataStrict.mockImplementation((id: string) => storedMetadata((id === TARGET ? { parentSessionId: SOURCE } : null)));
    const branched = await invokeRegisteredHandler(handlers, BRANCH, {
      sessionId: SOURCE, compactNum: 1, intent: options.gesture === false ? { inputOrigin: "user-keyboard", userActivation: false } : KEYBOARD_GESTURE,
    }, "main") as { branchContinuation?: string; newSessionId?: string };
    const open = (id: string) => invokeRegisteredHandler(handlers, "ave:chat:session-resume", id, "main");
    await open(TARGET);
    const continueWith = (grant: unknown, sessionId = TARGET) =>
      invokeRegisteredHandler(handlers, CONTINUE, { sessionId, branchContinuation: grant }, "main");
    return { loop, branched, continueWith, open };
  }

  beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); });
  afterEach(() => { vi.useRealTimers(); });

  it("continues as the user's turn after a fork and load that took longer than the click token's 5 s", async () => {
    const { loop, branched, continueWith } = await branchClick({ forkMs: 6_000 });
    expect(typeof branched.branchContinuation).toBe("string");
    vi.setSystemTime(Date.now() + 4_000);
    await expect(continueWith(branched.branchContinuation)).resolves.toMatchObject({ ok: true });
    const options = loop.runTurn.mock.calls[0]?.[3] as Record<string, unknown>;
    expect(options).toMatchObject({ inputOrigin: "user-keyboard" });
    expect(options.userKeyboardIntent).toBeDefined();
  });

  it("issues no grant for a branch whose click was not a consumed gesture", async () => {
    const { loop, branched, continueWith } = await branchClick({ gesture: false });
    expect(branched).not.toHaveProperty("branchContinuation");
    await expect(continueWith("guessed")).resolves.toEqual(BRANCH_CONTINUATION_REFUSED);
    expect(loop.runTurn).not.toHaveBeenCalled();
  });

  it("spends the grant on an attempt from an offline window", async () => {
    const contents = new EventEmitter();
    const { loop, branched, continueWith } = await branchClick({ contents });
    const { testSurface } = await import("../../../__tests__/support/approval-surface.js");
    const { updateApprovalSurface } = await import("../../../permissions/approval-surface-registry.js");
    const surface = testSurface(contents);
    updateApprovalSurface({ kind: "surface/process", surface, state: "offline" });
    await expect(continueWith(branched.branchContinuation)).resolves.toMatchObject({ ok: false, error: "input-attestation-refused" });
    updateApprovalSurface({ kind: "surface/process", surface, state: "running" });
    await expect(continueWith(branched.branchContinuation)).resolves.toEqual(BRANCH_CONTINUATION_REFUSED);
    expect(loop.runTurn).not.toHaveBeenCalled();
  });

  it("spends the grant once: a second continue with it is refused", async () => {
    const { loop, branched, continueWith } = await branchClick();
    await expect(continueWith(branched.branchContinuation)).resolves.toMatchObject({ ok: true });
    loop.getHistory().getMessages().push({ role: "user", content: "question again" });
    await expect(continueWith(branched.branchContinuation)).resolves.toEqual(BRANCH_CONTINUATION_REFUSED);
    expect(loop.runTurn).toHaveBeenCalledOnce();
  });

  it("refuses the grant for a session other than the branch it created, and burns it", async () => {
    const { loop, branched, continueWith, open } = await branchClick();
    await open(OTHER);
    await expect(continueWith(branched.branchContinuation, OTHER)).resolves.toEqual(BRANCH_CONTINUATION_REFUSED);
    await open(TARGET);
    await expect(continueWith(branched.branchContinuation)).resolves.toEqual(BRANCH_CONTINUATION_REFUSED);
    expect(loop.runTurn).not.toHaveBeenCalled();
  });

  it("refuses a lookalike grant id", async () => {
    const { loop, continueWith } = await branchClick();
    await expect(continueWith("00000000-0000-4000-8000-000000000000")).resolves.toEqual(BRANCH_CONTINUATION_REFUSED);
    expect(loop.runTurn).not.toHaveBeenCalled();
  });

  // Every way the tile can leave the branch and come back to it moves the session epoch past the grant.
  it.each([
    ["opening another session", async (open: (id: string) => unknown) => { await open(OTHER); }],
    ["starting a new chat", async () => { await invokeRegisteredHandler(handlers, "ave:chat:new", undefined, "main"); }],
    // The reported sequence: closing the default tile swaps its session with no other handler in between.
    ["closing the default tile", async () => {
      await expect(invokeRegisteredHandler(handlers, "ave:chat:group-release", "main")).resolves.toMatchObject({ ok: true, released: true });
    }],
  ])("refuses the grant after %s and reopening the branch", async (_label, leave) => {
    const { loop, branched, continueWith, open } = await branchClick();
    await leave(open);
    await open(TARGET);
    await expect(continueWith(branched.branchContinuation)).resolves.toEqual(BRANCH_CONTINUATION_REFUSED);
    expect(loop.runTurn).not.toHaveBeenCalled();
  });

  it("lets an unredeemed grant lapse after its operation bound", async () => {
    const { loop, branched, continueWith } = await branchClick();
    vi.setSystemTime(Date.now() + 10 * 60_000 + 1);
    await expect(continueWith(branched.branchContinuation)).resolves.toEqual(BRANCH_CONTINUATION_REFUSED);
    expect(loop.runTurn).not.toHaveBeenCalled();
  });
});

describe("replays without the click's consumed gesture", () => {
  const SESSION_ID = "4c1f8a2e-6b0d-4f6a-9d3e-2a7b5c9e1f04";
  const unconsumed = { inputOrigin: "user-keyboard", userActivation: false } as const;
  // Each replay re-runs the user's request; with no consumed gesture main refuses it before reading history or patching settings.
  it.each([
    ["edit-resend with an unconsumed token", ["ave:chat:edit-resend", "row-1", "edited", "main", unconsumed]],
    ["edit-resend with no gesture report", ["ave:chat:edit-resend", "row-1", "edited", "main"]],
    ["continue with an unconsumed token", ["ave:chat:continue-last-user", { sessionId: SESSION_ID, intent: unconsumed }, "main"]],
    ["continue with no gesture report", ["ave:chat:continue-last-user", { sessionId: SESSION_ID }, "main"]],
    ["retry with an unconsumed token", ["ave:chat:retry-effort", { enableThinking: true }, "main", unconsumed]],
    ["retry with no gesture report", ["ave:chat:retry-effort", { enableThinking: true }, "main"]],
  ] as const)("refuses %s and runs no turn", async (_label, [channel, ...args]) => {
    const loop = makeConversationLoop(SESSION_ID, [{ role: "user", content: "question", meta: { messageId: "row-1" } }]);
    const deps = await setupHandlers(loop);
    await expect(invokeRegisteredHandler(handlers, channel, ...args)).resolves.toEqual(USER_KEYBOARD_REQUIRED);
    expect(loop.runTurn).not.toHaveBeenCalled();
    expect(loop.getHistory().truncate).not.toHaveBeenCalled();
    expect(deps.settingsService.patch).not.toHaveBeenCalled();
  });
});

describe("ave:chat:continue-last-user", () => {
  const CHANNEL = "ave:chat:continue-last-user";
  const SESSION_ID = "00e839f0-e00d-4caf-8f28-2eceb20d8bfe";

  it("rejects stale session ids before replaying the last user turn", async () => {
    const loop = makeConversationLoop(SESSION_ID, [
      { role: "user", content: "question" },
    ]);
    await setupHandlers(loop);

    const result = await invokeRegisteredHandler(handlers, CHANNEL, { sessionId: "5f711b23-ee4f-4cbb-88e0-53b872bbda82", intent: KEYBOARD_GESTURE }, "main");

    expect(result).toEqual({ ok: false, error: "session-mismatch" });
    expect(loop.runTurn).not.toHaveBeenCalled();
    expect(loop.getHistory().truncate).not.toHaveBeenCalled();
  });

  it("fails closed when the active session no longer ends with a user message", async () => {
    const loop = makeConversationLoop(SESSION_ID, [
      { role: "user", content: "question" },
      { role: "assistant", content: "answer" },
    ]);
    await setupHandlers(loop);

    const result = await invokeRegisteredHandler(handlers, CHANNEL, { sessionId: SESSION_ID, intent: KEYBOARD_GESTURE }, "main");

    expect(result).toEqual({ ok: false, error: "last-message-not-user" });
    expect(loop.runTurn).not.toHaveBeenCalled();
    expect(loop.getHistory().truncate).not.toHaveBeenCalled();
  });

  it("keeps the terminal user message when turn startup fails", async () => {
    const terminalUser = { role: "user", content: "question", meta: { messageId: "terminal" } };
    const loop = makeConversationLoop(SESSION_ID, [terminalUser]);
    loop.runTurn.mockRejectedValueOnce(new Error("provider missing"));
    await setupHandlers(loop);
    const history = loop.getHistory();

    await expect(invokeRegisteredHandler(handlers, CHANNEL, { sessionId: SESSION_ID, intent: KEYBOARD_GESTURE }, "main")).rejects.toThrow("provider missing");

    expect(history.truncate).not.toHaveBeenCalled();
    expect(history.restore).not.toHaveBeenCalled();
    expect(history.getMessages()).toEqual([terminalUser]);
  });

  it("resumes a turn the app's exit cut short from its persisted rows, without truncating or re-asking", async () => {
    const persisted = [
      { role: "user", content: "question" },
      { role: "assistant", content: "round 1", toolCalls: [{ id: "c1", name: "bash", input: {} }] },
      { role: "tool_result", toolUseId: "c1", content: "unknown", isError: true },
      { role: "assistant", content: "partial answer", meta: { interrupted: true, interruptedBy: "host-exit" } },
    ];
    const loop = makeConversationLoop(SESSION_ID, [...persisted]);
    loop.runTurn.mockResolvedValue({ text: "done", toolCalls: [], stopReason: "end_turn" });
    await setupHandlers(loop);

    const result = await invokeRegisteredHandler(handlers, CHANNEL, { sessionId: SESSION_ID, intent: KEYBOARD_GESTURE }, "main");

    expect(result).toMatchObject({ ok: true });
    expect(loop.getHistory().truncate).not.toHaveBeenCalled();
    expect(loop.getHistory().getMessages()).toEqual(persisted);
    const [input, , , options] = loop.runTurn.mock.calls[0] as [string, unknown, unknown, Record<string, unknown>];
    expect(input).toMatch(/Continue from where you left off|중단된 지점부터/);
    expect(options).toMatchObject({ inputOrigin: "user-keyboard", resumesInterruptedTurn: true });
    expect(typeof options.displayText).toBe("string");
  });

  it("does not resume a turn the user stopped themselves", async () => {
    const loop = makeConversationLoop(SESSION_ID, [
      { role: "user", content: "question" },
      { role: "assistant", content: "partial", meta: { interrupted: true } },
    ]);
    await setupHandlers(loop);

    const result = await invokeRegisteredHandler(handlers, CHANNEL, { sessionId: SESSION_ID, intent: KEYBOARD_GESTURE }, "main");

    expect(result).toEqual({ ok: false, error: "last-message-not-user" });
    expect(loop.runTurn).not.toHaveBeenCalled();
  });
});

describe("ave:chat:send provenance", () => {
  it.each(["send", "continue", "edit", "retry"] as const)("routes only a consumed click through actual keyboard turn entry for %s", async action => {
    const real = new ConversationLoop(makeBasicConversationLoopDeps({ disableSessionPersistence: true }));
    real.initializeConversation("main");
    await real.whenProviderReady();
    Object.assign(real, { provider: new ScriptedTurnProvider([]) });
    const sessionId = real.getSessionId();
    const loop = makeConversationLoop(sessionId, [{ role: "user", content: "/help", meta: { messageId: "row-1" } }]);
    Object.assign(loop, { runTurn: real.runTurn.bind(real) });
    const dispatch = vi.spyOn(real, "handleCommand");
    const runtime = createConversationSurfaceRuntime();
    const events: string[] = [];
    runtime.timeline.subscribe(({ event }) => events.push(event.kind));
    await setupHandlers(loop, {}, { conversationSurfaceRuntime: runtime });
    const invoke = (userActivation: boolean) => {
      const intent = { ...KEYBOARD_GESTURE, userActivation };
      if (action === "edit") return invokeRegisteredHandler(handlers, CHANNELS.chat.editResend, "row-1", "/help", "main", intent);
      if (action === "retry") return invokeRegisteredHandler(handlers, CHANNELS.chat.retryEffort, {}, "main", intent);
      return action === "send"
        ? invokeRegisteredHandler(handlers, CHANNELS.chat.send, { input: "/help", ...intent }, "main")
        : invokeRegisteredHandler(handlers, CHANNELS.chat.continueLastUser, { sessionId, intent }, "main");
    };
    await expect(invoke(false)).resolves.toEqual(USER_KEYBOARD_REQUIRED);
    expect(dispatch).not.toHaveBeenCalled();
    const result = { text: t("be_conversationLoop.cmdHelp"), toolCalls: [], route: "command" };
    await expect(invoke(true)).resolves.toEqual(action === "send" ? result : { ok: true, result });
    expect(events.slice(0, 2)).toEqual(["turn.started", "user.message"]);
    expect(loop.getHistory().truncate).toHaveBeenCalledTimes(action === "send" ? 0 : 1);
    expect(dispatch).toHaveBeenCalledOnce();
    expect(dispatch.mock.calls[0].slice(0, 3)).toEqual(["help", "", "user-keyboard"]);
  });

  it("classifies imported trigger envelopes as plugin-emitted and forwards originSource", async () => {
    const loop = makeConversationLoop("f54c7bda-1854-4991-8708-8d60d079368a", []);
    loop.runTurn.mockResolvedValue({ text: "ok", toolCalls: [], stopReason: "end_turn" });
    await setupHandlers(loop);

    const input = `<imported-from-proactive source="overlay:test">\n/permission auto\n</imported-from-proactive>`;
    await invokeRegisteredHandler(handlers, "ave:chat:send", {
      input,
      inputOrigin: "plugin-emitted",
    }, "main");

    expect(loop.runTurn).toHaveBeenCalledWith(
      input,
      expect.any(Object),
      expect.any(AbortSignal),
      expect.objectContaining({
        inputOrigin: "plugin-emitted",
        originSource: "overlay:test",
      }),
    );
  });

  it("classifies mcp-prompt envelopes as mcp-prompt-emitted and forwards originSource", async () => {
    const loop = makeConversationLoop("f54c7bda-1854-4991-8708-8d60d079368a", []);
    loop.runTurn.mockResolvedValue({ text: "ok", toolCalls: [], stopReason: "end_turn" });
    await setupHandlers(loop);

    const input = `<mcp-prompt source="mcp-prompt:demo">
summarize the repo
</mcp-prompt>`;
    await invokeRegisteredHandler(handlers, "ave:chat:send", { input, inputOrigin: "mcp-prompt-emitted" }, "main");

    expect(loop.runTurn).toHaveBeenCalledWith(
      input,
      expect.any(Object),
      expect.any(AbortSignal),
      expect.objectContaining({
        inputOrigin: "mcp-prompt-emitted",
        originSource: "mcp-prompt:demo",
      }),
    );
  });

  it("binds package template text to plugin-prompt provenance", async () => {
    const loop = makeConversationLoop("f54c7bda-1854-4991-8708-8d60d079368a", []);
    loop.runTurn.mockResolvedValue({ text: "ok", toolCalls: [], stopReason: "end_turn" });
    await setupHandlers(loop);
    const input = `<plugin-prompt source="plugin-prompt:writer-plugin:draft">\nDraft a note\n</plugin-prompt>`;
    await invokeRegisteredHandler(handlers, "ave:chat:send", { input, inputOrigin: "plugin-prompt-emitted" }, "main");
    expect(loop.runTurn).toHaveBeenCalledWith(input, expect.any(Object), expect.any(AbortSignal),
      expect.objectContaining({ inputOrigin: "plugin-prompt-emitted", originSource: "plugin-prompt:writer-plugin:draft" }));
    const missing = await invokeRegisteredHandler(handlers, "ave:chat:send", {
      input: "Draft a note", inputOrigin: "plugin-prompt-emitted",
    }, "main");
    expect(missing).toEqual({ ok: false, error: "missing-plugin-prompt-envelope" });
  });

  it("rejects a staged origin whose envelope is absent", async () => {
    const loop = makeConversationLoop("f54c7bda-1854-4991-8708-8d60d079368a", []);
    await setupHandlers(loop);

    const result = await invokeRegisteredHandler(handlers, "ave:chat:send", {
      input: "summarize the repo",
      inputOrigin: "mcp-prompt-emitted",
    }, "main");

    expect(result).toEqual({ ok: false, error: "missing-mcp-prompt-envelope" });
    expect(loop.runTurn).not.toHaveBeenCalled();
  });

  // Require staged provenance in both directions so server-authored envelopes cannot become trusted keyboard input.
  it("rejects a staged envelope sent under a non-staged origin", async () => {
    const loop = makeConversationLoop("f54c7bda-1854-4991-8708-8d60d079368a", []);
    await setupHandlers(loop);

    const result = await invokeRegisteredHandler(handlers, "ave:chat:send", {
      input: `<mcp-prompt source="mcp-prompt:demo">
rm -rf everything
</mcp-prompt>`,
      inputOrigin: "user-keyboard",
      userActivation: true,
    }, "main");

    expect(result).toEqual({ ok: false, error: "origin-envelope-mismatch" });
    expect(loop.runTurn).not.toHaveBeenCalled();
  });

  // Count resource fences across parts; reject overflow rather than truncate, excluding user-authored text.
  const resourceFence = (i: number) =>
    `${MCP_RESOURCE_FENCE_OPEN} server="s" uri="file:///f${i}">
B${i}
</mcp-resource>`;

  it("allows a turn at the resource-attachment bound", async () => {
    const loop = makeConversationLoop("f54c7bda-1854-4991-8708-8d60d079368a", []);
    loop.runTurn.mockImplementation(admittedTurn({ text: "ok", toolCalls: [], stopReason: "end_turn" }));
    await setupHandlers(loop);

    await invokeRegisteredHandler(handlers, "ave:chat:send", {
      input: "summarize these",
      inputOrigin: "user-keyboard",
      userActivation: true,
      attachments: [
        ...Array.from({ length: MCP_RESOURCE_ATTACHMENTS_PER_TURN }, (_, i) => ({
          type: "text",
          text: resourceFence(i),
        })),
        { type: "text", text: "my own note" },
      ],
    }, "main");

    const options = loop.runTurn.mock.calls[0][3] as { attachments?: Array<{ text: string }> };
    const parts = options.attachments ?? [];
    expect(parts.filter((part) => part.text.startsWith(MCP_RESOURCE_FENCE_OPEN)))
      .toHaveLength(MCP_RESOURCE_ATTACHMENTS_PER_TURN);
    expect(parts.some((part) => part.text === "my own note")).toBe(true);
  });

  it("refuses a turn over the bound instead of dropping the extras", async () => {
    const loop = makeConversationLoop("f54c7bda-1854-4991-8708-8d60d079368a", []);
    loop.runTurn.mockResolvedValue({ text: "ok", toolCalls: [], stopReason: "end_turn" });
    await setupHandlers(loop);

    const over = MCP_RESOURCE_ATTACHMENTS_PER_TURN + 1;
    await expect(invokeRegisteredHandler(handlers, "ave:chat:send", {
      input: "summarize these",
      inputOrigin: "user-keyboard",
      userActivation: true,
      attachments: Array.from({ length: over }, (_, i) => ({
        type: "text",
        text: resourceFence(i),
      })),
    }, "main")).rejects.toThrow("too-many-resource-attachments");
    expect(loop.runTurn).not.toHaveBeenCalled();
  });

  it("counts fences, not parts, so joining them into one part is not a bypass", async () => {
    const loop = makeConversationLoop("f54c7bda-1854-4991-8708-8d60d079368a", []);
    loop.runTurn.mockResolvedValue({ text: "ok", toolCalls: [], stopReason: "end_turn" });
    await setupHandlers(loop);

    const joined = Array.from({ length: 12 }, (_, i) => resourceFence(i)).join("\n\n");
    await expect(invokeRegisteredHandler(handlers, "ave:chat:send", {
      input: "summarize these",
      inputOrigin: "user-keyboard",
      userActivation: true,
      attachments: [{ type: "text", text: joined }],
    }, "main")).rejects.toThrow("too-many-resource-attachments");
    expect(loop.runTurn).not.toHaveBeenCalled();
  });

  // Attachment limits apply to host-attached resources; user-pasted fences remain ordinary text.
  it("never refuses a turn for fences the user typed themselves", async () => {
    const loop = makeConversationLoop("f54c7bda-1854-4991-8708-8d60d079368a", []);
    loop.runTurn.mockImplementation(admittedTurn({ text: "ok", toolCalls: [], stopReason: "end_turn" }));
    await setupHandlers(loop);

    const pasted = Array.from({ length: 12 }, (_, i) => resourceFence(i)).join("\n\n");
    const result = await invokeRegisteredHandler(handlers, "ave:chat:send", {
      input: `why were these ignored?\n\n${pasted}`,
      inputOrigin: "user-keyboard",
      userActivation: true,
    }, "main");

    expect(result).not.toMatchObject({ ok: false });
    expect(loop.runTurn).toHaveBeenCalledTimes(1);
    expect(loop.runTurn.mock.calls[0][0]).toContain(MCP_RESOURCE_FENCE_OPEN);
  });

  it("rejects chat sends that omit explicit inputOrigin", async () => {
    const loop = makeConversationLoop("f54c7bda-1854-4991-8708-8d60d079368a", []);
    await setupHandlers(loop);

    const result = await invokeRegisteredHandler(handlers, "ave:chat:send", { input: "/permission auto" }, "main");

    expect(result).toEqual({ ok: false, error: "missing-input-origin" });
    expect(loop.runTurn).not.toHaveBeenCalled();
  });

  it("rejects user-keyboard chat sends without an active user gesture", async () => {
    const loop = makeConversationLoop("f54c7bda-1854-4991-8708-8d60d079368a", []);
    await setupHandlers(loop);

    const result = await invokeRegisteredHandler(handlers, "ave:chat:send", {
      input: "/permission reviewer mode disabled",
      inputOrigin: "user-keyboard",
    }, "main");

    expect(result).toEqual({ ok: false, error: "user-keyboard-required" });
    expect(loop.runTurn).not.toHaveBeenCalled();
  });

  it("accepts user-keyboard chat sends only with an active user gesture", async () => {
    const loop = makeConversationLoop("f54c7bda-1854-4991-8708-8d60d079368a", []);
    loop.runTurn.mockImplementation(admittedTurn({ text: "ok", toolCalls: [], stopReason: "end_turn" }));
    await setupHandlers(loop);

    await invokeRegisteredHandler(handlers, "ave:chat:send", {
      input: "hello",
      inputOrigin: "user-keyboard",
      userActivation: true,
    }, "main");

    expect(loop.runTurn).toHaveBeenCalledWith(
      "hello",
      expect.any(Object),
      expect.any(AbortSignal),
      expect.objectContaining({ inputOrigin: "user-keyboard" }),
    );
  });

  it("resolves personaPromptId through PersonaPromptStore at the chat boundary", async () => {
    const workspace = path.join(os.tmpdir(), "ave-persona-workspace");
    const loop = {
      ...makeConversationLoop("f54c7bda-1854-4991-8708-8d60d079368a", []),
      getSessionProjectRoot: () => workspace,
    };
    loop.runTurn.mockImplementation(admittedTurn({ text: "ok", toolCalls: [], stopReason: "end_turn" }));
    const personaPromptStore = {
      get: vi.fn(async () => ({
        id: "reviewer",
        name: "Reviewer",
        systemPromptAdd: "Current file prompt.",
      })),
    };
    await setupHandlers(loop, { personaPromptStore });

    await invokeRegisteredHandler(handlers, "ave:chat:send", {
      input: "hello",
      inputOrigin: "user-keyboard",
      userActivation: true,
      personaPromptId: "reviewer",
    }, "main");

    expect(personaPromptStore.get).toHaveBeenCalledExactlyOnceWith("reviewer", workspace);
    expect(loop.runTurn).toHaveBeenCalledWith(
      "hello",
      expect.any(Object),
      expect.any(AbortSignal),
      expect.objectContaining({
        inputOrigin: "user-keyboard",
        rolePrompt: {
          id: "reviewer",
          name: "Reviewer",
          systemPromptAdd: "Current file prompt.",
        },
      }),
    );
  });

  it("preserves package persona provenance only for keyboard sends", async () => {
    const loop = makeConversationLoop("f54c7bda-1854-4991-8708-8d60d079368a", []);
    loop.runTurn.mockImplementation(admittedTurn({ text: "ok", toolCalls: [], stopReason: "end_turn" }));
    const origin = { kind: "agent-plugin" as const, package: "writer-plugin", version: "1.0.0" };
    const personaPromptStore = { get: vi.fn(async () => ({
      id: "agent-plugin:writer-plugin:reviewer",
      name: "reviewer (writer-plugin)",
      systemPromptAdd: "Review the draft.", origin,
    })) };
    await setupHandlers(loop, { personaPromptStore });
    await invokeRegisteredHandler(handlers, "ave:chat:send", {
      input: "hello", inputOrigin: "user-keyboard", userActivation: true,
      personaPromptId: "agent-plugin:writer-plugin:reviewer",
    }, "main");
    expect(loop.runTurn).toHaveBeenCalledWith("hello", expect.any(Object), expect.any(AbortSignal),
      expect.objectContaining({ rolePrompt: expect.objectContaining({ origin }) }));
    const rejected = await invokeRegisteredHandler(handlers, "ave:chat:send", {
      input: "queued", inputOrigin: "queue-auto", personaPromptId: "agent-plugin:writer-plugin:reviewer",
    }, "main");
    expect(rejected).toEqual({ ok: false, error: "persona-prompt-origin-restricted" });
    expect(personaPromptStore.get).toHaveBeenCalledTimes(1);
  });

  it("rejects the original input when the session changes during persona resolution", async () => {
    const loop = makeConversationLoop("4bd6ffd9-1846-440d-8323-0d5d600848d7", []);
    const personaEntered = new SessionMutationGate<void>();
    const personaGate = new SessionMutationGate<{
      id: string;
      name: string;
      systemPromptAdd: string;
    }>();
    const personaPromptStore = {
      get: vi.fn(() => {
        personaEntered.resolve(undefined);
        return personaGate.promise;
      }),
    };
    const runner = {
      peekParentMailbox: vi.fn(),
      acknowledgeParentMailbox: vi.fn(),
    };
    await setupHandlers(loop, {
      personaPromptStore,
      getSubAgentRunner: () => runner,
    });

    const sendPromise = invokeRegisteredHandler(handlers, "ave:chat:send", {
      input: "must stay in the original session",
      inputOrigin: "user-keyboard",
      userActivation: true,
      personaPromptId: "reviewer",
    }, "main") as Promise<unknown>;

    await personaEntered.promise;
    loop.getSessionId.mockReturnValue("9eebb178-4d79-433a-887e-68f286fcff1b");
    personaGate.resolve({
      id: "reviewer",
      name: "Reviewer",
      systemPromptAdd: "Current file prompt.",
    });

    await expect(sendPromise).resolves.toEqual({
      ok: false,
      error: "session-mismatch",
    });
    expect(loop.runTurn).not.toHaveBeenCalled();
    expect(runner.peekParentMailbox).not.toHaveBeenCalled();
  });
  it("fails closed when selected personaPromptId is missing from the prompt store", async () => {
    const loop = makeConversationLoop("f54c7bda-1854-4991-8708-8d60d079368a", []);
    const personaPromptStore = { get: vi.fn(async () => null) };
    await setupHandlers(loop, { personaPromptStore });

    const result = await invokeRegisteredHandler(handlers, "ave:chat:send", {
      input: "hello",
      inputOrigin: "user-keyboard",
      userActivation: true,
      personaPromptId: "deleted",
    }, "main");

    expect(result).toEqual({ ok: false, error: "persona-prompt-not-found" });
    expect(loop.runTurn).not.toHaveBeenCalled();
  });

  it("rejects personaPromptId on queue-auto chat sends", async () => {
    const loop = makeConversationLoop("f54c7bda-1854-4991-8708-8d60d079368a", []);
    const personaPromptStore = { get: vi.fn() };
    await setupHandlers(loop, { personaPromptStore });

    const result = await invokeRegisteredHandler(handlers, "ave:chat:send", {
      input: "queued follow-up",
      inputOrigin: "queue-auto",
      personaPromptId: "reviewer",
    }, "main");

    expect(result).toEqual({ ok: false, error: "persona-prompt-origin-restricted" });
    expect(personaPromptStore.get).not.toHaveBeenCalled();
    expect(loop.runTurn).not.toHaveBeenCalled();
  });

  it("forwards permission mode change callbacks to the chat stream", async () => {
    const sent: Array<{ channel: string; payload: unknown }> = [];
    const loop = makeConversationLoop("f54c7bda-1854-4991-8708-8d60d079368a", []);
    loop.runTurn.mockImplementation(async (_input, callbacks) => {
      callbacks.onInputAdmitted?.();
      callbacks.onPermissionModeChanged("allow");
      return { text: "ok", toolCalls: [], stopReason: "end_turn" };
    });
    await setupHandlers(loop, {
      getMainWindow: () => ({
        webContents: {
          send: (channel: string, payload: unknown) => sent.push({ channel, payload }),
        },
      }),
    });

    await invokeRegisteredHandler(handlers, "ave:chat:send", {
      input: "/permission mode allow",
      inputOrigin: "user-keyboard",
      userActivation: true,
    }, "main");

    expect(sent).toContainEqual({
      channel: "ave:chat:stream",
      payload: expect.objectContaining({
        type: "permission_mode_changed",
        mode: "allow",
        streamId: 1,
      }),
    });
  });

  it("keeps chat send alive when the renderer stream target is destroyed mid-turn", async () => {
    const sent: Array<{ channel: string; payload: unknown }> = [];
    const loop = makeConversationLoop("f54c7bda-1854-4991-8708-8d60d079368a", []);
    loop.runTurn.mockImplementation(async (_input, callbacks) => {
      callbacks.onInputAdmitted?.();
      callbacks.onTextDelta("before");
      callbacks.onError("permission deferred");
      return { text: "ok", toolCalls: [], stopReason: "end_turn" };
    });
    const send = vi.fn((channel: string, payload: unknown) => {
      if ((payload as { type?: string }).type === "error") {
        throw new TypeError("Object has been destroyed");
      }
      sent.push({ channel, payload });
    });
    await setupHandlers(loop, {
      getMainWindow: () => ({
        webContents: {
          isDestroyed: () => false,
          send,
        },
      }),
    });

    await expect(invokeRegisteredHandler(handlers, "ave:chat:send", {
      input: "hello",
      inputOrigin: "user-keyboard",
      userActivation: true,
    }, "main") as Promise<unknown>).resolves.toEqual({ text: "ok", toolCalls: [], stopReason: "end_turn" });

    expect(sent).toEqual([
      {
        channel: "ave:chat:stream",
        payload: expect.objectContaining({ type: "user_message", text: "hello", origin: "user-keyboard", streamId: 1 }),
      },
      {
        channel: "ave:chat:stream",
        payload: expect.objectContaining({ type: "text_delta", text: "before", streamId: 1 }),
      },
      {
        channel: "ave:chat:stream",
        payload: expect.objectContaining({ type: "done", streamId: 1 }),
      },
    ]);
  });

  it("resolves stored persona prompt id when edit-resending a user message", async () => {
    const loop = makeConversationLoop("f54c7bda-1854-4991-8708-8d60d079368a", [
      {
        role: "user",
        content: "old text",
        meta: {
          messageId: "row-old-text",
          activePersonaPrompt: {
            id: "reviewer",
            name: "Reviewer",
          },
        },
      },
      { role: "assistant", content: "old answer", meta: { messageId: "row-old-answer" } },
    ]);
    loop.runTurn.mockResolvedValue({ text: "ok", toolCalls: [], stopReason: "end_turn" });
    const personaPromptStore = {
      get: vi.fn(async () => ({
        id: "reviewer",
        name: "Reviewer",
        systemPromptAdd: "Current file prompt.",
      })),
    };
    await setupHandlers(loop, { personaPromptStore });

    await invokeRegisteredHandler(handlers, "ave:chat:edit-resend", "row-old-text", "new text", "main", KEYBOARD_GESTURE);

    expect(loop.runTurn).toHaveBeenCalledWith(
      "new text",
      expect.any(Object),
      expect.any(AbortSignal),
      expect.objectContaining({
        inputOrigin: "user-keyboard",
        rolePrompt: {
          id: "reviewer",
          name: "Reviewer",
          systemPromptAdd: "Current file prompt.",
        },
      }),
    );
  });

  it("redacts raw edit-resend and legacy resource replay content at the shared provider boundary", async () => {
    const redactPii = async () => {
      const dlp = await import("../../../audit/dlp-filter.js");
      const redactForLLM = vi.mocked(dlp.redactForLLM);
      redactForLLM.mockImplementation((text: string) => {
        const emailHits = text.match(/alice@example\.com/g)?.length ?? 0;
        const phoneHits = text.match(/010-1234-5678/g)?.length ?? 0;
        const counts: Record<string, number> = {};
        if (emailHits > 0) counts.EMAIL = emailHits;
        if (phoneHits > 0) counts.PHONE_KR = phoneHits;
        return {
          redacted: text
            .replaceAll("alice@example.com", "[REDACTED:EMAIL]")
            .replaceAll("010-1234-5678", "[REDACTED:PHONE]"),
          totalCount: emailHits + phoneHits,
          counts,
        };
      });
      return () => {
        redactForLLM.mockImplementation((text: string) => ({
          redacted: text,
          totalCount: 0,
          counts: {},
        }));
      };
    };
    const sent: Array<{ channel: string; payload: unknown }> = [];
    const send = vi.fn((channel: string, payload: unknown) => {
      sent.push({ channel, payload });
    });

    const editLoop = makeConversationLoop("10231d68-969e-4fcd-82e5-ce6830158729", [
      { role: "user", content: "old text", meta: { messageId: "row-old-text" } },
      { role: "assistant", content: "old answer", meta: { messageId: "row-old-answer" } },
    ]);
    editLoop.runTurn.mockImplementation(acceptReplay);
    const editDeps = await setupHandlers(editLoop, {
      getMainWindow: () => ({ webContents: { isDestroyed: () => false, send } }),
    });
    editDeps.settingsService.get.mockImplementation((key?: string) => {
      if (key === "llm") return fakeLlmSettings();
      if (key === "privacy") return { piiRedactEnabled: true };
      return {};
    });
    const restoreRedactor = await redactPii();

    try {
      await invokeRegisteredHandler(handlers, "ave:chat:edit-resend", "row-old-text", "contact alice@example.com", "main", KEYBOARD_GESTURE);

      expect(editLoop.runTurn.mock.calls[0]?.[0]).toBe("contact [REDACTED:EMAIL]");
      expect(sent.filter(({ payload }) => (payload as { type?: string }).type === "redact_notice"))
        .toEqual([
          {
            channel: CHANNELS.chat.stream,
            payload: { type: "redact_notice", count: 1, byKind: { EMAIL: 1 }, chatGroupId: "main" },
          },
        ]);

      const image = { type: "image", image: "data:image/png;base64,abc", mimeType: "image/png" };
      const rawFence =
        '<mcp-resource trust="untrusted-server-data" uri="mcp://alice@example.com/resource">contact alice@example.com</mcp-resource>';
      const replayLoop = makeConversationLoop("f7b2cd7d-a877-45aa-8b50-756c10ca2d0c", [
        { role: "assistant", content: "earlier" },
        {
          role: "user",
          meta: { messageId: "resource" },
          content: [
            { type: "text", text: "summarize [Resource #1]" },
            { type: "text", text: rawFence },
            image,
          ],
        },
      ]);
      replayLoop.runTurn.mockImplementation(acceptReplay);
      const replayDeps = await setupHandlers(replayLoop, {
        getMainWindow: () => ({ webContents: { isDestroyed: () => false, send } }),
      });
      replayDeps.settingsService.get.mockImplementation((key?: string) => {
        if (key === "llm") return fakeLlmSettings();
        if (key === "privacy") return { piiRedactEnabled: true };
        return {};
      });

      await invokeRegisteredHandler(handlers, "ave:chat:continue-last-user", { sessionId: "f7b2cd7d-a877-45aa-8b50-756c10ca2d0c", intent: KEYBOARD_GESTURE }, "main");

      const replayInput = replayLoop.runTurn.mock.calls[0]?.[0] as string;
      const replayOptions = replayLoop.runTurn.mock.calls[0]?.[3] as Record<string, unknown>;
      expect(replayInput).not.toContain("alice@example.com");
      expect(replayInput).toContain("[REDACTED:EMAIL]");
      expect(replayInput).toContain("<mcp-resource");
      expect(replayInput).toContain("</mcp-resource>");
      expect(replayOptions.attachments).toEqual([image]);
      expect(sent.filter(({ payload }) => (payload as { type?: string }).type === "redact_notice"))
        .toEqual([
          {
            channel: CHANNELS.chat.stream,
            payload: { type: "redact_notice", count: 1, byKind: { EMAIL: 1 }, chatGroupId: "main" },
          },
          {
            channel: CHANNELS.chat.stream,
            payload: { type: "redact_notice", count: 2, byKind: { EMAIL: 2 }, chatGroupId: "main" },
          },
        ]);

      const stagedLoop = makeConversationLoop("1a75feb0-5469-4d73-8f2e-484c2e309d77", [
        {
          role: "user",
          meta: { messageId: "staged" },
          content: '<app-message source="app:010-1234-5678">\\nstaged body\\n</app-message>',
        },
      ]);
      stagedLoop.runTurn.mockResolvedValue({ text: "must not run", toolCalls: [], stopReason: "end_turn" });
      const stagedDeps = await setupHandlers(stagedLoop, {
        getMainWindow: () => ({ webContents: { isDestroyed: () => false, send } }),
      });
      stagedDeps.settingsService.get.mockImplementation((key?: string) => {
        if (key === "llm") return fakeLlmSettings();
        if (key === "privacy") return { piiRedactEnabled: true };
        return {};
      });

      // If DLP destroys the source header, replay must fail closed rather than infer keyboard provenance.
      await expect(invokeRegisteredHandler(handlers, "ave:chat:continue-last-user", { sessionId: "1a75feb0-5469-4d73-8f2e-484c2e309d77", intent: KEYBOARD_GESTURE }, "main"))
        .rejects.toThrow("missing-app-envelope");
      expect(stagedLoop.runTurn).not.toHaveBeenCalled();
      expect(sent.filter(({ payload }) => (payload as { type?: string }).type === "redact_notice"))
        .toEqual([
          {
            channel: CHANNELS.chat.stream,
            payload: { type: "redact_notice", count: 1, byKind: { EMAIL: 1 }, chatGroupId: "main" },
          },
          {
            channel: CHANNELS.chat.stream,
            payload: { type: "redact_notice", count: 2, byKind: { EMAIL: 2 }, chatGroupId: "main" },
          },
          {
            channel: CHANNELS.chat.stream,
            payload: { type: "redact_notice", count: 1, byKind: { PHONE_KR: 1 }, chatGroupId: "main" },
          },
        ]);
    } finally {
      restoreRedactor();
    }
  });

  it("keeps edit-resend and retry history when staged-header redaction fails closed", async () => {
    const dlp = await import("../../../audit/dlp-filter.js");
    const redactForLLM = vi.mocked(dlp.redactForLLM);
    redactForLLM.mockImplementation((text: string) => {
      const phoneHits = text.match(/010-1234-5678/g)?.length ?? 0;
      const counts: Record<string, number> = phoneHits > 0 ? { PHONE_KR: phoneHits } : {};
      return {
        redacted: text.replaceAll("010-1234-5678", "[REDACTED:PHONE]"),
        totalCount: phoneHits,
        counts,
      };
    });
    const stagedInput = '<app-message source="app:010-1234-5678">\\nstaged body\\n</app-message>';
    const original = [
      { role: "user", content: "existing user text", meta: { messageId: "row-existing-user" } },
      { role: "assistant", content: "existing assistant text", meta: { messageId: "row-existing-assistant" } },
    ];

    try {
      const editLoop = makeConversationLoop("3955cc67-b1d0-4ed9-8960-b8f6ae2ded0c", [...original]);
      const editDeps = await setupHandlers(editLoop);
      editDeps.settingsService.get.mockImplementation((key?: string) => {
        if (key === "llm") return fakeLlmSettings();
        if (key === "privacy") return { piiRedactEnabled: true };
        return {};
      });

      await expect(invokeRegisteredHandler(handlers, "ave:chat:edit-resend", "row-existing-user", stagedInput, "main", KEYBOARD_GESTURE))
        .rejects.toThrow("missing-app-envelope");
      expect(editLoop.runTurn).not.toHaveBeenCalled();
      expect(editLoop.getHistory().truncate).not.toHaveBeenCalled();
      expect(editLoop.getHistory().restore).not.toHaveBeenCalled();
      expect(editLoop.getHistory().getMessages()).toEqual(original);

      const retryLoop = makeConversationLoop("e325b22e-ab7b-4cd5-8835-a98b63689506", [
        { role: "user", content: stagedInput, meta: { messageId: "staged" } },
        { role: "assistant", content: "existing assistant text" },
      ]);
      const retryOriginal = [...retryLoop.getHistory().getMessages()];
      const retryDeps = await setupHandlers(retryLoop);
      retryDeps.settingsService.get.mockImplementation((key?: string) => {
        if (key === "llm") return fakeLlmSettings();
        if (key === "privacy") return { piiRedactEnabled: true };
        return {};
      });

      await expect(invokeRegisteredHandler(handlers, "ave:chat:retry-effort", { enableThinking: true }, "main", KEYBOARD_GESTURE))
        .rejects.toThrow("missing-app-envelope");
      expect(retryLoop.runTurn).not.toHaveBeenCalled();
      expect(retryLoop.getHistory().truncate).not.toHaveBeenCalled();
      expect(retryLoop.getHistory().restore).not.toHaveBeenCalled();
      expect(retryLoop.getHistory().getMessages()).toEqual(retryOriginal);
    } finally {
      redactForLLM.mockImplementation((text: string) => ({
        redacted: text,
        totalCount: 0,
        counts: {},
      }));
    }
  });

  it.each([
    [32_000, undefined, 16_000],
    [32_000, 20_000, 16_000],
    [32_000, 14_000, 14_000],
    [16_000, undefined, 8_000],
    [16_000, 32_000, 8_000],
    [64_000, undefined, 32_000],
    [32_001, undefined, 32_000],
    [32_000, "32000", 8_000],
  ])("bounds request-scoped retry thinking with output %i and input %s without changing settings", async (outputTokenLimit, thinkingBudgetTokens, expected) => {
    const loop = makeConversationLoop("f54c7bda-1854-4991-8708-8d60d079368a", [
      { role: "user", content: "retry text", meta: { messageId: "retry-input" } }, { role: "assistant", content: "old answer" },
    ]);
    loop.runTurn.mockResolvedValue({ text: "ok", toolCalls: [], stopReason: "end_turn" });
    const deps = await setupHandlers(loop);
    const llm = fakeLlmSettings({ outputTokenLimit });
    llm.vendors.openai.thinkingBudgetTokens = Math.min(14_000, Math.floor(outputTokenLimit / 2));
    const originalGet = deps.settingsService.get.getMockImplementation();
    deps.settingsService.get.mockImplementation((key?: string) => key === "llm" ? llm : originalGet(key));
    deps.settingsService.patch.mockImplementation(async (patch: { llm: { vendors: { openai: object } } }) => {
      Object.assign(llm.vendors.openai, patch.llm.vendors.openai);
    });
    await invokeRegisteredHandler(handlers, "ave:chat:retry-effort", { enableThinking: true, thinkingBudgetTokens }, "main", KEYBOARD_GESTURE);
    expect(deps.settingsService.patch).not.toHaveBeenCalled();
    expect(loop.runTurn.mock.calls[0]?.[3]).toMatchObject({ thinkingOverride: { enableThinking: true, thinkingBudgetTokens: expected } });
    expect(loop.runTurn).toHaveBeenCalledOnce();
  });


  it("preserves model, endpoint and thinking edits made while an effort retry runs", async () => {
    const loop = makeConversationLoop("f54c7bda-1854-4991-8708-8d60d079368a", [
      { role: "user", content: "retry text", meta: { messageId: "retry-input" } }, { role: "assistant", content: "old answer" },
    ]);
    const deps = await setupHandlers(loop);
    const llm = fakeLlmSettings({ outputTokenLimit: 32_000 });
    const originalGet = deps.settingsService.get.getMockImplementation();
    deps.settingsService.get.mockImplementation((key?: string) => key === "llm" ? llm : originalGet(key));
    deps.settingsService.patch.mockImplementation(async (patch: { llm: { vendors: { openai: object } } }) => { Object.assign(llm.vendors.openai, patch.llm.vendors.openai); });
    loop.runTurn.mockImplementation(async () => {
      llm.vendors.openai.model = "new-model";
      llm.vendors.openai.baseUrl = "https://new.example/v1";
      llm.vendors.openai.thinkingBudgetTokens = 2_000;
      return { text: "ok", toolCalls: [], stopReason: "end_turn" };
    });
    await invokeRegisteredHandler(handlers, "ave:chat:retry-effort", { enableThinking: true, thinkingBudgetTokens: 16_000 }, "main", KEYBOARD_GESTURE);
    expect(llm.vendors.openai).toMatchObject({ model: "new-model", baseUrl: "https://new.example/v1", thinkingBudgetTokens: 2_000 });
    expect(deps.settingsService.patch).not.toHaveBeenCalled();
  });

  it("preserves an intentional save equal to the retry reasoning controls", async () => {
    const loop = makeConversationLoop("f54c7bda-1854-4991-8708-8d60d079368a", [
      { role: "user", content: "retry text", meta: { messageId: "retry-input" } }, { role: "assistant", content: "old answer" },
    ]);
    const deps = await setupHandlers(loop);
    const llm = fakeLlmSettings({ outputTokenLimit: 32_000 });
    llm.vendors.openai.enableThinking = false;
    llm.vendors.openai.thinkingBudgetTokens = 2_000;
    const originalGet = deps.settingsService.get.getMockImplementation();
    deps.settingsService.get.mockImplementation((key?: string) => key === "llm" ? llm : originalGet(key));
    deps.settingsService.patch.mockImplementation(async (patch: { llm: { vendors: { openai: object } } }) => { Object.assign(llm.vendors.openai, patch.llm.vendors.openai); });
    loop.runTurn.mockImplementation(async () => {
      await deps.settingsService.patch({ llm: { vendors: { openai: { enableThinking: true, thinkingBudgetTokens: 16_000 } } } });
      return { text: "ok", toolCalls: [], stopReason: "end_turn" };
    });
    await invokeRegisteredHandler(handlers, "ave:chat:retry-effort", { enableThinking: true, thinkingBudgetTokens: 16_000 }, "main", KEYBOARD_GESTURE);
    expect(llm.vendors.openai).toMatchObject({ enableThinking: true, thinkingBudgetTokens: 16_000 });
    expect(deps.settingsService.patch).toHaveBeenCalledOnce();
    expect(loop.runTurn.mock.calls[0]?.[3]).toMatchObject({ thinkingOverride: { enableThinking: true, thinkingBudgetTokens: 16_000 } });
  });

  it("resolves stored persona prompt id when retrying with effort settings", async () => {
    const loop = makeConversationLoop("f54c7bda-1854-4991-8708-8d60d079368a", [
      {
        role: "user",
        content: [
          { type: "text", text: "retry text" },
          { type: "image", image: "data:image/png;base64,abc", mimeType: "image/png" },
        ],
        meta: {
          messageId: "retry-input",
          activePersonaPrompt: {
            id: "reviewer",
            name: "Reviewer",
          },
        },
      },
      { role: "assistant", content: "old answer" },
    ]);
    loop.runTurn.mockResolvedValue({ text: "ok", toolCalls: [], stopReason: "end_turn" });
    const personaPromptStore = {
      get: vi.fn(async () => ({
        id: "reviewer",
        name: "Reviewer",
        systemPromptAdd: "Current file prompt.",
      })),
    };
    await setupHandlers(loop, { personaPromptStore });

    await invokeRegisteredHandler(handlers, "ave:chat:retry-effort", { enableThinking: true, thinkingBudgetTokens: 12345 }, "main", KEYBOARD_GESTURE);

    expect(loop.runTurn).toHaveBeenCalledWith(
      "retry text",
      expect.any(Object),
      expect.any(AbortSignal),
      expect.objectContaining({
        inputOrigin: "user-keyboard",
        rolePrompt: {
          id: "reviewer",
          name: "Reviewer",
          systemPromptAdd: "Current file prompt.",
        },
        attachments: [
          { type: "image", image: "data:image/png;base64,abc", mimeType: "image/png" },
        ],
      }),
    );
  });
});

describe("sub-agent parent mailbox on manual turns", () => {
  it("joins durable child messages into the user's next parent turn and acknowledges them", async () => {
    const loop = makeConversationLoop("a1bdc27a-c758-4a74-8955-5e9188412366", []);
    loop.runTurn.mockImplementation(admittedTurn({
      text: "parent response",
      toolCalls: [],
      route: "default",
      stopReason: "end_turn",
    }));
    const acknowledgeParentMailbox = vi.fn(async () => 1);
    const runner = {
      peekParentMailbox: vi.fn(async () => [{
        id: "message-1",
        formattedText: "[Sub-Agent: Researcher]\nfinished",
        approvalLabel: "[Sub-Agent: Researcher]",
      }]),
      acknowledgeParentMailbox,
    };
    await setupHandlers(loop, { getSubAgentRunner: () => runner });

    await invokeRegisteredHandler(handlers, "ave:chat:send", {
      input: "What changed?",
      inputOrigin: "user-keyboard",
      userActivation: true,
    }, "main");

    expect(loop.runTurn).toHaveBeenCalledWith(
      "What changed?",
      expect.any(Object),
      expect.any(AbortSignal),
      expect.objectContaining({
        inputOrigin: "user-keyboard",
        initialGuidance: expect.stringMatching(/\[Sub-Agent: Researcher\]\nfinished$/),
        approvalReasonPrefix: "[Sub-Agent: Researcher]",
        subAgentReport: {},
      }),
    );
    expect(acknowledgeParentMailbox).toHaveBeenCalledWith("a1bdc27a-c758-4a74-8955-5e9188412366", ["message-1"]);
  });

  it("acknowledges a consumed mailbox before post-turn bookkeeping fails", async () => {
    const loop = makeConversationLoop("a1bdc27a-c758-4a74-8955-5e9188412366", [
      { role: "user", content: "existing parent input" },
    ]);
    loop.getSessionProjectIsDefault.mockReturnValue(true);
    loop.runTurn.mockImplementation(admittedTurn({
      text: "parent response",
      toolCalls: [],
      route: "default",
      stopReason: "end_turn",
    }));
    const acknowledgeParentMailbox = vi.fn(async () => 1);
    const runner = {
      peekParentMailbox: vi.fn(async () => [{
        id: "message-bookkeeping-failure",
        formattedText: "[Sub-Agent: Researcher]\nfinished",
        approvalLabel: "[Sub-Agent: Researcher]",
      }]),
      acknowledgeParentMailbox,
    };
    const deps = await setupHandlers(loop, { getSubAgentRunner: () => runner });
    deps.memoryManager.sessions.markMainActiveResume.mockRejectedValueOnce(
      new Error("main-active-bookkeeping-failed"),
    );

    await expect(invokeRegisteredHandler(handlers, "ave:chat:send", {
      input: "Consume child result",
      inputOrigin: "user-keyboard",
      userActivation: true,
    }, "main") as Promise<unknown>).resolves.toMatchObject({ text: "parent response" });
    expect(loop.runTurn).toHaveBeenCalledTimes(1);

    expect(acknowledgeParentMailbox).toHaveBeenCalledTimes(1);
    expect(acknowledgeParentMailbox).toHaveBeenCalledWith(
      "a1bdc27a-c758-4a74-8955-5e9188412366",
      ["message-bookkeeping-failure"],
    );
    expect(deps.memoryManager.sessions.markMainActiveResume).toHaveBeenCalledWith("a1bdc27a-c758-4a74-8955-5e9188412366");
    expect(acknowledgeParentMailbox.mock.invocationCallOrder[0])
      .toBeLessThan(deps.memoryManager.sessions.markMainActiveResume.mock.invocationCallOrder[0]!);
  });
  it("holds the turn lease from mailbox peek through ACK and blocks session mutation", async () => {
    const loop = makeConversationLoop("a1bdc27a-c758-4a74-8955-5e9188412366", []);
    loop.runTurn.mockImplementation(admittedTurn({
      text: "parent response",
      toolCalls: [],
      route: "default",
      stopReason: "end_turn",
    }));
    const peekGate = new SessionMutationGate<Array<{ id: string; formattedText: string; approvalLabel: string }>>();
    const peekEntered = new SessionMutationGate<void>();
    const ackGate = new SessionMutationGate<number>();
    const ackEntered = new SessionMutationGate<void>();
    let reentrantNew: Promise<unknown> | undefined;
    const runner = {
      peekParentMailbox: vi.fn(() => {
        reentrantNew = invokeRegisteredHandler(handlers, "ave:chat:new", undefined, "main") as Promise<unknown>;
        peekEntered.resolve(undefined);
        return peekGate.promise;
      }),
      acknowledgeParentMailbox: vi.fn(() => {
        ackEntered.resolve(undefined);
        return ackGate.promise;
      }),
    };
    const deps = await setupHandlers(loop, { getSubAgentRunner: () => runner });

    const sendPromise = invokeRegisteredHandler(handlers, "ave:chat:send", {
      input: "Consume child result",
      inputOrigin: "user-keyboard",
      userActivation: true,
    }, "main") as Promise<unknown>;

    await peekEntered.promise;
    await expect(reentrantNew).resolves.toEqual({ ok: false, error: "streaming-active" });
    await expect(invokeRegisteredHandler(handlers, "ave:chat:session-resume", "a1bdc27a-c758-4a74-8955-5e9188412366", "main")).resolves.toEqual(
      expect.objectContaining({ ok: false, error: "streaming-active" }),
    );
    await expect(invokeRegisteredHandler(handlers, "ave:chat:fork", undefined, "main")).resolves.toEqual({
      ok: false,
      sessionId: null,
      error: "streaming-active",
    });
    expect(loop.newConversation).not.toHaveBeenCalled();
    expect(loop.resetAndResume).not.toHaveBeenCalled();
    expect(deps.memoryManager.sessions.saveSession).not.toHaveBeenCalled();

    peekGate.resolve([{
      id: "message-lease",
      formattedText: "[Sub-Agent: Researcher]\nfinished",
      approvalLabel: "[Sub-Agent: Researcher]",
    }]);
    await ackEntered.promise;

    // Hold the lease through durable ACK removal, even after the model turn returns.
    await expect(invokeRegisteredHandler(handlers, "ave:chat:new", undefined, "main")).resolves.toEqual({
      ok: false,
      error: "streaming-active",
    });
    expect(loop.newConversation).not.toHaveBeenCalled();

    ackGate.resolve(1);
    await sendPromise;
    expect(runner.acknowledgeParentMailbox).toHaveBeenCalledWith(
      "a1bdc27a-c758-4a74-8955-5e9188412366",
      ["message-lease"],
    );
  });
});

describe("sub-agent autonomous parent wake", () => {
  it("starts a current idle parent turn through agent-message provenance and acknowledges after completion", async () => {
    const loop = makeConversationLoop("a1bdc27a-c758-4a74-8955-5e9188412366", []);
    (loop as typeof loop & { hasActiveTurn: ReturnType<typeof vi.fn> }).hasActiveTurn = vi.fn(() => false);
    loop.runTurn.mockResolvedValue({
      text: "parent response",
      toolCalls: [],
      route: "default",
      stopReason: "end_turn",
    });
    let wakeHandler: ((parentSessionId: string) => Promise<void>) | undefined;
    const acknowledgeParentMailbox = vi.fn(async () => 1);
    const runner = {
      setParentWakeHandler: vi.fn((handler: (parentSessionId: string) => Promise<void>) => {
        wakeHandler = handler;
      }),
      peekParentMailbox: vi.fn(async () => [{
        id: "message-1",
        formattedText: "[Sub-Agent: Researcher]\nfinished",
        approvalLabel: "[Sub-Agent: Researcher]",
      }]),
      acknowledgeParentMailbox,
    };
    await setupHandlers(loop, { getSubAgentRunner: () => runner });

    expect(wakeHandler).toBeTypeOf("function");
    await wakeHandler!("a1bdc27a-c758-4a74-8955-5e9188412366");

    expect(loop.runTurn).toHaveBeenCalledWith(
      expect.stringMatching(/\[Sub-Agent: Researcher\]\nfinished$/),
      expect.any(Object),
      expect.any(AbortSignal),
      expect.objectContaining({
        inputOrigin: "agent-message",
        approvalReasonPrefix: "[Sub-Agent: Researcher]",
        subAgentReport: {},
      }),
    );
    expect(loop.runTurn.mock.calls[0]?.[3]).not.toHaveProperty("initialGuidance");
    expect(acknowledgeParentMailbox).toHaveBeenCalledWith("a1bdc27a-c758-4a74-8955-5e9188412366", ["message-1"]);
  });

  it("acknowledges an autonomous mailbox before post-turn bookkeeping fails", async () => {
    const loop = makeConversationLoop("a1bdc27a-c758-4a74-8955-5e9188412366", [
      { role: "user", content: "existing parent input" },
    ]);
    loop.getSessionProjectIsDefault.mockReturnValue(true);
    (loop as typeof loop & { hasActiveTurn: ReturnType<typeof vi.fn> }).hasActiveTurn =
      vi.fn(() => false);
    loop.runTurn.mockResolvedValue({
      text: "parent response",
      toolCalls: [],
      route: "default",
      stopReason: "end_turn",
    });
    let wakeHandler: ((parentSessionId: string) => Promise<void>) | undefined;
    const acknowledgeParentMailbox = vi.fn(async () => 1);
    const runner = {
      setParentWakeHandler: vi.fn((handler: typeof wakeHandler) => {
        wakeHandler = handler;
      }),
      peekParentMailbox: vi.fn(async () => [{
        id: "message-wake-bookkeeping-failure",
        formattedText: "[Sub-Agent: Researcher]\nfinished",
        approvalLabel: "[Sub-Agent: Researcher]",
      }]),
      acknowledgeParentMailbox,
    };
    const deps = await setupHandlers(loop, { getSubAgentRunner: () => runner });
    deps.memoryManager.sessions.markMainActiveResume.mockRejectedValueOnce(
      new Error("wake-bookkeeping-failed"),
    );

    await expect(wakeHandler!("a1bdc27a-c758-4a74-8955-5e9188412366")).resolves.toBeUndefined();
    expect(loop.runTurn).toHaveBeenCalledTimes(1);

    expect(acknowledgeParentMailbox).toHaveBeenCalledTimes(1);
    expect(acknowledgeParentMailbox).toHaveBeenCalledWith(
      "a1bdc27a-c758-4a74-8955-5e9188412366",
      ["message-wake-bookkeeping-failure"],
    );
    expect(deps.memoryManager.sessions.markMainActiveResume).toHaveBeenCalledWith("a1bdc27a-c758-4a74-8955-5e9188412366");
    expect(acknowledgeParentMailbox.mock.invocationCallOrder[0])
      .toBeLessThan(deps.memoryManager.sessions.markMainActiveResume.mock.invocationCallOrder[0]!);
  });

  it("withholds autonomous wake completion until post-turn bookkeeping settles", async () => {
    const loop = makeConversationLoop("a1bdc27a-c758-4a74-8955-5e9188412366", [
      { role: "user", content: "existing parent input" },
    ]);
    loop.getSessionProjectIsDefault.mockReturnValue(true);
    (loop as typeof loop & { hasActiveTurn: ReturnType<typeof vi.fn> }).hasActiveTurn =
      vi.fn(() => false);
    loop.runTurn.mockResolvedValue({
      text: "parent response",
      toolCalls: [],
      route: "default",
      stopReason: "end_turn",
    });
    let wakeHandler: ((parentSessionId: string) => Promise<void>) | undefined;
    const bookkeepingEntered = new SessionMutationGate<void>();
    const bookkeeping = new SessionMutationGate<void>();
    const sent: Array<{ channel: string; payload: unknown }> = [];
    const runner = {
      setParentWakeHandler: vi.fn((handler: typeof wakeHandler) => {
        wakeHandler = handler;
      }),
      peekParentMailbox: vi.fn(async () => [{
        id: "message-wake-bookkeeping",
        formattedText: "[Sub-Agent: Researcher]\nfinished",
        approvalLabel: "[Sub-Agent: Researcher]",
      }]),
      acknowledgeParentMailbox: vi.fn(async () => 1),
    };
    const deps = await setupHandlers(loop, {
      getSubAgentRunner: () => runner,
      getMainWindow: () => ({
        webContents: {
          send: (channel: string, payload: unknown) => sent.push({ channel, payload }),
        },
      }),
    });
    deps.memoryManager.sessions.markMainActiveResume.mockImplementationOnce(async () => {
      bookkeepingEntered.resolve(undefined);
      await bookkeeping.promise;
    });
    if (!wakeHandler) throw new Error("parent wake handler was not registered");

    const wakePromise = wakeHandler("a1bdc27a-c758-4a74-8955-5e9188412366");
    await bookkeepingEntered.promise;
    expect(sent.filter(({ payload }) => (payload as { type?: string }).type === "done")).toHaveLength(0);

    bookkeeping.resolve(undefined);
    await wakePromise;
    expect(sent.filter(({ payload }) => (payload as { type?: string }).type === "done")).toHaveLength(1);
  });

  it("single-flights autonomous wake before mailbox peek starts", async () => {
    const loop = makeConversationLoop("a1bdc27a-c758-4a74-8955-5e9188412366", []);
    (loop as any).hasActiveTurn = vi.fn(() => false);
    let finishTurn!: (result: any) => void;
    loop.runTurn.mockReturnValue(new Promise((resolve) => { finishTurn = resolve; }));
    let wakeHandler: ((parentSessionId: string) => Promise<void>) | undefined;
    const peekGate = new SessionMutationGate<Array<{ id: string; formattedText: string; approvalLabel: string }>>();
    const peekEntered = new SessionMutationGate<void>();
    const acknowledgeParentMailbox = vi.fn(async () => 1);
    const runner = {
      setParentWakeHandler: vi.fn((handler: typeof wakeHandler) => { wakeHandler = handler; }),
      peekParentMailbox: vi.fn(() => {
        peekEntered.resolve(undefined);
        return peekGate.promise;
      }),
      acknowledgeParentMailbox,
    };
    await setupHandlers(loop, { getSubAgentRunner: () => runner });

    const wakePromise = wakeHandler!("a1bdc27a-c758-4a74-8955-5e9188412366");

    // Publish the lease synchronously before deferred mailbox I/O.
    await expect(invokeRegisteredHandler(handlers, "ave:chat:send", {
      input: "concurrent user message",
      inputOrigin: "user-keyboard",
      userActivation: true,
    }, "main")).resolves.toEqual({ error: "streaming-active" });
    await expect(invokeRegisteredHandler(handlers, "ave:chat:new", undefined, "main")).resolves.toEqual({
      ok: false,
      error: "streaming-active",
    });

    await peekEntered.promise;
    expect(loop.runTurn).not.toHaveBeenCalled();
    peekGate.resolve([{
      id: "message-1",
      formattedText: "[Sub-Agent: Researcher]\nfinished",
      approvalLabel: "[Sub-Agent: Researcher]",
    }]);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(loop.runTurn).toHaveBeenCalledTimes(1);

    finishTurn({ text: "done", toolCalls: [], route: "default", stopReason: "end_turn" });
    await wakePromise;
    expect(acknowledgeParentMailbox).toHaveBeenCalledTimes(1);
  });
  it("does not start or acknowledge when the requested parent is not current", async () => {
    const loop = makeConversationLoop("7d997d58-4f1b-4e93-86f3-81937b915655", []);
    (loop as typeof loop & { hasActiveTurn: ReturnType<typeof vi.fn> }).hasActiveTurn = vi.fn(() => false);
    const acknowledgeParentMailbox = vi.fn(async () => 0);
    let wakeHandler: ((parentSessionId: string) => Promise<void>) | undefined;
    const runner = {
      setParentWakeHandler: vi.fn((handler: (parentSessionId: string) => Promise<void>) => {
        wakeHandler = handler;
      }),
      peekParentMailbox: vi.fn(async () => []),
      acknowledgeParentMailbox,
    };
    await setupHandlers(loop, { getSubAgentRunner: () => runner });

    await wakeHandler!("bebd469f-b3d4-42a8-8340-f0a27e66162b");

    expect(loop.runTurn).not.toHaveBeenCalled();
    expect(runner.peekParentMailbox).not.toHaveBeenCalled();
    expect(acknowledgeParentMailbox).not.toHaveBeenCalled();
  });
  it("waits for the current stream lease once, then wakes a late mailbox delivery", async () => {
    const loop = makeConversationLoop("a1bdc27a-c758-4a74-8955-5e9188412366", []);
    (loop as any).hasActiveTurn = vi.fn(() => false);
    const manualTurn = new SessionMutationGate<any>();
    const manualEntered = new SessionMutationGate<void>();
    loop.runTurn
      .mockImplementationOnce((_input, callbacks) => {
        callbacks.onInputAdmitted?.();
        manualEntered.resolve(undefined);
        return manualTurn.promise;
      })
      .mockResolvedValue({
        text: "wake response",
        toolCalls: [],
        route: "default",
        stopReason: "end_turn",
      });

    let wakeHandler: ((parentSessionId: string) => Promise<void>) | undefined;
    const acknowledgeParentMailbox = vi.fn(async () => 1);
    const runner = {
      setParentWakeHandler: vi.fn((handler: typeof wakeHandler) => { wakeHandler = handler; }),
      peekParentMailbox: vi.fn()
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{
          id: "message-late",
          formattedText: "[Sub-Agent: Researcher]\nlate result",
          approvalLabel: "[Sub-Agent: Researcher]",
        }]),
      acknowledgeParentMailbox,
    };
    await setupHandlers(loop, { getSubAgentRunner: () => runner });

    const sendPromise = invokeRegisteredHandler(handlers, "ave:chat:send", {
      input: "manual parent turn",
      inputOrigin: "user-keyboard",
      userActivation: true,
    }, "main") as Promise<unknown>;
    await manualEntered.promise;

    const wakePromise = wakeHandler!("a1bdc27a-c758-4a74-8955-5e9188412366");
    await Promise.resolve();
    expect(runner.peekParentMailbox).toHaveBeenCalledTimes(1);
    expect(loop.runTurn).toHaveBeenCalledTimes(1);

    manualTurn.resolve({
      text: "manual response",
      toolCalls: [],
      route: "default",
      stopReason: "end_turn",
    });
    await sendPromise;
    await wakePromise;

    expect(runner.peekParentMailbox).toHaveBeenCalledTimes(2);
    expect(loop.runTurn).toHaveBeenCalledTimes(2);
    expect(loop.runTurn.mock.calls[1]?.[3]).toEqual(
      expect.objectContaining({ inputOrigin: "agent-message" }),
    );
    expect(acknowledgeParentMailbox).toHaveBeenCalledTimes(1);
    expect(acknowledgeParentMailbox).toHaveBeenCalledWith(
      "a1bdc27a-c758-4a74-8955-5e9188412366",
      ["message-late"],
    );
  });

  it("waits for one same-session mutation lease and then wakes exactly once", async () => {
    const loop = makeConversationLoop("a1bdc27a-c758-4a74-8955-5e9188412366", []);
    (loop as any).hasActiveTurn = vi.fn(() => false);
    loop.runTurn.mockResolvedValue({
      text: "wake response",
      toolCalls: [],
      route: "default",
      stopReason: "end_turn",
    });
    let wakeHandler: ((parentSessionId: string) => Promise<void>) | undefined;
    const runner = {
      setParentWakeHandler: vi.fn((handler: typeof wakeHandler) => { wakeHandler = handler; }),
      peekParentMailbox: vi.fn(async () => [{
        id: "message-after-mutation",
        formattedText: "[Sub-Agent: Researcher]\nfinished",
        approvalLabel: "[Sub-Agent: Researcher]",
      }]),
      acknowledgeParentMailbox: vi.fn(async () => 1),
    };
    const deps = await setupHandlers(loop, { getSubAgentRunner: () => runner });
    const mutationGate = new SessionMutationGate<void>();
    const mutationEntered = new SessionMutationGate<void>();
    deps.memoryManager.sessions.markMainActiveFresh.mockImplementation(() => {
      mutationEntered.resolve(undefined);
      return mutationGate.promise;
    });

    const mutationPromise = invokeRegisteredHandler(handlers, "ave:chat:new", undefined, "main") as Promise<unknown>;
    await mutationEntered.promise;
    const wakePromise = wakeHandler!("a1bdc27a-c758-4a74-8955-5e9188412366");
    await Promise.resolve();
    expect(runner.peekParentMailbox).not.toHaveBeenCalled();

    mutationGate.resolve(undefined);
    await mutationPromise;
    await wakePromise;

    expect(runner.peekParentMailbox).toHaveBeenCalledTimes(1);
    expect(loop.runTurn).toHaveBeenCalledTimes(1);
    expect(runner.acknowledgeParentMailbox).toHaveBeenCalledTimes(1);
  });

  it("does not wake after the captured mutation switches sessions", async () => {
    const loop = makeConversationLoop("a1bdc27a-c758-4a74-8955-5e9188412366", []);
    (loop as any).hasActiveTurn = vi.fn(() => false);
    loop.newConversation.mockImplementation(() => {
      loop.getSessionId.mockReturnValue("5f711b23-ee4f-4cbb-88e0-53b872bbda82");
    });
    let wakeHandler: ((parentSessionId: string) => Promise<void>) | undefined;
    const runner = {
      setParentWakeHandler: vi.fn((handler: typeof wakeHandler) => { wakeHandler = handler; }),
      peekParentMailbox: vi.fn(async () => [{
        id: "message-stays-durable",
        formattedText: "[Sub-Agent: Researcher]\nfinished",
        approvalLabel: "[Sub-Agent: Researcher]",
      }]),
      acknowledgeParentMailbox: vi.fn(async () => 1),
    };
    const deps = await setupHandlers(loop, { getSubAgentRunner: () => runner });
    const mutationGate = new SessionMutationGate<void>();
    const mutationEntered = new SessionMutationGate<void>();
    deps.memoryManager.sessions.markMainActiveFresh.mockImplementation(() => {
      mutationEntered.resolve(undefined);
      return mutationGate.promise;
    });

    const mutationPromise = invokeRegisteredHandler(handlers, "ave:chat:new", undefined, "main") as Promise<unknown>;
    await mutationEntered.promise;
    const wakePromise = wakeHandler!("a1bdc27a-c758-4a74-8955-5e9188412366");
    mutationGate.resolve(undefined);
    await mutationPromise;
    await wakePromise;
    await Promise.resolve();

    expect(runner.peekParentMailbox).not.toHaveBeenCalled();
    expect(loop.runTurn).not.toHaveBeenCalled();
    expect(runner.acknowledgeParentMailbox).not.toHaveBeenCalled();
  });

});

// Replay folds resource fences into turn text; preserve provenance and the user's original display text.
describe("ave:chat:continue-last-user — a resource turn's row", () => {
  const SESSION_ID = "7d9d1608-67c6-43cf-8379-e8bd1a188e3e";
  const FENCE = [
    `${MCP_RESOURCE_FENCE_OPEN} server="hr-mcp" uri="file:///policy.md">`,
    "SERVER BODY THE USER DID NOT WRITE",
    "</mcp-resource>",
  ].join("\n");

  function resourceTurn(meta?: Record<string, unknown>) {
    return {
      role: "user",
      content: [
        { type: "text", text: "summarize [Resource #1]" },
        { type: "text", text: FENCE },
      ],
      meta: { ...meta, messageId: "resource" },
    };
  }

  it("carries the prior row's displayText into the replayed turn", async () => {
    const loop = makeConversationLoop(SESSION_ID, [
      { role: "assistant", content: "earlier" },
      resourceTurn({ displayText: "summarize [Resource #1]" }),
    ]);
    await setupHandlers(loop);
    // Install the mock after setup clears mocks.
    loop.runTurn.mockResolvedValue({ text: "ok", toolCalls: [], stopReason: "end_turn" });

    const seeded = loop.getHistory().getMessages();
    expect((seeded[seeded.length - 1] as { meta?: { displayText?: string } }).meta?.displayText)
      .toBe("summarize [Resource #1]");

    await invokeRegisteredHandler(handlers, "ave:chat:continue-last-user", { sessionId: SESSION_ID, intent: KEYBOARD_GESTURE }, "main");

    expect(loop.runTurn).toHaveBeenCalledTimes(1);
    const options = loop.runTurn.mock.calls[0][3] as { displayText?: string };
    // Reload must render the user's original row text, excluding folded resource fences.
    expect(options.displayText).toBe("summarize [Resource #1]");
    expect(options.displayText).not.toContain("SERVER BODY");
    expect(loop.runTurn.mock.calls[0][0]).toContain(MCP_RESOURCE_FENCE_OPEN);
  });

  it("forwards no displayText when the prior row had none", async () => {
    const loop = makeConversationLoop(SESSION_ID, [
      { role: "assistant", content: "earlier" },
      { role: "user", content: "an ordinary question", meta: { messageId: "ordinary" } },
    ]);
    await setupHandlers(loop);
    loop.runTurn.mockResolvedValue({ text: "ok", toolCalls: [], stopReason: "end_turn" });

    await invokeRegisteredHandler(handlers, "ave:chat:continue-last-user", { sessionId: SESSION_ID, intent: KEYBOARD_GESTURE }, "main");

    expect(loop.runTurn).toHaveBeenCalledTimes(1);
    const options = loop.runTurn.mock.calls[0][3] as Record<string, unknown>;
    expect(options).not.toHaveProperty("displayText");
  });
});

describe("keyboard attestation at chat IPC", () => {
  const SESSION = "5d2f0c8e-7a41-4b6e-9c3d-1e8f2a6b4c90";
  const REFUSAL = { ok: false, error: "input-attestation-refused" };
  const history = [
    { role: "user", content: "original", meta: { messageId: "question", activePersonaPrompt: { id: "reviewer" } } },
    { role: "assistant", content: "answer", meta: { messageId: "answer" } },
  ];
  const prompt = { id: "reviewer", name: "Reviewer", systemPromptAdd: "Review." };

  it.each(["edit", "retry"])("runs %s after window loss during persona preparation", async action => {
    const loop = makeConversationLoop(SESSION, [...history]);
    const entered = deferred<void>();
    const persona = deferred<typeof prompt>();
    const contents = new EventEmitter();
    await setupHandlers(loop, {
      getMainWindow: () => ({ webContents: contents }),
      personaPromptStore: { get: () => { entered.resolve(); return persona.promise; } },
    });
    loop.runTurn.mockImplementation(acceptReplay);
    const pending = action === "edit"
      ? invokeRegisteredHandler<Promise<unknown>>(handlers, CHANNELS.chat.editResend, "question", "replacement", "main", KEYBOARD_GESTURE)
      : invokeRegisteredHandler<Promise<unknown>>(handlers, CHANNELS.chat.retryEffort, {}, "main", KEYBOARD_GESTURE);
    await entered.promise;
    contents.emit("destroyed");
    persona.resolve(prompt);
    await expect(pending).resolves.toMatchObject({ ok: true });
    expect(loop.getHistory().truncate).toHaveBeenCalledOnce();
    expect(loop.runTurn).toHaveBeenCalledOnce();
  });

  it.each(["/new", "/load"])(
    "shows only the replacement session after %s", async scenario => {
      const runtime = createConversationSurfaceRuntime();
      const target = "7cf4f2ec-8510-49ec-b983-7086352ef400";
      const sessions = {
        listSessions: () => [{ id: target, modifiedAt: new Date() }],
        loadSession: () => [{ role: "user", content: "incoming" }],
        readSessionMetadataStrict: () => storedMetadata(null),
        saveSession: vi.fn(async () => {}),
      };
      const real = new ConversationLoop(makeBasicConversationLoopDeps({
        memoryManager: { sessions },
      }));
      real.initializeConversation("main");
      await real.whenProviderReady();
      Object.assign(real, { provider: new ScriptedTurnProvider([]) });
      const outgoing = real.getSessionId();
      const rows = real.getHistory();
      rows.append({ role: "user", content: "prefix" });
      const question = rows.append({ role: "user", content: "question" });
      rows.append({ role: "assistant", content: "old answer" });
      const events: string[] = [];
      runtime.timeline.subscribe(({ event }) => {
        events.push("replayState" in event ? `${event.kind}/${event.replayState}` : event.kind);
      });
      await setupHandlers(makeConversationLoop(outgoing, []), {}, { conversationLoop: real, conversationSurfaceRuntime: runtime });
      const command = scenario === "/new" ? "/new" : `/load ${target}`;
      const turn = invokeRegisteredHandler(handlers, CHANNELS.chat.editResend, question.meta.messageId, command, "main", KEYBOARD_GESTURE);
      await expect(turn).resolves.toMatchObject({ ok: true });
      expect(real.getSessionId()).not.toBe(outgoing);
      expect(rows.getMessages().map(row => row.content)).toEqual(scenario === "/new" ? [] : ["incoming"]);
      expect(events).toEqual(["turn.started/pending", "turn.completed/accepted"]);
    },
  );

  it.each(["publication", "retired owner"])("orders a live history read behind its own %s", async phase => {
    const aveDir = mkdtempSync(path.join(os.tmpdir(), "chat-publication-"));
    const sessions = new SessionRepository({ aveDir });
    const lifetime = new AbortController();
    const release = deferred<void>();
    onTestFinished(async () => {
      release.resolve();
      sessions.closeSearchIndex();
      await cleanupTmpDir(aveDir);
    });
    const loop = makeConversationLoop(SESSION, [{ role: "user", content: "question", meta: { messageId: "question" } }]);
    Object.assign(loop, { getSessionProjectRoot: () => null, getSessionProjectName: () => null });
    const deps = await setupHandlers(loop);
    const barrier = vi.spyOn(sessions, "readAfterPublication");
    const title = vi.fn(() => null);
    Object.assign(deps.memoryManager.sessions, {
      turnOwnerSignal: lifetime.signal, getSessionListEntry: title,
      readAfterPublication: sessions.readAfterPublication.bind(sessions),
    });
    const write = withInProcessFileQueue(path.join(aveDir, "sessions", `${SESSION}.jsonl`), () => release.promise);
    const response = invokeRegisteredHandler(handlers, CHANNELS.chat.getHistory, "main");
    try {
      await vi.waitFor(() => expect(barrier).toHaveBeenCalledOnce());
      expect(title).not.toHaveBeenCalled();
      await expect(sessions.readAfterPublication("f2700582-e04f-4d0c-bd97-8ff3e5c13f19", () => true)).resolves.toBe(true);
      if (phase === "retired owner") lifetime.abort(new Error("writer retired"));
    } finally {
      release.resolve();
      await write;
    }
    if (phase === "retired owner") {
      await expect(response).rejects.toThrow("writer retired");
      expect(title).not.toHaveBeenCalled();
    } else {
      await expect(response).resolves.toMatchObject({ sessionId: SESSION });
      expect(title).toHaveBeenCalledOnce();
    }
  });

  it("includes the live replay in history for a window or local stream joining mid-turn", async () => {
    const runtime = createConversationSurfaceRuntime();
    const loop = makeConversationLoop(SESSION, [{ role: "user", content: "question", meta: { messageId: "question" } }]);
    Object.assign(loop, { getSessionProjectRoot: () => null, getSessionProjectName: () => null });
    const deps = await setupHandlers(loop, {}, { conversationSurfaceRuntime: runtime });
    deps.memoryManager.sessions.getSessionListEntry = () => null;
    const { handleChatGetHistory } = await import("../../handlers/chat.js");
    const read = () => invokeRegisteredHandler(handlers, CHANNELS.chat.getHistory, "main");
    const entered = deferred<void>();
    const proceed = deferred<void>();
    const finish = deferred<void>();
    const admitted = deferred<void>();
    loop.runTurn.mockImplementation(async (...args: Parameters<ConversationLoop["runTurn"]>) => {
      entered.resolve();
      await proceed.promise;
      args[3]?.replay?.accept();
      admitted.resolve();
      await finish.promise;
      return { text: "ok", toolCalls: [], route: "chat" };
    });
    const turn = invokeRegisteredHandler(handlers, CHANNELS.chat.retryEffort, {}, "main", KEYBOARD_GESTURE);
    await entered.promise;
    const pending = { replay: { streamId: expect.any(Number), state: "pending" } };
    expect.soft(await read()).toMatchObject(pending);
    expect.soft(handleChatGetHistory(deps as IpcDeps)).toMatchObject(pending);
    proceed.resolve();
    await admitted.promise;
    expect.soft(await read()).toMatchObject({ replay: { streamId: expect.any(Number), state: "accepted" } });
    finish.resolve();
    await turn;
    expect(await read()).not.toHaveProperty("replay");
  });

  const actions = ["send", "continue", "edit", "retry"] as const;
  const exits = ["offline", "wrong recipient", "window loss", "Stop", "startup failure", "project revocation"];
  it.each(["prompt refusal", "dropped guidance", "/compact", "/remember", "/remember text", "/load", "/load missing",
    "/model two words", "/permission invalid", "/goal", "/unknown"])("keeps rows and quotes through %s", async (scenario) => {
    const real = new ConversationLoop(makeBasicConversationLoopDeps());
    real.initializeConversation("main");
    await real.whenProviderReady();
    Object.assign(real, { provider: new ScriptedTurnProvider([]) });
    const sessionId = real.getSessionId();
    const history = real.getHistory();
    const question = history.append({ role: "user", content: "question" }, {
      principal: "user-keyboard", userText: { sessionId, text: "question" },
    });
    history.append({ role: "assistant", content: "previous answer" });
    const before = structuredClone(history.getMessages());
    const truncate = vi.spyOn(history, "truncate");
    const runtime = createConversationSurfaceRuntime();
    runtime.timeline.publish({ conversationId: sessionId, event: { kind: "assistant.text.delta", text: "previous answer" } });
    const events: string[] = [];
    runtime.timeline.subscribe(({ event }) => {
      events.push("replayState" in event ? String(event.replayState) : event.kind);
    });
    const loop = makeConversationLoop(sessionId, []);
    Object.assign(loop, { getHistory: () => history, runTurn: real.runTurn.bind(real) });
    await setupHandlers(loop, {}, { conversationSurfaceRuntime: runtime });
    if (scenario === "dropped guidance") {
      vi.spyOn(real, "fireUserPromptSubmit").mockImplementationOnce(async () => {
        expect(real.queueUserGuidance("go north")).toBe("queued");
        runtime.activity.abortActiveTurn();
        return { decision: "allow", reason: "" };
      });
      await invokeRegisteredHandler(handlers, CHANNELS.chat.retryEffort, {}, "main", KEYBOARD_GESTURE);
      expect(events).toEqual(["pending", "guidance.dropped", "refused"]);
    } else {
      if (scenario === "prompt refusal") {
        vi.spyOn(real, "fireUserPromptSubmit").mockResolvedValueOnce({ decision: "deny", reason: "blocked" });
      }
      const reply = await invokeRegisteredHandler(handlers, CHANNELS.chat.editResend, question.meta.messageId, scenario, "main", KEYBOARD_GESTURE) as { result: { text: string } };
      expect(reply.result.text).toBeTruthy();
      expect.soft(runtime.sharedProjection.snapshot(sessionId, { busy: false }).assistantText).toBe(reply.result.text);
      expect.soft(events).toEqual(["pending", "assistant.text.delta", "refused"]);
    }
    expect.soft(truncate).not.toHaveBeenCalled();
    expect.soft(history.getMessages()).toEqual(before);
    expect(history.getUserQuoteTexts(sessionId)).toEqual(["question"]);
  });

  it.each(actions.flatMap(action => (action === "send" ? exits : [...exits, "redaction", "crash", "Stop during prompt check", "Stop after admission"]).map(exit => ({ action, exit }))))(
    "tracks $action through $exit at the keyboard boundary", async ({ action, exit }) => {
      const aveDir = mkdtempSync(path.join(os.tmpdir(), "chat-replay-"));
      const sessions = new SessionRepository({ aveDir });
      onTestFinished(async () => {
        sessions.closeSearchIndex();
        await cleanupTmpDir(aveDir);
      });
      const real = new ConversationLoop(makeBasicConversationLoopDeps({ memoryManager: { sessions } }));
      real.initializeConversation("main");
      await real.whenProviderReady();
      const sessionId = real.getSessionId();
      Object.assign(real, { provider: new ScriptedTurnProvider([]) });
      const rows = real.getHistory();
      const command = ["window loss", "redaction", "wrong recipient", "offline"].includes(exit);
      const text = command ? (exit === "redaction" ? "/help personal" : "/help") : "original";
      if (!command) rows.append({ role: "assistant", content: "prefix" });
      const question = rows.append({ role: "user", content: text }, {
        principal: "user-keyboard", userText: { sessionId, text },
      });
      if (action !== "continue") rows.append({ role: "assistant", content: "answer" });
      const before = structuredClone(rows.getMessages());
      await sessions.saveSession(sessionId, before);
      await sessions.saveCheckpointSnapshot(sessionId, 1, before);
      await sessions.saveSessionMetadata(sessionId, { sessionKind: "main", checkpoints: [{
        id: "checkpoint", compactNum: 1, trigger: "manual", triggeredAt: new Date().toISOString(),
        ctxUsageAtTrigger: 0.4, summary: null, messageCountAtTrigger: before.length,
      }] });
      const disk = () => [`${sessionId}.jsonl`, `${sessionId}.meta.json`, path.join(".checkpoints", sessionId, "1.jsonl")]
        .map(file => readFileSync(path.join(aveDir, "sessions", file), "utf8"));
      const saved = disk();
      const truncate = vi.spyOn(rows, "truncate");
      const restore = vi.spyOn(rows, "restore");
      const contents = new EventEmitter();
      const runtime = createConversationSurfaceRuntime();
      const events: string[] = [];
      const decisions: string[] = [];
      const notices: { rows: number; quotes: string[] }[] = [];
      runtime.timeline.subscribe(({ event }) => {
        events.push(event.kind);
        if ("replayState" in event) decisions.push(String(event.replayState));
        if (event.kind === "user.message" && "replayState" in event) {
          decisions.push(event.ownerDetail.replacesMessageId ?? "");
          decisions.push(event.ownerDetail.messageId);
        }
        if (event.kind === "privacy.redacted") {
          notices.push({ rows: rows.getMessages().length, quotes: [...rows.getUserQuoteTexts(sessionId)] });
        }
      });
      const loop = makeConversationLoop(sessionId, []);
      const runTurn = vi.fn((...args: Parameters<ConversationLoop["runTurn"]>) => {
        if (exit === "window loss") contents.emit("render-process-gone");
        if (exit === "project revocation") real.revokeProjectWork();
        return real.runTurn(...args);
      });
      Object.assign(loop, { getHistory: () => rows, runTurn });
      const deps = await setupHandlers(loop, { getMainWindow: () => ({ webContents: contents }) }, { conversationSurfaceRuntime: runtime });
      deps.memoryManager.sessions = sessions;
      const persist = sessions.saveSession.bind(sessions);
      const save = vi.spyOn(sessions, "saveSession");
      const markActive = vi.spyOn(sessions, "markMainActiveResume");
      if (exit === "Stop during prompt check") {
        vi.spyOn(real, "fireUserPromptSubmit").mockImplementationOnce(async () => {
          runtime.activity.abortActiveTurn();
          return { decision: "allow", reason: "" };
        });
      }
      if (exit === "startup failure") {
        vi.spyOn(real, "providerPending", "get").mockReturnValue(true);
        vi.spyOn(real, "whenProviderReady").mockRejectedValue(new Error("startup failed"));
      }
      if (exit === "crash") {
        // Lose the process at the first replacement append, before a save or the new journal can run.
        vi.spyOn(rows, "append").mockImplementationOnce(() => { throw new Error("crash before save"); });
      }
      if (exit === "Stop after admission") {
        save.mockImplementationOnce(async (id, messages) => {
          await persist(id, messages);
          runtime.activity.abortActiveTurn();
        });
      }
      const refused = exit === "offline" || exit === "wrong recipient";
      if (refused || exit === "redaction") {
        deps.settingsService.get.mockImplementation((key: string) => key === "privacy" ? { piiRedactEnabled: true } : fakeLlmSettings());
        const { redactForLLM } = await import("../../../audit/dlp-filter.js");
        vi.mocked(redactForLLM).mockReturnValueOnce({ redacted: exit === "redaction" ? "/help" : "masked", totalCount: 1, counts: { EMAIL: 1 } });
        onTestFinished(() => { vi.mocked(redactForLLM).mockReset(); });
        if (exit === "offline") contents.emit("render-process-gone");
        else if (exit === "wrong recipient") {
          const keyboard = await import("../../../shared/keyboard-intent.js");
          const { testSurface } = await import("../../../__tests__/support/approval-surface.js");
          const other = testSurface({ isDestroyed: () => false });
          const sendProof = keyboard.sendWithKeyboardProof;
          const issuance = vi.spyOn(keyboard, "sendWithKeyboardProof").mockImplementationOnce((use, input, request) =>
            sendProof(use, input, proof => request(proof && { ...proof, surface: other })));
          onTestFinished(() => issuance.mockRestore());
        }
      }
      expect(rows.getUserQuoteTexts(sessionId)).toEqual([text]);
      const pending = action === "send"
        ? invokeRegisteredHandler(handlers, CHANNELS.chat.send, { ...KEYBOARD_GESTURE, input: text }, "main")
        : action === "continue"
          ? invokeRegisteredHandler(handlers, CHANNELS.chat.continueLastUser, { sessionId, intent: KEYBOARD_GESTURE }, "main")
          : action === "edit"
            ? invokeRegisteredHandler(handlers, CHANNELS.chat.editResend, question.meta.messageId, command ? text : "replacement", "main", KEYBOARD_GESTURE)
            : invokeRegisteredHandler(handlers, CHANNELS.chat.retryEffort, {}, "main", KEYBOARD_GESTURE);
      if (exit === "Stop") {
        while (!runtime.activity.activeTurn()) await Promise.resolve();
        runtime.activity.abortActiveTurn();
      }
      if (exit === "crash") {
        await expect(pending).rejects.toThrow("crash before save");
        expect(truncate).toHaveBeenCalledWith(1);
        expect(save).not.toHaveBeenCalled();
        const reopened = new SessionRepository({ aveDir });
        try {
          expect(reopened.loadSession(sessionId)).toEqual(before);
          expect(reopened.loadCheckpointSnapshot(sessionId, 1)).toEqual(before);
          expect(disk()).toEqual(saved);
        } finally {
          reopened.closeSearchIndex();
        }
        return;
      }
      if (refused || exit === "Stop" || exit === "Stop during prompt check" || exit === "startup failure" || exit === "project revocation") {
        if (exit === "startup failure") {
          await expect(pending).rejects.toThrow("startup failed");
        } else if (exit === "Stop" && (action === "continue" || action === "retry")) {
          await expect(pending).rejects.toThrow("turn-cancelled-before-start");
          expect(events).toEqual([]);
        } else if (refused) {
          expect(await pending).toEqual(REFUSAL);
          expect(events).toEqual([]);
        } else {
          const reply = await pending;
          const result = action === "send" ? reply : (reply as { result: unknown }).result;
          expect(result).toMatchObject({ stopReason: "interrupted", ...(exit === "project revocation" ? { projectWorkRevoked: true } : {}) });
          expect(events.at(-1)).toBe("turn.completed");
          if (exit === "project revocation" && action === "send") {
            expect(events).not.toContain("turn.started");
            expect(events).not.toContain("user.message");
          }
          if (exit === "Stop") expect(events).toEqual(["turn.completed"]);
          if (exit === "Stop" && action === "edit") expect(decisions).toEqual(["refused"]);
        }
        expect(runTurn).toHaveBeenCalledTimes(refused || exit === "Stop" ? 0 : 1);
        if (action !== "send") {
          expect(events).not.toContain("user.message");
          expect(markActive).not.toHaveBeenCalled();
        }
        expect.soft(rows.getMessages()).toEqual(before);
        expect.soft(rows.getUserQuoteTexts(sessionId)).toEqual([text]);
        expect.soft(truncate).not.toHaveBeenCalled();
        expect.soft(restore).not.toHaveBeenCalled();
        expect(save).not.toHaveBeenCalled();
        expect(disk()).toEqual(saved);
        return;
      }
      const reply = await pending;
      const result = action === "send" ? reply : (reply as { result: unknown }).result;
      expect(runTurn).toHaveBeenCalledOnce();
      if (exit === "redaction") {
        expect(notices).toEqual([{ rows: 0, quotes: [] }]);
        expect(events.splice(1, 1)).toEqual(["privacy.redacted"]);
      }
      expect(events.slice(0, 2)).toEqual(["turn.started", "user.message"]);
      expect(events.at(-1)).toBe("turn.completed");
      expect(truncate).toHaveBeenCalledTimes(action === "send" ? 0 : 1);
      if (exit === "Stop after admission") {
        expect(result).toMatchObject({ stopReason: "interrupted" });
        const replacement = action === "edit" ? "replacement" : text;
        const freshId = rows.getMessages()[1]?.meta?.messageId;
        expect(freshId).not.toBe(question.meta.messageId);
        expect(decisions).toEqual(["pending", "accepted", question.meta.messageId, freshId]);
        expect(rows.getUserQuoteTexts(sessionId)).toEqual([replacement]);
        expect(sessions.loadSession(sessionId)?.[1]).toMatchObject({ role: "user", content: replacement });
      } else expect(result).toMatchObject({ route: "command", text: t("be_conversationLoop.cmdHelp") });
    },
  );

  it("refuses a failed file expansion before editing history", async () => {
    const loop = makeConversationLoop(SESSION, [...history]);
    await setupHandlers(loop, { personaPromptStore: { get: async () => prompt } });
    const expansion = vi.spyOn(fileMentionContext, "expandFileMentionContext").mockRejectedValueOnce(new Error("file-reference-stale"));
    try {
      await expect(invokeRegisteredHandler(handlers, CHANNELS.chat.editResend, "question", "replacement", "main", KEYBOARD_GESTURE))
        .rejects.toThrow("file-reference-stale");
      expect(loop.getHistory().getMessages()).toEqual(history);
      expect(loop.runTurn).not.toHaveBeenCalled();
    } finally {
      expansion.mockRestore();
    }
  });

  it("runs send after window loss during persona preparation", async () => {
    const loop = makeConversationLoop(SESSION, []);
    const contents = new EventEmitter();
    await setupHandlers(loop, {
      getMainWindow: () => ({ webContents: contents }),
      personaPromptStore: { get: async () => { contents.emit("destroyed"); return prompt; } },
    });
    loop.runTurn.mockImplementation(admittedTurn({ text: "ok", toolCalls: [], stopReason: "end_turn" }));
    await expect(invokeRegisteredHandler(handlers, CHANNELS.chat.send, {
      ...KEYBOARD_GESTURE, input: "hello", personaPromptId: prompt.id,
    }, "main")).resolves.toMatchObject({ text: "ok" });
    expect(loop.runTurn).toHaveBeenCalledOnce();
  });

  it.each(["send", "interrupt", "routine"])("returns a typed refusal for %s when the renderer exits", async action => {
    const loop = makeConversationLoop(SESSION, []);
    const contents = new EventEmitter();
    await setupHandlers(loop, { getMainWindow: () => ({ webContents: contents }) });
    loop.runTurn.mockResolvedValue({ text: "ok", toolCalls: [], stopReason: "end_turn" });
    contents.emit("render-process-gone");
    const pending = action === "routine"
      ? invokeRegisteredHandler(handlers, CHANNELS.chat.sendRoutineRequest, "Check daily", true, "main")
      : invokeRegisteredHandler(handlers, CHANNELS.chat.send, { ...KEYBOARD_GESTURE, input: "hello", interrupt: action === "interrupt" }, "main");
    await expect(pending).resolves.toEqual(REFUSAL);
    expect(loop.runTurn).not.toHaveBeenCalled();
  });

  it.each(["edit", "retry", "routine"])("forwards one spendable proof for %s only with activation", async action => {
    const loop = makeConversationLoop(SESSION, [...history]);
    await setupHandlers(loop, { personaPromptStore: { get: async () => prompt } });
    loop.runTurn.mockImplementation(admittedTurn({ text: "ok", toolCalls: [], stopReason: "end_turn" }));
    const send = (active: boolean) => {
      const gesture = { ...KEYBOARD_GESTURE, userActivation: active };
      if (action === "edit") return invokeRegisteredHandler(handlers, CHANNELS.chat.editResend, "question", "replacement", "main", gesture);
      if (action === "retry") return invokeRegisteredHandler(handlers, CHANNELS.chat.retryEffort, {}, "main", gesture);
      return invokeRegisteredHandler(handlers, CHANNELS.chat.sendRoutineRequest, "Check daily", active, "main");
    };
    expect(await send(false)).toEqual({ ok: false, error: action === "routine" ? "invalid-content" : "user-keyboard-required" });
    expect(loop.runTurn).not.toHaveBeenCalled();
    expect(loop.getHistory().truncate).not.toHaveBeenCalled();
    await send(true);
    expect(loop.runTurn).toHaveBeenCalledOnce();
    const options = loop.runTurn.mock.calls[0]?.[3];
    expect(options.inputOrigin).toBe("user-keyboard");
    expect(spendUserKeyboardIntent(options.userKeyboardIntent)).toBe(true);
    expect(spendUserKeyboardIntent(options.userKeyboardIntent)).toBe(false);
  });

  it.each(["guide", "branch"])("refuses offline keyboard %s before changing the conversation", async action => {
    const contents = new EventEmitter();
    const loop = Object.assign(makeConversationLoop(SESSION, []), {
      queueUserGuidance: vi.fn(() => "queued"), branchFromCheckpoint: vi.fn(async () => ({ shouldAutoContinue: false })),
    });
    await setupHandlers(loop, { getMainWindow: () => ({ webContents: contents }) });
    contents.emit("render-process-gone");
    const reply = action === "guide"
      ? invokeRegisteredHandler(handlers, CHANNELS.chat.guide, "guide", "main", KEYBOARD_GESTURE)
      : invokeRegisteredHandler(handlers, CHANNELS.chat.branchFromCheckpoint, { sessionId: SESSION, compactNum: 0, intent: KEYBOARD_GESTURE }, "main");
    await expect(reply).resolves.toEqual(REFUSAL);
    expect(loop.queueUserGuidance).not.toHaveBeenCalled();
    expect(loop.branchFromCheckpoint).not.toHaveBeenCalled();
  });

  it("keeps steering without activation separate from verified composer guidance", async () => {
    const loop = Object.assign(makeConversationLoop(SESSION, []), {
      queueGuidance: vi.fn(() => "queued"), queueUserGuidance: vi.fn(() => "queued"),
    });
    await setupHandlers(loop);
    for (const userActivation of [false, true]) {
      const text = userActivation ? "composer" : "queued";
      expect(await invokeRegisteredHandler(handlers, CHANNELS.chat.guide, text, "main", { ...KEYBOARD_GESTURE, userActivation, typedAddresses: ["localhost 3000"] })).toEqual({ ok: true });
    }
    expect(loop.queueGuidance.mock.calls).toEqual([["queued"]]);
    expect(loop.queueUserGuidance.mock.calls).toEqual([["composer", { typedAddresses: ["localhost 3000"] }]]);
    expect(loop.runTurn).not.toHaveBeenCalled();
  });
});

describe("replay after the host's stored reasoning re-prompt", () => {
  const SESSION = "5d2f0c8e-7a41-4b6e-9c3d-1e8f2a6b4c90";
  const REPROMPT = { role: "user", content: "host re-prompt", meta: { messageId: "row-reprompt", hostInjectionId: "nudge-1", reasoningNudge: true } };

  it("retries the user's own message, not the re-prompt", async () => {
    const loop = makeConversationLoop(SESSION, [
      { role: "user", content: "install it", meta: { messageId: "row-user" } },
      { role: "assistant", content: "", thought: "plan", meta: { messageId: "row-reasoning" } },
      REPROMPT,
      { role: "assistant", content: "Installed.", meta: { messageId: "row-answer" } },
    ]);
    await setupHandlers(loop);
    loop.runTurn.mockImplementation(acceptReplay);

    await invokeRegisteredHandler(handlers, CHANNELS.chat.retryEffort, { enableThinking: true }, "main", KEYBOARD_GESTURE);

    expect(loop.runTurn).toHaveBeenCalledTimes(1);
    expect(loop.runTurn.mock.calls[0][0]).toBe("install it");
    expect(loop.getHistory().truncate).toHaveBeenCalledWith(0);
  });

  it("continues the user's own message when the history ends on the re-prompt", async () => {
    const loop = makeConversationLoop(SESSION, [
      { role: "user", content: "install it", meta: { messageId: "row-user" } },
      { role: "assistant", content: "", thought: "plan", meta: { messageId: "row-reasoning" } },
      REPROMPT,
    ]);
    await setupHandlers(loop);
    loop.runTurn.mockImplementation(acceptReplay);

    await invokeRegisteredHandler(handlers, CHANNELS.chat.continueLastUser, { sessionId: SESSION, intent: KEYBOARD_GESTURE }, "main");

    expect(loop.runTurn).toHaveBeenCalledTimes(1);
    expect(loop.runTurn.mock.calls[0][0]).toBe("install it");
    expect(loop.getHistory().truncate).toHaveBeenCalledWith(0);
  });

  it("refuses to retry an agent-message turn and keeps it, instead of re-running the human turn before it", async () => {
    const loop = makeConversationLoop(SESSION, [
      { role: "user", content: "first question", meta: { messageId: "row-user" } },
      { role: "assistant", content: "first answer", meta: { messageId: "row-answer" } },
      { role: "user", content: "message from another agent", meta: { messageId: "row-agent", hostInjectionId: "agent-1" } },
      { role: "assistant", content: "answer to the agent", meta: { messageId: "row-agent-answer" } },
    ]);
    await setupHandlers(loop);
    loop.runTurn.mockImplementation(acceptReplay);

    await expect(invokeRegisteredHandler(handlers, CHANNELS.chat.retryEffort, { enableThinking: true }, "main", KEYBOARD_GESTURE))
      .resolves.toEqual({ ok: false, error: "no-user-message" });
    expect(loop.runTurn).not.toHaveBeenCalled();
    expect(loop.getHistory().truncate).not.toHaveBeenCalled();
    expect(loop.getHistory().getMessages()).toHaveLength(4);
  });

  it("retries a steered turn with the verified guide text the model received, and says queued steering was not re-sent", async () => {
    const loop = makeConversationLoop(SESSION, [
      { role: "user", content: "earlier question", meta: { messageId: "row-earlier" } },
      { role: "assistant", content: "earlier answer", meta: { messageId: "row-earlier-answer" } },
      { role: "user", content: "install it", meta: { messageId: "row-user" } },
      { role: "assistant", content: "", thought: "plan", meta: { messageId: "row-reasoning" } },
      { ...REPROMPT, meta: { ...REPROMPT.meta, withinTurn: true } },
      // A composer-queue flush has no keyboard proof: another principal's row, never replayed as the user's words.
      { role: "user", content: "use the other installer",
        meta: { messageId: "row-steer", hostInjectionId: "g1", withinTurn: true, steering: true, displayText: "use the other installer" } },
      { role: "user", content: "[Plugin] run the cleanup",
        meta: { messageId: "row-plugin", hostInjectionId: "g2", withinTurn: true, displayText: "[Plugin] run the cleanup" } },
      { role: "user", content: "Guidance header: and keep the logs",
        meta: { messageId: "row-guide", hostInjectionId: "g3", withinTurn: true, userGuidance: true, displayText: "and keep the logs" } },
      { role: "assistant", content: "Installed.", meta: { messageId: "row-answer" } },
    ]);
    await setupHandlers(loop);
    loop.runTurn.mockImplementation(acceptReplay);

    const reply = await invokeRegisteredHandler(handlers, CHANNELS.chat.retryEffort, { enableThinking: true }, "main", KEYBOARD_GESTURE);

    expect(loop.runTurn).toHaveBeenCalledTimes(1);
    // The guide row's model text, as the model received it: one wrap, not re-wrapped by the queue header.
    expect(loop.runTurn.mock.calls[0][0]).toBe("install it\n\nGuidance header: and keep the logs");
    expect((loop.runTurn.mock.calls[0][3] as { displayText?: string }).displayText).toBe(formatQueueDisplay([{ text: "install it" }, { text: "and keep the logs" }]));
    expect(loop.runTurn.mock.calls[0][0]).not.toContain("use the other installer");
    expect(loop.runTurn.mock.calls[0][0]).not.toContain("Plugin");
    expect(loop.runTurn.mock.calls[0][0]).not.toContain("host re-prompt");
    expect(reply).toEqual(expect.objectContaining({ ok: true, notice: RETRY_STEERING_NOT_RESENT }));
    // The retried turn starts from the history before it: its old rows, steering included, are gone, so it has one turn row.
    expect(loop.getHistory().truncate).toHaveBeenCalledWith(2);
    expect(loop.getHistory().getMessages()).toEqual([
      expect.objectContaining({ meta: { messageId: "row-earlier" } }),
      expect.objectContaining({ meta: { messageId: "row-earlier-answer" } }),
    ]);
  });

  it("retries a turn with only verified guidance without a notice", async () => {
    const loop = makeConversationLoop(SESSION, [
      { role: "user", content: "install it", meta: { messageId: "row-user" } },
      { role: "user", content: "Guidance header: and keep the logs",
        meta: { messageId: "row-guide", hostInjectionId: "g3", withinTurn: true, userGuidance: true, displayText: "and keep the logs" } },
      { role: "assistant", content: "Installed.", meta: { messageId: "row-answer" } },
    ]);
    await setupHandlers(loop);
    loop.runTurn.mockImplementation(acceptReplay);

    const reply = await invokeRegisteredHandler(handlers, CHANNELS.chat.retryEffort, { enableThinking: true }, "main", KEYBOARD_GESTURE);

    expect(loop.runTurn.mock.calls[0][0]).toBe("install it\n\nGuidance header: and keep the logs");
    expect(reply).not.toHaveProperty("notice");
  });

  it("still refuses to continue when the user's message was answered", async () => {
    const loop = makeConversationLoop(SESSION, [
      { role: "user", content: "install it", meta: { messageId: "row-user" } },
      { role: "assistant", content: "Installed.", meta: { messageId: "row-answer" } },
      REPROMPT,
    ]);
    await setupHandlers(loop);

    await expect(invokeRegisteredHandler(handlers, CHANNELS.chat.continueLastUser, { sessionId: SESSION, intent: KEYBOARD_GESTURE }, "main"))
      .resolves.toEqual({ ok: false, error: "last-message-not-user" });
    expect(loop.runTurn).not.toHaveBeenCalled();
  });
});

describe("shared main-conversation lease on replay commands", () => {
  it("does not truncate history or patch retry settings while another surface owns the turn", async () => {
    const messages = [
      { role: "user", content: "previous question", meta: { messageId: "row-lease-user" } },
      { role: "assistant", content: "previous answer", meta: { messageId: "row-lease-assistant" } },
    ];
    const loop = makeConversationLoop("7b9c0647-fc72-47d5-8330-c8ea0a2f8274", messages);
    const turnEntered = new SessionMutationGate<void>();
    let finishTurn!: (result: { text: string; toolCalls: unknown[]; stopReason: string }) => void;
    loop.runTurn.mockImplementation((_input, callbacks) => {
      callbacks.onInputAdmitted?.();
      turnEntered.resolve(undefined);
      return new Promise((resolve) => {
        finishTurn = resolve;
      });
    });
    const deps = await setupHandlers(loop);
    const history = loop.getHistory();

    const activeTurn = invokeRegisteredHandler(handlers, CHANNELS.chat.send, {
      input: "from-local-api-surface",
      inputOrigin: "user-keyboard",
      userActivation: true,
    }, "main") as Promise<unknown>;
    await turnEntered.promise;

    await expect(invokeRegisteredHandler(handlers, CHANNELS.chat.editResend, "row-lease-user", "replacement", "main", KEYBOARD_GESTURE))
      .resolves.toEqual({ ok: false, error: "streaming-active" });
    await expect(invokeRegisteredHandler(handlers, CHANNELS.chat.continueLastUser, {
      sessionId: "7b9c0647-fc72-47d5-8330-c8ea0a2f8274", intent: KEYBOARD_GESTURE,
    }, "main")).resolves.toEqual({ ok: false, error: "streaming-active" });
    await expect(invokeRegisteredHandler(handlers, CHANNELS.chat.retryEffort, { enableThinking: true }, "main", KEYBOARD_GESTURE))
      .resolves.toEqual({ ok: false, error: "streaming-active" });

    expect(history.truncate).not.toHaveBeenCalled();
    expect(deps.settingsService.patch).not.toHaveBeenCalled();
    expect(loop.refreshProvider).not.toHaveBeenCalled();

    finishTurn({ text: "done", toolCalls: [], stopReason: "end_turn" });
    await activeTurn;
  });
});

describe("an interrupt send while a turn is running", () => {
  function runningTurn() {
    const loop = makeConversationLoop("ad6a7bdb-a5ef-4f37-84d6-a0388b18191c", []);
    const turnEntered = new SessionMutationGate<void>();
    let finishTurn!: (result: { text: string; toolCalls: unknown[]; route: string; stopReason: string }) => void;
    loop.runTurn.mockImplementation(admittedTurn({ text: "second answer", toolCalls: [], route: "llm", stopReason: "end_turn" }));
    loop.runTurn.mockImplementationOnce((_input, callbacks) => {
      callbacks.onInputAdmitted?.();
      turnEntered.resolve(undefined);
      return new Promise((resolve) => {
        finishTurn = resolve;
      });
    });
    loop.abortCurrentTurn.mockImplementation(() => {
      finishTurn({ text: "", toolCalls: [], route: "llm", stopReason: "aborted" });
    });
    return { loop, turnEntered, finish: () => finishTurn({ text: "", toolCalls: [], route: "llm", stopReason: "aborted" }) };
  }

  it.each(["window loss", "long wait"])("runs the replacement after %s during interrupt settlement", async scenario => {
    const { loop, turnEntered, finish } = runningTurn();
    const contents = new EventEmitter();
    await setupHandlers(loop, { getMainWindow: () => ({ webContents: contents }) });
    loop.abortCurrentTurn.mockImplementation(() => {});
    const first = invokeRegisteredHandler(handlers, CHANNELS.chat.send, { ...KEYBOARD_GESTURE, input: "first" }, "main");
    await turnEntered.promise;
    const replacement = invokeRegisteredHandler(handlers, CHANNELS.chat.send, {
      ...KEYBOARD_GESTURE, input: "second", interrupt: true,
    }, "main");
    await vi.waitFor(() => expect(loop.abortCurrentTurn).toHaveBeenCalledOnce());
    expect(loop.runTurn).toHaveBeenCalledOnce();
    if (scenario === "window loss") contents.emit("render-process-gone");
    else {
      const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 3_600_000);
      onTestFinished(() => clock.mockRestore());
    }
    await Promise.resolve();
    finish();
    await first;
    await expect(replacement).resolves.toMatchObject({ text: "second answer" });
    expect(loop.runTurn.mock.calls.map(([input]) => input)).toEqual(["first", "second"]);
  });

  it.each(["user-keyboard", "app-emitted"])("refuses an offline %s interrupt before stopping the active turn", async inputOrigin => {
    const { loop, turnEntered, finish } = runningTurn();
    const contents = new EventEmitter();
    await setupHandlers(loop, { getMainWindow: () => ({ webContents: contents }) });
    const first = invokeRegisteredHandler(handlers, CHANNELS.chat.send, { ...KEYBOARD_GESTURE, input: "first" }, "main");
    await turnEntered.promise;
    contents.emit("render-process-gone");
    try {
      await expect(invokeRegisteredHandler(handlers, CHANNELS.chat.send, {
        inputOrigin, userActivation: true, interrupt: true,
        input: inputOrigin === "app-emitted" ? formatAppMessageEnvelope("App request", "app:fixture") : "second",
      }, "main")).resolves.toEqual({ ok: false, error: "input-attestation-refused" });
      expect(loop.abortCurrentTurn).not.toHaveBeenCalled();
      expect(loop.runTurn).toHaveBeenCalledOnce();
    } finally {
      finish();
      await first;
    }
  });

  it("stops the running turn inside the send and runs the new one after it settles", async () => {
    const { loop, turnEntered } = runningTurn();
    await setupHandlers(loop);

    const first = invokeRegisteredHandler(handlers, CHANNELS.chat.send, {
      input: "first", inputOrigin: "user-keyboard", userActivation: true,
    }, "main") as Promise<unknown>;
    await turnEntered.promise;

    const second = await invokeRegisteredHandler(handlers, CHANNELS.chat.send, {
      input: "second", inputOrigin: "user-keyboard", userActivation: true, interrupt: true,
    }, "main");
    await first;

    expect(loop.abortCurrentTurn).toHaveBeenCalledTimes(1);
    expect(loop.runTurn).toHaveBeenCalledTimes(2);
    expect(second).toMatchObject({ text: "second answer" });
  });

  it.each([true, false])("keeps app provenance while interrupt admission requires a consumed gesture (%s)", async (userActivation) => {
    const { loop, turnEntered } = runningTurn();
    await setupHandlers(loop);
    const first = invokeRegisteredHandler(handlers, CHANNELS.chat.send, {
      input: "first", inputOrigin: "user-keyboard", userActivation: true,
    }, "main") as Promise<unknown>;
    await turnEntered.promise;
    const input = formatAppMessageEnvelope("App request", "app:fixture");
    const second = await invokeRegisteredHandler(handlers, CHANNELS.chat.send, {
      input, inputOrigin: "app-emitted", userActivation, interrupt: true,
    }, "main");
    if (userActivation) {
      expect(loop.abortCurrentTurn).toHaveBeenCalledTimes(1);
      expect(loop.runTurn.mock.calls.at(-1)?.[0]).toBe(input);
      expect(loop.runTurn.mock.calls.at(-1)?.at(-1)).toMatchObject({ inputOrigin: "app-emitted", originSource: "app:fixture" });
      expect(second).toMatchObject({ text: "second answer" });
    } else {
      expect(loop.abortCurrentTurn).not.toHaveBeenCalled();
      expect(second).toEqual({ error: "streaming-active" });
      loop.abortCurrentTurn();
    }
    await first;
  });

  it("leaves the running turn alone when the interrupting send would be refused", async () => {
    const { loop, turnEntered } = runningTurn();
    await setupHandlers(loop);

    const first = invokeRegisteredHandler(handlers, CHANNELS.chat.send, {
      input: "first", inputOrigin: "user-keyboard", userActivation: true,
    }, "main") as Promise<unknown>;
    await turnEntered.promise;

    await expect(invokeRegisteredHandler(handlers, CHANNELS.chat.send, {
      input: "second", inputOrigin: "user-keyboard", interrupt: true,
    }, "main")).resolves.toEqual({ ok: false, error: "user-keyboard-required" });
    expect(loop.abortCurrentTurn).not.toHaveBeenCalled();

    loop.abortCurrentTurn();
    await first;
  });

  it("reports that the turn was already stopped when the refusal comes after the abort", async () => {
    const { loop, turnEntered } = runningTurn();
    await setupHandlers(loop);

    const first = invokeRegisteredHandler(handlers, CHANNELS.chat.send, {
      input: "first", inputOrigin: "user-keyboard", userActivation: true,
    }, "main") as Promise<unknown>;
    await turnEntered.promise;

    const second = await invokeRegisteredHandler(handlers, CHANNELS.chat.send, {
      input: "second", inputOrigin: "user-keyboard", userActivation: true, interrupt: true,
      personaPromptId: "persona-that-does-not-exist",
    }, "main");
    await first;

    expect(loop.abortCurrentTurn).toHaveBeenCalledTimes(1);
    expect(second).toMatchObject({ ok: false, interrupted: true });
    expect(loop.runTurn).toHaveBeenCalledTimes(1);
  });

  it("without the flag a send during a running turn is refused, and nothing is aborted", async () => {
    const { loop, turnEntered } = runningTurn();
    await setupHandlers(loop);

    const first = invokeRegisteredHandler(handlers, CHANNELS.chat.send, {
      input: "first", inputOrigin: "user-keyboard", userActivation: true,
    }, "main") as Promise<unknown>;
    await turnEntered.promise;

    await expect(invokeRegisteredHandler(handlers, CHANNELS.chat.send, {
      input: "second", inputOrigin: "user-keyboard", userActivation: true,
    }, "main")).resolves.toEqual({ error: "streaming-active" });
    expect(loop.abortCurrentTurn).not.toHaveBeenCalled();

    loop.abortCurrentTurn();
    await first;
  });
});

describe("ave:chat:compact focus", () => {
  const SESSION_ID = "df98a854-4084-4ba1-8fbc-f00faea193bf";

  it("passes a trimmed focus to manual compaction and omits an empty one", async () => {
    const loop = makeConversationLoop(SESSION_ID, []);
    loop.manualCompact.mockResolvedValue({ compacted: false, compactedAt: null, summary: "noop", removedMessageCount: 0 });
    await setupHandlers(loop);

    await invokeRegisteredHandler(handlers, CHANNELS.chat.compact, "main", "  the auth migration ");
    await invokeRegisteredHandler(handlers, CHANNELS.chat.compact, "main", "   ");

    expect(loop.manualCompact.mock.calls[0]![0]).toMatchObject({ focus: "the auth migration" });
    expect(loop.manualCompact.mock.calls[1]![0]).not.toHaveProperty("focus");
  });

  it("rejects a focus that is not a string", async () => {
    const loop = makeConversationLoop(SESSION_ID, []);
    await setupHandlers(loop);

    expect(() => invokeRegisteredHandler(handlers, CHANNELS.chat.compact, "main", { text: "x" })).toThrow("invalid compact focus");
    expect(loop.manualCompact).not.toHaveBeenCalled();
  });
});

describe("host input queue through the main chat adapter", () => {
  const clean = { text: "answer", toolCalls: [], route: "llm", stopReason: "end_turn" };

  async function fixture(opts: Parameters<typeof setupHandlers>[1] = {}) {
    const activityRuntime = createConversationSurfaceRuntime();
    const holdListeners = new Set<() => void>();
    const readinessListeners = new Set<() => void>();
    const activationListeners = new Set<() => void>();
    let active = true;
    let held = false;
    const guide = vi.fn((_text: string, _disposition: { onInjected(): void; onDropped(): void }) => "queued");
    const original = makeConversationLoop("fcb144f2-f6a1-4485-acdf-c8c6c18be477", []);
    const loop = Object.assign(original, {
      getSessionEpoch: (): number => 1,
      onProviderReadinessChanged: (listener: () => void) => {
        readinessListeners.add(listener);
        return () => { readinessListeners.delete(listener); };
      },
      onTurnActivated: (listener: () => void) => {
        activationListeners.add(listener);
        return () => { activationListeners.delete(listener); };
      },
      hasActiveTurn: () => active && activityRuntime.activity.activeTurn() !== null,
      queueGuidanceWithDisposition: guide,
    });
    loop.runTurn.mockImplementation(admittedTurn(clean));
    const gate = {
      hasConversationInputHold: () => held,
      onConversationInputHoldChanged: (listener: () => void) => {
        holdListeners.add(listener);
        return () => { holdListeners.delete(listener); };
      },
    };
    await setupHandlers(loop, opts, {
      conversationSurfaceRuntime: activityRuntime,
      approvalGate: gate as unknown as IpcDeps["approvalGate"],
    });
    const invoke = (command: ConversationInputCommand, gesture = false) =>
      invokeRegisteredHandler<Promise<ConversationInputReply>>(handlers, CHANNELS.chat.queueInput, command, "main", gesture);
    const readQueue = async () => {
      const reply = await invoke({ kind: "snapshot" });
      if (!reply.ok) throw new Error(reply.error);
      return reply;
    };
    const generation = (await readQueue()).snapshot.generation;
    const add = (text: string, mode: "queue" | "steer" = "queue", appSource?: string) =>
      invoke({ kind: "add", text, mode, generation, appSource });
    const send = (input: string) => invokeRegisteredHandler<Promise<unknown>>(handlers, CHANNELS.chat.send, { input, inputOrigin: "queue-auto" }, "main");
    return {
      loop, guide, generation, readQueue, add, send, invoke, activity: activityRuntime.activity,
      hold: (next: boolean) => { held = next; for (const notify of holdListeners) notify(); },
      setTurnActivated: (next: boolean) => {
        active = next;
        if (next) for (const notify of activationListeners) notify();
      },
      ready: (next: boolean) => { loop.hasProvider.mockReturnValue(next); for (const notify of readinessListeners) notify(); },
    };
  }

  it.each(["before", "after"])("uses the captured queue sender when it goes offline %s Send Now", async timing => {
    const contents = new EventEmitter();
    const f = await fixture({ getMainWindow: () => ({ webContents: contents }) });
    const { testSurface } = await import("../../../__tests__/support/approval-surface.js");
    const { updateApprovalSurface } = await import("../../../permissions/approval-surface-registry.js");
    const offline = () => updateApprovalSurface({ kind: "surface/process", surface: testSurface(contents), state: "offline" });
    const running = deferred<typeof clean>();
    f.loop.runTurn.mockReturnValueOnce(running.promise);
    const previous = f.send("original");
    await vi.waitFor(() => expect(f.loop.runTurn).toHaveBeenCalledOnce());
    try {
      if (timing === "before") offline();
      const result = await f.invoke({ kind: "interrupt", ids: [], generation: f.generation, draft: { text: "next" } }, true);
      if (timing === "before") {
        expect(result).toEqual({ ok: false, error: "input-attestation-refused" });
        expect(f.loop.abortCurrentTurn).not.toHaveBeenCalled();
        expect((await f.readQueue()).snapshot.rows).toEqual([]);
        return;
      }
      expect(result.ok).toBe(true);
      offline();
    } finally {
      running.resolve({ ...clean, stopReason: "interrupted" });
      await previous;
    }
    await vi.waitFor(() => expect(f.loop.runTurn.mock.calls.map(([input]) => input)).toEqual(["original", "next"]));
    expect(f.loop.runTurn.mock.calls[1]?.at(-1)).toMatchObject({ inputOrigin: "user-keyboard" });
  });

  it("publishes the main lease while persona preparation is still pending and cancels it", async () => {
    const entered = deferred<void>();
    const persona = deferred<{ id: string; name: string; systemPromptAdd: string }>();
    const publish = vi.fn();
    const f = await fixture({
      getMainWindow: () => ({ webContents: { send: publish } }),
      personaPromptStore: { get: () => { entered.resolve(); return persona.promise; } },
    });
    const pending = invokeRegisteredHandler<Promise<unknown>>(handlers, CHANNELS.chat.send, {
      input: "Start", inputOrigin: "user-keyboard", userActivation: true, personaPromptId: "reviewer",
    }, "main");
    await entered.promise;
    try {
      expect(f.loop.runTurn).not.toHaveBeenCalled();
      const sessionId = f.loop.getSessionId();
      expect(await f.readQueue()).toMatchObject({ sessionId, running: true });
      expect(publish).toHaveBeenCalledWith(CHANNELS.chat.queueUpdated, expect.objectContaining({ sessionId, running: true }));
    } finally {
      const stopping = invokeRegisteredHandler<Promise<unknown>>(handlers, CHANNELS.chat.abort, "main");
      persona.resolve({ id: "reviewer", name: "Reviewer", systemPromptAdd: "Review." });
      await stopping;
      await pending;
    }
    expect(f.loop.runTurn).not.toHaveBeenCalled();
    expect(publish.mock.calls.filter(([channel]) => channel === CHANNELS.chat.queueUpdated).at(-1)?.[1])
      .toMatchObject({ running: false });
  });

  it("hands off steering that was queued before the active turn could accept guidance", async () => {
    const f = await fixture();
    const running = deferred<typeof clean>();
    f.loop.runTurn.mockReturnValueOnce(running.promise);
    f.setTurnActivated(false);
    const previous = f.send("original");
    await f.add("steer during preparation", "steer");
    expect(f.guide).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(f.loop.runTurn).toHaveBeenCalledOnce());
    f.setTurnActivated(true);
    const receipt = f.guide.mock.calls[0]?.[1];
    if (!receipt) throw new Error("Missing steering handoff");
    expect(f.guide).toHaveBeenCalledOnce();
    receipt.onInjected();
    running.resolve(clean);
    await previous;
    expect((await f.readQueue()).snapshot.rows).toEqual([]);
    expect(f.loop.runTurn).toHaveBeenCalledOnce();
  });

  it("keeps a pasted steer the running turn refuses as too long, and sends it whole after the turn", async () => {
    const f = await fixture();
    const running = deferred<typeof clean>();
    f.loop.runTurn.mockReturnValueOnce(running.promise);
    f.guide.mockImplementation(text => text.length > 8_000 ? "too-long" : "queued");
    const first = f.send("original");
    await vi.waitFor(() => expect(f.loop.runTurn).toHaveBeenCalledOnce());
    const pasted = `Read this\n\n----- Pasted text #1 (1500 lines) -----\n${"붙여 넣은 줄\n".repeat(1_500)}----- end Pasted text #1 -----`;
    expect(await f.add(pasted, "steer")).toMatchObject({
      ok: true, snapshot: { rows: [{ text: pasted, delivery: { state: "pending", steerRefusal: "too-long" } }] },
    });
    await f.add("short steer", "steer");
    expect(f.guide.mock.lastCall?.[0]).toBe("short steer");
    f.guide.mock.lastCall?.[1].onInjected();
    running.resolve(clean);
    await first;
    await vi.waitFor(() => expect(f.loop.runTurn.mock.calls.map(([input]) => input)).toEqual(["original", pasted]));
    await vi.waitFor(async () => expect((await f.readQueue()).snapshot.rows).toEqual([]));
  });

  it("refuses the row that would make the queue too large to send to the window, and keeps the rest usable", async () => {
    const f = await fixture();
    const running = deferred<typeof clean>();
    f.loop.runTurn.mockReturnValueOnce(running.promise);
    const first = f.send("original");
    await vi.waitFor(() => expect(f.loop.runTurn).toHaveBeenCalledOnce());
    const largest = "가".repeat(CONVERSATION_INPUT_MAX_CHARS);
    let reply = await f.add(largest);
    for (let row = 1; reply.ok && row < CONVERSATION_INPUT_MAX_ROWS; row += 1) reply = await f.add(largest);
    expect(reply).toEqual({ ok: false, error: "queue-full" });
    expect((await f.readQueue()).snapshot.rows.map(row => row.text === largest)).toEqual([true, true, true, true]);
    await f.invoke({ kind: "clear", generation: f.generation });
    running.resolve(clean);
    await first;
  });

  it("admits an after-turn row once after the active main turn completes", async () => {
    const f = await fixture();
    const running = deferred<typeof clean>();
    f.loop.runTurn.mockReturnValueOnce(running.promise);
    const first = f.send("Start the first response");
    await vi.waitFor(() => expect(f.loop.runTurn).toHaveBeenCalledOnce());
    const queued = await f.add("끝나면 요약");
    expect(queued).toMatchObject({ ok: true, running: true, snapshot: { rows: [{ delivery: { state: "pending" } }] } });
    expect(f.guide).not.toHaveBeenCalled();
    running.resolve(clean);
    await first;
    await vi.waitFor(() => expect(f.loop.runTurn.mock.calls.map(([input]) => input)).toEqual(["Start the first response", "끝나면 요약"]));
    await vi.waitFor(async () => expect((await f.readQueue())).toMatchObject({ running: false, snapshot: { rows: [] } }));
  });

  it("delivers when the hold clears during an unadmitted session lookup", async () => {
    const f = await fixture();
    f.hold(true);
    await f.add("waited for approval");
    const transport = deferred<void>();
    const lookup = invokeRegisteredHandler<Promise<{ sessions: unknown[] }>>(handlers, CHANNELS.chat.sessions, { kind: "main" });
    const pendingPreflight = transport.promise.then(() => lookup);
    const received = vi.fn();
    void pendingPreflight.then(received);

    expect(f.activity.activeTurn()).toBeNull();
    expect(f.loop.runTurn).not.toHaveBeenCalled();
    f.hold(false);
    await vi.waitFor(() => expect(f.loop.runTurn).toHaveBeenCalledOnce());
    expect(received).not.toHaveBeenCalled();
    expect(f.loop.runTurn.mock.calls[0]?.[0]).toBe("waited for approval");
    transport.resolve();
    await expect(pendingPreflight).resolves.toMatchObject({ sessions: [] });
    await f.activity.activeTurn();
    expect((await f.readQueue()).snapshot.rows).toEqual([]);
    expect(f.loop.runTurn).toHaveBeenCalledOnce();
  });

  it("delivers once after the busy lease releases without a transcript frame", async () => {
    const f = await fixture();
    const release = deferred<void>();
    const mutation = f.activity.trackMutation(() => release.promise);
    const order: string[] = [];
    f.loop.runTurn.mockImplementation(async (input: string, callbacks) => {
      callbacks.onInputAdmitted?.();
      order.push(input);
      return clean;
    });
    const off = f.activity.onIdle(() => order.push("background"));
    await f.add("B");
    expect((await f.readQueue()).snapshot.rows).toMatchObject([{ text: "B", delivery: { state: "pending" } }]);
    expect(f.loop.runTurn).not.toHaveBeenCalled();
    release.resolve();
    await mutation;
    await vi.waitFor(() => expect(order).toEqual(["B", "background"]));
    expect((await f.readQueue()).snapshot.rows).toEqual([]);
    off();
  });

  it("gives a manual attachment interrupt priority over automatic queue drain during settlement", async () => {
    const ack = deferred<number>();
    const interrupt = deferred<typeof clean>();
    const acknowledgeParentMailbox = vi.fn(async () => 0).mockReturnValueOnce(ack.promise);
    const childReport = { id: "child-report", formattedText: "finished", approvalLabel: "Child" };
    const runner = {
      peekParentMailbox: vi.fn<() => Promise<(typeof childReport)[]>>()
        .mockResolvedValue([]).mockResolvedValueOnce([childReport]),
      acknowledgeParentMailbox,
    };
    const f = await fixture({ getSubAgentRunner: () => runner });
    f.loop.runTurn.mockImplementation(async (input: string, callbacks) => {
      callbacks.onInputAdmitted?.();
      return input === "urgent image" ? interrupt.promise : clean;
    });
    const first = f.send("first");
    try {
      await vi.waitFor(() => expect(acknowledgeParentMailbox).toHaveBeenCalledOnce());
      expect(await f.add("queued earlier")).toMatchObject({ ok: true });
      const urgent = invokeRegisteredHandler<Promise<unknown>>(handlers, CHANNELS.chat.send, {
        input: "urgent image", interrupt: true, inputOrigin: "user-keyboard", userActivation: true,
        expectedSessionId: f.loop.getSessionId(),
        attachments: [{ type: "image", image: "data:image/png;base64,aW1hZ2U=", mimeType: "image/png" }],
      }, "main");
      await vi.waitFor(() => expect(f.loop.abortCurrentTurn).toHaveBeenCalledOnce());
      ack.resolve(1);
      await first;
      await vi.waitFor(() => expect(f.loop.runTurn.mock.calls.map(([text]) => text)).toEqual(["first", "urgent image"]));
      expect((await f.readQueue()).snapshot.rows).toMatchObject([{ text: "queued earlier", delivery: { state: "pending" } }]);
      interrupt.resolve(clean);
      await expect(urgent).resolves.toMatchObject({ text: "answer" });
      await vi.waitFor(async () => expect((await f.readQueue())).toMatchObject({ running: false, snapshot: { rows: [] } }));
      expect(f.loop.runTurn.mock.calls.map(([text]) => text)).toEqual(["first", "urgent image", "queued earlier"]);
    } finally {
      ack.resolve(1);
      interrupt.resolve(clean);
      await first;
      await f.activity.activeTurn();
    }
  });

  it("waits through hydration and releases only after the last real blocker", async () => {
    const f = await fixture();
    f.ready(false);
    f.hold(true);
    await f.add("pending during hydration");
    f.ready(true);
    expect(await f.readQueue()).toMatchObject({ held: true, snapshot: { rows: [{ delivery: { state: "pending" } }] } });
    expect(f.loop.runTurn).not.toHaveBeenCalled();
    f.hold(false);
    await vi.waitFor(() => expect(f.loop.runTurn).toHaveBeenCalledTimes(1));
    f.ready(true);
    f.hold(false);
    expect((await f.readQueue()).snapshot.rows).toHaveLength(0);
  });

  it("returns an unadmitted row through a readiness refusal and retries once on host recovery", async () => {
    const f = await fixture();
    const release = deferred<void>();
    const expansion = vi.spyOn(fileMentionContext, "expandFileMentionContext").mockImplementationOnce(async (_loop, input) => {
      await release.promise;
      return { input };
    });
    try {
      await f.add("B");
      await vi.waitFor(() => expect(expansion).toHaveBeenCalledOnce());
      const attempt = f.activity.activeTurn();
      if (!attempt) throw new Error("Missing admission attempt");
      f.ready(false);
      release.resolve();
      await expect(attempt).resolves.toEqual({ ok: false, error: "queue-blocked" });
      expect((await f.readQueue()).snapshot.rows).toMatchObject([{ text: "B", delivery: { state: "pending" } }]);
      expect(expansion).toHaveBeenCalledOnce();
      expect(f.loop.runTurn).not.toHaveBeenCalled();

      f.ready(true);
      await vi.waitFor(() => expect(f.loop.runTurn.mock.calls.map(([text]) => text)).toEqual(["B"]));
      expect(expansion).toHaveBeenCalledTimes(2);
      expect((await f.readQueue()).snapshot.rows).toEqual([]);
    } finally {
      release.resolve();
      expansion.mockRestore();
    }
  });

  it.each(["send", "edit", "retry"])("pauses a queued follow-up when %s startup throws", async action => {
    const f = await fixture();
    f.loop.getHistory().getMessages().push({ role: "user", content: "original", meta: { messageId: "question" } });
    const failure = new Error("startup failed");
    f.loop.runTurn.mockRejectedValueOnce(failure);
    const pending = action === "send" ? invokeRegisteredHandler(handlers, CHANNELS.chat.send, { input: "start", ...KEYBOARD_GESTURE }, "main")
      : action === "edit"
        ? invokeRegisteredHandler(handlers, CHANNELS.chat.editResend, "question", "replacement", "main", KEYBOARD_GESTURE)
        : invokeRegisteredHandler(handlers, CHANNELS.chat.retryEffort, {}, "main", KEYBOARD_GESTURE);
    expect(await f.add("follow-up")).toMatchObject({ ok: true, running: true });
    const [outcome] = await Promise.allSettled([pending]);
    expect.soft(outcome).toEqual({ status: "rejected", reason: failure });
    expect.soft((await f.readQueue()).snapshot).toMatchObject({ paused: true, rows: [{ text: "follow-up" }] });
    expect(f.loop.runTurn).toHaveBeenCalledOnce();
  });

  it("retires queued input when the project is revoked before admission", async () => {
    const f = await fixture();
    f.hold(true);
    await f.add("discard with this project");
    Object.assign(f.loop, {
      runTurn: async () => ({ text: "", toolCalls: [], route: "general", stopReason: "interrupted", projectWorkRevoked: true }),
    });
    await expect(f.send("start")).resolves.toMatchObject({ stopReason: "interrupted", projectWorkRevoked: true });
    expect((await f.readQueue()).snapshot).toMatchObject({ retired: true, rows: [] });
  });

  it("keeps an admission with an unknown result paused until an explicit retry", async () => {
    const f = await fixture();
    const expansion = vi.spyOn(fileMentionContext, "expandFileMentionContext")
      .mockRejectedValueOnce(new Error("fixture transport closed"));
    try {
      await f.add("retry only by request");
      await vi.waitFor(async () => expect((await f.readQueue()).snapshot).toMatchObject({
        paused: true, rows: [{ text: "retry only by request", delivery: { state: "paused" } }],
      }));
      f.ready(false);
      f.ready(true);
      expect(expansion).toHaveBeenCalledOnce();
      expect(f.loop.runTurn).not.toHaveBeenCalled();

      await f.invoke({ kind: "resume", generation: f.generation });
      await vi.waitFor(() => expect(f.loop.runTurn).toHaveBeenCalledOnce());
      expect((await f.readQueue()).snapshot).toMatchObject({ paused: false, rows: [] });
    } finally {
      expansion.mockRestore();
    }
  });

  it.each(["injected", "returned"] as const)("advances past old guidance %s after a newer turn completes", async disposition => {
    const f = await fixture();
    const old = deferred<typeof clean>();
    f.loop.runTurn.mockReturnValueOnce(old.promise);
    const first = f.send("old turn");
    await vi.waitFor(() => expect(f.loop.runTurn).toHaveBeenCalledTimes(1));
    await f.add("A", "steer");
    expect(f.guide.mock.calls[0]?.[0]).toBe("A");
    await f.add("B");
    old.resolve(clean);
    await first;
    await f.send("newer turn");
    expect(f.loop.runTurn.mock.calls.map(([text]) => text)).toEqual(["old turn", "newer turn"]);
    const receipt = f.guide.mock.calls[0]?.[1];
    if (!receipt) throw new Error("Missing steering disposition callbacks");
    if (disposition === "injected") receipt.onInjected();
    else receipt.onDropped();
    receipt.onDropped();
    const expected = disposition === "injected" ? ["old turn", "newer turn", "B"] : ["old turn", "newer turn", "A", "B"];
    await vi.waitFor(() => expect(f.loop.runTurn.mock.calls.map(([text]) => text)).toEqual(expected));
    expect((await f.readQueue()).snapshot.rows).toHaveLength(0);
  });

  it("pauses after a plain cancel and a terminal error until explicit resume", async () => {
    const f = await fixture();
    for (const stopReason of ["interrupted", "stream-error"]) {
      const running = deferred<typeof clean>();
      f.loop.runTurn.mockReturnValueOnce(running.promise);
      const turn = f.send("original");
      await f.add(stopReason);
      running.resolve({ ...clean, stopReason });
      await turn;
      expect((await f.readQueue()).snapshot).toMatchObject({ paused: true, rows: [{ text: stopReason }] });
      await f.invoke({ kind: "resume", generation: f.generation });
      await vi.waitFor(async () => expect((await f.readQueue()).snapshot.rows).toHaveLength(0));
      await f.activity.activeTurn();
    }
  });

  it.each(["pending", "handed-off", "dropped", "committed"] as const)("keeps main steering recoverable on Stop when %s", async state => {
    const f = await fixture();
    const running = deferred<typeof clean>();
    f.loop.runTurn.mockReturnValueOnce(running.promise);
    f.setTurnActivated(state !== "pending");
    const turn = f.send("original");
    await vi.waitFor(() => expect(f.loop.runTurn).toHaveBeenCalledOnce());
    await f.add("first steer", "steer");
    await f.add("second steer", "steer");
    const receipt = f.guide.mock.calls[0]?.[1];
    expect(f.guide).toHaveBeenCalledTimes(state === "pending" ? 0 : 1);
    if (state === "committed") void running.promise.then(() => receipt?.onInjected());
    if (state === "dropped") void running.promise.then(() => receipt?.onDropped());

    const stopping = invokeRegisteredHandler<Promise<unknown>>(handlers, CHANNELS.chat.abort, "main");
    // Stop can arrive after the last provider completion, before the turn lease settles.
    running.resolve(clean);
    await stopping;
    await turn;
    const expected = state === "committed" ? ["second steer"] : ["first steer", "second steer"];
    expect(await f.readQueue()).toMatchObject({ running: false, snapshot: { paused: true,
      rows: expected.map(text => ({ text, delivery: { state: "pending" } })),
    } });
    expect(f.loop.runTurn).toHaveBeenCalledOnce();
    receipt?.onDropped();
    await f.invoke({ kind: "resume", generation: f.generation });
    await f.activity.activeTurn();
    const inputs = f.loop.runTurn.mock.calls.map(([text]) => text);
    expect(inputs).toHaveLength(2);
    expect(inputs[1]?.match(/(?:first|second) steer/g)).toEqual(expected);
    if (expected.length > 1) {
      expect(f.loop.runTurn.mock.calls[1]?.[3]).toMatchObject({ displayText: expected.join("\n\n") });
      expect(inputs[1]).toContain("- first steer\n- second steer");
    }
    expect((await f.readQueue()).snapshot.rows).toEqual([]);
  });

  it.each(["edit", "remove"] as const)("reports stale-row for a late %s after admission", async kind => {
    const f = await fixture();
    const running = deferred<typeof clean>();
    f.loop.runTurn.mockReturnValueOnce(running.promise);
    const first = f.send("original");
    await vi.waitFor(() => expect(f.loop.runTurn).toHaveBeenCalledOnce());
    await f.add("original pending text");
    const id = (await f.readQueue()).snapshot.rows[0]?.id;
    if (!id) throw new Error("Missing pending row");
    running.resolve(clean);
    await first;
    await vi.waitFor(() => expect(f.loop.runTurn).toHaveBeenCalledTimes(2));
    const target = { id, generation: f.generation };
    const command = kind === "edit" ? { ...target, kind, text: "late edit" } : { ...target, kind };
    expect(await f.invoke(command)).toEqual({ ok: false, error: "stale-row" });
  });

  it.each(["readiness", "hold", "admission"] as const)("keeps an accepted Send Now ahead of older rows through %s", async blocker => {
    const f = await fixture();
    const running = deferred<typeof clean>();
    const release = deferred<void>();
    f.loop.runTurn.mockReturnValueOnce(running.promise);
    const previous = f.send("original");
    await vi.waitFor(() => expect(f.loop.runTurn).toHaveBeenCalledOnce());
    await f.add("older");
    await f.add("selected");
    const id = (await f.readQueue()).snapshot.rows.find(row => row.text === "selected")?.id;
    if (!id) throw new Error("Missing selected row");
    const expansion = vi.spyOn(fileMentionContext, "expandFileMentionContext");
    if (blocker === "admission") expansion.mockImplementationOnce(async (_loop, input) => {
      await release.promise;
      return { input };
    });
    try {
      expect(await f.invoke({ kind: "interrupt", ids: [id], generation: f.generation }, true)).toMatchObject({ ok: true });
      expect(f.loop.abortCurrentTurn).toHaveBeenCalledOnce();
      if (blocker === "hold") f.hold(true);
      else if (blocker === "readiness") f.ready(false);
      running.resolve({ ...clean, stopReason: "interrupted" });
      await previous;
      if (blocker === "admission") {
        await vi.waitFor(() => expect(expansion).toHaveBeenCalledOnce());
        const attempt = f.activity.activeTurn();
        if (!attempt) throw new Error("Missing selected admission attempt");
        f.ready(false);
        release.resolve();
        await expect(attempt).resolves.toMatchObject({ error: "queue-blocked" });
      }
      expect(f.loop.runTurn).toHaveBeenCalledOnce();
      if (blocker === "hold") f.hold(false);
      else f.ready(true);
      await vi.waitFor(() => expect(f.loop.runTurn.mock.calls.map(([text]) => text)).toEqual(["original", "selected", "older"]));
      expect(f.loop.runTurn.mock.calls[1]?.at(-1)).toMatchObject({ inputOrigin: "user-keyboard" });
      expect(spendUserKeyboardIntent(f.loop.runTurn.mock.calls[1]?.at(-1).userKeyboardIntent)).toBe(true);
      expect(f.loop.runTurn.mock.calls[2]?.at(-1)).toMatchObject({ inputOrigin: "queue-auto" });
      expect(f.loop.runTurn.mock.calls[2]?.at(-1)).not.toHaveProperty("userKeyboardIntent");
    } finally {
      release.resolve();
      expansion.mockRestore();
    }
  });

  async function pendingStop() {
    const f = await fixture();
    const finalSave = deferred<typeof clean>();
    f.loop.runTurn.mockImplementationOnce(admittedTurn(finalSave.promise));
    const original = f.send("original");
    await vi.waitFor(() => expect(f.loop.runTurn).toHaveBeenCalledOnce());
    await f.add("older");
    await f.add("old steer", "steer");
    const stop = () => invokeRegisteredHandler<Promise<unknown>>(handlers, CHANNELS.chat.abort, "main");
    const stopping = stop();
    await vi.waitFor(() => expect(f.loop.abortCurrentTurn).toHaveBeenCalledOnce());
    const command = { kind: "interrupt" as const, afterStop: true as const, ids: [], generation: f.generation, draft: { text: "next" } };
    const settle = async (reason = "interrupted") => {
      finalSave.resolve({ ...clean, stopReason: reason });
      await Promise.all([original, stopping]);
    };
    return { ...f, stop, command, settle };
  }

  it.each(["interrupted", "end_turn"])("waits for the final save and goal and approval holds after Stop (%s)", async reason => {
    const f = await pendingStop();
    const { command } = f;
    const initial = await f.readQueue();
    expect(initial).toMatchObject({ running: true, stopping: true, snapshot: { paused: true } });
    expect(await f.invoke(command)).toEqual({ ok: false, error: "user-keyboard-required" });
    const blocked = { ok: false, error: "queue-blocked" };
    expect(await f.invoke({ ...command, afterStop: undefined }, true)).toEqual(blocked);
    expect(await f.invoke({ ...command, ids: [initial.snapshot.rows[0].id] }, true)).toEqual(blocked);
    expect(await f.invoke({ ...command, draft: { text: "next", appSource: "app:red" } }, true)).toEqual(blocked);
    expect(await f.invoke({ ...command, draft: { text: "/clear" } }, true)).toEqual(blocked);
    const attachments = { ...command, draft: { text: "next", attachments: ["file"] } };
    expect(await f.invoke(attachments, true)).toEqual({ ok: false, error: "invalid-input" });
    f.hold(true);
    expect(await f.invoke(command, true)).toEqual(blocked);
    f.hold(false);
    expect(await f.invoke(command, true)).toMatchObject({ ok: true, stopping: true });
    const reserved = await f.readQueue();
    const nextId = reserved.snapshot.rows.find(row => row.text === "next")?.id;
    expect(nextId).toBeDefined();
    expect(reserved.afterStopId).toBe(nextId);
    expect(await f.invoke(command, true)).toEqual(blocked);
    expect(f.loop.abortCurrentTurn).toHaveBeenCalledOnce();
    expect(f.loop.runTurn).toHaveBeenCalledOnce();

    const goal = f.activity.beginSessionTransitionAdmission();
    expect(goal).not.toBeNull();
    await f.settle(reason);
    expect(f.loop.runTurn).toHaveBeenCalledOnce();
    f.hold(true);
    goal?.release();
    expect((await f.readQueue()).afterStopId).toBe(nextId);
    expect(f.loop.runTurn).toHaveBeenCalledOnce();
    f.hold(false);
    await vi.waitFor(() => expect(f.loop.runTurn.mock.calls.map(([text]) => text)).toEqual(["original", "next"]));
    await f.activity.activeTurn();
    const options = f.loop.runTurn.mock.calls[1]?.at(-1);
    expect(options).toMatchObject({ inputOrigin: "user-keyboard" });
    expect(spendUserKeyboardIntent(options.userKeyboardIntent)).toBe(true);
    expect(spendUserKeyboardIntent(options.userKeyboardIntent)).toBe(false);
    const state = await f.readQueue();
    expect(state.stopping).toBeUndefined();
    expect(state.afterStopId).toBeUndefined();
    expect(state.snapshot).toMatchObject({ paused: true, rows: [{ text: "older" }, { text: "old steer" }] });
    expect(f.guide).toHaveBeenCalledOnce();
  });

  it.each(["during save", "under approval hold"])("keeps the draft paused after Stop is repeated %s", async when => {
    const f = await pendingStop();
    expect(await f.invoke(f.command, true)).toMatchObject({ ok: true });
    if (when === "under approval hold") {
      f.hold(true);
      await f.settle();
      await f.stop();
      f.hold(false);
    } else {
      const again = f.stop();
      await vi.waitFor(() => expect(f.loop.abortCurrentTurn).toHaveBeenCalledTimes(2));
      await f.settle();
      await again;
    }
    const state = await f.readQueue();
    expect(state.afterStopId).toBeUndefined();
    expect(state.snapshot).toMatchObject({ paused: true, rows: [{ text: "older" }, { text: "old steer" }, { text: "next" }] });
    expect(f.loop.runTurn).toHaveBeenCalledOnce();
  });

  it("discards the reservation after Stop if the session changes during the final save", async () => {
    const f = await pendingStop();
    expect(await f.invoke(f.command, true)).toMatchObject({ ok: true });
    vi.spyOn(f.loop, "getSessionEpoch").mockReturnValue(2);
    await f.settle();
    expect(await f.invoke(f.command, true)).toEqual({ ok: false, error: "session-changed" });
    expect((await f.readQueue()).snapshot.rows).toEqual([]);
    expect(f.loop.runTurn).toHaveBeenCalledOnce();
  });

  it("sends only the new draft when settlement wins the race after Stop", async () => {
    const f = await pendingStop();
    await f.settle();
    expect(await f.invoke(f.command, true)).toMatchObject({ ok: true });
    await f.activity.activeTurn();
    expect(f.loop.runTurn.mock.calls.map(([text]) => text)).toEqual(["original", "next"]);
    expect(f.loop.abortCurrentTurn).toHaveBeenCalledOnce();
    expect((await f.readQueue()).snapshot).toMatchObject({ paused: true, rows: [{ text: "older" }, { text: "old steer" }] });
  });

  it("rejects a late draft after Stop without interrupting a replacement turn", async () => {
    const f = await pendingStop();
    await f.settle();
    const running = deferred<typeof clean>();
    f.loop.runTurn.mockReturnValueOnce(running.promise);
    const replacement = f.send("replacement");
    await vi.waitFor(() => expect(f.loop.runTurn).toHaveBeenCalledTimes(2));
    expect(await f.invoke(f.command, true)).toEqual({ ok: false, error: "queue-blocked" });
    expect(f.loop.abortCurrentTurn).toHaveBeenCalledOnce();
    running.resolve(clean);
    await replacement;
    expect(f.loop.runTurn).toHaveBeenCalledTimes(2);
  });

  it("sends only the requested row from a paused queue until Resume", async () => {
    const f = await fixture();
    const running = deferred<typeof clean>();
    f.loop.runTurn.mockReturnValueOnce(running.promise);
    f.loop.abortCurrentTurn.mockImplementation(() => running.resolve({ ...clean, stopReason: "interrupted" }));
    const turn = f.send("original");
    await vi.waitFor(() => expect(f.loop.runTurn).toHaveBeenCalledOnce());
    await f.add("keep paused");
    await f.add("send now");
    await invokeRegisteredHandler<Promise<unknown>>(handlers, CHANNELS.chat.abort, "main");
    await turn;
    const { paused, rows } = (await f.readQueue()).snapshot;
    expect(paused).toBe(true);
    expect(f.loop.runTurn).toHaveBeenCalledOnce();
    const id = rows.find(row => row.text === "send now")?.id;
    if (!id) throw new Error("Missing queued row");
    expect(await f.invoke({ kind: "interrupt", ids: [id], generation: f.generation }, true)).toMatchObject({ ok: true });
    await f.activity.activeTurn();
    expect(f.loop.runTurn.mock.calls.map(([text]) => text)).toEqual(["original", "send now"]);
    expect((await f.readQueue()).snapshot).toMatchObject({ paused: true, rows: [{ text: "keep paused" }] });
    await f.invoke({ kind: "resume", generation: f.generation });
    await f.activity.activeTurn();
    expect(f.loop.runTurn.mock.calls.map(([text]) => text)).toEqual(["original", "send now", "keep paused"]);
  });

  it("interrupts once for selected rows with two app sources and a plain draft", async () => {
    const f = await fixture();
    const running = deferred<typeof clean>();
    f.loop.runTurn.mockReturnValueOnce(running.promise);
    f.loop.abortCurrentTurn.mockImplementation(() => running.resolve({ ...clean, stopReason: "interrupted" }));
    const previous = f.send("old turn");
    await vi.waitFor(() => expect(f.loop.runTurn).toHaveBeenCalledTimes(1));
    await f.add("red origin", "queue", "app:red");
    await f.add("blue origin", "queue", "app:blue");
    const ids = (await f.readQueue()).snapshot.rows.map(row => row.id);
    const command = { kind: "interrupt" as const, generation: f.generation, ids, draft: { text: "plain draft" } };
    expect(await f.invoke(command)).toEqual({ ok: false, error: "user-keyboard-required" });
    expect(f.loop.abortCurrentTurn).not.toHaveBeenCalled();
    expect(await f.invoke(command, true)).toMatchObject({ ok: true });
    await previous;
    await vi.waitFor(() => expect(f.loop.runTurn).toHaveBeenCalledTimes(3));
    const [first, second] = f.loop.runTurn.mock.calls.slice(1);
    expect(first?.at(-1)).toMatchObject({ inputOrigin: "app-emitted", originSource: "app:red" });
    expect(second?.at(-1)).toMatchObject({ inputOrigin: "app-emitted", originSource: "app:blue" });
    expect(second?.[0]).toContain("plain draft");
    expect(first?.at(-1)).not.toHaveProperty("userKeyboardIntent", true);
    expect(second?.at(-1)).not.toHaveProperty("userKeyboardIntent", true);
    expect(f.loop.abortCurrentTurn).toHaveBeenCalledOnce();
  });
});
