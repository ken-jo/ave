import { testSurface } from "../../__tests__/support/approval-surface.js";
import { readFileSync } from "node:fs";
import { attachApprovalSurface } from "../../main/approval-surfaces.js";
import { runWithAgentObservationTurn } from "../../tools/agent-observation-context.js";
import { approvalSurfaceRegistry, updateApprovalSurface } from "../approval-surface-registry.js";
import { collectPermissionEvents } from "../../__tests__/support/permission-events.js";
import { bindRemoteControllerToSession, type RemoteControllerAuthority } from "../../shared/chat-origin.js";
import "../../__tests__/support/trusted-powershell.js";
import { describe, it, expect, vi, beforeEach, afterEach, onTestFinished } from "vitest";
import { applyUnansweredCardCloseMinutes, DEFAULT_UNANSWERED_CARD_CLOSE_MINUTES } from "../../shared/unanswered-card-close.js";
import { settledProbe } from "../../__tests__/test-helpers.js";
import { commandQuestionWaitMs } from "../../shared/tool-timeout-policy.js";
import { openCommandClock } from "../../tools/executor-ceiling.js";
import {
  admitApprovalAnswer,
  ApprovalFreshIdentityRequiredError,
  ApprovalGate,
  approvalAnswererAuditToken,
  consumeHostApprovedOneShotExecutionBinding,
  approvalReasonFields,
  approvalTargetAbsence,
  IPC_APPROVAL_SETTLED,
  isHostApprovalCancelledDecision,
  isHostApprovalRejectedDecision,
  isHostApprovalTimeoutDecision,
  remoteControllerOriginAuditToken,
  signApprovalRequest,
  UNATTRIBUTED_APPROVAL_SESSION_ID,
} from "../approval-gate.js";
import type {
  ApprovalAnswerer,
  ApprovalDecision,
  ApprovalRequest,
  ApprovalRequestInput,
  ApprovalSignatureFields,
} from "../approval-gate.js";
import { createShellApprovalDirectory, type HostShellExecutionPermitBinding } from "../host-shell-execution-permit.js";
import { captureShellWorkingDirectoryIdentity } from "../shell-working-directory-identity.js";
import {
  buildHostShellExecutionPlan,
  getHostShellExecutionPlanAuditProjection,
} from "../host-shell-execution-plan.js";
import {
  __resetActiveSandboxCapabilityForTest,
  resolveReviewerSandboxCapability,
  setActiveSandboxCapability,
} from "../sandbox-capability.js";
import {

  makePlatformBridgeAuthority,
  makeTestPolicy,

} from "./test-helpers.js";
import { remoteConnectionFixture } from "../../__tests__/support/remote-connection.js";
import { sentApprovalCards } from "../../__tests__/test-helpers.js";
import { setLocale, t } from "../../i18n/runtime.js";
import { loadLocaleMessages } from "../../i18n/messages/index.js";
import { SANDBOX_UNAVAILABLE_REASON } from "../decision-pipeline.js";
import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";

withSourceHostResources();

// Mock WebContents

function makeMockWebContents(
  opts: { isDestroyed?: boolean; sendThrows?: boolean } = {},
) {
  return {
    send: vi.fn(() => {
      if (opts.sendThrows) throw new Error("webContents destroyed (race)");
    }),
    isDestroyed: vi.fn(() => opts.isDestroyed ?? false),
  };
}

// requestAndWait accepts the unsealed input; the gate owns `requireExplicit`.
let permissionEvents: ReturnType<typeof collectPermissionEvents>;
beforeEach(() => { permissionEvents = collectPermissionEvents(); });
afterEach(() => permissionEvents.restore());

function eventFor(event: string, requestId: string) {
  return permissionEvents.events.find((entry) => entry.event === event && entry.requestId === requestId);
}

type RequestInput = ApprovalRequestInput;

function makeRequest(overrides?: Partial<RequestInput>): RequestInput {
  return {
    id: "req-1",
    category: "tool",
    toolName: "agent_spawn",
    args: { title: "test", instructions: "hello" },
    reason: "상태 변경 도구 (trust: high, category: write)",
    source: "builtin",
    createdAt: Date.now(),
    ...overrides,
  };
}

// helper — pull the most recent (nonce, hmac) issued by the gate from the mock webContents.send call log, so tests can echo them back unchanged in the ApprovalDecision.
function lastSentNonceHmac(wc: ReturnType<typeof makeMockWebContents>): {
  nonce: string;
  hmac: string;
} {
  const cards = sentApprovalCards<ApprovalRequest>(wc);
  const last = cards[cards.length - 1]!;
  return { nonce: last.nonce as string, hmac: last.hmac as string };
}

// The request ids the gate announced as no longer answerable, in order.
function announcedSettledIds(
  wc: ReturnType<typeof makeMockWebContents>,
): string[] {
  return wc.send.mock.calls
    .map((call) => call as unknown as [string, { requestId: string }])
    .filter(([channel]) => channel === IPC_APPROVAL_SETTLED)
    .map(([, payload]) => payload.requestId);
}


function makeAuditingGate(): {
  wc: ReturnType<typeof makeMockWebContents>;
  gate: ApprovalGate;
} {
  const wc = makeMockWebContents();

  const gate = new ApprovalGate(
    testSurface(wc),
    undefined,
    1_000,
  );
  return { wc, gate };
}

describe("ApprovalGate", () => {
  // The new-file fact never opens a share or device namespace before the person answers.
  it.each(["\\\\server\\share\\new.txt", "//server/share/new.txt", "\\\\?\\UNC\\server\\share\\new.txt"])(
    "reports no new-file fact for the Windows share or device spelling %s", (filePath) => {
      expect(approvalTargetAbsence("write_file", "builtin", { filePath }, "C:\\work", "win32")).toEqual({});
    });

  // A host-terminal card that ran after external content words that itself; it does not repeat it as an other-principal reason.
  it("leaves the other-principal code off a card that carries its own external-content note", () => {
    expect(approvalReasonFields({ reasonCode: "other-principal" }, { fileTarget: false, externalContentNote: true })).toEqual({});
    expect(approvalReasonFields({ reasonCode: "other-principal" }, { fileTarget: false })).toEqual({ reasonCode: "other-principal" });
  });

  // A secret-read fact on a file card stays when the other-principal floor is the stage that asked.
  it("keeps a file card's secret pattern under the other-principal floor", () => {
    expect(approvalReasonFields(
      { reasonCode: "other-principal", pipelineRequest: { pathFacts: { secretPattern: "**/.env" } } },
      { fileTarget: true },
    )).toEqual({ reasonCode: "other-principal", reasonDetail: { secretPattern: "**/.env" } });
    expect(approvalReasonFields({ reasonCode: "other-principal" }, { fileTarget: false })).toEqual({ reasonCode: "other-principal" });
  });

  // The other-principal floor's host reason is an English audit literal; the card is sent its code so it can word it, on any card kind.
  it.each(["bash", "write_file"])("sends the other-principal reason code to the renderer on a %s card", async (toolName) => {
    const wc = makeMockWebContents();
    const gate = new ApprovalGate(testSurface(wc), undefined, 1_000);
    void gate.requestAndWait(makeRequest({
      id: `other-principal-${toolName}`, toolName, reasonCode: "other-principal", forceExplicit: true,
      reason: "another principal's request requires local allow-once approval",
    })).catch(() => undefined);
    const card = sentApprovalCards<ApprovalRequest>(wc).at(-1);
    expect(card?.reasonCode).toBe("other-principal");
  });

  // An extension's one-off operation and its host-mediated effect carry a code for their card alone: display data, read by no decision.
  it.each(["plugin-operation", "plugin-effect"])("sends the %s reason code to the renderer", async (reasonCode) => {
    const wc = makeMockWebContents();
    const gate = new ApprovalGate(testSurface(wc), undefined, 1_000);
    void gate.requestAndWait(makeRequest({
      id: `host-card-${reasonCode}`, toolName: "write_file", reasonCode, forceExplicit: true, source: "plugin", sourcePluginId: "acme", approvalScope: "operation:export",
      reason: "Plugin 'acme' requests one execution of 'export'",
    })).catch(() => undefined);
    const card = sentApprovalCards<ApprovalRequest>(wc).at(-1);
    expect(card?.reasonCode).toBe(reasonCode);
    // The names the card's sentence is built from reach it too.
    expect(card?.sourcePluginId).toBe("acme");
    expect(card?.approvalScope).toBe("operation:export");
    // The English text stays in the request for the audit rows.
    expect(card?.reason).toBe("Plugin 'acme' requests one execution of 'export'");
  });

  // A code nobody words is not sent: the card then shows the reason the request carries.
  it("does not send a reason code the card does not word", async () => {
    const wc = makeMockWebContents();
    const gate = new ApprovalGate(testSurface(wc), undefined, 1_000);
    void gate.requestAndWait(makeRequest({ id: "unworded-code", toolName: "write_file", reasonCode: "not-a-worded-code", forceExplicit: true, reason: "A hook asks for this." })).catch(() => undefined);
    const card = sentApprovalCards<ApprovalRequest>(wc).at(-1);
    expect(card?.reasonCode).toBeUndefined();
    expect(card?.reason).toBe("A hook asks for this.");
  });

  // A specific no-sandbox cause is already a localized sentence the card shows; only the generic English fallback is worded.
  it.each([
    ["shellExecution.denyUnenforceableAsk", false], ["shellExecution.denyPathUnenforceableAsk", false], ["shellExecution.gitBashHostApproval", false], [undefined, true],
  ] as const)("words the sandbox-unavailable floor with cause %s only when it is the generic fallback", (key, worded) => {
    const reason = key === undefined ? SANDBOX_UNAVAILABLE_REASON : t(key);
    expect(reason).not.toBe(key);
    const fields = approvalReasonFields({ reasonCode: "sandbox-unavailable", pipelineRequest: { floor: { code: "sandbox-unavailable", reason } } }, { fileTarget: false });
    expect(fields).toEqual(worded ? { reasonCode: "sandbox-unavailable" } : {});
  });

  // The sandbox floor asks in place of the one it hides; the card still gets the hidden one and a secret read.
  it("sends what the sandbox floor hides on a shell card", () => {
    const pipelineRequest = {
      floor: { code: "sandbox-unavailable" as const, reason: t("shellExecution.gitBashHostApproval") },
      competingFloor: { code: "protected-path" as const, reason: "The target is not known." }, secretRead: true,
    };
    const result = { reasonCode: "sandbox-unavailable", pipelineRequest };
    expect(approvalReasonFields(result, { fileTarget: false, shell: true })).toEqual({ shellReasons: [{ code: "uncertain-target" }, { code: "secret-read" }] });
    expect(approvalReasonFields(result, { fileTarget: false })).toEqual({});
  });

  // Every code the decision pipeline can put on an ordinary card reaches the renderer, which words it; a user-owned surface's codes go to that card.
  const pipelineSource = readFileSync("src/permissions/decision-pipeline.ts", "utf8");
  const pipelineCardCodes = [...new Set([
    ...[...(/PERMISSION_FLOOR_CODES = \[([^\]]*)\]/u.exec(pipelineSource)?.[1] ?? "").matchAll(/"([a-z-]+)"/gu)].map((match) => match[1] ?? ""),
    ...[...pipelineSource.matchAll(/(?:askHuman|applyMode)\(request, "([a-z-]+)"/gu)].map((match) => match[1] ?? ""),
    ...[...pipelineSource.matchAll(/outcome: "ask", reasonCode: "([a-z-]+)"/gu)].map((match) => match[1] ?? ""),
  ])].filter((code) => !code.startsWith("user-owned-surface-"));
  it.each(pipelineCardCodes.filter((code) => code !== "file-write"))(
    "sends the %s reason code to the renderer on a shell card", (reasonCode) => {
      const fields = approvalReasonFields({ reasonCode }, { fileTarget: false, shell: true });
      expect(fields).toEqual({ reasonCode });
      const wc = makeMockWebContents();
      const gate = new ApprovalGate(testSurface(wc), undefined, 1_000);
      void gate.requestAndWait(makeRequest({ id: `coded-${reasonCode}`, toolName: "bash", ...fields, reason: "Host reason sentence in English." })).catch(() => undefined);
      expect(sentApprovalCards<ApprovalRequest>(wc).at(-1)).toMatchObject(fields);
    });

  it.each(["ko", "en"] as const)("notifies an outside write with write wording in %s", async (locale) => {
    await loadLocaleMessages(locale);
    setLocale(locale);
    const fire = vi.fn();
    const gate = new ApprovalGate(testSurface(makeMockWebContents()), undefined, 1_000, { fire } as never);
    const pending = gate.requestAndWait(makeRequest({
      kind: "out-of-allowed-dir", toolName: "write_file", toolCategory: "write",
      outOfAllowedDir: { candidatePath: "/outside/result.txt", suggestedParent: "/outside", currentAllowed: ["/project"], adjacencyWarnings: [] },
    }));
    try {
      expect(fire).toHaveBeenCalledWith(expect.objectContaining({
        body: expect.stringMatching(locale === "ko" ? /허용 범위 밖의 .* 쓰기/ : /Write .* outside scope/),
      }));
    } finally {
      gate.disposeAll();
      await pending;
      setLocale("ko");
    }
  });
  it("announces the settlement to the window showing the toast, though the request went to another", async () => {
    const owner = makeMockWebContents();
    const toastWindow = makeMockWebContents();
    const gate = new ApprovalGate(testSurface(owner), undefined, 1_000, { fire: vi.fn(() => testSurface(toastWindow)) } as never);
    const pending = gate.requestAndWait(makeRequest({ id: "toast-elsewhere" }));
    await vi.waitFor(() => expect(sentApprovalCards(owner)).toHaveLength(1));
    expect(announcedSettledIds(toastWindow)).toEqual([]);
    gate.resolve("toast-elsewhere", { requestId: "toast-elsewhere", choice: "deny-once", ...lastSentNonceHmac(owner) });
    await pending;
    expect(announcedSettledIds(toastWindow)).toEqual(["toast-elsewhere"]);
  });
  it("announces the settlement to the toast's window when the turn ends before the request is parked", async () => {
    const toastWindow = makeMockWebContents();
    const controller = new AbortController();
    const fire = vi.fn(() => { controller.abort(new Error("turn stopped")); return testSurface(toastWindow); });
    const owner = makeMockWebContents();
    const gate = new ApprovalGate(testSurface(owner), undefined, 1_000, { fire } as never);
    await expect(gate.requestAndWait(makeRequest({ id: "toast-aborted", abortSignal: controller.signal }))).resolves.toMatchObject({ choice: "deny-once" });
    expect(sentApprovalCards(owner)).toEqual([]);
    expect(announcedSettledIds(toastWindow)).toEqual(["toast-aborted"]);
  });
  it("announces the settlement to the toast's window when sealing the request throws before it is parked", async () => {
    const toastWindow = makeMockWebContents();
    const args: Record<string, unknown> = { title: "test" };
    // The toast is up before the request is sealed; an argument the seal cannot serialize makes that step throw.
    const fire = vi.fn(() => { args["count"] = 1n; return testSurface(toastWindow); });
    const owner = makeMockWebContents();
    const gate = new ApprovalGate(testSurface(owner), undefined, 1_000, { fire } as never);
    await expect(gate.requestAndWait(makeRequest({ id: "toast-unsealed", args }))).rejects.toThrow();
    expect(fire).toHaveBeenCalledOnce();
    expect(sentApprovalCards(owner)).toEqual([]);
    expect(announcedSettledIds(toastWindow)).toEqual(["toast-unsealed"]);
  });
  it("announces the settlement to the toast's window when the request times out", async () => {
    const owner = makeMockWebContents();
    const toastWindow = makeMockWebContents();
    const gate = new ApprovalGate(testSurface(owner), undefined, 50, { fire: vi.fn(() => testSurface(toastWindow)) } as never);
    await expect(gate.requestAndWait(makeRequest({ id: "toast-timeout" }))).resolves.toMatchObject({ choice: "deny-once" });
    expect(announcedSettledIds(toastWindow)).toEqual(["toast-timeout"]);
  });
  it("announces the settlement once when the toast's window is the one the request went to", async () => {
    const owner = makeMockWebContents();
    const gate = new ApprovalGate(testSurface(owner), undefined, 1_000, { fire: vi.fn(() => testSurface(owner)) } as never);
    const pending = gate.requestAndWait(makeRequest({ id: "toast-here" }));
    await vi.waitFor(() => expect(sentApprovalCards(owner)).toHaveLength(1));
    gate.resolve("toast-here", { requestId: "toast-here", choice: "deny-once", ...lastSentNonceHmac(owner) });
    await pending;
    expect(announcedSettledIds(owner)).toEqual(["toast-here"]);
  });
  it("skips a toast window destroyed before the request settles", async () => {
    const owner = makeMockWebContents();
    const toastWindow = makeMockWebContents();
    const gate = new ApprovalGate(testSurface(owner), undefined, 1_000, { fire: vi.fn(() => testSurface(toastWindow)) } as never);
    const pending = gate.requestAndWait(makeRequest({ id: "toast-gone" }));
    await vi.waitFor(() => expect(sentApprovalCards(owner)).toHaveLength(1));
    toastWindow.isDestroyed.mockReturnValue(true);
    gate.resolve("toast-gone", { requestId: "toast-gone", choice: "deny-once", ...lastSentNonceHmac(owner) });
    await expect(pending).resolves.toMatchObject({ choice: "deny-once" });
    expect(announcedSettledIds(toastWindow)).toEqual([]);
  });
  it.each(["timeout", "shutdown", "abort"] as const)("settles %s even when the live owner lookup fails after parking", async (termination) => {
    vi.useFakeTimers();
    const wc = makeMockWebContents();
    let broken = false;
    const gate = new ApprovalGate(() => {
      if (broken) throw new Error("owner identity contract failed");
      return testSurface(wc);
    }, undefined, 1_000);
    const controller = new AbortController();
    const request = makeRequest({ sessionId: "owner-session", abortSignal: controller.signal });
    const pending = gate.requestAndWait(request);
    try {
      const integrity = lastSentNonceHmac(wc);
      broken = true;
      expect(() => gate.listPendingRendererRequests(testSurface(wc))).toThrow("owner identity contract failed");
      expect(() => gate.resolveFromDesktopRenderer(request.id, {
        requestId: request.id, choice: "allow-once", ...integrity,
      }, testSurface(wc))).toThrow("owner identity contract failed");
      expect(gate.pendingCount).toBe(1);
      if (termination === "timeout") await vi.advanceTimersByTimeAsync(1_000);
      else if (termination === "shutdown") gate.disposeAll();
      else controller.abort(new Error("turn stopped"));
      await expect(pending).resolves.toMatchObject({ choice: "deny-once" });
      expect(isHostApprovalCancelledDecision(await pending)).toBe(termination !== "timeout");
      expect(gate.pendingCount).toBe(0);
      expect(announcedSettledIds(wc)).toContain(request.id);
      expect(eventFor("approval_notification_owner_failed", request.id)).toBeDefined();
    } finally {
      gate.disposeAll();
      vi.useRealTimers();
    }
  });

  it("requestAndWait resolves when resolve() is called", async () => {
    const wc = makeMockWebContents();
    const gate = new ApprovalGate(testSurface(wc));
    const req = makeRequest();

    const promise = gate.requestAndWait(req);

    // gate enriches req with requireExplicit + mints nonce/hmac before sending
    expect(wc.send).toHaveBeenCalledWith(
      "ave:approval:request",
      expect.objectContaining({
        id: req.id,
        toolName: req.toolName,
        requireExplicit: true,
        nonce: expect.any(String),
        hmac: expect.any(String),
      }),
    );

    const { nonce, hmac } = lastSentNonceHmac(wc);
    const decision: ApprovalDecision = {
      requestId: req.id,
      choice: "allow-once",
      nonce,
      hmac,
    };
    gate.resolve(req.id, decision);

    const result = await promise;
    expect(result.choice).toBe("allow-once");
    expect(result.requestId).toBe("req-1");
  });

  it("moves a pending card to its current owner and dismisses each surface that displayed it", async () => {
    const windowA = makeMockWebContents();
    const windowB = makeMockWebContents();
    let owner = windowA;
    const gate = new ApprovalGate(() => testSurface(owner), undefined, undefined);
    const promise = gate.requestAndWait(makeRequest({ id: "req-two-windows", sessionId: "moving-conversation" }));
    expect(gate.listPendingRendererRequests(testSurface(windowB))).toEqual([]);
    owner = windowB;
    expect(gate.listPendingRendererRequests(testSurface(windowA))).toEqual([]);
    expect(gate.listPendingRendererRequests(testSurface(windowB)).map((req) => req.id)).toEqual(["req-two-windows"]);

    const { nonce, hmac } = lastSentNonceHmac(windowA);
    const decision = { requestId: "req-two-windows", choice: "allow-once" as const, nonce, hmac };
    expect(gate.resolveFromDesktopRenderer("req-two-windows", decision, testSurface(windowA))).toBeNull();
    expect(gate.pendingCount).toBe(1);
    expect(eventFor("approval_response_rejected", "req-two-windows")).toMatchObject({ reasonCode: "surface-owner-required" });
    expect(gate.resolveFromDesktopRenderer("req-two-windows", decision, testSurface(windowB))).toMatchObject({ choice: "allow-once" });
    await promise;
    expect(announcedSettledIds(windowA)).toEqual(["req-two-windows"]);
    expect(announcedSettledIds(windowB)).toEqual(["req-two-windows"]);
  });

  it("listPendingRendererRequests hands back the parked request exactly as it was sent, and nothing once it is answered", async () => {
    const wc = makeMockWebContents();
    const gate = new ApprovalGate(testSurface(wc));
    const promise = gate.requestAndWait(makeRequest({ id: "req-parked" }));

    const sent = (wc.send.mock.calls[0] as unknown as [string, ApprovalRequest])[1];
    expect(gate.listPendingRendererRequests(testSurface(wc))).toEqual([sent]);

    const { nonce, hmac } = lastSentNonceHmac(wc);
    gate.resolve("req-parked", { requestId: "req-parked", choice: "deny-once", nonce, hmac });
    await promise;
    expect(gate.listPendingRendererRequests(testSurface(wc))).toEqual([]);
  });

  it.each([
    { choice: "allow-once", forced: true },
    { choice: "allow-once", forced: false },
    { choice: "allow-session", forced: false },
    { choice: "allow-always", forced: false },
  ] as const)("issues one exact-action receipt for authenticated $choice with forced=$forced", async ({ choice, forced }) => {
    const wc = makeMockWebContents();
    const gate = new ApprovalGate(
      testSurface(wc),
      makeTestPolicy({ requireExplicitApproval: false }),
      undefined,
    );
    const plan = buildHostShellExecutionPlan({
      platform: "win32",
      requestedSandbox: true,
      activeCapability: {
        kind: "os-sandbox",
        confidence: "verified",
        platform: "win32",
        reason: "test-only reason that must not enter the audit log",
        confines: { filesystem: true, process: false, network: true },
      },
    });
    const binding: HostShellExecutionPermitBinding = Object.freeze({
      plan,
      planIdentity: plan.identity,
      toolName: "bash",
      toolUseId: "receipt-tool-use",
      command: "echo receipt",
      requestedCwd: undefined,
      executionCwd: process.cwd(),
      resolvedCwd: process.cwd(),
      cwdIdentity: captureShellWorkingDirectoryIdentity(process.cwd()),
      timeoutSeconds: 30,
      executionMode: "default",
      justification: undefined,
      runInBackground: false,
      allowedDirectories: Object.freeze(["c:/repo/extra"]),
    });
    const directory = createShellApprovalDirectory(binding);
    const req = makeRequest({
      id: "req-host-shell-receipt",
      toolName: "bash",
      toolCategory: "shell",
      args: {
        command: binding.command,
        cwd: binding.requestedCwd,
        timeoutSeconds: binding.timeoutSeconds,
      },
      ...(forced ? { allowedChoices: ["allow-once", "deny-once"] as const, forceExplicit: true as const } : {}),
      hostShellExecutionPermitBinding: binding,
      processCwd: { directory },
    });

    const promise = gate.requestAndWait(req);
    const sent = (wc.send.mock.calls[0] as unknown as [string, ApprovalRequest])[1];
    expect(sent).toMatchObject({
      executionPlan: getHostShellExecutionPlanAuditProjection(plan),
      requireExplicit: true,
    });
    expect(sent.allowedChoices).toEqual(forced ? ["allow-once", "deny-once"] : undefined);
    expect(sent.sandboxCapability).toBeUndefined();
    expect(JSON.stringify(sent.executionPlan)).not.toContain(binding.command);
    expect(JSON.stringify(sent.executionPlan)).not.toContain(binding.executionCwd);
    expect(sent).not.toHaveProperty("forceExplicit");
    expect(sent).not.toHaveProperty("hostShellExecutionPermitBinding");

    gate.resolve(req.id, {
      requestId: req.id,
      choice,
      nonce: sent.nonce,
      hmac: sent.hmac,
    });
    const decision = await promise.finally(() => directory.dispose());
    const auditText = JSON.stringify(permissionEvents.events);
    expect(eventFor("approval_decided", req.id)).toMatchObject({ choice });
    expect(auditText).not.toContain(binding.command);

    expect(auditText).not.toContain(binding.executionCwd);
    expect(auditText).not.toContain(binding.resolvedCwd);
    expect(auditText).not.toContain("test-only reason that must not enter the audit log");
    expect(consumeHostApprovedOneShotExecutionBinding({ ...decision }, binding)).toBe(false);
    expect(consumeHostApprovedOneShotExecutionBinding(decision, binding)).toBe(true);
    expect(consumeHostApprovedOneShotExecutionBinding(decision, binding)).toBe(false);

    const wrongActionRequest = { ...req, id: "req-wrong-action" };
    const wrongActionPending = gate.requestAndWait(wrongActionRequest);
    const wrongActionCard = sentApprovalCards<ApprovalRequest>(wc).at(-1)!;
    gate.resolve(wrongActionRequest.id, { requestId: wrongActionRequest.id, choice, nonce: wrongActionCard.nonce, hmac: wrongActionCard.hmac });
    const wrongActionDecision = await wrongActionPending;
    expect(consumeHostApprovedOneShotExecutionBinding(wrongActionDecision, { ...binding, command: "echo different action" })).toBe(false);
    expect(consumeHostApprovedOneShotExecutionBinding(wrongActionDecision, binding)).toBe(false);
  });

  it("fails closed before renderer IPC when a Plan-B binding differs from the displayed shell request", async () => {
    const plan = buildHostShellExecutionPlan({
      platform: "win32",
      requestedSandbox: true,
      activeCapability: {
        kind: "os-sandbox",
        confidence: "verified",
        platform: "win32",
        reason: "test-only",
        confines: { filesystem: true, process: false, network: true },
      },
    });
    const binding: HostShellExecutionPermitBinding = Object.freeze({
      plan,
      planIdentity: plan.identity,
      toolName: "bash",
      toolUseId: "mismatch-tool-use",
      command: "echo host-only-command",
      requestedCwd: "subdir",
      executionCwd: "C:/repo",
      resolvedCwd: "C:/repo/subdir",
      timeoutSeconds: 30,
      executionMode: "default",
      justification: undefined,
      runInBackground: false,
      allowedDirectories: Object.freeze(["c:/repo/extra"]),
    });
    const cases = [
      {
        label: "tool",
        toolName: "powershell",
        args: { command: binding.command, cwd: binding.requestedCwd, timeoutSeconds: binding.timeoutSeconds },
      },
      {
        label: "command",
        toolName: binding.toolName,
        args: { command: "echo renderer-command", cwd: binding.requestedCwd, timeoutSeconds: binding.timeoutSeconds },
      },
      {
        label: "cwd",
        toolName: binding.toolName,
        args: { command: binding.command, cwd: "other", timeoutSeconds: binding.timeoutSeconds },
      },
      {
        label: "timeout",
        toolName: binding.toolName,
        args: { command: binding.command, cwd: binding.requestedCwd, timeoutSeconds: 31 },
      },
    ];

    for (const mismatch of cases) {
      const wc = makeMockWebContents();
      const gate = new ApprovalGate(testSurface(wc), undefined, undefined);
      const result = await gate.requestAndWait(makeRequest({
        id: `req-host-shell-mismatch-${mismatch.label}`,
        toolName: mismatch.toolName,
        toolCategory: "shell",
        args: mismatch.args,
        allowedChoices: ["allow-once", "deny-once"],
        forceExplicit: true,
        hostShellExecutionPermitBinding: binding,
      }));

      expect(result).toMatchObject({ choice: "deny-once" });
      expect(isHostApprovalRejectedDecision(result)).toBe(true);
      expect(wc.send).not.toHaveBeenCalled();
      expect(gate.pendingCount).toBe(0);
      expect(consumeHostApprovedOneShotExecutionBinding(result, binding)).toBe(false);
      const auditText = JSON.stringify(permissionEvents.events);
      expect(eventFor("approval_host_shell_binding_mismatch", `req-host-shell-mismatch-${mismatch.label}`)).toBeDefined();
      expect(auditText).not.toContain(binding.command);
      expect(auditText).not.toContain(binding.executionCwd);
    }
  });

  it("rejects a structural executionPlan projection before it reaches the renderer or audit", async () => {
    const plan = buildHostShellExecutionPlan({
      platform: "win32",
      requestedSandbox: true,
      activeCapability: {
        kind: "os-sandbox",
        confidence: "verified",
        platform: "win32",
        reason: "test-only",
        confines: { filesystem: true, process: false, network: true },
      },
    });
    const leakedMarker = "must-not-cross-execution-plan-boundary";
    const wc = makeMockWebContents();
    const gate = new ApprovalGate(testSurface(wc), undefined, undefined);

    const result = await gate.requestAndWait(makeRequest({
      id: "req-structural-execution-plan",
      executionPlan: {
        ...getHostShellExecutionPlanAuditProjection(plan),
        leakedMarker,
      } as never,
    }));

    expect(result).toMatchObject({ choice: "deny-once" });
    expect(isHostApprovalRejectedDecision(result)).toBe(true);
    expect(wc.send).not.toHaveBeenCalled();
    expect(gate.pendingCount).toBe(0);
    const auditText = JSON.stringify(permissionEvents.events);
    expect(eventFor("approval_execution_plan_invalid", "req-structural-execution-plan")).toBeDefined();
    expect(auditText).not.toContain(leakedMarker);
  });

  it("requires a supplied executionPlan to be the exact projection of the hidden Plan-B binding", async () => {
    const plan = buildHostShellExecutionPlan({
      platform: "win32",
      requestedSandbox: true,
      activeCapability: {
        kind: "os-sandbox",
        confidence: "verified",
        platform: "win32",
        reason: "test-only",
        confines: { filesystem: true, process: false, network: true },
      },
    });
    const binding: HostShellExecutionPermitBinding = Object.freeze({
      plan,
      planIdentity: plan.identity,
      toolName: "bash",
      toolUseId: "plan-mismatch-tool-use",
      command: "echo host-only-command",
      requestedCwd: "subdir",
      executionCwd: "C:/repo",
      resolvedCwd: "C:/repo/subdir",
      timeoutSeconds: 30,
      executionMode: "default",
      justification: undefined,
      runInBackground: false,
      allowedDirectories: Object.freeze(["c:/repo/extra"]),
    });
    const otherPlan = buildHostShellExecutionPlan({
      platform: "win32",
      requestedSandbox: false,
      activeCapability: {
        kind: "none",
        confidence: "verified",
        platform: "win32",
        reason: "inactive",
        confines: { filesystem: false, process: false, network: false },
      },
    });
    const wc = makeMockWebContents();
    const gate = new ApprovalGate(testSurface(wc), undefined, undefined);

    const result = await gate.requestAndWait(makeRequest({
      id: "req-binding-execution-plan-mismatch",
      toolName: binding.toolName,
      toolCategory: "shell",
      args: {
        command: binding.command,
        cwd: binding.requestedCwd,
        timeoutSeconds: binding.timeoutSeconds,
      },
      allowedChoices: ["allow-once", "deny-once"],
      forceExplicit: true,
      executionPlan: getHostShellExecutionPlanAuditProjection(otherPlan),
      hostShellExecutionPermitBinding: binding,
    }));

    expect(result).toMatchObject({ choice: "deny-once" });
    expect(isHostApprovalRejectedDecision(result)).toBe(true);
    expect(wc.send).not.toHaveBeenCalled();
    expect(gate.pendingCount).toBe(0);
    expect(consumeHostApprovedOneShotExecutionBinding(result, binding)).toBe(false);
    const auditText = JSON.stringify(permissionEvents.events);
    expect(eventFor("approval_execution_plan_mismatch", "req-binding-execution-plan-mismatch")).toBeDefined();
    expect(auditText).not.toContain(binding.command);
    expect(auditText).not.toContain(binding.executionCwd);
  });

  it("shows the agent-action issuer and logs its decision", async () => {
    const wc = makeMockWebContents();
    const gate = new ApprovalGate(
      testSurface(wc),
      undefined,
      1_000,
    );
    const req = makeRequest({
      id: "req-agent-action-1",
      category: "agent-action",
      kind: "agent-action",
      toolCategory: "meta",
      source: "plugin",
      sourcePluginId: "sample-plugin",
      approvalScope: "agent_external_api_call",
      trustOrigin: "plugin-emitted",
    });

    const promise = gate.requestAndWait(req);
    const { nonce, hmac } = lastSentNonceHmac(wc);
    gate.resolve(req.id, {
      requestId: req.id,
      choice: "allow-once",
      nonce,
      hmac,
    });
    await expect(promise).resolves.toMatchObject({ choice: "allow-once" });

    expect((wc.send.mock.calls[0] as unknown as [string, ApprovalRequest])[1]).toMatchObject({ sourcePluginId: "sample-plugin", approvalScope: "agent_external_api_call" });
    expect(eventFor("approval_requested", req.id)).toBeDefined();
    expect(eventFor("approval_decided", req.id)).toMatchObject({ choice: "allow-once" });
  });

  it("denies a timed-out agent action and logs the timeout", async () => {
    vi.useFakeTimers();
    try {
      const wc = makeMockWebContents();
      const gate = new ApprovalGate(
        testSurface(wc),
        undefined,
        1_000,
      );
      const req = makeRequest({
        id: "req-agent-timeout",
        category: "agent-action",
        kind: "agent-action",
        toolCategory: "meta",
        source: "plugin",
        sourcePluginId: "sample-plugin",
        approvalScope: "agent_external_api_call",
      });

      const promise = gate.requestAndWait(req);
      vi.advanceTimersByTime(1_001);
      await expect(promise).resolves.toMatchObject({ choice: "deny-once" });

      expect(eventFor("approval_timeout", req.id)).toBeDefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("denies an agent action with an inexact nonce and logs the mismatch", async () => {
    const wc = makeMockWebContents();
    const gate = new ApprovalGate(
      testSurface(wc),
      undefined,
      1_000,
    );
    const req = makeRequest({
      id: "req-agent-nonce-mismatch",
      category: "agent-action",
      kind: "agent-action",
      toolCategory: "meta",
      source: "plugin",
      sourcePluginId: "sample-plugin",
      approvalScope: "agent_external_api_call",
    });

    const promise = gate.requestAndWait(req);
    const { hmac } = lastSentNonceHmac(wc);
    gate.resolve(req.id, {
      requestId: req.id,
      choice: "allow-once",
      nonce: "00000000000000000000000000000000",
      hmac,
    });
    await expect(promise).resolves.toMatchObject({ choice: "deny-once" });

    expect(eventFor("approval_nonce_mismatch", req.id)).toBeDefined();
  });

  it("timeout returns deny-once after timeoutMs", async () => {
    vi.useFakeTimers();
    const wc = makeMockWebContents();
    // initialPolicy is now the 2nd arg — pass undefined to use default, timeoutMs is 3rd
    const gate = new ApprovalGate(testSurface(wc), undefined, 1000); // 1s timeout
    const req = makeRequest({ id: "req-timeout" });

    const promise = gate.requestAndWait(req);

    // 타임아웃 경과
    vi.advanceTimersByTime(1001);

    const result = await promise;
    expect(result.choice).toBe("deny-once");
    expect(result.requestId).toBe("req-timeout");
    expect(isHostApprovalTimeoutDecision(result)).toBe(true);
    expect(isHostApprovalRejectedDecision(result)).toBe(false);

    vi.useRealTimers();
  });

  it("concurrent requests do not cross-contaminate", async () => {
    const wc = makeMockWebContents();
    const gate = new ApprovalGate(testSurface(wc));

    const req1 = makeRequest({ id: "req-a", toolName: "tool_a" });
    const req2 = makeRequest({ id: "req-b", toolName: "tool_b" });

    const p1 = gate.requestAndWait(req1);
    const p2 = gate.requestAndWait(req2);

    const callA = wc.send.mock.calls[0] as [string, ApprovalRequest];
    const callB = wc.send.mock.calls[1] as [string, ApprovalRequest];
    // req-b를 먼저 응답
    gate.resolve("req-b", {
      requestId: "req-b",
      choice: "deny-once",
      nonce: callB[1].nonce,
      hmac: callB[1].hmac,
    });
    // req-a를 나중에 응답
    gate.resolve("req-a", {
      requestId: "req-a",
      choice: "allow-always",
      nonce: callA[1].nonce,
      hmac: callA[1].hmac,
    });

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.choice).toBe("allow-always");
    expect(r2.choice).toBe("deny-once");
    expect(r1.requestId).toBe("req-a");
    expect(r2.requestId).toBe("req-b");
  });

  it.each(["fresh", "unavailable", "error", "timeout", "malformed"] as const)("keeps a normal approval card after reviewer outcome %s", async (reviewerOutcome) => {
    const wc = makeMockWebContents();
    const gate = new ApprovalGate(testSurface(wc));
    const req = makeRequest({ reviewerOutcome, reviewerVerdict: { level: "high", reason: "Needs a human decision" } });
    const pending = gate.requestAndWait(req);
    const sent = sentApprovalCards<ApprovalRequest>(wc)[0]!;
    expect(sent.allowedChoices).toBeUndefined();
    expect(sent.exactRecordAllowed).toBe(true);
    expect(sent).not.toHaveProperty("reviewerOutcome");
    gate.resolveFromDesktopRenderer(req.id, { requestId: req.id, choice: "allow-session", nonce: sent.nonce, hmac: sent.hmac }, testSurface(wc));
    await expect(pending).resolves.toMatchObject({ choice: "allow-session" });
  });

  // The card offers an exact Always deny only where the record handler would accept one (`one-shot-not-recordable` otherwise).
  it.each([
    [{}, true],
    [{ durableApprovalRecordAllowed: false as const }, false],
    [{ allowedChoices: ["allow-once", "deny-once"] as const }, false],
  ])("tells the card whether the exact-approval store records this request (%j)", async (restriction, recordable) => {
    const wc = makeMockWebContents();
    const gate = new ApprovalGate(testSurface(wc));
    const req = makeRequest({ toolName: "write_file", toolCategory: "write", args: { path: "/workspace/a.txt" }, ...restriction });
    const pending = gate.requestAndWait(req);
    const sent = sentApprovalCards<ApprovalRequest>(wc)[0]!;
    expect(sent.exactRecordAllowed).toBe(recordable);
    expect(gate.getRequestSnapshot(req.id)?.durableApprovalRecordAllowed).toBe(recordable);
    gate.resolveFromDesktopRenderer(req.id, { requestId: req.id, choice: "deny-once", nonce: sent.nonce, hmac: sent.hmac }, testSurface(wc));
    await pending;
  });

  it("reads whose conversation keeps the answer as it is stored, and tells the card nothing of it", async () => {
    const wc = makeMockWebContents();
    const gate = new ApprovalGate(testSurface(wc));
    let conversation: string | undefined = "conversation";
    const req = makeRequest({ sessionId: "helper", answerSessionId: () => conversation });
    const pending = gate.requestAndWait(req);
    const [sent] = sentApprovalCards<ApprovalRequest>(wc);
    expect(sent).not.toHaveProperty("answerSessionId");
    expect(gate.getRequestSnapshot(req.id)).toMatchObject({ sessionId: "helper", answerSessionId: "conversation" });
    conversation = undefined;
    expect(gate.getRequestSnapshot(req.id)?.answerSessionId).toBe("helper");
    gate.resolveFromDesktopRenderer(req.id, { requestId: req.id, choice: "deny-once", nonce: sent?.nonce, hmac: sent?.hmac }, testSurface(wc));
    await pending;
  });

  it("webContents.send is called with the correct channel and payload shape", async () => {
    const wc = makeMockWebContents();
    const gate = new ApprovalGate(testSurface(wc));
    const req = makeRequest({ id: "req-shape" });

    gate.requestAndWait(req);

    expect(wc.send).toHaveBeenCalledTimes(1);
    const [channel, payload] = wc.send.mock.calls[0] as [
      string,
      ApprovalRequest,
    ];
    expect(channel).toBe("ave:approval:request");
    expect(payload.id).toBe("req-shape");
    expect(payload.toolName).toBe("agent_spawn");
    expect(payload.category).toBe("tool");
    expect(payload.source).toBe("builtin");
    // default policy: requireExplicitApproval = true
    expect(payload.requireExplicit).toBe(true);

    gate.resolve(req.id, { requestId: req.id, choice: "deny-once" });
  });

  it("requireExplicit=false가 페이로드에 포함됨 (policy.requireExplicitApproval=false)", async () => {
    const wc = makeMockWebContents();
    const policy = makeTestPolicy({ requireExplicitApproval: false });
    const gate = new ApprovalGate(testSurface(wc), policy);
    const req = makeRequest({ id: "req-nonstrict" });

    gate.requestAndWait(req);

    const [, payload] = wc.send.mock.calls[0] as [string, ApprovalRequest];
    expect(payload.requireExplicit).toBe(false);

    gate.resolve(req.id, { requestId: req.id, choice: "deny-once" });
  });

  it("a policy object without requireExplicitApproval keeps approval explicit", async () => {
    const wc = makeMockWebContents();
    const { requireExplicitApproval: _dropped, ...withoutField } = makeTestPolicy({ requireExplicitApproval: false });
    const gate = new ApprovalGate(testSurface(wc), withoutField as never);
    const req = makeRequest({ id: "req-field-missing" });

    gate.requestAndWait(req);

    expect(sentApprovalCards<ApprovalRequest>(wc)[0]!.requireExplicit).toBe(true);

    gate.resolve(req.id, { requestId: req.id, choice: "deny-once" });
  });

  it("forceExplicit은 완화 정책에서도 명시적 승인을 유지한다", async () => {
    const wc = makeMockWebContents();
    const policy = makeTestPolicy({ requireExplicitApproval: false });
    const gate = new ApprovalGate(testSurface(wc), policy);
    const req = makeRequest({ id: "req-forced-explicit", forceExplicit: true });

    gate.requestAndWait(req);

    const [, payload] = wc.send.mock.calls[0] as [string, ApprovalRequest];
    expect(payload.requireExplicit).toBe(true);
    expect(payload).not.toHaveProperty("forceExplicit");

    gate.resolve(req.id, { requestId: req.id, choice: "deny-once" });
  });

  it("setPolicy 호출 후 다음 request에 새 requireExplicit 반영", async () => {
    const wc = makeMockWebContents();
    const strictPolicy = makeTestPolicy({ requireExplicitApproval: true });
    const gate = new ApprovalGate(testSurface(wc), strictPolicy);

    // 첫 번째 request — strict
    const req1 = makeRequest({ id: "req-before" });
    gate.requestAndWait(req1);
    expect(sentApprovalCards<ApprovalRequest>(wc)[0]!.requireExplicit).toBe(true);
    gate.resolve(req1.id, { requestId: req1.id, choice: "deny-once" });

    // policy 교체
    gate.setPolicy(makeTestPolicy({ requireExplicitApproval: false }));
    expect(gate.policy.requireExplicitApproval).toBe(false);

    // 두 번째 request — lenient
    const req2 = makeRequest({ id: "req-after" });
    gate.requestAndWait(req2);
    expect(sentApprovalCards<ApprovalRequest>(wc)[1]!.requireExplicit).toBe(false);
    gate.resolve(req2.id, { requestId: req2.id, choice: "allow-once" });
  });

  it("resolve with unknown requestId is a no-op", () => {
    const wc = makeMockWebContents();
    const gate = new ApprovalGate(testSurface(wc));
    // 등록되지 않은 ID에 resolve — throw 없이 무시
    expect(() =>
      gate.resolve("unknown-id", {
        requestId: "unknown-id",
        choice: "allow-once",
      }),
    ).not.toThrow();
  });

  it("pendingCount tracks pending requests correctly", async () => {
    const wc = makeMockWebContents();
    const gate = new ApprovalGate(testSurface(wc));

    expect(gate.pendingCount).toBe(0);

    const req1 = makeRequest({ id: "cnt-1" });
    const req2 = makeRequest({ id: "cnt-2" });
    const p1 = gate.requestAndWait(req1);
    const p2 = gate.requestAndWait(req2);

    expect(gate.pendingCount).toBe(2);

    gate.resolve("cnt-1", { requestId: "cnt-1", choice: "allow-once" });
    await p1;
    expect(gate.pendingCount).toBe(1);

    gate.resolve("cnt-2", { requestId: "cnt-2", choice: "deny-once" });
    await p2;
    expect(gate.pendingCount).toBe(0);
  });

  it("denies a mutation immediately when no desktop surface exists", async () => {
    const gate = new ApprovalGate(null);
    const observer = vi.fn();
    const dispose = gate.observePending({ onPending: observer, onSettled: observer });
    observer.mockClear();
    const result = await gate.requestAndWait(makeRequest({
      category: "agent-action", kind: "agent-action", toolCategory: "meta",
    }));
    expect(result.choice).toBe("deny-once");
    expect(isHostApprovalRejectedDecision(result)).toBe(true);
    expect(gate.pendingCount).toBe(0);
    expect(observer).not.toHaveBeenCalled();
    dispose();
  });

  it("attributes unattended denials and notifies without exposing an approval surface", async () => {
    const log = vi.fn();
    const onDenied = vi.fn(() => { throw new Error("stderr unavailable"); });
    const gate = new ApprovalGate(null, undefined, undefined, undefined, { onDenied });
    const onPending = vi.fn();
    const dispose = gate.observePending({ onPending, onSettled: vi.fn() });
    const request = makeRequest({ category: "agent-action", kind: "agent-action", toolCategory: "meta" });
    const decision = await gate.requestAndWait(request);
    expect(decision.choice).toBe("deny-once");
    expect(isHostApprovalRejectedDecision(decision)).toBe(true);
    expect(onDenied).toHaveBeenCalledWith(request.id, request.toolName);
    expect(eventFor("approval_surface_unavailable", request.id)).toMatchObject({ headless: true });
    expect(onPending).not.toHaveBeenCalled();
    expect(gate.pendingCount).toBe(0);
    dispose();
  });

  // F2: webContents lifecycle guards

  it("isDestroyed() true → deny-once immediately, no pending entry", async () => {
    const wc = makeMockWebContents({ isDestroyed: true });
    const gate = new ApprovalGate(
      testSurface(wc),
      undefined,
      1_000,
    );
    const req = makeRequest({
      id: "req-destroyed",
      category: "agent-action",
      kind: "agent-action",
      toolCategory: "meta",
      source: "plugin",
      sourcePluginId: "sample-plugin",
      approvalScope: "agent_external_api_call",
    });

    const result = await gate.requestAndWait(req);

    expect(result.choice).toBe("deny-once");
    expect(result.requestId).toBe("req-destroyed");
    // send should never be called when already destroyed
    expect(wc.send).not.toHaveBeenCalled();
    expect(gate.pendingCount).toBe(0);
    expect(eventFor("approval_surface_unavailable", req.id)).toBeDefined();
  });

  it("webContents.send throws → deny-once + pendingCount === 0", async () => {
    const wc = makeMockWebContents({ sendThrows: true });
    const gate = new ApprovalGate(testSurface(wc));
    const req = makeRequest({ id: "req-send-throw" });

    const result = await gate.requestAndWait(req);

    expect(result.choice).toBe("deny-once");
    expect(result.requestId).toBe("req-send-throw");
    expect(gate.pendingCount).toBe(0);
  });

  it.each([
    { target: { filePath: "/workspace/../outside/.git/config" } },
  ])("presents the pipeline-selected card without reclassifying %j", async (input) => {
    const wc = makeMockWebContents();
    const gate = new ApprovalGate(testSurface(wc));
    const req = makeRequest(input);
    const pending = gate.requestAndWait(req);
    const sent = sentApprovalCards<ApprovalRequest>(wc)[0]!;
    expect(gate.pendingCount).toBe(1);
    expect(sent.target).toEqual(input.target);
    gate.resolveFromDesktopRenderer(req.id, { requestId: req.id, choice: "deny-once", nonce: sent.nonce, hmac: sent.hmac }, testSurface(wc));
    await expect(pending).resolves.toMatchObject({ choice: "deny-once" });
  });

  it("waits without a timer for a command-line run's card by default, like every other card", async () => {
    vi.useFakeTimers();
    try {
      const wc = makeMockWebContents();
      const gate = new ApprovalGate(testSurface(wc));
      const req = makeRequest({ ownerUnattended: true });
      const pending = gate.requestAndWait(req);
      await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
      expect(gate.pendingCount).toBe(1);
      const sent = sentApprovalCards<ApprovalRequest>(wc)[0]!;
      expect(sent).not.toHaveProperty("ownerUnattended");
      gate.resolveFromDesktopRenderer(req.id, { requestId: req.id, choice: "allow-once", nonce: sent.nonce, hmac: sent.hmac }, testSurface(wc));
      await expect(pending).resolves.toMatchObject({ choice: "allow-once" });
    } finally { vi.useRealTimers(); }
  });

  it.each([1, 5, 10] as const)("closes a command-line run's card after the person's %s minutes, with the no-retry message to the model", async (minutes) => {
    vi.useFakeTimers();
    applyUnansweredCardCloseMinutes(minutes);
    try {
      const wc = makeMockWebContents();
      const gate = new ApprovalGate(testSurface(wc));
      const pending = gate.requestAndWait(makeRequest({ ownerUnattended: true }));
      await vi.advanceTimersByTimeAsync(minutes * 60_000 - 1);
      expect(gate.pendingCount).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      await expect(pending).resolves.toMatchObject({ choice: "deny-once", rememberPattern: "Nobody can approve this request; do not retry." });
      expect(gate.pendingCount).toBe(0);
    } finally {
      applyUnansweredCardCloseMinutes(DEFAULT_UNANSWERED_CARD_CLOSE_MINUTES);
      vi.useRealTimers();
    }
  });

  // D1: args DLP masking for UI payload

  it("D1: API key in args is masked in UI payload, original preserved in caller's object", async () => {
    const wc = makeMockWebContents();
    const gate = new ApprovalGate(testSurface(wc));
    const originalArgs = {
      prompt: "use sk-abcdefghijklmnopqrstuvwxyz12345",
      email: "user@example.com",
      nested: { phone: "010-1234-5678", count: 3 },
    };
    const req = makeRequest({
      id: "req-dlp-args",
      toolName: "llm_call",
      args: originalArgs,
    });

    gate.requestAndWait(req);

    expect(wc.send).toHaveBeenCalledTimes(1);
    const [, payload] = wc.send.mock.calls[0] as [string, ApprovalRequest];
    const maskedArgs = payload.args as typeof originalArgs;

    // UI payload is masked
    expect(maskedArgs.prompt).toBe("use [REDACTED:TOKEN]");
    expect(maskedArgs.email).toBe("***@example.com");
    expect(maskedArgs.nested.phone).toBe("010-****-****");
    expect(maskedArgs.nested.count).toBe(3);

    // Caller's original args object is NOT mutated — tool execution uses this
    expect(originalArgs.prompt).toBe("use sk-abcdefghijklmnopqrstuvwxyz12345");
    expect(originalArgs.email).toBe("user@example.com");
    expect(originalArgs.nested.phone).toBe("010-1234-5678");
    expect(req.args).toBe(originalArgs);

    gate.resolve(req.id, { requestId: req.id, choice: "deny-once" });
  });

  it("D1: args with no sensitive data pass through (deep-equal) unchanged", async () => {
    const wc = makeMockWebContents();
    const gate = new ApprovalGate(testSurface(wc));
    const req = makeRequest({
      id: "req-dlp-clean",
      args: { title: "hello", items: ["a", "b"], n: 1 },
    });

    gate.requestAndWait(req);
    const [, payload] = wc.send.mock.calls[0] as [string, ApprovalRequest];
    expect(payload.args).toEqual({ title: "hello", items: ["a", "b"], n: 1 });

    gate.resolve(req.id, { requestId: req.id, choice: "deny-once" });
  });

  it("D1: SSN and credit card in string args are masked", async () => {
    const wc = makeMockWebContents();
    const gate = new ApprovalGate(testSurface(wc));
    const req = makeRequest({
      id: "req-dlp-ssn",
      args: { memo: "주민번호 900101-1234567 카드 4111-1111-1111-1111" },
    });

    gate.requestAndWait(req);
    const [, payload] = wc.send.mock.calls[0] as [string, ApprovalRequest];
    const memo = (payload.args as { memo: string }).memo;
    expect(memo).toContain("******-*******");
    expect(memo).toContain("****-****-****-1111");
    expect(memo).not.toContain("900101-1234567");

    gate.resolve(req.id, { requestId: req.id, choice: "deny-once" });
  });

  // D2: HMAC nonce / confused-deputy defense

  it("D2: happy path — valid nonce+hmac echo is honored", async () => {
    const wc = makeMockWebContents();
    const gate = new ApprovalGate(testSurface(wc));
    const req = makeRequest({ id: "d2-ok" });
    const promise = gate.requestAndWait(req);
    const { nonce, hmac } = lastSentNonceHmac(wc);

    // Payload must carry a non-empty nonce + hmac
    expect(nonce).toMatch(/^[0-9a-f]+$/);
    expect(hmac).toMatch(/^[0-9a-f]+$/);

    gate.resolve("d2-ok", {
      requestId: "d2-ok",
      choice: "allow-once",
      nonce,
      hmac,
    });
    const result = await promise;
    expect(result.choice).toBe("allow-once");
  });

  it("D2: missing nonce/hmac → forced deny-once", async () => {
    const wc = makeMockWebContents();
    const gate = new ApprovalGate(testSurface(wc));
    const req = makeRequest({ id: "d2-missing" });
    const promise = gate.requestAndWait(req);

    // Renderer neglects to echo nonce+hmac
    gate.resolve("d2-missing", {
      requestId: "d2-missing",
      choice: "allow-once",
    });

    const result = await promise;
    expect(result.choice).toBe("deny-once");
    expect(result.rememberPattern).toContain("approval integrity check failed");
    expect(gate.pendingCount).toBe(0);
  });

  it("D2: wrong nonce → forced deny-once", async () => {
    const wc = makeMockWebContents();
    const gate = new ApprovalGate(testSurface(wc));
    const req = makeRequest({ id: "d2-badnonce" });
    const promise = gate.requestAndWait(req);
    const { hmac } = lastSentNonceHmac(wc);

    gate.resolve("d2-badnonce", {
      requestId: "d2-badnonce",
      choice: "allow-always",
      nonce: "00000000000000000000000000000000",
      hmac,
    });
    const result = await promise;
    expect(result.choice).toBe("deny-once");
    expect(result.rememberPattern).toContain("approval integrity check failed");
  });

  it("D2: wrong hmac → forced deny-once", async () => {
    const wc = makeMockWebContents();
    const gate = new ApprovalGate(testSurface(wc));
    const req = makeRequest({ id: "d2-badhmac" });
    const promise = gate.requestAndWait(req);
    const { nonce, hmac } = lastSentNonceHmac(wc);
    // Flip one hex char
    const tamperedHmac = (hmac[0] === "a" ? "b" : "a") + hmac.slice(1);

    gate.resolve("d2-badhmac", {
      requestId: "d2-badhmac",
      choice: "allow-once",
      nonce,
      hmac: tamperedHmac,
    });
    const result = await promise;
    expect(result.choice).toBe("deny-once");
  });

  it("D2: replay of a prior request's nonce/hmac against a different request fails", async () => {
    const wc = makeMockWebContents();
    const gate = new ApprovalGate(testSurface(wc));

    // Issue two distinct approval requests
    const p1 = gate.requestAndWait(
      makeRequest({ id: "d2-req-1", toolName: "tool_a" }),
    );
    const p2 = gate.requestAndWait(
      makeRequest({ id: "d2-req-2", toolName: "tool_b" }),
    );
    const call1 = wc.send.mock.calls[0] as [string, ApprovalRequest];


    // Attacker replays req-1's nonce/hmac inside a response claiming to decide req-2
    gate.resolve("d2-req-2", {
      requestId: "d2-req-2",
      choice: "allow-always",
      nonce: call1[1].nonce,
      hmac: call1[1].hmac,
    });
    const r2 = await p2;
    expect(r2.choice).toBe("deny-once");

    // Legitimate decide of req-1 still works
    gate.resolve("d2-req-1", {
      requestId: "d2-req-1",
      choice: "allow-once",
      nonce: call1[1].nonce,
      hmac: call1[1].hmac,
    });
    const r1 = await p1;
    expect(r1.choice).toBe("allow-once");
  });

  it("D2: nonce values are unique across requests (not constant)", async () => {
    const wc = makeMockWebContents();
    const gate = new ApprovalGate(testSurface(wc));
    gate.requestAndWait(makeRequest({ id: "d2-u1" }));
    gate.requestAndWait(makeRequest({ id: "d2-u2" }));
    const n1 = (wc.send.mock.calls[0] as [string, ApprovalRequest])[1].nonce;
    const n2 = (wc.send.mock.calls[1] as [string, ApprovalRequest])[1].nonce;
    expect(n1).toBeTruthy();
    expect(n2).toBeTruthy();
    expect(n1).not.toBe(n2);
  });

  it("auto-injects sandboxCapability for tool-kind requests (round-4 test-engineer MAJOR)", () => {
    const wc = makeMockWebContents();
    const gate = new ApprovalGate(testSurface(wc));
    gate.requestAndWait(makeRequest({ id: "req-sandbox-inject", source: "builtin" }));
    const sent = (wc.send.mock.calls[0] as [string, ApprovalRequest])[1];
    expect(sent.sandboxCapability).toEqual(
      resolveReviewerSandboxCapability("builtin", sent.toolName),
    );
  });

  // NO-LEAK INVARIANT (sandbox-capability.ts): "never report `os-sandbox` for a worker this process did not wrap". A plugin operation-grant ask runs in an unwrapped long-lived worker, so the isolation row must never claim the host-shell the sandbox runtime confinement the process itself happens to have.
  it("never reports the process-global capability for a plugin execution ask", () => {
    const wc = makeMockWebContents();
    setActiveSandboxCapability({
      kind: "os-sandbox",
      confidence: "verified",
      platform: process.platform,
      reason: "host-shell substrate confined for this test",
      confines: { filesystem: true, process: true, network: true },
    });
    try {
      const gate = new ApprovalGate(testSurface(wc));
      gate.requestAndWait(
        makeRequest({
          id: "req-plugin-write",
          toolName: "sample_plugin_write",
          toolCategory: "write",
          source: "plugin",
        }),
      );
      const sent = (wc.send.mock.calls[0] as unknown as [string, ApprovalRequest])[1];
      expect(sent.sandboxCapability?.kind).toBe("none");
      expect(sent.sandboxCapability).toEqual(
        resolveReviewerSandboxCapability("plugin", "sample_plugin_write"),
      );
    } finally {
      __resetActiveSandboxCapabilityForTest();
    }
  });

  it("omits the isolation row when the request declares no source (fail closed)", () => {
    const wc = makeMockWebContents();
    const gate = new ApprovalGate(testSurface(wc));
    gate.requestAndWait(makeRequest({ id: "req-no-source", source: undefined }));
    const sent = (wc.send.mock.calls[0] as unknown as [string, ApprovalRequest])[1];
    expect(sent.source).toBeUndefined();
    expect(sent.sandboxCapability).toBeUndefined();
  });

  it("preserves an explicitly-provided sandboxCapability without re-detecting (round-4 test-engineer MAJOR)", () => {
    const wc = makeMockWebContents();
    const gate = new ApprovalGate(testSurface(wc));
    const explicitCap = {
      kind: "none" as const,
      confidence: "verified" as const,
      platform: "darwin" as NodeJS.Platform,
      reason: "caller-supplied override",
    };
    gate.requestAndWait(
      makeRequest({
        id: "req-sandbox-explicit",
        sandboxCapability: explicitCap,
      }),
    );
    const sent = (wc.send.mock.calls[0] as [string, ApprovalRequest])[1];
    expect(sent.sandboxCapability).toEqual(explicitCap);
  });

  it("resolves the isolation row through the real substrate authority (round-6 test-engineer MAJOR)", () => {
    // Production-path integration test — the gate must reach the REAL resolveReviewerSandboxCapability, not a stub. A refactor that drops the wiring would silently break the dialog's "보안 격리" row in production but pass every stubbed unit test.
    const wc = makeMockWebContents();
    const gate = new ApprovalGate(testSurface(wc));
    gate.requestAndWait(makeRequest({ id: "req-real-default", source: "builtin" }));
    const sent = (wc.send.mock.calls[0] as [string, ApprovalRequest])[1];
    expect(sent.sandboxCapability).toBeDefined();
    expect(sent.sandboxCapability?.kind).toMatch(/^(none|os-sandbox)$/);
    expect(sent.sandboxCapability?.platform).toBe(process.platform);
  });

  it("does NOT inject sandboxCapability for toolCategory=meta requests (round-5 critic MAJOR-1)", () => {
    const wc = makeMockWebContents();
    const gate = new ApprovalGate(testSurface(wc));
    // Mode-change asks pass toolCategory="meta". The sandbox row is meaningless on config-change cards — verify the injection is suppressed.
    gate.requestAndWait(
      makeRequest({
        id: "req-meta",
        toolName: "permission_mode_change",
        toolCategory: "meta",
        args: { fromMode: "default", toMode: "auto", durable: true },
      }),
    );
    const sent = (wc.send.mock.calls[0] as [string, ApprovalRequest])[1];
    expect(sent.sandboxCapability).toBeUndefined();
  });

  it("does NOT inject sandboxCapability for agent-action requests", () => {
    const wc = makeMockWebContents();
    const gate = new ApprovalGate(testSurface(wc));
    gate.requestAndWait(
      makeRequest({
        id: "req-agent-action",
        category: "agent-action",
        kind: "agent-action",
        toolName: "sample_plugin_decide_approval_with_host",
        toolCategory: "meta",
        args: { approvalId: 42 },
        source: "plugin",
      }),
    );
    const sent = (wc.send.mock.calls[0] as [string, ApprovalRequest])[1];
    expect(sent.category).toBe("agent-action");
    expect(sent.kind).toBe("agent-action");
    expect(sent.sandboxCapability).toBeUndefined();
  });

  it("does NOT inject sandboxCapability for out-of-allowed-dir kind (round-4 critic CRITICAL C2)", () => {
    const wc = makeMockWebContents();
    const gate = new ApprovalGate(testSurface(wc));
    gate.requestAndWait(
      makeRequest({
        id: "req-oad",
        kind: "out-of-allowed-dir",
        toolName: "read_file",
        outOfAllowedDir: {
          candidatePath: "/some/path",
          suggestedParent: "/some",
          currentAllowed: [],
          adjacencyWarnings: [],
        },
      }),
    );
    const sent = (wc.send.mock.calls[0] as [string, ApprovalRequest])[1];
    expect(sent.sandboxCapability).toBeUndefined();
  });

  describe("conversation attribution", () => {
    // The gate's HMAC key is `private` in TypeScript only — it is an ordinary runtime property. Reading it lets a test mint the exact signature the gate would have produced for a *different* conversation, which is the only way to prove the attribution is inside the signing preimage rather than sitting beside it.
    function gateSessionKey(gate: ApprovalGate): Buffer {
      return (gate as unknown as { sessionKey: Buffer }).sessionKey;
    }

    function lastSentRequest(
      wc: ReturnType<typeof makeMockWebContents>,
    ): ApprovalRequest {
      const calls = wc.send.mock.calls;
      return (calls[calls.length - 1] as unknown as [string, ApprovalRequest])[1];
    }



    it("signs the attribution: the echoed signature verifies for its own conversation", async () => {
      const wc = makeMockWebContents();
      const gate = new ApprovalGate(testSurface(wc));
      const req = makeRequest({ id: "attr-roundtrip", sessionId: "conv-a" });

      const promise = gate.requestAndWait(req);

      const sent = lastSentRequest(wc);
      expect(sent.sessionId).toBe("conv-a");
      // The gate's own digest is exactly the signature over the attribution it emitted — binding the emit path to the shared signing function.
      expect(sent.hmac).toBe(
        signApprovalRequest(gateSessionKey(gate), {
          id: "attr-roundtrip",
          nonce: sent.nonce as string,
          toolName: req.toolName,
          sessionId: "conv-a",
          args: req.args,
        }),
      );

      gate.resolve("attr-roundtrip", {
        requestId: "attr-roundtrip",
        choice: "allow-always",
        nonce: sent.nonce,
        hmac: sent.hmac,
      });
      await expect(promise).resolves.toMatchObject({ choice: "allow-always" });
    });

    it("rejects a signature minted for a different conversation", async () => {
      const wc = makeMockWebContents();
      const gate = new ApprovalGate(testSurface(wc));
      const req = makeRequest({ id: "attr-tampered", sessionId: "conv-a" });

      const promise = gate.requestAndWait(req);
      const sent = lastSentRequest(wc);

      // Same id, nonce, tool and args — only the conversation differs. If the attribution were outside the preimage this digest would equal the one the gate issued and the allow-always below would be honored.
      const reattributed = signApprovalRequest(gateSessionKey(gate), {
        id: "attr-tampered",
        nonce: sent.nonce as string,
        toolName: req.toolName,
        sessionId: "conv-b",
        args: req.args,
      });
      expect(reattributed).not.toBe(sent.hmac);

      gate.resolve("attr-tampered", {
        requestId: "attr-tampered",
        choice: "allow-always",
        nonce: sent.nonce,
        hmac: reattributed,
      });

      await expect(promise).resolves.toMatchObject({
        choice: "deny-once",
        rememberPattern: "approval integrity check failed",
      });
    });

    it("does not let an unattributed request verify under an attributed signature", async () => {
      const wc = makeMockWebContents();
      const gate = new ApprovalGate(testSurface(wc));
      const req = makeRequest({ id: "attr-absent" });

      const promise = gate.requestAndWait(req);
      const sent = lastSentRequest(wc);
      expect(sent.sessionId).toBeUndefined();

      // Absence is signed as an explicit null, so it is a distinct preimage from any real conversation rather than a shape a legacy signature could satisfy.
      const asAttributed = signApprovalRequest(gateSessionKey(gate), {
        id: "attr-absent",
        nonce: sent.nonce as string,
        toolName: req.toolName,
        sessionId: "conv-a",
        args: req.args,
      });
      expect(asAttributed).not.toBe(sent.hmac);

      gate.resolve("attr-absent", {
        requestId: "attr-absent",
        choice: "allow-once",
        nonce: sent.nonce,
        hmac: asAttributed,
      });
      await expect(promise).resolves.toMatchObject({ choice: "deny-once" });
    });

    it("attributes requested and decided audit rows to the asking conversation", async () => {
      const wc = makeMockWebContents();
      const gate = new ApprovalGate(
        testSurface(wc),
        undefined,
        1_000,
      );

      const promiseA = gate.requestAndWait(
        makeRequest({ id: "attr-audit-a", sessionId: "conv-a" }),
      );
      const sentA = lastSentRequest(wc);
      gate.resolve("attr-audit-a", {
        requestId: "attr-audit-a",
        choice: "allow-once",
        nonce: sentA.nonce,
        hmac: sentA.hmac,
      });
      await promiseA;

      const promiseB = gate.requestAndWait(
        makeRequest({ id: "attr-audit-b", sessionId: "conv-b" }),
      );
      const sentB = lastSentRequest(wc);
      gate.resolve("attr-audit-b", {
        requestId: "attr-audit-b",
        choice: "deny-once",
        nonce: sentB.nonce,
        hmac: sentB.hmac,
      });
      await promiseB;

      for (const [id, sessionId] of [["attr-audit-a", "conv-a"], ["attr-audit-b", "conv-b"]]) {
        expect(eventFor("approval_requested", id)).toMatchObject({ sessionId });
        expect(eventFor("approval_decided", id)).toMatchObject({ sessionId });
      }
    });

    it("files an approval with no conversation under the unattributed sentinel", async () => {
      const wc = makeMockWebContents();
      const gate = new ApprovalGate(
        testSurface(wc),
        undefined,
        1_000,
      );

      const promise = gate.requestAndWait(makeRequest({ id: "attr-none" }));
      const sent = lastSentRequest(wc);
      gate.resolve("attr-none", {
        requestId: "attr-none",
        choice: "allow-once",
        nonce: sent.nonce,
        hmac: sent.hmac,
      });
      await promise;

      expect(eventFor("approval_requested", "attr-none")).toMatchObject({ sessionId: UNATTRIBUTED_APPROVAL_SESSION_ID });
      expect(eventFor("approval_decided", "attr-none")).toMatchObject({ sessionId: UNATTRIBUTED_APPROVAL_SESSION_ID });
    });

    it("attributes a host-rejected request that never reaches the renderer", async () => {

      const gate = new ApprovalGate(
        null,
        undefined,
        1_000,
      );

      // Missing approval transport denies before a card is parked.
      await expect(
        gate.requestAndWait(
          makeRequest({
            id: "attr-blocked",
            sessionId: "conv-blocked",
            target: { filePath: "/home/u/.ssh/id_rsa" },
          }),
        ),
      ).resolves.toMatchObject({ choice: "deny-once" });

      expect(eventFor("approval_surface_unavailable", "attr-blocked")).toMatchObject({ sessionId: "conv-blocked" });
    });


  });

  describe("approval answerer", () => {

    it("logs one decision for a desk answer", async () => {
      const { wc, gate } = makeAuditingGate();

      const promise = gate.requestAndWait(makeRequest({ id: "answerer-desk" }));
      const { nonce, hmac } = lastSentNonceHmac(wc);
      gate.resolve("answerer-desk", {
        requestId: "answerer-desk",
        choice: "allow-once",
        nonce,
        hmac,
      });
      await expect(promise).resolves.toMatchObject({ choice: "allow-once" });

      expect(eventFor("approval_decided", "answerer-desk")).toMatchObject({ choice: "allow-once" });
    });

    it("logs a request followed by its desk denial", async () => {
      const { wc, gate } = makeAuditingGate();

      const promise = gate.requestAndWait(makeRequest({ id: "answerer-scope" }));
      const { nonce, hmac } = lastSentNonceHmac(wc);
      gate.resolve("answerer-scope", {
        requestId: "answerer-scope",
        choice: "deny-once",
        nonce,
        hmac,
      });
      await promise;

      expect(eventFor("approval_requested", "answerer-scope")).toBeDefined();
      expect(eventFor("approval_decided", "answerer-scope")).toMatchObject({ choice: "deny-once" });
    });

    it("logs a timeout when the host resolves a request", async () => {
      vi.useFakeTimers();
      try {
        const { gate } = makeAuditingGate();

        const promise = gate.requestAndWait(
          makeRequest({ id: "answerer-timeout" }),
        );
        vi.advanceTimersByTime(1_001);
        await expect(promise).resolves.toMatchObject({ choice: "deny-once" });

        expect(eventFor("approval_timeout", "answerer-timeout")).toBeDefined();
        expect(eventFor("approval_decided", "answerer-timeout")).toBeUndefined();
      } finally {
        vi.useRealTimers();
      }
    });

    it("ignores an answerer smuggled in the renderer's response payload", async () => {
      const { wc, gate } = makeAuditingGate();

      const promise = gate.requestAndWait(makeRequest({ id: "answerer-spoof" }));
      const { nonce, hmac } = lastSentNonceHmac(wc);
      gate.resolve("answerer-spoof", {
        requestId: "answerer-spoof",
        choice: "allow-once",
        nonce,
        hmac,
        // A hostile renderer sends whatever JSON it likes. `answeredBy` is not a field of ApprovalDecision precisely because the host never reads one — an integrity-verified response still does not get to say who sent it.
        answeredBy: "remote",
      } as ApprovalDecision & { answeredBy: string });
      await expect(promise).resolves.toMatchObject({ choice: "allow-once" });

      expect(eventFor("approval_decided", "answerer-spoof")).not.toHaveProperty("answeredBy");
    });

    it("closes the union: a non-member answerer is an anomaly, not the desk", () => {
      // @ts-expect-error — "remote" is not an ApprovalAnswerer, and the away
      // answerer joining the union did not make it one. That is the point of
      // this row: the union is closed against the value a relay design would
      // have needed, not merely small. The directive is the type-level half —
      // it suppresses an error today, and `check:typecheck-tests` reports it as
      // unused the moment an answerer named "remote" is added.
      const widened: ApprovalAnswerer = "remote";
      expect(approvalAnswererAuditToken(widened)).toBe("unrecognized-answerer");
      // The runtime half: the guarantee has to survive a caller that casts past the type, and an inherited property is not an answerer.
      expect(approvalAnswererAuditToken("toString" as never)).toBe(
        "unrecognized-answerer",
      );
      // Every member renders as itself. A new member that forgot its token would fail to compile in the audit table; one that mistyped it fails here.
      expect(approvalAnswererAuditToken("desk")).toBe("desk");
    });
  });


  describe("remote-controller origin", () => {
    function makeControllerRequest(overrides: Partial<RequestInput>): RequestInput {
      const sessionId = overrides.sessionId ?? "controller-session";
      const authority = overrides.remoteControllerOrigin === "platform-bridge"
        ? makePlatformBridgeAuthority()
        : { kind: "tailnet-controller" as const, actorId: "tailnet:controller-digest" as const, pairedShare: { pairingId: "pair", pairingEpoch: 1, shareId: "share", shareEpoch: 1, scope: "scope" }, pairedShareGuard: { isCurrent: () => true, refreshCurrent: async () => true } };
      return makeRequest({ ...overrides, sessionId, remoteControllerAuthority: bindRemoteControllerToSession(authority, sessionId) });
    }



    it("settles a controller request through fresh identity and logs the decision", async () => {
      const { wc, gate } = makeAuditingGate();

      const promise = gate.requestAndWait(
        makeControllerRequest({
          id: "origin-tailnet",
          remoteControllerOrigin: "tailnet-controller",
        }),
      );
      const { nonce, hmac } = lastSentNonceHmac(wc);
      await gate.resolveWithFreshIdentity("origin-tailnet", {
        requestId: "origin-tailnet",
        choice: "allow-once",
        nonce,
        hmac,
      }, "desk");
      await expect(promise).resolves.toMatchObject({ choice: "allow-once" });

      expect(eventFor("approval_requested", "origin-tailnet")).toBeDefined();
      expect(eventFor("approval_decided", "origin-tailnet")).toMatchObject({ choice: "allow-once" });
    });

    it("fails clearly when a Tailnet-controller card reaches a synchronous answer path, leaving the card pending", async () => {
      const { wc, gate } = makeAuditingGate();
      const promise = gate.requestAndWait(makeControllerRequest({ id: "sync-tailnet", remoteControllerOrigin: "tailnet-controller" }));
      const { nonce, hmac } = lastSentNonceHmac(wc);
      const answer = { requestId: "sync-tailnet", choice: "allow-once" as const, nonce, hmac };
      expect(() => gate.resolve("sync-tailnet", answer)).toThrow(ApprovalFreshIdentityRequiredError);
      // The contract violation is not a revocation: the card stays pending for the fresh-identity path.
      await expect(gate.resolveWithFreshIdentity("sync-tailnet", answer, "desk")).resolves.toMatchObject({ choice: "allow-once" });
      await expect(promise).resolves.toMatchObject({ choice: "allow-once" });
    });

    it("settles a bridge denial and logs the decision", async () => {
      const { wc, gate } = makeAuditingGate();

      const promise = gate.requestAndWait(
        makeControllerRequest({
          id: "origin-bridge",
          remoteControllerOrigin: "platform-bridge",
        }),
      );
      const { nonce, hmac } = lastSentNonceHmac(wc);
      gate.resolve("origin-bridge", {
        requestId: "origin-bridge",
        choice: "deny-once",
        nonce,
        hmac,
      });
      await promise;

      expect(eventFor("approval_decided", "origin-bridge")).toMatchObject({ choice: "deny-once" });
    });

    it("logs the decision for an ordinary approval", async () => {
      const { wc, gate } = makeAuditingGate();

      const promise = gate.requestAndWait(makeRequest({ id: "origin-desk", sessionId: "controller-session" }));
      const { nonce, hmac } = lastSentNonceHmac(wc);
      gate.resolve("origin-desk", {
        requestId: "origin-desk",
        choice: "allow-once",
        nonce,
        hmac,
      });
      await promise;

      expect(eventFor("approval_decided", "origin-desk")).toMatchObject({ choice: "allow-once" });
    });

    it("denies and logs a remote controller timeout", async () => {
      vi.useFakeTimers();
      try {
        const { gate } = makeAuditingGate();

        const promise = gate.requestAndWait(
          makeControllerRequest({
            id: "origin-timeout",
            remoteControllerOrigin: "tailnet-controller",
          }),
        );
        vi.advanceTimersByTime(1_001);
        await expect(promise).resolves.toMatchObject({ choice: "deny-once" });

        expect(eventFor("approval_timeout", "origin-timeout")).toBeDefined();
      } finally {
        vi.useRealTimers();
      }
    });

    it("logs a bridged request refused before reaching the renderer", async () => {
      const { wc } = makeAuditingGate();
      const gate = new ApprovalGate(null, undefined, undefined);

      await expect(
        gate.requestAndWait(
          makeControllerRequest({
            id: "origin-blocked",
            remoteControllerOrigin: "platform-bridge",
            target: { filePath: "/home/u/.ssh/id_rsa" },
          }),
        ),
      ).resolves.toMatchObject({ choice: "deny-once" });

      expect(wc.send).not.toHaveBeenCalled();
      expect(eventFor("approval_surface_unavailable", "origin-blocked")).toBeDefined();
    });

    it("never sends the marker to the renderer", async () => {
      const { wc, gate } = makeAuditingGate();

      void gate.requestAndWait(
        makeControllerRequest({
          id: "origin-not-sent",
          remoteControllerOrigin: "tailnet-controller",
          abortSignal: new AbortController().signal,
        }),
      );

      const [, sent] = wc.send.mock.calls[0] as unknown as [
        string,
        ApprovalRequest,
      ];
      // Non-vacuous: this is the real payload, carrying the fields the renderer is meant to have.
      expect(sent.id).toBe("origin-not-sent");
      expect(sent.nonce).toEqual(expect.any(String));
      // The renderer is neither asked for the marker nor told it. There is no copy of it outside the main process to author or to alter.
      expect(sent).not.toHaveProperty("remoteControllerOrigin");
      // And the abort signal. An AbortSignal is not structured-cloneable, so leaving it on the payload throws at `webContents.send` in production — loud rather than silent, but still a crash, and the mock here clones nothing so only this assertion would catch it.
      expect(sent).not.toHaveProperty("abortSignal");
    });

    it("reports an unrecognised controller as an anomaly instead of echoing it", () => {
      // Audit rows are space-delimited `key=value`, so echoing a raw value would let it append fields of its own choosing.
      expect(
        remoteControllerOriginAuditToken(
          "tailnet-controller choice=allow-always" as never,
        ),
      ).toBe("unrecognized-remote-origin");
      // An inherited member is not a controller.
      expect(remoteControllerOriginAuditToken("toString" as never)).toBe(
        "unrecognized-remote-origin",
      );
      expect(remoteControllerOriginAuditToken(undefined)).toBe("none");
      expect(remoteControllerOriginAuditToken("platform-bridge")).toBe(
        "platform-bridge",
      );
    });

    it("is deliberately outside the request signature", () => {
      const signed = {
        id: "origin-sig",
        nonce: "b1a2c3",
        toolName: "agent_spawn",
        sessionId: undefined,
        args: { title: "test" },
      };
      const key = Buffer.from("signing-key-for-preimage-comparison");

      const withMarker: ApprovalSignatureFields = {
        ...signed,
        // @ts-expect-error — the marker is not a signature field. This directive
        // is the type-level half: if it is ever added to the preimage's field
        // set, this suppresses nothing and `check:typecheck-tests` reports the
        // unused directive until the decision is revisited on purpose.
        remoteControllerOrigin: "tailnet-controller",
      };

      // The runtime half. The marker is host-only and never leaves the main process, so it has no echoed copy for a signature to authenticate — a digest over it would compare the host's own value to itself. Carrying it must therefore change nothing about the digest.
      expect(signApprovalRequest(key, withMarker)).toBe(
        signApprovalRequest(key, signed),
      );
    });
  });

  it("keeps bound remote requests eligible for the ordinary approval choices", async () => {
    const wc = makeMockWebContents();
    const gate = new ApprovalGate(testSurface(wc));
    const request = makeRequest({ sessionId: "away-session", remoteControllerOrigin: "platform-bridge", remoteControllerAuthority: bindRemoteControllerToSession(makePlatformBridgeAuthority(), "away-session"), toolCategory: "write", allowedChoices: ["allow-once", "allow-session", "deny-once"] });
    const pending = gate.requestAndWait(request);
    const card = sentApprovalCards<ApprovalRequest>(wc)[0]!;
    expect(card.allowedChoices).toEqual(["allow-once", "allow-session", "deny-once"]);
    gate.resolveFromDesktopRenderer(request.id, { requestId: request.id, choice: "deny-once", nonce: card.nonce, hmac: card.hmac }, testSurface(wc));
    await expect(pending).resolves.toMatchObject({ choice: "deny-once" });
  });

  it.each(["missing", "unbound", "wrong-session"] as const)("denies a remote card with %s session authority", async kind => {
    const wc = makeMockWebContents();
    const gate = new ApprovalGate(testSurface(wc));
    const authority = makePlatformBridgeAuthority();
    const remoteControllerAuthority = kind === "missing" ? undefined : kind === "unbound" ? authority : bindRemoteControllerToSession(authority, "another-session");
    const decision = await gate.requestAndWait(makeRequest({ sessionId: "controller-card", remoteControllerOrigin: "platform-bridge", remoteControllerAuthority }));
    expect(decision.choice).toBe("deny-once");
    expect(isHostApprovalRejectedDecision(decision)).toBe(true);
    expect(wc.send).not.toHaveBeenCalled();
  });

  describe("turn abort", () => {
    // A tool ask with nothing to short-circuit it on the way in: not read-only, no away grant armed, no sensitive target. It reaches the renderer and then waits, which is the only state a stop can be observed from.
    function makeAbortableRequest(signal?: AbortSignal): RequestInput {
      return makeRequest({
        id: "abort-1",
        toolName: "fs_write",
        toolCategory: "write",
        sessionId: "conv-stopped",
        ...(signal === undefined ? {} : { abortSignal: signal }),
      });
    }

    it("unparks a request nobody answered when the turn is stopped", async () => {
      const { wc, gate } = makeAuditingGate();
      const turn = new AbortController();

      const parked = gate.requestAndWait(makeAbortableRequest(turn.signal));
      // The modal really was raised. Without this the rest of the test would also pass against a gate that refused the request on its way in.
      expect(wc.send).toHaveBeenCalledTimes(1);
      expect(gate.pendingCount).toBe(1);

      turn.abort(new Error("user cancelled turn"));
      const decision = await parked;

      expect(decision.choice).toBe("deny-once");
      // Host-generated, not a deny the owner authored, and not the timeout — the gate's five minutes never elapsed here.
      expect(isHostApprovalRejectedDecision(decision)).toBe(true);
      expect(isHostApprovalTimeoutDecision(decision)).toBe(false);
      expect(decision.rememberPattern).toBeUndefined();
      // The entry is gone, so a desk answer that crossed the abort in flight arrives as an unknown-request replay rather than an answer to a turn that no longer exists.
      expect(gate.pendingCount).toBe(0);

      expect(eventFor("approval_cancelled", "abort-1")).toBeDefined();
      expect(JSON.stringify(permissionEvents.events)).not.toContain("user cancelled turn");
    });

    it("keeps a parked request for the next renderer while its turn is not stopped", async () => {
      // A renderer reload does not stop the primary conversation's turn; the request it parked on is what `listPendingRendererRequests` hands the renderer that comes back.
      const { wc, gate } = makeAuditingGate();
      const turn = new AbortController();
      const parked = gate.requestAndWait(makeAbortableRequest(turn.signal));
      const sent = (wc.send.mock.calls[0] as unknown as [string, ApprovalRequest])[1];
      expect(gate.listPendingRendererRequests(testSurface(wc))).toEqual([sent]);

      const { nonce, hmac } = lastSentNonceHmac(wc);
      gate.resolve("abort-1", { requestId: "abort-1", choice: "allow-once", nonce, hmac });
      expect((await parked).choice).toBe("allow-once");
      expect(gate.listPendingRendererRequests(testSurface(wc))).toEqual([]);
    });

    it("retires a parked request with the release that stopped its turn, and says so", async () => {
      // A tile the host let go of — closed, or released by a renderer reload — has no turn left to answer into; the request is not re-offered, and the row names the release rather than a stop the user never made.
      const { wc, gate } = makeAuditingGate();
      const turn = new AbortController();
      const parked = gate.requestAndWait(makeAbortableRequest(turn.signal));
      expect(gate.listPendingRendererRequests(testSurface(wc))).toHaveLength(1);

      turn.abort(new Error("renderer reload released the tile"));
      const decision = await parked;

      expect(decision.choice).toBe("deny-once");
      expect(isHostApprovalRejectedDecision(decision)).toBe(true);
      expect(gate.listPendingRendererRequests(testSurface(wc))).toEqual([]);
      expect(eventFor("approval_cancelled", "abort-1")).toBeDefined();
      expect(JSON.stringify(permissionEvents.events)).not.toContain("renderer reload released the tile");
    });

    it("tells the renderer a request it can no longer answer is over", async () => {
      // The card for a released tile is drawn by a surface that has already unmounted, so nothing in the renderer will retire it on its own. The announcement is the only thing that can.
      const { wc, gate } = makeAuditingGate();
      const turn = new AbortController();
      const parked = gate.requestAndWait(makeAbortableRequest(turn.signal));
      expect(sentApprovalCards<ApprovalRequest>(wc).map((req) => req.id)).toEqual(["abort-1"]);
      expect(announcedSettledIds(wc)).toEqual([]);

      turn.abort(new Error("tile closed"));
      await parked;

      expect(announcedSettledIds(wc)).toEqual(["abort-1"]);
    });

    it("announces a desk answer too, so one path covers every way a request ends", async () => {
      // Announced for EVERY settlement rather than a chosen subset: the renderer has already dropped this one, and a closed list of announced causes would be a second thing to keep in step with `settle`.
      const { wc, gate } = makeAuditingGate();
      const parked = gate.requestAndWait(makeAbortableRequest());
      const { nonce, hmac } = lastSentNonceHmac(wc);

      gate.resolve("abort-1", { requestId: "abort-1", choice: "allow-once", nonce, hmac });
      expect((await parked).choice).toBe("allow-once");

      expect(announcedSettledIds(wc)).toEqual(["abort-1"]);
    });

    it("says nothing to a renderer that is already gone", async () => {
      const wc = makeMockWebContents({ isDestroyed: true });
      const gate = new ApprovalGate(testSurface(wc), undefined, 1_000);
      const turn = new AbortController();

      const decision = await gate.requestAndWait(makeAbortableRequest(turn.signal));

      // The destroyed-renderer guard denies on the way in, so nothing is sent at all: there is no window left holding a card to take down.
      expect(decision.choice).toBe("deny-once");
      expect(wc.send).not.toHaveBeenCalled();
    });

    it("does not raise a modal for a turn that is already over", async () => {
      const { wc, gate } = makeAuditingGate();
      const turn = new AbortController();
      turn.abort(new Error("user cancelled turn"));

      const decision = await gate.requestAndWait(makeAbortableRequest(turn.signal));

      expect(decision.choice).toBe("deny-once");
      expect(wc.send).not.toHaveBeenCalled();
      expect(gate.pendingCount).toBe(0);
      expect(eventFor("approval_requested", "abort-1")).toBeDefined();
      expect(eventFor("approval_cancelled", "abort-1")).toBeDefined();
    });

    it("leaves a request that carries no signal parked", async () => {
      const { gate } = makeAuditingGate();
      const unrelated = new AbortController();

      const parked = gate.requestAndWait(makeAbortableRequest());
      let settled = false;
      void parked.then(() => {
        settled = true;
      });

      unrelated.abort(new Error("user cancelled turn"));
      await Promise.resolve();

      // The signal is the mechanism, not some ambient "any abort ends every wait" behaviour a passing test above could otherwise be crediting.
      expect(settled).toBe(false);
      expect(gate.pendingCount).toBe(1);

      gate.disposeAll();
      await expect(parked).resolves.toMatchObject({ choice: "deny-once" });
    });

    it("detaches from the signal once the desk answers", async () => {
      const { wc, gate } = makeAuditingGate();
      const turn = new AbortController();
      const removeListener = vi.spyOn(turn.signal, "removeEventListener");

      const parked = gate.requestAndWait(makeAbortableRequest(turn.signal));
      const { nonce, hmac } = lastSentNonceHmac(wc);
      gate.resolve("abort-1", {
        requestId: "abort-1",
        choice: "allow-once",
        nonce,
        hmac,
      });
      await expect(parked).resolves.toMatchObject({ choice: "allow-once" });

      expect(removeListener).toHaveBeenCalledWith("abort", expect.any(Function));

      // A later stop of the same turn has nothing left to cancel here. One turn can ask many times, and an answered request that stayed attached would keep piling listeners onto the one signal it shares with them.
      turn.abort(new Error("user cancelled turn"));
      expect(eventFor("approval_cancelled", "abort-1")).toBeUndefined();
    });
  });
});

describe("same-card policy mutation evidence", () => {
  it.each(["session", "persistent", "global"])("binds a completed %s exact save to its authenticated native answer once", async (scope) => {
    const wc = makeMockWebContents();
    const gate = new ApprovalGate(testSurface(wc));
    const request = makeRequest({ id: `exact-save-${scope}`, sessionId: "save-session" });
    const pending = gate.requestAndWait(request);
    const sent = sentApprovalCards<ApprovalRequest>(wc)[0]!;
    const token = gate.beginExactApprovalSave(request.id, "40");
    gate.completeExactApprovalSave(token, "41", scope);
    gate.resolveFromDesktopRenderer(request.id, { requestId: request.id, choice: "allow-once", nonce: sent.nonce, hmac: sent.hmac }, testSurface(wc));
    const decision = await pending;
    expect(gate.consumeApprovalPolicyMutation({ ...decision })).toBeUndefined();
    expect(gate.consumeApprovalPolicyMutation(decision)).toEqual({ approvals: { from: "40", to: "41", scope } });
    expect(gate.consumeApprovalPolicyMutation(decision)).toBeUndefined();
  });

  it("rejects a concurrent exact-store change from the same-card proof", async () => {
    const wc = makeMockWebContents();
    const gate = new ApprovalGate(testSurface(wc));
    const request = makeRequest({ id: "overlapping-exact-save" });
    const pending = gate.requestAndWait(request);
    const sent = sentApprovalCards<ApprovalRequest>(wc)[0]!;
    gate.completeExactApprovalSave(gate.beginExactApprovalSave(request.id, "40"), "42", "session");
    gate.resolveFromDesktopRenderer(request.id, { requestId: request.id, choice: "allow-once", nonce: sent.nonce, hmac: sent.hmac }, testSurface(wc));
    expect(gate.consumeApprovalPolicyMutation(await pending)).toBeUndefined();
  });

  it("requires a native directory answer and the exact chosen folder delta", async () => {
    const wc = makeMockWebContents();
    const gate = new ApprovalGate(testSurface(wc));
    const request = makeRequest({ id: "folder-save", kind: "out-of-allowed-dir", outOfAllowedDir: { candidatePath: "/srv/task/file.txt", suggestedParent: "/srv/task", currentAllowed: ["/workspace"], adjacencyWarnings: [] } });
    const pending = gate.requestAndWait(request);
    const sent = sentApprovalCards<ApprovalRequest>(wc)[0]!;
    gate.resolveFromDesktopRenderer(request.id, { requestId: request.id, choice: "allow-session", nonce: sent.nonce, hmac: sent.hmac }, testSurface(wc));
    const decision = await pending;
    const mutation = { from: ["/workspace"], to: ["/workspace", "/srv/task"], directory: "/srv/task", scope: "session" as const };
    expect(() => gate.recordApprovedDirectoryMutation({ ...decision }, mutation)).toThrow("not authorized by this card");
    expect(() => gate.recordApprovedDirectoryMutation(decision, { ...mutation, to: [...mutation.to, "/unrelated"] })).toThrow("not authorized by this card");
    gate.recordApprovedDirectoryMutation(decision, mutation);
    expect(gate.consumeApprovalPolicyMutation(decision)).toEqual({ directories: { ...mutation, to: ["/srv/task", "/workspace"] } });
  });
});

// The person's setting for unanswered cards (owner decision 2027-01-02): the card closes after 1, 5 or 10 minutes, or never,
// which is the default. The gate reads the one value when a card opens.
describe("when an unanswered approval card closes", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { applyUnansweredCardCloseMinutes(DEFAULT_UNANSWERED_CARD_CLOSE_MINUTES); vi.useRealTimers(); });
  const settled = settledProbe;

  it.each([1, 5, 10] as const)("closes it after %s minutes and not a moment before, as a refusal for that one call", async (minutes) => {
    applyUnansweredCardCloseMinutes(minutes);
    const gate = new ApprovalGate(testSurface(makeMockWebContents()));
    const request = makeRequest({ id: `close-${minutes}` });
    const pending = gate.requestAndWait(request);
    const done = settled(pending);
    await vi.advanceTimersByTimeAsync(minutes * 60_000 - 1);
    expect(done()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toMatchObject({ requestId: request.id, choice: "deny-once" });
    expect(eventFor("approval_timeout", request.id)).toBeDefined();
  });

  it("never closes it by default: no timer is set, and it still stands after a month", async () => {
    const gate = new ApprovalGate(testSurface(makeMockWebContents()));
    const timers = vi.getTimerCount();
    const pending = gate.requestAndWait(makeRequest({ id: "never" }));
    const done = settled(pending);
    await vi.advanceTimersByTimeAsync(0);
    // "Never" is the absence of a timer, not a very long one.
    expect(vi.getTimerCount()).toBe(timers);
    await vi.advanceTimersByTimeAsync(31 * 24 * 60 * 60_000);
    expect(done()).toBe(false);
    expect(gate.pendingCount).toBe(1);
    gate.disposeAll();
    await pending;
  });

  it("leaves an open card with the time it opened with when the setting changes", async () => {
    applyUnansweredCardCloseMinutes(5);
    const gate = new ApprovalGate(testSurface(makeMockWebContents()));
    const opened = gate.requestAndWait(makeRequest({ id: "opened-at-five" }));
    const openedDone = settled(opened);
    applyUnansweredCardCloseMinutes(0);
    const later = gate.requestAndWait(makeRequest({ id: "opened-at-never" }));
    const laterDone = settled(later);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    // The first card closes by the five minutes it opened with; the one opened after the change waits on.
    expect(openedDone()).toBe(true);
    expect(laterDone()).toBe(false);
    applyUnansweredCardCloseMinutes(1);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(laterDone()).toBe(false);
    gate.disposeAll();
    await later;
  });

  it.each([0, 1, 10] as const)("refuses at once with nobody there, whatever the setting says (%s)", async (minutes) => {
    applyUnansweredCardCloseMinutes(minutes);
    const onDenied = vi.fn();
    const gate = new ApprovalGate(null, undefined, undefined, undefined, { onDenied });
    const timers = vi.getTimerCount();
    expect(await gate.requestAndWait(makeRequest({ id: `nobody-${minutes}` }))).toMatchObject({ choice: "deny-once" });
    expect(onDenied).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(timers);
  });

  // A command's question (the card about a new host) also ends with the time that command may wait for answers: 15 minutes
  // in all where cards close, no end where they never close. The command's clock takes that when the command starts.
  it.each([[0, null], [5, 5], [10, 10]] as const)("a command's question under the %s-minute setting closes after %s minutes", async (setting, closesAfter) => {
    applyUnansweredCardCloseMinutes(setting);
    const { clock, approvalWait } = openCommandClock();
    const limit = clock.limit(60_000, () => {}, commandQuestionWaitMs());
    const gate = new ApprovalGate(testSurface(makeMockWebContents()));
    const pending = approvalWait(() => gate.requestAndWait(makeRequest({ id: `command-${setting}`, toolApprovalWait: approvalWait })));
    const done = settled(pending);
    if (closesAfter === null) {
      // Past the fifteen minutes and far beyond: the card still waits for the person.
      await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
      expect(done()).toBe(false);
      gate.disposeAll();
    } else {
      await vi.advanceTimersByTimeAsync(closesAfter * 60_000 - 1);
      expect(done()).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(done()).toBe(true);
    }
    await pending;
    limit.stop();
  });

  it("keeps a fixed wait that a caller gave the gate, apart from the setting", async () => {
    applyUnansweredCardCloseMinutes(10);
    const gate = new ApprovalGate(testSurface(makeMockWebContents()), undefined, 1_000);
    const pending = gate.requestAndWait(makeRequest({ id: "fixed" }));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await pending).toMatchObject({ choice: "deny-once" });
  });
});

describe("display facts of an outside-folder card", () => {
  // The runner lists every path of a file tool's call that lies outside and remembers a transfer's source and destination;
  // the card's sentence needs both as the runner made them. The gate masks the arguments and the purpose only.
  it("hands the list of outside paths and the transfer's remembered paths to the card unchanged", async () => {
    const wc = makeMockWebContents();
    const gate = new ApprovalGate(testSurface(wc));
    const outOfAllowedDir = { candidatePath: "/outside/a.txt", outsidePaths: ["/outside/a.txt", "/elsewhere/b.txt"], suggestedParent: "/outside", currentAllowed: ["/project"], adjacencyWarnings: [] };
    const approvalMemory = { kind: "key" as const, key: "source:/outside/a.txt:destination:/elsewhere/b.txt", scope: { kind: "transfer" as const, sourcePath: "/outside/a.txt", destinationPath: "/elsewhere/b.txt", overwrite: true } };
    const pending = gate.requestAndWait(makeRequest({
      id: "move-both", kind: "out-of-allowed-dir", toolName: "move_file", toolCategory: "write",
      args: { sourcePath: "/outside/a.txt", destinationPath: "/elsewhere/b.txt", overwrite: true }, outOfAllowedDir, approvalMemory,
    }));
    try {
      const sent = sentApprovalCards<ApprovalRequest>(wc)[0];
      expect(sent?.outOfAllowedDir).toEqual(outOfAllowedDir);
      expect(sent?.approvalMemory).toEqual(approvalMemory);
    } finally {
      gate.disposeAll();
      await pending;
    }
  });
});

describe("host-owned ordinary card cancellation", () => {
  it.each(["caller", "profile"])("withdraws a card only once when the %s aborts first", async first => {
    const wc = makeMockWebContents();
    const caller = new AbortController();
    const owner = new AbortController();
    const gate = new ApprovalGate(testSurface(wc), undefined, 1_000, undefined, undefined, () => owner.signal);
    try {
      const request = makeRequest({ abortSignal: caller.signal });
      const pending = gate.requestAndWait(request);
      expect(gate.pendingCount).toBe(1);
      const [source, other] = first === "caller" ? [caller, owner] : [owner, caller];
      source.abort();
      expect(gate.pendingCount).toBe(0);
      expect(other.signal.aborted).toBe(false);
      other.abort();
      expect(isHostApprovalCancelledDecision(await pending)).toBe(true);
      expect(announcedSettledIds(wc)).toEqual([request.id]);
    } finally {
      gate.disposeAll();
    }
  });

  it("withdraws a background card on profile loss and rejects its answer after recovery", async () => {
    const wc = makeMockWebContents();
    let owner = new AbortController();
    const gate = new ApprovalGate(testSurface(wc), undefined, 1_000, undefined, undefined, () => owner.signal);
    try {
      const request = makeRequest({ id: "background" });
      const pending = gate.requestAndWait(request);
      const answer = { requestId: request.id, choice: "allow-once" as const, ...lastSentNonceHmac(wc) };
      const inFlight = gate.resolveWithFreshIdentity(request.id, answer, "desk");
      owner.abort();
      expect(gate.pendingCount).toBe(0);
      expect(announcedSettledIds(wc)).toEqual([request.id]);
      const denied = await gate.requestAndWait(makeRequest({ id: "recovering" }));
      expect(isHostApprovalCancelledDecision(denied)).toBe(true);
      expect(sentApprovalCards(wc)).toHaveLength(1);

      owner = new AbortController();
      expect(await inFlight).toBeNull();
      expect(isHostApprovalCancelledDecision(await pending)).toBe(true);
      expect(gate.resolve(request.id, answer)).toBeNull();
      const next = gate.requestAndWait(makeRequest({ id: "recovered" }));
      gate.resolve("recovered", { requestId: "recovered", choice: "allow-once", ...lastSentNonceHmac(wc) });
      await expect(next).resolves.toMatchObject({ choice: "allow-once" });
    } finally {
      gate.disposeAll();
    }
  });

  it.each([
    ["tool", "caller-abort"],
    ["out-of-allowed-dir", "session-close"],
  ] as const)("marks cancellation of the exact %s card for %s", async (kind, reason) => {
    const wc = makeMockWebContents();
    const gate = new ApprovalGate(testSurface(wc));
    const request = makeRequest({ id: `owned-${kind}`, sessionId: "owning-session", kind });
    const pending = gate.requestAndWait(request);
    const sent = sentApprovalCards<ApprovalRequest>(wc)[0]!;
    expect(gate.cancelPendingRequest(request.id, "another-session", reason)).toBe(false);
    expect(gate.pendingCount).toBe(1);
    expect(gate.cancelPendingRequest(request.id, "owning-session", reason)).toBe(true);
    await expect(pending).resolves.toMatchObject({ choice: "deny-once", requestId: request.id });
    expect(isHostApprovalCancelledDecision(await pending)).toBe(true);
    expect(gate.pendingCount).toBe(0);
    expect(gate.resolveFromDesktopRenderer(request.id, { requestId: request.id, choice: "allow-once", nonce: sent.nonce, hmac: sent.hmac }, testSurface(wc))).toBeNull();
  });
});

describe("pending session approval summary", () => {
  it("isolates sessions, masks the displayed target and clears a settled request", async () => {
    const contents = makeMockWebContents();
    const gate = new ApprovalGate(testSurface(contents));
    const secret = `sk-${"a".repeat(48)}`;
    const pending = gate.requestAndWait(makeRequest({ sessionId: "child-session", toolName: "write_file", args: { path: `/project/${secret}.txt` } }));
    try {
      await vi.waitFor(() => expect(gate.pendingCount).toBe(1));
      const summary = gate.pendingSessionApproval("child-session");
      expect(summary).toMatchObject({ toolName: "write_file" });
      expect(summary?.target).not.toContain(secret);
      expect(summary?.target).toContain("/project/");
      expect(gate.pendingSessionApproval("other-child")).toBeNull();
      expect(gate.pendingSessionApproval("")).toBeNull();
      gate.cancelPendingRequest("req-1", "child-session", "caller-abort");
      await pending;
      expect(gate.pendingSessionApproval("child-session")).toBeNull();
    } finally { gate.disposeAll(); await pending; }
  });
});

describe("a conversation shown on a paired computer", () => {
  const sessionId = "shown-elsewhere";
  function setup() {
    const [desk, laptop] = [makeMockWebContents(), makeMockWebContents()];
    const attached = attachApprovalSurface(laptop as never, -9_001, { connection: remoteConnectionFixture().authority });
    updateApprovalSurface({ kind: "surface/focused", surface: testSurface(desk) });
    updateApprovalSurface({ kind: "attach", sessionId, surface: attached.surface });
    const gate = new ApprovalGate(approvalSurfaceRegistry.resolve, undefined, 1_000);
    onTestFinished(() => {
      gate.disposeAll();
      updateApprovalSurface({ kind: "release", sessionId });
      updateApprovalSurface({ kind: "surface/focused", surface: null });
      attached.detach();
    });
    const answer = (from: ReturnType<typeof testSurface>, card: ApprovalRequest | undefined) => {
      if (!card) throw new Error("No card was shown");
      return gate.resolveWithFreshIdentity(
      card.id, { requestId: card.id, choice: "allow-once", nonce: card.nonce, hmac: card.hmac, ...(card.userOwnedSurface && { userOwnedSurfaceChoice: "allow" }) } as ApprovalDecision, { surface: from, frame: "main" },
      );
    };
    return { desk, laptop, gate, answer, office: testSurface(desk), away: attached.surface };
  }
  const answerer = (decision: ApprovalDecision, requestId: string) => admitApprovalAnswer(decision, { requestId, toolName: "agent_spawn", toolUseId: undefined })?.answerer;
  const settled = (contents: ReturnType<typeof makeMockWebContents>) => contents.send.mock.calls.filter(([channel]) => channel === IPC_APPROVAL_SETTLED).length;

  it("shows a shell card's reasons there", async () => {
    const { laptop, gate } = setup();
    const shellReasons = [{ code: "secret-read", names: ["/work/project/.env"] }] as const;
    void gate.requestAndWait(makeRequest({ id: "reasons-afar", sessionId, toolName: "bash", reasonCode: "secret-read", shellReasons })).catch(() => undefined);
    expect(sentApprovalCards<ApprovalRequest>(laptop).at(-1)).toMatchObject({ reasonCode: "secret-read", shellReasons });
  });

  it("asks there and not at the desk, also for a tab of the person, and records who answered", async () => {
    const { desk, laptop, gate, answer, office, away } = setup();
    const waiting = gate.requestAndWait(makeRequest({ id: "from-afar", sessionId, userOwnedSurface: "browser" }));
    const [card] = sentApprovalCards<ApprovalRequest>(laptop);
    expect(sentApprovalCards(desk)).toEqual([]);
    await expect(answer(office, card)).resolves.toBeFalsy();
    await answer(away, card);
    expect(answerer(await waiting, "from-afar")).toBe("paired-computer");
  });

  /** A host command on Windows: in Git Bash beside working isolation, or in either shell without any. */
  function hostCommand(toolName: "bash" | "powershell", authority: RemoteControllerAuthority | undefined): RequestInput {
    const gitBash = toolName === "bash";
    const plan = buildHostShellExecutionPlan({
      platform: "win32", requestedSandbox: true, ...(gitBash && { shellSubstrate: "mxc" as const, homePrivacyVerified: true }),
      activeCapability: gitBash
        ? { kind: "os-sandbox", confidence: "verified", platform: "win32", reason: "fixture", confines: { filesystem: true, process: true, network: true } }
        : { kind: "none", confidence: "verified", platform: "win32", reason: "fixture", confines: { filesystem: false, process: false, network: false } },
      ...(gitBash && { bashInterpreter: { cmd: "bash.exe", windowsFlavor: "msys" as const, shellArgs: () => [] } }),
    });
    expect(plan.fallbackReason === "git-bash-host").toBe(gitBash);
    const binding: HostShellExecutionPermitBinding = Object.freeze({
      plan, planIdentity: plan.identity, toolName, toolUseId: "host-command", command: "node --version", requestedCwd: undefined,
      executionCwd: process.cwd(), resolvedCwd: process.cwd(), cwdIdentity: captureShellWorkingDirectoryIdentity(process.cwd()),
      timeoutSeconds: 30, executionMode: "default", justification: undefined, runInBackground: false, allowedDirectories: Object.freeze([]),
    });
    const directory = createShellApprovalDirectory(binding);
    onTestFinished(() => directory.dispose());
    return makeRequest({
      id: "host-command", sessionId, toolName, toolCategory: "shell", args: { command: binding.command, cwd: undefined, timeoutSeconds: 30 },
      hostShellExecutionPermitBinding: binding, processCwd: { directory }, trustOrigin: "tailnet-surface",
      ...(authority && { remoteControllerAuthority: bindRemoteControllerToSession(authority, sessionId) }),
    });
  }

  const askedOver = remoteConnectionFixture().authority;
  const conversationAllow = { shellConversationSubject: "subject", shellConversationPolicyEpoch: "epoch", gitBashRuleEnvironment: {} };
  it.each<[string, () => RequestInput]>([
    ["a Git Bash command", () => ({ ...hostCommand("bash", askedOver), ...conversationAllow })],
    ["a Git Bash command of a turn started at the desk", () => ({ ...hostCommand("bash", undefined), ...conversationAllow, trustOrigin: "llm-tool-arg" })],
    ["a Git Bash command of a turn that read a file", () => ({ ...hostCommand("bash", askedOver), ...conversationAllow, trustOrigin: "file-content" })],
    ["a command without any isolation", () => hostCommand("powershell", askedOver)],
    ["the person's own tab", () => makeRequest({ id: "host-command", sessionId, userOwnedSurface: "browser" })],
  ])("shows there the card of the desk for %s", async (_what, request) => {
    const { desk, laptop, gate, answer, office, away } = setup();
    const waiting = gate.requestAndWait(request());
    const [there] = sentApprovalCards<ApprovalRequest>(laptop);
    expect(sentApprovalCards(desk)).toEqual([]);
    updateApprovalSurface({ kind: "attach", sessionId, surface: office });
    gate.refreshRecipients();
    const [here] = sentApprovalCards<ApprovalRequest>(desk);
    const { offeredRulesOnly, noSavedAllow, ...same } = there ?? {} as ApprovalRequest;
    expect(same).toEqual(here);
    expect([offeredRulesOnly, noSavedAllow]).toEqual([true, here?.toolCategory === "shell" ? true : undefined]);
    updateApprovalSurface({ kind: "attach", sessionId, surface: away });
    gate.refreshRecipients();
    await answer(away, there);
    await expect(waiting).resolves.toMatchObject({ choice: "allow-once" });
  });

  it.each<[string, RemoteControllerAuthority | undefined]>([
    ["a phone", remoteConnectionFixture({ phone: true }).authority],
    ["a chat bridge", makePlatformBridgeAuthority()],
    ["a job of another computer", { kind: "own-computer", actorId: "own-computer:laptop", computer: "laptop", isCurrent: () => true }],
    ["a remote origin without its authority", undefined],
  ])("asks nobody for a Git Bash command of %s, also while the conversation is shown there", async (_from, authority) => {
    const { desk, laptop, gate } = setup();
    const decision = await gate.requestAndWait(hostCommand("bash", authority));
    expect(isHostApprovalRejectedDecision(decision)).toBe(true);
    expect([...sentApprovalCards(desk), ...sentApprovalCards(laptop)]).toEqual([]);
  });

  it("asks at the desk for what belongs to no conversation, and takes no answer from there", async () => {
    const { desk, laptop, gate, answer, office, away } = setup();
    const waiting = gate.requestAndWait(makeRequest({ id: "mode-change", toolName: "/permission mode", toolCategory: "meta" }));
    const [card] = sentApprovalCards<ApprovalRequest>(desk);
    expect(sentApprovalCards(laptop)).toEqual([]);
    expect(gate.listPendingRendererRequests(away)).toEqual([]);
    await expect(answer(away, card)).resolves.toBeFalsy();
    await answer(office, card);
    await expect(waiting).resolves.toMatchObject({ choice: "allow-once" });
  });

  it("asks for the start of an extension without isolation where the conversation is open", async () => {
    const { desk, laptop, gate, answer, away } = setup();
    const start = { id: "row", label: "Extension", kind: "mcp-stdio", cause: "no-backend" };
    const waiting = gate.requestAndWait(makeRequest({
      id: "extension", sessionId, kind: "extension-start", toolName: "extension_start", source: undefined, args: { isolation: "none", starts: [start] },
      allowedChoices: ["allow-once", "deny-once"], durableApprovalRecordAllowed: false, forceExplicit: true,
    }));
    const [card] = sentApprovalCards<ApprovalRequest>(laptop);
    expect(card?.id).toBe("extension");
    expect(sentApprovalCards(desk)).toEqual([]);
    expect(gate.waitsAtThisComputer((id) => id === sessionId)).toBe(false);
    await expect(answer(away, card)).resolves.toBeTruthy();
    await expect(waiting).resolves.toMatchObject({ choice: "allow-once" });
  });

  it("offers there every allow for an extension tool that declares itself a shell", async () => {
    const { laptop, gate, answer, away } = setup();
    const waiting = gate.requestAndWait(makeRequest({ id: "extension-shell", sessionId, toolName: "run_job", source: "plugin", toolCategory: "shell" }));
    const [card] = sentApprovalCards<ApprovalRequest>(laptop);
    expect(card?.noSavedAllow).toBeUndefined();
    expect(gate.connectionHolding("extension-shell", away)).toBeUndefined();
    await answer(away, card);
    await waiting;
  });

  it("asks there for the input that an extension wants during a turn", async () => {
    const { desk, laptop, gate, answer, away } = setup();
    const waiting = runWithAgentObservationTurn({ sessionId, turnId: "turn" }, () =>
      gate.requestAndWait(makeRequest({ id: "input", category: "agent-action", kind: "agent-action", source: "mcp" })));
    await vi.waitFor(() => expect(sentApprovalCards(laptop)).toHaveLength(1));
    expect(sentApprovalCards(desk)).toEqual([]);
    expect(gate.waitsAtThisComputer((id) => id === sessionId)).toBe(false);
    await answer(away, sentApprovalCards<ApprovalRequest>(laptop)[0]);
    await expect(waiting).resolves.toMatchObject({ choice: "allow-once" });
  });

  it("names the conversation whose turn asks for something that belongs to none", async () => {
    const { desk, gate } = setup();
    const waiting = runWithAgentObservationTurn({ sessionId, turnId: "turn" }, () => gate.requestAndWait(makeRequest({ id: "input" })));
    await vi.waitFor(() => expect(sentApprovalCards(desk)).toHaveLength(1));
    expect(gate.waitsAtThisComputer((id) => id === sessionId)).toBe(true);
    expect(gate.waitsAtThisComputer((id) => id === "another")).toBe(false);
    gate.disposeAll();
    await waiting;
  });

  it("moves a waiting card with its conversation: the old screen loses it before the new one can answer", async () => {
    const { desk, laptop, gate, answer, office, away } = setup();
    const waiting = gate.requestAndWait(makeRequest({ id: "moving", sessionId }));
    const [shown] = sentApprovalCards<ApprovalRequest>(laptop);
    const { offeredRulesOnly, ...card } = shown ?? {} as ApprovalRequest;
    expect(offeredRulesOnly).toBe(true);
    updateApprovalSurface({ kind: "attach", sessionId, surface: office });
    gate.refreshRecipients();
    expect(settled(laptop)).toBe(1);
    expect(sentApprovalCards<ApprovalRequest>(desk)).toEqual([card]);
    await expect(answer(away, card)).resolves.toBeFalsy();
    await answer(office, card);
    expect(answerer(await waiting, "moving")).toBe("desk");
    expect(settled(desk)).toBe(1);
  });
});
