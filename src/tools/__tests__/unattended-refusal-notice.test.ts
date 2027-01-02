import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { ScriptHookManager } from "../../hooks/script-hook-manager.js";
import { t } from "../../i18n/index.js";
import { PermissionManager } from "../../permissions/permission-manager.js";
import type { TurnCallbacks } from "../../engine/turn/types.js";
import { RoutineEngine } from "../../routines/routine-engine.js";
import { ToolExecutor } from "../executor.js";
import { ToolRegistry } from "../registry.js";
import { createDynamicTool } from "../base.js";

let root: string;
beforeEach(() => { root = realpathSync(mkdtempSync(join(tmpdir(), "ave-refusal-notice-"))); });
afterEach(async () => { await cleanupTmpDir(root); });

/** The record a schedule leaves when its only call goes through the real executor and nobody is there. */
async function recordOf(manager: PermissionManager, hooks?: ScriptHookManager): Promise<string> {
  const execute = vi.fn(async () => ({ output: "ran", isError: false }));
  const registry = new ToolRegistry();
  registry.register(createDynamicTool({ name: "look", description: "Look", source: "builtin", category: "read", jsonSchema: { type: "object", properties: {} }, execute }));
  const loop = {
    deps: { settingsService: { get: () => undefined } }, getSessionId: vi.fn(() => "night"), dispose: vi.fn(),
    startRoutineConversation: vi.fn(async () => "11111111-1111-4111-8111-111111111111"),
    cleanupSession: vi.fn(async () => undefined), setReasoningEnabled: vi.fn(), abortCurrentTurn: vi.fn(),
    runTurn: async (_prompt: string, callbacks: TurnCallbacks) => {
      callbacks.onInputAdmitted?.();
      await new ToolExecutor(registry, undefined, manager, undefined, undefined, hooks as never)
        .executeAll([{ id: "call", name: "look", input: {} }], { sessionId: "night", executionCwd: root, permissionContext: { headless: true, trustOrigin: "llm-tool-arg" }, callbacks } as never);
      return { text: "<summary>Done</summary>", toolCalls: [], route: "llm", stopReason: "end_turn" };
    },
  };
  const result = await new RoutineEngine({ createConversationLoop: () => loop as never }).runRoutine({ id: "night", trigger: "schedule", prePrompt: "check" });
  expect(execute).not.toHaveBeenCalled();
  return result.summary;
}

it("names the damaged rules file in the record of an unattended run", async () => {
  const path = join(root, "permissions.json");
  writeFileSync(path, "{ cut off");
  const manager = new PermissionManager(path);
  await manager.loadRulesFromFile();
  expect(await recordOf(manager)).toBe(`Done\n${t("be_permissionRules.userUnreadable")}`);
});

it("names the hook in the record of an unattended run", async () => {
  const reason = t("be_hooks.listDamaged", { name: "pre-guard.sh" });
  const hooks = new ScriptHookManager();
  hooks.setTrustedSourceRegistry("user", [{ path: join(root, "pre-guard.sh"), fileName: "pre-guard.sh", hookType: "pre", sha256: "a", size: 1, unconfirmed: reason }], []);
  expect(await recordOf(new PermissionManager(join(root, "permissions.json")), hooks)).toBe(`Done\n${reason}`);
});
