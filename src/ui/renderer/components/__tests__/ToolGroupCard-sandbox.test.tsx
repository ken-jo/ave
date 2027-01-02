// @vitest-environment jsdom
import "../../../../../test/renderer/setup.js";
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { TooltipProvider } from "../../../../components/ui/tooltip.js";
import { ToolGroupWithView as ToolGroupCard } from "../../../../__tests__/support/transcript-controls.js";
import { toolSandboxModes, type ToolSandboxMode, type ToolSandboxModesByToolUseId } from "../ToolGroupCard.js";
import { TerminalObservationCommands } from "../TerminalObservationContent.js";
import { ko } from "../../../../i18n/messages/ko.js";
import type { TerminalObservedCommand } from "../../../../shared/agent-observation.js";
import type { ChatEntry } from "../../../../lib/chat-stream-state.js";

type ToolEntry = Extract<ChatEntry, { kind: "tool_group" }>["tools"][number];

const tool = (toolUseId: string, displayOrder = 0): ToolEntry => ({
  toolUseId, name: "bash", displayOrder, status: "done", source: "builtin", input: { command: "whoami" }, result: "ok", durationMs: 1_000,
});

function renderGroup(tools: ToolEntry[], sandboxModes?: ToolSandboxModesByToolUseId) {
  return render(
    <TooltipProvider>
      <ToolGroupCard group={{ kind: "tool_group", groupId: "g1", groupIds: ["g1"], status: "done", tools }} sandboxModes={sandboxModes} />
    </TooltipProvider>,
  );
}

describe("ToolGroupCard sandbox chip", () => {
  afterEach(() => cleanup());

  it("shows how a command ran between its source and its status", () => {
    renderGroup([{ ...tool("t1"), source: "mcp", mcpServerId: "srv" }], new Map([["t1", "isolated"]]));
    const header = screen.getByTestId("tool-row-header");
    const chips = [...header.querySelectorAll("[data-testid^='tool-']")].map((node) => node.getAttribute("data-testid"));
    expect(chips.slice(0, 3)).toEqual(["tool-source", "tool-sandbox", "tool-status"]);
    expect(screen.getByTestId("tool-sandbox").getAttribute("data-sandbox-mode")).toBe("isolated");
  });

  it("marks each row of a group, and only rows that ran a command", () => {
    renderGroup([tool("t1"), tool("t2", 1)], new Map([["t2", "unconfined"]]));
    fireEvent.click(screen.getAllByRole("button")[0]!);
    const chips = screen.getAllByTestId("tool-sandbox");
    expect(chips).toHaveLength(1);
    expect(chips[0]!.getAttribute("data-sandbox-mode")).toBe("unconfined");
  });

  it.each(["denied", "cancelled-before-start"] as const)("shows the selected route and %s outcome on the card and block", reason => {
    const command: TerminalObservedCommand = {
      id: "command", toolUseId: "t1", turnId: "turn", kind: "shell", command: "printf hello", cwd: "/workspace",
      startedAt: 0, finishedAt: 1, durationMs: 1, status: reason === "denied" ? "failed" : "cancelled", exitCode: null,
      sandbox: { mode: "unconfined", detail: reason },
      route: { kind: "not-run", reason, selectedRoute: { kind: "host", reason: "explicit-host" } },
      outputTail: "", outputTruncated: false, outputAvailability: "streaming", decisions: [],
    };
    renderGroup([{ ...tool("t1"), status: "error" }], toolSandboxModes([command]));
    render(<TerminalObservationCommands observation={{ sessionId: "session", error: undefined, commands: [command] }} />);
    const label = screen.getByTestId("tool-sandbox").textContent;
    expect(label).toContain(ko["commandRoute.host"]);
    expect(label).toContain(ko["commandRoute.reason.explicit-host"]);
    expect(label).toContain(ko["commandRoute.not-run"]);
    expect(label).toContain(ko[`commandRoute.reason.${reason}`]);
    expect(screen.getByTestId("terminal-approved-host-identity").textContent).toBe(label);
  });

  it("shows no chip without an observed command", () => {
    renderGroup([tool("t1")]);
    expect(screen.queryByTestId("tool-sandbox")).toBeNull();
  });

  it("keeps the shell host route badge short", () => {
    renderGroup([tool("t1")], new Map([["t1", { kind: "host", reason: "git-bash-host" }]]));
    expect(screen.getByTestId("tool-sandbox").textContent).toBe(
      `${ko["commandRoute.host"]} · ${ko["commandRoute.reason.git-bash-host"]}`,
    );
    expect(screen.getByTestId("tool-sandbox")).not.toHaveTextContent(/NTFS/u);
  });

  it("gives a tool that ran several commands the least confined of them, whatever their order", () => {
    const ran = (toolUseId: string, mode: ToolSandboxMode) => ({ toolUseId, sandbox: { mode, detail: "" } });
    const modes = toolSandboxModes([
      ran("a", "disposable"), ran("a", "isolated"),
      ran("b", "isolated"), ran("b", "disposable"),
      ran("c", "isolated"), ran("c", "unconfined"), ran("c", "disposable"),
      ran("d", "disposable"),
    ]);
    expect(Object.fromEntries(modes)).toEqual({ a: "isolated", b: "isolated", c: "unconfined", d: "disposable" });
  });
});
