import { testSurface } from "../../__tests__/support/approval-surface.js";
import { trackPermissionEvents } from "../../__tests__/support/permission-events.js";
// Resume rehydrates frozen history and scope; it never reauthorizes against the live parent registry.
import { RULE_PROVENANCE } from "../../permissions/decision-provenance.js";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { t } from "../../i18n/index.js";
import { sha256Hex } from "../../lib/hex-digest-equal.js";
import { ConversationLoop } from "../conversation-loop.js";
import { MemoryManager } from "../../memory/memory-manager.js";
import { openFeatureNamespace } from "../../main/storage/feature-namespace.js";
import { ToolRegistry } from "../../tools/registry.js";
import { createDynamicTool } from "../../tools/base.js";
import { createReadToolResultChunkTool } from "../../tools/tool-result-chunk.js";
import { makeSubagentLoopDeps, patchLoopProvider } from "./support/subagent-loop-fixtures.js";
import { fakeLlmSettings } from "../../shared/__tests__/fake-llm-settings.js";
import {
  SubAgentRunner,
  exactToolScope,
  PARENT_ALL_TOOL_SCOPE,
} from "../subagent-runner.js";
import { ParentDirectiveMailbox } from "../parent-directive-mailbox.js";
import type { LLMProvider, StreamEvent, StreamTurnParams,
} from "../llm/types.js";
import { VercelUnifiedProvider } from "../llm/vercel/adapter.js";
import { noRetirementEvidence } from "../llm/model-wire-gate.js";
import { SystemPromptBuilder } from "../../prompts/system-prompt-builder.js";
import { makePromptMemorySource } from "../../prompts/__tests__/test-helpers.js";
import { createAgentSpawnTool } from "../../tools/agent-spawn.js";
import { createAgentSendTool } from "../../tools/agent-send.js";
import type { AgentSpawnEvent } from "../../shared/subagent-events.js";
import { A2AAgentMessageBus } from "../a2a-agent-message-bus.js";
import {
  A2AAgentMessageMailbox,
  type A2AAgentMailboxEntry,
} from "../a2a-agent-message-mailbox.js";
import { A2A_AGENT_MAX_TRACKED_TREES } from "../a2a-agent-message-envelope.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { endTurnScript } from "./conversation-loop-test-helpers.js";
import { ApprovalGate, IPC_APPROVAL_REQUEST, type ApprovalRequest } from "../../permissions/approval-gate.js";
import { makeMockWebContents } from "../../__tests__/test-helpers.js";
import { PermissionManager } from "../../permissions/permission-manager.js";
import { deferred } from "../../__tests__/support/deferred.js";

import { turnExtensionPolicyContext } from "../../shared/turn-extension-policy.js";
import { metadataIfReadable } from "../../memory/session-metadata-read.js";

class ScriptedProvider implements LLMProvider {
  readonly vendor = "openai" as const;
  public turnsServed = 0;
  public observedToolNames: string[][] = [];
  public observedMessages: unknown[] = [];
  public observedSystemPrompts: string[] = [];

  constructor(private readonly turns: StreamEvent[][]) {}

  async *streamTurn(params: StreamTurnParams): AsyncIterable<StreamEvent> {
    this.observedToolNames.push((params.tools ?? []).map((tool) => tool.name));
    this.observedMessages.push(structuredClone(params.messages));
    this.observedSystemPrompts.push(params.systemPrompt);
    const idx = this.turnsServed++;
    yield* this.turns[idx] ?? this.turns[this.turns.length - 1] ?? [
      { type: "text_delta", text: "(out-of-script)" },
      { type: "message_complete", stopReason: "end_turn" },
    ];
  }
}

class AbortAwareBlockingProvider implements LLMProvider {
  readonly vendor = "openai" as const;
  private markStarted!: () => void;
  readonly started = new Promise<void>((resolve) => {
    this.markStarted = resolve;
  });

  async *streamTurn(params: StreamTurnParams): AsyncIterable<StreamEvent> {
    this.markStarted();
    await new Promise<never>((_resolve, reject) => {
      const abort = () => {
        const err = new Error("aborted");
        err.name = "AbortError";
        reject(err);
      };
      if (params.abortSignal?.aborted) {
        abort();
        return;
      }
      params.abortSignal?.addEventListener("abort", abort, { once: true });
    });
  }
}

function buildLoopDeps(toolRegistry: ToolRegistry) {
  return makeSubagentLoopDeps(toolRegistry, {  });
}

function patchProvider(provider: LLMProvider) {
  const { hasProviderSpy, refreshProviderSpy } = patchLoopProvider(provider);
  return () => {
    hasProviderSpy.mockRestore();
    refreshProviderSpy.mockRestore();
  };
}

function makeRunner(toolRegistry: ToolRegistry, subStore: MemoryManager) {
  return new SubAgentRunner({
    parentDeps: buildLoopDeps(toolRegistry),
    toolRegistry,
    subAgentMemoryManager: subStore,
  });
}

function noopTool(name: string) {
  return createDynamicTool({
    name,
    description: `${name} tool`,
    source: "builtin",
    category: "read",
    isReadOnly: () => true,
    jsonSchema: { type: "object", properties: {} },
    execute: async () => ({ output: "ok", isError: false }),
  });
}

const SESSION_ID_REGEX = /^(?:(?:sub|a2a-wire)-[a-z0-9]+-)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const permissionEvents = trackPermissionEvents();

describe("SubAgentRunner.resume — re-hydration (PR-C)", () => {
  let tmpHome: string;
  let prevAveHome: string | undefined;
  let memoryStores: MemoryManager[];
  let approvalGates: ApprovalGate[];

  beforeEach(() => {
    prevAveHome = process.env.AVE_HOME;
    tmpHome = mkdtempSync(join(tmpdir(), "ave-subagent-resume-"));
    process.env.AVE_HOME = tmpHome;
    memoryStores = [];
    approvalGates = [];
  });

  afterEach(async () => {
    for (const gate of approvalGates) gate.disposeAll();
    for (const store of memoryStores) store.sessions.closeSearchIndex();
    if (prevAveHome === undefined) delete process.env.AVE_HOME;
    else process.env.AVE_HOME = prevAveHome;
    await cleanupTmpDir(tmpHome);
    vi.restoreAllMocks();
  });

  function makeSubStore(): MemoryManager {
    const store = new MemoryManager({
      aveDir: openFeatureNamespace("subagent", undefined, { role: "ordinary" }).dir,
    });
    memoryStores.push(store);
    store.load();
    return store;
  }

  function makeNoopRunner() {
    const toolRegistry = new ToolRegistry();
    toolRegistry.register(noopTool("noop"));
    const subStore = makeSubStore();
    const runner = makeRunner(toolRegistry, subStore);
    return { toolRegistry, subStore, runner };
  }

  function metadataReads(sessions: MemoryManager["sessions"]) {
    const reader = sessions as unknown as { readMetadataObject(path: string): Record<string, unknown> | null };
    const read = reader.readMetadataObject.bind(reader);
    return { read, reads: vi.spyOn(reader, "readMetadataObject") };
  }

  function cleanSpawnProvider(): ScriptedProvider {
    return new ScriptedProvider(endTurnScript("spawn answer"));
  }

  function waitingSpawnProvider(): ScriptedProvider {
    return new ScriptedProvider(
      Array.from({ length: 4 }, (_, index) => [
        { type: "text_delta", text: "partial-" + index },
        { type: "tool_call", id: "wait-" + index, name: "noop", input: {} },
        { type: "message_complete", stopReason: "tool_use" },
      ]),
    );
  }
  it("sends the guidance once to the provider for fresh and resumed children", async () => {
    const toolRegistry = new ToolRegistry();
    toolRegistry.register(noopTool("noop"));
    const runner = new SubAgentRunner({
      parentDeps: makeSubagentLoopDeps(toolRegistry, {
        systemPromptBuilder: new SystemPromptBuilder({ memoryManager: makePromptMemorySource(), toolRegistry }),
        networkFetch: async () => Response.error(),
      }),
      toolRegistry,
      subAgentMemoryManager: makeSubStore(),
    });
    const fresh = waitingSpawnProvider();
    let restore = patchProvider(fresh);
    const spawned = await runner.spawn({
      title: "Inspect the fixture",
      instructions: "Summarize the fixture",
      toolScope: exactToolScope(["noop"]),
      maxRounds: 2,
    }).finally(restore);

    const resumed = new ScriptedProvider(endTurnScript("ok"));
    restore = patchProvider(resumed);
    const continuation = await runner.resume(spawned.childSessionId, "Continue the summary", "Inspect the fixture").finally(restore);

    // A continuation reuses the child and starts a fresh counter for each turn segment.
    expect(spawned).toMatchObject({ ok: true, stopReason: "round-cap", turnCount: 2, toolCallCount: 2 });
    expect(continuation).toMatchObject({
      ok: true, childSessionId: spawned.childSessionId, stopReason: "end_turn", turnCount: 1, toolCallCount: 0,
    });

    expect(fresh.observedSystemPrompts.length).toBeGreaterThan(0);
    expect(resumed.observedSystemPrompts.length).toBeGreaterThan(0);
    const guidance = t("be_systemPromptBuilder.secretExposureGuidance");
    expect(guidance).not.toBe("be_systemPromptBuilder.secretExposureGuidance");
    for (const provider of [fresh, resumed]) {
      for (const prompt of provider.observedSystemPrompts) expect(prompt.split(guidance)).toHaveLength(2);
    }
  });

  function makeAgentMailboxEntry(
    recipientChildSessionId: string,
    messageId = "message-idle-resume",
  ): A2AAgentMailboxEntry {
    return {
      id: "entry-" + messageId,
      createdAt: "2026-07-13T00:00:00.000Z",
      envelope: {
        version: 1,
        originSessionId: "24f8c103-919c-4485-8be0-0fbf1e123dcf",
        senderChildSessionId: "sub-3cf818da-41788b0d-1879-46c4-8248-2ade0528ff93",
        recipientChildSessionId,
        hopCount: 3,
        treeSequence: 1,
      },
      senderTitle: "sender-worker",
      recipientTitle: "recipient-worker",
      message: {
        messageId,
        contextId: "24f8c103-919c-4485-8be0-0fbf1e123dcf",
        taskId: "sub-3cf818da-41788b0d-1879-46c4-8248-2ade0528ff93",
        role: "ROLE_AGENT",
        parts: [{ text: "idle sibling guidance" }],
      },
      formattedText:
        "[Sub-Agent message from sender-worker]\nidle sibling guidance",
      approvalLabel: "[Sub-Agent: sender-worker]",
    };
  }

  it("clears a status-only retry before a resumed child reaches its terminal snapshot", async () => {
    const { runner } = makeNoopRunner();

    let restore = patchProvider(waitingSpawnProvider());
    const spawn = await runner.spawn({
      title: "resuming status child",
      instructions: "wait for a continuation",
      toolScope: exactToolScope(["noop"]),
      maxRounds: 1,
    });
    restore();
    expect(spawn.incomplete).toBe(true);

    const originalRunTurn = ConversationLoop.prototype.runTurn;
    restore = patchProvider(cleanSpawnProvider());
    const runTurnSpy = vi
      .spyOn(ConversationLoop.prototype, "runTurn")
      .mockImplementation(
        async (...args: Parameters<typeof originalRunTurn>) => {
          const callbacks = args[1] as
            | {
                onLlmStatus?: (status: {
                  phase: "attempt" | "retry" | "fallback";
                  attempt?: number;
                  maxAttempts?: number;
                }) => void;
              }
            | undefined;
          callbacks?.onLlmStatus?.({ phase: "retry", attempt: 2, maxAttempts: 5 });
          return {
            text: "",
            toolCalls: [],
            route: "default",
            stopReason: "end_turn",
          } as unknown as Awaited<ReturnType<typeof originalRunTurn>>;
        },
      );
    const onActivity = vi.fn();

    try {
      const resumed = await runner.resume(
        spawn.childSessionId,
        "continue",
        "resuming status child",
        { onActivity },
      );

      expect(resumed.ok).toBe(true);
      const snapshots = onActivity.mock.calls.map(([update]) => update.entries);
      expect(snapshots).toContainEqual(expect.arrayContaining([
        expect.objectContaining({ kind: "assistant", phase: "status", streaming: true }),
      ]));
      expect(resumed.entries).toEqual([]);
      expect(snapshots.at(-1)).toEqual([]);
    } finally {
      runTurnSpy.mockRestore();
      restore();
    }
  });

  it("lets a resumed child go on after a call nobody can approve", async () => {
    const toolRegistry = new ToolRegistry();
    toolRegistry.register(noopTool("noop"));
    const writeExecute = vi.fn(async () => ({ output: "unexpected execution", isError: false }));
    toolRegistry.register(createDynamicTool({
      name: "resume_authorization_probe",
      description: "Resume authorization probe",
      source: "builtin",
      category: "write",
      jsonSchema: { type: "object", properties: {} },
      execute: writeExecute,
    }));
    const permissionManager = new PermissionManager(
      join(tmpHome, "resume-authorization-permissions.json"),
    );
    permissionManager.checkDetailed = (toolName) => toolName === "resume_authorization_probe"
      ? {
          decision: "ask", provenance: RULE_PROVENANCE,
          reason: "fixture requires local authorization",
          forceModal: true,
        }
      : {
          decision: "allow", provenance: RULE_PROVENANCE,
          reason: "fixture allows setup read",
        };
    const provider = new ScriptedProvider([
      [
        { type: "tool_call", id: "spawn-wait", name: "noop", input: {} },
        { type: "message_complete", stopReason: "tool_use" },
      ],
      [
        {
          type: "tool_call",
          id: "resume-auth",
          name: "resume_authorization_probe",
          input: {},
        },
        { type: "message_complete", stopReason: "tool_use" },
      ],
      [
        { type: "text_delta", text: "told the parent what is missing" },
        { type: "message_complete", stopReason: "end_turn" },
      ],
    ]);
    const runner = new SubAgentRunner({
      parentDeps: {
        ...buildLoopDeps(toolRegistry),
        permissionManager,
        approvalSurface: "unavailable",
      },
      toolRegistry,
      subAgentMemoryManager: makeSubStore(),
    });
    const restore = patchProvider(provider);

    try {
      const waiting = await runner.spawn({
        title: "resumable authorization child",
        instructions: "start the task",
        toolScope: exactToolScope(["noop", "resume_authorization_probe"]),
        maxRounds: 1,
        originSessionId: "088760a9-85c1-47e9-b201-49b9749a55c3",
      });
      expect(waiting.incomplete).toBe(true);

      const resumed = await runner.resume(
        waiting.childSessionId,
        "continue with the protected action",
        "resumable authorization child",
        undefined,
        "088760a9-85c1-47e9-b201-49b9749a55c3",
      );

      expect(provider.turnsServed).toBe(3);
      expect(writeExecute).not.toHaveBeenCalled();
      expect(resumed).toMatchObject({ stopReason: "end_turn", summary: "told the parent what is missing" });
    } finally {
      restore();
    }
  });

  it("persists and re-authorizes an explicit project cwd for fresh and resumed children", async () => {
    const explicitRoot = join(tmpHome, "agent-connector");
    const defaultRoot = join(tmpHome, "workspace");
    mkdirSync(explicitRoot, { recursive: true });
    mkdirSync(defaultRoot, { recursive: true });

    const observedCwds: string[] = [];
    const toolRegistry = new ToolRegistry();
    toolRegistry.register(
      createDynamicTool({
        name: "cwd_probe",
        description: "capture the child cwd",
        source: "builtin",
        category: "read",
        isReadOnly: () => true,
        jsonSchema: { type: "object", properties: {} },
        execute: async (_input, ctx) => {
          observedCwds.push(ctx.cwd);
          return { output: "cwd-ok", isError: false };
        },
      }),
    );
    const authorizeProject = vi.fn((projectRoot: string) =>
      projectRoot === explicitRoot
        ? {
            projectRoot: explicitRoot,
            projectName: "agent-connector",
            isDefault: false,
          }
        : null,
    );
    const parentDeps = {
      ...buildLoopDeps(toolRegistry),
      permissionManager: new PermissionManager(join(tmpHome, "project-permissions.json")),
      getDefaultProject: () => ({
        projectRoot: defaultRoot,
        projectName: "workspace",
        isDefault: true,
      }),
      isDefaultProjectRoot: (projectRoot: string) =>
        projectRoot === defaultRoot,
      authorizeProject,
    };
    const subStore = makeSubStore();
    const runner = new SubAgentRunner({
      parentDeps,
      toolRegistry,
      subAgentMemoryManager: subStore,
    });

    let restore = patchProvider(
      new ScriptedProvider([
        [
          { type: "tool_call", id: "spawn-cwd", name: "cwd_probe", input: {} },
          { type: "message_complete", stopReason: "tool_use" },
        ],
      ]),
    );
    let spawned: Awaited<ReturnType<SubAgentRunner["spawn"]>>;
    try {
      spawned = await runner.spawn({
        title: "project child",
        instructions: "inspect the project",
        toolScope: exactToolScope(["cwd_probe"]),
        maxRounds: 1,
        projectRoot: explicitRoot,
        projectName: "agent-connector",
      });
    } finally {
      restore();
    }

    expect(spawned.incomplete).toBe(true);
    expect(metadataIfReadable(subStore.sessions.readSessionMetadataStrict(spawned.childSessionId))).toMatchObject({
      sessionKind: "subagent",
      projectRoot: explicitRoot,
      projectName: "agent-connector",
    });

    restore = patchProvider(
      new ScriptedProvider([
        [
          { type: "tool_call", id: "resume-cwd", name: "cwd_probe", input: {} },
          { type: "message_complete", stopReason: "tool_use" },
        ],
        [
          { type: "text_delta", text: "resumed" },
          { type: "message_complete", stopReason: "end_turn" },
        ],
      ]),
    );
    try {
      const resumed = await runner.resume(
        spawned.childSessionId,
        "continue",
        "project child",
      );
      expect(resumed.ok).toBe(true);
    } finally {
      restore();
    }

    expect(observedCwds).toEqual([explicitRoot, explicitRoot]);
    expect(authorizeProject).toHaveBeenCalledWith(
      explicitRoot,
      "agent-connector",
    );
    expect(
      authorizeProject.mock.calls.filter(([root]) => root === explicitRoot),
    ).toHaveLength(2);
  });

  it("binds an unscoped child to the default workspace without persisting it as explicit", async () => {
    const defaultRoot = join(tmpHome, "workspace");
    mkdirSync(defaultRoot, { recursive: true });
    const toolRegistry = new ToolRegistry();
    toolRegistry.register(noopTool("noop"));
    const subStore = makeSubStore();
    const runner = new SubAgentRunner({
      parentDeps: {
        ...buildLoopDeps(toolRegistry),
        getDefaultProject: () => ({
          projectRoot: defaultRoot,
          projectName: "workspace",
          isDefault: true,
        }),
        isDefaultProjectRoot: (projectRoot: string) =>
          projectRoot === defaultRoot,
        authorizeProject: (projectRoot: string) =>
          projectRoot === defaultRoot
            ? {
                projectRoot: defaultRoot,
                projectName: "workspace",
                isDefault: true,
              }
            : null,
      },
      toolRegistry,
      subAgentMemoryManager: subStore,
    });
    const restore = patchProvider(cleanSpawnProvider());
    try {
      const spawned = await runner.spawn({
        title: "default child",
        instructions: "work in the default workspace",
        toolScope: exactToolScope(["noop"]),
      });
      const metadata = metadataIfReadable(subStore.sessions.readSessionMetadataStrict(spawned.childSessionId));
      expect(metadata?.sessionKind).toBe("subagent");
      expect(metadata?.projectRoot).toBeUndefined();
      expect(metadata?.projectName).toBeUndefined();
    } finally {
      restore();
    }
  });

  it.each(["valid", "missing", "truncated", "cut-1", "cut-2", "bad interior byte", "stray suffix", "interior", "terminated", "empty", "not JSON", "invalid UTF-8", "invalid role", "orphan result"])(
    "resumes intact history or a single torn final append (%s)", async mode => {
      const { subStore, runner } = makeNoopRunner();
      const id = "sub-e3b0c442-76b2a5c4-b846-48a7-9db0-889f91ab7f21";
      await subStore.sessions.saveSessionMetadata(id, {
        sessionKind: "subagent", subAgentTitle: "waiting", sourceTools: ["noop"],
        subAgentTaskState: "TASK_STATE_INPUT_REQUIRED", subAgentSuspensionReason: "budget",
      });
      const path = join(tmpHome, "subagent", "sessions", `${id}.jsonl`);
      const first = { role: "user", content: "PRIVATE_ROW original request" };
      if (mode === "valid") {
        await subStore.sessions.saveSession(id, [first, { role: "assistant", content: "Earlier answer" }]);
      } else if (mode === "stray suffix") {
        writeFileSync(path, Buffer.concat([Buffer.from(JSON.stringify(first)), Buffer.from([0xed])]));
      } else if (["truncated", "cut-1", "cut-2", "bad interior byte", "interior", "terminated"].includes(mode)) {
        const prefix = Buffer.from([JSON.stringify(first), '{"role":"assistant","content":"PRIVATE_ROW'].join("\n"));
        const suffix = mode === "interior" ? Buffer.from(["", JSON.stringify(first)].join("\n"))
          : mode === "terminated" ? Buffer.from("\n")
          : mode === "bad interior byte" ? Buffer.from([0xed, 0x20])
          : mode.startsWith("cut-") ? Buffer.from("한").subarray(0, mode === "cut-1" ? -1 : -2)
          : Buffer.alloc(0);
        writeFileSync(path, Buffer.concat([prefix, suffix]));
      } else if (mode === "invalid UTF-8") {
        writeFileSync(path, Buffer.concat([Buffer.from('{"role":"user","content":"'), Buffer.from([0xff]), Buffer.from('"}')]));
      } else if (mode === "orphan result") {
        writeFileSync(path, JSON.stringify({ ...first, role: "tool_result" }));
      } else if (mode === "invalid role") {
        writeFileSync(path, JSON.stringify({ ...first, role: ["user"] }));
      } else if (mode === "empty") {
        writeFileSync(path, "");
      } else if (mode === "not JSON") {
        writeFileSync(path, "PRIVATE_ROW invalid text\n");
      }
      const before = existsSync(path) ? readFileSync(path) : undefined;
      const metaPath = join(tmpHome, "subagent", "sessions", `${id}.meta.json`);
      const waiting = readFileSync(metaPath);
      const provider = new ScriptedProvider(endTurnScript("Continuation accepted"));
      const restore = patchProvider(provider);
      const onError = vi.fn();
      try {
        const result = await runner.resume(id, "continue", "waiting", { onError });
        if (mode === "truncated" || mode.startsWith("cut-")) {
          expect(result.ok).toBe(true);
          expect(provider.turnsServed).toBe(1);
          expect(readFileSync(join(tmpHome, "subagent", "sessions", id, "original.damaged-jsonl"))).toEqual(before);
          expect(JSON.stringify(provider.observedMessages)).toContain("original request");
          expect(readFileSync(path, "utf8")).toContain("Continuation accepted");
          return;
        }
        if (mode === "valid") {
          expect(result.ok).toBe(true);
          expect(result.summary).toContain("Continuation accepted");
          expect(provider.turnsServed).toBe(1);
          expect(JSON.stringify(provider.observedMessages)).toContain("Earlier answer");
          return;
        }
        expect(result.ok).toBe(false);
        expect(provider.turnsServed).toBe(0);
        expect(provider.observedMessages).toEqual([]);
        expect(JSON.stringify([result, onError.mock.calls])).not.toContain("PRIVATE_ROW");
        if (mode === "missing") expect(existsSync(path)).toBe(false);
        else {
          expect(readFileSync(path)).toEqual(before);
          expect(result.resumeRefusal).toBe("invalid");
          expect(readFileSync(metaPath)).toEqual(waiting);
          await expect(subStore.sessions.saveSession(id, [first])).rejects.toThrow(/child transcript/);
          expect(readFileSync(path)).toEqual(before);

          writeFileSync(path, [first, { role: "assistant", content: "Earlier answer" }].map(row => JSON.stringify(row)).join("\n"));
          const retry = await runner.resume(id, "continue", "waiting");
          expect(retry).toMatchObject({ ok: true, childSessionId: id, stopReason: "end_turn" });
          expect(provider.turnsServed).toBe(1);
        }
      } finally {
        restore();
      }
    },
  );

  it("resumes twice without joining a torn append to the next message", async () => {
    const { toolRegistry, subStore } = makeNoopRunner();
    const parentDeps = {
      ...buildLoopDeps(toolRegistry),
      settingsService: {
        get: (key: string) => key === "chat" ? { subAgentMaxRounds: 1 } : fakeLlmSettings(),
        getSecret: () => "test-key",
      },
    } as unknown as ConstructorParameters<typeof SubAgentRunner>[0]["parentDeps"];
    const runner = new SubAgentRunner({ parentDeps, toolRegistry, subAgentMemoryManager: subStore });
    const id = "sub-e3b0c442-76b2a5c4-b846-48a7-9db0-889f91ab7f21";
    await subStore.sessions.saveSessionMetadata(id, {
      sessionKind: "subagent", subAgentTitle: "waiting", sourceTools: ["noop"],
      subAgentTaskState: "TASK_STATE_INPUT_REQUIRED", subAgentSuspensionReason: "budget",
    });
    const path = join(tmpHome, "subagent", "sessions", `${id}.jsonl`);
    const original = '{"role":"user","content":"before"}\n{"role":"assistant","content":"uncommitted';
    writeFileSync(path, original);
    const restoreFirst = patchProvider(waitingSpawnProvider());
    const first = await runner.resume(id, "first continuation", "waiting").finally(restoreFirst);
    expect(first.incomplete).toBe(true);
    const restoreSecond = patchProvider(cleanSpawnProvider());
    const second = await runner.resume(id, "second continuation", "waiting").finally(restoreSecond);
    expect(second.ok).toBe(true);
    const rows = readFileSync(path, "utf8").trim().split("\n").map(line => JSON.parse(line));
    expect(JSON.stringify(rows)).not.toContain("uncommitted");
    expect(JSON.stringify(rows)).toContain("first continuation");
    expect(JSON.stringify(rows)).toContain("second continuation");
    expect(readFileSync(join(tmpHome, "subagent", "sessions", id, "original.damaged-jsonl"), "utf8")).toBe(original);
  });

  it("keeps the live waiting child available after refusing a damaged transcript", async () => {
    const { subStore, runner } = makeNoopRunner();
    const origin = "092d865f-192a-48ae-8603-8a838c39d4dc";
    const restore = patchProvider(waitingSpawnProvider());
    const spawned = await runner.spawn({
      title: "waiting",
      instructions: "collect evidence",
      toolScope: exactToolScope(["noop"]),
      maxRounds: 2,
      originSessionId: origin,
      spawnId: "original",
    }).finally(restore);
    const id = spawned.childSessionId;
    const waiting = runner.getRunStatus(id, origin);
    expect(waiting?.taskState).toBe("TASK_STATE_INPUT_REQUIRED");
    const path = join(tmpHome, "subagent", "sessions", `${id}.jsonl`);
    const intact = readFileSync(path);
    // Individually valid rows are still corrupt if the tool result has no preceding call.
    writeFileSync(path, JSON.stringify({ role: "tool_result", toolUseId: "missing", content: "unpaired" }));
    const provider = cleanSpawnProvider();
    const restoreProvider = patchProvider(provider);
    try {
      const refusal = await runner.resume(id, "continue", "waiting", undefined, origin, "damaged-attempt");
      expect(refusal.ok).toBe(false);
      expect(provider.turnsServed).toBe(0);
      expect(runner.getRunStatus(id, origin)).toEqual(waiting);
      expect(runner.getRunStatus("original", origin)).toEqual(waiting);

      writeFileSync(path, intact);
      const retry = await runner.resume(id, "continue", "waiting", undefined, origin, "retry");
      expect(retry).toMatchObject({ ok: true, childSessionId: id, stopReason: "end_turn" });
      expect(provider.turnsServed).toBe(1);
      expect(metadataIfReadable(subStore.sessions.readSessionMetadataStrict(id))?.budgetResumeCount).toBe(1);
    } finally {
      restoreProvider();
    }
  });

  it("returns the missing-transcript code when an owned child has no persisted messages", async () => {
    const toolRegistry = new ToolRegistry();
    const subStore = makeSubStore();
    const runner = makeRunner(toolRegistry, subStore);
    const originSessionId = "092d865f-192a-48ae-8603-8a838c39d4dc";
    const childSessionId = "sub-6e7c039b-1ae80cfb-d8c8-4a02-806d-4f4d2872a62d";
    await subStore.sessions.saveSessionMetadata(childSessionId, { sessionKind: "subagent", originSessionId });

    expect(runner.isPersistedSpawnOfOrigin(originSessionId, childSessionId)).toBe(true);
    expect(runner.getPersistedTranscript({ originSessionId, childSessionId })).toEqual({
      ok: false,
      error: "sub-agent-transcript-not-found",
    });
  });

  it("persists parent agent_spawn linkage and reloads the child transcript by explicit childSessionId", async () => {
    const { subStore, runner } = makeNoopRunner();
    const restore = patchProvider(waitingSpawnProvider());
    try {
      const result = await runner.spawn({
        title: "linked child",
        instructions: "collect evidence",
        toolScope: exactToolScope(["noop"]),
        maxRounds: 2,
        originSessionId: "092d865f-192a-48ae-8603-8a838c39d4dc",
        toolUseId: "tool-use-1",
        spawnId: "spawn-1",
      });
      expect(result.ok).toBe(true);
      const meta = metadataIfReadable(subStore.sessions.readSessionMetadataStrict(result.childSessionId));
      expect(meta).toMatchObject({
        sessionKind: "subagent",
        originSessionId: "092d865f-192a-48ae-8603-8a838c39d4dc",
        originToolUseId: "tool-use-1",
        spawnId: "spawn-1",
        subAgentTitle: "linked child",
      });
      const transcript = runner.getPersistedTranscript({
        originSessionId: "092d865f-192a-48ae-8603-8a838c39d4dc",
        childSessionId: result.childSessionId,
      });
      expect(transcript.ok).toBe(true);
      if (transcript.ok) {
        expect(transcript.childSessionId).toBe(result.childSessionId);
        expect(transcript.messages[0]?.role).toBe("user");
        expect(
          transcript.messages.some((message) => message.role === "assistant"),
        ).toBe(true);
        expect(
          transcript.messages.map((message) => message.content).join("\n"),
        ).toContain("partial-0");
      }
      expect(
        runner
          .listRunStatuses("092d865f-192a-48ae-8603-8a838c39d4dc")
          .map((run) => run.childSessionId),
      ).toEqual([result.childSessionId]);
      expect(runner.listRunStatuses("8d71cc54-e13e-4bda-8e5c-ade16726d952")).toEqual([]);
      expect(
        runner.getRunStatus("spawn-1", "092d865f-192a-48ae-8603-8a838c39d4dc")?.childSessionId,
      ).toBe(result.childSessionId);
      expect(runner.getRunStatus("spawn-1", "8d71cc54-e13e-4bda-8e5c-ade16726d952")).toBeNull();
      expect(
        runner.interruptRun("spawn-1", "8d71cc54-e13e-4bda-8e5c-ade16726d952"),
      ).toMatchObject({
        ok: false,
        message: "sub-agent run not found: spawn-1",
      });
      expect(runner.interruptRun("spawn-1", "092d865f-192a-48ae-8603-8a838c39d4dc")).toMatchObject({
        ok: false,
        message: "sub-agent run is not running: spawn-1",
      });

      const directTranscript = runner.getPersistedTranscript({
        originSessionId: "092d865f-192a-48ae-8603-8a838c39d4dc",
        childSessionId: result.childSessionId,
      });
      expect(directTranscript.ok).toBe(true);
      if (directTranscript.ok) {
        expect(directTranscript.childSessionId).toBe(result.childSessionId);
        expect(
          directTranscript.messages
            .map((message) => message.content)
            .join("\n"),
        ).toContain("partial-0");
      }
      const crossOriginDirectTranscript = runner.getPersistedTranscript({
        originSessionId: "8d71cc54-e13e-4bda-8e5c-ade16726d952",
        childSessionId: result.childSessionId,
      });
      expect(crossOriginDirectTranscript).toEqual({
        ok: false,
        error: "sub-agent-transcript-not-found",
      });
      await subStore.sessions.saveSessionMetadata(result.childSessionId, {
        sessionKind: "subagent",
        sourceTools: ["noop"],
        resumeCount: 0,
        cumulativeRounds: 1,
      });
      const missingLinkageTranscript = runner.getPersistedTranscript({
        originSessionId: "092d865f-192a-48ae-8603-8a838c39d4dc",
        childSessionId: result.childSessionId,
      });
      expect(missingLinkageTranscript).toEqual({
        ok: false,
        error: "sub-agent-transcript-not-found",
      });
    } finally {
      restore();
    }
  });

  it("marks an accepted interrupt as interrupted before the child loop unwinds", async () => {
    const { runner } = makeNoopRunner();
    const provider = new AbortAwareBlockingProvider();
    const restore = patchProvider(provider);
    try {
      const spawnPromise = runner.spawn({
        title: "interruptible child",
        instructions: "wait until interrupted",
        toolScope: exactToolScope(["noop"]),
        originSessionId: "092d865f-192a-48ae-8603-8a838c39d4dc",
        spawnId: "spawn-interrupt",
        maxRounds: 3,
      });
      await provider.started;

      const interrupted = runner.interruptRun(
        "spawn-interrupt",
        "092d865f-192a-48ae-8603-8a838c39d4dc",
      );

      expect(interrupted).toMatchObject({
        ok: true,
        run: { status: "interrupted", stopReason: "interrupted" },
      });
      expect(
        runner.getRunStatus("spawn-interrupt", "092d865f-192a-48ae-8603-8a838c39d4dc"),
      ).toMatchObject({
        status: "interrupted",
        stopReason: "interrupted",
      });

      const final = await spawnPromise;
      expect(final.stopReason).toBe("interrupted");
      expect(
        runner.getRunStatus("spawn-interrupt", "092d865f-192a-48ae-8603-8a838c39d4dc"),
      ).toMatchObject({
        status: "interrupted",
        stopReason: "interrupted",
      });
    } finally {
      restore();
    }
  });

  it.each([
    "TASK_STATE_COMPLETED",
    "TASK_STATE_FAILED",
    "TASK_STATE_CANCELED",
    "TASK_STATE_REJECTED",
  ] as const)(
    "rejects persisted terminal state %s before linking or parent delivery",
    async (taskState) => {
      const originSessionId = "5ac841fb-8d77-4d14-8003-94d151fa5346";
      const deliverToParent = vi.fn();
      const toolRegistry = new ToolRegistry();
      toolRegistry.register(noopTool("noop"));
      const subStore = makeSubStore();
      const runner = new SubAgentRunner({
        parentDeps: buildLoopDeps(toolRegistry),
        toolRegistry,
        subAgentMemoryManager: subStore,
        messageBus: { deliverToParent } as never,
      });

      let restore = patchProvider(waitingSpawnProvider());
      const spawn = await runner.spawn({
        title: "terminal-resume",
        instructions: "wait",
        toolScope: exactToolScope(["noop"]),
        maxRounds: 2,
        originSessionId,
      });
      restore();
      const meta = metadataIfReadable(subStore.sessions.readSessionMetadataStrict(spawn.childSessionId))!;
      await subStore.sessions.saveSessionMetadata(spawn.childSessionId, {
        ...meta,
        subAgentTaskState: taskState,
        subAgentSuspensionReason: undefined,
      });

      const guard = cleanSpawnProvider();
      restore = patchProvider(guard);
      const events: AgentSpawnEvent[] = [];
      const tool = createAgentSpawnTool({
        getRunner: () => runner,
        emit: (event) => events.push(event),
      });
      try {
        const handleResult = await tool.execute(
          {
            title: "terminal-resume",
            instructions: "must not run",
            resumeId: spawn.childSessionId,
            background: true,
          },
          {
            cwd: process.cwd(),
            extraAllowedDirectories: [],
            metadata: {
              sessionId: originSessionId,
              spawnDepth: 0,
              supportsA2AParentDelivery: true,
            },
          },
        );
        const handle = JSON.parse(handleResult.output) as Record<
          string,
          unknown
        >;
        expect(handleResult.isError).toBe(false);
        // Structural policy refusals project REJECTED; renderer error status remains unchanged.
        expect(handle.status).toBe("error");
        expect(handle.taskState).toBe("TASK_STATE_REJECTED");
        expect(handle).not.toHaveProperty("childSessionId");

        await vi.waitFor(() =>
          expect(events.some((event) => event.type === "error")).toBe(true),
        );
        expect(guard.turnsServed).toBe(0);
        expect(events.some((event) => event.type === "activity")).toBe(false);
        expect(
          events.find((event) => event.type === "error"),
        ).not.toHaveProperty("childSessionId");
        expect(deliverToParent).not.toHaveBeenCalled();
        expect(
          metadataIfReadable(subStore.sessions.readSessionMetadataStrict(spawn.childSessionId)),
        ).toMatchObject({
          subAgentTaskState: taskState,
          subAgentSuspensionReason: undefined,
        });
      } finally {
        restore();
      }
    },
  );
  it("re-hydrates the original spawn's full history into the continuation turn (tool-pair valid, no loss)", async () => {
    const { subStore, runner } = makeNoopRunner();

    const spawnProvider = new ScriptedProvider([
      [
        { type: "text_delta", text: "working" },
        { type: "tool_call", id: "tu-spawn", name: "noop", input: {} },
        { type: "message_complete", stopReason: "tool_use" },
      ],
      [
        { type: "text_delta", text: "spawn waiting" },
        { type: "tool_call", id: "tu-spawn-wait", name: "noop", input: {} },
        { type: "message_complete", stopReason: "tool_use" },
      ],
    ]);
    let restore = patchProvider(spawnProvider);
    const spawn = await runner.spawn({
      title: "hist",
      instructions: "do work",
      toolScope: exactToolScope(["noop"]),
      maxRounds: 5,
    });
    restore();
    expect(spawn.ok).toBe(true);
    const resumeId = spawn.childSessionId;

    const persisted = subStore.sessions.loadSession(resumeId);
    expect(persisted).not.toBeNull();
    const spawnHistoryLen = persisted!.length;
    expect(spawnHistoryLen).toBeGreaterThan(1);

    const resumeProvider = new ScriptedProvider(endTurnScript("resumed answer"));
    restore = patchProvider(resumeProvider);
    let historyLenAtResumeEntry = -1;
    const origRunTurn = ConversationLoop.prototype.runTurn;
    const runTurnSpy = vi
      .spyOn(ConversationLoop.prototype, "runTurn")
      .mockImplementation(function (
        this: ConversationLoop,
        ...args: Parameters<typeof origRunTurn>
      ) {
        historyLenAtResumeEntry = this.history.length;
        return origRunTurn.apply(this, args);
      });
    try {
      const resumed = await runner.resume(
        resumeId,
        "continue the work",
        "hist",
      );
      expect(resumed.ok).toBe(true);
      expect(resumed.summary).toContain("resumed answer");
    } finally {
      runTurnSpy.mockRestore();
      restore();
    }
    expect(historyLenAtResumeEntry).toBe(spawnHistoryLen);
  });

  it("scopes the resumed child to exactly meta.sourceTools (write tool absent)", async () => {
    const toolRegistry = new ToolRegistry();
    toolRegistry.register(noopTool("read_only"));
    toolRegistry.register({ ...noopTool("agent_send"), modelVisible: false });
    expect(
      toolRegistry.getToolSchemas().map((schema) => schema.name),
    ).not.toContain("agent_send");
    toolRegistry.register(
      createDynamicTool({
        name: "bash",
        description: "shell",
        source: "builtin",
        category: "shell",
        jsonSchema: { type: "object", properties: {} },
        execute: async () => ({ output: "x", isError: false }),
      }),
    );
    const subStore = makeSubStore();
    const runner = makeRunner(toolRegistry, subStore);

    let restore = patchProvider(waitingSpawnProvider());
    const spawn = await runner.spawn({
      title: "scoped",
      instructions: "do",
      toolScope: exactToolScope(["read_only"]),
      maxRounds: 2,
    });
    restore();
    const resumeId = spawn.childSessionId;
    expect(metadataIfReadable(subStore.sessions.readSessionMetadataStrict(resumeId))?.sourceTools).toEqual([
      "read_only",
      "read_tool_result_chunk",
      "agent_send",
    ]);

    const resumeProvider = new ScriptedProvider(endTurnScript("ok"));
    restore = patchProvider(resumeProvider);
    try {
      await runner.resume(resumeId, "continue", "scoped");
    } finally {
      restore();
    }
    expect(resumeProvider.observedToolNames[0]).toEqual([
      "read_only",
      "read_tool_result_chunk",
      "agent_send",
    ]);
    expect(resumeProvider.observedToolNames[0]).not.toContain("bash");
  });

  it("does NOT expose a tool the parent registry gained AFTER the spawn (scope frozen to meta.sourceTools)", async () => {
    const toolRegistry = new ToolRegistry();
    toolRegistry.register(noopTool("orig_tool"));
    toolRegistry.register(createReadToolResultChunkTool());
    const subStore = makeSubStore();
    const runner = makeRunner(toolRegistry, subStore);

    let restore = patchProvider(waitingSpawnProvider());
    const spawn = await runner.spawn({
      title: "frozen",
      instructions: "do",
      toolScope: exactToolScope(["orig_tool"]),
      maxRounds: 2,
    });
    restore();
    const resumeId = spawn.childSessionId;

    // Newly added parent tools must not widen a resumed child frozen scope.
    toolRegistry.register(noopTool("newly_added_tool"));

    const resumeProvider = new ScriptedProvider(endTurnScript("ok"));
    restore = patchProvider(resumeProvider);
    try {
      await runner.resume(resumeId, "continue", "frozen");
    } finally {
      restore();
    }
    expect(resumeProvider.observedToolNames[0]).toEqual(["orig_tool", "read_tool_result_chunk"]);
    expect(resumeProvider.observedToolNames[0]).not.toContain(
      "newly_added_tool",
    );
  });

  it("runs the continuation at spawnDepth 1 and never exposes agent_spawn to the resumed child", async () => {
    const toolRegistry = new ToolRegistry();
    toolRegistry.register(noopTool("noop"));
    // Strip agent_spawn even when both the parent registry and frozen allowlist contain it.
    toolRegistry.register(
      createDynamicTool({
        name: "agent_spawn",
        description: "spawn",
        source: "builtin",
        category: "meta",
        decisionOverride: "ask",
        jsonSchema: { type: "object", properties: {} },
        execute: async () => ({ output: "would-spawn", isError: false }),
      }),
    );
    const subStore = makeSubStore();
    const runner = makeRunner(toolRegistry, subStore);

    let restore = patchProvider(waitingSpawnProvider());
    const spawn = await runner.spawn({
      title: "depth",
      instructions: "do",
      toolScope: exactToolScope(["noop", "agent_spawn"]),
      maxRounds: 2,
    });
    restore();
    const resumeId = spawn.childSessionId;
    expect(metadataIfReadable(subStore.sessions.readSessionMetadataStrict(resumeId))?.sourceTools).toEqual([
      "noop",
      "read_tool_result_chunk",
    ]);

    let spawnDepthAtResume: unknown = "unset";
    const resumeProvider = new ScriptedProvider(endTurnScript("ok"));
    restore = patchProvider(resumeProvider);
    const origRunTurn = ConversationLoop.prototype.runTurn;
    const runTurnSpy = vi
      .spyOn(ConversationLoop.prototype, "runTurn")
      .mockImplementation(function (
        this: ConversationLoop,
        ...args: Parameters<typeof origRunTurn>
      ) {
        const opts = args[3] as { spawnDepth?: number } | undefined;
        spawnDepthAtResume = opts?.spawnDepth;
        return origRunTurn.apply(this, args);
      });
    try {
      await runner.resume(resumeId, "continue", "depth");
    } finally {
      runTurnSpy.mockRestore();
      restore();
    }
    // Continuation depth stays one to prevent recursive spawning.
    expect(spawnDepthAtResume).toBe(1);
    expect(resumeProvider.observedToolNames[0]).toEqual(["noop", "read_tool_result_chunk"]);
    expect(resumeProvider.observedToolNames[0]).not.toContain("agent_spawn");
  });

  it("refuses a resume when resumeCount >= MAX_RESUMES (no turn run)", async () => {
    const { subStore, runner } = makeNoopRunner();

    const restore = patchProvider(waitingSpawnProvider());
    const spawn = await runner.spawn({
      title: "exhaust",
      instructions: "do",
      toolScope: exactToolScope(["noop"]),
      maxRounds: 2,
    });
    restore();
    const resumeId = spawn.childSessionId;
    // Exercise metadata that predates separate resume counters.
    const legacyMeta = { ...metadataIfReadable(subStore.sessions.readSessionMetadataStrict(resumeId))! };
    delete legacyMeta.budgetResumeCount;
    delete legacyMeta.questionAnswerCount;
    await subStore.sessions.saveSessionMetadata(resumeId, {
      ...legacyMeta,
      resumeCount: 3,
    });

    const guard = new ScriptedProvider(endTurnScript("SHOULD NOT RUN"));
    const restore2 = patchProvider(guard);
    try {
      const resumed = await runner.resume(resumeId, "continue", "exhaust");
      expect(resumed.ok).toBe(false);
      expect(resumed.resumeRefusal).toBe("exhausted");
      expect(resumed.turnCount).toBe(0);
      expect(guard.turnsServed).toBe(0);
    } finally {
      restore2();
    }
  });

  it("fails closed when an INPUT_REQUIRED question was not staged by agent_send", async () => {
    const originSessionId = "48c18ddd-1bf4-4a9b-8033-37d44752f46d";
    const { subStore, runner } = makeNoopRunner();
    const originalRunTurn = ConversationLoop.prototype.runTurn;
    const restore = patchProvider(cleanSpawnProvider());
    const runTurnSpy = vi
      .spyOn(ConversationLoop.prototype, "runTurn")
      .mockImplementation(
        async (...args: Parameters<typeof originalRunTurn>) => {
          const callbacks = args[1] as
            | {
                onAssistantRound?: (round: {
                  thought?: string;
                  text: string;
                }) => void;
              }
            | undefined;
          callbacks?.onAssistantRound?.({ text: "waiting for the parent" });
          return {
            text: "I need the parent to choose.",
            toolCalls: [],
            route: "default",
            stopReason: "input-required",
            inputRequired: { reason: "question", prompt: "Which path?" },
          };
        },
      );

    try {
      const result = await runner.spawn({
        title: "question-wait",
        instructions: "ask when blocked",
        toolScope: exactToolScope(["noop"]),
        originSessionId,
      });
      expect(result).toMatchObject({
        ok: false,
        error: expect.stringContaining("question delivery was not staged"),
      });
      expect(metadataIfReadable(subStore.sessions.readSessionMetadataStrict(result.childSessionId))).toMatchObject(
        {
          subAgentTaskState: "TASK_STATE_FAILED",
          subAgentSuspensionReason: undefined,
        },
      );
    } finally {
      runTurnSpy.mockRestore();
      restore();
    }
  });

  it("resolves same-origin peers and atomically reserves one question wait per active sender", async () => {
    const toolRegistry = new ToolRegistry();
    const subStore = makeSubStore();
    const runner = makeRunner(toolRegistry, subStore);
    const originSessionId = "5ab183b7-6d7e-41b4-83ee-d927e6f0a265";
    const senderChildSessionId = "sub-489dea8f-03ff43a1-33a7-48a2-87b9-bc70f76ed0d5";
    const recipientChildSessionId = "sub-eea1ef20-b91b2ca0-bf65-4c09-88ec-b9ea9dc3f76f";
    await subStore.sessions.saveSessionMetadata(senderChildSessionId, {
      sessionKind: "subagent",
      originSessionId,
      subAgentTitle: "sender",
      sourceTools: ["noop"],
      subAgentTaskState: "TASK_STATE_WORKING",
    });
    await subStore.sessions.saveSessionMetadata(recipientChildSessionId, {
      sessionKind: "subagent",
      originSessionId,
      subAgentTitle: "recipient",
      sourceTools: ["noop"],
      subAgentTaskState: "TASK_STATE_INPUT_REQUIRED",
      subAgentSuspensionReason: "budget",
    });

    const senderLoop = {
      hasActiveTurn: () => true,
    } as unknown as ConversationLoop;
    const recipientLoop = {
      hasActiveTurn: () => true,
    } as unknown as ConversationLoop;
    const activeChildren = (
      runner as unknown as {
        activeChildren: Map<
          string,
          {
            lease: symbol;
            childSessionId: string;
            originSessionId?: string;
            title: string;
            loop: ConversationLoop;
            background: boolean;
            questionWait?: { token: symbol; prompt: string };
          }
        >;
      }
    ).activeChildren;
    activeChildren.set(senderChildSessionId, {
      lease: Symbol("sender"),
      childSessionId: senderChildSessionId,
      originSessionId,
      title: "sender",
      loop: senderLoop,
      background: true,
    });
    activeChildren.set(recipientChildSessionId, {
      lease: Symbol("recipient"),
      childSessionId: recipientChildSessionId,
      originSessionId,
      title: "recipient",
      loop: recipientLoop,
      background: false,
    });

    const route = await runner.resolveSubAgentPeer(
      senderChildSessionId,
      recipientChildSessionId,
    );
    expect(route).toMatchObject({
      ok: true,
      originSessionId,
      sender: { childSessionId: senderChildSessionId },
      recipient: {
        childSessionId: recipientChildSessionId,
        activeLoop: recipientLoop,
      },
    });
    await expect(
      runner.resolveSubAgentSender(senderChildSessionId),
    ).resolves.toMatchObject({
      childSessionId: senderChildSessionId,
      originSessionId,
      background: true,
      taskState: "TASK_STATE_WORKING",
    });
    expect(runner.isSubAgentOriginActive(originSessionId)).toBe(true);
    expect(runner.isSubAgentOriginActive("other-origin")).toBe(false);

    const secret = "ghp_" + "b".repeat(24);
    const first = runner.reserveQuestionWait(
      senderChildSessionId,
      `Need input ${secret} ${"q".repeat(9_000)}`,
    );
    expect(first.ok).toBe(true);
    if (!first.ok) throw new Error("question reservation unexpectedly failed");
    const reservedPrompt =
      activeChildren.get(senderChildSessionId)?.questionWait?.prompt;
    expect(reservedPrompt).toHaveLength(8_000);
    expect(reservedPrompt).not.toContain(secret);
    expect(first).not.toHaveProperty("prompt");
    expect(runner.reserveQuestionWait(senderChildSessionId, "second")).toEqual({
      ok: false,
      reason: "question-already-outstanding",
    });
    await expect(
      runner.cancelQuestionWait(senderChildSessionId, Symbol("wrong")),
    ).resolves.toBe(false);
    await expect(
      runner.cancelQuestionWait(senderChildSessionId, first.token),
    ).resolves.toBe(true);
    expect(runner.reserveQuestionWait(senderChildSessionId, "second").ok).toBe(
      true,
    );

    await subStore.sessions.saveSessionMetadata(recipientChildSessionId, {
      ...metadataIfReadable(subStore.sessions.readSessionMetadataStrict(recipientChildSessionId))!,
      originSessionId: "bebd469f-b3d4-42a8-8340-f0a27e66162b",
    });
    await expect(
      runner.resolveSubAgentPeer(senderChildSessionId, recipientChildSessionId),
    ).resolves.toEqual({ ok: false, reason: "cross-origin" });
    await expect(
      runner.resolveSubAgentPeer(senderChildSessionId, "sub-fb2712b4-0eece203-0755-4b12-81ac-b2daa60166b6"),
    ).resolves.toEqual({ ok: false, reason: "unknown-recipient" });
  });
  it("shares one lazy origin scan per allocation and confirms a miss after a child appears", async () => {
    const { runner, subStore } = makeNoopRunner();
    const sessions = subStore.sessions;
    const saveChild = async (id: string, originSessionId: string) => {
      await sessions.saveSession(id, []);
      await sessions.saveSessionMetadata(id, { sessionKind: "subagent", originSessionId, subAgentTaskState: "TASK_STATE_INPUT_REQUIRED" });
    };
    const first = "3e414af0-22b2-4327-97c0-0f0eeb80fc37";
    const second = "30b44226-d5e3-43f8-8da3-103867925daf";
    const added = "93c60a3b-9c8e-44ea-8c89-7bc1b86d17c6";
    const firstChild = "sub-a-9f3cb13b-9d9f-4786-b3e0-1c54da226909";
    await saveChild(firstChild, first);
    await saveChild("sub-b-213cf870-17d5-4663-97dd-960ec45296fa", second);
    const listed = vi.spyOn(sessions, "listSessions");
    const active = runner.createOriginActivityResolver();
    expect(listed).not.toHaveBeenCalled();
    expect(active(first)).toBe(true);
    expect(active(second)).toBe(true);
    expect(listed).toHaveBeenCalledTimes(1);

    await saveChild("sub-c-fbc976ac-c1ff-4e2e-b3b1-a43e004562c2", added);
    listed.mockClear();
    expect(active(added)).toBe(true);
    expect(listed).toHaveBeenCalledTimes(1);

    await sessions.saveSessionMetadata(firstChild, { sessionKind: "subagent", originSessionId: first, subAgentTaskState: "TASK_STATE_COMPLETED" });
    expect(runner.createOriginActivityResolver()(first)).toBe(false);
  });

  it("preserves a persisted INPUT_REQUIRED tree across restart pressure and evicts terminal ownership", async () => {
    const activeOrigin = "7edb0fc2-f6fe-480a-8e72-195fde64e22a";
    const terminalOrigin = "7ed8b840-dc0e-460a-8d06-6e24a3aa08b8";
    const toolRegistry = new ToolRegistry();
    toolRegistry.register(noopTool("noop"));
    const subStore = makeSubStore();
    const activeChild = "sub-56943b9c-15b02ecc-849c-4c98-8749-233a8c151e73";
    const terminalChild = "sub-900b6b39-477e3848-f9a7-48c0-88f2-9cce18e71165";

    await subStore.sessions.saveSession(activeChild, []);
    await subStore.sessions.saveSessionMetadata(activeChild, {
      sessionKind: "subagent",
      originSessionId: activeOrigin,
      subAgentTitle: "persisted active",
      sourceTools: ["noop"],
      resumeCount: 0,
      cumulativeRounds: 0,
      subAgentTaskState: "TASK_STATE_INPUT_REQUIRED",
      subAgentSuspensionReason: "budget",
    });
    await subStore.sessions.saveSession(terminalChild, []);
    await subStore.sessions.saveSessionMetadata(terminalChild, {
      sessionKind: "subagent",
      originSessionId: terminalOrigin,
      subAgentTitle: "persisted terminal",
      sourceTools: ["noop"],
      resumeCount: 0,
      cumulativeRounds: 1,
      subAgentTaskState: "TASK_STATE_COMPLETED",
    });

    const restartedRunner = new SubAgentRunner({
      parentDeps: buildLoopDeps(toolRegistry),
      toolRegistry,
      subAgentMemoryManager: subStore,
    });
    expect(restartedRunner.isSubAgentOriginActive(activeOrigin)).toBe(true);
    expect(restartedRunner.isSubAgentOriginActive(terminalOrigin)).toBe(false);

    let stored: unknown;
    const mailbox = new A2AAgentMessageMailbox({
      dir: "memory",
      readJson: async (_name: string, fallback: unknown) =>
        structuredClone(stored === undefined ? fallback : stored),
      writeJson: async (_name: string, value: unknown) => {
        stored = structuredClone(value);
      },
      childDir: async (name: string) => name,
    } as never);
    const allocate = (originSessionId: string) =>
      mailbox.allocateEnvelope(
        {
          version: 1,
          originSessionId,
          senderChildSessionId: "sub-bc9ee2ad-259083b0-dbb5-4a5c-8e1d-0dd4624df46a",
          recipientChildSessionId: "e4712596-8b3b-4104-8fbc-4802d1e40a71",
          hopCount: 1,
        },
        restartedRunner.createOriginActivityResolver(),
      );

    for (let sequence = 1; sequence <= 5; sequence += 1) {
      await expect(allocate(activeOrigin)).resolves.toMatchObject({
        ok: true,
        envelope: { treeSequence: sequence },
      });
    }
    for (let index = 0; index < A2A_AGENT_MAX_TRACKED_TREES - 1; index += 1) {
      await allocate(index === 0 ? terminalOrigin : "parent-aged-" + index);
    }
    await expect(allocate("parent-after-restart")).resolves.toMatchObject({
      ok: true,
      envelope: { treeSequence: 1 },
    });
    await expect(allocate(activeOrigin)).resolves.toMatchObject({
      ok: true,
      envelope: { treeSequence: 6 },
    });
  });

  it.each([
    ["spawn", "interrupted"], ["spawn", "end_turn"],
    ["resume", "interrupted"], ["resume", "end_turn"],
  ] as const)("records a local %s outcome after project removal (%s)", async (entry, stopReason) => {
    const root = join(tmpHome, "child-project");
    mkdirSync(root);
    const originSessionId = "2eb454b8-ed84-4261-8f58-4f486ee05f13";
    const { runner, subStore, toolRegistry } = makeNoopRunner();
    const input = {
      title: "local child", instructions: "work", originSessionId, projectRoot: root,
      toolScope: exactToolScope(["noop"]), maxRounds: 1,
    };
    const start = async () => {
      const restore = patchProvider(waitingSpawnProvider());
      return runner.spawn(input).finally(restore);
    };
    const waiting = entry === "resume" ? await start() : undefined;
    if (waiting) expect(waiting.incomplete).toBe(true);

    const restore = patchProvider(cleanSpawnProvider());
    const run = vi.spyOn(ConversationLoop.prototype, "runTurn").mockImplementationOnce(
      async (_input, _callbacks, _signal, options) => {
        const id = options?.sessionIdOverride;
        if (!id) throw new Error("missing child session");
        if (!waiting) await subStore.sessions.saveSession(id, [{ role: "user", content: "work" }]);
        expect(metadataIfReadable(subStore.sessions.readSessionMetadataStrict(id))).toMatchObject({
          projectRoot: root, subAgentTaskState: waiting ? "TASK_STATE_WORKING" : "TASK_STATE_SUBMITTED",
        });
        expect(await runner.detachSessionsFromProject(root)).toBe(1);
        if (stopReason === "interrupted") runner.revokeWorkspaceRoot(root);
        return { text: "answer", toolCalls: [], route: "default", stopReason };
      },
    );
    const result = await (waiting
      ? runner.resume(waiting.childSessionId, "finish", input.title, undefined, originSessionId)
      : runner.spawn(input)).finally(restore);
    expect(run).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject(stopReason === "interrupted"
      ? { ok: false, stopReason }
      : { ok: true, stopReason, summary: "answer" });
    expect(metadataIfReadable(subStore.sessions.readSessionMetadataStrict(result.childSessionId))).toMatchObject({
      originSessionId, projectRoot: undefined, projectName: undefined,
      subAgentTaskState: stopReason === "interrupted" ? "TASK_STATE_CANCELED" : "TASK_STATE_COMPLETED",
    });
    expect(makeRunner(toolRegistry, subStore).isSubAgentOriginActive(originSessionId)).toBe(false);
  });

  it("rejects a replacement project when saving a local child outcome", async () => {
    const root = join(tmpHome, "original");
    const replacement = join(tmpHome, "replacement");
    mkdirSync(root);
    mkdirSync(replacement);
    const { runner, subStore } = makeNoopRunner();
    const restore = patchProvider(cleanSpawnProvider());
    vi.spyOn(ConversationLoop.prototype, "runTurn").mockImplementationOnce(
      async (_input, _callbacks, _signal, options) => {
        const id = options?.sessionIdOverride;
        if (!id) throw new Error("missing child session");
        await subStore.sessions.updateSessionMetadata(id, current => ({ ...current, projectRoot: replacement }), { projectRoot: replacement });
        return { text: "answer", toolCalls: [], route: "default", stopReason: "end_turn" };
      },
    );
    const result = await runner.spawn({
      title: "child", instructions: "work", projectRoot: root, toolScope: exactToolScope(["noop"]),
    }).finally(restore);
    expect(result.ok).toBe(false);
    expect(metadataIfReadable(subStore.sessions.readSessionMetadataStrict(result.childSessionId))).toMatchObject({
      projectRoot: replacement, subAgentTaskState: "TASK_STATE_SUBMITTED",
    });
  });

  it("keeps a generic waiting child resumable on the fallback after workspace removal", async () => {
    const removedRoot = join(tmpHome, "resume-removed-root");
    const fallbackRoot = join(tmpHome, "resume-fallback-root");
    mkdirSync(removedRoot, { recursive: true });
    mkdirSync(fallbackRoot, { recursive: true });

    let rootRegistered = true;
    const toolRegistry = new ToolRegistry();
    toolRegistry.register(noopTool("noop"));
    const subStore = makeSubStore();
    let releaseMailbox!: () => void;
    const mailboxPending = new Promise<void>((resolve) => {
      releaseMailbox = resolve;
    });
    const peekRecipientMailbox = vi.fn(async () => {
      await mailboxPending;
      return [] as A2AAgentMailboxEntry[];
    });
    const parentDeps = {
      ...buildLoopDeps(toolRegistry),
      getAdditionalDirectories: () => (rootRegistered ? [removedRoot] : []),
      getDefaultProject: () => ({
        projectRoot: fallbackRoot,
        projectName: "fallback",
        isDefault: true,
      }),
      isDefaultProjectRoot: (projectRoot: string) =>
        projectRoot === fallbackRoot,
      authorizeProject: (projectRoot: string, projectName?: string) =>
        rootRegistered && projectRoot === removedRoot
          ? {
              projectRoot: removedRoot,
              projectName: projectName ?? "removed",
              isDefault: false,
            }
          : null,
    };
    const runner = new SubAgentRunner({
      parentDeps,
      toolRegistry,
      subAgentMemoryManager: subStore,
      agentMessageBus: { peekRecipientMailbox } as never,
    });

    let restore = patchProvider(waitingSpawnProvider());
    let spawned: Awaited<ReturnType<SubAgentRunner["spawn"]>>;
    try {
      spawned = await runner.spawn({
        title: "resume removal race",
        instructions: "wait",
        toolScope: exactToolScope(["noop"]),
        maxRounds: 1,
        projectRoot: removedRoot,
        projectName: "removed",
      });
    } finally {
      restore();
    }
    expect(spawned.incomplete).toBe(true);

    const directoriesAtRuns: Array<readonly string[]> = [];
    const runTurnSpy = vi
      .spyOn(ConversationLoop.prototype, "runTurn")
      .mockImplementation(async function (this: ConversationLoop) {
        directoriesAtRuns.push(this.getTurnAdditionalDirectories());
        const firstResume = directoriesAtRuns.length === 1;
        return {
          text: firstResume ? "still waiting" : "safe",
          toolCalls: [],
          route: "default",
          stopReason: firstResume
            ? ("round-cap" as const)
            : ("end_turn" as const),
        };
      });
    restore = patchProvider(cleanSpawnProvider());
    let resumePromise:
      | Promise<Awaited<ReturnType<SubAgentRunner["resume"]>>>
      | undefined;

    try {
      resumePromise = runner.resume(
        spawned.childSessionId,
        "continue",
        "resume removal race",
      );
      await vi.waitFor(() =>
        expect(peekRecipientMailbox).toHaveBeenCalledTimes(1),
      );
      expect(runTurnSpy).not.toHaveBeenCalled();

      await expect(runner.detachSessionsFromProject(removedRoot)).resolves.toBe(
        1,
      );
      rootRegistered = false;
      expect(
        runner.revokeWorkspaceRoot(removedRoot, {
          globalScopeWasAuthorized: true,
        }),
      ).toMatchObject({
        activeChildrenVisited: 1,
      });

      releaseMailbox();
      const stillWaiting = await resumePromise;
      resumePromise = undefined;

      expect(stillWaiting).toMatchObject({
        ok: true,
        incomplete: true,
        stopReason: "round-cap",
        suspension: { reason: "budget" },
      });
      expect(runTurnSpy).toHaveBeenCalledTimes(1);
      expect(directoriesAtRuns[0]).toContain(fallbackRoot);
      expect(directoriesAtRuns[0]).not.toContain(removedRoot);
      expect(
        metadataIfReadable(subStore.sessions.readSessionMetadataStrict(spawned.childSessionId)),
      ).toMatchObject({
        projectRoot: undefined,
        subAgentTaskState: "TASK_STATE_INPUT_REQUIRED",
        subAgentSuspensionReason: "budget",
      });

      const completed = await runner.resume(
        spawned.childSessionId,
        "continue again",
        "resume removal race",
      );
      expect(completed).toMatchObject({ ok: true, stopReason: "end_turn" });
      expect(runTurnSpy).toHaveBeenCalledTimes(2);
      expect(directoriesAtRuns[1]).toContain(fallbackRoot);
      expect(directoriesAtRuns[1]).not.toContain(removedRoot);
      expect(
        metadataIfReadable(subStore.sessions.readSessionMetadataStrict(spawned.childSessionId)),
      ).toMatchObject({
        projectRoot: undefined,
        subAgentTaskState: "TASK_STATE_COMPLETED",
      });
      expect(
        (runner as unknown as { activeChildren: Map<string, unknown> })
          .activeChildren.size,
      ).toBe(0);
    } finally {
      releaseMailbox();
      await resumePromise?.catch(() => undefined);
      runTurnSpy.mockRestore();
      restore();
    }
  });

  it.each(["agent mailbox", "parent directive"])("retries a waiting child after a temporary %s read failure", async (source) => {
    const origin = "24f8c103-919c-4485-8be0-0fbf1e123dcf";
    const toolRegistry = new ToolRegistry();
    toolRegistry.register(noopTool("noop"));
    const subStore = makeSubStore();
    const namespace = openFeatureNamespace("subagent-messaging", undefined, { role: "ordinary" });
    const parentDirectiveMailbox = new ParentDirectiveMailbox(namespace);
    const peekRecipientMailbox = vi.fn(async (id: string) => [makeAgentMailboxEntry(id)]);
    const acknowledgeRecipientMailbox = vi.fn(async () => 1);
    const runner = new SubAgentRunner({
      parentDeps: buildLoopDeps(toolRegistry),
      toolRegistry,
      subAgentMemoryManager: subStore,
      agentMessageBus: { peekRecipientMailbox, acknowledgeRecipientMailbox } as never,
      parentDirectiveMailbox,
    });
    const restore = patchProvider(waitingSpawnProvider());
    const { childSessionId: id } = await runner.spawn({
      title: "waiting", instructions: "wait", toolScope: exactToolScope(["noop"]),
      maxRounds: 1, originSessionId: origin, spawnId: "original",
    }).finally(restore);
    const waiting = runner.getRunStatus(id, origin);
    const metadata = metadataIfReadable(subStore.sessions.readSessionMetadataStrict(id));
    const transcript = subStore.sessions.loadSession(id);
    expect(waiting?.taskState).toBe("TASK_STATE_INPUT_REQUIRED");
    await new ParentDirectiveMailbox(namespace).append({
      originSessionId: origin, childSessionId: id, text: "pending parent guidance",
    });
    const locked = Object.assign(new Error("temporary lock"), { code: "EBUSY" });
    if (source === "agent mailbox") peekRecipientMailbox.mockRejectedValueOnce(locked);
    else vi.spyOn(namespace, "readJson").mockRejectedValueOnce(locked);
    const acknowledge = vi.spyOn(parentDirectiveMailbox, "acknowledge");
    const provider = cleanSpawnProvider();
    const reset = patchProvider(provider);
    try {
      const failed = await runner.resume(id, "continue", "waiting", undefined, origin, "locked");
      expect(failed).toMatchObject({ ok: false, error: `sub-agent resume: ${source} read failed` });
      expect(failed.resumeRefusal).toBeUndefined();
      expect(provider.turnsServed).toBe(0);
      expect(runner.liveOriginSessionId(id)).toBeUndefined();
      expect(runner.getRunStatus(id, origin)).toEqual(waiting);
      expect(metadataIfReadable(subStore.sessions.readSessionMetadataStrict(id))).toEqual(metadata);
      expect(subStore.sessions.loadSession(id)).toEqual(transcript);
      expect(acknowledgeRecipientMailbox).not.toHaveBeenCalled();
      expect(acknowledge).not.toHaveBeenCalled();

      const result = await runner.resume(id, "continue", "waiting", undefined, origin, "retry");
      expect(result).toMatchObject({ ok: true, stopReason: "end_turn", childSessionId: id });
      expect(provider.turnsServed).toBe(1);
      expect(acknowledgeRecipientMailbox).toHaveBeenCalledTimes(1);
      expect(acknowledge).toHaveBeenCalledTimes(1);
      const delivered = JSON.stringify(subStore.sessions.loadSession(id));
      expect(delivered.match(/pending parent guidance/g)).toHaveLength(1);
      expect(delivered.match(/idle sibling guidance/g)).toHaveLength(1);
      expect(metadataIfReadable(subStore.sessions.readSessionMetadataStrict(id))?.budgetResumeCount).toBe(1);
    } finally {
      reset();
    }
  });

  it("joins an idle sibling mailbox into resume and acknowledges only after end-turn commit", async () => {
    const originSessionId = "24f8c103-919c-4485-8be0-0fbf1e123dcf";
    const toolRegistry = new ToolRegistry();
    toolRegistry.register(noopTool("noop"));
    const subStore = makeSubStore();
    let mailboxEntry: A2AAgentMailboxEntry | undefined;
    const peekRecipientMailbox = vi.fn(
      async (recipientChildSessionId: string) => {
        expect(
          metadataIfReadable(subStore.sessions.readSessionMetadataStrict(recipientChildSessionId))
            ?.subAgentTaskState,
        ).toBe("TASK_STATE_INPUT_REQUIRED");
        return mailboxEntry ? [mailboxEntry] : [];
      },
    );
    const acknowledgeRecipientMailbox = vi.fn(
      async (
        recipientChildSessionId: string,
        entries: readonly A2AAgentMailboxEntry[],
      ) => {
        expect(
          metadataIfReadable(subStore.sessions.readSessionMetadataStrict(recipientChildSessionId))
            ?.subAgentTaskState,
        ).toBe("TASK_STATE_COMPLETED");
        return entries.length;
      },
    );
    const runner = new SubAgentRunner({
      parentDeps: buildLoopDeps(toolRegistry),
      toolRegistry,
      subAgentMemoryManager: subStore,
      agentMessageBus: {
        peekRecipientMailbox,
        acknowledgeRecipientMailbox,
      } as never,
    });

    let restore = patchProvider(waitingSpawnProvider());
    const spawned = await runner.spawn({
      title: "mailbox-recipient",
      instructions: "wait",
      toolScope: exactToolScope(["noop"]),
      maxRounds: 1,
      originSessionId,
    });
    restore();
    mailboxEntry = makeAgentMailboxEntry(spawned.childSessionId);
    const waitingMeta = metadataIfReadable(subStore.sessions.readSessionMetadataStrict(spawned.childSessionId))!;
    await subStore.sessions.saveSessionMetadata(spawned.childSessionId, {
      ...waitingMeta,
      subAgentTaskState: "TASK_STATE_INPUT_REQUIRED",
      subAgentSuspensionReason: "question",
      subAgentSuspensionPrompt: "Which option?",
    });

    let observedOptions:
      | {
          initialGuidance?: string;
          approvalReasonPrefix?: string;
          a2aCausalContext?: unknown;
        }
      | undefined;
    restore = patchProvider(cleanSpawnProvider());
    const originalRunTurn = ConversationLoop.prototype.runTurn;
    const runTurnSpy = vi
      .spyOn(ConversationLoop.prototype, "runTurn")
      .mockImplementation(function (
        this: ConversationLoop,
        ...args: Parameters<typeof originalRunTurn>
      ) {
        observedOptions = args[3];
        expect(acknowledgeRecipientMailbox).not.toHaveBeenCalled();
        return originalRunTurn.apply(this, args);
      });
    let resumed;
    try {
      resumed = await runner.resume(
        spawned.childSessionId,
        "continue",
        "mailbox-recipient",
        undefined,
        originSessionId,
        undefined,
        true,
      );
    } finally {
      runTurnSpy.mockRestore();
      restore();
    }

    expect(resumed.stopReason).toBe("end_turn");
    expect(observedOptions).toMatchObject({
      initialGuidance: mailboxEntry.formattedText,
      approvalReasonPrefix: "[Sub-Agent: multiple sources]",
      a2aCausalContext: {
        kind: "a2a-causal-hop",
        version: 1,
        originSessionId,
        recipientChildSessionId: spawned.childSessionId,
        hopCount: 3,
      },
    });
    expect(peekRecipientMailbox).toHaveBeenCalledWith(spawned.childSessionId);
    expect(acknowledgeRecipientMailbox).toHaveBeenCalledWith(
      spawned.childSessionId,
      [mailboxEntry],
    );
    expect(
      JSON.stringify(subStore.sessions.loadSession(spawned.childSessionId)),
    ).toContain("idle sibling guidance");
  });

  it.each(["round-cap", "interrupted", "stream-error"] as const)(
    "retains idle sibling mailbox delivery when resume stops with %s",
    async (stopReason) => {
      const originSessionId = "24f8c103-919c-4485-8be0-0fbf1e123dcf";
      const toolRegistry = new ToolRegistry();
      toolRegistry.register(noopTool("noop"));
      const subStore = makeSubStore();
      let mailboxEntry: A2AAgentMailboxEntry | undefined;
      const acknowledgeRecipientMailbox = vi.fn(async () => 1);
      const runner = new SubAgentRunner({
        parentDeps: buildLoopDeps(toolRegistry),
        toolRegistry,
        subAgentMemoryManager: subStore,
        agentMessageBus: {
          peekRecipientMailbox: vi.fn(async () =>
            mailboxEntry ? [mailboxEntry] : [],
          ),
          acknowledgeRecipientMailbox,
        } as never,
      });

      let restore = patchProvider(waitingSpawnProvider());
      const spawned = await runner.spawn({
        title: "mailbox-retain",
        instructions: "wait",
        toolScope: exactToolScope(["noop"]),
        maxRounds: 1,
        originSessionId,
      });
      restore();
      mailboxEntry = makeAgentMailboxEntry(
        spawned.childSessionId,
        "message-retain-" + stopReason,
      );

      restore = patchProvider(cleanSpawnProvider());
      const runTurnSpy = vi
        .spyOn(ConversationLoop.prototype, "runTurn")
        .mockResolvedValue({
          text: "resume stopped",
          toolCalls: [],
          stopReason,
        } as never);
      try {
        await runner.resume(
          spawned.childSessionId,
          "continue",
          "mailbox-retain",
          undefined,
          originSessionId,
          undefined,
          true,
        );
      } finally {
        runTurnSpy.mockRestore();
        restore();
      }

      expect(acknowledgeRecipientMailbox).not.toHaveBeenCalled();
    },
  );

  it("rejects invalid question answers without consuming the wait, then accepts a valid answer", async () => {
    const { subStore, runner } = makeNoopRunner();

    let restore = patchProvider(waitingSpawnProvider());
    const spawn = await runner.spawn({
      title: "question-validation",
      instructions: "wait",
      toolScope: exactToolScope(["noop"]),
      maxRounds: 1,
    });
    restore();
    const meta = metadataIfReadable(subStore.sessions.readSessionMetadataStrict(spawn.childSessionId))!;
    await subStore.sessions.saveSessionMetadata(spawn.childSessionId, {
      ...meta,
      subAgentTaskState: "TASK_STATE_INPUT_REQUIRED",
      subAgentSuspensionReason: "question",
      subAgentSuspensionPrompt: "Which option?",
    });
    const waiting = metadataIfReadable(subStore.sessions.readSessionMetadataStrict(spawn.childSessionId))!;

    const guard = new ScriptedProvider(endTurnScript("MUST-NOT-RUN"));
    restore = patchProvider(guard);
    try {
      for (const invalidAnswer of ["", "x".repeat(9_000)]) {
        const rejected = await runner.resume(
          spawn.childSessionId,
          invalidAnswer,
          "question-validation",
        );
        expect(rejected).toMatchObject({
          ok: false,
          turnCount: 0,
          error: expect.stringContaining("question answer must be non-empty"),
        });
        expect(
          metadataIfReadable(subStore.sessions.readSessionMetadataStrict(spawn.childSessionId)),
        ).toMatchObject({
          subAgentTaskState: "TASK_STATE_INPUT_REQUIRED",
          subAgentSuspensionReason: "question",
          subAgentSuspensionPrompt: "Which option?",
          budgetResumeCount: waiting.budgetResumeCount,
          questionAnswerCount: waiting.questionAnswerCount,
          cumulativeRounds: waiting.cumulativeRounds,
        });
      }
      expect(guard.turnsServed).toBe(0);
    } finally {
      restore();
    }

    const answerProvider = cleanSpawnProvider();
    restore = patchProvider(answerProvider);
    try {
      const accepted = await runner.resume(
        spawn.childSessionId,
        "Use option A",
        "question-validation",
      );
      expect(accepted.ok).toBe(true);
      expect(answerProvider.turnsServed).toBe(1);
    } finally {
      restore();
    }
  });

  it("masks a question answer and gates an always-allow tool under parent provenance", async () => {
    const originSessionId = "661d4a3c-a12f-4467-891e-c60b08cb5472";
    const execute = vi.fn(async () => ({ output: "ran", isError: false }));
    const toolRegistry = new ToolRegistry();
    toolRegistry.register(
      createDynamicTool({
        name: "question_probe",
        description: "question answer security probe",
        source: "builtin",
        category: "meta",
        modelVisible: true,
        decisionOverride: "always-allow-with-audit",
        isReadOnly: () => true,
        jsonSchema: { type: "object", properties: {} },
        execute,
      }),
    );
    const contents = makeMockWebContents();
    const approvalGate = new ApprovalGate(testSurface(contents));
    approvalGates.push(approvalGate);
    const requestAndWait = vi.spyOn(approvalGate, "requestAndWait");
    contents.send.mockImplementation((channel: string, request: ApprovalRequest) => {
      if (channel !== IPC_APPROVAL_REQUEST) return;
      queueMicrotask(() => approvalGate.resolveFromDesktopRenderer(request.id, {
        requestId: request.id, choice: "deny-once", nonce: request.nonce, hmac: request.hmac,
      }, testSurface(contents)));
    });
    const parentDeps = {
      ...buildLoopDeps(toolRegistry),
      permissionManager: new PermissionManager(join(tmpHome, "question-security-permissions.json")),
      approvalGate,
    };
    const subStore = makeSubStore();
    const runner = new SubAgentRunner({
      parentDeps,
      toolRegistry,
      subAgentMemoryManager: subStore,
    });

    let restore = patchProvider(
      new ScriptedProvider([
        [
          {
            type: "tool_call",
            id: "spawn-probe",
            name: "question_probe",
            input: {},
          },
          { type: "message_complete", stopReason: "tool_use" },
        ],
      ]),
    );
    const spawn = await runner.spawn({
      title: "question-security",
      instructions: "wait",
      toolScope: exactToolScope(["question_probe"]),
      maxRounds: 1,
      originSessionId,
    });
    restore();
    const meta = metadataIfReadable(subStore.sessions.readSessionMetadataStrict(spawn.childSessionId))!;
    await subStore.sessions.saveSessionMetadata(spawn.childSessionId, {
      ...meta,
      subAgentTaskState: "TASK_STATE_INPUT_REQUIRED",
      subAgentSuspensionReason: "question",
      subAgentSuspensionPrompt: "Provide the value",
    });
    execute.mockClear();
    requestAndWait.mockClear();

    const resumeProvider = new ScriptedProvider([
      [
        {
          type: "tool_call",
          id: "resume-probe",
          name: "question_probe",
          input: {},
        },
        { type: "message_complete", stopReason: "tool_use" },
      ],
      [
        { type: "text_delta", text: "denial observed" },
        { type: "message_complete", stopReason: "end_turn" },
      ],
    ]);
    const secret = "ghp_" + "a".repeat(24);
    restore = patchProvider(resumeProvider);
    try {
      const resumed = await turnExtensionPolicyContext.run({ allowExternalHooks: true, start: { startedBy: "message", answers: "person" } }, () => runner.resume(
        spawn.childSessionId,
        "Use " + secret,
        "question-security",
        undefined,
        originSessionId,
      ));
      expect(resumed.ok).toBe(true);
    } finally {
      restore();
    }

    expect(execute).not.toHaveBeenCalled();
    expect(requestAndWait).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: expect.stringContaining("[Sub-Agent: parent]"),
        trustOrigin: "agent-message",
      }),
    );
    const providerInput = JSON.stringify(resumeProvider.observedMessages);
    expect(providerInput).toContain("[REDACTED:TOKEN]");
    expect(providerInput).not.toContain(secret);
    const transcript = runner.getPersistedTranscript({
      originSessionId,
      childSessionId: spawn.childSessionId,
    });
    expect(transcript.ok).toBe(true);
    if (transcript.ok) {
      const persisted = JSON.stringify(transcript.messages);
      expect(persisted).toContain("[REDACTED:TOKEN]");
      expect(persisted).not.toContain(secret);
    }
  });

  it("counts question answers separately from the budget-resume ceiling", async () => {
    const { subStore, runner } = makeNoopRunner();

    let restore = patchProvider(waitingSpawnProvider());
    const spawn = await runner.spawn({
      title: "question-counter",
      instructions: "do",
      toolScope: exactToolScope(["noop"]),
      maxRounds: 2,
    });
    restore();

    const meta = metadataIfReadable(subStore.sessions.readSessionMetadataStrict(spawn.childSessionId))!;
    await subStore.sessions.saveSessionMetadata(spawn.childSessionId, {
      ...meta,
      budgetResumeCount: 3,
      questionAnswerCount: 4,
      resumeCount: 3,
      subAgentTaskState: "TASK_STATE_INPUT_REQUIRED",
      subAgentSuspensionReason: "question",
    });

    const resumeProvider = cleanSpawnProvider();
    restore = patchProvider(resumeProvider);
    try {
      const onLinked = vi.fn();
      const resumed = await runner.resume(
        spawn.childSessionId,
        "the answer",
        "question-counter",
        { onLinked },
      );
      expect(resumed.ok).toBe(true);
      expect(resumeProvider.turnsServed).toBe(1);
      expect(onLinked).toHaveBeenCalledWith({
        childSessionId: spawn.childSessionId,
      });
    } finally {
      restore();
    }

    const updated = metadataIfReadable(subStore.sessions.readSessionMetadataStrict(spawn.childSessionId))!;
    expect(updated.budgetResumeCount).toBe(3);
    expect(updated.resumeCount).toBe(3);
    expect(updated.questionAnswerCount).toBe(5);
    expect(updated.subAgentTaskState).toBe("TASK_STATE_COMPLETED");
    expect(updated.subAgentSuspensionReason).toBeUndefined();
  });

  it.each(["stream-error", "context-error"] as const)(
    "projects a non-throwing resume %s as FAILED and keeps counters unchanged",
    async (stopReason) => {
      const originSessionId = "f9f1d720-0ad9-4da0-888f-1cade207363b";
      const toolRegistry = new ToolRegistry();
      toolRegistry.register(noopTool("noop"));
      const subStore = makeSubStore();
      const runner = new SubAgentRunner({
        parentDeps: buildLoopDeps(toolRegistry),
        toolRegistry,
        subAgentMemoryManager: subStore,
      });

      let restore = patchProvider(waitingSpawnProvider());
      const spawn = await runner.spawn({
        title: `resume-${stopReason}`,
        instructions: "wait",
        toolScope: exactToolScope(["noop"]),
        maxRounds: 2,
        originSessionId,
      });
      restore();
      const before = metadataIfReadable(subStore.sessions.readSessionMetadataStrict(spawn.childSessionId))!;

      restore = patchProvider(cleanSpawnProvider());
      const runTurnSpy = vi
        .spyOn(ConversationLoop.prototype, "runTurn")
        .mockResolvedValue({
          text: "",
          toolCalls: [],
          route: "default",
          stopReason,
        });
      try {
        const resumed = await runner.resume(
          spawn.childSessionId,
          "continue",
          `resume-${stopReason}`,
          undefined,
          originSessionId,
        );
        expect(resumed).toMatchObject({
          ok: false,
          error: `sub-agent resume stopped with ${stopReason}`,
          stopReason,
          turnCount: 0,
        });
        expect(
          runner.getRunStatus(spawn.childSessionId, originSessionId),
        ).toMatchObject({
          status: "error",
          taskState: "TASK_STATE_FAILED",
          error: `sub-agent resume stopped with ${stopReason}`,
        });
        expect(
          metadataIfReadable(subStore.sessions.readSessionMetadataStrict(spawn.childSessionId)),
        ).toMatchObject({
          budgetResumeCount: before.budgetResumeCount,
          questionAnswerCount: before.questionAnswerCount,
          cumulativeRounds: before.cumulativeRounds,
          subAgentTaskState: "TASK_STATE_FAILED",
          subAgentSuspensionReason: undefined,
        });
      } finally {
        runTurnSpy.mockRestore();
        restore();
      }
    },
  );
  it("refuses a resume when cumulativeRounds >= the cumulative ceiling (no turn run)", async () => {
    const { subStore, runner } = makeNoopRunner();

    const restore = patchProvider(waitingSpawnProvider());
    const spawn = await runner.spawn({
      title: "ceiling",
      instructions: "do",
      toolScope: exactToolScope(["noop"]),
      maxRounds: 2,
    });
    restore();
    const resumeId = spawn.childSessionId;
    const meta = metadataIfReadable(subStore.sessions.readSessionMetadataStrict(resumeId))!;
    await subStore.sessions.saveSessionMetadata(resumeId, {
      ...meta,
      cumulativeRounds: 240,
    });

    const guard = new ScriptedProvider(endTurnScript("SHOULD NOT RUN"));
    const restore2 = patchProvider(guard);
    try {
      const resumed = await runner.resume(resumeId, "continue", "ceiling");
      expect(resumed.ok).toBe(false);
      expect(resumed.resumeRefusal).toBe("exhausted");
      expect(guard.turnsServed).toBe(0);
    } finally {
      restore2();
    }
  });

  it("caps a near-ceiling resume to the remaining round and waiting adds no extra rounds", async () => {
    const { subStore, runner } = makeNoopRunner();

    let restore = patchProvider(waitingSpawnProvider());
    const spawn = await runner.spawn({
      title: "near-ceiling",
      instructions: "do",
      toolScope: exactToolScope(["noop"]),
      maxRounds: 2,
    });
    restore();

    const resumeId = spawn.childSessionId;
    const meta = metadataIfReadable(subStore.sessions.readSessionMetadataStrict(resumeId))!;
    await subStore.sessions.saveSessionMetadata(resumeId, {
      ...meta,
      budgetResumeCount: 0,
      questionAnswerCount: 4,
      resumeCount: 0,
      cumulativeRounds: 239,
    });

    let observedMaxRounds: number | undefined;
    const originalRunTurn = ConversationLoop.prototype.runTurn;
    restore = patchProvider(cleanSpawnProvider());
    const runTurnSpy = vi
      .spyOn(ConversationLoop.prototype, "runTurn")
      .mockImplementation(
        async (...args: Parameters<typeof originalRunTurn>) => {
          const callbacks = args[1] as
            | {
                onAssistantRound?: (round: {
                  thought?: string;
                  text: string;
                }) => void;
              }
            | undefined;
          observedMaxRounds = (args[3] as { maxRounds?: number } | undefined)
            ?.maxRounds;
          callbacks?.onAssistantRound?.({ text: "last allowed round" });
          return {
            text: "partial at cumulative ceiling",
            toolCalls: [],
            stopReason: "round-cap",
          } as unknown as Awaited<ReturnType<typeof originalRunTurn>>;
        },
      );

    try {
      const waiting = await runner.resume(resumeId, "continue", "near-ceiling");
      expect(waiting.ok).toBe(true);
      expect(waiting.turnCount).toBe(1);
      expect(waiting.stopReason).toBe("round-cap");
      expect(waiting.suspension).toMatchObject({ reason: "budget", resumeId });
      expect(observedMaxRounds).toBe(1);

      const atCeiling = metadataIfReadable(subStore.sessions.readSessionMetadataStrict(resumeId))!;
      expect(atCeiling.cumulativeRounds).toBe(240);
      expect(atCeiling.budgetResumeCount).toBe(1);
      expect(atCeiling.resumeCount).toBe(1);
      expect(atCeiling.questionAnswerCount).toBe(4);

      const refused = await runner.resume(
        resumeId,
        "continue again",
        "near-ceiling",
      );
      expect(refused.ok).toBe(false);
      expect(refused.resumeRefusal).toBe("exhausted");
      expect(refused.turnCount).toBe(0);
      expect(runTurnSpy).toHaveBeenCalledTimes(1);
      expect(metadataIfReadable(subStore.sessions.readSessionMetadataStrict(resumeId))?.cumulativeRounds).toBe(
        240,
      );
    } finally {
      runTurnSpy.mockRestore();
      restore();
    }
  });

  it("treats a round-cap segment as having consumed its parent directive", async () => {
    // A concluded round-capped segment acknowledges its directive so later resumes do not replay it.
    const originSessionId = "0d5778ef-74e6-4d32-8936-a88d06a3d2b7";
    const toolRegistry = new ToolRegistry();
    toolRegistry.register(noopTool("noop"));
    const subStore = makeSubStore();
    const mailbox = new ParentDirectiveMailbox(
      openFeatureNamespace("0d5778ef-74e6-4d32-8936-a88d06a3d2b7", undefined, { role: "ordinary" }),
    );
    const runner = new SubAgentRunner({
      parentDeps: buildLoopDeps(toolRegistry),
      toolRegistry,
      subAgentMemoryManager: subStore,
      parentDirectiveMailbox: mailbox,
    });

    let restore = patchProvider(waitingSpawnProvider());
    const spawn = await runner.spawn({
      title: "guided",
      instructions: "do",
      toolScope: exactToolScope(["noop"]),
      maxRounds: 2,
      originSessionId,
    });
    restore();
    const resumeId = spawn.childSessionId;

    const stored = await mailbox.append({
      originSessionId,
      childSessionId: resumeId,
      text: "[Host] the parent asks you to narrow the scope",
    });
    expect(stored.ok).toBe(true);

    const guidancePerResume: Array<string | undefined> = [];
    const originalRunTurn = ConversationLoop.prototype.runTurn;
    restore = patchProvider(cleanSpawnProvider());
    const runTurnSpy = vi
      .spyOn(ConversationLoop.prototype, "runTurn")
      .mockImplementation(
        async (...args: Parameters<typeof originalRunTurn>) => {
          guidancePerResume.push(
            (args[3] as { initialGuidance?: string } | undefined)?.initialGuidance,
          );
          return {
            text: "partial work",
            toolCalls: [],
            stopReason: "round-cap",
          } as unknown as Awaited<ReturnType<typeof originalRunTurn>>;
        },
      );

    try {
      const first = await runner.resume(
        resumeId,
        "continue",
        "guided",
        undefined,
        originSessionId,
      );
      expect(first).toMatchObject({
        ok: true,
        stopReason: "round-cap",
        suspension: { reason: "budget" },
      });
      expect(guidancePerResume[0]).toContain("narrow the scope");
      expect(await mailbox.peek(resumeId, originSessionId)).toHaveLength(0);

      const second = await runner.resume(
        resumeId,
        "continue again",
        "guided",
        undefined,
        originSessionId,
      );
      expect(second.ok).toBe(true);
      expect(runTurnSpy).toHaveBeenCalledTimes(2);
      expect(guidancePerResume[1] ?? "").not.toContain("narrow the scope");
    } finally {
      runTurnSpy.mockRestore();
      restore();
    }
  });

  it("does not acknowledge a parent directive when the segment never concluded", async () => {
    // Interrupted segments did not conclude and must not acknowledge their directives.
    const originSessionId = "7ee34789-8f56-4296-8361-8fdc94b7a3e1";
    const toolRegistry = new ToolRegistry();
    toolRegistry.register(noopTool("noop"));
    const subStore = makeSubStore();
    const mailbox = new ParentDirectiveMailbox(
      openFeatureNamespace("7ee34789-8f56-4296-8361-8fdc94b7a3e1", undefined, { role: "ordinary" }),
    );
    const runner = new SubAgentRunner({
      parentDeps: buildLoopDeps(toolRegistry),
      toolRegistry,
      subAgentMemoryManager: subStore,
      parentDirectiveMailbox: mailbox,
    });

    let restore = patchProvider(waitingSpawnProvider());
    const spawn = await runner.spawn({
      title: "guided-failure",
      instructions: "do",
      toolScope: exactToolScope(["noop"]),
      maxRounds: 2,
      originSessionId,
    });
    restore();
    const resumeId = spawn.childSessionId;
    await mailbox.append({
      originSessionId,
      childSessionId: resumeId,
      text: "[Host] the parent asks you to narrow the scope",
    });
    const acknowledge = vi.spyOn(mailbox, "acknowledge");

    const originalRunTurn = ConversationLoop.prototype.runTurn;
    restore = patchProvider(cleanSpawnProvider());
    const runTurnSpy = vi
      .spyOn(ConversationLoop.prototype, "runTurn")
      .mockResolvedValue({
        text: "stopped mid-flight",
        toolCalls: [],
        stopReason: "interrupted",
      } as unknown as Awaited<ReturnType<typeof originalRunTurn>>);

    try {
      const failed = await runner.resume(
        resumeId,
        "continue",
        "guided-failure",
        undefined,
        originSessionId,
      );
      expect(failed.ok).toBe(false);
      expect(acknowledge).not.toHaveBeenCalled();
    } finally {
      acknowledge.mockRestore();
      runTurnSpy.mockRestore();
      restore();
    }
  });

  it("scales the cumulative ceiling to 4× the CONFIGURED budget, so it never binds below it", async () => {
    const toolRegistry = new ToolRegistry();
    toolRegistry.register(noopTool("noop"));
    const subStore = makeSubStore();
    const parentDeps = {
      ...buildLoopDeps(toolRegistry),
      settingsService: {
        get: (key: string) =>
          key === "chat" ? { subAgentMaxRounds: 500 } : fakeLlmSettings(),
        getSecret: () => "test-key",
      },
    } as unknown as ConstructorParameters<typeof SubAgentRunner>[0]["parentDeps"];
    const runner = new SubAgentRunner({
      parentDeps,
      toolRegistry,
      subAgentMemoryManager: subStore,
    });

    let restore = patchProvider(waitingSpawnProvider());
    const spawn = await runner.spawn({
      title: "scaled-ceiling",
      instructions: "do",
      toolScope: exactToolScope(["noop"]),
      maxRounds: 2,
    });
    restore();

    const resumeId = spawn.childSessionId;
    const meta = metadataIfReadable(subStore.sessions.readSessionMetadataStrict(resumeId))!;
    // The cumulative ceiling scales with the configured budget rather than a fixed default.
    await subStore.sessions.saveSessionMetadata(resumeId, {
      ...meta,
      budgetResumeCount: 0,
      questionAnswerCount: 0,
      resumeCount: 0,
      cumulativeRounds: 240,
    });

    const originalRunTurn = ConversationLoop.prototype.runTurn;
    restore = patchProvider(cleanSpawnProvider());
    const runTurnSpy = vi
      .spyOn(ConversationLoop.prototype, "runTurn")
      .mockResolvedValue({
        text: "kept going past the old ceiling",
        toolCalls: [],
        stopReason: "round-cap",
      } as unknown as Awaited<ReturnType<typeof originalRunTurn>>);

    try {
      const resumed = await runner.resume(resumeId, "continue", "scaled-ceiling");
      expect(resumed.resumeRefusal).toBeUndefined();
      expect(resumed.ok).toBe(true);
      expect(runTurnSpy).toHaveBeenCalledTimes(1);

      const afterRun = metadataIfReadable(subStore.sessions.readSessionMetadataStrict(resumeId))!;
      await subStore.sessions.saveSessionMetadata(resumeId, {
        ...afterRun,
        cumulativeRounds: 2000,
      });
      const refused = await runner.resume(resumeId, "continue", "scaled-ceiling");
      expect(refused.ok).toBe(false);
      expect(refused.resumeRefusal).toBe("exhausted");
      expect(runTurnSpy).toHaveBeenCalledTimes(1);
    } finally {
      runTurnSpy.mockRestore();
      restore();
    }
  });

  it("accounts assistant rounds completed before a spawn throws", async () => {
    const { subStore, runner } = makeNoopRunner();

    const originalRunTurn = ConversationLoop.prototype.runTurn;
    const restore = patchProvider(cleanSpawnProvider());
    const runTurnSpy = vi
      .spyOn(ConversationLoop.prototype, "runTurn")
      .mockImplementation(
        async (...args: Parameters<typeof originalRunTurn>) => {
          const callbacks = args[1] as
            | {
                onAssistantRound?: (round: {
                  thought?: string;
                  text: string;
                }) => void;
              }
            | undefined;
          callbacks?.onAssistantRound?.({ text: "completed before failure" });
          throw new Error("partial spawn failure");
        },
      );

    let spawn: Awaited<ReturnType<SubAgentRunner["spawn"]>>;
    try {
      spawn = await runner.spawn({
        title: "partial-spawn",
        instructions: "do",
        toolScope: exactToolScope(["noop"]),
        maxRounds: 3,
      });
    } finally {
      runTurnSpy.mockRestore();
      restore();
    }

    expect(spawn.ok).toBe(false);
    expect(spawn.turnCount).toBe(1);
    expect(spawn.error).toContain("partial spawn failure");
    expect(metadataIfReadable(subStore.sessions.readSessionMetadataStrict(spawn.childSessionId))).toMatchObject({
      budgetResumeCount: 0,
      questionAnswerCount: 0,
      resumeCount: 0,
      cumulativeRounds: 1,
    });
  });

  it("accounts partial-failure rounds without merging budget and question counters", async () => {
    const { subStore, runner } = makeNoopRunner();

    let restore = patchProvider(waitingSpawnProvider());
    const spawn = await runner.spawn({
      title: "partial-resume",
      instructions: "do",
      toolScope: exactToolScope(["noop"]),
      maxRounds: 2,
    });
    restore();

    const resumeId = spawn.childSessionId;
    const meta = metadataIfReadable(subStore.sessions.readSessionMetadataStrict(resumeId))!;
    await subStore.sessions.saveSessionMetadata(resumeId, {
      ...meta,
      budgetResumeCount: 1,
      questionAnswerCount: 7,
      resumeCount: 1,
      cumulativeRounds: 10,
      subAgentTaskState: "TASK_STATE_INPUT_REQUIRED",
      subAgentSuspensionReason: "question",
    });

    const originalRunTurn = ConversationLoop.prototype.runTurn;
    restore = patchProvider(cleanSpawnProvider());
    const runTurnSpy = vi
      .spyOn(ConversationLoop.prototype, "runTurn")
      .mockImplementation(
        async (...args: Parameters<typeof originalRunTurn>) => {
          const callbacks = args[1] as
            | {
                onAssistantRound?: (round: {
                  thought?: string;
                  text: string;
                }) => void;
              }
            | undefined;
          callbacks?.onAssistantRound?.({
            text: "completed before resume failure",
          });
          throw new Error("partial resume failure");
        },
      );

    let resumed: Awaited<ReturnType<SubAgentRunner["resume"]>>;
    try {
      resumed = await runner.resume(
        resumeId,
        "answer the child",
        "partial-resume",
      );
    } finally {
      runTurnSpy.mockRestore();
      restore();
    }

    expect(resumed.ok).toBe(false);
    expect(resumed.turnCount).toBe(1);
    expect(resumed.error).toContain("partial resume failure");
    expect(metadataIfReadable(subStore.sessions.readSessionMetadataStrict(resumeId))).toMatchObject({
      budgetResumeCount: 1,
      questionAnswerCount: 7,
      resumeCount: 1,
      cumulativeRounds: 11,
    });
  });
  it("fail-closes a second concurrent resume of the same session (one runs, one rejected, one transition sequence)", async () => {
    const { subStore, runner } = makeNoopRunner();

    let restore = patchProvider(waitingSpawnProvider());
    const spawn = await runner.spawn({
      title: "concurrent",
      instructions: "do",
      toolScope: exactToolScope(["noop"]),
      maxRounds: 2,
    });
    restore();
    const resumeId = spawn.childSessionId;
    expect(metadataIfReadable(subStore.sessions.readSessionMetadataStrict(resumeId))).toMatchObject({
      subAgentTaskState: "TASK_STATE_INPUT_REQUIRED",
      subAgentSuspensionReason: "budget",
    });

    // Hold provider work until concurrent resume ownership attempts overlap.
    const providerStarted = deferred<void>();
    const releaseProvider = deferred<void>();
    const slowProvider: LLMProvider = {
      vendor: "openai",
      async *streamTurn() {
        providerStarted.resolve();
        await releaseProvider.promise;
        yield { type: "text_delta", text: "resumed" } as StreamEvent;
        yield {
          type: "message_complete",
          stopReason: "end_turn",
        } as StreamEvent;
      },
    };
    restore = patchProvider(slowProvider);
    const writes: unknown[] = [];
    const update = subStore.sessions.updateSessionMetadata.bind(subStore.sessions);
    const saveSpy = vi.spyOn(subStore.sessions, "updateSessionMetadata").mockImplementation((id, edit, options) =>
      update(id, current => {
        const next = edit(current);
        writes.push(next);
        return next;
      }, options),
    );
    try {
      const attempts = [
        runner.resume(resumeId, "continue A", "concurrent"),
        runner.resume(resumeId, "continue B", "concurrent"),
      ];
      await providerStarted.promise;
      releaseProvider.resolve();
      const [a, b] = await Promise.all(attempts);
      const oks = [a, b].filter((r) => r.ok);
      const rejected = [a, b].filter((r) => !r.ok);
      expect(oks).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect(rejected[0].error).toMatch(/already in flight/i);
      expect(saveSpy).toHaveBeenCalledTimes(2);
      expect(writes[0]).toMatchObject({
        subAgentTaskState: "TASK_STATE_WORKING",
        subAgentSuspensionReason: undefined,
      });
      expect(writes[1]).toMatchObject({
        subAgentTaskState: "TASK_STATE_COMPLETED",
        subAgentSuspensionReason: undefined,
      });
    } finally {
      releaseProvider.resolve();
      saveSpy.mockRestore();
      restore();
    }
    expect(metadataIfReadable(subStore.sessions.readSessionMetadataStrict(resumeId))).toMatchObject({
      resumeCount: 1,
      budgetResumeCount: 1,
      subAgentTaskState: "TASK_STATE_COMPLETED",
      subAgentSuspensionReason: undefined,
    });

    const terminalGuard = cleanSpawnProvider();
    const onLinked = vi.fn();
    restore = patchProvider(terminalGuard);
    try {
      const retry = await runner.resume(
        resumeId,
        "must not run",
        "concurrent",
        { onLinked },
      );
      expect(retry.ok).toBe(false);
      expect(retry.error).toMatch(/not in INPUT_REQUIRED|already terminal/i);
      // Structural refusal must suppress retry guidance for the same child ID.
      expect(retry.resumeRefusal).toBe("invalid");
      expect(terminalGuard.turnsServed).toBe(0);
      expect(onLinked).not.toHaveBeenCalled();
      expect(metadataIfReadable(subStore.sessions.readSessionMetadataStrict(resumeId))).toMatchObject({
        subAgentTaskState: "TASK_STATE_COMPLETED",
        subAgentSuspensionReason: undefined,
      });
    } finally {
      restore();
    }
  });

  it("composes concurrent background resume handles without aliasing or duplicate parent delivery", async () => {
    const originSessionId = "17e963b9-1924-4e4b-831f-53d99eac112a";
    const toolRegistry = new ToolRegistry();
    toolRegistry.register(noopTool("noop"));
    const subStore = makeSubStore();
    const deliverToParent = vi.fn(async () => ({
      ok: true as const,
      disposition: "mailbox" as const,
      messageId: "winner-message",
    }));
    const runner = new SubAgentRunner({
      parentDeps: buildLoopDeps(toolRegistry),
      toolRegistry,
      subAgentMemoryManager: subStore,
      messageBus: { deliverToParent } as never,
    });

    let restore = patchProvider(waitingSpawnProvider());
    const spawn = await runner.spawn({
      title: "background-resume",
      instructions: "wait",
      toolScope: exactToolScope(["noop"]),
      maxRounds: 2,
      originSessionId,
    });
    restore();

    const started = deferred<void>();
    const winnerGate = deferred<void>();
    const blockingProvider: LLMProvider = {
      vendor: "openai",
      async *streamTurn(): AsyncIterable<StreamEvent> {
        started.resolve();
        await winnerGate.promise;
        yield { type: "text_delta", text: "winner completed" };
        yield { type: "message_complete", stopReason: "end_turn" };
      },
    };
    restore = patchProvider(blockingProvider);
    const events: AgentSpawnEvent[] = [];
    const backgroundCompletions: Promise<void>[] = [];
    const tool = createAgentSpawnTool({
      getRunner: () => runner,
      emit: (event) => events.push(event),
      _onBackgroundCompletionForTest: (completion) => backgroundCompletions.push(completion),
    });
    const toolContext = {
      cwd: process.cwd(),
      extraAllowedDirectories: [],
      metadata: {
        sessionId: originSessionId,
        spawnDepth: 0,
        supportsA2AParentDelivery: true,
      },
    };
    const originalLoadSession = ConversationLoop.prototype.loadSession;
    const loadStarted = deferred<void>();
    const loadGate = deferred<void>();
    const loadSession = vi.spyOn(ConversationLoop.prototype, "loadSession")
      .mockImplementationOnce(async function (
        this: ConversationLoop,
        ...args: Parameters<typeof originalLoadSession>
      ) {
        loadStarted.resolve();
        await loadGate.promise;
        return originalLoadSession.apply(this, args);
      });

    let handleReturned = false;
    const winnerRequest = tool.execute(
      {
        title: "background-resume",
        instructions: "continue",
        resumeId: spawn.childSessionId,
        background: true,
      },
      toolContext,
    ).then((result) => {
      handleReturned = true;
      return result;
    });
    try {
      await Promise.race([loadStarted.promise, winnerRequest]);
      expect(handleReturned).toBe(false);
      loadGate.resolve();
      const winnerResult = await winnerRequest;
      const winner = JSON.parse(winnerResult.output);
      await started.promise;
      expect(winnerResult.isError).toBe(false);
      expect(winner).toMatchObject({
        childSessionId: spawn.childSessionId,
        status: "running",
        taskState: "TASK_STATE_WORKING",
      });

      const loserResult = await tool.execute(
        {
          title: "background-resume",
          instructions: "duplicate",
          resumeId: spawn.childSessionId,
          background: true,
        },
        toolContext,
      );
      const loser = JSON.parse(loserResult.output);
      expect(loserResult.isError).toBe(false);
      expect(loser.spawnId).not.toBe(winner.spawnId);
      expect(loser).toMatchObject({
        status: "error",
        taskState: "TASK_STATE_FAILED",
      });
      expect(loser).not.toHaveProperty("childSessionId");
      expect(runner.getRunStatus(loser.spawnId, originSessionId)).toMatchObject(
        {
          status: "error",
          taskState: "TASK_STATE_FAILED",
          error: expect.stringContaining("already in flight"),
        },
      );
      expect(
        runner.getRunStatus(spawn.childSessionId, originSessionId),
      ).toMatchObject({
        spawnId: winner.spawnId,
        status: "running",
        taskState: "TASK_STATE_WORKING",
      });
      expect(backgroundCompletions).toHaveLength(2);
      await backgroundCompletions[1];
      expect(events).toContainEqual(
        expect.objectContaining({ spawnId: loser.spawnId, type: "error" }),
      );
      expect(deliverToParent).not.toHaveBeenCalled();

      winnerGate.resolve();
      await Promise.all(backgroundCompletions);
      expect(deliverToParent).toHaveBeenCalledTimes(1);

      const winnerTerminal = events.filter(
        (event) =>
          event.spawnId === winner.spawnId &&
          (event.type === "done" || event.type === "error"),
      );
      const loserTerminal = events.filter(
        (event) =>
          event.spawnId === loser.spawnId &&
          (event.type === "done" || event.type === "error"),
      );
      expect(winnerTerminal).toHaveLength(1);
      expect(winnerTerminal[0]).toMatchObject({
        type: "done",
        childSessionId: spawn.childSessionId,
        taskState: "TASK_STATE_COMPLETED",
        status: "done",
      });
      expect(loserTerminal).toHaveLength(1);
      expect(loserTerminal[0]).toMatchObject({
        type: "error",
        taskState: "TASK_STATE_FAILED",
        status: "error",
      });
      expect(loserTerminal[0]).not.toHaveProperty("childSessionId");
      expect((deliverToParent.mock.calls[0] as unknown[] | undefined)?.[0]).toMatchObject({
        parentSessionId: originSessionId,
        childSessionId: spawn.childSessionId,
      });
    } finally {
      loadGate.resolve();
      winnerGate.resolve();
      await Promise.allSettled([winnerRequest]);
      await Promise.allSettled(backgroundCompletions);
      loadSession.mockRestore();
      restore();
    }
  });
  it("terminalizes a resume as FAILED when its final metadata write rejects and denies retry", async () => {
    const originSessionId = "ea3d61ff-c664-45a4-85d4-0dab3a142945";
    const { subStore, runner } = makeNoopRunner();

    let restore = patchProvider(waitingSpawnProvider());
    const spawn = await runner.spawn({
      title: "resume-final-save",
      instructions: "wait",
      toolScope: exactToolScope(["noop"]),
      maxRounds: 2,
      originSessionId,
    });
    restore();

    const originalUpdate = subStore.sessions.updateSessionMetadata.bind(subStore.sessions);
    let saveCount = 0;
    const savedStates: unknown[] = [];
    const saveSpy = vi
      .spyOn(subStore.sessions, "updateSessionMetadata")
      .mockImplementation((sessionId, edit, options) => originalUpdate(sessionId, current => {
        const next = edit(current);
        saveCount += 1;
        savedStates.push(next?.subAgentTaskState);
        if (saveCount === 2) {
          throw new Error("final metadata write failed");
        }
        return next;
      }, options));
    const provider = cleanSpawnProvider();
    restore = patchProvider(provider);
    try {
      const result = await runner.resume(
        spawn.childSessionId,
        "finish",
        "resume-final-save",
        undefined,
        originSessionId,
        "resume-final-save-attempt",
      );
      expect(result).toMatchObject({
        ok: false,
        error: "final metadata write failed",
      });
      expect(savedStates).toEqual([
        "TASK_STATE_WORKING",
        "TASK_STATE_COMPLETED",
        "TASK_STATE_FAILED",
      ]);
      expect(
        runner.getRunStatus("resume-final-save-attempt", originSessionId),
      ).toMatchObject({
        status: "error",
        taskState: "TASK_STATE_FAILED",
        error: "final metadata write failed",
      });
      expect(metadataIfReadable(subStore.sessions.readSessionMetadataStrict(spawn.childSessionId))).toMatchObject({
        subAgentTaskState: "TASK_STATE_FAILED",
        subAgentSuspensionReason: undefined,
      });

      const onLinked = vi.fn();
      const retry = await runner.resume(
        spawn.childSessionId,
        "retry",
        "resume-final-save",
        { onLinked },
        originSessionId,
        "resume-final-save-retry",
      );
      expect(retry.ok).toBe(false);
      expect(retry.error).toMatch(/not in INPUT_REQUIRED|already terminal/i);
      expect(onLinked).not.toHaveBeenCalled();
      expect(provider.turnsServed).toBe(1);
      expect(saveSpy).toHaveBeenCalledTimes(3);
    } finally {
      saveSpy.mockRestore();
      restore();
    }
  });

  it("rejects a late interrupt after the resume terminal commit point", async () => {
    const originSessionId = "f29f5c55-0e80-4440-8c9b-6a25cb40c4a4";
    const { subStore, runner } = makeNoopRunner();

    let restore = patchProvider(waitingSpawnProvider());
    const spawn = await runner.spawn({
      title: "resume-commit",
      instructions: "wait",
      toolScope: exactToolScope(["noop"]),
      maxRounds: 2,
      originSessionId,
    });
    restore();

    const originalUpdate = subStore.sessions.updateSessionMetadata.bind(subStore.sessions);
    let saveCount = 0;
    const savedStates: unknown[] = [];
    let signalFinalSave!: () => void;
    let releaseFinalSave!: () => void;
    const finalSaveEntered = new Promise<void>((resolve) => {
      signalFinalSave = resolve;
    });
    const finalSaveGate = new Promise<void>((resolve) => {
      releaseFinalSave = resolve;
    });
    const saveSpy = vi
      .spyOn(subStore.sessions, "updateSessionMetadata")
      .mockImplementation(async (sessionId, edit, options) => {
        saveCount += 1;
        if (saveCount === 2) {
          signalFinalSave();
          await finalSaveGate;
        }
        await originalUpdate(sessionId, current => {
          const next = edit(current);
          savedStates.push(next?.subAgentTaskState);
          return next;
        }, options);
      });
    const provider = cleanSpawnProvider();
    restore = patchProvider(provider);
    let pending:
      | Promise<Awaited<ReturnType<SubAgentRunner["resume"]>>>
      | undefined;
    try {
      pending = runner.resume(
        spawn.childSessionId,
        "finish",
        "resume-commit",
        undefined,
        originSessionId,
        "resume-commit-cutoff",
      );
      await finalSaveEntered;

      expect(
        runner.interruptRun("resume-commit-cutoff", originSessionId),
      ).toMatchObject({
        ok: false,
        run: {
          status: "running",
          taskState: "TASK_STATE_WORKING",
        },
      });
      expect(metadataIfReadable(subStore.sessions.readSessionMetadataStrict(spawn.childSessionId))).toMatchObject({
        subAgentTaskState: "TASK_STATE_WORKING",
        subAgentSuspensionReason: undefined,
      });

      releaseFinalSave();
      const result = await pending;
      expect(result).toMatchObject({ ok: true, stopReason: "end_turn" });
      expect(savedStates).toEqual([
        "TASK_STATE_WORKING",
        "TASK_STATE_COMPLETED",
      ]);
      expect(
        runner.getRunStatus("resume-commit-cutoff", originSessionId),
      ).toMatchObject({
        status: "done",
        taskState: "TASK_STATE_COMPLETED",
      });
      expect(metadataIfReadable(subStore.sessions.readSessionMetadataStrict(spawn.childSessionId))).toMatchObject({
        subAgentTaskState: "TASK_STATE_COMPLETED",
        subAgentSuspensionReason: undefined,
      });
    } finally {
      releaseFinalSave();
      await pending?.catch(() => undefined);
      saveSpy.mockRestore();
      restore();
    }
  });
  it("persists the resumed continuation ONLY to ~/.ave/subagent/ (never the main store)", async () => {
    const toolRegistry = new ToolRegistry();
    toolRegistry.register(noopTool("noop"));
    const mainStore = new MemoryManager({ aveDir: tmpHome });
    memoryStores.push(mainStore);
    mainStore.load();
    const subStore = makeSubStore();
    const parentDeps = buildLoopDeps(toolRegistry);
    (parentDeps as { memoryManager: unknown }).memoryManager = mainStore;
    const runner = new SubAgentRunner({
      parentDeps,
      toolRegistry,
      subAgentMemoryManager: subStore,
    });

    let restore = patchProvider(waitingSpawnProvider());
    const spawn = await runner.spawn({
      title: "iso",
      instructions: "do",
      toolScope: exactToolScope(["noop"]),
      maxRounds: 2,
    });
    restore();
    const resumeId = spawn.childSessionId;

    const resumeProvider = new ScriptedProvider(endTurnScript("resumed"));
    restore = patchProvider(resumeProvider);
    try {
      const resumed = await runner.resume(resumeId, "continue", "iso");
      expect(resumed.ok).toBe(true);
    } finally {
      restore();
    }

    const subSessionsDir = join(tmpHome, "subagent", "sessions");
    expect(existsSync(join(subSessionsDir, `${resumeId}.jsonl`))).toBe(true);
    const mainSessionsDir = join(tmpHome, "sessions");
    const mainFiles = existsSync(mainSessionsDir)
      ? readdirSync(mainSessionsDir).filter((f) => f.endsWith(".jsonl"))
      : [];
    expect(mainFiles).toEqual([]);
    expect(mainStore.sessions.listSessions()).toEqual([]);
  });

  it("increments resumeCount by 1 and cumulativeRounds by the turn's rounds, preserving the frozen scope (full-overwrite spread)", async () => {
    const { subStore, runner } = makeNoopRunner();

    const spawnProvider = new ScriptedProvider([
      [
        { type: "tool_call", id: "tu-1", name: "noop", input: {} },
        { type: "message_complete", stopReason: "tool_use" },
      ],
      [
        { type: "text_delta", text: "spawn waiting" },
        { type: "tool_call", id: "tu-counter-wait", name: "noop", input: {} },
        { type: "message_complete", stopReason: "tool_use" },
      ],
    ]);
    let restore = patchProvider(spawnProvider);
    const spawn = await runner.spawn({
      title: "counter",
      instructions: "do",
      toolScope: exactToolScope(["noop"]),
      profileModel: "high",
      profileMode: "execute",
      maxRounds: 5,
    });
    restore();
    const afterSpawn = metadataIfReadable(subStore.sessions.readSessionMetadataStrict(spawn.childSessionId))!;
    expect(afterSpawn.cumulativeRounds).toBe(spawn.turnCount);
    expect(afterSpawn.resumeCount).toBe(0);
    expect(afterSpawn.budgetResumeCount).toBe(0);
    expect(afterSpawn.questionAnswerCount).toBe(0);
    const resumeId = spawn.childSessionId;
    // Question answers must not consume the budget-resume allowance.
    await subStore.sessions.saveSessionMetadata(resumeId, {
      ...afterSpawn,
      questionAnswerCount: 7,
    });

    const resumeProvider = new ScriptedProvider(endTurnScript("resumed"));
    restore = patchProvider(resumeProvider);
    let resumed: Awaited<ReturnType<SubAgentRunner["resume"]>>;
    try {
      resumed = await runner.resume(resumeId, "continue", "counter");
    } finally {
      restore();
    }
    expect(resumed.ok).toBe(true);

    const afterResume = metadataIfReadable(subStore.sessions.readSessionMetadataStrict(resumeId))!;
    expect(afterResume.resumeCount).toBe(1);
    expect(afterResume.budgetResumeCount).toBe(1);
    expect(afterResume.questionAnswerCount).toBe(7);
    expect(afterResume.cumulativeRounds).toBe(
      afterSpawn.cumulativeRounds! + resumed.turnCount,
    );
    // Full metadata overwrite must preserve frozen scope and profile fields for later resumes.
    expect(afterResume.sourceTools).toEqual(["noop", "read_tool_result_chunk"]);
    expect(afterResume.profileModel).toBe("high");
    expect(afterResume.profileMode).toBe("execute");
    expect(afterResume.sessionKind).toBe("subagent");
  });

  it("refuses to resume a session that is not a sub-agent", async () => {
    const { subStore, runner } = makeNoopRunner();
    await subStore.sessions.saveSessionMetadata("sub-e3b0c442-43badc19-3d7b-48b6-878e-1bca49295211", {
      sessionKind: "main",
      sourceTools: ["noop"],
    });
    const resumed = await runner.resume("sub-e3b0c442-43badc19-3d7b-48b6-878e-1bca49295211", "continue", "x");
    expect(resumed.ok).toBe(false);
    expect(resumed.error).toMatch(/not a sub-agent/i);
  });

  it("refuses to resume an unknown session id (no metadata)", async () => {
    const { runner } = makeNoopRunner();
    const resumed = await runner.resume("sub-e3b0c442-1290299c-2a39-42ea-8bf7-ae2f8e44adc7", "continue", "x");
    expect(resumed.ok).toBe(false);
    expect(resumed.error).toMatch(/no session metadata/i);
    expect(resumed.resumeRefusal).toBe("invalid");
  });

  it("keeps the validated child kind, route, summary and checkpoint while the metadata file is locked during restore", async () => {
    const { subStore, runner } = makeNoopRunner();
    const id = "sub-e3b0c442-76b2a5c4-b846-48a7-9db0-889f91ab7f21";
    const sessions = subStore.sessions;
    const chatRoute = { kind: "subscription", provider: "grok-build" } as const;
    await sessions.saveSessionMetadata(id, {
      sessionKind: "subagent", subAgentTitle: "waiting", sourceTools: ["noop"], chatRoute,
      subAgentTaskState: "TASK_STATE_INPUT_REQUIRED", subAgentSuspensionReason: "budget",
      summaryPreamble: "Stored child summary",
      checkpoints: [{ id: "checkpoint", compactNum: 1, trigger: "auto-compact", triggeredAt: new Date().toISOString(),
        ctxUsageAtTrigger: 0.75, messageCountAtTrigger: 1, summary: "Stored child summary" }],
    });
    await sessions.saveCheckpointSnapshot(id, 1, [{ role: "user", content: "Original checkpoint request" }]);
    await sessions.saveSession(id, [{ role: "assistant", content: "Partial answer" }]);
    const { read, reads } = metadataReads(sessions);
    let restoring = false;
    let readsAtRestore = 0;
    reads.mockImplementation(path => {
      if (restoring) {
        throw Object.assign(new Error("temporary lock"), { code: "EBUSY" });
      }
      return read(path);
    });
    const provider = cleanSpawnProvider();
    const restoreProvider = patchProvider(provider);
    let kind: string | undefined;
    // Observe route selection without requiring credentials for the persisted route.
    const route = vi.spyOn(ConversationLoop.prototype, "restoreConversationRoute")
      .mockImplementation(async function (this: ConversationLoop) {
        readsAtRestore = reads.mock.calls.length;
        restoring = false;
        kind = this.sessionKind;
      });
    try {
      const resumed = await runner.resume(id, "continue", "waiting", {
        onLinked: () => { restoring = true; },
      });
      expect(resumed.ok, resumed.error).toBe(true);
      expect(readsAtRestore).toBe(1);
      expect(route).toHaveBeenCalledWith(chatRoute, undefined);
      expect(kind).toBe("subagent");
      expect(JSON.stringify(provider.observedMessages)).toContain("Stored child summary");
      expect(JSON.stringify(provider.observedMessages)).toContain("Original checkpoint request");
    } finally {
      route.mockRestore();
      restoreProvider();
      reads.mockRestore();
    }
  });

  it.each(["locked", "damaged"] as const)("refuses %s metadata before linking and never leaks the file", async failure => {
    const { subStore, runner } = makeNoopRunner();
    const id = "sub-e3b0c442-76b2a5c4-b846-48a7-9db0-889f91ab7f21";
    const sessions = subStore.sessions;
    await sessions.saveSessionMetadata(id, {
      sessionKind: "subagent", subAgentTitle: "waiting", sourceTools: ["noop"],
      subAgentTaskState: "TASK_STATE_INPUT_REQUIRED", subAgentSuspensionReason: "budget",
    });
    await sessions.saveSession(id, [{ role: "user", content: "Original request" }]);
    const path = join(tmpHome, "subagent", "sessions", `${id}.meta.json`);
    if (failure === "damaged") writeFileSync(path, '{"private":"PRIVATE_METADATA');
    const before = readFileSync(path);
    const { reads } = metadataReads(sessions);
    if (failure === "locked") reads.mockImplementationOnce(() => {
      throw Object.assign(new Error("PRIVATE_METADATA"), { code: "EBUSY" });
    });
    const provider = cleanSpawnProvider();
    const restore = patchProvider(provider);
    const onLinked = vi.fn();
    const onError = vi.fn();
    try {
      const refused = await runner.resume(id, "continue", "waiting", { onLinked, onError });
      expect(refused.ok).toBe(false);
      expect(refused.error).toContain(failure);
      expect(refused.resumeRefusal).toBe(failure === "locked" ? undefined : "invalid");
      expect(JSON.stringify([refused, onError.mock.calls])).not.toContain("PRIVATE_METADATA");
      expect(onLinked).not.toHaveBeenCalled();
      expect(reads).toHaveBeenCalledTimes(1);
      expect(readFileSync(path)).toEqual(before);
      expect(provider.turnsServed).toBe(0);
      if (failure === "locked") expect((await runner.resume(id, "continue", "waiting")).ok).toBe(true);
    } finally {
      reads.mockRestore();
      restore();
    }
  });

  it("fail-closes on an invalid resumeId shape without throwing", async () => {
    const { runner } = makeNoopRunner();
    const resumed = await runner.resume("bad::id//with:sep", "continue", "x");
    expect(resumed.ok).toBe(false);
    expect(resumed.error).toMatch(/invalid resumeId/i);
    expect(resumed.childSessionId).toBe("bad::id//with:sep");
    expect(resumed.childSessionId).not.toMatch(SESSION_ID_REGEX);
  });

  it("refuses cross-session resume: conversation B cannot resume conversation A's sub-agent (no history loaded, no turn run)", async () => {
    const { createHash } = await import("node:crypto");
    const { subStore, runner } = makeNoopRunner();

    const originA = "1b9342d9-1e35-4d3e-8b6c-c5e977eb2105";
    const tagA = createHash("sha256").update(originA).digest("hex").slice(0, 8);
    const { createDlpSafeUuid } = await import("../../shared/dlp-safe-id.js");
    const resumeId = createDlpSafeUuid(`sub-${tagA}`);
    await subStore.sessions.saveSessionMetadata(resumeId, {
      sessionKind: "subagent",
      sourceTools: ["noop"],
      originSessionId: originA,
      subAgentTitle: "owner",
      resumeCount: 0,
      cumulativeRounds: 0,
      subAgentTaskState: "TASK_STATE_INPUT_REQUIRED",
      subAgentSuspensionReason: "budget",
    });
    // Supply valid history so refusal proves ownership is checked before loading it.
    await subStore.sessions.saveSession(resumeId, [{ role: "user", content: "original task" }]);

    const guardProvider = new ScriptedProvider(endTurnScript("CROSS-SESSION-MUST-NOT-RUN"));
    const restoreGuard = patchProvider(guardProvider);
    try {
      const originB = "session-B";
      const result = await runner.resume(
        resumeId,
        "hijack attempt",
        "attacker",
        undefined,
        originB,
      );
      expect(result.ok).toBe(false);
      expect(result.error).toMatch(/does not belong to this session/i);
      expect(guardProvider.turnsServed).toBe(0);
    } finally {
      restoreGuard();
    }

    const resumeProvider = new ScriptedProvider(endTurnScript("legitimate resume"));
    const restoreResume = patchProvider(resumeProvider);
    try {
      const result = await runner.resume(
        resumeId,
        "legitimate continuation",
        "owner",
        undefined,
        originA,
      );
      expect(result.ok).toBe(true);
      expect(result.summary).toContain("legitimate resume");
    } finally {
      restoreResume();
    }
  });

  it("rejects a tag-matching id when persisted origin metadata mismatches", async () => {
    const { createHash } = await import("node:crypto");
    const { createDlpSafeUuid } = await import("../../shared/dlp-safe-id.js");
    const { subStore, runner } = makeNoopRunner();

    const callerOrigin = "1b9342d9-1e35-4d3e-8b6c-c5e977eb2105";
    const tag = createHash("sha256")
      .update(callerOrigin)
      .digest("hex")
      .slice(0, 8);
    const resumeId = createDlpSafeUuid("sub-" + tag);
    await subStore.sessions.saveSessionMetadata(resumeId, {
      sessionKind: "subagent",
      sourceTools: ["noop"],
      originSessionId: "0ef83e19-a3c4-4997-8e80-1108844af17b",
      budgetResumeCount: 0,
      questionAnswerCount: 0,
      resumeCount: 0,
      cumulativeRounds: 0,
    });
    await subStore.sessions.saveSession(resumeId, []);

    const guardProvider = new ScriptedProvider(endTurnScript("MUST-NOT-RUN"));
    const restore = patchProvider(guardProvider);
    try {
      const result = await runner.resume(
        resumeId,
        "collision attempt",
        "attacker",
        undefined,
        callerOrigin,
      );
      expect(result.ok).toBe(false);
      expect(result.error).toMatch(
        /origin session metadata does not match caller/i,
      );
      expect(guardProvider.turnsServed).toBe(0);
    } finally {
      restore();
    }
  });

  it("untagged sub-agent id (spawned without originSessionId) is resumable only by a no-origin caller", async () => {
    const { runner } = makeNoopRunner();

    // Originless spawns still require a tagged, regex-valid child session ID.
    let restore = patchProvider(waitingSpawnProvider());
    const spawn = await runner.spawn({
      title: "untagged",
      instructions: "do",
      toolScope: exactToolScope(["noop"]),
      maxRounds: 2,
    });
    restore();
    expect(spawn.ok).toBe(true);
    const resumeId = spawn.childSessionId;
    expect(resumeId).toMatch(/^sub-[0-9a-f]{8}-[0-9a-f]{8}-[0-9a-f]{4}-/);

    const guardProvider = new ScriptedProvider(endTurnScript("SHOULD-NOT-RUN"));
    restore = patchProvider(guardProvider);
    try {
      const result = await runner.resume(
        resumeId,
        "attempt",
        "caller",
        undefined,
        "some-session-id",
      );
      expect(result.ok).toBe(false);
      expect(result.error).toMatch(/does not belong to this session/i);
      expect(guardProvider.turnsServed).toBe(0);
    } finally {
      restore();
    }

    const okProvider = new ScriptedProvider(endTurnScript("ok"));
    restore = patchProvider(okProvider);
    try {
      const result = await runner.resume(
        resumeId,
        "no-origin continue",
        "untagged-caller",
      );
      expect(result.ok).toBe(true);
    } finally {
      restore();
    }
  });

  const unavailable = {
    type: "error", error: "HTTP 503 Service Unavailable",
    providerError: { origin: "provider", statusCode: 503, isRetryable: true, messagePreview: "Service Unavailable" },
  } as const;

  it.each(["sent", "not sent"])("keeps each pending directive and peer message once across two provider 503s (%s)", async mode => {
    const origin = "24f8c103-919c-4485-8be0-0fbf1e123dcf";
    const { subStore, toolRegistry, runner } = makeNoopRunner();
    const spawn = patchProvider(waitingSpawnProvider());
    const { childSessionId: id } = await runner.spawn({
      title: "waiting", instructions: "wait", toolScope: exactToolScope(["noop"]),
      maxRounds: 1, originSessionId: origin,
    }).finally(spawn);
    const namespace = openFeatureNamespace("subagent-messaging", undefined, { role: "ordinary" });
    const directives = new ParentDirectiveMailbox(namespace);
    const append = (text: string) => directives.append({ originSessionId: origin, childSessionId: id, text });
    await append("first parent instruction");
    const peer = makeAgentMailboxEntry(id);
    const acknowledge = vi.fn(async () => 1);
    const create = (store: MemoryManager) => new SubAgentRunner({
      parentDeps: buildLoopDeps(toolRegistry), toolRegistry, subAgentMemoryManager: store, parentDirectiveMailbox: directives,
      agentMessageBus: { peekRecipientMailbox: async () => [peer], acknowledgeRecipientMailbox: acknowledge } as never,
    });
    const turns = vi.spyOn(ConversationLoop.prototype, "runTurn");
    if (mode === "not sent") {
      // No host row survived: queued mail must be injected on the next attempt.
      turns.mockResolvedValueOnce({
        text: "unavailable", toolCalls: [], route: "fixture", stopReason: "stream-error", initialProviderUnavailable: true,
      });
    }
    const initial = create(subStore);
    for (let index = 0; index < 2; index++) {
      const provider = new ScriptedProvider([[unavailable]]);
      const reset = patchProvider(provider);
      const failed = await initial.resume(id, "continue", "waiting", undefined, origin).finally(reset);
      expect(failed).toMatchObject({ ok: false, stopReason: "stream-error", toolCallCount: 0 });
      expect(acknowledge).not.toHaveBeenCalled();
      if (index === 0) await append("later instruction");
    }
    const store = makeSubStore();
    const finished = cleanSpawnProvider();
    const reset = patchProvider(finished);
    const result = await create(store).resume(id, "finish", "waiting", undefined, origin).finally(reset);
    expect(result).toMatchObject({ ok: true, toolCallCount: 0 });
    expect(acknowledge).toHaveBeenCalledExactlyOnceWith(id, [peer]);
    expect(await directives.peek(id, origin)).toHaveLength(0);
    expect(turns.mock.calls.at(-1)?.[3]).toMatchObject({
      inputOrigin: "agent-message", approvalReasonPrefix: peer.approvalLabel, a2aCausalContext: expect.any(Object),
    });
    for (const rows of [finished.observedMessages, store.sessions.loadSession(id)]) {
      const text = JSON.stringify(rows);
      expect(text.match(/idle sibling guidance/g)).toHaveLength(1);
      expect(text.match(/first parent instruction/g)).toHaveLength(1);
      expect(text.match(/later instruction/g)).toHaveLength(1);
    }
  });

  it.each(["live", "restart"])("preserves a waiting helper on an initial provider 503 until explicit retry (%s)", async mode => {
    const { subStore, runner, toolRegistry } = makeNoopRunner();
    const origin = "5ac841fb-8d77-4d14-8003-94d151fa5346";
    const spawn = patchProvider(waitingSpawnProvider());
    const { childSessionId: id } = await runner.spawn({
      title: "waiting", instructions: "original work", toolScope: exactToolScope(["noop"]),
      maxRounds: 1, originSessionId: origin, spawnId: "original",
    }).finally(spawn);
    const before = metadataIfReadable(subStore.sessions.readSessionMetadataStrict(id));
    if (!before) throw new Error("Missing waiting child metadata");
    const waiting = runner.getRunStatus(id, origin);
    expect(waiting?.taskState).toBe("TASK_STATE_INPUT_REQUIRED");
    const failed = new ScriptedProvider([[unavailable]]);
    const transport = vi.fn<typeof fetch>(async () => Response.json(
      { error: { message: "Overloaded", type: "server_error" } }, { status: 503, headers: { "retry-after-ms": "1" } },
    ));
    const restore = patchProvider(mode === "live" ? failed : new VercelUnifiedProvider(
      "groq", "fixture-key", "https://gateway.invalid/v1", transport, { getRetiredModelId: noRetirementEvidence },
    ));
    const tool = createAgentSpawnTool({ getRunner: () => runner, emit: () => {} });
    const result = await tool.execute(
      { resumeId: id, instructions: "continue" },
      { cwd: process.cwd(), extraAllowedDirectories: [], metadata: { sessionId: origin, spawnDepth: 0 } },
    ).finally(restore);
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.output)).toMatchObject({
      resumeId: id, resumeGuidance: t("be_agentSpawn.resumeRetryGuidance"), error: expect.any(String),
    });
    if (mode === "live") expect(failed.turnsServed).toBe(1);
    else expect(transport).toHaveBeenCalledTimes(3);
    expect(runner.getRunStatus(id, origin)).toEqual(waiting);
    const store = mode === "restart" ? makeSubStore() : subStore;
    const next = mode === "restart" ? makeRunner(toolRegistry, store) : runner;
    expect(metadataIfReadable(store.sessions.readSessionMetadataStrict(id))).toMatchObject({
      subAgentTaskState: "TASK_STATE_INPUT_REQUIRED", subAgentSuspensionReason: "budget",
      budgetResumeCount: before.budgetResumeCount, cumulativeRounds: before.cumulativeRounds,
    });
    const provider = cleanSpawnProvider();
    const reset = patchProvider(provider);
    const resumed = await next.resume(id, "finish it", "waiting", undefined, origin).finally(reset);
    expect(resumed).toMatchObject({ ok: true, childSessionId: id, stopReason: "end_turn", toolCallCount: 0 });
    expect(provider.turnsServed).toBe(1);
    expect(JSON.stringify(provider.observedMessages)).toContain("original work");
    if (mode === "live") {
      const sent = failed.observedMessages[0] as unknown[];
      expect((provider.observedMessages[0] as unknown[]).slice(0, sent.length)).toEqual(sent);
    }
    expect(metadataIfReadable(store.sessions.readSessionMetadataStrict(id))).toMatchObject({
      subAgentTaskState: "TASK_STATE_COMPLETED", budgetResumeCount: 1,
    });
  });

  it.each(["unverified", "non-retryable", "partial", "reasoning", "tool", "completed", "after execution", "storage failure"])(
    "does not put a helper back to where it waited on an unsafe provider 503 (%s)", async mode => {
      const { subStore, runner, toolRegistry } = makeNoopRunner();
      const origin = "5ac841fb-8d77-4d14-8003-94d151fa5346";
      const spawn = patchProvider(waitingSpawnProvider());
      const { childSessionId: id } = await runner.spawn({
        title: "waiting", instructions: "original work", toolScope: exactToolScope(["noop"]),
        maxRounds: 1, originSessionId: origin,
      }).finally(spawn);
      if (mode === "storage failure") {
        const update = subStore.sessions.updateSessionMetadata.bind(subStore.sessions);
        vi.spyOn(subStore.sessions, "updateSessionMetadata").mockImplementation((session, edit, options) =>
          update(session, current => {
            const next = edit(current);
            if (next?.subAgentTaskState === "TASK_STATE_INPUT_REQUIRED") throw new Error("cannot restore suspension");
            return next;
          }, options));
      }
      const call = { type: "tool_call", id: "one", name: "noop", input: {} } as const;
      const first: StreamEvent[] = [];
      if (mode === "partial") first.push({ type: "text_delta", text: "partial" }, { type: "text_replaced", text: "" });
      if (mode === "reasoning") first.push({ type: "reasoning_delta", text: "thought" });
      if (mode === "tool") first.push(call);
      if (mode === "completed") first.push({ type: "message_complete", stopReason: "end_turn" });
      first.push(mode === "unverified" ? { type: "error", error: unavailable.error }
        : mode === "non-retryable" ? { ...unavailable, providerError: { ...unavailable.providerError, isRetryable: false } }
          : unavailable);
      const provider = new ScriptedProvider(mode === "after execution"
        ? [[call, { type: "message_complete", stopReason: "tool_use" }], first] : [first]);
      const reset = patchProvider(provider);
      const result = await runner.resume(id, "continue", "waiting", undefined, origin).finally(reset);
      expect(result).toMatchObject(mode === "storage failure"
        ? { ok: false, error: "cannot restore suspension" } : { ok: false, stopReason: "stream-error" });
      if (mode === "after execution") expect(result.toolCallCount).toBe(1);
      // It has begun: it goes on from its history then. Without a sure sign that the failure passes, it has ended.
      const goesOn = !["unverified", "non-retryable", "storage failure"].includes(mode);
      const saved = metadataIfReadable(subStore.sessions.readSessionMetadataStrict(id));
      expect(saved?.subAgentTaskState).toBe(goesOn ? "TASK_STATE_INPUT_REQUIRED" : "TASK_STATE_FAILED");
      expect(saved?.subAgentSuspensionReason).toBe(goesOn ? "provider" : undefined);
      const later = cleanSpawnProvider();
      const restore = patchProvider(later);
      const retry = await makeRunner(toolRegistry, makeSubStore()).resume(id, "retry", "waiting", undefined, origin).finally(restore);
      expect(retry).toMatchObject(goesOn ? { ok: true } : { ok: false, resumeRefusal: "invalid" });
      expect(later.turnsServed).toBe(goesOn ? 1 : 0);
    },
  );

  const lost = { type: "error", error: "fetch failed: ECONNRESET" } as const;
  const limited = {
    type: "error", error: "HTTP 429 Too Many Requests",
    providerError: { origin: "provider", statusCode: 429, isRetryable: true, messagePreview: "Too Many Requests" },
  } as const;
  const reset = { type: "error", error: "read ECONNRESET" } as const;
  // `undefined`: the answer just stops, without an error and without its end.
  it.each([["503", unavailable, "live"], ["lost connection", lost, "restart"], ["reset", reset, "live"], ["broken answer", undefined, "live"], ["limit", limited, "live"]] as const)(
    "goes on with the same helper after a passing failure in the middle of its work (%s)", async (_name, failure, mode) => {
      const { subStore, toolRegistry } = makeNoopRunner();
      const noop = vi.fn(async () => ({ output: "ok", isError: false }));
      toolRegistry.register({ ...noopTool("step"), execute: noop });
      const start = (store: MemoryManager) => new SubAgentRunner({
        parentDeps: { ...buildLoopDeps(toolRegistry), permissionManager: new PermissionManager(join(tmpHome, "passing-failure-permissions.json")) },
        toolRegistry, subAgentMemoryManager: store,
      });
      const runner = start(subStore);
      const origin = "5ac841fb-8d77-4d14-8003-94d151fa5346";
      const call = (id: string): StreamEvent[] => [{ type: "tool_call", id, name: "step", input: {} }, { type: "message_complete", stopReason: "tool_use" }];
      const context = { cwd: process.cwd(), extraAllowedDirectories: [], metadata: { sessionId: origin, spawnDepth: 0 } };
      const run = async (on: typeof runner, input: Record<string, unknown>, provider: ScriptedProvider) => {
        const restore = patchProvider(provider);
        return createAgentSpawnTool({ getRunner: () => on, emit: () => {} }).execute(input, context).finally(restore);
      };
      // The second answer breaks off inside a call, which must not run.
      const first = await run(runner, { title: "work", instructions: "original work", sourceTools: ["step"] },
        new ScriptedProvider([call("one"), [{ type: "text_delta", text: "half an answer" }, { type: "tool_call", id: "two", name: "step", input: {} }, ...failure ? [failure] : []]]));
      const told = JSON.parse(first.output);
      expect(first.isError).toBe(true);
      expect(told).toMatchObject({ taskState: "TASK_STATE_INPUT_REQUIRED", resumeGuidance: t("be_agentSpawn.providerPausedGuidance") });
      expect(told).not.toHaveProperty("freshSpawnFailed");
      expect(noop).toHaveBeenCalledTimes(1);
      expect(metadataIfReadable(subStore.sessions.readSessionMetadataStrict(told.resumeId))).toMatchObject({ subAgentSuspensionReason: "provider" });

      const store = mode === "restart" ? makeSubStore() : subStore;
      const next = mode === "restart" ? start(store) : runner;
      // It can fail again after more work, and still goes on.
      const again = await run(next, { resumeId: told.resumeId, instructions: "the rest" }, new ScriptedProvider([call("three"), failure ? [failure] : [{ type: "text_delta", text: "stops" }]]));
      expect(JSON.parse(again.output)).toMatchObject({ resumeId: told.resumeId, resumeGuidance: t("be_agentSpawn.providerPausedGuidance") });
      const last = cleanSpawnProvider();
      const done = await run(next, { resumeId: told.resumeId, instructions: "finish it" }, last);
      expect(done.isError).toBe(false);
      expect(JSON.parse(done.output)).toMatchObject({ childSessionId: told.resumeId, taskState: "TASK_STATE_COMPLETED" });
      expect(noop).toHaveBeenCalledTimes(2);
      const sent = JSON.stringify(last.observedMessages[0]);
      for (const part of ["original work", "half an answer", "the rest", "finish it"]) expect(sent).toContain(part);
      expect(sent.match(/"toolUseId":"(?:one|three)"/g)).toHaveLength(2);
    });

  it.each(["missing", "scope", "correctable answer", "question 503", "background missing"])(
    "bases agent_spawn retry guidance on the saved child state (%s)", async mode => {
      const { subStore, runner } = makeNoopRunner();
      const originSessionId = "5ac841fb-8d77-4d14-8003-94d151fa5346";
      const id = `sub-${sha256Hex(originSessionId).slice(0, 8)}-76b2a5c4-b846-48a7-9db0-889f91ab7f21`;
      const retry = mode === "correctable answer" || mode === "question 503";
      const background = mode === "background missing";
      await subStore.sessions.saveSessionMetadata(id, {
        sessionKind: "subagent", originSessionId, subAgentTitle: "waiting", sourceTools: mode === "scope" ? [] : ["noop"],
        subAgentTaskState: "TASK_STATE_INPUT_REQUIRED", subAgentSuspensionReason: retry ? "question" : "budget",
        ...(retry ? { subAgentSuspensionPrompt: "Which option?" } : {}),
      });
      if (!mode.endsWith("missing")) await subStore.sessions.saveSession(id, [{ role: "user", content: "original request" }]);
      const provider = new ScriptedProvider([[unavailable]]);
      const restore = patchProvider(provider);
      const tool = createAgentSpawnTool({ getRunner: () => runner, emit: () => {} });
      const result = await tool.execute(
        { resumeId: id, instructions: mode === "correctable answer" ? "x".repeat(9_000) : "continue" },
        { cwd: process.cwd(), extraAllowedDirectories: [], metadata: { sessionId: originSessionId, spawnDepth: 0, supportsA2AParentDelivery: background } },
      ).finally(restore);
      expect(result.isError).toBe(!background);
      const payload = JSON.parse(result.output);
      const saved = metadataIfReadable(subStore.sessions.readSessionMetadataStrict(id));
      expect(saved?.subAgentTaskState).toBe(retry ? "TASK_STATE_INPUT_REQUIRED" : "TASK_STATE_FAILED");
      expect(saved).not.toHaveProperty("resumeTerminal");
      expect(payload).not.toHaveProperty("resumeTerminal");
      expect(payload.resumeRefusal).toBeUndefined();
      expect(provider.turnsServed).toBe(mode === "question 503" ? 1 : 0);
      if (retry) {
        expect(saved?.subAgentSuspensionPrompt).toBe("Which option?");
        expect(payload.resumeId).toBe(id);
        expect(payload.resumeGuidance).toBe(t("be_agentSpawn.resumeRetryGuidance"));
        const finish = patchProvider(cleanSpawnProvider());
        const resumed = await runner.resume(id, "left", "waiting", undefined, originSessionId).finally(finish);
        expect(resumed.ok).toBe(true);
      } else {
        expect(payload.taskState).toBe("TASK_STATE_FAILED");
        expect(payload.resumeId).toBeUndefined();
        if (background) expect(payload.status).toBe("error");
        else expect(payload.resumeGuidance).toBe(t("be_agentSpawn.resumeInvalidGuidance"));
      }
    },
  );

  it("refuses a resume when meta.sourceTools is empty (corruption/tamper signal), no turn run", async () => {
    const { subStore, runner } = makeNoopRunner();

    // Empty frozen scope indicates corruption outside the wire path and must fail closed.
    const { createNamespacedSessionId } = await import("../../shared/dlp-safe-id.js");
    const resumeId = createNamespacedSessionId("sub", "e3b0c442");
    await subStore.sessions.saveSessionMetadata(resumeId, {
      sessionKind: "subagent",
      sourceTools: [],
      subAgentTitle: "tamper-test",
      resumeCount: 0,
      cumulativeRounds: 0,
      subAgentTaskState: "TASK_STATE_INPUT_REQUIRED",
      subAgentSuspensionReason: "budget",
    });

    const guardProvider = new ScriptedProvider(endTurnScript("MUST-NOT-RUN"));
    const restore = patchProvider(guardProvider);
    try {
      const result = await runner.resume(resumeId, "continue", "tamper-test");
      expect(result.ok).toBe(false);
      expect(result.error).toMatch(/empty frozen tool scope/i);
      expect(guardProvider.turnsServed).toBe(0);
      expect(result.resumeRefusal).toBeUndefined();
    } finally {
      restore();
    }
  });
  it("runs terminal mailbox cleanup after durable commit and skips INPUT_REQUIRED", async () => {
    const toolRegistry = new ToolRegistry();
    toolRegistry.register(noopTool("noop"));
    const subStore = makeSubStore();
    const cleanupTerminalRecipientMailbox = vi.fn(
      async (childSessionId: string) => {
        expect(metadataIfReadable(subStore.sessions.readSessionMetadataStrict(childSessionId))).toMatchObject({
          subAgentTaskState: "TASK_STATE_COMPLETED",
        });
        return { ok: true as const, removed: 1, retained: 0 };
      },
    );
    const runner = new SubAgentRunner({
      parentDeps: buildLoopDeps(toolRegistry),
      toolRegistry,
      subAgentMemoryManager: subStore,
      agentMessageBus: { cleanupTerminalRecipientMailbox } as never,
    });

    let restore = patchProvider(cleanSpawnProvider());
    try {
      const completed = await runner.spawn({
        toolScope: PARENT_ALL_TOOL_SCOPE,
        title: "terminal cleanup",
        instructions: "finish",
      });
      expect(completed.ok).toBe(true);
      expect(cleanupTerminalRecipientMailbox).toHaveBeenCalledWith(
        completed.childSessionId,
      );
    } finally {
      restore();
    }

    cleanupTerminalRecipientMailbox.mockClear();
    restore = patchProvider(waitingSpawnProvider());
    try {
      const waiting = await runner.spawn({
        title: "waiting retain",
        instructions: "pause",
        toolScope: exactToolScope(["noop"]),
        maxRounds: 1,
      });
      expect(waiting).toMatchObject({
        ok: true,
        stopReason: "round-cap",
        suspension: { reason: "budget" },
      });
      expect(cleanupTerminalRecipientMailbox).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it("commits a staged background question only after durable INPUT_REQUIRED metadata", async () => {
    const originSessionId = "7a17fe53-9ca7-458d-88b1-546cb519f0d3";
    const toolRegistry = new ToolRegistry();
    let runner!: SubAgentRunner;
    toolRegistry.register(createAgentSendTool({ getRuntime: () => runner as unknown as import("../../tools/agent-send.js").AgentSendRuntime }));
    const subStore = makeSubStore();
    const namespace = openFeatureNamespace("subagent-messaging", undefined, { role: "ordinary" });
    const mailbox = new A2AAgentMessageMailbox(namespace);
    const parentDeliver = vi.fn(
      async (input: {
        childSessionId: string;
        message: { metadata?: unknown; messageId: string; parts: unknown[] };
      }) => {
        expect(
          metadataIfReadable(subStore.sessions.readSessionMetadataStrict(input.childSessionId)),
        ).toMatchObject({
          subAgentTaskState: "TASK_STATE_INPUT_REQUIRED",
          subAgentSuspensionReason: "question",
          subAgentSuspensionPrompt: "Which option?",
        });
        expect(input.message).toMatchObject({
          parts: [{ text: "Which option?" }],
          metadata: {
            taskState: "TASK_STATE_INPUT_REQUIRED",
            suspension: {
              reason: "question",
              prompt: "Which option?",
              resumeId: input.childSessionId,
            },
          },
        });
        return {
          ok: true as const,
          disposition: "mailbox" as const,
          messageId: input.message.messageId,
        };
      },
    );
    const bus = new A2AAgentMessageBus({
      parentBus: { deliverToParent: parentDeliver } as never,
      mailbox,
      resolveSender: (childSessionId) =>
        runner.resolveSubAgentSender(childSessionId),
      resolvePeer: (sender, recipient) =>
        runner.resolveSubAgentPeer(sender, recipient),
      createOriginActivityResolver: () => runner.createOriginActivityResolver(),
    });
    runner = new SubAgentRunner({
      parentDeps: { ...buildLoopDeps(toolRegistry), permissionManager: new PermissionManager(join(tmpHome, "question-commit-permissions.json")) },
      toolRegistry,
      subAgentMemoryManager: subStore,
      agentMessageBus: bus,
    });
    const provider = new ScriptedProvider([
      [
        {
          type: "tool_call",
          id: "question-send",
          name: "agent_send",
          input: {
            to: "parent",
            parts: [{ text: "Which option?" }],
            waitForReply: true,
          },
        },
        { type: "message_complete", stopReason: "tool_use" },
      ],
    ]);
    const restore = patchProvider(provider);
    try {
      const result = await runner.spawn({
        toolScope: PARENT_ALL_TOOL_SCOPE,
        title: "question child",
        instructions: "ask parent",
        originSessionId,
        background: true,
      });
      expect(result).toMatchObject({
        ok: true,
        stopReason: "input-required",
        suspension: { reason: "question", prompt: "Which option?" },
      });
      expect(parentDeliver).toHaveBeenCalledTimes(1);
      expect(provider.turnsServed).toBe(1);
      const stored = await namespace.readJson<{
        trees: Array<{ originSessionId: string; messageCount: number }>;
      }>("agent-mailbox.json", { trees: [] });
      expect(stored.trees).toEqual([{ originSessionId, messageCount: 1 }]);
      expect(
        permissionEvents().filter((entry) => entry.event === "agent_message_delivery"
          && entry.sessionId === originSessionId && entry.outcome === "delivered" && entry.reasonCode === "parent"),
      ).toHaveLength(1);
    } finally {
      restore();
    }
  });

  it("restores the durable waiting projection when commit and FAILED overwrite both fail", async () => {
    const originSessionId = "2a2ff020-7e25-48c7-8928-9f79b8d2e09d";
    const toolRegistry = new ToolRegistry();
    let runner!: SubAgentRunner;
    toolRegistry.register(createAgentSendTool({ getRuntime: () => runner as unknown as import("../../tools/agent-send.js").AgentSendRuntime }));
    const subStore = makeSubStore();
    const namespace = openFeatureNamespace("subagent-messaging", undefined, { role: "ordinary" });
    const mailbox = new A2AAgentMessageMailbox(namespace);
    const parentDeliver = vi.fn(async () => ({
      ok: false as const,
      reason: "storage-failed" as const,
    }));
    const bus = new A2AAgentMessageBus({
      parentBus: { deliverToParent: parentDeliver } as never,
      mailbox,
      resolveSender: (childSessionId) =>
        runner.resolveSubAgentSender(childSessionId),
      resolvePeer: (sender, recipient) =>
        runner.resolveSubAgentPeer(sender, recipient),
      createOriginActivityResolver: () => runner.createOriginActivityResolver(),
    });
    runner = new SubAgentRunner({
      parentDeps: { ...buildLoopDeps(toolRegistry), permissionManager: new PermissionManager(join(tmpHome, "question-fallback-permissions.json")) },
      toolRegistry,
      subAgentMemoryManager: subStore,
      agentMessageBus: bus,
    });
    const originalUpdate = subStore.sessions.updateSessionMetadata.bind(subStore.sessions);
    vi.spyOn(subStore.sessions, "updateSessionMetadata").mockImplementation(
      (id, edit, options) => originalUpdate(id, current => {
        const next = edit(current);
        if (next?.subAgentTaskState === "TASK_STATE_FAILED") {
          throw new Error("terminal overwrite failed");
        }
        return next;
      }, options),
    );
    const provider = new ScriptedProvider([
      [
        {
          type: "tool_call",
          id: "question-send-fallback",
          name: "agent_send",
          input: {
            to: "parent",
            parts: [{ text: "Which option?" }],
            waitForReply: true,
          },
        },
        { type: "message_complete", stopReason: "tool_use" },
      ],
    ]);
    const restore = patchProvider(provider);
    try {
      const result = await runner.spawn({
        toolScope: PARENT_ALL_TOOL_SCOPE,
        title: "question fallback",
        instructions: "ask parent",
        originSessionId,
        background: true,
      });
      expect(result).toMatchObject({
        ok: true,
        stopReason: "input-required",
        suspension: { reason: "question", prompt: "Which option?" },
      });
      expect(metadataIfReadable(subStore.sessions.readSessionMetadataStrict(result.childSessionId))).toMatchObject(
        {
          subAgentTaskState: "TASK_STATE_INPUT_REQUIRED",
          subAgentSuspensionReason: "question",
        },
      );
      expect(
        runner.getRunStatus(result.childSessionId, originSessionId),
      ).toMatchObject({
        taskState: "TASK_STATE_INPUT_REQUIRED",
        status: "waiting",
      });
      expect(parentDeliver).toHaveBeenCalledTimes(1);
      const stored = await namespace.readJson<{ trees?: unknown[] }>(
        "agent-mailbox.json",
        {},
      );
      expect(stored.trees ?? []).toEqual([]);
    } finally {
      restore();
    }
  });
});

describe("agent_spawn tool — resume surface + routing (PR-C)", () => {
  it("surfaces resumeId (= childSessionId) in an incomplete tool result so the parent LLM can continue", async () => {
    const tool = createAgentSpawnTool({
      getRunner: () =>
        ({
          spawn: async () => ({
            summary: "partial work",
            toolCallCount: 3,
            turnCount: 2,
            childSessionId: "sub-694c61eb-6115d94f-6034-4835-8e48-b3ec899e6ca0",
            entries: [],
            ok: true,
            stopReason: "round-cap",
            incomplete: true,
          }),
        }) as never,
      emit: () => undefined,
    });
    const r = await tool.execute(
      { title: "budget", instructions: "big task" },
      {
        cwd: process.cwd(),
        metadata: { sessionId: "e4712596-8b3b-4104-8fbc-4802d1e40a71", spawnDepth: 0 },
        extraAllowedDirectories: [],
      },
    );
    expect(r.isError).toBe(false);
    const parsed = JSON.parse(r.output);
    expect(parsed.incomplete).toBe(true);
    expect(parsed.resumeId).toBe("sub-694c61eb-6115d94f-6034-4835-8e48-b3ec899e6ca0");
  });

  it("does NOT surface resumeId on a clean (complete) spawn result", async () => {
    const tool = createAgentSpawnTool({
      getRunner: () =>
        ({
          spawn: async () => ({
            summary: "done",
            toolCallCount: 1,
            turnCount: 1,
            childSessionId: "sub-96a79935-ddf8d0af-b8d2-4c48-805d-a8c9b04f05ab",
            entries: [],
            ok: true,
            stopReason: "end_turn",
          }),
        }) as never,
      emit: () => undefined,
    });
    const r = await tool.execute(
      { title: "clean", instructions: "small task" },
      {
        cwd: process.cwd(),
        metadata: { sessionId: "e4712596-8b3b-4104-8fbc-4802d1e40a71", spawnDepth: 0 },
        extraAllowedDirectories: [],
      },
    );
    const parsed = JSON.parse(r.output);
    expect(parsed.incomplete).toBeUndefined();
    expect(parsed.resumeId).toBeUndefined();
  });

  it("routes to runner.resume (not spawn) when resumeId is present, forwarding instructions as the continuation", async () => {
    const resumeSpy = vi.fn(async () => ({
      summary: "resumed answer",
      toolCallCount: 0,
      turnCount: 1,
      childSessionId: "sub-75ee563d-86fc97ad-ce0e-442a-847a-fb30cf3f9af0",
      entries: [],
      ok: true,
      stopReason: "end_turn" as const,
    }));
    const spawnSpy = vi.fn();
    const tool = createAgentSpawnTool({
      getRunner: () => ({ resume: resumeSpy, spawn: spawnSpy }) as never,
      emit: () => undefined,
    });
    const r = await tool.execute(
      { instructions: "keep going", resumeId: "sub-75ee563d-86fc97ad-ce0e-442a-847a-fb30cf3f9af0" },
      {
        cwd: process.cwd(),
        metadata: { sessionId: "e4712596-8b3b-4104-8fbc-4802d1e40a71", spawnDepth: 0 },
        extraAllowedDirectories: [],
      },
    );
    expect(r.isError).toBe(false);
    expect(resumeSpy).toHaveBeenCalledTimes(1);
    expect((resumeSpy.mock.calls[0] as unknown[])[0]).toBe("sub-75ee563d-86fc97ad-ce0e-442a-847a-fb30cf3f9af0");
    expect((resumeSpy.mock.calls[0] as unknown[])[1]).toBe("keep going");
    expect((resumeSpy.mock.calls[0] as unknown[])[4]).toBe("e4712596-8b3b-4104-8fbc-4802d1e40a71");
    expect(spawnSpy).not.toHaveBeenCalled();
    const parsed = JSON.parse(r.output);
    expect(parsed.summary).toBe("resumed answer");
  });

  it("surfaces a resume-exhausted refusal as a tool error", async () => {
    const tool = createAgentSpawnTool({
      getRunner: () =>
        ({
          resume: async () => ({
            summary: "sub-agent resume: exhausted (resumeCount=3 >= 3)",
            toolCallCount: 0,
            turnCount: 0,
            childSessionId: "sub-983e476e-8ffc1771-7bd3-44b0-82e1-835d44fd3712",
            entries: [],
            ok: false,
            error: "sub-agent resume: exhausted (resumeCount=3 >= 3)",
            resumeRefusal: "exhausted" as const,
          }),
        }) as never,
      emit: () => undefined,
    });
    const r = await tool.execute(
      { instructions: "continue", resumeId: "sub-983e476e-8ffc1771-7bd3-44b0-82e1-835d44fd3712" },
      {
        cwd: process.cwd(),
        metadata: { sessionId: "e4712596-8b3b-4104-8fbc-4802d1e40a71", spawnDepth: 0 },
        extraAllowedDirectories: [],
      },
    );
    expect(r.isError).toBe(true);
    const parsed = JSON.parse(r.output);
    expect(parsed.error).toMatch(/exhausted/i);
  });

  it("allows a resume from the parent loop but a sub-agent cannot resume (spawnDepth >= 1 refused)", async () => {
    const resumeSpy = vi.fn();
    const tool = createAgentSpawnTool({
      getRunner: () => ({ resume: resumeSpy }) as never,
      emit: () => undefined,
    });
    // Subagent depth must refuse agent_spawn before routing to resume.
    const r = await tool.execute(
      { instructions: "nested resume", resumeId: "sub-07d1bb2c-d73e5160-e94e-4913-863f-de10b10fb3ae" },
      {
        cwd: process.cwd(),
        metadata: { sessionId: "ddc9e669-1942-44ce-8019-a29d3619a2c1", spawnDepth: 1 },
        extraAllowedDirectories: [],
      },
    );
    expect(r.isError).toBe(true);
    expect(JSON.parse(r.output).error).toBe(t("be_agentSpawn.depthLimit"));
    expect(resumeSpy).not.toHaveBeenCalled();
  });
});
