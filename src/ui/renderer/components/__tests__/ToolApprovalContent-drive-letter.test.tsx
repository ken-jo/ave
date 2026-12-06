// @vitest-environment jsdom
import "../../../../../test/renderer/setup.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, screen } from "@testing-library/react";
import { renderApproval } from "./support/render-approval.js";
import type { ApprovalRequest } from "../../types.js";

const LOWER = String.raw`d:\work\notes.txt`;
const UPPER = String.raw`D:\work\notes.txt`;

/** Hosts hand out both drive-letter spellings; every card shows the capital one, while the args stay as sent. */
function card(toolName: string, toolCategory: "read" | "write", filePath: string): ApprovalRequest {
  return {
    id: `drive-${toolName}`,
    category: "tool",
    kind: "tool",
    toolName,
    toolCategory,
    args: { path: filePath, ...(toolCategory === "write" ? { content: "x" } : {}) },
    target: { filePath },
    reason: "drive letter",
    source: "builtin",
    createdAt: 0,
    requireExplicit: true,
    trustOrigin: "user-keyboard",
    persistentAllowAllowed: true,
    persistentApprovalCwd: "d:/work",
    approvalMemory: { kind: "key", key: "file-write-path:k", scope: { kind: "path", path: filePath } },
  };
}

describe("approval card drive letters", () => {
  afterEach(() => cleanup());

  it.each([
    ["write_file", "write", LOWER],
    ["read_file", "read", UPPER],
  ] as const)("shows %s on %s with a capital drive letter and keeps the sent path", (toolName, toolCategory, filePath) => {
    renderApproval(card(toolName, toolCategory, filePath), vi.fn());
    expect(screen.getByTestId("approval-action-primary")).toHaveTextContent(UPPER);
    expect(screen.getByTestId("tool-approval-input")).toHaveTextContent(UPPER);
    expect(screen.getByTestId("tool-approval-card").textContent).not.toContain(LOWER);
    expect(JSON.parse(screen.getByTestId("tool-approval-card").closest("[data-approval-args]")?.getAttribute("data-approval-args") ?? "{}").path).toBe(filePath);
  });

  it("spells the remembered path and working directory with a capital drive letter", () => {
    renderApproval(card("write_file", "write", LOWER), vi.fn());
    expect(screen.getByTestId("allow-always-exact-scope")).toHaveTextContent(`${UPPER}에 대한`);
    expect(screen.getByTestId("allow-always-exact-scope")).toHaveTextContent("다음 작업 경로에서 기억합니다: D:/work");
  });

  it("spells a folder-access card's path and parent with a capital drive letter", () => {
    renderApproval({
      id: "drive-folder", category: "tool", kind: "out-of-allowed-dir", toolName: "read_file", toolCategory: "read",
      args: { path: LOWER }, reason: "outside allowed directories", source: "builtin", createdAt: 0, requireExplicit: false,
      outOfAllowedDir: { candidatePath: LOWER, suggestedParent: LOWER.slice(0, LOWER.lastIndexOf("\\")), currentAllowed: [], adjacencyWarnings: [] },
    } as ApprovalRequest, vi.fn());
    expect(screen.getByTestId("approval-path-grant-candidate")).toHaveTextContent(UPPER);
    expect(screen.getByTestId("approval-path-grant-parent")).toHaveTextContent(UPPER.slice(0, UPPER.lastIndexOf("\\")));
  });
});
