// @vitest-environment jsdom
import "../../../../../test/renderer/setup.js";
import "../../../../__tests__/support/trusted-powershell.js";
import { mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { types } from "node:util";
import { screen } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { checkShellPermission } from "../../../../__tests__/support/permission-lane.js";
import { t } from "../../../../i18n/runtime.js";
import { configureHostResources } from "../../../../main/host-resources.js";
import { approvalReasonFields } from "../../../../permissions/approval-gate.js";
import { PermissionManager } from "../../../../permissions/permission-manager.js";
import type { ApprovalRequest } from "../../types.js";
import { renderApproval } from "./support/render-approval.js";

// The page of this test has its own `Error`, which the file errors of Node are no instance of.
Object.defineProperty(Error, Symbol.hasInstance, { value(this: ErrorConstructor, value: unknown): boolean {
  return this === Error ? types.isNativeError(value) : Function.prototype[Symbol.hasInstance].call(this, value);
} });

let cwd: string;
beforeAll(() => configureHostResources({ resourcePath: join(process.cwd(), "resources"), isPackaged: false }));
beforeEach(() => {
  cwd = realpathSync(mkdtempSync(join(tmpdir(), "shell-decisions-")));
  vi.stubEnv("AVE_HOME", join(cwd, "state"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(cwd, { recursive: true, force: true });
});

// The card recognizes these reasons by the start of the decision's sentence.
describe("the line that a real decision puts on the card", () => {
  it.each([
    ["git clone https://x.y/z", () => t("toolApprovalDialog.reasonRepositoryClone", { source: "https://x.y/z", folder: join(cwd, "z") })],
    ["git init sub", () => t("toolApprovalDialog.reasonRepositoryCreate", { folder: join(cwd, "sub") })],
    ["git config core.hooksPath hooks", () => t("toolApprovalDialog.reasonProtectedPath", { entry: ".git/config" })],
    ["rm *.txt", () => t("toolApprovalDialog.reasonUncertainTargetNamed", { target: "*.txt" })],
    [process.platform === "win32" ? "echo hi > /etc/x" : "rm loop/x",
      () => t("toolApprovalDialog.reasonUncertainTargetNamed", { target: process.platform === "win32" ? "/etc/x" : "loop/x" })],
  ])("%s", (command, line) => {
    if (process.platform !== "win32") symlinkSync("loop", join(cwd, "loop"));
    const manager = new PermissionManager(join(cwd, "permissions.json"));
    manager.setMode("strict");
    const result = checkShellPermission(manager, cwd, "11111111-1111-4111-8111-111111111111", command, "bash", !/^git (?:clone|init)/u.test(command), false);
    renderApproval({
      id: "req-shell-decision", category: "tool", kind: "tool", toolName: "bash", toolCategory: "shell", args: { command }, reason: result.reason,
      source: "builtin", createdAt: 0, requireExplicit: true, trustOrigin: "llm-tool-arg", executionCwd: cwd,
      ...approvalReasonFields(result, { fileTarget: false, shell: true, commandText: { command } }),
    } as ApprovalRequest, vi.fn());
    expect([...screen.queryAllByTestId("approval-ask-reason"), ...screen.queryAllByTestId("approval-other-reason")].map((element) => element.textContent)).toEqual([line()]);
  });
});
