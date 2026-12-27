import { describe, expect, it, vi } from "vitest";
import { answeringRequestAndWait } from "../../../__tests__/support/answering-approval-gate.js";
import type { ConversationLoop as LoopContext } from "../../conversation-loop.js";
import { gateCrossAgentInterceptedMetaTools } from "../query-loop.js";
import type { ToolUseBlock } from "../../../tools/executor.js";

function gateSelf(
  requestAndWait = vi.fn(),
  currentAbortController: AbortController | null = null,
) {
  return {
    deps: { approvalGate: { requestAndWait } },
    currentAbortController,
  } as unknown as LoopContext;
}

const NOTHING_OFFERED = { loaded: [], heldBack: [], skills: [], definition: () => undefined };

describe("intercepted meta gate — direct user", () => {
  it("uses the ordinary meta route for direct user operations", async () => {
    const requestAndWait = vi.fn();
    const self = gateSelf(requestAndWait);
    const toolUses: ToolUseBlock[] = [
      { id: "plugin-expand", name: "request_plugin", input: { pluginId: "untrusted" } },
      { id: "tool-expand", name: "tool_search", input: { query: "shell" } },
      { id: "ordinary-read", name: "read_file", input: { path: "README.md" } },
    ];

    const result = await gateCrossAgentInterceptedMetaTools(
      self,
      toolUses,
      undefined,
      "llm-tool-arg",
      "user-session",
      NOTHING_OFFERED,
    );

    expect(result.approved).toEqual(toolUses);
    expect(result.denied).toEqual([]);
    expect(requestAndWait).not.toHaveBeenCalled();
  });
});

describe("intercepted meta gate — sub-agent ask", () => {
  it("hands the turn's abort signal to the approval gate", async () => {
    const turn = new AbortController();
    const requestAndWait = answeringRequestAndWait(() => ({ choice: "allow-once" }));
    const self = gateSelf(requestAndWait, turn);
    const toolUses: ToolUseBlock[] = [
      { id: "plugin-expand", name: "request_plugin", input: { pluginId: "helper" } },
    ];

    const result = await gateCrossAgentInterceptedMetaTools(
      self,
      toolUses,
      "sub-agent helper",
      "llm-tool-arg",
      "sub-session",
      NOTHING_OFFERED,
    );

    expect(result.approved).toEqual(toolUses);
    // User stop must cancel the pending approval ask rather than wait for its timeout.
    expect(requestAndWait).toHaveBeenCalledWith(
      expect.objectContaining({ abortSignal: turn.signal }),
    );
  });
});
