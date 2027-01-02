import { COMMAND_LINE, COMMAND_LINE_ALLOW } from "../../__tests__/support/turn-start.js";
import { testSurface } from "../../__tests__/support/approval-surface.js";
import { collectPermissionEvents } from "../../__tests__/support/permission-events.js";
// The egress ask on the approval dock: the `egress-host` request shape the gate accepts, the answers it honours (desktop window, allow-once, a scope the card offered) and how the requester maps them back (egress-approval.ts).
import { registerRunSession, __resetRunGrantsForTest } from "../run-grants.js";
import { beforeEach, describe, expect, it, vi, onTestFinished } from "vitest";
import { answeredApprovalDecision, answeringRequestAndWait } from "../../__tests__/support/answering-approval-gate.js";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PermissionManager, type ReviewerDispatchResult } from "../permission-manager.js";

import { ApprovalGate, type ApprovalRequest, type ApprovalRequestInput } from "../approval-gate.js";
import { createApprovalGateEgressRequester as createRequester, EGRESS_APPROVAL_DENY_REASONS } from "../egress-approval.js";
import type { EgressShellApprovalRequest } from "../egress-ask.js";
import { openCommandClock } from "../../tools/executor-ceiling.js";
import { sentApprovalCards } from "../../__tests__/test-helpers.js";
import { bindRemoteControllerToSession } from "../../shared/chat-origin.js";

let permissionManager: PermissionManager;
beforeEach(() => {
  permissionManager = new PermissionManager(join(tmpdir(), `egress-policy-${randomUUID()}.json`));
  permissionManager.setMode("strict");
});
function createApprovalGateEgressRequester(gate: Pick<ApprovalGate, "requestAndWait">) {
  return createRequester(gate, permissionManager);
}

function makeWebContents() {

  return { send: vi.fn(), isDestroyed: vi.fn(() => false) };
}

function makeGate() {
  const wc = makeWebContents();

  const gate = new ApprovalGate(testSurface(wc), undefined, 5_000);
  return { wc, gate };
}

const egressRequest = (overrides: Partial<EgressShellApprovalRequest> = {}): EgressShellApprovalRequest => ({
  origin: "shell",
  sessionId: "session-1",
  toolName: "bash",
  toolUseId: "toolu_1",
  destination: { host: "github.com", port: 443 },
  scopes: ["once", "session", "project", "always"],
  network: "public",
  abortSignal: undefined,
  ...overrides,
});

function lastCard(wc: ReturnType<typeof makeWebContents>): ApprovalRequest {
  const cards = sentApprovalCards<ApprovalRequest>(wc);
  const card = cards.at(-1);
  if (card === undefined) throw new Error("no approval card was sent");
  return card;
}

async function cardSent(wc: ReturnType<typeof makeWebContents>): Promise<ApprovalRequest> {
  await vi.waitFor(() => expect(sentApprovalCards(wc).length).toBeGreaterThan(0));
  return lastCard(wc);
}

describe("egress-host approval requests", () => {
  it("binds a remote shell's desk answer to the live controller", async () => {
    const { wc, gate } = makeGate();
    const requestAndWait = vi.spyOn(gate, "requestAndWait");
    let ownerObserved = true;
    const refreshCurrent = vi.fn(async () => ownerObserved);
    const authority = bindRemoteControllerToSession({
      kind: "tailnet-controller",
      actorId: "tailnet:controller-digest",
      pairedShare: { pairingId: "pairing", pairingEpoch: 1, shareId: "share", shareEpoch: 1, scope: "scope" },
      pairedShareGuard: { isCurrent: () => true, refreshCurrent },
    }, "session-1");
    const answer = createApprovalGateEgressRequester(gate)(egressRequest({
      permissionContext: { remoteControllerAuthority: authority },
    }));
    const card = await cardSent(wc);
    expect(gate.hasConversationInputHold(testSurface(wc), id => id === "session-1")).toBe(true);
    expect(requestAndWait).toHaveBeenCalledWith(expect.objectContaining({
      remoteControllerOrigin: "tailnet-controller", remoteControllerAuthority: authority,
    }));
    expect(card).not.toHaveProperty("remoteControllerAuthority");
    ownerObserved = false;
    await gate.resolveWithFreshIdentity(card.id, {
      requestId: card.id, choice: "allow-once", egressScope: "always", nonce: card.nonce, hmac: card.hmac,
    }, { surface: testSurface(wc), frame: "main" });
    expect(refreshCurrent).toHaveBeenCalledOnce();
    await expect(answer).resolves.toEqual({ allow: false, outcome: "controller-revoked" });
  });

  it("sends the card with the destination and the offered scopes, as the gate's egress-host card", async () => {
    const { wc, gate } = makeGate();
    const answer = createApprovalGateEgressRequester(gate)(egressRequest());
    const card = await cardSent(wc);
    expect(card).toMatchObject({
      kind: "egress-host",
      category: "tool",
      toolName: "bash",
      args: { host: "github.com", port: 443 },
      allowedChoices: ["allow-once", "deny-once"],
      egressHost: { host: "github.com", port: 443, rule: "Network(github.com:443)", scopes: ["once", "session", "project", "always"], network: "public" },
      sessionId: "session-1",
    });
    gate.resolveFromDesktopRenderer(card.id, {
      requestId: card.id, choice: "allow-once", egressScope: "project", nonce: card.nonce, hmac: card.hmac,
    }, testSurface(wc));
    await expect(answer).resolves.toEqual({ allow: true, scope: "project" });
  });

  // Owner 2026-10-25: the card names the host rule "Always deny" stores, and where a project rule would be saved.
  it("carries the exact host rule and, when This project is offered, the project directory", async () => {
    const { wc, gate } = makeGate();
    void createApprovalGateEgressRequester(gate)(egressRequest({ workspaceRoot: "/srv/project" }));
    expect((await cardSent(wc)).egressHost).toMatchObject({ rule: "Network(github.com:443)", projectCwd: "/srv/project" });
    const local = makeGate();
    void createApprovalGateEgressRequester(local.gate)(egressRequest({ destination: { host: "127.0.0.1", port: 8080 }, scopes: ["once", "session"], network: "local", workspaceRoot: "/srv/project" }));
    const card = await cardSent(local.wc);
    expect(card.egressHost?.rule).toBeNull();
    expect(card.egressHost).not.toHaveProperty("projectCwd");
  });

  it("a yes, once, on a card asked by name covers an address that stays unchecked, and no longer answer does", async () => {
    for (const [byName, egressScope, covers] of [[true, "once", true], [true, "session", false], [false, "once", false]] as const) {
      const { wc, gate } = makeGate();
      const answer = createApprovalGateEgressRequester(gate)(egressRequest(byName ? { byName } : {}));
      const card = await cardSent(wc);
      expect(card.egressHost?.mayBeUnchecked).toBe(byName ? true : undefined);
      gate.resolveFromDesktopRenderer(card.id, { requestId: card.id, choice: "allow-once", egressScope, nonce: card.nonce, hmac: card.hmac }, testSurface(wc));
      await expect(answer).resolves.toEqual({ allow: true, scope: egressScope, ...(covers ? { coversUnchecked: true } : {}) });
    }
  });

  it("denies when the person denies", async () => {
    const { wc, gate } = makeGate();
    const answer = createApprovalGateEgressRequester(gate)(egressRequest());
    const card = await cardSent(wc);
    gate.resolveFromDesktopRenderer(card.id, { requestId: card.id, choice: "deny-once", nonce: card.nonce, hmac: card.hmac }, testSurface(wc));
    await expect(answer).resolves.toEqual({ allow: false, reason: EGRESS_APPROVAL_DENY_REASONS.denied, humanDenied: true });
  });

  it("ignores an allow from outside the desktop window and keeps the card pending for the desktop", async () => {
    const capture = collectPermissionEvents();
    onTestFinished(capture.restore);
    const { wc, gate } = makeGate();
    const answer = createApprovalGateEgressRequester(gate)(egressRequest());
    const card = await cardSent(wc);
    let settled = false;
    void answer.then(() => { settled = true; });
    expect(gate.resolve(card.id, {
      requestId: card.id, choice: "allow-once", egressScope: "always", nonce: card.nonce, hmac: card.hmac,
    })).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(settled).toBe(false);
    expect(capture.events).toContainEqual(expect.objectContaining({ event: "approval_native_desktop_required", requestId: card.id }));
    gate.resolveFromDesktopRenderer(card.id, {
      requestId: card.id, choice: "allow-once", egressScope: "once", nonce: card.nonce, hmac: card.hmac,
    }, testSurface(wc));
    await expect(answer).resolves.toEqual({ allow: true, scope: "once" });
  });

  it("ignores a deny from outside the desktop window too: only the desktop answers an egress ask", async () => {
    const capture = collectPermissionEvents();
    onTestFinished(capture.restore);
    const { wc, gate } = makeGate();
    const answer = createApprovalGateEgressRequester(gate)(egressRequest());
    const card = await cardSent(wc);
    let settled = false;
    void answer.then(() => { settled = true; });
    expect(gate.resolve(card.id, { requestId: card.id, choice: "deny-once", nonce: card.nonce, hmac: card.hmac })).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(settled).toBe(false);
    expect(capture.events).toContainEqual(expect.objectContaining({ event: "approval_native_desktop_required", requestId: card.id }));
    gate.resolveFromDesktopRenderer(card.id, {
      requestId: card.id, choice: "allow-once", egressScope: "session", nonce: card.nonce, hmac: card.hmac,
    }, testSurface(wc));
    await expect(answer).resolves.toEqual({ allow: true, scope: "session" });
  });

  it("refuses an allow with a scope the card did not offer, or without one", async () => {
    const capture = collectPermissionEvents();
    onTestFinished(capture.restore);
    for (const scope of ["always", undefined] as const) {
      const { wc, gate } = makeGate();
      const answer = createApprovalGateEgressRequester(gate)(egressRequest({ scopes: ["once", "session"] }));
      const card = await cardSent(wc);
      const decision = {
        requestId: card.id,
        choice: "allow-once" as const,
        ...(scope === undefined ? {} : { egressScope: scope }),
        nonce: card.nonce,
        hmac: card.hmac,
      };
      gate.resolveFromDesktopRenderer(card.id, decision, testSurface(wc));
      await expect(answer).resolves.toEqual({ allow: false, reason: EGRESS_APPROVAL_DENY_REASONS.rejected, settledRefusal: true });
      expect(capture.events).toContainEqual(expect.objectContaining({ event: "approval_egress_scope_rejected", requestId: card.id }));
    }
  });

  it("refuses allow-session even with an offered scope", async () => {
    const { wc, gate } = makeGate();
    const answer = createApprovalGateEgressRequester(gate)(egressRequest());
    const card = await cardSent(wc);
    gate.resolveFromDesktopRenderer(card.id, {
      requestId: card.id, choice: "allow-session", egressScope: "session", nonce: card.nonce, hmac: card.hmac,
    }, testSurface(wc));
    await expect(answer).resolves.toMatchObject({ allow: false });
  });

  it("ends the ask when the call is aborted", async () => {
    const { wc, gate } = makeGate();
    const controller = new AbortController();
    const answer = createApprovalGateEgressRequester(gate)(egressRequest({ abortSignal: controller.signal }));
    await cardSent(wc);
    controller.abort();
    await expect(answer).resolves.toMatchObject({ allow: false });
  });

  it("rejects a malformed egress-host request outright", async () => {
    const { gate } = makeGate();
    const base: ApprovalRequestInput = {
      id: "egress-bad",
      category: "tool",
      kind: "egress-host",
      toolName: "bash",
      args: { host: "github.com", port: 443 },
      reason: "test",
      createdAt: Date.now(),
      allowedChoices: ["allow-once", "deny-once"],
      durableApprovalRecordAllowed: false,
      forceExplicit: true,
      egressHost: { host: "github.com", port: 443, rule: "Network(github.com:443)", scopes: ["once"], network: "public" },
    };
    await expect(gate.requestAndWait({ ...base, egressHost: undefined })).rejects.toThrow(/needs egressHost/u);
    await expect(gate.requestAndWait({ ...base, egressHost: { host: "github.com", port: 443, rule: "Network(github.com:443)", scopes: [], network: "public" } }))
      .rejects.toThrow(/needs egressHost/u);
    await expect(gate.requestAndWait({ ...base, egressHost: { host: "github.com", port: 443, rule: "Network(github.com:443)", scopes: ["once"], network: "lan" as never } }))
      .rejects.toThrow(/names its network/u);
    await expect(gate.requestAndWait({
      ...base, egressHost: { host: "127.0.0.1", port: 8080, rule: null, scopes: ["once", "project"], network: "local" },
    })).rejects.toThrow(/never offered a persistent scope/u);
    await expect(gate.requestAndWait({
      ...base, egressHost: { host: "intranet.corp.test", port: 443, rule: "Network(intranet.corp.test:443)", scopes: ["once", "always"], network: "unverified" },
    })).rejects.toThrow(/never offered a persistent scope/u);
    await expect(gate.requestAndWait({ ...base, allowedChoices: ["allow-once", "allow-always", "deny-once"] }))
      .rejects.toThrow(/exactly allow-once and deny-once/u);
    await expect(gate.requestAndWait({ ...base, durableApprovalRecordAllowed: true }))
      .rejects.toThrow(/never recorded/u);
    await expect(gate.requestAndWait({ ...base, kind: undefined }))
      .rejects.toThrow(/only valid on an egress-host request/u);

  });
});

describe("shell egress uses the common decision pipeline", () => {
  function reviewerEvidence(level: "low" | "medium" | "high", outcome: "fresh" | "error" = "fresh"): ReviewerDispatchResult {
    return { verdict: { level, reason: "Destination review." }, outcome, cacheReason: "miss-not-found", judge: { judged: false, skip: "judge-off" } };
  }

  it("uses a normal destination card after an unanchored HIGH review", async () => {
    permissionManager.setMode("auto");
    const review = vi.spyOn(permissionManager, "dispatchReviewer").mockResolvedValue(reviewerEvidence("high"));
    const resolve = vi.spyOn(permissionManager, "resolveReviewedPermission");
    const gate = { requestAndWait: vi.fn(async (request: ApprovalRequestInput) => ({ requestId: request.id, choice: "deny-once" as const })) };
    await expect(createRequester(gate, permissionManager)(egressRequest())).resolves.toMatchObject({ allow: false });
    expect(review).toHaveBeenCalledOnce();
    expect(resolve).toHaveBeenCalledOnce();
    expect(resolve.mock.results[0]?.value).toMatchObject({ decision: "ask", reasonCode: "reviewer-human-required" });
    expect(resolve.mock.results[0]?.value.pipelineRequest.rationaleAvailable).not.toBe(true);
    expect(resolve.mock.results[0]?.value.forceModal).not.toBe(true);
    expect(gate.requestAndWait).toHaveBeenCalledOnce();
    expect(gate.requestAndWait.mock.calls[0][0]).toMatchObject({ kind: "egress-host", reviewerVerdict: { level: "high" } });
  });

  it("reviews a headless destination before permitting one connection", async () => {
    permissionManager.setMode("auto");
    const review = vi.spyOn(permissionManager, "dispatchReviewer").mockResolvedValue(reviewerEvidence("medium"));
    const { gate, wc } = makeGate();
    await expect(createRequester(gate, permissionManager)(egressRequest({ headless: true, approvalSurface: "unavailable" }))).resolves.toEqual({ allow: true, scope: "once", oneConnection: true });
    expect(review).toHaveBeenCalledOnce();
    expect(review.mock.calls[0][1].finalInput).toEqual({ url: "https://github.com:443/", network: "public" });
    expect(review.mock.calls[0][3]?.lane).toBe("headless");
    expect(sentApprovalCards(wc)).toEqual([]);
  });

  for (const result of ["high", "error"] as const) {
    it(`denies headless ${result} fallback with no-retry text`, async () => {
      permissionManager.setMode("auto");
      const review = vi.spyOn(permissionManager, "dispatchReviewer").mockResolvedValue(reviewerEvidence("high", result === "error" ? "error" : "fresh"));
      const { gate, wc } = makeGate();
      await expect(createRequester(gate, permissionManager)(egressRequest({ headless: true }))).resolves.toEqual({ allow: false, reason: "Nobody can approve this request; do not retry." });
      expect(review).toHaveBeenCalledOnce();
      expect(sentApprovalCards(wc)).toEqual([]);
    });
  }

  it("allow mode does not bypass an explicit shell-network deny", async () => {
    permissionManager.setMode("allow");
    permissionManager.setRules([{ pattern: "sandbox_network", action: "deny", source: "builtin" }]);
    const { gate, wc } = makeGate();
    await expect(createRequester(gate, permissionManager)(egressRequest())).resolves.toEqual({ allow: false, reason: "sandbox_network" });
    expect(sentApprovalCards(wc)).toEqual([]);
  });

  it("a run started with Allow on the command line connects only where a rule already allows it", async () => {
    permissionManager.setMode("allow");
    const { gate, wc } = makeGate();
    const nobody = { approvalSurface: "unavailable" as const };
    const ask = (permissionContext: EgressShellApprovalRequest["permissionContext"]) => createRequester(gate, permissionManager)(egressRequest({ ...nobody, permissionContext }));
    await expect(ask({ start: COMMAND_LINE })).resolves.toMatchObject({ allow: true });
    await expect(ask({ start: COMMAND_LINE_ALLOW })).resolves.toEqual({ allow: false, reason: "Nobody can approve this request; do not retry." });
    permissionManager.setRules([{ pattern: "Network(github.com:443)", action: "allow" }]);
    await expect(ask({ start: COMMAND_LINE_ALLOW })).resolves.toMatchObject({ allow: true });
    expect(sentApprovalCards(wc)).toEqual([]);
  });

  it("a shell request without a policy manager fails clearly", async () => {
    const { gate } = makeGate();
    await expect(createRequester(gate)(egressRequest())).rejects.toThrow("Shell egress requires a permission manager");
  });
});

describe("shell egress human fallback termination", () => {
  it("returns no-retry text when an owner-away wait ends without an approver", async () => {
    const gate = { requestAndWait: vi.fn(async (request: ApprovalRequestInput) => ({ requestId: request.id, choice: "deny-once" as const, rememberPattern: "Nobody can approve this request; do not retry." })) };
    await expect(createRequester(gate, permissionManager)(egressRequest({ permissionContext: { start: COMMAND_LINE } }))).resolves.toEqual({ allow: false, reason: "Nobody can approve this request; do not retry.", settledRefusal: true });
    expect(gate.requestAndWait).toHaveBeenCalledWith(expect.objectContaining({ ownerUnattended: true }));
  });

  it("reports a recordless shell deny as a host refusal when the policy epoch changes", async () => {
    const before = permissionManager.getPolicyEpoch();
    const gate = { requestAndWait: vi.fn(async (request: ApprovalRequestInput) => {
      permissionManager.setRules([{ pattern: "Network(github.com:443)", action: "deny" }]);
      return { requestId: request.id, choice: "deny-once" as const };
    }) };
    await expect(createRequester(gate, permissionManager)(egressRequest())).resolves.toEqual({ allow: false, reason: EGRESS_APPROVAL_DENY_REASONS.rejected, settledRefusal: true });
    expect(permissionManager.getPolicyEpoch()).not.toBe(before);
  });

  it.each(["allow-once", "deny-once"] as const)("refuses a %s the gate settled for another card as a host failure, never as the person's answer", async (choice) => {
    const request = egressRequest();
    const gate = { requestAndWait: vi.fn(async () => answeredApprovalDecision({ choice, ...(choice === "allow-once" ? { egressScope: "once" as const } : {}) }, "desk", request.toolName)) };
    await expect(createRequester(gate, permissionManager)(request)).resolves.toEqual({
      allow: false, reason: "Approval answer does not match the pending request", recheckRefusal: { kind: "recheck-failed" },
    });
  });

  it("reports a card cancelled after the policy changed as cancelled, not as a policy change", async () => {
    const { gate, wc } = makeGate();
    const controller = new AbortController();
    const answer = createRequester(gate, permissionManager)(egressRequest({ abortSignal: controller.signal }));
    await cardSent(wc);
    permissionManager.setMode("strict");
    controller.abort(new Error("turn stopped"));
    await expect(answer).resolves.toEqual({ allow: false, reason: "network approval was cancelled" });
  });

  it("reports a card that times out after the policy changed as timed out", async () => {
    const wc = makeWebContents();
    const gate = new ApprovalGate(testSurface(wc), undefined, 50);
    const answer = createRequester(gate, permissionManager)(egressRequest());
    await cardSent(wc);
    permissionManager.setMode("strict");
    await expect(answer).resolves.toEqual({ allow: false, reason: "nobody answered the question about github.com", settledRefusal: true, unanswered: "person" });
  });

  it("opens no card once the command has waited its full time for answers, and says so", async () => {
    const answered = vi.fn(answeringRequestAndWait((request: ApprovalRequestInput) => ({ requestId: request.id, choice: "allow-once" as const, egressScope: "once" as const })));
    const ask = (waitMs: number) => {
      const { clock, approvalWait } = openCommandClock();
      const limit = clock.limit(60_000, () => {}, waitMs);
      onTestFinished(limit.stop);
      return createRequester({ requestAndWait: answered }, permissionManager)(egressRequest({ toolApprovalWait: approvalWait }));
    };
    await expect(ask(999)).resolves.toEqual({ allow: false, settledRefusal: true, unanswered: "wait-used-up",
      reason: "this command has already waited 15 minutes for answers, so Ave did not ask about github.com" });
    expect(answered).not.toHaveBeenCalled();
    await expect(ask(60_000)).resolves.toMatchObject({ allow: true });
    expect(answered).toHaveBeenCalledOnce();
  });

  // The one rule for answered cards (pending-answer-policy.ts): a sibling stage's "Allow for this run" leaves the answer standing.
  it("keeps an allow answered while a sibling stage saved a run rule, and refuses it when the destination is denied meanwhile", async () => {
    try {
      registerRunSession("work-board:7#run-a", "sibling-stage-session", { stageId: "build", stageName: "Build", lane: "attended" });
      const answered = (during: () => void) => createRequester({ requestAndWait: answeringRequestAndWait((request: ApprovalRequestInput) => {
        during();
        return { requestId: request.id, choice: "allow-once" as const, egressScope: "session" as const };
      }) }, permissionManager)(egressRequest());
      const before = permissionManager.getPolicyEpoch();
      await expect(answered(() => permissionManager.addRunRule("sibling-stage-session", "Bash(npm test)"))).resolves.toEqual({ allow: true, scope: "session" });
      expect(permissionManager.getPolicyEpoch()).not.toBe(before);
      // A deny rule for the destination is a saved rule: any change of that kind still refuses the answer.
      await expect(answered(() => {
        permissionManager.addRunRule("sibling-stage-session", "Bash(npm run build)");
        permissionManager.setRules([{ pattern: "Network(example.com:443)", action: "deny" }]);
      })).resolves.toEqual({ allow: false, reason: "Permission policy changed during network approval." });
    } finally {
      __resetRunGrantsForTest();
    }
  });

  it("still refuses an allow answered after the policy changed under the card", async () => {
    const gate = { requestAndWait: answeringRequestAndWait((request: ApprovalRequestInput) => {
      permissionManager.setMode("auto");
      return { requestId: request.id, choice: "allow-once" as const, egressScope: "session" as const };
    }) };
    await expect(createRequester(gate, permissionManager)(egressRequest())).resolves.toEqual({ allow: false, reason: "Permission policy changed during network approval." });
  });
});
