import { afterEach, describe, expect, it, vi } from "vitest";
import { ConversationLoop } from "../conversation-loop.js";
import type { LLMProvider, StreamEvent, StreamTurnParams } from "../llm/types.js";
import { issueUnattendedTurnAuthority } from "../../shared/authorization-required.js";
import { createAskUserQuestionTool } from "../../tools/ask-user-question.js";
import type { Tool } from "../../tools/base.js";
import { createFileTools } from "../../tools/file-tools.js";
import { ToolRegistry } from "../../tools/registry.js";
import { createWorkflowTemplateProposeTool } from "../../tools/workflow-template-propose.js";
import { makeBasicConversationLoopDeps } from "./support/conversation-loop-fixtures.js";
import { patchLoopProvider } from "./support/subagent-loop-fixtures.js";

const WATCHED = ["ask_user_question", "open_document", "workflow_template_propose"];
const argv = process.argv;

afterEach(() => {
  process.argv = argv;
  vi.restoreAllMocks();
});

/** Calls `call` in its first request, then answers. Keeps the tool names of every request. */
class RecordingProvider implements LLMProvider {
  readonly vendor = "openai" as const;
  readonly lists: string[][] = [];
  constructor(private readonly call?: { name: string; input: Record<string, unknown> }) {}
  async *streamTurn(params: StreamTurnParams): AsyncIterable<StreamEvent> {
    this.lists.push((params.tools ?? []).map((tool) => tool.name));
    const call = this.lists.length === 1 ? this.call : undefined;
    if (call) yield { type: "tool_call", id: "call-1", ...call } as StreamEvent;
    else yield { type: "text_delta", text: "done" } as StreamEvent;
    yield { type: "message_complete", stopReason: call ? "tool_use" : "end_turn", usage: { inputTokens: 1, outputTokens: 1 } } as StreamEvent;
  }
}

function makeLoop(provider: LLMProvider, headless: boolean, alwaysOffered = false) {
  patchLoopProvider(provider);
  const toolRegistry = new ToolRegistry();
  const tools: Tool[] = [
    ...createFileTools().filter((tool) => tool.name === "open_document"),
    createAskUserQuestionTool({ getGate: () => undefined }),
    createWorkflowTemplateProposeTool({ propose: () => ({ id: "p", graphHash: "h" }) } as never),
  ];
  for (const tool of tools) {
    if (alwaysOffered) Object.defineProperty(tool, "offeredInSession", { value: undefined });
    toolRegistry.register(tool);
  }
  return new ConversationLoop(makeBasicConversationLoopDeps({ toolRegistry, ...(headless ? { headless: true } : {}) }));
}

const WRITTEN = { inputOrigin: "agent-message" as const };
const ownerAway = () => ({ inputOrigin: "user-keyboard" as const, unattendedAuthority: issueUnattendedTurnAuthority() });
const KINDS = [
  { kind: "a chat", exec: false, headless: false, away: false, offered: WATCHED },
  { kind: "a routine", exec: false, headless: true, away: false, offered: ["ask_user_question"] },
  { kind: "a one-shot run", exec: true, headless: false, away: true, offered: ["open_document"] },
  { kind: "a sub-agent of a one-shot run", exec: true, headless: false, away: false, offered: ["open_document", "workflow_template_propose"] },
] as const;

describe("tools of a run nobody attends", () => {
  it.each(KINDS)("offers $kind only what can succeed there", async ({ exec, headless, away, offered }) => {
    if (exec) process.argv = [...argv, "--exec"];
    const provider = new RecordingProvider();
    await makeLoop(provider, headless).runTurn("go", {}, undefined, away ? ownerAway() : WRITTEN);
    expect(provider.lists).toHaveLength(1);
    expect(provider.lists[0]?.toSorted()).toEqual(offered);
  });

  it.each(KINDS)("the proposal call is refused for want of a person exactly where $kind does not list it", async ({ exec, headless, away, offered }) => {
    if (exec) process.argv = [...argv, "--exec"];
    const provider = new RecordingProvider({ name: "workflow_template_propose", input: {} });
    const loop = makeLoop(provider, headless, true);
    await loop.runTurn("go", {}, undefined, away ? ownerAway() : WRITTEN);
    // A headless turn is stopped by the permission step, before the tool's own check.
    const refused = /human-confirmation-unavailable|Nobody can approve this request/.test(JSON.stringify(loop.getHistory().getMessages()));
    expect(refused).toBe(!(offered as readonly string[]).includes("workflow_template_propose"));
  });

  it("keeps one list through every request of an unattended turn, and gives the tool back when a person writes", async () => {
    const provider = new RecordingProvider({ name: "ask_user_question", input: { questions: [] } });
    const loop = makeLoop(provider, false);
    await loop.runTurn("go", {}, undefined, ownerAway());
    expect(provider.lists).toHaveLength(2);
    expect(provider.lists[1]).toEqual(provider.lists[0]);
    expect(provider.lists[0]).not.toContain("workflow_template_propose");
    await loop.runTurn("now I am here", {}, undefined, WRITTEN);
    expect(provider.lists[2]).toContain("workflow_template_propose");
  });
});
