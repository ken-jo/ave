// @vitest-environment jsdom
import "../../../../../test/renderer/setup.js";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { makeMockAveApi, makeMockAveNamespace } from "../../../../../test/renderer/mock-ave-api.js";
import { TooltipProvider } from "../../../../components/ui/tooltip.js";
import type { AveApi } from "../../types.js";
import type { SessionListRow } from "../../../../shared/session-lookup.js";
import { SubAgentConversationDialog } from "../SubAgentConversationDialog.js";

afterEach(() => { vi.unstubAllGlobals(); });

it("shows a page of the transcript in the dialog, and the transcript where the person was on the way back", async () => {
  vi.stubGlobal("ave", makeMockAveNamespace().ns);
  const api = makeMockAveApi().api as unknown as AveApi;
  api.chatGetSubAgentTranscript = vi.fn(async () => ({
    ok: true as const,
    childSessionId: "child-1",
    messages: [
      { index: 0, role: "assistant" as const, content: "", toolCalls: [{ id: "tu-page", name: "render_html", input: {} }] },
      { index: 1, role: "tool_result" as const, toolUseId: "tu-page", toolName: "render_html",
        content: JSON.stringify({ kind: "ave.render_html", title: "매출 보고서", html: "<p>보고서</p>" }) },
    ],
  }));
  const session = { id: "child-1", originSessionId: "parent-1", title: "조사", modifiedAt: "2026-01-01T00:00:00.000Z" } as SessionListRow;
  render(<TooltipProvider><SubAgentConversationDialog api={api} session={session} onClose={vi.fn()} /></TooltipProvider>);
  const dialog = screen.getByTestId("subagent-conversation-dialog");
  const open = await within(dialog).findByTestId("html-preview-open");
  expect(within(dialog).queryByTestId("html-page-view")).toBeNull();

  dialog.scrollTop = 400;
  fireEvent.click(open);
  expect(within(dialog).getByTestId("html-page-view")).toHaveTextContent("매출 보고서");
  expect(open.closest(".hidden")).not.toBeNull();

  // What the browser does when the content gets shorter.
  dialog.scrollTop = 0;
  fireEvent.click(within(dialog).getByTestId("subagent-page-back"));
  expect(dialog.scrollTop).toBe(400);
  expect(within(dialog).queryByTestId("html-page-view")).toBeNull();
  expect(open.closest(".hidden")).toBeNull();
});
