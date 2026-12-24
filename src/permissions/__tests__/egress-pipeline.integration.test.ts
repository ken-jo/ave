import { testSurface } from "../../__tests__/support/approval-surface.js";
// @vitest-environment jsdom
import "../../../test/renderer/setup.js";
import { createElement } from "react";
import { render } from "@testing-library/react";
import { ToolApprovalContent } from "../../ui/renderer/components/ToolApprovalContent.js";
import { t } from "../../i18n/runtime.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PermissionManager, type ReviewerDispatchResult } from "../permission-manager.js";
import { ApprovalGate, isHostApprovalRejectedDecision, type ApprovalRequest } from "../approval-gate.js";
import { createEgressAskCallback, EGRESS_DENY_REASONS } from "../egress-ask.js";
import { createApprovalGateEgressRequester, createShellNetworkPermissionEvaluator } from "../egress-approval.js";
import { EgressGrantStore } from "../egress-grants.js";
import type { ShellEgressOwner } from "../egress-invocations.js";
import { sentApprovalCards } from "../../__tests__/test-helpers.js";
import { bindRemoteControllerToSession, type RemoteControllerAuthority } from "../../shared/chat-origin.js";
import type { SandboxEgressDecisionAuditEntry } from "../../permissions/egress-observation.js";
import type { EgressGrantScope } from "../../shared/egress-grant-scopes.js";

const directories: string[] = [];
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });
const DESTINATION = { host: "downloads.example.com", port: 443 };
const TOKEN = "1".repeat(32);

function fixture(options: { headless?: boolean; forced?: boolean; askEnabled?: boolean; mode?: "strict" | "auto" | "allow";
  remoteControllerAuthority?: RemoteControllerAuthority; abortSignal?: AbortSignal; afterAnswer?: () => void } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "egress-pipeline-"));
  directories.push(directory);
  const manager = new PermissionManager(join(directory, "permissions.json"));
  manager.setMode(options.mode ?? "strict");
  const onNoApprover = vi.fn();
  const onNetworkContact = vi.fn();
  const owner: ShellEgressOwner = { kind: "shell", toolName: "bash", toolUseId: "call-1", context: {
    sessionId: "session-1", workspaceRoot: directory, headless: options.headless,
    approvalSurface: options.headless ? "unavailable" : "interactive", onNoApprover, onNetworkContact,
    ...(options.forced ? { permissionContext: { floor: { code: "other-principal", reason: "Another principal owns this turn." } } } : {}),
    ...(options.remoteControllerAuthority ? { permissionContext: { remoteControllerAuthority: options.remoteControllerAuthority } } : {}),
  } };
  const grants = new EgressGrantStore(join(directory, "egress.json"));
  const wc = { send: vi.fn(), isDestroyed: () => false };
  const gate = new ApprovalGate(testSurface(wc), undefined, 5_000);
  const evaluate = vi.fn(createShellNetworkPermissionEvaluator(manager));
  const requester = createApprovalGateEgressRequester(gate, manager);
  const audit = vi.fn<(entry: SandboxEgressDecisionAuditEntry) => void>();
  const callback = createEgressAskCallback({
    identityStrength: () => "kernel-channel", ownerOf: (token) => token === TOKEN ? owner : undefined,
    abortSignalOf: () => options.abortSignal, workerAllowedDomains: () => [], grants,
    evaluateShellPermission: evaluate, shellAskEnabled: () => options.askEnabled ?? true, requester: () => async request => {
      const decision = await requester(request);
      options.afterAnswer?.();
      return decision;
    }, audit,
  });
  const subject = { token: TOKEN, sessionId: "session-1", tabId: undefined, projectRoot: directory, origin: "shell" as const };
  const connection = async () => {
    const who = { attributionKey: TOKEN, identity: "listener" as const };
    const named = await callback(DESTINATION, { ...who, phase: "name" });
    return named === true ? callback(DESTINATION, { ...who, phase: "resolved", addresses: ["93.184.216.34"], resolution: "pinned" }) : named;
  };
  const card = async (count: number) => {
    await vi.waitFor(() => expect(sentApprovalCards(wc)).toHaveLength(count));
    return sentApprovalCards<ApprovalRequest>(wc)[count - 1]!;
  };
  const answer = (request: ApprovalRequest, allow: boolean, scope: EgressGrantScope = "once") => gate.resolveFromDesktopRenderer(request.id, {
    requestId: request.id, nonce: request.nonce, hmac: request.hmac, choice: allow ? "allow-once" : "deny-once",
    ...(allow ? { egressScope: scope } : {}),
  }, testSurface(wc));
  return { manager, owner, grants, wc, gate, evaluate, subject, callback, connection, card, answer, onNoApprover, onNetworkContact, audit };
}

async function remember(f: ReturnType<typeof fixture>) {
  await f.grants.grant("always", ["always"], f.subject, { ...DESTINATION, network: "public" });
}

describe("actual shell network pipeline authority", () => {
  // Rule "Work after reading": the command starts without a card, its contact keeps the turn's floor.
  it.each((["strict", "auto", "allow"] as const).flatMap((mode) => [[mode, false], [mode, true]] as const))(
    "asks once for a contact with the floor in %s mode, host allowed earlier: %s", async (mode, allowedEarlier) => {
      const f = fixture({ forced: true, mode });
      if (allowedEarlier) await remember(f);
      const contact = () => f.callback(DESTINATION, { attributionKey: TOKEN, identity: "listener", phase: "resolved",
        addresses: ["93.184.216.34"], resolution: "pinned" });
      const refused = contact();
      f.answer(await f.card(1), false, "once");
      expect((await refused)).toMatchObject({ allow: false });
      expect(f.onNetworkContact).not.toHaveBeenCalled();
      const accepted = contact();
      f.answer(await f.card(2), true, "once");
      expect(await accepted).not.toMatchObject({ allow: false });
      expect(f.onNetworkContact).toHaveBeenCalledOnce();
    });

  it.each([
    { throws: true, basis: "policy", reason: "Permission recheck failed during approval." },
    { throws: false, basis: "rule", reason: "denied by host rule Network(downloads.example.com:443)" },
  ])("audits a network approval recheck refusal on the $basis basis", async ({ throws, basis, reason }) => {
    const f = fixture();
    const grant = vi.spyOn(f.grants, "grant");
    const save = vi.spyOn(f.gate, "commitStagedAllowSaves");
    const pending = f.callback(DESTINATION, { attributionKey: TOKEN, identity: "listener", phase: "resolved",
      addresses: ["93.184.216.34"], resolution: "pinned" });
    const request = await f.card(1);
    const check = f.manager.checkLoadedNetworkPermission.bind(f.manager);
    const recheck = vi.spyOn(f.manager, "checkLoadedNetworkPermission").mockImplementationOnce((...args) => {
      if (throws) throw new Error("internal network check detail");
      f.manager.setRules([{ pattern: "Network(downloads.example.com:443)", action: "deny" }]);
      return check(...args);
    });
    expect(f.answer(request, true, "session")?.choice).toBe("allow-once");
    const decision = await pending;
    expect(recheck).toHaveBeenCalledOnce();
    expect(grant).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
    expect(await f.grants.matchingScope(f.subject, { ...DESTINATION, network: "public" }, ["once", "session", "always"])).toBeUndefined();
    expect(f.audit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ decision: "deny", basis, reason, scope: null }));
    expect(decision).toEqual({ allow: false, reason });
  });

  it.each(["live", "interrupted"] as const)("handles a fresh rule denial with revocation text when the invocation is %s", async (state) => {
    const controller = new AbortController();
    const f = fixture({ abortSignal: controller.signal, afterAnswer: () => {
      if (state === "interrupted") controller.abort();
    } });
    const grant = vi.spyOn(f.grants, "grant");
    const save = vi.spyOn(f.gate, "commitStagedAllowSaves");
    const pending = f.callback(DESTINATION, { attributionKey: TOKEN, identity: "listener", phase: "resolved",
      addresses: ["93.184.216.34"], resolution: "pinned" });
    const request = await f.card(1);
    const pattern = "Network(downloads.example.com:443)";
    const check = f.manager.checkLoadedNetworkPermission.bind(f.manager);
    const recheck = vi.spyOn(f.manager, "checkLoadedNetworkPermission").mockImplementationOnce((...args) => {
      f.manager.setRules([{ pattern, action: "deny" }]);
      const checked = check(...args);
      return { ...checked, permission: { ...checked.permission, reason: EGRESS_DENY_REASONS.controllerRevoked } };
    });
    expect(f.answer(request, true, "session")?.choice).toBe("allow-once");
    const reason = state === "live" ? `${EGRESS_DENY_REASONS.denyRule} ${pattern}` : EGRESS_DENY_REASONS.unattributed;
    await expect(pending).resolves.toEqual({ allow: false, reason, ...(state === "interrupted" ? { unattributed: true } : {}) });
    expect(f.audit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      decision: "deny", reason, basis: state === "live" ? "rule" : "policy", scope: null,
    }));
    expect(recheck).toHaveBeenCalledOnce();
    expect(grant).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });

  it.each(["desk first", "revocation first", "revocation before delivery"] as const)("keeps the correct egress refusal with %s", async order => {
    let current = true;
    const remoteControllerAuthority = bindRemoteControllerToSession({
      kind: "tailnet-controller",
      actorId: "tailnet:controller-digest",
      pairedShare: { pairingId: "pairing", pairingEpoch: 1, shareId: "share", shareEpoch: 1, scope: "scope" },
      pairedShareGuard: { isCurrent: () => current, refreshCurrent: async () => current },
    }, "session-1");
    const f = fixture({ remoteControllerAuthority, afterAnswer: () => { current = false; } });
    if (order === "revocation before delivery") {
      const requestAndWait = f.gate.requestAndWait.bind(f.gate);
      vi.spyOn(f.gate, "requestAndWait").mockImplementationOnce(request => {
        current = false;
        return requestAndWait(request);
      });
    }
    const pending = f.callback(DESTINATION, { attributionKey: TOKEN, identity: "listener", phase: "resolved",
      addresses: ["93.184.216.34"], resolution: "pinned" });
    if (order !== "revocation before delivery") {
      const request = await f.card(1);
      if (order === "revocation first") current = false;
      const decision = await f.gate.resolveWithFreshIdentity(request.id, {
        requestId: request.id, nonce: request.nonce, hmac: request.hmac, choice: "deny-once",
      }, { surface: testSurface(f.wc), frame: "main" });
      expect(decision?.choice).toBe("deny-once");
      expect(isHostApprovalRejectedDecision(decision)).toBe(order === "revocation first");
    }
    const reason = order === "desk first" ? "denied by the user" : "remote-controller-revoked";
    expect(await pending).toEqual({ allow: false, reason });
    if (order === "revocation before delivery") expect(sentApprovalCards(f.wc)).toHaveLength(0);
    expect(f.audit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      decision: "deny", reason, basis: order === "desk first" ? "prompt" : "policy",
    }));
  });

  it("a remembered destination cannot bypass an inherited floor in allow mode", async () => {
    const f = fixture({ forced: true, mode: "allow" });
    await remember(f);
    const review = vi.spyOn(f.manager, "dispatchReviewer");
    const pending = f.connection();
    const request = await f.card(1);
    expect(request).toMatchObject({ kind: "egress-host", humanOnlyFloor: true });
    expect(request.egressHost?.scopes).toEqual(["once"]);
    const view = render(createElement(ToolApprovalContent, {
      request, open: true, conversationLabel: "Conversation", onDecide: vi.fn(),
    }));
    try {
      const card = view.getByTestId("egress-approval-card");
      expect(card).toHaveTextContent(t("approvalHelp.personOnly"));
      expect(card).not.toHaveTextContent(t("egressApprovalCard.body", { tool: "Bash" }));
    } finally {
      view.unmount();
      f.answer(request, false);
      await expect(pending).resolves.toMatchObject({ allow: false });
    }
    expect(review).not.toHaveBeenCalled();
    expect(f.onNoApprover).not.toHaveBeenCalled();
  });

  it("a network allow rule cannot bypass an inherited headless floor", async () => {
    const f = fixture({ forced: true, headless: true, mode: "allow" });
    f.manager.setRules([{ pattern: "Network(downloads.example.com:443)", action: "allow" }]);
    await expect(f.connection()).resolves.toEqual({ allow: false, reason: "Nobody can approve this request; do not retry." });
    expect(sentApprovalCards(f.wc)).toEqual([]);
    expect(f.onNoApprover).toHaveBeenCalledOnce();
  });

  it("forced consent continues the same connection once and never creates a standing grant", async () => {
    const f = fixture({ forced: true, mode: "allow" });
    const first = f.connection();
    f.answer(await f.card(1), true);
    await expect(first).resolves.toBe(true);
    expect(f.evaluate).toHaveBeenCalledTimes(2);
    expect(await f.grants.matchingScope(f.subject, { ...DESTINATION, network: "public" }, ["once", "session", "always"])).toBeUndefined();
    const second = f.connection();
    f.answer(await f.card(2), false);
    await expect(second).resolves.toMatchObject({ allow: false });
    expect(sentApprovalCards(f.wc)).toHaveLength(2);
  });

  it("ordinary remembered consent is evaluated before headless human fallback", async () => {
    const f = fixture({ headless: true });
    await remember(f);
    await expect(f.connection()).resolves.toBe(true);
    expect(f.evaluate).toHaveBeenCalledTimes(2);
    expect(f.onNoApprover).not.toHaveBeenCalled();
    expect(sentApprovalCards(f.wc)).toEqual([]);
  });

  it.each(["deny", "ask"] as const)("a network %s rule outranks a remembered grant", async (action) => {
    const f = fixture({ headless: true });
    await remember(f);
    f.manager.setRules([{ pattern: "Network(downloads.example.com:443)", action }]);
    await expect(f.connection()).resolves.toMatchObject({ allow: false });
    expect(f.onNoApprover).toHaveBeenCalledTimes(action === "ask" ? 1 : 0);
    expect(sentApprovalCards(f.wc)).toEqual([]);
  });

  it("allow mode still evaluates every actual connection phase", async () => {
    const f = fixture({ headless: true, mode: "allow" });
    await expect(f.connection()).resolves.toBe(true);
    await expect(f.connection()).resolves.toBe(true);
    expect(f.evaluate).toHaveBeenCalledTimes(4);
    expect(await f.grants.matchingScope(f.subject, { ...DESTINATION, network: "public" }, ["once", "session", "always"])).toBeUndefined();
  });

  it("automatic review does not mint a destination grant for later connections", async () => {
    const f = fixture({ headless: true, mode: "auto" });
    const review = vi.spyOn(f.manager, "dispatchReviewer").mockResolvedValue({ verdict: { level: "low", reason: "Reviewed connection." }, outcome: "host-determined", cacheReason: "miss-not-found", judge: { judged: false, skip: "judge-off" } } satisfies ReviewerDispatchResult);
    await expect(f.connection()).resolves.toBe(true);
    await expect(f.connection()).resolves.toBe(true);
    expect(review).toHaveBeenCalledTimes(2);
    expect(await f.grants.matchingScope(f.subject, { ...DESTINATION, network: "public" }, ["once", "session", "always"])).toBeUndefined();
    expect(f.onNoApprover).not.toHaveBeenCalled();
  });

  it("a resolved private destination changes the automatic review identity", async () => {
    const f = fixture({ headless: true, mode: "auto" });
    const review = vi.spyOn(f.manager, "dispatchReviewer").mockResolvedValue({ verdict: { level: "low", reason: "Reviewed connection." }, outcome: "host-determined", cacheReason: "miss-not-found", judge: { judged: false, skip: "judge-off" } } satisfies ReviewerDispatchResult);
    const who = { attributionKey: TOKEN, identity: "listener" as const };
    await expect(f.callback(DESTINATION, { ...who, phase: "name" })).resolves.toBe(true);
    await expect(f.callback(DESTINATION, { ...who, phase: "resolved", addresses: ["10.0.0.8"], resolution: "pinned" })).resolves.toBe(true);
    expect(review.mock.calls.map(([, input]) => input.finalInput.network)).toEqual(["public", "local"]);
  });
});

describe("network ask availability follows the permission matrix", () => {
  it("allow mode does not require an enabled human card", async () => {
    const f = fixture({ mode: "allow", askEnabled: false });
    await expect(f.connection()).resolves.toBe(true);
    expect(sentApprovalCards(f.wc)).toEqual([]);
    expect(f.onNoApprover).not.toHaveBeenCalled();
  });

  it.each(["low", "medium", "high"] as const)("auto %s reviews before a disabled human-card fallback", async (level) => {
    const f = fixture({ mode: "auto", askEnabled: false });
    const review = vi.spyOn(f.manager, "dispatchReviewer").mockResolvedValue({ verdict: { level, reason: "Reviewed connection." }, outcome: "host-determined", cacheReason: "miss-not-found", judge: { judged: false, skip: "judge-off" } } satisfies ReviewerDispatchResult);
    const result = await f.connection();
    expect(result).toEqual(level === "high" ? { allow: false, reason: "Nobody can approve this request; do not retry." } : true);
    expect(review).toHaveBeenCalledOnce();
    expect(review.mock.calls[0][3]?.lane).toBe("headless");
    expect(sentApprovalCards(f.wc)).toEqual([]);
    expect(f.onNoApprover).toHaveBeenCalledTimes(level === "high" ? 1 : 0);
  });

  it.each(["strict"] as const)("%s denies without retry when a required card is disabled", async (mode) => {
    const f = fixture({ mode, askEnabled: false });
    await expect(f.connection()).resolves.toEqual({ allow: false, reason: "Nobody can approve this request; do not retry." });
    expect(sentApprovalCards(f.wc)).toEqual([]);
    expect(f.onNoApprover).toHaveBeenCalledOnce();
  });

  it.each(["allow", "auto"] as const)("a %s floor never reviews or reuses a grant when cards are disabled", async (mode) => {
    const f = fixture({ mode, forced: true, askEnabled: false });
    await remember(f);
    const review = vi.spyOn(f.manager, "dispatchReviewer");
    await expect(f.connection()).resolves.toEqual({ allow: false, reason: "Nobody can approve this request; do not retry." });
    expect(review).not.toHaveBeenCalled();
    expect(f.onNoApprover).toHaveBeenCalledOnce();
  });
});
