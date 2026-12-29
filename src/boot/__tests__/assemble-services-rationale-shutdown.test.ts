import { createBootHostFixture } from "../../__tests__/support/host-runtime.js";
import { describe, expect, it, vi } from "vitest";
import type { BootContext } from "../context.js";
import { registerRunningTurn } from "../../engine/turn/turn-journal.js";
import { assembleAppServices } from "../assemble-services.js";

vi.mock("../../main/auth-window-service.js", () => ({
  clearAuthPartition: vi.fn(),
  forgetTrackedPluginAuthPartitions: vi.fn(),
  getTrackedPluginAuthPartitions: vi.fn(),
}));

const { ledgerOrder } = vi.hoisted(() => ({ ledgerOrder: [] as string[] }));
vi.mock("../../tools/invocation-ledger.js", () => ({
  sealToolInvocations: () => ledgerOrder.push("invocations-seal"),
  closeToolInvocations: async () => {
    ledgerOrder.push("invocations-join");
  },
}));

describe("assembleAppServices rationale shutdown", () => {
  it("aborts interactive loops (every pane chat's too) and drains teardown after a rationale shutdown failure", async () => {
    const order = ledgerOrder;
    const mark = (name: string) => () => {
      order.push(name);
    };
    const loop = (name: string) => ({ abortCurrentTurn: mark(`${name}-abort`), retirePromptCache: mark(`${name}-retire`) });
    const main = loop("main");
    const ctx = {
      host: createBootHostFixture(),
      disposeRefreshActiveLlmWildcard: mark("active-llm-wildcard"),
      memoryMaintenanceCoordinator: { stop: mark("memory-maintenance") },
      memoryCaptureService: { stop: mark("memory-capture") },
      alertsService: { stop: mark("alerts") },
      idleScheduler: { stop: mark("idle") },
      routinesScheduler: { stop: mark("routines") },
      stopWorkBoardDueSoon: undefined,
      conversationLoop: main,
      listChatGroupLoops: () => [main, loop("tile")],
      sideChatConversationLoop: loop("side"),
      paneChatLoops: {
        all: () => [loop("pane-1"), loop("pane-2")],
      },
      rationaleHostService: undefined,
      rationaleHostWiring: {
        settled: Promise.resolve(),
        stop: () => {
          order.push("rationale");
          throw new Error("rationale shutdown failed");
        },
      },
      approvalGate: { disposeAll: mark("approval") },
      askUserQuestionGate: { disposeAll: mark("ask") },
      mcpGovernance: { stopPolicyRefresh: mark("mcp-policy") },
      mcpManager: {
        disconnectAll: vi.fn(async () => {
          order.push("mcp");
        }),
      },
      tracing: { shutdown: async () => { order.push("tracing"); } },
      lateBinding: { pluginToolInvokerRef: { fn: undefined } },
    } as unknown as BootContext;

    const services = assembleAppServices(ctx);
    const runningTurn = registerRunningTurn(mark("running-turn-abort"));
    const shutdown = services.shutdown();
    runningTurn.settle();

    await expect(shutdown).rejects.toThrow("application service shutdown failed");
    expect(order).toEqual([
      "active-llm-wildcard",
      "memory-maintenance",
      "memory-capture",
      "idle",
      "routines",
      "alerts",
      "main-retire", "main-abort",
      "tile-retire", "tile-abort",
      "side-retire", "side-abort",
      "pane-1-retire", "pane-1-abort",
      "pane-2-retire", "pane-2-abort",
      "rationale",
      "invocations-seal",
      "running-turn-abort",
      "approval",
      "ask",
      "mcp-policy",
      "mcp",
      "invocations-join",
      "tracing",
    ]);
    expect(services.shutdown()).toBe(shutdown);
  });
});
