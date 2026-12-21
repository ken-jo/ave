import { testSurface } from "../../__tests__/support/approval-surface.js";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { t } from "../../i18n/runtime.js";
import { makeMockWebContents, sentApprovalCards } from "../../__tests__/test-helpers.js";
import { ApprovalGate, type ApprovalDecision, type ApprovalRequest, type ApprovalRequestInput } from "../approval-gate.js";
import { RULE_PROVENANCE } from "../decision-provenance.js";
import { NO_APPROVER_MESSAGE } from "../decision-pipeline.js";
import { buildPermissionEvaluationContext } from "../evaluation-context.js";
import type { UserOwnedSurface, UserOwnedSurfaceChoice } from "../../shared/permissions-events.js";
import { PermissionManager, type PermissionCheckResult } from "../permission-manager.js";
import { PermissionTestResources } from "./test-resources.js";
import { resolveUserOwnedSurfaceApproval } from "../../tools/pipeline/user-owned-surface.js";
import { standingAnswer } from "../../__tests__/support/standing-answer.js";
import { standingAnswerFor } from "../pending-answer-policy.js";

const gates: ApprovalGate[] = [];
const resources = new PermissionTestResources();
afterEach(async () => {
  for (const gate of gates.splice(0)) gate.disposeAll();
  await resources.cleanup();
});

function subject(surface: UserOwnedSurface = "browser", overrides: Partial<ApprovalRequestInput> = {}) {
  const contents = makeMockWebContents();
  const gate = new ApprovalGate(testSurface(contents));
  gates.push(gate);
  const request: ApprovalRequestInput = {
    id: "surface-action", category: "tool", toolName: "surface_action", toolCategory: "write", source: "builtin",
    sessionId: "conversation", args: { action: "one action" }, reason: "Continue the requested task", createdAt: Date.now(),
    userOwnedSurface: surface, ...overrides,
  };
  const observer = vi.fn();
  gate.observePending({ onPending: observer, onSettled: vi.fn() });
  const pending = gate.requestAndWait(request);
  const card = sentApprovalCards<ApprovalRequest>(contents)[0];
  const answer = (extra: Partial<ApprovalDecision> = {}) => ({ requestId: request.id, choice: "allow-once" as const, nonce: card?.nonce, hmac: card?.hmac, userOwnedSurfaceChoice: "ask" as const, ...extra });
  return { gate, contents, request, pending, card, observer, answer };
}

describe("authenticated user-owned surface choices", () => {
  it.each(["browser", "host-terminal"] as const)("issues one-use native receipts for every %s choice", async (surface) => {
    for (const choice of ["allow", "auto", "ask"] as const) {
      const f = subject(surface);
      expect(f.card).toMatchObject({ userOwnedSurface: surface, requireExplicit: true, exactRecordAllowed: false, persistentAllowAllowed: false, allowedChoices: ["allow-once", "deny-once"] });
      expect(f.card?.shellRule).toBeUndefined();
      expect(f.observer).not.toHaveBeenCalled();
      expect(f.gate.hasConversationInputHold(testSurface(f.contents), id => id === "conversation")).toBe(true);
      f.gate.resolveFromDesktopRenderer(f.request.id, f.answer({ userOwnedSurfaceChoice: choice, rememberPattern: "injected remembered grant" }), testSurface(f.contents));
      const decision = await f.pending;
      expect(decision.rememberPattern).toBeUndefined();
      expect(f.gate.consumeUserOwnedSurfaceChoice({ ...decision }, "conversation", surface)).toBeUndefined();
      expect(f.gate.consumeUserOwnedSurfaceChoice(decision, "conversation", surface)).toBe(choice);
      expect(f.gate.consumeUserOwnedSurfaceChoice(decision, "conversation", surface)).toBeUndefined();
    }
  });

  it.each(["wrong session", "wrong surface"] as const)("rejects and consumes a receipt for %s", async (mismatch) => {
    const f = subject();
    f.gate.resolveFromDesktopRenderer(f.request.id, f.answer(), testSurface(f.contents));
    const decision = await f.pending;
    expect(f.gate.consumeUserOwnedSurfaceChoice(decision, mismatch === "wrong session" ? "other" : "conversation", mismatch === "wrong surface" ? "host-terminal" : "browser")).toBeUndefined();
    expect(f.gate.consumeUserOwnedSurfaceChoice(decision, "conversation", "browser")).toBeUndefined();
  });

  it("refuses non-native and foreign-window answers without settling the live card", async () => {
    const f = subject();
    expect(f.gate.resolve(f.request.id, f.answer(), "platform-bridge")).toBeNull();
    expect(f.gate.resolveFromDesktopRenderer(f.request.id, f.answer(), testSurface(makeMockWebContents()))).toBeNull();
    expect(f.gate.pendingCount).toBe(1);
    f.gate.resolveFromDesktopRenderer(f.request.id, f.answer(), testSurface(f.contents));
    expect(f.gate.consumeUserOwnedSurfaceChoice(await f.pending, "conversation", "browser")).toBe("ask");
  });

  it.each([undefined, "always", "ALLOW", null, {}, 1])("denies a missing or malformed selector choice %j", async (choice) => {
    const f = subject();
    f.gate.resolveFromDesktopRenderer(f.request.id, f.answer({ userOwnedSurfaceChoice: choice as unknown as UserOwnedSurfaceChoice }), testSurface(f.contents));
    const decision = await f.pending;
    expect(decision.choice).toBe("deny-once");
    expect(f.gate.consumeUserOwnedSurfaceChoice(decision, "conversation", "browser")).toBeUndefined();
  });

  it("rejects a valid choice injected into an ordinary card", async () => {
    const f = subject("browser", { userOwnedSurface: undefined });
    f.gate.resolveFromDesktopRenderer(f.request.id, f.answer({ userOwnedSurfaceChoice: "allow" }), testSurface(f.contents));
    expect((await f.pending).choice).toBe("deny-once");
  });

  it("dismisses without issuing a session choice", async () => {
    const f = subject();
    f.gate.resolveFromDesktopRenderer(f.request.id, f.answer({ choice: "deny-once", userOwnedSurfaceChoice: undefined }), testSurface(f.contents));
    const decision = await f.pending;
    expect(decision.choice).toBe("deny-once");
    expect(f.gate.consumeUserOwnedSurfaceChoice(decision, "conversation", "browser")).toBeUndefined();
  });

  it("requires a valid signature before issuing any choice receipt", async () => {
    const f = subject();
    f.gate.resolveFromDesktopRenderer(f.request.id, f.answer({ hmac: "forged", userOwnedSurfaceChoice: "allow" }), testSurface(f.contents));
    const decision = await f.pending;
    expect(decision.choice).toBe("deny-once");
    expect(f.gate.consumeUserOwnedSurfaceChoice(decision, "conversation", "browser")).toBeUndefined();
  });

  it.each(["browser", "host-terminal"] as const)("denies headless %s actions despite a live desktop", async (surface) => {
    const f = subject(surface, { evaluationContext: buildPermissionEvaluationContext({ policyMode: "allow", headless: true, source: "builtin", category: "write", trustOrigin: "user-keyboard", executionCwd: "/workspace", allowedDirectories: ["/workspace"], pathFields: [], targetFilePaths: [], sensitivePathsAdjacent: [] }) });
    expect(await f.pending).toMatchObject({ choice: "deny-once", rememberPattern: NO_APPROVER_MESSAGE });
    expect(f.card).toBeUndefined();
  });

  it("keeps a forced floor outside the selector", async () => {
    const f = subject("browser", { forceExplicit: true });
    expect(f.card?.userOwnedSurface).toBeUndefined();
    f.gate.resolveFromDesktopRenderer(f.request.id, f.answer({ userOwnedSurfaceChoice: undefined }), testSurface(f.contents));
    expect(f.gate.consumeUserOwnedSurfaceChoice(await f.pending, "conversation", "browser")).toBeUndefined();
  });

  it("sends the decision's code to the surface card that shows it and to no card that stopped being one", async () => {
    const shown = subject("host-terminal", { reasonCode: "user-owned-surface-ask" });
    expect(shown.card).toMatchObject({ userOwnedSurface: "host-terminal", reasonCode: "user-owned-surface-ask" });
    shown.gate.resolveFromDesktopRenderer(shown.request.id, shown.answer({ choice: "deny-once", userOwnedSurfaceChoice: undefined }), testSurface(shown.contents));
    await shown.pending;
    for (const overrides of [
      { forceExplicit: true },
      { childProvenance: { childSessionId: "child", childTitle: "Work", originSessionId: "conversation", spawnTaskSummary: "Edit file" } },
      { category: "agent-action" },
      // A failed automatic review is drawn by the ordinary card, with the host's reason.
      { userOwnedSurfaceReviewFallback: true },
    ] as const) {
      const f = subject("host-terminal", { reasonCode: "user-owned-surface-ask", ...overrides } as Partial<ApprovalRequestInput>);
      if (!f.card) throw new Error(`no card was sent for ${JSON.stringify(overrides)}`);
      expect(f.card, JSON.stringify(overrides)).not.toHaveProperty("reasonCode");
      f.gate.resolveFromDesktopRenderer(f.request.id, f.answer({ choice: "deny-once", userOwnedSurfaceChoice: undefined }), testSurface(f.contents));
      await f.pending;
    }
  });

  it("sends a card about a file its file reason, and a surface decision's code to no such card", async () => {
    for (const [reasonCode, sent] of [["secret-read", true], ["project-escape", true], ["user-owned-surface-ask", false]] as const) {
      const f = subject("browser", { userOwnedSurface: undefined, toolName: "read_file", toolCategory: "read", reasonCode,
        target: { filePath: "/project/.env" } });
      if (!f.card) throw new Error(`no card was sent for ${reasonCode}`);
      if (sent) expect(f.card, reasonCode).toMatchObject({ reasonCode });
      else expect(f.card, reasonCode).not.toHaveProperty("reasonCode");
      f.gate.resolveFromDesktopRenderer(f.request.id, f.answer({ choice: "deny-once", userOwnedSurfaceChoice: undefined }), testSurface(f.contents));
      await f.pending;
    }
  });

  it("retains the selector and native receipt for an outside-directory card", async () => {
    const f = subject("host-terminal", { kind: "out-of-allowed-dir", outOfAllowedDir: { candidatePath: "/outside", suggestedParent: "/", currentAllowed: [], adjacencyWarnings: [] } });
    expect(f.card).toMatchObject({ kind: "out-of-allowed-dir", userOwnedSurface: "host-terminal", exactRecordAllowed: false });
    f.gate.resolveFromDesktopRenderer(f.request.id, f.answer({ userOwnedSurfaceChoice: "allow" }), testSurface(f.contents));
    expect(f.gate.consumeUserOwnedSurfaceChoice(await f.pending, "conversation", "host-terminal")).toBe("allow");
  });

  it("retains exact host command binding validation before rendering a selector", async () => {
    const f = subject("host-terminal", { toolName: "terminal_run", toolCategory: "shell", durableApprovalRecordAllowed: false,
      args: { command: "printf displayed" }, hostTerminal: { tabId: "terminal:example", terminalSessionId: "host", sessionId: "conversation", shell: "zsh", physicalCwd: "/workspace", cwdDevice: "1", cwdInode: "2", command: "printf other" } });
    await expect(f.pending).rejects.toThrow("host terminal binding");
    expect(f.card).toBeUndefined();
  });

  it("keeps failed automatic review on a native normal once card without a selector receipt", async () => {
    const f = subject("browser", { userOwnedSurfaceReviewFallback: true });
    expect(f.card).toMatchObject({ userOwnedSurface: "browser", userOwnedSurfaceReviewFallback: true, exactRecordAllowed: false });
    expect(f.gate.resolve(f.request.id, f.answer({ userOwnedSurfaceChoice: undefined }), "platform-bridge")).toBeNull();
    f.gate.resolveFromDesktopRenderer(f.request.id, f.answer({ userOwnedSurfaceChoice: undefined }), testSurface(f.contents));
    expect(f.gate.consumeUserOwnedSurfaceChoice(await f.pending, "conversation", "browser")).toBeUndefined();
  });

  it.each(["memory rule", "forced ask", "mode change", "fresh deny"] as const)(
    "checks a fallback answer after a %s", async (change) => {
      const f = subject("host-terminal");
      f.gate.resolveFromDesktopRenderer(f.request.id, f.answer({ userOwnedSurfaceChoice: "auto" }), testSurface(f.contents));
      const decision = await f.pending;
      const home = resources.makeTmpDir("ave-surface-fallback-");
      const manager = new PermissionManager(join(home, "permissions.json"));
      manager.setMode("strict");
      const permission: PermissionCheckResult = { decision: "ask", reason: "Approval required", provenance: RULE_PROVENANCE };
      const recheck = vi.spyOn(manager, "recheckPermission").mockReturnValue(permission);
      const resolved = resolveUserOwnedSurfaceApproval({
        manager, gate: f.gate, permission, decision, answer: standingAnswer("tool-use:surface", decision), action: "tool-use:surface", uses: [], request: f.request,
        sessionId: f.request.sessionId, review: async (checked) => checked,
      });

      const fallback = sentApprovalCards<ApprovalRequest>(f.contents)[1];
      if (fallback === undefined) throw new Error("Fallback card was not issued");
      expect(fallback.userOwnedSurfaceReviewFallback).toBe(true);
      if (change === "mode change") manager.setMode("auto");
      if (change === "memory rule" || change === "forced ask") manager.addSessionRule("another-session", "Bash(printf ready)");
      if (change === "forced ask") recheck.mockReturnValue({ ...permission, forceModal: true });
      if (change === "fresh deny") recheck.mockReturnValue({ decision: "deny", reason: "Current deny", provenance: RULE_PROVENANCE });
      f.gate.resolveFromDesktopRenderer(fallback.id, {
        requestId: fallback.id, choice: "allow-once", nonce: fallback.nonce, hmac: fallback.hmac,
      }, testSurface(f.contents));

      if (change === "memory rule") {
        expect(standingAnswerFor((await resolved).answer, "tool-use:surface")).toBeDefined();
        expect(recheck).toHaveBeenLastCalledWith(permission, { acrossMemoryRuleChanges: true });
      } else {
        expect(await resolved).toMatchObject({
          answer: undefined,
          permission: { decision: "deny", provenance: RULE_PROVENANCE,
            reason: change === "fresh deny" ? "Current deny" : change === "forced ask" ? t("be_executor.answerQuestionChanged") : "Permission policy changed while approval was pending." },
        });
      }
    },
  );

  it("refuses session selection on a review fallback card", async () => {
    const f = subject("browser", { userOwnedSurfaceReviewFallback: true });
    f.gate.resolveFromDesktopRenderer(f.request.id, f.answer({ userOwnedSurfaceChoice: "allow" }), testSurface(f.contents));
    expect((await f.pending).choice).toBe("deny-once");
  });

  it.each([
    { userOwnedSurface: "terminal" },
    { sessionId: undefined },
    { userOwnedSurfaceReviewFallback: false },
    { userOwnedSurface: undefined, userOwnedSurfaceReviewFallback: true },
  ])("rejects malformed host surface card metadata %j", async (fields) => {
    const f = subject("browser", fields as unknown as Partial<ApprovalRequestInput>);
    expect((await f.pending).choice).toBe("deny-once");
    expect(f.card).toBeUndefined();
  });
});
