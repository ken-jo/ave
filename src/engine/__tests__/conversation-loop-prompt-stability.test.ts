// Keep the cached prompt stable; varying turn facts are written into the turn's user message once and repeated.
import { afterEach, describe, expect, it, vi } from "vitest";

import { ConversationLoop } from "../conversation-loop.js";
import type { GenericMessage, LLMProvider, StreamEvent, StreamTurnParams } from "../llm/types.js";
import { ToolRegistry } from "../../tools/registry.js";
import { SystemPromptBuilder } from "../../prompts/system-prompt-builder.js";
import { makePromptMemorySource } from "../../prompts/__tests__/test-helpers.js";
import { makeBasicConversationLoopDeps } from "./support/conversation-loop-fixtures.js";
import { userKeyboardTurn } from "../../__tests__/support/user-keyboard-turn.js";

import { randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { createChatGroupLifecycle } from "../../boot/chat-group-lifecycle.js";
import {
  createConversationLoop,
  createRoutineConversationLoop,
  createSideChatConversationLoop,
} from "../../boot/conversation.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { t } from "../../i18n/index.js";
import { runExecTurn } from "../../main/exec-mode.js";
import { MemoryManager } from "../../memory/memory-manager.js";
import { ApprovalGate } from "../../permissions/approval-gate.js";
import { RoutineEngine } from "../../routines/routine-engine.js";
import { createDynamicTool } from "../../tools/base.js";
import { patchLoopProvider } from "./support/subagent-loop-fixtures.js";

const offlineFetch: typeof fetch = async () => Response.error();

class RecordingProvider implements LLMProvider {
  readonly vendor = "claude" as const;
  readonly requests: StreamTurnParams[] = [];

  constructor(private readonly firstTurn?: StreamEvent[]) {}

  async *streamTurn(input: StreamTurnParams): AsyncIterable<StreamEvent> {
    this.requests.push(input);
    if (this.requests.length === 1 && this.firstTurn) {
      yield* this.firstTurn;
      return;
    }
    yield { type: "text_delta", text: `answer ${this.requests.length}` };
    yield { type: "message_complete", stopReason: "end_turn" };
  }
}

function makeLoop(provider: LLMProvider): { loop: ConversationLoop; builder: SystemPromptBuilder } {
  const builder = new SystemPromptBuilder({
    memoryManager: makePromptMemorySource({
      getAgentsMd: () => "# Project rules",
      getPromptMemoryIndex: () => "- [Release](./release.md)",
      selectRelevantMemories: (query: string) => ({
        entries: [],
        context: query.length > 0 ? `note ranked for: ${query}` : "",
        usedTokens: 0,
      }),
    }),
    toolRegistry: new ToolRegistry(),
  });
  const loop = new ConversationLoop(makeBasicConversationLoopDeps({
    systemPromptBuilder: builder,
    disableSessionPersistence: true,
    networkFetch: offlineFetch,
  }));
  (loop as { provider: LLMProvider | null }).provider = provider;
  return { loop, builder };
}

// Host text a request carries after the user's own words (the projection puts it after the row's first part).
function hostText(row: GenericMessage): string {
  if (row.role !== "user" || typeof row.content === "string") return "";
  return row.content.slice(1).map((p) => (p.type === "text" ? p.text : "")).join("\n");
}

function expectAlternatingUserRows(messages: GenericMessage[]): void {
  for (let i = 1; i < messages.length; i++) {
    expect(messages[i - 1]!.role === "user" && messages[i]!.role === "user").toBe(false);
  }
}

describe("system prompt stability across turns", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("sends identical system prompt bytes on two consecutive turns of one session", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-15T09:30:05Z"));
    const provider = new RecordingProvider();
    const { loop } = makeLoop(provider);

    await loop.runTurn("plan the release budget", undefined, undefined, { ...userKeyboardTurn() });
    vi.setSystemTime(new Date("2026-10-15T09:41:47Z"));
    await loop.runTurn("now draft the changelog", undefined, undefined, { ...userKeyboardTurn() });

    expect(provider.requests).toHaveLength(2);
    const [first, second] = provider.requests as [StreamTurnParams, StreamTurnParams];
    expect(Buffer.from(second.systemPrompt, "utf8").equals(Buffer.from(first.systemPrompt, "utf8"))).toBe(true);
    expect(first.systemPrompt).not.toContain("Date:");
    expect(first.systemPrompt).not.toContain("note ranked for");
    expect(first.systemPrompt).toContain("<environment>");
  });

  it("keeps the prompt identical when the title is set mid-session and on a staged-origin turn", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-15T09:30:05Z"));
    const provider = new RecordingProvider();
    const { loop, builder } = makeLoop(provider);

    await loop.runTurn("plan the release budget", undefined, undefined, { ...userKeyboardTurn() });
    builder.setSessionTitle("Release planning");
    await loop.runTurn("now draft the changelog", undefined, undefined, { ...userKeyboardTurn() });
    await loop.runTurn("check the reminder", undefined, undefined, {
      ...userKeyboardTurn(),
      originSource: "overlay:test",
    });

    const [first, second, staged] = provider.requests as [StreamTurnParams, StreamTurnParams, StreamTurnParams];
    expect(second.systemPrompt).toBe(first.systemPrompt);
    expect(staged.systemPrompt).toBe(first.systemPrompt);
    expect(first.systemPrompt).not.toContain("Release planning");
    expect(first.systemPrompt).not.toContain("overlay-trigger-origin-guidance");
    expect(hostText(second.messages.at(-1)!)).toContain("Release planning");
    expect(hostText(second.messages.at(-1)!)).not.toContain("overlay-trigger-origin-guidance");
    expect(hostText(staged.messages.at(-1)!)).toContain("<overlay-trigger-origin-guidance");
    for (const request of provider.requests) expectAlternatingUserRows(request.messages);
  });

  it.each([
    ["2026-12-30", "2026-12-31"],
    ["2026-12-31", "2027-01-01"],
    ["2028-02-28", "2028-02-29"],
    ["2028-02-29", "2028-03-01"],
  ])("appends a date once at local midnight from %s to %s without rewriting history", async (before, after) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(`${before}T23:59:59`));
    const provider = new RecordingProvider();
    const { loop } = makeLoop(provider);
    async function send(input: string) {
      const index = provider.requests.length;
      await loop.runTurn(input, undefined, undefined, userKeyboardTurn());
      expect(provider.requests).toHaveLength(index + 1);
      const request = provider.requests[index];
      const user = request?.messages.at(-1);
      if (!request || user?.role !== "user") throw new Error("Missing user input");
      return { request, context: hostText(user), bytes: JSON.stringify(request.messages) };
    }

    const first = await send("start");
    expect(first.context).toContain(`Date: ${before}`);

    vi.setSystemTime(new Date(`${after}T00:00:00`));
    const second = await send("continue");
    expect(second.request.systemPrompt).toBe(first.request.systemPrompt);
    expect(second.request.tools).toEqual(first.request.tools);
    expect(JSON.stringify(second.request.messages.slice(0, first.request.messages.length))).toBe(first.bytes);
    expect(second.context).toContain(`Date: ${after}`);

    const third = await send("finish");
    expect(JSON.stringify(third.request.messages.slice(0, second.request.messages.length))).toBe(second.bytes);
    expect(third.context).not.toContain("Date:");
  });

  it("writes the date and ranked notes into the user message once and repeats them unchanged", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-15T09:30:05Z"));
    const provider = new RecordingProvider();
    const { loop } = makeLoop(provider);

    await loop.runTurn("plan the release budget", undefined, undefined, { ...userKeyboardTurn() });
    vi.setSystemTime(new Date("2026-10-15T09:41:47Z"));
    await loop.runTurn("now draft the changelog", undefined, undefined, { ...userKeyboardTurn() });

    const [first, second] = provider.requests as [StreamTurnParams, StreamTurnParams];
    const firstUser = first.messages.at(-1)!;
    const secondUser = second.messages.at(-1)!;
    // Turn context belongs inside its user message, never in a separate user row.
    expect(hostText(firstUser)).toMatch(/Date: \d{4}-\d{2}-\d{2} \(UTC[+-]\d{2}:\d{2}, /);
    expect(hostText(firstUser)).not.toMatch(/T\d{2}:\d{2}/);
    expect(hostText(firstUser)).toContain("note ranked for: plan the release budget");
    // The next turn sends only what changed: the notes, not the date.
    expect(hostText(secondUser)).toContain("note ranked for: now draft the changelog");
    expect(hostText(secondUser)).not.toContain("Date:");
    expectAlternatingUserRows(first.messages);
    expectAlternatingUserRows(second.messages);

    // The first request is an exact prefix of the second, turn context included.
    expect(second.messages.slice(0, first.messages.length)).toEqual(first.messages);
    const stored = loop.history.getMessages().filter((m) => m.role === "user");
    expect(stored.map((m) => m.meta?.hostParts?.length)).toEqual([1, 1]);
    expect(stored[0]!.content).toBe("plan the release budget");
  });
});

describe("secret exposure guidance at the provider boundary", () => {
  function expectGuidance(requests: StreamTurnParams[]): void {
    expect(requests.length).toBeGreaterThan(0);
    const guidance = t("be_systemPromptBuilder.secretExposureGuidance");
    expect(guidance).not.toBe("be_systemPromptBuilder.secretExposureGuidance");
    for (const request of requests) expect(request.systemPrompt.split(guidance)).toHaveLength(2);
  }

  it.each(["main chat", "group chat", "pane chat", "routine", "headless exec"] as const)(
    "sends the guidance once for %s",
    async (route) => {
      const root = await mkdtemp(join(tmpdir(), "ave-guidance-route-"));
      const memoryManager = new MemoryManager({ aveDir: root });
      const toolRegistry = new ToolRegistry();
      const systemPromptBuilder = new SystemPromptBuilder({ memoryManager, toolRegistry });
      const provider = new RecordingProvider();
      const { hasProviderSpy, refreshProviderSpy } = patchLoopProvider(provider);
      const headlessGate = new ApprovalGate(null, undefined, undefined, undefined, { onDenied: () => {} });
      const deps = {
        ...makeBasicConversationLoopDeps({ toolRegistry, memoryManager, systemPromptBuilder }),
        networkFetch: offlineFetch,
        pluginRuntime: {
          listPluginCards: () => [],
          clearSessionActivated: () => {},
        },
        getDefaultProject: () => ({ projectRoot: root, projectName: "Fixture" }),
        authorizeProject: (projectRoot: string) => ({ projectRoot }),
      } as unknown as Parameters<typeof createConversationLoop>[0];

      let loop: ConversationLoop | undefined;
      try {
        if (route === "routine") {
          const engine = new RoutineEngine({ createConversationLoop: ({ scope }) => createRoutineConversationLoop(deps, { scope }) });
          await engine.runRoutine({ id: "fixture", trigger: "schedule", prePrompt: "Summarize the fixture" });
        } else if (route === "headless exec") {
          loop = createConversationLoop({ ...deps, approvalGate: headlessGate });
          const output = new PassThrough();
          const errors = new PassThrough();
          let stderr = "";
          errors.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
          const code = await runExecTurn({
            conversationLoop: loop,
            permissionManager: deps.permissionManager,
            approvalGate: headlessGate,
            settingsService: deps.settingsService,
            stdout: output,
            stderr: errors,
            readStdin: async () => "",
            isAuthorizedProjectRoot: (path) => path === root,
          }, { secret: null, turn: { cwd: root, prompt: "Summarize the fixture", approveMode: "default", output: "json" } });
          expect(code, stderr).toBe(0);
        } else {
          if (route === "pane chat") {
            loop = createSideChatConversationLoop({ ...deps, sideChatMemoryManager: memoryManager, paneWindowId: 1 });
          } else if (route === "group chat") {
            const groups = createChatGroupLifecycle(() => createConversationLoop(deps));
            loop = groups.reserve(new AbortController().signal, "fixture-tile", "Fixture group").loop!;
          } else {
            loop = createConversationLoop(deps);
          }
          await loop.runTurn("Summarize the fixture", undefined, undefined, userKeyboardTurn());
        }
        expectGuidance(provider.requests);
      } finally {
        hasProviderSpy.mockRestore();
        refreshProviderSpy.mockRestore();
        headlessGate.disposeAll();
        await loop?.cleanupSession();
        memoryManager.sessions.closeSearchIndex();
        await cleanupTmpDir(root);
      }
    },
  );

  it("keeps a synthetic read value out of the guidance and host notes", async () => {
    const sentinel = `fixture-read-${randomUUID()}`;
    const provider = new RecordingProvider([
      { type: "tool_call", id: "inspect", name: "inspect_fixture", input: {} },
      { type: "message_complete", stopReason: "tool_use" },
    ]);
    const toolRegistry = new ToolRegistry();
    toolRegistry.register(createDynamicTool({
      name: "inspect_fixture",
      description: "Inspect a synthetic record.",
      category: "read",
      source: "builtin",
      isReadOnly: () => true,
      jsonSchema: { type: "object", properties: {} },
      execute: async () => ({ output: sentinel, isError: false }),
    }));
    const builder = new SystemPromptBuilder({ memoryManager: makePromptMemorySource(), toolRegistry });
    const loop = new ConversationLoop(makeBasicConversationLoopDeps({
      systemPromptBuilder: builder,
      toolRegistry,
      disableSessionPersistence: true,
      networkFetch: offlineFetch,
    }));
    (loop as { provider: LLMProvider | null }).provider = provider;
    await loop.runTurn("Inspect the synthetic record", undefined, undefined, userKeyboardTurn());

    expect(provider.requests).toHaveLength(2);
    const messages = provider.requests[1]!.messages;
    expect(messages.filter((message) => message.role === "tool_result")).toEqual([
      expect.objectContaining({ toolUseId: "inspect", content: sentinel }),
    ]);
    for (const request of provider.requests) {
      expect(request.systemPrompt).not.toContain(sentinel);
      const notes = request.messages.map((message) =>
        message.role === "tool_result" ? { ...message, content: undefined } : message,
      );
      expect(JSON.stringify(notes)).not.toContain(sentinel);
    }
    expectGuidance(provider.requests);
  });
});
