import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { testSurface } from "../../__tests__/support/approval-surface.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { ApprovalGate } from "../../permissions/approval-gate.js";
import { captureEffectNoApprover } from "../../permissions/effect-enforcement.js";
import { NO_APPROVER_MESSAGE } from "../../permissions/headless-decisions.js";
import { PermissionManager } from "../../permissions/permission-manager.js";
import { ToolExecutor } from "../executor.js";
import { markHostRefusal } from "../host-refusal.js";
import { ToolRegistry } from "../registry.js";
import { BashTool } from "../shell-tools.js";
import type { ToolExecutionResult } from "../types.js";

afterEach(() => { vi.restoreAllMocks(); });

/** What the caller gets for a command that ended with `result` after nobody could answer for a connection it opened. */
async function ended(result: ToolExecutionResult) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ave-connection-")));
  const gate = new ApprovalGate(testSurface({ isDestroyed: () => false, send: () => {} } as never));
  try {
    vi.spyOn(BashTool.prototype, "execute").mockImplementation(async () => {
      captureEffectNoApprover()?.();
      return result;
    });
    const manager = new PermissionManager(join(root, "permissions.json"));
    manager.setMode("allow");
    const registry = new ToolRegistry();
    registry.register(new BashTool());
    const onToolEnd = vi.fn();
    const [outcome] = await new ToolExecutor(registry, undefined, manager, undefined, gate, undefined)
      .executeAll([{ id: "call", name: "bash", input: { command: "pwd" } }], { sessionId: "connection", executionCwd: root, permissionContext: { trustOrigin: "llm-tool-arg" }, callbacks: { onToolEnd } } as never);
    return { outcome, card: onToolEnd.mock.calls[0] };
  } finally {
    gate.disposeAll();
    await cleanupTmpDir(root);
  }
}

it.runIf(process.platform !== "win32")("keeps the output of a command whose connection nobody could answer for, with the refusal after it", async () => {
  for (const isError of [true, false]) {
    const { outcome, card } = await ended({ output: "before\nExit code: 7", isError });
    expect(outcome?.content.startsWith("before\nExit code: 7\n\n")).toBe(true);
    expect(outcome?.content.indexOf(NO_APPROVER_MESSAGE)).toBe("before\nExit code: 7\n\n".length);
    expect(outcome).toMatchObject({ is_error: true, hostRefused: true });
    expect(card?.slice(0, 4)).toEqual(["bash", outcome?.content, true, expect.objectContaining({ hostDenial: "no-approver" })]);
  }
});

it.runIf(process.platform !== "win32")("shows only the refusal when the command had no output or the host refused it", async () => {
  for (const result of [{ output: " \n", isError: false }, markHostRefusal({ output: "withheld", isError: true })]) {
    expect((await ended(result)).outcome?.content.startsWith(NO_APPROVER_MESSAGE)).toBe(true);
  }
});
