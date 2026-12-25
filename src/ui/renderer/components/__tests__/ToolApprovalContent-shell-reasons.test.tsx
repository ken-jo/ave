// @vitest-environment jsdom
import "../../../../../test/renderer/setup.js";
import { screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { t } from "../../../../i18n/runtime.js";
import type { ApprovalRequest } from "../../types.js";
import { renderApproval } from "./support/render-approval.js";

function shellRequest(overrides: Partial<ApprovalRequest> = {}): ApprovalRequest {
  return {
    id: "req-shell-reason", category: "tool", kind: "tool", toolName: "bash", toolCategory: "shell",
    args: { command: "cat .env" }, reason: "Host reason sentence in English.", source: "builtin", createdAt: 0,
    requireExplicit: true, trustOrigin: "llm-tool-arg", executionCwd: "/work/project", ...overrides,
  } as ApprovalRequest;
}
const shown = () => screen.getByTestId("approval-ask-reason").textContent;
const others = () => screen.queryAllByTestId("approval-other-reason").map((line) => line.textContent);

describe("shell card reasons", () => {
  it.each([
    ["secret-read", { code: "secret-read", name: "/work/project/.env" }, "reasonSecretReadFile", { file: ".env" }],
    ["secret-read", { code: "secret-read", name: "/work/project-two/.env" }, "reasonSecretReadFile", { file: "/work/project-two/.env" }],
    ["secret-read", { code: "secret-read" }, "reasonSecretRead", {}],
    ["protected-path", { code: "protected-path", name: ".git/hooks" }, "reasonProtectedPath", { entry: ".git/hooks" }],
    ["protected-path", { code: "uncertain-target" }, "reasonUncertainTarget", {}],
    ["protected-path", { code: "drive-removal" }, "reasonDriveRemoval", {}],
    ["project-escape", { code: "project-escape" }, "reasonProjectEscapeShell", {}],
  ] as const)("words %s from %j", (reasonCode, reason, key, params) => {
    renderApproval(shellRequest({ reasonCode, shellReasons: [reason] }), vi.fn());
    expect(shown()).toBe(t(`toolApprovalDialog.${key}`, params));
    expect(others()).toEqual([]);
    expect(screen.getByTestId("tool-approval-card")).not.toHaveTextContent("Host reason sentence in English.");
  });

  it("shows a file of a Windows working directory from there", () => {
    renderApproval(shellRequest({ executionCwd: "c:/Work/Project", reasonCode: "secret-read",
      shellReasons: [{ code: "secret-read", name: "C:\\work\\project\\config\\.env" }] }), vi.fn());
    expect(shown()).toBe(t("toolApprovalDialog.reasonSecretReadFile", { file: "config\\.env" }));
  });

  it("keeps the host's sandbox sentence and adds the reason behind it", () => {
    renderApproval(shellRequest({ args: { command: "rm .git/hooks/*" }, reason: t("shellExecution.gitBashHostApproval"),
      shellReasons: [{ code: "uncertain-target" }] }), vi.fn());
    expect(screen.getByTestId("tool-approval-card")).toHaveTextContent(t("shellExecution.gitBashHostApproval"));
    expect(others()).toEqual([t("toolApprovalDialog.reasonUncertainTarget")]);
  });

  it("offers the same buttons at medium and at high", () => {
    const buttons = (level: "medium" | "high") => {
      const view = renderApproval(shellRequest({ args: { command: "rm .git/hooks/*" }, allowedChoices: ["allow-once", "deny-once"], exactRecordAllowed: false,
        ruleVerdict: { level, reason: "shell requires runtime evaluation" } }), vi.fn());
      const labels = screen.getAllByRole("button").map((button) => button.textContent);
      view.unmount();
      return labels;
    };
    expect(buttons("high")).toEqual(buttons("medium"));
  });

  it("cuts a long name and keeps its end", () => {
    renderApproval(shellRequest({ reasonCode: "secret-read", shellReasons: [{ code: "secret-read", name: `/work/project/${"a".repeat(300)}/.env` }] }), vi.fn());
    expect(shown()).toMatch(/a…a+\/\.env$/u);
    expect(shown()?.length).toBeLessThan(120);
  });

  it("spells hidden characters in a name", () => {
    const rlo = String.fromCodePoint(0x202e);
    renderApproval(shellRequest({ reasonCode: "protected-path", shellReasons: [{ code: "protected-path", name: `.git/a${rlo}b\nc` }] }), vi.fn());
    expect(shown()).toContain(".git/a⟨U+202E⟩b⟨U+000A⟩c");
    expect(shown()).not.toContain(rlo);
  });

  it("shows no reason line on a card without one", () => {
    renderApproval(shellRequest(), vi.fn());
    expect(screen.queryByTestId("approval-ask-reason")).toBeNull();
    expect(others()).toEqual([]);
    expect(screen.getByTestId("tool-approval-card")).toHaveTextContent("Host reason sentence in English.");
  });
});
