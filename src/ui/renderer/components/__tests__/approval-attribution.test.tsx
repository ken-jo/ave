// @vitest-environment jsdom
/** Conversation attribution on the surface that raises an approval: the modal itself. Sub-agents and side chats block on
 * approvals from conversations the user is not looking at, so the modal must name the asking conversation. */
import "../../../../../test/renderer/setup.js";
import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { ToolApprovalContent } from "../ToolApprovalContent.js";
import type { ApprovalRequest } from "../../types.js";

function makeRequest(overrides: Partial<ApprovalRequest> = {}): ApprovalRequest {
  return {
    id: "req-1",
    category: "tool",
    toolName: "fs_write",
    toolCategory: "write",
    args: { path: "/tmp/out.txt" },
    reason: "state-changing tool",
    source: "builtin",
    createdAt: Date.now(),
    requireExplicit: true,
    trustOrigin: "llm-tool-arg",
    reviewerVerdict: { level: "medium", reason: "test" },
    ...overrides,
  };
}

describe("ToolApprovalContent conversation attribution", () => {
  it("names the conversation that raised the card by the label its surface gave it", () => {
    render(
      <ToolApprovalContent
        conversationLabel="분기 회의록 정리"
        open
        request={makeRequest({ sessionId: "side-chat-7f21" })}
        onDecide={vi.fn()}
      />,
    );

    expect(screen.getByTestId("approval-conversation")).toHaveTextContent("분기 회의록 정리");
    expect(screen.getByTestId("approval-conversation")).not.toHaveTextContent("side-chat-7f21");
  });

  it("names the conversation by its title in the review details too, never by its id", () => {
    render(
      <ToolApprovalContent
        conversationLabel="분기 회의록 정리"
        conversationTitle="분기 회의록 정리"
        open
        request={makeRequest({ sessionId: "side-chat-7f21" })}
        onDecide={vi.fn()}
      />,
    );

    const details = screen.getByTestId("approval-review-details");
    const id = screen.getByTestId("approval-conversation-id");
    expect(details.contains(id)).toBe(true);
    // A name stands in quotation marks, so the row reads as "which conversation" and not as part of the sentence.
    expect(id).toHaveTextContent("“분기 회의록 정리”");
    expect(id).not.toHaveTextContent("side-chat-7f21");
  });

  it("distinguishes two conversations asking for the same tool", () => {
    const { unmount } = render(
      <ToolApprovalContent
        conversationLabel="conv-a"
        open
        request={makeRequest({ id: "a", sessionId: "conv-a" })}
        onDecide={vi.fn()}
      />,
    );
    expect(screen.getByTestId("approval-conversation-id")).toHaveTextContent("conv-a");
    unmount();

    render(
      <ToolApprovalContent
        conversationLabel="conv-b"
        open
        request={makeRequest({ id: "b", sessionId: "conv-b" })}
        onDecide={vi.fn()}
      />,
    );
    const shown = screen.getByTestId("approval-conversation-id");
    expect(shown).toHaveTextContent("conv-b");
    expect(shown).not.toHaveTextContent("conv-a");
  });

  it("marks a host request that belongs to no conversation", () => {
    render(
      <ToolApprovalContent
        conversationLabel="대화 없음 (호스트 요청)"
        open
        request={makeRequest()}
        onDecide={vi.fn()}
      />,
    );

    expect(screen.getByTestId("approval-conversation-id")).toHaveTextContent(
      "대화 없음 (호스트 요청)",
    );
    // The marker is the app's own sentence, no name: it takes no quotation marks.
    expect(screen.getByTestId("approval-conversation-id").textContent).not.toContain("“");
  });

  it("names the conversation by its title in the details where the card's label is the message that asked", () => {
    render(
      <ToolApprovalContent
        conversationLabel="테스트를 실행해 주세요."
        conversationTitle="분기 회의록 정리"
        open
        request={makeRequest({ sessionId: "conv-a" })}
        onDecide={vi.fn()}
      />,
    );
    expect(screen.getByTestId("approval-conversation")).toHaveTextContent("테스트를 실행해 주세요.");
    expect(screen.getByTestId("approval-conversation-id")).toHaveTextContent("“분기 회의록 정리”");
  });

  it("leaves a surface's own words for itself without quotation marks", () => {
    render(
      <ToolApprovalContent
        conversationLabel="사이드 채팅"
        open
        request={makeRequest({ sessionId: "side-chat-7f21" })}
        onDecide={vi.fn()}
      />,
    );
    expect(screen.getByTestId("approval-conversation-id").textContent).toBe("사이드 채팅");
  });

  it("spells out a hidden character in the conversation's name, as in the other names on the card", () => {
    render(
      <ToolApprovalContent
        conversationLabel={"report\u202Etxt.exe"}
        conversationTitle={"report\u202Etxt.exe"}
        open
        request={makeRequest({ sessionId: "conv-a" })}
        onDecide={vi.fn()}
      />,
    );
    const shown = screen.getByTestId("approval-conversation-id").textContent ?? "";
    expect(shown).not.toContain("\u202E");
    expect(shown).toContain("U+202E");
  });
});
