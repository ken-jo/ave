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
    ["secret-read", { code: "secret-read", names: ["/work/project/.env"] }, "reasonSecretReadFile", { file: ".env" }],
    ["secret-read", { code: "secret-read", names: ["/work/project-two/.env"] }, "reasonSecretReadFile", { file: "/work/project-two/.env" }],
    ["secret-read", { code: "secret-read" }, "reasonSecretRead", {}],
    ["protected-path", { code: "protected-path", names: [".git/hooks"] }, "reasonProtectedPath", { entry: ".git/hooks" }],
    ["protected-path", { code: "uncertain-target" }, "reasonUncertainTarget", {}],
    ["protected-path", { code: "uncertain-target", names: ['"$X"'] }, "reasonUncertainTargetNamed", { target: '"$X"' }],
    ["protected-path", { code: "protected-path", names: [".vscode/a", ".git/hooks"] }, "reasonProtectedPath", { entry: ".vscode/a, .git/hooks" }],
    ["secret-read", { code: "secret-read", names: ["/work/project/.env", "/work/project/a/.env", "/home/me/.ssh/id_rsa", "/work/project/b/.env"] },
      "reasonSecretReadFile", { file: ".env, a/.env, /home/me/.ssh/id_rsa, …" }],
    ["secret-read", { code: "secret-read", names: ["/work/Project/.env"] }, "reasonSecretReadFile", { file: "/work/Project/.env" }],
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
      shellReasons: [{ code: "secret-read", names: ["C:\\work\\project\\config\\.env"] }] }), vi.fn());
    expect(shown()).toBe(t("toolApprovalDialog.reasonSecretReadFile", { file: "config\\.env" }));
  });

  it.each([
    "Clones https://x.y/z into /work/project/z (creates its .git)",
    `Clones https://x.y/z into /work/project/${"deep/".repeat(20)}x/z (creates its .git)`,
    "Creates a git repository (.git) at /work/project/sub",
  ])("shows where a new repository goes: %s", (sentence) => {
    const shellReasons = [{ code: "host-sentence" as const, names: [sentence] }];
    renderApproval(shellRequest({ reasonCode: "protected-path", reason: sentence, shellReasons }), vi.fn());
    expect(shown()).toBe(sentence);
    expect(others()).toEqual([]);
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
    renderApproval(shellRequest({ reasonCode: "secret-read", shellReasons: [{ code: "secret-read", names: [`/work/project/${"a".repeat(300)}/.env`] }] }), vi.fn());
    expect(shown()).toMatch(/a…a+\/\.env$/u);
    expect(shown()?.length).toBeLessThan(120);
  });

  it("spells hidden characters in a name", () => {
    const rlo = String.fromCodePoint(0x202e);
    renderApproval(shellRequest({ reasonCode: "protected-path", shellReasons: [{ code: "protected-path", names: [`.git/a${rlo}b\nc`] }] }), vi.fn());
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
