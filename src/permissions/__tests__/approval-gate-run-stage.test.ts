import { testSurface } from "../../__tests__/support/approval-surface.js";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ApprovalGate, type ApprovalRequest, type ApprovalRequestInput } from "../approval-gate.js";
import { buildPermissionEvaluationContext } from "../evaluation-context.js";
import { buildHostShellExecutionPermitBinding, consumeHostShellExecutionPermit, mintHostShellExecutionPermit } from "../host-shell-execution-permit.js";
import { buildHostShellExecutionPlan } from "../host-shell-execution-plan.js";
import { endRun, registerRunSession, setRunSessionParentResolver, __resetRunGrantsForTest } from "../run-grants.js";
import { makeMockWebContents, sentApprovalCards } from "../../__tests__/test-helpers.js";
import { requestBoundShellCard } from "../../__tests__/support/host-shell-approval.js";
import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";
import { toolUseAnswer } from "../../__tests__/support/standing-answer.js";
import { runRootOf } from "../../work-board/workflow/workspace-layout.js";

withSourceHostResources();

const RUN = "work-board:7#run-a";
const PROJECT = process.platform === "win32" ? "C:\\workspace\\project" : "/workspace/project";

beforeEach(() => __resetRunGrantsForTest());
afterEach(() => __resetRunGrantsForTest());

function card(id: string, sessionId: string, overrides: Partial<ApprovalRequestInput> = {}): ApprovalRequestInput {
  return {
    id, sessionId, category: "tool", kind: "tool", toolName: "status_probe", toolCategory: "write", source: "mcp", trustOrigin: "llm-tool-arg",
    args: { query: "status" }, reason: "This tool requires approval.", createdAt: Date.now(),
    reviewerVerdict: { level: "medium", reason: "bounded action" },
    evaluationContext: buildPermissionEvaluationContext({
      policyMode: "default", headless: false, source: "mcp", category: "write", trustOrigin: "llm-tool-arg",
      executionCwd: PROJECT, allowedDirectories: [PROJECT], pathFields: [], targetFilePaths: [], sensitivePathsAdjacent: [],
    }),
    ...overrides,
  };
}

function fixture() {
  const wc = makeMockWebContents();
  const gate = new ApprovalGate(testSurface(wc));
  const sent = () => sentApprovalCards<ApprovalRequest>(wc);
  return { wc, gate, sent };
}

describe("per-stage approval lanes (one lane per stage session, nothing batched)", () => {
  it.skipIf(process.platform !== "win32")("shows the exact host command and stage directory before issuing one launch permit", async () => {
    const home = mkdtempSync(join(tmpdir(), "ave-card-"));
    const { wc, gate, sent } = fixture();
    const sessionId = "plan-session";
    registerRunSession(RUN, sessionId, { stageId: "plan", stageName: "Plan", lane: "attended" });
    try {
      const project = String.raw`d:\projects\project3225`;
      const stage = join(runRootOf(home, project, 7, "12345678-1234-4234-8234-123456789abc"), "plan");
      mkdirSync(stage, { recursive: true });
      const cwd = realpathSync.native(stage);
      const plan = buildHostShellExecutionPlan({
        platform: "win32", requestedSandbox: true,
        activeCapability: { kind: "none", confidence: "verified", platform: "win32", reason: "No containment" },
        bashInterpreter: { cmd: "bash.exe", shellArgs: script => ["-c", script], windowsFlavor: "msys" },
      });
      const args = { command: "git status" };
      for (const choice of ["deny-once", "allow-once"] as const) {
        const binding = buildHostShellExecutionPermitBinding({
          plan, toolName: "bash", toolUseId: choice, rawInput: args, executionCwd: cwd, extraAllowedDirectories: [],
        });
        if (!binding) throw new Error("Expected a valid stage shell binding");
        const mint = (answer: Parameters<typeof mintHostShellExecutionPermit>[0]["answer"]) =>
          mintHostShellExecutionPermit({ plan, binding, answer });
        const pending = requestBoundShellCard(gate, card(choice, sessionId, {
          toolName: "bash", toolCategory: "shell", source: "builtin", args,
          forceExplicit: true, allowedChoices: ["allow-once", "deny-once"], hostShellExecutionPermitBinding: binding,
        }), cwd);
        expect(sent()).toHaveLength(choice === "deny-once" ? 1 : 2);
        const displayed = sent().at(-1);
        if (!displayed) throw new Error("Expected the stage shell card");
        expect(displayed).toMatchObject({ args, executionCwd: cwd, runStage: { stageId: "plan", stageName: "Plan" } });
        expect(mint(undefined)).toBeUndefined();
        gate.resolveFromDesktopRenderer(choice, { requestId: choice, choice, nonce: displayed.nonce ?? "", hmac: displayed.hmac ?? "" }, testSurface(wc));
        const decision = await pending;
        expect(decision.choice).toBe(choice);
        const permit = mint(choice === "allow-once" ? toolUseAnswer(choice, decision) : undefined);
        const spawn = { ...binding, permit };
        expect(consumeHostShellExecutionPermit(spawn)).toBe(choice === "allow-once");
        expect(consumeHostShellExecutionPermit(spawn)).toBe(false);
      }
    } finally {
      gate.disposeAll();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("two stage sessions' cards are open at once, each names its stage, and deciding one leaves the other pending", async () => {
    registerRunSession(RUN, "plan-session", { stageId: "plan", stageName: "Plan", lane: "attended" });
    registerRunSession(RUN, "build-session", { stageId: "build", stageName: "Build", lane: "attended" });
    const { wc, gate, sent } = fixture();
    const plan = gate.requestAndWait(card("plan-card", "plan-session"));
    const build = gate.requestAndWait(card("build-card", "build-session"));
    const [planCard, buildCard] = sent();
    expect(planCard?.runStage).toEqual({ stageId: "plan", stageName: "Plan", runAllowOffered: true });
    expect(buildCard?.runStage).toEqual({ stageId: "build", stageName: "Build", runAllowOffered: true });
    expect(gate.pendingCount).toBe(2);

    gate.resolveFromDesktopRenderer("build-card", { requestId: "build-card", choice: "allow-once", nonce: buildCard?.nonce ?? "", hmac: buildCard?.hmac ?? "" }, testSurface(wc));
    await expect(build).resolves.toMatchObject({ requestId: "build-card", choice: "allow-once" });
    // The other stage's card was neither answered nor withdrawn, and a reloaded window still gets it with its stage.
    expect(gate.pendingCount).toBe(1);
    expect(gate.listPendingRendererRequests(testSurface(wc)).map(request => [request.id, request.runStage?.stageId])).toEqual([["plan-card", "plan"]]);
    gate.resolveFromDesktopRenderer("plan-card", { requestId: "plan-card", choice: "deny-once", nonce: planCard?.nonce ?? "", hmac: planCard?.hmac ?? "" }, testSurface(wc));
    await expect(plan).resolves.toMatchObject({ requestId: "plan-card", choice: "deny-once" });
  });

  it("a session outside a run gets no stage, whatever the caller supplies, and a stage name is masked and bounded", async () => {
    registerRunSession(RUN, "plan-session", { stageId: "plan", stageName: `Plan ${"x".repeat(400)}`, lane: "attended" });
    const { gate, sent } = fixture();
    const forged = { ...card("chat-card", "chat-session"), runStage: { stageId: "plan", stageName: "Plan", runAllowOffered: true } } as ApprovalRequestInput;
    void gate.requestAndWait(forged);
    void gate.requestAndWait(card("plan-card", "plan-session"));
    const [chatCard, planCard] = sent();
    expect(chatCard).not.toHaveProperty("runStage");
    expect(planCard?.runStage?.stageName.length).toBe(120);
    gate.disposeAll();
  });

  it("a stage session's sub-agent's card shows its stage", async () => {
    setRunSessionParentResolver(sessionId => sessionId === "plan-helper" ? "plan-session" : undefined);
    registerRunSession(RUN, "plan-session", { stageId: "plan", stageName: "Plan", lane: "attended" });
    const { gate, sent } = fixture();
    void gate.requestAndWait(card("helper-card", "plan-helper"));
    expect(sent().at(-1)?.runStage).toMatchObject({ stageId: "plan", stageName: "Plan" });
    gate.disposeAll();
  });

  it("offers Allow for this run only where the card may be remembered for the session and the run takes grants", async () => {
    registerRunSession(RUN, "plan-session", { stageId: "plan", stageName: "Plan", lane: "attended" });
    registerRunSession("work-board:9#run-s", "scheduled-session", { stageId: "report", stageName: "Report", lane: "unattended" });
    const { gate, sent } = fixture();
    const offered = (request: ApprovalRequestInput) => {
      void requestBoundShellCard(gate, request, process.cwd());
      return sent().at(-1)?.runStage?.runAllowOffered;
    };
    expect(offered(card("ordinary", "plan-session"))).toBe(true);
    // A forced floor is once-only: no remembered scope of any kind.
    expect(offered(card("floor", "plan-session", { forceExplicit: true }))).toBe(false);
    expect(offered(card("one-shot", "plan-session", { allowedChoices: ["allow-once", "deny-once"] }))).toBe(false);
    expect(offered(card("not-recordable", "plan-session", { durableApprovalRecordAllowed: false }))).toBe(false);
    // A browser scope is remembered for its own session only.
    expect(offered(card("browser", "plan-session", { toolName: "browser_action", source: "builtin",
      approvalCacheKey: "browser-agent-tabs", approvalMemory: { kind: "key", key: "browser-agent-tabs", scope: { kind: "browser-agent-tabs" } } }))).toBe(false);
    // A schedule-started run never asks; a card raised for one still offers no run grant.
    expect(offered(card("scheduled", "scheduled-session"))).toBe(false);
    // A shell card saves its run allow as a rule, where it may save a session rule.
    expect(offered(card("shell", "plan-session", { toolName: "bash", toolCategory: "shell", source: "builtin", args: { command: "printf ready" } }))).toBe(true);
    expect(offered(card("shell-forced", "plan-session", { toolName: "bash", toolCategory: "shell", source: "builtin", args: { command: "printf ready" },
      forceExplicit: true, allowedChoices: ["allow-once", "deny-once"], durableApprovalRecordAllowed: false }))).toBe(false);
    // Once the run is over its sessions are no members: a card that outlived it names no stage.
    endRun(RUN);
    expect(offered(card("after-end", "plan-session"))).toBeUndefined();
    gate.disposeAll();
  });
});
