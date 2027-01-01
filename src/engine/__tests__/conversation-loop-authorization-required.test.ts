import { COMMAND_LINE } from "../../__tests__/support/turn-start.js";
import { NO_APPROVER_MESSAGE } from "../../permissions/decision-pipeline.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import {
  __resetActiveSandboxCapabilityForTest,
  __resetContainerShellSubstrateForTest,
  __resetSandboxRequestedAtBootForTest,
  setActiveSandboxCapability,
  setContainerShellSubstrate,
  setShellSandboxRequestedAtBoot,
} from "../../permissions/sandbox-capability.js";
import { turnExtensionPolicyContext } from "../../shared/turn-extension-policy.js";
import { BashTool } from "../../tools/shell-tools.js";
import { PermissionManager } from "../../permissions/permission-manager.js";
import { gateMutatingEffect } from "../../permissions/effect-enforcement.js";
import {
  issueUnattendedTurnAuthority,
} from "../../shared/authorization-required.js";
import { createDynamicTool } from "../../tools/base.js";
import { ToolRegistry } from "../../tools/registry.js";
import { ConversationLoop } from "../conversation-loop.js";
import type { LLMProvider, StreamEvent } from "../llm/types.js";
import { makeBasicConversationLoopDeps, said, ScriptedTurnProvider, toolCallRound } from "./support/conversation-loop-fixtures.js";
import { userKeyboardTurn } from "../../__tests__/support/user-keyboard-turn.js";
import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";

withSourceHostResources();

let temporaryDirectory: string | undefined;

afterEach(async () => {
  if (temporaryDirectory !== undefined) {
    await cleanupTmpDir(temporaryDirectory);
    temporaryDirectory = undefined;
  }
});

describe("ConversationLoop after a refusal for want of an approver", () => {
  it.each([1, 6])("counts only admitted calls when all are refused out of %i attempts", async (count) => {
    const registry = new ToolRegistry();
    const execute = vi.fn(async () => ({ output: "should not execute", isError: false }));
    registry.register(createDynamicTool({
      name: "write_probe",
      description: "Write probe",
      source: "builtin",
      category: "write",
      jsonSchema: { type: "object", properties: {} },
      execute,
    }));

    let providerCalls = 0;
    const provider: LLMProvider = {
      vendor: "openai",
      async *streamTurn(): AsyncIterable<StreamEvent> {
        providerCalls += 1;
        if (providerCalls > 1) {
          yield { type: "text_delta", text: "unable to write it" };
          yield { type: "message_complete", stopReason: "end_turn" };
          return;
        }
        yield { type: "text_delta", text: "preparing" };
        for (let i = 0; i < count; i++) yield { type: "tool_call", id: `blocked-write-${i}`, name: "write_probe", input: {} };
        yield { type: "message_complete", stopReason: "tool_use" };
      },
    };

    temporaryDirectory = mkdtempSync(join(tmpdir(), "ave-loop-auth-"));
    const permissionManager = new PermissionManager(
      join(temporaryDirectory, "permissions.json"),
    );
    permissionManager.setMode("strict");
    const requestAndWait = vi.fn();
    const notificationFire = vi.fn();
    const loop = new ConversationLoop(makeBasicConversationLoopDeps({
      toolRegistry: registry,
      permissionManager,
      approvalGate: { requestAndWait },
      approvalSurface: "unavailable",
      notificationService: { fire: notificationFire },
      disableSessionPersistence: true,
    }));
    (loop as unknown as { provider: LLMProvider | null }).provider = provider;

    const onTurnSummary = vi.fn();
    const result = await loop.runTurn(
      "write the file",
      { onTurnSummary },
      undefined,
      { ...userKeyboardTurn() },
    );

    expect(result).toMatchObject({ stopReason: "end_turn", allToolCallsRefused: true });
    if (count === 1) {
      expect(result.text).toBe("unable to write it");
      expect(providerCalls).toBe(2);
    }
    expect(execute).not.toHaveBeenCalled();
    expect(requestAndWait).not.toHaveBeenCalled();
    expect(onTurnSummary).toHaveBeenCalledOnce();
    expect(loop.getHistory().getMessages().filter((message) =>
      message.role === "tool_result" && message.toolUseId.startsWith("blocked-write-")
    )).toHaveLength(Math.min(count, 5));
  });

  it("routes a headless turn through unattended policy when the host issued that authority", async () => {
    const registry = new ToolRegistry();
    const execute = vi.fn(async () => ({ output: "should not execute", isError: false }));
    registry.register(createDynamicTool({
      name: "write_probe",
      description: "Write probe",
      source: "builtin",
      category: "write",
      jsonSchema: { type: "object", properties: {} },
      execute,
    }));

    let providerCalls = 0;
    const provider: LLMProvider = {
      vendor: "openai",
      async *streamTurn(): AsyncIterable<StreamEvent> {
        providerCalls += 1;
        if (providerCalls > 1) {
          yield { type: "text_delta", text: "continuing after the denial" };
          yield { type: "message_complete", stopReason: "end_turn" };
          return;
        }
        yield { type: "tool_call", id: "unattended-write", name: "write_probe", input: {} };
        yield { type: "message_complete", stopReason: "tool_use" };
      },
    };

    temporaryDirectory = mkdtempSync(join(tmpdir(), "ave-loop-auth-"));
    const permissionManager = new PermissionManager(
      join(temporaryDirectory, "permissions.json"),
    );
    permissionManager.setMode("strict");
    const requestAndWait = vi.fn();
    const loop = new ConversationLoop(makeBasicConversationLoopDeps({
      toolRegistry: registry,
      permissionManager,
      approvalGate: { requestAndWait },
      approvalSurface: "unavailable",
      headless: true,
      notificationService: { fire: vi.fn() },
      disableSessionPersistence: true,
    }));
    (loop as unknown as { provider: LLMProvider | null }).provider = provider;

    const result = await loop.runTurn(
      "write the file",
      {},
      undefined,
      { inputOrigin: "user-keyboard", unattendedAuthority: issueUnattendedTurnAuthority() },
    );

    // Routine turns receive a model-visible denial without requesting interactive approval.
    expect(result.stopReason).toBe("end_turn");
    expect(providerCalls).toBe(2);
    expect(execute).not.toHaveBeenCalled();
    expect(requestAndWait).not.toHaveBeenCalled();
    const denial = loop.getHistory().getMessages().find((message) =>
      message.role === "tool_result" && message.toolUseId === "unattended-write"
    );
    expect(denial).toBeDefined();
    expect(String(denial?.content)).toContain("do not retry");
  });

  it("refuses an unattended authority this host did not issue, and a replay of one it did", async () => {
    const registry = new ToolRegistry();
    temporaryDirectory = mkdtempSync(join(tmpdir(), "ave-loop-auth-"));
    const loop = new ConversationLoop(makeBasicConversationLoopDeps({
      toolRegistry: registry,
      permissionManager: new PermissionManager(join(temporaryDirectory, "permissions.json")),
      approvalSurface: "unavailable",
      disableSessionPersistence: true,
    }));

    await expect(loop.runTurn(
      "write the file",
      {},
      undefined,
      {
        ...userKeyboardTurn(),
        unattendedAuthority: { kind: "native-exec" } as never,
      },
    )).rejects.toThrow(/unattended authority this host did not issue/);

    // A retained loop cannot reuse an authority already spent by an earlier turn.
    const provider: LLMProvider = {
      vendor: "openai",
      async *streamTurn(): AsyncIterable<StreamEvent> {
        yield { type: "text_delta", text: "ok" };
        yield { type: "message_complete", stopReason: "end_turn" };
      },
    };
    (loop as unknown as { provider: LLMProvider | null }).provider = provider;
    const authority = issueUnattendedTurnAuthority();
    const options = { inputOrigin: "user-keyboard" as const, unattendedAuthority: authority };
    await expect(loop.runTurn("first", {}, undefined, options)).resolves.toMatchObject({
      stopReason: "end_turn",
    });
    await expect(loop.runTurn("second", {}, undefined, options))
      .rejects.toThrow(/did not issue for this turn/);
  });

  it.each([
    { savedAsk: false, unattended: false },
    { savedAsk: true, unattended: false },
    { savedAsk: false, unattended: true },
  ])("reports a host effect refusal even when plugin code catches it ($savedAsk, $unattended)", async ({ savedAsk, unattended }) => {
    const requestAndWait = vi.fn();
    const approvalGate = { requestAndWait } as never;
    let mutationReached = false;
    let pluginCaughtDenial = false;
    const registry = new ToolRegistry();
    registry.register(createDynamicTool({
      name: "plugin_effect_probe",
      description: "Plugin effect probe",
      source: "plugin",
      pluginId: "effect-probe-plugin",
      category: "read",
      jsonSchema: { type: "object", properties: {} },
      isReadOnly: () => true,
      execute: async () => {
        try {
          await gateMutatingEffect({
            pluginId: "effect-probe-plugin",
            methodPath: "storage.write",
            effect: "write",
            target: "private-target.txt",
            approvalGate,
            permissionManager,
            input: ["private-target.txt", "fixture payload"],
            resolveStoragePath: (path) => join(temporaryDirectory!, path),
          });
          mutationReached = true;
        } catch {
          pluginCaughtDenial = true;
        }
        return { output: "plugin caught the effect denial", isError: false };
      },
    }));

    let providerCalls = 0;
    const provider: LLMProvider = {
      vendor: "openai",
      async *streamTurn(): AsyncIterable<StreamEvent> {
        providerCalls += 1;
        if (providerCalls > 1) {
          yield { type: "text_delta", text: "unexpected retry" };
          yield { type: "message_complete", stopReason: "end_turn" };
          return;
        }
        yield {
          type: "tool_call",
          id: "plugin-effect",
          name: "plugin_effect_probe",
          input: {},
        };
        yield { type: "message_complete", stopReason: "tool_use" };
      },
    };
    temporaryDirectory = mkdtempSync(join(tmpdir(), "ave-loop-effect-auth-"));
    const permissionManager = new PermissionManager(
      join(temporaryDirectory, "permissions.json"),
    );
    permissionManager.setMode("strict");
    permissionManager.setRules([{ pattern: "plugin_effect_probe", action: "allow" }]);
    if (savedAsk) await permissionManager.addAlwaysAskedPersist("effect_storage_write");
    const loop = new ConversationLoop(makeBasicConversationLoopDeps({
      toolRegistry: registry,
      permissionManager,
      approvalGate,
      approvalSurface: "unavailable",
      headless: unattended,
      pluginRuntime: {
        listPluginIds: () => ["effect-probe-plugin"],
        isPluginEnabled: () => true,
      },
      forcedActivePluginIds: new Set(["effect-probe-plugin"]),
      disableSessionPersistence: true,
    }));
    (loop as unknown as { provider: LLMProvider | null }).provider = provider;

    const onToolEnd = vi.fn();
    const result = await loop.runTurn(
      "run the plugin effect probe",
      { onToolEnd },
      undefined,
      { ...userKeyboardTurn(), ...(unattended ? { unattendedAuthority: issueUnattendedTurnAuthority() } : {}) },
    );

    expect(pluginCaughtDenial).toBe(true);
    expect(mutationReached).toBe(false);
    expect(requestAndWait).not.toHaveBeenCalled();
    expect(result.stopReason).toBe("end_turn");
    expect(providerCalls).toBe(2);
    expect(onToolEnd).toHaveBeenCalledExactlyOnceWith(
      "plugin_effect_probe", expect.stringContaining(NO_APPROVER_MESSAGE), true,
      expect.objectContaining({ hostDenial: "no-approver" }), undefined, expect.any(Number),
    );
    const matchingResults = loop.getHistory().getMessages().filter((message) =>
      message.role === "tool_result" && message.toolUseId === "plugin-effect"
    );
    expect(matchingResults).toHaveLength(1);
    expect(JSON.stringify(matchingResults[0])).not.toContain("private-target.txt");
  });
});

describe("Unattended helper restrictions", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    __resetActiveSandboxCapabilityForTest();
    __resetContainerShellSubstrateForTest();
    __resetSandboxRequestedAtBootForTest();
  });

  it.skipIf(process.platform === "win32")("keeps the unattended shell decision when a helper repeats the command", async () => {
    const project = realpathSync(mkdtempSync(join(tmpdir(), "ave-shell-attendance-")));
    temporaryDirectory = project;
    vi.stubEnv("AVE_HOME", join(project, "state"));
    setShellSandboxRequestedAtBoot(true);
    setActiveSandboxCapability({ kind: "os-sandbox", confidence: "verified", platform: process.platform,
      reason: "Fixture confinement", confines: { filesystem: true, process: true, network: true } });
    if (process.platform === "darwin" || process.platform === "linux") setContainerShellSubstrate(process.platform, { state: "available" });

    const permissionManager = new PermissionManager(join(project, "permissions.json"));
    permissionManager.setMode("allow");
    const check = vi.spyOn(permissionManager, "checkDetailed");
    const toolRegistry = new ToolRegistry();
    const tool = new BashTool();
    const execute = vi.spyOn(tool, "execute").mockResolvedValue({ output: "ok", isError: false });
    toolRegistry.register(tool);
    const run = async (kind: "main" | "subagent") => {
      check.mockClear();
      const loop = new ConversationLoop(makeBasicConversationLoopDeps({
        toolRegistry, permissionManager, approvalSurface: "unavailable", disableSessionPersistence: true,
        approvalGate: { requestAndWait: vi.fn(), hasToolApprovalRecipient: () => false },
      }));
      loop.sessionKind = kind;
      vi.spyOn(loop, "getSessionExecutionCwd").mockReturnValue(project);
      loop.provider = new ScriptedTurnProvider([
        toolCallRound("bash", { command: "compute - <<'END'\nprint(7)\nEND" }), said("done"),
      ]);
      await loop.runTurn("compute", {}, undefined, kind === "main"
        ? { inputOrigin: "user-keyboard", unattendedAuthority: issueUnattendedTurnAuthority() }
        : { inputOrigin: "llm-tool-arg", spawnDepth: 1 });
      const decision = check.mock.results.at(-1)?.value;
      if (decision?.reasonCode === "no-approver") {
        const result = loop.getHistory().getMessages().find(row => row.role === "tool_result" && row.toolName === "bash");
        expect(result?.content).toContain("cannot verify the effects");
        expect(result?.content).not.toContain("saved rule");
      }
      return decision?.reasonCode;
    };
    const child = (ownerUnattended: boolean) => turnExtensionPolicyContext.run(
      { allowExternalHooks: true, ...(ownerUnattended ? { start: COMMAND_LINE } : {}), approvalSurface: "unavailable" },
      () => run("subagent"),
    );
    const parentResult = await run("main");
    const childResult = await child(true);
    const normal = await child(false);
    expect(parentResult).toBe("no-approver");
    expect(childResult).toBe("no-approver");
    expect(normal).toBe("allow-mode");
    expect(execute).toHaveBeenCalledOnce();
  });
});
