import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { testSurface } from "../../__tests__/support/approval-surface.js";
import { deferred } from "../../__tests__/support/deferred.js";
import { collectPermissionEvents } from "../../__tests__/support/permission-events.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { ScriptHookManager } from "../../hooks/script-hook-manager.js";
import { ApprovalGate, IPC_APPROVAL_REQUEST, IPC_APPROVAL_SETTLED, type ApprovalRequest } from "../../permissions/approval-gate.js";
import { RULE_PROVENANCE } from "../../permissions/decision-provenance.js";
import { gateMutatingEffect } from "../../permissions/effect-enforcement.js";
import { PermissionManager } from "../../permissions/permission-manager.js";
import { PluginGenerationCoordinator, type ActivePluginGeneration } from "../../plugins/plugin-generation-coordinator.js";
import type { PluginRuntimeGenerationAccess } from "../../plugins/plugin-host-generation.js";
import { createDynamicTool } from "../base.js";
import type { ToolResultCheck } from "../executor-contract.js";
import { ToolExecutor } from "../executor.js";
import { ToolRegistry } from "../registry.js";
import { userPermissionContext } from "./tool-context-fixture.js";

const BEGAN = "익스텐션이 꺼져서 이 작업을 중단했습니다. 일부는 이미 처리되었을 수 있습니다.";
const NEVER_RAN = "익스텐션이 꺼져서 이 작업을 실행하지 않았습니다.";

let directory: string | undefined;
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  if (directory) await cleanupTmpDir(directory);
  directory = undefined;
});

async function harness(ask: boolean, work: (gate: ApprovalGate, manager: PermissionManager) => Promise<string>) {
  directory = mkdtempSync(join(tmpdir(), "ave-switched-off-"));
  const coordinator = new PluginGenerationCoordinator<{ runtime: object }>();
  const generation: ActivePluginGeneration<{ runtime: object }> = {
    pluginId: "probe-plugin", pluginVersion: "1.0.0", artifactGenerationId: "c".repeat(64), generationId: "gen-1",
    manifestSha256: "1".repeat(64), receiptSha256: "a".repeat(64), contributions: [], state: { runtime: {} },
  };
  await (await coordinator.commit(generation, async () => undefined)).markDispatchReady();
  const access = {
    getActive: (id: string) => coordinator.getActive(id),
    isExactAdmitted: (id: string, generationId: string) => coordinator.isExactAdmitted(id, generationId),
    acquire: (id: string) => coordinator.acquire(id),
    acquireExact: (id: string, generationId: string) => coordinator.acquireExact(id, generationId),
    runWithLease: coordinator.runWithLease.bind(coordinator),
  } as unknown as PluginRuntimeGenerationAccess;
  const manager = new PermissionManager(join(directory, "permissions.json"));
  manager.setMode("strict");
  manager.checkDetailed = (toolName) => ({ decision: ask || toolName !== "probe" ? "ask" : "allow", reason: "probe", provenance: RULE_PROVENANCE });
  const page = { isDestroyed: () => false, send: vi.fn() };
  const gate = new ApprovalGate(testSurface(page));
  const sent = <T>(channel: string) => page.send.mock.calls.filter(([name]) => name === channel).map(([, body]) => body as T);
  const execute = vi.fn(async () => ({ output: await work(gate, manager), isError: false }));
  const registry = new ToolRegistry();
  registry.register(createDynamicTool({
    name: "probe", description: "Switch-off probe", source: "plugin", category: "write", pluginId: "probe-plugin",
    pluginGeneration: { pluginId: "probe-plugin", generationId: "gen-1" }, isReadOnly: () => false,
    jsonSchema: { type: "object", properties: {} }, execute,
  }));
  const executor = new ToolExecutor(registry, undefined, manager, undefined, gate, new ScriptHookManager(), undefined, undefined, undefined, () => access);
  const events = collectPermissionEvents().events;
  const run = (checkToolResult?: ToolResultCheck) => executor.executeAll([{ id: "call-1", name: "probe", input: {} }],
    { sessionId: "session-1", permissionContext: userPermissionContext(), checkToolResult });
  const retire = vi.fn(async () => undefined);
  const switchOff = async () => await (await coordinator.commit(
    undefined, async () => undefined, retire, "probe-plugin", undefined, 20,
  )).retired;
  return {
    run, switchOff, retire, execute, gate,
    cards: () => sent<ApprovalRequest>(IPC_APPROVAL_REQUEST),
    withdrawn: () => sent<{ requestId: string }>(IPC_APPROVAL_SETTLED).map((body) => body.requestId),
    terminal: () => events.filter((event) => event.event === "permission_decision" && event.decision !== "ask"),
  };
}

describe("a tool call whose extension the person switches off", () => {
  it("ends as stopped once it had begun, and drops what it brings later", async () => {
    const begun = deferred<void>();
    const finish = deferred<string>();
    const h = await harness(false, () => { begun.resolve(); return finish.promise; });
    const running = h.run();
    await begun.promise;
    await h.switchOff();
    const [result] = await running;
    expect(result).toMatchObject({ is_error: true, content: BEGAN });
    expect(h.retire).toHaveBeenCalledOnce();
    expect(h.execute).toHaveBeenCalledOnce();
    const rows = h.terminal();
    expect(rows).toHaveLength(1);
    finish.resolve("late answer");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(result.content).toBe(BEGAN);
    expect(h.terminal()).toEqual(rows);
    expect(h.cards()).toEqual([]);
  });

  it("checks a result that came back before the switch-off to the end", async () => {
    const asked = deferred<AbortSignal | undefined>();
    const answer = deferred<void>();
    const h = await harness(false, async () => "in time");
    const running = h.run(async ({ signal }) => { asked.resolve(signal); await answer.promise; return undefined; });
    const signal = await asked.promise;
    await h.switchOff();
    expect(signal?.aborted).not.toBe(true);
    answer.resolve();
    const [result] = await running;
    expect(result.content).toContain("in time");
  });

  it("ends as never run while it waits at its own card, which leaves the page", async () => {
    const h = await harness(true, async () => "unexpected");
    const running = h.run();
    await vi.waitFor(() => expect(h.cards()).toHaveLength(1));
    await h.switchOff();
    const [result] = await running;
    expect(result).toMatchObject({ is_error: true, content: NEVER_RAN });
    expect(h.execute).not.toHaveBeenCalled();
    const [card] = h.cards();
    expect(h.withdrawn()).toEqual([card.id]);
    expect(h.gate.resolve(card.id, { requestId: card.id, choice: "allow-always", nonce: card.nonce, hmac: card.hmac })).toBeNull();
    expect(h.terminal()).toEqual([expect.objectContaining({ decision: "deny", terminalKind: "cancelled" })]);
  });

  it("ends as stopped while it waits at a card in its middle, which leaves the page", async () => {
    const performed = vi.fn();
    const h = await harness(false, async (gate, manager) => {
      await gateMutatingEffect({
        pluginId: "probe-plugin", methodPath: "hostFetch", effect: "write", target: undefined, permissionManager: manager, approvalGate: gate,
        input: ["https://example.com", { method: "POST", body: "data" }], standaloneScope: () => false, resolveStoragePath: (path: string) => path,
      });
      performed();
      return "unexpected";
    });
    const running = h.run();
    await vi.waitFor(() => expect(h.cards()).toHaveLength(1));
    await h.switchOff();
    const [result] = await running;
    expect(result).toMatchObject({ is_error: true, content: BEGAN });
    await vi.waitFor(() => expect(h.withdrawn()).toEqual([h.cards()[0].id]));
    expect(performed).not.toHaveBeenCalled();
    expect(h.cards()).toHaveLength(1);
    expect(h.terminal()).toHaveLength(1);
  });
});
