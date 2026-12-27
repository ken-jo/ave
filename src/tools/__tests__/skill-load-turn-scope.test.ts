import { testSurface } from "../../__tests__/support/approval-surface.js";
// Plugin skill loading uses the same turn authority as plugin tools (docs/development/README.md#skill-loading-policy).
import { RULE_PROVENANCE } from "../../permissions/decision-provenance.js";
import { describe, it, expect, vi } from "vitest";
import { ToolExecutor } from "../executor.js";
import { ToolRegistry } from "../registry.js";
import { createSkillLoadTool, type SkillLoadToolDeps } from "../skill-load.js";
import { PermissionManager } from "../../permissions/permission-manager.js";
import { ApprovalGate, IPC_APPROVAL_REQUEST, IPC_APPROVAL_SETTLED, type ApprovalRequest } from "../../permissions/approval-gate.js";
import { bindRemoteControllerToSession } from "../../shared/chat-origin.js";
import { resolveTurnExtensionPolicy, turnExtensionPolicyContext } from "../../shared/turn-extension-policy.js";
import { makeMockWebContents, useTempPaths } from "../../__tests__/test-helpers.js";
import { SkillApprovalsStore } from "../../main/skill-approvals-store.js";
import { PluginGenerationCoordinator } from "../../plugins/plugin-generation-coordinator.js";
import { withInProcessFileQueue } from "../../lib/with-file-lock.js";

const approvalPath = useTempPaths("skill-controller-persistence-", "approvals.json");

const IN_SCOPE = "in-scope-plugin";
const OUT_OF_SCOPE = "out-of-scope-plugin";

function skillFixture(name: string) {
  return { name, description: "d", body: "body", resources: [] as const, frontmatter: {} };
}

// Pre-satisfy tool-owned gates so only turn scope can refuse.
function skillLoadHarness() {
  const acquirePluginGeneration = vi.fn(async () => ({
    generation: { pluginId: "x" } as never,
    release: () => undefined,
  }));
  const store = {
    load: vi.fn(async (name: string) => skillFixture(name)),
    loadPluginGeneration: vi.fn((_generation: unknown, name: string) => skillFixture(name)),
  };
  const deps = {
    store: store as unknown as SkillLoadToolDeps["store"],
    overlay: { register: vi.fn(), unregister: vi.fn() } as unknown as SkillLoadToolDeps["overlay"],
    approvals: { isApproved: async () => true, record: async () => undefined } as unknown as
      SkillLoadToolDeps["approvals"],
    // A throwing approval gate ensures scope tests cannot pass through an unrelated approval denial.
    approvalGate: {
      requestAndWait: async () => {
        throw new Error("approval gate must not be consulted in a turn-scope test");
      },
    } as unknown as SkillLoadToolDeps["approvalGate"],
    emit: vi.fn(),
    acquirePluginGeneration: acquirePluginGeneration as unknown as
      SkillLoadToolDeps["acquirePluginGeneration"],
  } satisfies SkillLoadToolDeps;

  const registry = new ToolRegistry();
  registry.register(createSkillLoadTool(deps));
  const wc = makeMockWebContents();
  const permissionManager = new PermissionManager("/tmp/nonexistent-permissions.json");
  // Allow later permission layers so only the earlier turn-scope gate can refuse.
  permissionManager.checkDetailed = () => ({
    decision: "allow", provenance: RULE_PROVENANCE,
    reason: "would otherwise allow",
    });
  const executor = new ToolExecutor(
    registry,
    undefined,
    permissionManager,
    undefined,
    new ApprovalGate(testSurface(wc)),
  );
  return { executor, acquirePluginGeneration, store };
}

async function loadSkill(
  harness: ReturnType<typeof skillLoadHarness>,
  skillName: string,
  allowedPluginIds: Set<string> | undefined,
) {
  const results = await harness.executor.executeAll(
    [{ id: `tu-${skillName}`, name: "skill_load", input: { skillName } }],
    {
      sessionId: "sess-skill-scope",
      permissionContext: {
        trustOrigin: "user-keyboard" as const,
        ...(allowedPluginIds ? { allowedPluginIds } : {}),
      },
    },
  );
  return results[0];
}

describe("skill_load — plugin skills obey the turn's plugin scope", () => {
  it("refuses an OUT-OF-SCOPE plugin's skill before any plugin work starts", async () => {
    const harness = skillLoadHarness();
    const result = await loadSkill(
      harness,
      `plugin:${OUT_OF_SCOPE}:helper`,
      new Set([IN_SCOPE]),
    );

    expect(result.is_error).toBe(true);
    expect(result.content).toContain(OUT_OF_SCOPE);
    // Scope refusal must precede generation leasing and body reads.
    expect(harness.acquirePluginGeneration).not.toHaveBeenCalled();
    expect(harness.store.loadPluginGeneration).not.toHaveBeenCalled();
  });

  it("admits an IN-SCOPE plugin's skill (the gate narrows, it does not block plugin skills)", async () => {
    const harness = skillLoadHarness();
    const result = await loadSkill(harness, `plugin:${IN_SCOPE}:helper`, new Set([IN_SCOPE]));

    expect(result.is_error).toBeFalsy();
    expect(harness.acquirePluginGeneration).toHaveBeenCalledWith({
      pluginId: IN_SCOPE,
      localId: "helper",
    });
  });

  it("leaves USER skills alone — they have no plugin owner and are not turn-scoped", async () => {
    const harness = skillLoadHarness();
    // Empty set = deny-all plugins; a user skill must still load.
    const result = await loadSkill(harness, "my-user-skill", new Set<string>());

    expect(result.is_error).toBeFalsy();
    expect(harness.store.load).toHaveBeenCalledWith("my-user-skill", process.cwd());
    expect(harness.acquirePluginGeneration).not.toHaveBeenCalled();
  });

  it("applies no plugin scope when the turn declares none (main chat, unrestricted)", async () => {
    const harness = skillLoadHarness();
    const result = await loadSkill(harness, `plugin:${OUT_OF_SCOPE}:helper`, undefined);

    expect(result.is_error).toBeFalsy();
    expect(harness.acquirePluginGeneration).toHaveBeenCalled();
  });

  it("refuses EVERY plugin skill when the turn allows no plugins (deny-all is not allow-all)", async () => {
    const harness = skillLoadHarness();
    const result = await loadSkill(harness, `plugin:${IN_SCOPE}:helper`, new Set<string>());

    expect(result.is_error).toBe(true);
    expect(harness.acquirePluginGeneration).not.toHaveBeenCalled();
  });
});


describe("skill body approval controller authority", () => {
  it("ends a skill load that waits at its card when the person switches the extension off", async () => {
    const coordinator = new PluginGenerationCoordinator<object>();
    await (await coordinator.commit({
      pluginId: IN_SCOPE, pluginVersion: "1.0.0", artifactGenerationId: "c".repeat(64), generationId: "gen-1",
      manifestSha256: "1".repeat(64), receiptSha256: "a".repeat(64), contributions: [], state: {},
    }, async () => undefined)).markDispatchReady();
    const wc = makeMockWebContents();
    const sent = (channel: string) => wc.send.mock.calls.filter(([name]) => name === channel).map(([, body]) => body);
    const gate = new ApprovalGate(testSurface(wc));
    const file = approvalPath();
    const register = vi.fn();
    const emit = vi.fn();
    const tool = createSkillLoadTool({
      store: { loadPluginGeneration: (_generation: unknown, name: string) => skillFixture(name) } as unknown as SkillLoadToolDeps["store"],
      approvals: new SkillApprovalsStore(file), approvalGate: gate, overlay: { register } as unknown as SkillLoadToolDeps["overlay"], emit,
      acquirePluginGeneration: (async ({ pluginId }: { pluginId: string }) => coordinator.acquire(pluginId)) as unknown as SkillLoadToolDeps["acquirePluginGeneration"],
    });
    const skillName = `plugin:${IN_SCOPE}:helper`;
    const pending = tool.execute({ skillName }, {
      cwd: process.cwd(), extraAllowedDirectories: [], metadata: { sessionId: "sess-skill-off" }, abortSignal: new AbortController().signal,
    });
    await vi.waitFor(() => expect(sent(IPC_APPROVAL_REQUEST)).toHaveLength(1));
    const card = sent(IPC_APPROVAL_REQUEST)[0] as ApprovalRequest;
    await coordinator.commit(undefined, async () => undefined, undefined, IN_SCOPE, undefined, 20);

    const result = await pending;
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.output)).toEqual({ error: "익스텐션이 꺼져서 이 작업을 실행하지 않았습니다." });
    expect(sent(IPC_APPROVAL_SETTLED)).toEqual([expect.objectContaining({ requestId: card.id })]);
    expect(gate.resolve(card.id, { requestId: card.id, choice: "allow-once", nonce: card.nonce, hmac: card.hmac })).toBeNull();
    expect(register).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
    expect(await new SkillApprovalsStore(file).isApproved(skillName, "body")).toBe(false);
  });

  it.each(["revocation", "owner change", "local Stop", "remote Stop"] as const)("records no grant after %s while skill approval waits in the write queue", async interruption => {
    const sessionId = "skill-persistence-owner";
    let current = true;
    let ownerAvailable = true;
    const abort = new AbortController();
    const authority = interruption === "local Stop" ? undefined : bindRemoteControllerToSession({ kind: "tailnet-controller", actorId: "tailnet:skill-owner",
      pairedShare: { pairingId: "pair", pairingEpoch: 1, shareId: "share", shareEpoch: 1, scope: "scope" },
      pairedShareGuard: { isCurrent: () => current, refreshCurrent: async () => ownerAvailable },
    }, sessionId);
    const file = approvalPath();
    const approvals = new SkillApprovalsStore(file);
    const approve = vi.spyOn(approvals, "approve");
    let release!: () => void;
    const held = withInProcessFileQueue(file, () => new Promise<void>(resolve => { release = resolve; }));
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    const wc = makeMockWebContents();
    const gate = new ApprovalGate(testSurface(wc));
    const requestAndWait = vi.spyOn(gate, "requestAndWait");
    const register = vi.fn();
    const emit = vi.fn();
    const tool = createSkillLoadTool({ store: { load: async () => skillFixture("user-skill") } as unknown as SkillLoadToolDeps["store"],
      approvals, approvalGate: gate, overlay: { register } as unknown as SkillLoadToolDeps["overlay"], emit });
    const pending = turnExtensionPolicyContext.run(resolveTurnExtensionPolicy(authority), () => tool.execute({ skillName: "user-skill" }, {
      cwd: process.cwd(), extraAllowedDirectories: [], metadata: { sessionId }, abortSignal: abort.signal,
    }));
    try {
      await vi.waitFor(() => expect(wc.send).toHaveBeenCalled());
      const request = wc.send.mock.calls[0]?.[1] as ApprovalRequest;
      const accepted = await gate.resolveWithFreshIdentity(request.id, {
        requestId: request.id, choice: "allow-once", nonce: request.nonce, hmac: request.hmac,
      }, { surface: testSurface(wc), frame: "main" });
      expect(accepted?.choice).toBe("allow-once");
      await vi.waitFor(() => expect(approve).toHaveBeenCalledOnce());
      if (interruption.endsWith("Stop")) abort.abort();
      else {
        if (interruption === "revocation") current = false;
        ownerAvailable = false;
      }
    } finally { release(); await held; }
    const result = await pending;
    expect(await new SkillApprovalsStore(file).isApproved("user-skill", "body")).toBe(false);
    expect(result.isError).toBe(true);
    expect(register).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
    expect(requestAndWait).toHaveBeenCalledWith(expect.objectContaining({ abortSignal: abort.signal }));
  });
  it.each(["local", "current", "revoked", "fresh-unavailable"] as const)("checks %s authority after an actual pending content card", async state => {
    const sessionId = "skill-controller-card";
    let current = true;
    let freshAvailable = true;
    const authority = state === "fresh-unavailable" ? bindRemoteControllerToSession({ kind: "tailnet-controller", actorId: "tailnet:skill-controller", pairedShare: { pairingId: "pair", pairingEpoch: 1, shareId: "share", shareEpoch: 1, scope: "scope" }, pairedShareGuard: { isCurrent: () => current, refreshCurrent: async () => { current = freshAvailable; return current; } } }, sessionId) : state === "local" ? undefined : bindRemoteControllerToSession({
      kind: "platform-bridge", actorId: "skill-controller",
      bridgeBinding: { bridgeId: "bridge", bridgeEpoch: 1, routeId: "route", routeEpoch: 1, scope: "scope" },
      bridgeGuard: { isCurrent: () => current },
    }, sessionId);
    const wc = makeMockWebContents();
    const gate = new ApprovalGate(testSurface(wc));
    const requestAndWait = vi.spyOn(gate, "requestAndWait");
    const approve = vi.fn(async () => undefined);
    const register = vi.fn();
    const emit = vi.fn();
    const tool = createSkillLoadTool({
      store: { load: async () => skillFixture("user-skill") } as unknown as SkillLoadToolDeps["store"],
      overlay: { register } as unknown as SkillLoadToolDeps["overlay"],
      approvals: { isApproved: async () => false, approve } as unknown as SkillLoadToolDeps["approvals"],
      approvalGate: gate, emit,
    });
    const pending = turnExtensionPolicyContext.run(resolveTurnExtensionPolicy(authority), () => tool.execute({ skillName: "user-skill" }, {
      cwd: process.cwd(), extraAllowedDirectories: [], metadata: { sessionId },
    }));
    await vi.waitFor(() => expect(wc.send).toHaveBeenCalled());
    const request = wc.send.mock.calls[0]?.[1] as ApprovalRequest;
    expect(request.sessionId).toBe(sessionId);
    expect(requestAndWait).toHaveBeenCalledWith(expect.objectContaining({ remoteControllerAuthority: authority, remoteControllerOrigin: authority?.kind }));
    expect(gate.pendingCount).toBe(1);
    if (state === "revoked") current = false;
    if (state === "fresh-unavailable") freshAvailable = false;
    await gate.resolveWithFreshIdentity(request.id, { requestId: request.id, choice: "allow-once", nonce: request.nonce, hmac: request.hmac }, "desk");
    const result = await pending;
    expect(result.isError).toBe(state === "revoked" || state === "fresh-unavailable");
    expect(approve).toHaveBeenCalledTimes((state === "revoked" || state === "fresh-unavailable") ? 0 : 1);
    expect(register).toHaveBeenCalledTimes((state === "revoked" || state === "fresh-unavailable") ? 0 : 1);
    expect(emit).toHaveBeenCalledTimes((state === "revoked" || state === "fresh-unavailable") ? 0 : 1);
    expect(gate.pendingCount).toBe(0);
  });
});

it("an unattended stage cannot raise a first-use card through the gate captured by skill registration", async () => {
  const wc = makeMockWebContents();
  const gate = new ApprovalGate(testSurface(wc), undefined, 20);
  const approve = vi.fn();
  const register = vi.fn();
  const tool = createSkillLoadTool({
    store: { load: async () => skillFixture("user-skill") } as unknown as SkillLoadToolDeps["store"],
    approvals: { isApproved: async () => false, approve } as unknown as SkillLoadToolDeps["approvals"],
    approvalGate: gate, overlay: { register } as unknown as SkillLoadToolDeps["overlay"], emit: vi.fn(),
  });
  try {
    const result = await turnExtensionPolicyContext.run({ allowExternalHooks: false, unattendedStage: true }, () =>
      tool.execute({ skillName: "user-skill" }, { cwd: process.cwd(), extraAllowedDirectories: [], metadata: { sessionId: "scheduled-child" } }));
    expect(wc.send).not.toHaveBeenCalled();
    expect(result).toMatchObject({ isError: true });
    expect(result.output).toContain("unattended-approval-denied");
    expect(gate.pendingCount).toBe(0);
    expect(approve).not.toHaveBeenCalled();
    expect(register).not.toHaveBeenCalled();
  } finally {
    gate.disposeAll();
  }
});
