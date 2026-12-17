import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { CHANNELS } from "../../../contract/app-contract.js";
import type { McpServerConfig } from "../../../mcp/types.js";
import { addAllowedDirectoryPersist } from "../../../permissions/permission-settings-store.js";
import { reconcileWorkspaceRoots, removeWorkspaceRootWithIntent } from "../../../permissions/workspace-root-reconciler.js";
import { policyLoad } from "../../__tests__/fixtures/policy.js";
import { parseSourcePattern } from "../../net/source-url.js";
import { forgetRemovedWorkspaceReceipts } from "../local-content.js";
import { createLocalExecutionFixture, INITIAL_HOOK, localPackage, MCP_DEFINITION } from "./local-execution-fixture.js";

const calls = vi.hoisted(() => ({
  call: vi.fn(async () => ({ output: "retained", isError: false })),
  connect: vi.fn<(config: McpServerConfig, signal?: AbortSignal, admitStart?: () => void) => Promise<void>>(async () => {}),
  windowsProjects: vi.fn(),
  windowsEvidence: vi.fn<(evidence?: import("../../../permissions/windows-extension-launch.js").WindowsExtensionLocalEvidence) => void>(),
  disconnect: vi.fn(),
  audit: vi.fn(),
}));
vi.mock("../../../lib/permission-log.js", async (original) => ({
  ...await original<typeof import("../../../lib/permission-log.js")>(),
  logPermissionEvent: calls.audit,
}));
vi.mock("../../../mcp/mcp-client.js", async () => {
  const { stubMcpClientClass } = await import("./local-execution-fixture.js");
  const { createDynamicTool } = await import("../../../tools/base.js");
  return {
    McpClient: stubMcpClientClass(calls, createDynamicTool),
    scrubSecrets: (value: string) => value,
  };
});

const env = createLocalExecutionFixture(calls);

const receiptCases = (["parent", "child", "project", "profile"] as const).flatMap((receipt) =>
  (["admitted", "denied"] as const).flatMap((admission) =>
    (["never withdrawn", "transiently withdrawn and restored", "explicitly revoked", "workspace removed"] as const).flatMap((history) =>
      (["identical", "changed", "failed"] as const).map((capture) => ({ receipt, admission, history, capture })))));

// Windows replays each receipt through every history, admission and capture at least once; other hosts replay the whole matrix.
const windowsReceiptCases = new Set([
  "parent admitted never withdrawn identical",
  "parent admitted never withdrawn changed",
  "parent admitted never withdrawn failed",
  "parent denied transiently withdrawn and restored changed",
  "parent admitted explicitly revoked identical",
  "parent admitted workspace removed identical",
  "child admitted never withdrawn identical",
  "child denied never withdrawn identical",
  "child admitted transiently withdrawn and restored identical",
  "child admitted explicitly revoked changed",
  "child denied explicitly revoked identical",
  "child admitted workspace removed failed",
  "project admitted never withdrawn changed",
  "project denied never withdrawn identical",
  "project admitted transiently withdrawn and restored identical",
  "project admitted transiently withdrawn and restored failed",
  "project admitted explicitly revoked identical",
  "project admitted workspace removed identical",
  "project denied workspace removed identical",
  "profile admitted never withdrawn identical",
  "profile denied never withdrawn failed",
  "profile admitted transiently withdrawn and restored changed",
  "profile admitted explicitly revoked identical",
  "profile admitted explicitly revoked failed",
  "profile admitted workspace removed identical",
  "profile denied workspace removed identical",
]);
const windowsRows = receiptCases.filter((row) => windowsReceiptCases.has(Object.values(row).join(" ")));
const hostReceiptCases = process.platform === "win32" ? windowsRows : receiptCases;

it("names only receipt cases the matrix has, spanning every axis value for each receipt", () => {
  expect(windowsRows).toHaveLength(windowsReceiptCases.size);
  for (const receipt of new Set(receiptCases.map((row) => row.receipt))) {
    const subset = windowsRows.filter((row) => row.receipt === receipt);
    for (const axis of ["admission", "history", "capture"] as const) {
      expect(new Set(subset.map((row) => row[axis])), `${receipt} ${axis}`).toEqual(new Set(receiptCases.map((row) => row[axis])));
    }
  }
});

it.each(hostReceiptCases)("evaluates a $receipt receipt with $admission admission, $history history and $capture capture", async ({
  receipt, admission, history, capture,
}) => {
  const source = receipt === "project" ? join(env.workspace, ".agents", "plugins") : join(env.workspace, "packages");
  const plugin = receipt === "parent" ? source : join(source, "review");
  const { manifest, manifestBytes, mcpDefinition, script } = await localPackage(plugin);
  const projectBound = receipt !== "profile";
  const registration = projectBound ? { workspace: env.workspace, automatic: receipt === "project" } : undefined;
  const fixture = env.localReceiptFixture();
  const denyPackage = () => fixture.policy.change(policyLoad({ block: [parseSourcePattern(`path:${plugin}*`)] }));
  try {
    await fixture.content.add(source, "plugins", registration);
    await fixture.approve();
    expect(await fixture.receiptCount()).toBe(1);
    if (history === "transiently withdrawn and restored") {
      if (receipt === "project") env.scopeAllowed = false;
      else denyPackage();
      // An active hook must observe denial before starting, even without Reload.
      expect((await env.runHook(env.workspace)).results).toEqual([]);
      expect(await fixture.receiptCount()).toBe(1);
      fixture.policy.change(policyLoad());
      env.scopeAllowed = true;
    }
    if (history === "explicitly revoked") {
      const [row] = fixture.content.list(env.workspace);
      const hook = row?.approvedComponents.find(({ kind }) => kind === "hook");
      const mcp = row?.approvedComponents.find(({ kind }) => kind === "mcpServer");
      if (!hook || !mcp) throw new Error("Expected approved local components");
      const [tool] = env.tools.getModelVisibleTools(env.workspace);
      if (!tool) throw new Error("Expected approved local MCP tool");
      await fixture.content.revokeComponent(hook.pluginId, hook.kind, hook.localId, env.workspace);
      expect((await env.runHook(env.workspace)).results).toEqual([]);
      expect(env.tools.getModelVisibleTools(env.workspace)).toEqual([tool]);
      expect(fixture.content.list(env.workspace)[0]?.approvedComponents).toEqual([mcp]);
      await fixture.content.revokeComponent(mcp.pluginId, mcp.kind, mcp.localId, env.workspace);
      expect(env.tools.getModelVisibleTools(env.workspace)).toEqual([]);
      await expect(tool.execute({}, { cwd: env.workspace, extraAllowedDirectories: [], metadata: {} })).rejects.toThrow(/retired/u);
    }
    if (history === "workspace removed") {
      const settingsPath = join(env.root, "workspace-settings.json");
      await addAllowedDirectoryPersist(env.workspace, settingsPath);
      const result = await removeWorkspaceRootWithIntent(env.workspace, {
        settingsPath,
        source: CHANNELS.workspace.removeRoot,
        onInactive: async (intent) => {
          env.scopeAllowed = false;
          if (receipt === "project") {
            fixture.content.close();
            throw new Error("Cleanup interrupted");
          } else {
            await fixture.content.forgetWorkspaceReceipts(intent);
          }
        },
      });
      expect(result?.completed).toBe(receipt !== "project");
      if (receipt === "project") {
        const resumed = await reconcileWorkspaceRoots({ source: "boot", settingsPath, onInactive: forgetRemovedWorkspaceReceipts });
        expect(resumed.pending).toBeUndefined();
      }
      await addAllowedDirectoryPersist(env.workspace, settingsPath);
      env.scopeAllowed = true;
    }

    const explicitlyDeleted = history === "explicitly revoked" || (history === "workspace removed" && projectBound);
    expect(await fixture.receiptCount()).toBe(explicitlyDeleted ? 0 : 1);
    if (admission === "denied") {
      if (receipt === "project") env.scopeAllowed = false;
      else denyPackage();
    }
    if (capture === "changed") {
      await writeFile(script, INITIAL_HOOK.replace("verified", "changed"));
      await writeFile(mcpDefinition, MCP_DEFINITION.replace("example.test/mcp", "example.test/revised"));
    }
    if (capture === "failed") await writeFile(manifest, "{");
    await fixture.restart();
    calls.connect.mockClear();
    const [row] = await fixture.content.reload(env.workspace);
    const canEvaluate = admission === "admitted" && capture !== "failed";
    const reused = admission === "admitted" && capture === "identical" && !explicitlyDeleted;
    expect(row?.reviews.flatMap(({ pendingHooks }) => pendingHooks)).toEqual(canEvaluate && !reused ? [0] : []);
    expect(row?.reviews.flatMap(({ pendingMcp }) => pendingMcp)).toEqual(canEvaluate && !reused ? ["review"] : []);
    expect(calls.connect).toHaveBeenCalledTimes(reused ? 1 : 0);
    expect((await env.runHook(env.workspace)).results.map(({ reason }) => reason)).toEqual(reused ? ["verified"] : []);

    const stillSaved = !explicitlyDeleted && !(canEvaluate && capture === "changed");
    expect(await fixture.receiptCount()).toBe(stillSaved ? 1 : 0);
    await writeFile(manifest, manifestBytes);
    await writeFile(script, INITIAL_HOOK);
    await writeFile(mcpDefinition, MCP_DEFINITION);
    env.scopeAllowed = true;
    fixture.policy.change(policyLoad());
    const [restored] = await fixture.content.reload(env.workspace);
    expect(restored?.reviews.flatMap(({ pendingHooks }) => pendingHooks)).toEqual(stillSaved ? [] : [0]);
    expect(restored?.reviews.flatMap(({ pendingMcp }) => pendingMcp)).toEqual(stillSaved ? [] : ["review"]);
  } finally {
    fixture.content.close();
  }
});
