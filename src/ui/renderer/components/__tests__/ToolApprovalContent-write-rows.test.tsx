// @vitest-environment jsdom
import "../../../../../test/renderer/setup.js";
import { describe, expect, it, vi } from "vitest";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { TEST_IDS } from "../../../../shared/test-ids.js";
import { renderApproval } from "./support/render-approval.js";

describe("the files switch on a proposed schedule", () => {
  const request = { id: "sched-files", category: "tool" as const, toolName: "routine_schedule", toolCategory: "write" as const,
    args: { execution: "llm-session", prePrompt: "check" }, reason: "write", source: "builtin" as const, createdAt: 0, requireExplicit: true };
  const allowOnce = () => fireEvent.click(screen.getByTestId(TEST_IDS.approveButton));

  it.each([true, false])("answers with the switch as the person left it (%s)", async (on) => {
    const onDecide = vi.fn();
    renderApproval({ ...request, scheduleFiles: { project: "notes" } }, onDecide);
    const toggle = screen.getByRole("switch", { name: "이 프로젝트의 파일을 고칠 수 있음" });
    expect(toggle).toBeChecked();
    expect(screen.getByText(/notes 안의 파일/)).toBeInTheDocument();
    if (!on) fireEvent.click(toggle);
    allowOnce();
    await waitFor(() => expect(onDecide).toHaveBeenCalledExactlyOnceWith("allow-once", undefined, { scheduleFilesOn: on }));
  });

  it("shows no switch on any other card", async () => {
    const onDecide = vi.fn();
    renderApproval(request, onDecide);
    expect(screen.queryByRole("switch")).toBeNull();
    allowOnce();
    await waitFor(() => expect(onDecide).toHaveBeenCalledExactlyOnceWith("allow-once", undefined));
  });
});

describe("write approval review rows", () => {
  it("names the item a write changes and whether it connects to this chat, without the raw input", () => {
    renderApproval({ id: "sched-update", category: "tool", toolName: "routine_schedule", toolCategory: "write",
      args: { action: "update", routineId: "r-42", prePrompt: "x" }, reason: "write",
      source: "builtin", createdAt: 0, requireExplicit: true }, vi.fn());
    expect(screen.getByTestId("tool-approval-input").textContent).toBe("r-42");
  });

  it("shows 이 대화에 연결 as its own row when a write connects to this chat", () => {
    renderApproval({ id: "sched-add", category: "tool", toolName: "routine_schedule", toolCategory: "write",
      args: { execution: "llm-session", prePrompt: "check" }, reason: "write",
      source: "builtin", createdAt: 0, requireExplicit: true }, vi.fn());
    expect(screen.getByTestId("tool-approval-connect-row")).toHaveTextContent("이 대화에 연결");
  });
});
