import { testSurface } from "../../../__tests__/support/approval-surface.js";
import { collectPermissionEvents } from "../../../__tests__/support/permission-events.js";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WebContents } from "electron";
import { afterEach, beforeEach, describe, expect, it, vi, onTestFinished } from "vitest";
import { ScriptHookManager } from "../../../hooks/script-hook-manager.js";
import { HookRunner } from "../../../hooks/hook-runner.js";
import { approvalSurfaceResolver } from "../../approval-surface.js";
import { PermissionTestResources } from "../../../permissions/__tests__/test-resources.js";
import { VerdictCache } from "../../../permissions/reviewer/verdict-cache.js";
import { setReviewerForTest } from "../../../__tests__/support/reviewer-judge.js";
import { makeRecentlyDeniedStore } from "../../../__tests__/support/recently-denied.js";
import { PermissionManager } from "../../../permissions/permission-manager.js";
import { ApprovalGate, IPC_APPROVAL_SETTLED, type ApprovalRequest } from "../../../permissions/approval-gate.js";
import { gateMutatingEffect } from "../../../permissions/effect-enforcement.js";
import { ApprovalSurfaceRegistry } from "../../../permissions/approval-surface-registry.js";
import { ToolRegistry } from "../../../tools/registry.js";
import { mcpToolToPluginTool } from "../../../mcp/plugin-tool-from-mcp.js";
import { manifestToolsToMcpTools } from "../../../mcp/plugin-server-projection.js";
import { TestPluginRuntime } from "../../../plugins/__tests__/test-helpers.js";
import type { PluginManifest, PluginToolOperationPolicy } from "../../../plugins/types.js";
import type { BootContext } from "../../context.js";
import { ExtensionSwitchedOffAbortError } from "../../../shared/extension-switched-off-abort.js";
import { runSwitchableCall } from "../../../plugins/switched-off-call.js";
import { cleanupTmpDir } from "../../../__tests__/support/tmp-dir-teardown.js";

vi.mock("../../conversation.js", () => ({ createHookRunner: () => new HookRunner() }));
vi.mock("../hook-system-wiring.js", () => ({ wireHookSystem: async () => ({ manager: new ScriptHookManager(),
  policy: { allowedHttpHookUrls: [], httpHookAllowedEnvVars: [] } }) }));
vi.mock("../../../permissions/permission-settings-store.js", () => ({
  readPermissionSettings: () => ({ permissions: { additionalDirectories: [] } }),
}));
vi.mock("../../../permissions/sandbox-capability.js", async (original) => ({
  ...await original<typeof import("../../../permissions/sandbox-capability.js")>(),
  isActiveSandboxFilesystemContainedForPluginEffects: () => false,
}));
import { setupPluginToolExecutor } from "../plugin-tool-executor.js";
import { getActivePluginSurfacePermissionScope } from "../../plugin-surface-permissions.js";

const resources = new PermissionTestResources();
let directory: string;
beforeEach(() => { directory = realpathSync(mkdtempSync(join(tmpdir(), "ave-app-approval-"))); });
afterEach(async () => { await resources.cleanup(); await cleanupTmpDir(directory); });

async function harness(options: { readOnly?: boolean; irreversible?: boolean; writePolicy?: boolean; approvedWorkers?: boolean; folderField?: boolean; raisingPolicy?: boolean; origin?: "ui" | "mcp-app"; mode?: "strict" | "auto"; reviewLevel?: "low" | "high"; mainWindow?: boolean; catchEffectDenial?: boolean; effect?: "storage.write" | "hostFetch" | "spawnWorker" | "config.set" | "triggerConversation" } = {}) {
  const operationPolicy: PluginToolOperationPolicy | undefined = options.raisingPolicy ? {
    discriminant: "operation" as const,
    operations: { status: { kind: "read" as const, minimumRisk: "write" as const, appVisible: true } },
  } : options.writePolicy ? {
    discriminant: "operation" as const,
    operations: { save: { kind: "write" as const, minimumRisk: "write" as const, appVisible: true } },
  } : undefined;
  const manifest: PluginManifest = {
    id: "sample-panel", name: "Sample panel", version: "1.0.0", entry: "index.js", description: "Approval integration fixture",
    tools: [{ name: "panel_status", inputSchema: { type: "object", properties: {} },
      ...(options.readOnly ? { annotations: { readOnlyHint: true } } : options.irreversible ? { annotations: { destructiveHint: true } } : {}),
      _meta: { ...(options.folderField ? { "ai.agent-connector.ave/pathFields": ["folder"] } : {}), ui: { visibility: options.origin === "ui" ? ["model", "app"] : ["app"] }, ...(operationPolicy ? { "ai.agent-connector.ave/operationPolicy": operationPolicy } : {}) } }],
  };
  const runtime = new TestPluginRuntime({ hostRoot: directory, manifestPaths: [] });
  const performEffect = vi.fn();
  const caughtEffect = vi.fn();
  const handler = vi.fn(async () => {
    if (options.effect) {
      await gateMutatingEffect({
        pluginId: manifest.id, methodPath: options.effect, effect: "write", target: undefined, permissionManager: manager, approvalGate: gate,
        input: options.effect === "hostFetch" ? ["https://example.com", { method: "POST", body: "data" }]
          : options.effect === "spawnWorker" ? [{ command: "sh", args: ["-c", "touch output"] }] : ["output", "data"],
        standaloneScope: () => options.approvedWorkers === true,
        resolveStoragePath: (path) => join(directory, path),
      }).then(performEffect, (error: unknown) => {
        if (!options.catchEffectDenial) throw error;
        caughtEffect(error);
      });
    }
    return "panel result";
  });
  // Mutable runtime fixture uses the real generation coordinator and callFromApp admission.
  const internals = runtime as unknown as {
    plugins: Map<string, unknown>; methodMap: Map<string, unknown>;
  };
  internals.plugins.set(manifest.id, { manifest });
  internals.methodMap.set("panel_status", { pluginId: manifest.id, handler });
  const generation = runtime.getGenerationAccess()!.getActive(manifest.id)!;
  const registry = new ToolRegistry();
  const wire = manifestToolsToMcpTools(manifest)[0];
  registry.register(mcpToolToPluginTool(manifest.id, wire, async () => ({ text: await handler() }), operationPolicy, generation.generationId));
  const surfaces = new ApprovalSurfaceRegistry();
  const cards: ApprovalRequest[] = [];
  const main = { id: 101, isDestroyed: () => false, send: vi.fn((_channel: string, request: ApprovalRequest) => {
    if (request.toolName) cards.push(request);
  }) } as unknown as WebContents;
  if (options.mainWindow !== false) surfaces.registerUnattributed(testSurface(main));
  const gate = new ApprovalGate(approvalSurfaceResolver(surfaces));
  const manager = new PermissionManager(join(directory, "permissions.json"));
  manager.setMode(options.mode ?? "strict");
  const classify = vi.fn(() => ({ level: options.reviewLevel ?? "high" as "low" | "high", reason: "Panel action reviewed" }));
  if (options.mode === "auto") setReviewerForTest(manager, { classifier: { classify },
    cache: resources.trackFlushable(new VerdictCache(join(directory, "review-cache.jsonl"))),
    recentlyDenied: makeRecentlyDeniedStore(join(directory, "recently-denied.jsonl")),
  });
  const review = vi.spyOn(manager, "dispatchReviewer");

  const context = {
    toolRegistry: registry, permissionManager: manager, approvalGate: gate,
    settingsService: { get: () => ({}) },
    pluginRuntime: runtime, pluginBundleLifecycle: runtime.getGenerationAccess(),
    lateBinding: { pluginToolInvokerRef: {} },
  } as unknown as BootContext;
  await setupPluginToolExecutor(context);
  const call = (surface = "sidebar", input: Record<string, unknown> = {}) => options.origin === "ui"
    ? runtime.callFromUi("panel_status", input, { appSessionId: surface, userAction: true })
    : runtime.callFromApp("panel_status", options.raisingPolicy ? { operation: "status" } : input,
      { appSessionId: surface, pagePluginId: manifest.id, expectedGenerationId: generation.generationId });
  const allow = () => {
    const card = cards.at(-1)!;
    expect(gate.resolveFromDesktopRenderer(card.id, { requestId: card.id, choice: "allow-once", nonce: card.nonce, hmac: card.hmac }, testSurface(main))?.choice).toBe("allow-once");
  };
  return { call, context, generationId: generation.generationId, registry, handler, cards, allow, surfaces, main, gate, performEffect, caughtEffect, manager, classify, review, runtime };
}

describe("app tool approvals through production executor wiring", () => {
  it.each(["sidebar", "floating-dock"])("delivers %s calls to the main-window surface before running", async (surface) => {
    const h = await harness({ irreversible: true });
    const pending = h.call(surface);
    await vi.waitFor(() => expect(h.cards).toHaveLength(1));
    expect(h.handler).not.toHaveBeenCalled();
    expect(h.cards[0]).toMatchObject({ sourcePluginId: "sample-panel", toolName: "panel_status" });
    expect(h.cards[0].sessionId).toBeUndefined();
    h.allow();
    await expect(pending).resolves.toBe("panel result");
    expect(h.handler).toHaveBeenCalledOnce();
  });
  it.each(["mcp-app", "ui"] as const)("takes the card of a waiting %s call along when its extension is switched off", async (origin) => {
    const h = await harness({ irreversible: true, origin });
    const access = h.runtime.getGenerationAccess();
    if (!access) throw new Error("generation access is missing");
    const acquireExact = access.acquireExact.bind(access);
    const switchedOff = new AbortController();
    vi.spyOn(access, "acquireExact").mockImplementation(async (pluginId, generationId) =>
      ({ ...await acquireExact(pluginId, generationId), switchedOff: switchedOff.signal }));
    const pending = h.call().catch((error: Error) => error.message);
    await vi.waitFor(() => expect(h.cards).toHaveLength(1));
    switchedOff.abort(new ExtensionSwitchedOffAbortError());
    expect(await pending).toContain("익스텐션이 꺼져서 이 작업을 실행하지 않았습니다.");
    expect(h.main.send).toHaveBeenCalledWith(IPC_APPROVAL_SETTLED, expect.objectContaining({ requestId: h.cards[0].id }));
    expect(h.handler).not.toHaveBeenCalled();
  });
  it("takes along the card of a tool call that a switched-off extension's call has made", async () => {
    const h = await harness({ irreversible: true, origin: "ui" });
    const caller = new AbortController();
    const pending = runSwitchableCall(caller.signal, async () => await h.call()).catch((error: Error) => error.message);
    await vi.waitFor(() => expect(h.cards).toHaveLength(1));
    caller.abort(new ExtensionSwitchedOffAbortError());
    expect(await pending).toContain("익스텐션이 꺼져서 이 작업을 실행하지 않았습니다.");
    expect(h.main.send).toHaveBeenCalledWith(IPC_APPROVAL_SETTLED, expect.objectContaining({ requestId: h.cards[0].id }));
    expect(h.handler).not.toHaveBeenCalled();
  });
  it("runs a declared read without an approval card", async () => {
    const h = await harness({ readOnly: true });
    await expect(h.call()).resolves.toBe("panel result");
    expect(h.cards).toHaveLength(0);
    expect(h.handler).toHaveBeenCalledOnce();
  });
  it("asks a call without a page binding despite a read hint when the operation policy raises risk", async () => {
    const h = await harness({ readOnly: true, raisingPolicy: true });
    const pending = h.runtime.callFromApp("panel_status", { operation: "status" }, { appSessionId: "sidebar" });
    await vi.waitFor(() => expect(h.cards).toHaveLength(1));
    expect(h.handler).not.toHaveBeenCalled();
    h.allow();
    await expect(pending).resolves.toBe("panel result");
  });
  it.each(["hostFetch", "spawnWorker"] as const)("a declared read still gates its actual %s effect", async (effect) => {
    const h = await harness({ readOnly: true, effect });
    const pending = h.call().catch((error: Error) => error);
    await vi.waitFor(() => expect(h.cards).toHaveLength(1));
    const card = h.cards[0];
    expect(card).toMatchObject({ category: "agent-action", sourcePluginId: "sample-panel", args: { methodPath: effect } });
    expect(h.performEffect).not.toHaveBeenCalled();
    h.gate.resolveFromDesktopRenderer(card.id, { requestId: card.id, choice: "deny-once", nonce: card.nonce, hmac: card.hmac }, testSurface(h.main));
    expect(await pending).toBeInstanceOf(Error);
    expect(h.performEffect).not.toHaveBeenCalled();
  });
  it.each([
    { caught: true, changePolicy: false }, { caught: false, changePolicy: false },
    { caught: true, changePolicy: true }, { caught: false, changePolicy: true },
  ])("retains a person’s effect denial in the tool result and audit ($caught, $changePolicy)", async ({ caught, changePolicy }) => {
    const capture = collectPermissionEvents();
    onTestFinished(capture.restore);
    const h = await harness({ readOnly: true, effect: "spawnWorker", catchEffectDenial: caught });

    const pending = h.call().catch((error: unknown) => error);
    await vi.waitFor(() => expect(h.cards).toHaveLength(1));
    const [card] = h.cards;
    const recheck = vi.spyOn(h.manager, "checkDetailed");
    expect(h.gate.resolveFromDesktopRenderer(card.id, {
      requestId: card.id, choice: "deny-once", nonce: card.nonce, hmac: card.hmac,
    }, testSurface(h.main))?.choice).toBe("deny-once");
    if (changePolicy) recheck.mockImplementation(() => { throw new Error("policy recheck must not replace the answer"); });
    expect.soft(await pending).toMatchObject({ message: expect.stringContaining("the user denied the effect approval") });
    if (caught) expect.soft(h.caughtEffect).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining("the user denied the effect approval") }));
    expect(capture.events.filter(({ event, decision }) => event === "permission_decision" && decision === "deny")).toEqual([
      expect.objectContaining({ terminalKind: "denied", trustOrigin: "user-keyboard" }),
    ]);
    expect(h.performEffect).not.toHaveBeenCalled();
  });
  it.each(["second-main", "floating-dock"])("rejects %s answers to a panel request", async (kind) => {
    const h = await harness({ irreversible: true });
    const pending = h.call();
    await vi.waitFor(() => expect(h.cards).toHaveLength(1));
    const card = h.cards[0];
    const foreign = { id: kind === "floating-dock" ? 202 : 203, isDestroyed: () => false, send: vi.fn() } as unknown as WebContents;
    if (kind === "second-main") h.surfaces.register("other-conversation", testSurface(foreign));
    expect(h.gate.resolveFromDesktopRenderer(card.id, { requestId: card.id, choice: "allow-once", nonce: card.nonce, hmac: card.hmac }, testSurface(foreign))).toBeNull();
    expect(h.gate.listPendingRendererRequests(testSurface(foreign))).toEqual([]);
    expect(h.handler).not.toHaveBeenCalled();
    expect(h.gate.pendingCount).toBe(1);
    h.allow();
    await expect(pending).resolves.toBe("panel result");
  });
  describe("an extension page and its own tools", () => {
    const denied = async (h: Awaited<ReturnType<typeof harness>>, pending: Promise<unknown>) => {
      const settled = pending.catch((error: Error) => error);
      await vi.waitFor(() => expect(h.cards).toHaveLength(1));
      const [card] = h.cards;
      h.gate.resolveFromDesktopRenderer(card.id, { requestId: card.id, choice: "deny-once", nonce: card.nonce, hmac: card.hmac }, testSurface(h.main));
      expect(await settled).toBeInstanceOf(Error);
      return card;
    };
    it.each(["strict", "auto"] as const)("runs without a card or a review in %s mode and leaves an audit row", async (mode) => {
      const capture = collectPermissionEvents();
      onTestFinished(capture.restore);
      const h = await harness({ mode });
      await expect(h.call()).resolves.toBe("panel result");
      expect(h.cards).toHaveLength(0);
      expect(h.classify).not.toHaveBeenCalled();
      expect(capture.events).toContainEqual(expect.objectContaining({ event: "permission_decision", decision: "allow", trustOrigin: "plugin-emitted" }));
    });
    it.each([
      ["another plugin's page", (h: Awaited<ReturnType<typeof harness>>) => ({ pagePluginId: "other-panel", expectedGenerationId: h.generationId })],
      ["a page without a generation", () => ({ pagePluginId: "sample-panel" })],
      ["a call without a page", () => ({})],
    ])("asks for %s", async (_label, binding) => {
      const h = await harness();
      await denied(h, h.runtime.callFromApp("panel_status", {}, { appSessionId: "sidebar", ...binding(h) }));
      expect(h.handler).not.toHaveBeenCalled();
    });
    it("refuses when the registered tool belongs to another generation", async () => {
      const h = await harness();
      const tool = h.registry.findByName("panel_status");
      if (!tool) throw new Error("panel tool missing");
      h.registry.unregisterByPlugin("sample-panel");
      h.registry.register({ ...tool, pluginGeneration: { pluginId: "sample-panel", generationId: "older" } });
      await expect(h.call()).rejects.toThrow();
      expect(h.handler).not.toHaveBeenCalled();
    });
    it("asks for a tool the extension wrote as irreversible", async () => {
      const h = await harness({ irreversible: true });
      await denied(h, h.call());
      expect(h.handler).not.toHaveBeenCalled();
    });
    it("keeps a person's ask and deny rules", async () => {
      const asking = await harness();
      await asking.manager.addAlwaysAskedPersist("panel_status");
      await denied(asking, asking.call());
      const denying = await harness();
      await denying.manager.addAlwaysDeniedPersist("panel_status");
      await expect(denying.call()).rejects.toThrow();
      expect(denying.cards).toHaveLength(0);
      expect(denying.handler).not.toHaveBeenCalled();
    });
    it.each(["storage.write", "config.set"] as const)("lets the call do %s without a card", async (effect) => {
      const h = await harness({ effect });
      await expect(h.call()).resolves.toBe("panel result");
      expect(h.cards).toHaveLength(0);
      expect(h.performEffect).toHaveBeenCalledOnce();
    });
    it("starts a worker without a card only when the person approved the extension's workers", async () => {
      const approved = await harness({ effect: "spawnWorker", approvedWorkers: true });
      await expect(approved.call()).resolves.toBe("panel result");
      expect(approved.cards).toHaveLength(0);
      const open = await harness({ effect: "spawnWorker" });
      expect(await denied(open, open.call())).toMatchObject({ category: "agent-action", args: { methodPath: "spawnWorker" } });
      expect(open.performEffect).not.toHaveBeenCalled();
    });
    it.each([
      ["starting a conversation, approved or not", { effect: "triggerConversation", approvedWorkers: true }],
      ["a setting changed inside an irreversible tool", { effect: "config.set", irreversible: true }],
    ] as const)("still asks for %s", async (_label, options) => {
      const h = await harness(options);
      const pending = h.call().catch((error: Error) => error);
      await vi.waitFor(() => expect(h.cards).toHaveLength(1));
      if ("irreversible" in options) {
        h.allow();
        await vi.waitFor(() => expect(h.cards).toHaveLength(2));
      }
      const card = h.cards[h.cards.length - 1];
      expect(card).toMatchObject({ args: { methodPath: options.effect } });
      h.gate.resolveFromDesktopRenderer(card.id, { requestId: card.id, choice: "deny-once", nonce: card.nonce, hmac: card.hmac }, testSurface(h.main));
      expect(await pending).toBeInstanceOf(Error);
      expect(h.performEffect).not.toHaveBeenCalled();
    });
    it("grants a governed write to the page's own call without a card, once, and asks another page", async () => {
      const h = await harness({ writePolicy: true });
      const input = { operation: "save" };
      const grant = (pagePluginId: string) => h.context.requestPluginOperationGrant?.({ pluginId: "sample-panel", toolName: "panel_status", input,
        appSessionId: "sidebar", origin: "mcp-app", expectedGenerationId: h.generationId, pagePluginId });
      const operationGrantToken = (await grant("sample-panel"))?.operationGrantToken;
      const call = () => h.runtime.callFromApp("panel_status", input,
        { appSessionId: "sidebar", operationGrantToken, pagePluginId: "sample-panel", expectedGenerationId: h.generationId });
      await expect(call()).resolves.toBe("panel result");
      expect(h.cards).toHaveLength(0);
      await expect(call()).rejects.toThrow();
      expect(h.handler).toHaveBeenCalledOnce();
      expect(h.cards).toHaveLength(0);
      await denied(h, Promise.resolve(grant("other-panel")));
    });
    it("asks once for a folder the page only names, and not for one the person picked", async () => {
      const named = realpathSync(mkdtempSync(join(tmpdir(), "ave-named-")));
      onTestFinished(() => cleanupTmpDir(named));
      const h = await harness({ folderField: true });
      expect(await denied(h, h.call("sidebar", { folder: named }))).toMatchObject({ kind: "out-of-allowed-dir" });
      getActivePluginSurfacePermissionScope()?.addPickedFolders("other-panel", [named]);
      const again = h.call("sidebar", { folder: named }).catch((error: Error) => error);
      await vi.waitFor(() => expect(h.cards).toHaveLength(2));
      const card = h.cards[1];
      h.gate.resolveFromDesktopRenderer(card.id, { requestId: card.id, choice: "deny-once", nonce: card.nonce, hmac: card.hmac }, testSurface(h.main));
      expect(await again).toBeInstanceOf(Error);
      getActivePluginSurfacePermissionScope()?.addPickedFolders("sample-panel", [named]);
      await expect(h.call("sidebar", { folder: named })).resolves.toBe("panel result");
      expect(h.cards).toHaveLength(2);
    });
  });
  it("keeps trusted-panel ui-origin calls on the governed path for model-visible tools", async () => {
    const h = await harness({ origin: "ui" });
    const pending = h.call();
    await vi.waitFor(() => expect(h.cards).toHaveLength(1));
    expect(h.cards[0].sessionId).toBeUndefined();
    expect(h.handler).not.toHaveBeenCalled();
    h.allow();
    await expect(pending).resolves.toBe("panel result");
  });
  it("reviews sessionless panel approvals in auto mode and can allow without a card", async () => {
    const h = await harness({ mode: "auto", reviewLevel: "low" });
    await expect(h.runtime.callFromApp("panel_status")).resolves.toBe("panel result");
    expect(h.review).toHaveBeenCalledOnce();
    expect(h.classify).toHaveBeenCalledOnce();
    expect(h.review.mock.calls[0][1].sessionId).toBe("plugin-mcp-app-sample-panel");
    expect(h.cards).toHaveLength(0);
  });
  it("retains the reviewer breaker across sessionless panel cards", async () => {
    const h = await harness({ mode: "auto" });
    for (let index = 0; index < 4; index++) {
      const pending = h.runtime.callFromApp("panel_status", { sequence: index }).catch((error: Error) => error);
      await vi.waitFor(() => expect(h.cards).toHaveLength(index + 1));
      const card = h.cards[index];
      expect(card.sessionId).toBeUndefined();
      h.gate.resolveFromDesktopRenderer(card.id, { requestId: card.id, choice: "deny-once", nonce: card.nonce, hmac: card.hmac }, testSurface(h.main));
      expect(await pending).toBeInstanceOf(Error);
    }
    expect(h.classify).toHaveBeenCalledTimes(3);
    expect(h.manager.getJudgeBreaker().snapshot("plugin-mcp-app-sample-panel")).toMatchObject({ consecutive: 3, total: 3, open: true });
    expect(h.cards[3].reason).toMatch(/paused/i);
    expect(h.handler).not.toHaveBeenCalled();
  });
  it("routes a late breaker approval to the main window and rejects other owners", async () => {
    const h = await harness({ mode: "auto", reviewLevel: "low" });
    const recheck = h.manager.recheckPermission.bind(h.manager);
    const admission = vi.spyOn(h.manager, "recheckPermission").mockImplementationOnce((result) => {
      expect(result.decision).toBe("allow");
      for (let index = 0; index < 3; index++) {
        h.manager.getJudgeBreaker().record("plugin-mcp-app-sample-panel", "deny", `sibling-block-${index}`);
      }
      return recheck(result);
    });
    const pending = h.runtime.callFromApp("panel_status");
    await vi.waitFor(() => expect(h.cards).toHaveLength(1));
    expect(admission).toHaveBeenCalled();
    expect(h.review).toHaveBeenCalledOnce();
    expect(h.classify).toHaveBeenCalledOnce();
    const card = h.cards[0];
    expect(card.sessionId).toBeUndefined();
    expect(card.sourcePluginId).toBe("sample-panel");
    expect(card.reason).toMatch(/paused/i);
    expect(h.handler).not.toHaveBeenCalled();
    const foreign = { id: 204, isDestroyed: () => false } as WebContents;
    expect(h.gate.resolveFromDesktopRenderer(card.id, {
      requestId: card.id, choice: "allow-once", nonce: card.nonce, hmac: card.hmac,
    }, testSurface(foreign))).toBeNull();
    expect(h.gate.pendingCount).toBe(1);
    h.allow();
    await expect(pending).resolves.toBe("panel result");
    expect(h.handler).toHaveBeenCalledOnce();
  });
  it("denies without a main-window surface", async () => {
    const h = await harness({ mainWindow: false, irreversible: true });
    await expect(h.call()).rejects.toThrow("Nobody can approve this request; do not retry.");
    expect(h.handler).not.toHaveBeenCalled();
    expect(h.cards).toHaveLength(0);
  });
});
