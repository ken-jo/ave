// @vitest-environment jsdom
import "../../../../../test/renderer/setup.js";
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { TooltipProvider } from "../../../../components/ui/tooltip.js";
import { ToolGroupWithView as ToolGroupCard } from "../../../../__tests__/support/transcript-controls.js";
import type { ChatEntry } from "../../../../lib/chat-stream-state.js";

type ToolEntry = Extract<ChatEntry, { kind: "tool_group" }>["tools"][number];

function shellTool(toolUseId: string, overrides: Partial<ToolEntry> = {}): ToolEntry {
  return {
    toolUseId,
    name: "bash",
    displayOrder: 0,
    status: "running",
    input: { command: "make" },
    startedAt: Date.now(),
    ...overrides,
  };
}

function renderGroup(tools: ToolEntry[]) {
  return render(
    <TooltipProvider>
      <ToolGroupCard
        group={{
          kind: "tool_group",
          groupId: "g1",
          groupIds: ["g1"],
          status: tools.some((tool) => tool.status === "running") ? "running" : "done",
          tools,
        }}
      />
    </TooltipProvider>,
  );
}

describe("ToolGroupCard live output", () => {
  afterEach(() => {
    cleanup();
  });

  it("shows the newest line of a running tool inside its row, and the last lines once the row is open", () => {
    const lines = Array.from({ length: 9 }, (_, index) => `line ${index + 1}`).join("\n");
    renderGroup([shellTool("t1", { liveOutput: `${lines}\n` })]);
    expect(within(screen.getByTestId("tool-row-header")).getByTestId("tool-live-line").textContent).toBe("line 9");
    expect(screen.queryByTestId("tool-live-output")).toBeNull();
    fireEvent.click(screen.getByTestId("tool-row-header"));
    expect(screen.queryByTestId("tool-live-line")).toBeNull();
    const live = screen.getByTestId("tool-live-output");
    expect(live.textContent).toBe(["line 4", "line 5", "line 6", "line 7", "line 8", "line 9"].join("\n"));
  });

  it("renders a carriage-return progress line as its latest state without terminal codes", () => {
    renderGroup([shellTool("t1", { liveOutput: "\u001b[32mfetch 10%\rfetch 55%\rfetch 90%\u001b[0m" })]);
    expect(screen.getByTestId("tool-live-line").textContent).toBe("fetch 90%");
  });

  it("shows the newest running tool's line on a collapsed group, and each tool's line on its own row", () => {
    renderGroup([
      shellTool("t1", { liveOutput: "first\n" }),
      shellTool("t2", { displayOrder: 1, liveOutput: "second\n" }),
    ]);
    const texts = () => screen.getAllByTestId("tool-live-line").map((node) => node.textContent);
    expect(texts()).toEqual(["second"]);
    fireEvent.click(screen.getAllByRole("button")[0]!);
    expect(texts()).toEqual(["first", "second"]);
  });

  it("shows a status note as plain text in place of the output", () => {
    renderGroup([shellTool("t1", { liveNote: "Preparing sandbox", liveOutput: "out\n" })]);
    expect(screen.getByTestId("tool-live-line").textContent).toBe("Preparing sandbox");
    fireEvent.click(screen.getByTestId("tool-row-header"));
    const live = screen.getByTestId("tool-live-output");
    expect(live.tagName).toBe("P");
    expect(live.dataset.variant).toBe("note");
    expect(live.className).not.toContain("font-mono");
    expect(live.textContent).toBe("Preparing sandbox");
  });

  it("shows nothing once the tool has completed", () => {
    renderGroup([shellTool("t1", { status: "done", result: "ok", liveOutput: "stale" })]);
    expect(screen.queryByTestId("tool-live-line")).toBeNull();
    fireEvent.click(screen.getByTestId("tool-row-header"));
    expect(screen.queryByTestId("tool-live-output")).toBeNull();
  });
});
