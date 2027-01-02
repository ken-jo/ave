import { WriteFileTool } from "../../../tools/file-tools.js";
import { aveHome } from "../../../shared/ave-home.js";
import { createCardAnswerRecorder } from "../../../permissions/approval-record.js";
import type { RequestedOutputPage } from "../../../permissions/requested-output-approval.js";
import type { RequestedOutputCardChoice } from "../../../shared/requested-output-card.js";
import { updateApprovalSurface } from "../../../permissions/approval-surface-registry.js";
import { remoteConnectionFixture } from "../../../__tests__/support/remote-connection.js";
import type { RemoteControllerAuthority, TailnetControllerAuthority } from "../../../shared/chat-origin.js";
import { testSurface } from "../../../__tests__/support/approval-surface.js";
import { choiceOutcomeText, describeChoiceOutcome } from "../../../ui/renderer/components/permissions/approval-choice-outcome.js";
import { conversationAskDecisionModel, exactDecisionModel, networkAnswer, networkDecisionModel, shellDecisionModel } from "../../../ui/renderer/components/permissions/approval-decision.js";
import { createEgressAskCallback } from "../../../permissions/egress-ask.js";
import { EgressGrantStore } from "../../../permissions/egress-grants.js";
import type { ShellEgressOwner } from "../../../permissions/egress-invocations.js";
import * as approvalPersistence from "../../../permissions/approval-persistence-guard.js";
import { captureInvocationCorrelations, collectPermissionEvents } from "../../../__tests__/support/permission-events.js";
import { RULE_PROVENANCE } from "../../../permissions/decision-provenance.js";
import { allowOnceCardAnswer } from "../../../__tests__/support/approval-card-answer.js";
import { openPendingAnswerCard, type PendingAnswerCard, personAnswerStands, saveStandingAnswerRule } from "../../../permissions/pending-answer-policy.js";
import { deferred } from "../../../__tests__/support/deferred.js";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { IpcMainInvokeEvent } from "electron";
import { createPluginReadjudicationBasis } from "../../../permissions/plugin-readjudication-evidence.js";
import { bindPluginInstanceIntegrity, recordPluginFactoryIntegrity } from "../../../plugins/runtime-integrity-evidence.js";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { withSourceHostResources } from "../../../__tests__/support/source-host-resources.js";
import { t } from "../../../i18n/runtime.js";
import { translate } from "../../../i18n/translate.js";
import { makeSubAgentApprovalAdapter } from "../../../engine/subagent-runner.js";
import { terminalSessionFixture } from "../../../__tests__/support/terminal-session-fixtures.js";
import { TERMINAL_TEST_NONCE, terminalMarker } from "../../../__tests__/support/terminal-markers.js";
import { ScriptHookManager } from "../../../hooks/script-hook-manager.js";
import { __resetTerminalBlocksForTest, registerTerminalBlockTracker, TerminalBlockTracker } from "../../../main/terminal/terminal-blocks.js";
import { PermissionTestResources } from "../../../permissions/__tests__/test-resources.js";
import { ApprovalGate, type ApprovalRequest, type ApprovalRequestInput, IPC_APPROVAL_REQUEST, IPC_APPROVAL_SETTLED } from "../../../permissions/approval-gate.js";
import { buildPermissionEvaluationContext } from "../../../permissions/evaluation-context.js";
import { createApprovalGateEgressRequester, createShellNetworkPermissionEvaluator } from "../../../permissions/egress-approval.js";
import { DEFAULT_JUDGE_SETTINGS } from "../../../permissions/judge/judge-settings.js";
import * as terminalWriteAuthority from "../../../permissions/host-terminal-write-authority.js";
import { PermissionManager, type PermissionCheckResult } from "../../../permissions/permission-manager.js";
import { matchesProjectRuleRootBinding, projectRulesLocation } from "../../../permissions/rules/project-rule-files.js";
import { captureShellWorkingDirectoryIdentity } from "../../../permissions/shell-working-directory-identity.js";
import { makeRecentlyDeniedStore } from "../../../__tests__/support/recently-denied.js";
import { LlmRiskClassifier, RuleBasedRiskClassifier, type LlmReviewerProvider, type RiskVerdict } from "../../../permissions/reviewer/risk-classifier.js";
import { LlmApprovalSentenceSelector } from "../../../permissions/reviewer/approval-sentence-selector.js";
import * as approvals from "../../../permissions/user-approval-store.js";
import { PERMISSIONS } from "../../../shared/ipc-channels.js";
import { _resetAveHomePrivacyForTest, setAveHomeConfigurationRefusedAtBoot } from "../../../shared/ave-home.js";
import * as homeTrust from "../../../shared/ave-home-trust.js";
import { HOME_FOLDER_REFUSED } from "../../../shared/permissions-events.js";
import { consumeHostShellExecutionPermitForSpawn, canonicalizeHostShellAllowedDirectories, resolveHostShellWorkingDirectory } from "../../../permissions/host-shell-execution-permit.js";
import { parseHostShellExecutionInput } from "../../../permissions/host-shell-execution-plan.js";
import { __resetActiveSandboxCapabilityForTest, __resetSandboxRequestedAtBootForTest, __resetWindowsSandboxSubstrateForTest, getHostShellExecutionPlan, setActiveSandboxCapability, setShellSandboxRequestedAtBoot, setWindowsSandboxSubstrate } from "../../../permissions/sandbox-capability.js";
import { mxcShellCapability, planWindowsSandbox, windowsProxyOnlyCapability } from "../../../boot/steps/windows-sandbox-plan.js";
import { ToolExecutor } from "../../../tools/executor.js";
import { noteOtherPrincipalGuidance, runWithHostTerminalTurn } from "../../../tools/host-terminal-turn.js";
import * as invocationExecution from "../../../tools/invocation-execution.js";
import { ToolRegistry } from "../../../tools/registry.js";
import { BashTool } from "../../../tools/shell-tools.js";
import { createTerminalRunTool } from "../../../tools/terminal-run.js";
import { makeWriteProbeTool } from "../../../tools/__tests__/approval-memory-test-fixtures.js";
import { userPermissionContext } from "../../../tools/__tests__/tool-context-fixture.js";
import { UNAUTHORIZED_FRAME } from "../../gated.js";

const handlers = new Map<string, (...args: unknown[]) => unknown>();
vi.mock("electron", () => ({
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => { handlers.set(channel, handler); }),
  },
  session: { defaultSession: { resolveProxy: vi.fn(async () => "DIRECT") } },
}));

const resources = new PermissionTestResources();
const cleanup: Array<() => Promise<void>> = [];
const SESSION_ID = "approval-owner-session";

async function closeFixtures() {
  for (const close of cleanup.splice(0)) await close();
}

afterEach(async () => {
  await closeFixtures();
  __resetTerminalBlocksForTest();
  __resetActiveSandboxCapabilityForTest();
  __resetSandboxRequestedAtBootForTest();
  __resetWindowsSandboxSubstrateForTest();
  vi.restoreAllMocks();
  approvals.__resetSessionStoreForTest();
  vi.unstubAllEnvs();
  handlers.clear();
  await resources.cleanup();
});

function appWindow(id: number) {
  const contents = {
    id, mainFrame: { url: "file:///application/index.html" },
    isDestroyed: vi.fn(() => false), send: vi.fn(),
  };
  return { isDestroyed: vi.fn(() => false), webContents: contents };
}

type AppWindow = ReturnType<typeof appWindow>;

function frameEvent(window: AppWindow, senderFrame = window.webContents.mainFrame): IpcMainInvokeEvent {
  return { sender: window.webContents, senderFrame } as unknown as IpcMainInvokeEvent;
}

function invoke(channel: string, event: IpcMainInvokeEvent, ...args: unknown[]) {
  const handler = handlers.get(channel);
  if (!handler) throw new Error(`Missing registered handler: ${channel}`);
  return handler(event, ...args);
}


async function subject(mode: "auto" | "strict" = "auto") {
  const root = resources.makeTmpDir("ave-approval-owner-");
  const logs = collectPermissionEvents();
  const windowA = appWindow(101);
  const windowB = appWindow(202);
  testSurface(windowA.webContents);
  testSurface(windowB.webContents);
  const firstCard = deferred<ApprovalRequest>();
  windowA.webContents.send.mockImplementation((channel: string, card: ApprovalRequest) => {
    if (channel === IPC_APPROVAL_REQUEST) firstCard.resolve(card);
  });
  let owner: AppWindow | undefined = windowA;
  const gate = new ApprovalGate(
    (sessionId) => sessionId === SESSION_ID && owner ? testSurface(owner.webContents) : null,
    undefined, undefined,
  );
  let level: RiskVerdict["level"] = "low";
  const complete = vi.fn<LlmReviewerProvider["complete"]>(async () => ({
    text: JSON.stringify({ level, reason: "reviewed action" }), tokensIn: 1, tokensOut: 1, costUsd: 0,
  }));
  const manager = new PermissionManager(join(root, "permissions.json"));
  manager.setMode(mode);

  manager.setReviewer({
    classifier: new LlmRiskClassifier({ complete }, "review-model", "deny", {}, { maxAttempts: 1, baseDelayMs: 0, jitterPct: 0 }),
    cache: resources.makeVerdictCache(join(root, "verdicts.jsonl")),
    recentlyDenied: makeRecentlyDeniedStore(join(root, "deferred.jsonl")),
  });
  manager.setJudge({
    settings: { ...DEFAULT_JUDGE_SETTINGS, chain: [], categories: { ...DEFAULT_JUDGE_SETTINGS.categories }, breaker: { ...DEFAULT_JUDGE_SETTINGS.breaker } },
    chain: [], breaker: manager.getJudgeBreaker(),
  });
  const registry = new ToolRegistry();
  const execute = vi.fn(async () => "wrote");
  registry.register(makeWriteProbeTool(execute));
  const hooks = new ScriptHookManager();
  const executor = new ToolExecutor(registry, undefined, manager, undefined, gate, hooks);
  const releaseHolds: Array<() => void> = [];
  const hold = () => {
    const held = deferred<void>();
    releaseHolds.push(held.resolve);
    return held;
  };
  const pending: Promise<unknown>[] = [];
  const track = <T>(run: Promise<T>): Promise<T> => {
    pending.push(run);
    void run.catch(() => undefined);
    return run;
  };
  const selectComplete = vi.fn<LlmReviewerProvider["complete"]>(async () => ({
    text: JSON.stringify({ optionId: "o1", confidence: "high", reason: "requested one action" }), tokensIn: 1, tokensOut: 1, costUsd: 0,
  }));
  const selector = new LlmApprovalSentenceSelector({ complete: selectComplete }, "review-model");
  cleanup.push(async () => {
    gate.disposeAll();
    for (const release of releaseHolds) release();
    await Promise.allSettled(pending);
    logs.restore();
  });
  const { registerPermissionsHandlers } = await import("../permissions.js");
  registerPermissionsHandlers({
    conversationLoop: { permissionManager: manager }, approvalGate: gate, toolRegistry: registry, getMainWindow: () => windowA, getAppWindows: () => [windowA, windowB],
    getApprovalSentenceSelector: () => selector,
  } as never);
  const executeAll = (...args: Parameters<ToolExecutor["executeAll"]>) => track(executor.executeAll(...args));
  const pause = async () => {
    level = "high";
    for (let index = 0; index < 3; index += 1) {
      await manager.dispatchReviewer("write_probe", {
        invocationId: randomUUID(), sessionId: SESSION_ID, source: "builtin", category: "write", pathFields: ["path"],
        finalInput: { path: join(root, `blocked-${index}.txt`) }, executionCwd: root, allowedDirectories: [root],
        sensitivePathsAdjacent: [], trustOrigin: "user-keyboard",
      }, undefined, { lane: "foreground-auto" });
    }
    level = "low";
    expect(manager.isAutomatedApprovalPaused(SESSION_ID)).toBe(true);
  };
  const start = (headless = false) => {
    return executeAll([{ id: randomUUID(), name: "write_probe", input: { path: join(root, "requested.txt") } }], {
      sessionId: SESSION_ID, executionCwd: root,
      permissionContext: userPermissionContext({ additionalDirectories: [root], headless }),
    });
  };
  const cards = (window: AppWindow): ApprovalRequest[] => window.webContents.send.mock.calls
    .filter(([channel]) => channel === IPC_APPROVAL_REQUEST).map(([, card]) => card as ApprovalRequest);
  const waitForCard = async () => {
    const card = await Promise.race([
      firstCard.promise,
      ...pending.map((run) => run.then(() => {
        throw new Error("Approval work settled before the owner received its card");
      })),
    ]);
    expect(cards(windowA)).toEqual([card]);
    return card;
  };
  const holdNextPreToolUse = () => {
    const original = hooks.runPreToolUse.bind(hooks);
    const reached = deferred<void>();
    const held = hold();
    vi.spyOn(hooks, "runPreToolUse").mockImplementationOnce(async (...args) => {
      reached.resolve();
      await held.promise;
      return original(...args);
    });
    return { reached: reached.promise, release: held.resolve };
  };
  const queueCard = (overrides: Partial<ApprovalRequestInput> = {}, card?: PendingAnswerCard, requestGate = gate) => {
    const request: ApprovalRequestInput = {
      id: randomUUID(), sessionId: SESSION_ID, category: "tool", kind: "tool", toolName: "write_probe", toolCategory: "write",
      source: "builtin", trustOrigin: "user-keyboard", args: { path: join(root, "remembered.txt") }, reason: "manual review", createdAt: Date.now(),
      reviewerVerdict: { level: "low", reason: "bounded action" },
      evaluationContext: buildPermissionEvaluationContext({
        policyMode: "default", headless: false, source: "builtin", category: "write", trustOrigin: "user-keyboard",
        executionCwd: root, allowedDirectories: [root], pathFields: ["path"], targetFilePaths: [], sensitivePathsAdjacent: [],
      }),
      ...overrides,
    };
    return { request, result: track(requestBoundShellCard(requestGate, request, root, card)) };
  };
  return { root, logs, windowA, windowB, gate, manager, registry, executeAll, execute, complete, selectComplete, pause, start, cards, waitForCard, hold, holdNextPreToolUse, queueCard, setOwner: (next: AppWindow | undefined) => { owner = next; } };
}

describe("live native approval ownership", () => {
  async function terminalFloorSubject() {
    const f = await subject("strict");
    vi.stubEnv("AVE_HOME", f.root);
    setShellSandboxRequestedAtBoot(true);
    f.manager.setUserOwnedSurfaceChoice(SESSION_ID, "host-terminal", "allow");
    const cwd = join(f.root, "workspace", "work");
    mkdirSync(cwd, { recursive: true });
    const windowId = 101;
    const terminal = terminalSessionFixture("terminal:0000c0de-1", "manual");
    const tracker = new TerminalBlockTracker({ nonce: TERMINAL_TEST_NONCE, marksPromptEnd: true });
    tracker.recordOutput(`${terminalMarker("D;0")}${terminalMarker(`P;Cwd=${cwd};Keys=emacs;Paste=1`)}${terminalMarker("A")}% ${terminalMarker("B")}`);
    registerTerminalBlockTracker(terminal, tracker, windowId);
    const write = vi.fn();
    f.registry.register(createTerminalRunTool({
      windowIdForHostedSession: sessionId => sessionId === SESSION_ID ? windowId : null,
      liveOriginSessionId: () => undefined,
      boundSurface: () => ({ kind: "terminal", tabId: terminal.tabId }),
      auditMismatch: () => {},
      host: {
        session: () => terminal,
        placement: () => "workspace",
        shellName: () => "zsh",
        control: () => ({ mode: "available", generation: 1, agentInput: "supported" }),
        verifyShell: async (_ref, _window, reportedCwd) => ({ ok: true, cwd: reportedCwd }),
        typeCommand: async (_ref, _window, request) => {
          const effect = await request.effectCheck();
          if (!effect.ok) return { ok: false, reason: "effect-refused", message: effect.message };
          write(request.line);
          return { ok: true, firstBlockId: 1 };
        },
        waitDisclosure: async (_ref, _window, sessionId, turnId) => ({
          requestingSessionId: sessionId, turnId, command: String(write.mock.lastCall?.[0]), cwd, blockId: 1,
          state: "done", exitCode: 0, output: "ready", outputChars: 5, truncated: false,
        }),
      },
    }));
    const runTerminal = (turnId: string, command: string, remoteControllerAuthority?: RemoteControllerAuthority) =>
      f.executeAll([{ id: turnId, name: "terminal_run", input: { command, waitSeconds: 0 } }], {
        sessionId: SESSION_ID, executionCwd: cwd,
        permissionContext: userPermissionContext({ trustOrigin: "llm-tool-arg", additionalDirectories: [cwd], ...(remoteControllerAuthority && { remoteControllerAuthority }) }),
      });
    const recordTerminalWaiver = (card: ApprovalRequest) => Promise.resolve(invoke(PERMISSIONS.userApprovalRecord, frameEvent(f.windowA), {
      requestId: card.id, args: JSON.stringify(card.args), decision: "allow", scope: "session",
      verdictAtApproval: f.gate.getRequestSnapshot(card.id)?.verdictAtApproval,
      rule: { action: "allow", scope: "session" }, intent: { inputOrigin: "user-keyboard", userActivation: true },
    }));
    return { ...f, cwd, write, runTerminal, recordTerminalWaiver };
  }

  it.each(["deny", "allow", "changed forced question", "changed forced question, denied"] as const)("rechecks the original terminal command after saving its late floor waiver: %s", async current => {
    const f = await terminalFloorSubject();
    const frame = frameEvent(f.windowA);
    const warmup = runWithHostTerminalTurn({ sessionId: SESSION_ID, turnId: "initial-waiver" }, () =>
      f.runTerminal("initial-waiver", "printf initial"));
    const first = await f.waitForCard();
    expect(await f.recordTerminalWaiver(first)).toEqual({ ok: true });
    await invoke(PERMISSIONS.approvalRespond, frame, allowOnceCardAnswer(first));
    expect((await warmup)[0]?.is_error).toBeFalsy();
    expect(f.write.mock.calls).toEqual([["printf initial"]]);
    f.write.mockClear();
    const changed = current.startsWith("changed");
    const command = changed ? "printf ready > output/result.txt" : "printf ready";
    const outputDir = join(f.cwd, "output");
    const protectedDir = join(f.cwd, ".vscode");
    if (changed) {
      mkdirSync(outputDir);
      mkdirSync(protectedDir);
    }

    const reached = deferred<void>();
    const held = f.hold();
    const execute = invocationExecution.executeAuthorizedToolInvocation;
    const admission = vi.spyOn(invocationExecution, "executeAuthorizedToolInvocation").mockImplementationOnce(context => execute({
      ...context,
      finalizeExecutionRouteGrant: async () => {
        reached.resolve();
        await held.promise;
        return context.finalizeExecutionRouteGrant?.();
      },
    }));
    const lateCard = deferred<ApprovalRequest>();
    const freshCard = deferred<ApprovalRequest>();
    f.windowA.webContents.send.mockImplementation((channel: string, card: ApprovalRequest) => {
      if (channel !== IPC_APPROVAL_REQUEST) return;
      if (f.cards(f.windowA).length === 2) lateCard.resolve(card);
      else freshCard.resolve(card);
    });
    const transition = vi.spyOn(f.gate, "allowsPolicyTransition");
    const issueWriteAuthority = vi.spyOn(terminalWriteAuthority, "issueHostTerminalWriteAuthority");
    const turnId = "late-waiver";
    await runWithHostTerminalTurn({ sessionId: SESSION_ID, turnId }, async () => {
      const pending = f.runTerminal(turnId, command);
      const settledEarly = pending.then(result => { throw new Error(`Terminal command settled early: ${result[0]?.content}`); });
      await Promise.race([reached.promise, lateCard.promise.then(() => { throw new Error("Approval card arrived before handler admission"); }), settledEarly]);
      expect(admission.mock.calls[0]?.[0].permissionResult).toMatchObject({ decision: "allow", reasonCode: "floor-session-allow" });
      expect(f.cards(f.windowA)).toEqual([first]);
      // The existing waiver covers the floor only while the ordinary decision allows the command.
      f.manager.setUserOwnedSurfaceChoice(SESSION_ID, "host-terminal", "ask");
      held.resolve();

      const card = await Promise.race([lateCard.promise, settledEarly]);
      expect(card).toMatchObject({
        args: { command },
        allowedChoices: ["allow-once", "deny-once"],
        shellRule: { floorSessionOnly: true, sessionAllowed: true },
      });
      expect(issueWriteAuthority).not.toHaveBeenCalled();
      expect(f.write).not.toHaveBeenCalled();
      const openedEpoch = f.manager.getPolicyEpoch();
      expect(await f.recordTerminalWaiver(card)).toEqual({ ok: true });
      // The waiver is held until the owner judges the answer.
      expect(f.manager.getPolicyEpoch()).toBe(openedEpoch);
      if (current === "deny") noteOtherPrincipalGuidance();
      if (changed) {
        renameSync(outputDir, join(f.cwd, "former-output"));
        symlinkSync(protectedDir, outputDir, "junction");
      }
      if (current === "changed forced question, denied") {
        await invoke(PERMISSIONS.approvalRespond, frame, { ...allowOnceCardAnswer(card), choice: "deny-once" });
        const [result] = await pending;
        expect(transition).not.toHaveBeenCalled();
        expect(result?.is_error).toBe(true);
        expect(f.cards(f.windowA)).toEqual([first, card]);
        expect(f.logs.events.some(({ event }) => event === "approval_answer_stale")).toBe(false);
        expect(issueWriteAuthority).not.toHaveBeenCalled();
        expect(f.write).not.toHaveBeenCalled();
        return;
      }
      await invoke(PERMISSIONS.approvalRespond, frame, allowOnceCardAnswer(card));

      if (current === "changed forced question") {
        const fresh = await Promise.race([freshCard.promise, pending.then(() => undefined)]);
        expect(transition).not.toHaveBeenCalled();
        expect.soft(issueWriteAuthority).not.toHaveBeenCalled();
        expect.soft(f.write).not.toHaveBeenCalled();
        expect(fresh).toBeDefined();
        if (!fresh) return;
        expect(fresh.id).not.toBe(card.id);
        expect(fresh).toMatchObject({ args: { command }, reason: card.reason, allowedChoices: ["allow-once", "deny-once"] });
        expect(fresh.shellRule?.sessionAllowed).not.toBe(true);
        const stale = f.logs.events.filter(({ event }) => event === "approval_answer_stale");
        expect(stale).toEqual([expect.objectContaining({ requestId: card.id, choice: "allow-once", reasonCode: "stale-reasked" })]);
        const decided = f.logs.events.filter(({ event, requestId }) => event === "approval_decided" && requestId === card.id);
        expect(decided).toEqual([expect.objectContaining({ choice: "allow-once" })]);
        expect(await invoke(PERMISSIONS.approvalPending, frame)).toEqual([fresh]);
        await invoke(PERMISSIONS.approvalRespond, frame, allowOnceCardAnswer(card));
        expect(await invoke(PERMISSIONS.approvalPending, frame)).toEqual([fresh]);
        await invoke(PERMISSIONS.approvalRespond, frame, allowOnceCardAnswer(fresh));
        const [result] = await pending;
        expect(result?.is_error, result?.content).toBeFalsy();
        expect(issueWriteAuthority).toHaveBeenCalled();
        expect(f.write.mock.calls).toEqual([[command]]);
        return;
      }

      const [result] = await pending;
      expect(transition).not.toHaveBeenCalled();
      expect(f.cards(f.windowA)).toEqual([first, card]);
      if (current === "deny") {
        expect.soft(issueWriteAuthority.mock.calls.length).toBe(0);
        expect(f.write).not.toHaveBeenCalled();
        expect(result).toMatchObject({
          is_error: true,
          content: "Host terminal typing is available only to the user's own turn in its pane chat",
        });
      } else {
        expect(result?.is_error, result?.content).toBeFalsy();
        expect(result?.tool_use_id).toBe(turnId);
        expect(f.write.mock.calls).toEqual([[command]]);
      }
    });
  });

  it.each(["allow-once", "deny-once"] as const)("refuses the terminal floor card's %s when its save left another forced question", async choice => {
    const f = await terminalFloorSubject();
    const command = "printf ready > output/result.txt";
    const outputDir = join(f.cwd, "output");
    const protectedDir = join(f.cwd, ".vscode");
    mkdirSync(outputDir);
    mkdirSync(protectedDir);
    const transition = vi.spyOn(f.gate, "allowsPolicyTransition");
    const grant = vi.spyOn(f.manager, "addFloorSessionGrant");
    const issueWriteAuthority = vi.spyOn(terminalWriteAuthority, "issueHostTerminalWriteAuthority");
    const pending = runWithHostTerminalTurn({ sessionId: SESSION_ID, turnId: "changed-initial" }, () => f.runTerminal("changed-initial", command));
    const card = await f.waitForCard();
    expect(card).toMatchObject({ args: { command }, shellRule: { floorSessionOnly: true, sessionAllowed: true } });
    expect(await f.recordTerminalWaiver(card)).toEqual({ ok: true });
    renameSync(outputDir, join(f.cwd, "former-output"));
    symlinkSync(protectedDir, outputDir, "junction");
    await invoke(PERMISSIONS.approvalRespond, frameEvent(f.windowA), { ...allowOnceCardAnswer(card), choice });
    const [result] = await pending;
    expect(transition).not.toHaveBeenCalled();
    const stale = f.logs.events.filter(({ event }) => event === "approval_answer_stale");
    if (choice === "allow-once") {
      expect(result).toMatchObject({ is_error: true, content: expect.stringContaining(t("be_executor.answerQuestionChanged")) });
      expect(stale).toEqual([expect.objectContaining({ requestId: card.id, choice: "allow-once", reasonCode: "stale-refused" })]);
      const decided = f.logs.events.filter(({ event, requestId }) => event === "approval_decided" && requestId === card.id);
      expect(decided).toEqual([expect.objectContaining({ choice: "allow-once" })]);
    } else {
      expect(result).toMatchObject({ is_error: true, content: t("be_executor.approvalDeniedByUser", { name: "terminal_run" }) });
      expect(stale).toEqual([]);
    }
    expect(issueWriteAuthority).not.toHaveBeenCalled();
    expect(f.write).not.toHaveBeenCalled();
    // Neither answer stood, so the session waiver the card offered is not saved.
    expect(grant).not.toHaveBeenCalled();
  });

  it.each(["before save", "after staging", "unchanged"] as const)("checks the terminal floor card's directory when it is %s", async scenario => {
    const f = await terminalFloorSubject();
    const { cwd, write } = f;
    const originalCwd = captureShellWorkingDirectoryIdentity(cwd);
    expect(originalCwd).toBeDefined();
    const run = (turnId: string, command: string) => runWithHostTerminalTurn({ sessionId: SESSION_ID, turnId }, () =>
      f.runTerminal(turnId, command));
    const original = run("original-terminal-command", "printf ready");
    const card = await f.waitForCard();
    expect(card.shellRule).toMatchObject({ floorSessionOnly: true, sessionAllowed: true });
    const replaceCwd = () => {
      renameSync(cwd, join(f.root, "former-work"));
      mkdirSync(cwd);
      expect(captureShellWorkingDirectoryIdentity(cwd)?.ino).not.toBe(originalCwd?.ino);
    };
    if (scenario === "before save") replaceCwd();
    const grant = vi.spyOn(f.manager, "addFloorSessionGrant");
    const saved = await f.recordTerminalWaiver(card);
    if (scenario === "unchanged") {
      expect(saved).toEqual({ ok: true });
      await invoke(PERMISSIONS.approvalRespond, frameEvent(f.windowA), allowOnceCardAnswer(card));
      expect((await original)[0]?.is_error).toBeFalsy();
      expect((await run("later-terminal-command", "printf later"))[0]?.is_error).toBeFalsy();
      expect(write.mock.calls).toEqual([["printf ready"], ["printf later"]]);
      expect(f.cards(f.windowA)).toEqual([card]);
      return;
    }
    if (scenario === "after staging") {
      expect(saved).toEqual({ ok: true });
      replaceCwd();
      await invoke(PERMISSIONS.approvalRespond, frameEvent(f.windowA), allowOnceCardAnswer(card));
    } else {
      expect.soft(saved).toEqual({ ok: false, error: "project-scope-changed" });
      expect.soft(f.logs.events.some(({ event }) => event === "approval_remembered")).toBe(false);
      expect.soft(f.windowA.webContents.send).toHaveBeenCalledWith(IPC_APPROVAL_SETTLED, { requestId: card.id });
      expect.soft(f.gate.getRequestSnapshot(card.id)).toBeNull();
      // An authenticated late answer cannot revive the settled card.
      await invoke(PERMISSIONS.approvalRespond, frameEvent(f.windowA), allowOnceCardAnswer(card));
    }
    const [result] = await original;
    expect.soft(result?.is_error).toBe(true);
    expect.soft(result?.content).toContain("project-scope-changed");
    expect.soft(write).not.toHaveBeenCalled();
    expect.soft(grant).not.toHaveBeenCalled();

    const nextCard = deferred<ApprovalRequest>();
    f.windowA.webContents.send.mockImplementation((channel: string, request: ApprovalRequest) => {
      if (channel === IPC_APPROVAL_REQUEST) nextCard.resolve(request);
    });
    const later = run("later-terminal-command", "printf later");
    const fresh = await Promise.race([nextCard.promise, later.then(() => { throw new Error("Terminal command settled without a fresh card"); })]);
    expect(fresh.shellRule).toMatchObject({ floorSessionOnly: true, sessionAllowed: true });
    expect(fresh.id).not.toBe(card.id);
    await invoke(PERMISSIONS.approvalRespond, frameEvent(f.windowA), { ...allowOnceCardAnswer(fresh), choice: "deny-once" });
    expect((await later)[0]?.is_error).toBe(true);
    expect(write).not.toHaveBeenCalled();
  });

  it.each(["project allow", "project allow with raw Windows cwd", "user deny", "user deny with allow answer", "user deny-always"] as const)("applies a card's saved %s to its pending host request", async (scenario) => {
    const f = await subject("strict");
    vi.stubEnv("AVE_HOME", f.root);
    const project = resources.makeTmpDir("ave-host-rule-project-");
    if (process.platform === "win32") {
      setShellSandboxRequestedAtBoot(true);
      setActiveSandboxCapability(windowsProxyOnlyCapability());
      const { substrate } = planWindowsSandbox({ shellRequested: true, workerRequested: false,
        mxc: { state: "available" }, windowsBuild: "10.0.26300.9711" });
      setWindowsSandboxSubstrate(substrate, mxcShellCapability());
      expect(getHostShellExecutionPlan()).toMatchObject({ sandboxed: true, substrate: "mxc" });
    }
    mkdirSync(join(project, ".git"), { recursive: true });
    const executionCwd = scenario === "project allow with raw Windows cwd" && process.platform === "win32"
      ? project[0].toLowerCase() + project.slice(1).replace(/\\/g, "/") : project;
    const bash = new BashTool();
    const execute = vi.spyOn(bash, "execute").mockImplementation(async (input, ctx) => {
      const parsed = parseHostShellExecutionInput(input)!;
      const authority = consumeHostShellExecutionPermitForSpawn({
        permit: ctx.hostShellExecutionPermit, plan: ctx.hostShellExecutionPlan!, toolName: "bash",
        toolUseId: ctx.metadata.toolUseId as string, command: parsed.command, requestedCwd: parsed.cwd,
        executionCwd: ctx.cwd, resolvedCwd: resolveHostShellWorkingDirectory(ctx.cwd, parsed.cwd),
        timeoutSeconds: parsed.timeoutSeconds, executionMode: parsed.executionMode, justification: parsed.justification,
        runInBackground: parsed.runInBackground, allowedDirectories: canonicalizeHostShellAllowedDirectories(ctx.extraAllowedDirectories),
      });
      expect(authority).toBeDefined();
      return { output: "approved", isError: false };
    });
    f.registry.register(bash);
    const running = f.executeAll([{ id: "saved-rule-host", name: "bash",
      input: { command: "printf approved", executionMode: "host", justification: "Verify saved rule" } }], {
      sessionId: SESSION_ID, executionCwd,
      permissionContext: userPermissionContext({ additionalDirectories: [project] }),
    });
    const card = await f.waitForCard();
    const action = scenario.startsWith("project allow") ? "allow" : "deny";
    expect(await invoke(PERMISSIONS.userApprovalRecord, frameEvent(f.windowA), {
      requestId: card.id, args: JSON.stringify(card.args), decision: action, scope: "persistent",
      verdictAtApproval: f.gate.getRequestSnapshot(card.id)?.verdictAtApproval,
      rule: { action, scope: action === "allow" ? "project" : "always", pattern: "Bash(printf *)" },
      intent: { inputOrigin: "user-keyboard", userActivation: true },
    })).toMatchObject({ ok: true });
    invoke(PERMISSIONS.approvalRespond, frameEvent(f.windowA), { ...allowOnceCardAnswer(card), choice: scenario === "user deny-always" ? "deny-always" : scenario === "user deny" ? "deny-once" : "allow-once" });
    const [result] = await running;
    expect(result.content).not.toContain("Permission policy changed");
    if (action === "allow") {
      expect(result.is_error, JSON.stringify(result)).toBeUndefined();
      expect(result.content).toBe("approved");
      expect(execute).toHaveBeenCalledOnce();
    } else {
      expect(result.is_error).toBe(true);
      expect(result.content).toContain("Bash(printf *)");
      expect(execute).not.toHaveBeenCalled();
    }
  });

  it.each([false, true])("persists the card rule with a broken log sink (%s)", async (broken) => {
    const f = await subject("strict");
    vi.stubEnv("AVE_HOME", f.root);
    const { request } = f.queueCard({ toolName: "bash", toolCategory: "shell", args: { command: "printf ready" } });
    await f.waitForCard();
    if (broken) vi.spyOn(console, "log").mockImplementation(() => { throw new Error("sink unavailable"); });
    const response = await invoke(PERMISSIONS.userApprovalRecord, frameEvent(f.windowA), {
      requestId: request.id, args: JSON.stringify(request.args), decision: "allow", scope: "persistent", verdictAtApproval: "low",
      rule: { action: "allow", scope: "always" }, intent: { inputOrigin: "user-keyboard", userActivation: true },
    });
    const file = join(f.root, "permissions.json");
    expect(response).toEqual({ ok: true });
    expect(readFileSync(file, "utf8")).toContain("Bash(printf ready)");
    expect(f.logs.events.filter(({ event }) => event === "approval_remembered")).toHaveLength(broken ? 0 : 1);
  });

  it.each(["session", "project"] as const)("accepts only the exact policy delta for a %s card rule", async (scope) => {
    const f = await subject("strict");
    vi.stubEnv("AVE_HOME", f.root);
    const { request, result } = f.queueCard({ toolName: "bash", toolCategory: "shell", args: { command: "printf ready" } });
    const card = await f.waitForCard();
    expect(card).not.toHaveProperty("ruleSaveTransition");
    const before = f.manager.getPolicyEpoch();
    expect(await invoke(PERMISSIONS.userApprovalRecord, frameEvent(f.windowA), {
      requestId: request.id, args: JSON.stringify(request.args), decision: "allow", scope: scope === "session" ? "session" : "persistent", verdictAtApproval: "low",
      rule: { action: "allow", scope, pattern: "Bash(printf *)" }, intent: { inputOrigin: "user-keyboard", userActivation: true },
    })).toMatchObject({ ok: true });
    invoke(PERMISSIONS.approvalRespond, frameEvent(f.windowA), allowOnceCardAnswer(card));
    const answer = await result;
    expect(f.gate.allowsPolicyTransition(answer, before, f.manager.getPolicyEpoch())).toBe(true);
    expect(f.gate.allowsPolicyTransition(answer, before, f.manager.getPolicyEpoch())).toBe(false);
  });

  it("refuses This project when an ordinary Bash card's directory was replaced", async () => {
    const f = await subject("strict");
    vi.stubEnv("AVE_HOME", f.root);
    setShellSandboxRequestedAtBoot(false);
    const project = join(f.root, "project");
    const original = join(f.root, "original");
    mkdirSync(project);
    const bash = new BashTool();
    const execute = vi.spyOn(bash, "execute").mockResolvedValue({ output: "mock launch", isError: false });
    f.registry.register(bash);
    const running = f.executeAll([{ id: "project-rule-cwd", name: "bash", input: { command: "printf ready" } }], {
      sessionId: SESSION_ID, executionCwd: project,
      permissionContext: userPermissionContext({ additionalDirectories: [project] }),
    });
    const card = await f.waitForCard();
    expect(card.allowedChoices).toBeUndefined();
    expect(card.shellRule?.persistentAllowed).toBe(true);
    const issued = captureShellWorkingDirectoryIdentity(project);
    expect(issued).toBeDefined();
    renameSync(project, original);
    mkdirSync(project);
    const replacement = projectRulesLocation(f.root, project);
    expect(captureShellWorkingDirectoryIdentity(project)?.ino).not.toBe(issued?.ino);

    const response = await invoke(PERMISSIONS.userApprovalRecord, frameEvent(f.windowA), {
      requestId: card.id, args: JSON.stringify(card.args), decision: "allow", scope: "persistent",
      verdictAtApproval: f.gate.getRequestSnapshot(card.id)?.verdictAtApproval,
      rule: { action: "allow", scope: "project" }, intent: { inputOrigin: "user-keyboard", userActivation: true },
    });
    expect.soft(response).toMatchObject({ ok: false });
    expect.soft(existsSync(replacement.filePath)).toBe(false);
    invoke(PERMISSIONS.approvalRespond, frameEvent(f.windowA), allowOnceCardAnswer(card));
    expect((await running)[0]?.is_error).toBe(true);
    expect(execute).not.toHaveBeenCalled();
  });

  it.each([
    ["project", "moves its marker before saving"],
    ["project", "moves its marker while saving"],
    ["project", "loses its marker without changing its root path"],
    ["project", "is replaced at the same path"],
    ["project", "is replaced with a fresh working directory below it"],
    ["project", "is replaced as the working directory"],
    ["project", "keeps its root but replaces the working directory before saving"],
    ["project", "keeps its root but replaces the working directory while saving"],
    ["session", "keeps its root but replaces the working directory before saving"],
    ["session", "keeps its root but replaces the working directory while saving"],
    ["always", "keeps its root but replaces the working directory before saving"],
    ["always", "keeps its root but replaces the working directory while saving"],
  ] as const)("refuses the %s choice when the issued repository %s", async (scope, scenario) => {
    const f = await subject("strict");
    vi.stubEnv("AVE_HOME", f.root);
    setShellSandboxRequestedAtBoot(false);
    const outer = join(f.root, "outer");
    const inner = join(outer, "inner");
    const sameRootWithoutMarker = scenario === "loses its marker without changing its root path";
    const replacesOnlyCwd = scenario === "keeps its root but replaces the working directory before saving" ||
      scenario === "keeps its root but replaces the working directory while saving";
    const duringSave = scenario === "moves its marker while saving" || scenario === "keeps its root but replaces the working directory while saving";
    const replacesCwd = replacesOnlyCwd || scenario === "is replaced with a fresh working directory below it" || scenario === "is replaced as the working directory";
    const cwd = sameRootWithoutMarker || scenario === "is replaced as the working directory" ? inner : join(inner, "work");
    mkdirSync(cwd, { recursive: true });
    for (const root of sameRootWithoutMarker ? [inner] : [outer, inner]) {
      const marker = join(root, ".git");
      mkdirSync(join(marker, "objects"), { recursive: true });
      mkdirSync(join(marker, "refs"));
      writeFileSync(join(marker, "HEAD"), "ref: refs/heads/main\n");
    }
    const userStore = join(f.root, "permissions.json");
    const innerStore = projectRulesLocation(f.root, cwd);
    const outerStore = projectRulesLocation(f.root, outer);
    const issuedCwd = captureShellWorkingDirectoryIdentity(cwd);
    expect(issuedCwd).toBeDefined();
    expect(innerStore.filePath).not.toBe(outerStore.filePath);

    const bash = new BashTool();
    const execute = vi.spyOn(bash, "execute").mockResolvedValue({ output: "mock launch", isError: false });
    f.registry.register(bash);
    const invokeShell = (id: string) => f.executeAll([{ id, name: "bash", input: { command: "printf ready" } }], {
      sessionId: SESSION_ID, executionCwd: cwd,
      permissionContext: userPermissionContext({ additionalDirectories: [cwd] }),
    });
    const running = invokeShell("nested-project-rule");
    const card = await f.waitForCard();
    expect(card.shellRule).toMatchObject({ exactRule: "Bash(printf ready)", sessionAllowed: true, persistentAllowed: true, projectRoot: innerStore.projectRoot });
    const snapshot = f.gate.getRequestSnapshot(card.id);
    const replaced = replacesCwd || scenario === "is replaced at the same path";
    const currentStore = replaced || sameRootWithoutMarker ? innerStore : outerStore;
    const moveMarker = () => {
      renameSync(join(inner, ".git"), join(inner, "former-marker"));
      expect(captureShellWorkingDirectoryIdentity(cwd)).toEqual(issuedCwd);
      expect(projectRulesLocation(f.root, cwd)).toEqual(currentStore);
    };
    const replaceOnlyCwd = () => {
      renameSync(cwd, join(inner, "former-work"));
      mkdirSync(cwd);
      expect(captureShellWorkingDirectoryIdentity(cwd)?.ino).not.toBe(issuedCwd?.ino);
      const projectRoot = snapshot?.shellRuleProjectRoot;
      expect(projectRoot && matchesProjectRuleRootBinding(cwd, projectRoot)).toBe(true);
      // A held save runs after the card is answered, when the gate no longer holds the request.
      if (!duringSave) expect(f.gate.capturePendingRequestAuthority(card.id)?.isWorkingDirectoryCurrent()).toBe(false);
    };
    const changeScope = replacesOnlyCwd ? replaceOnlyCwd : moveMarker;
    if (replaced && !replacesOnlyCwd) {
      const former = join(outer, "former-inner");
      renameSync(inner, former);
      mkdirSync(inner);
      renameSync(join(former, ".git"), join(inner, ".git"));
      if (replacesCwd) {
        if (cwd !== inner) mkdirSync(cwd);
        expect(captureShellWorkingDirectoryIdentity(cwd)?.ino).not.toBe(issuedCwd?.ino);
      } else {
        renameSync(join(former, "work"), cwd);
        expect(captureShellWorkingDirectoryIdentity(cwd)).toEqual(issuedCwd);
      }
      expect(projectRulesLocation(f.root, cwd)).toEqual(innerStore);
    } else if (!duringSave) {
      changeScope();
    } else if (scope !== "session") {
      const read = homeTrust.readAveHomeInput;
      const saveFile = scope === "always" ? userStore : innerStore.filePath;
      const spy = vi.spyOn(homeTrust, "readAveHomeInput").mockImplementation(async (...args) => {
        const input = await read(...args);
        if (args[0] === saveFile) {
          spy.mockRestore();
          expect.soft(existsSync(saveFile)).toBe(false);
          changeScope();
        }
        return input;
      });
    }

    const record = {
      requestId: card.id, args: JSON.stringify(card.args), decision: "allow", scope: scope === "session" ? "session" : "persistent",
      verdictAtApproval: snapshot?.verdictAtApproval,
      rule: { action: "allow", scope }, intent: { inputOrigin: "user-keyboard", userActivation: true },
    };
    if (replacesCwd) {
      expect(await invoke(PERMISSIONS.userApprovalRecord, frameEvent(f.windowB), record)).toEqual(UNAUTHORIZED_FRAME);
      expect(f.gate.getRequestSnapshot(card.id)).not.toBeNull();
    }
    const response = await invoke(PERMISSIONS.userApprovalRecord, frameEvent(f.windowA), record);
    if (duringSave) {
      // The rule is written once the answer stands: a scope that changes during that write refuses the call and saves nothing.
      expect.soft(response).toEqual({ ok: true });
      if (scope === "session") {
        const refresh = approvalPersistence.refreshApprovalPersistence;
        vi.spyOn(approvalPersistence, "refreshApprovalPersistence").mockImplementationOnce(async (guard) => {
          await refresh(guard);
          changeScope();
        });
      }
      invoke(PERMISSIONS.approvalRespond, frameEvent(f.windowA), allowOnceCardAnswer(card));
      expect((await running)[0]).toMatchObject({ is_error: true, content: expect.stringContaining("project-scope-changed") });
    } else {
      expect.soft(response).toMatchObject({ ok: false, error: "project-scope-changed" });
      expect.soft(f.windowA.webContents.send).toHaveBeenCalledWith(IPC_APPROVAL_SETTLED, { requestId: card.id });
    }
    expect.soft(existsSync(innerStore.filePath)).toBe(false);
    expect.soft(existsSync(outerStore.filePath)).toBe(false);
    expect.soft(existsSync(userStore)).toBe(false);
    expect.soft(f.manager.listSessionRules(SESSION_ID)).toEqual([]);
    expect(projectRulesLocation(f.root, cwd)).toEqual(currentStore);
    expect(f.gate.getRequestSnapshot(card.id)).toBeNull();
    expect((await running)[0]?.is_error).toBe(true);
    expect(execute).not.toHaveBeenCalled();

    const nextCard = deferred<ApprovalRequest>();
    f.windowA.webContents.send.mockImplementation((channel: string, request: ApprovalRequest) => {
      if (channel === IPC_APPROVAL_REQUEST) nextCard.resolve(request);
    });
    const retried = invokeShell("fresh-project-rule");
    const fresh = await Promise.race([
      nextCard.promise,
      retried.then(() => { throw new Error("Shell retry settled without a fresh card"); }),
    ]);
    expect(fresh.id).not.toBe(card.id);
    expect(fresh.shellRule?.projectRoot).toBe(currentStore.projectRoot);
    invoke(PERMISSIONS.approvalRespond, frameEvent(f.windowA), { ...allowOnceCardAnswer(fresh), choice: "deny-once" });
    expect((await retried)[0]?.is_error).toBe(true);
    expect(execute).not.toHaveBeenCalled();
  });

  it("burns a policy receipt on a mismatched consumption attempt", async () => {
    const f = await subject("strict");
    vi.stubEnv("AVE_HOME", f.root);
    const { request, result } = f.queueCard({ toolName: "bash", toolCategory: "shell", args: { command: "printf ready" } });
    const card = await f.waitForCard();
    const before = f.manager.getPolicyEpoch();
    expect(await invoke(PERMISSIONS.userApprovalRecord, frameEvent(f.windowA), {
      requestId: request.id, args: JSON.stringify(request.args), decision: "allow", scope: "persistent", verdictAtApproval: "low",
      rule: { action: "allow", scope: "always" }, intent: { inputOrigin: "user-keyboard", userActivation: true },
    })).toMatchObject({ ok: true });
    invoke(PERMISSIONS.approvalRespond, frameEvent(f.windowA), allowOnceCardAnswer(card));
    const answer = await result;
    expect(f.gate.allowsPolicyTransition(answer, "forged-epoch", f.manager.getPolicyEpoch())).toBe(false);
    expect(f.gate.allowsPolicyTransition(answer, before, f.manager.getPolicyEpoch())).toBe(false);
  });

  it.each(["parallel saves", "answer while saving", "invalid signature"] as const)("never grants a transition for %s", async (scenario) => {
    const f = await subject("strict");
    vi.stubEnv("AVE_HOME", f.root);
    const { request, result } = f.queueCard({ toolName: "bash", toolCategory: "shell", args: { command: "printf ready" } });
    const card = await f.waitForCard();
    const before = f.manager.getPolicyEpoch();
    const save = () => invoke(PERMISSIONS.userApprovalRecord, frameEvent(f.windowA), {
      requestId: request.id, args: JSON.stringify(request.args), decision: "allow", scope: "persistent", verdictAtApproval: "low",
      rule: { action: "allow", scope: "always" }, intent: { inputOrigin: "user-keyboard", userActivation: true },
    });
    if (scenario === "invalid signature") {
      expect(await save()).toMatchObject({ ok: true });
      invoke(PERMISSIONS.approvalRespond, frameEvent(f.windowA), { ...allowOnceCardAnswer(card), hmac: "invalid" });
      const answer = await result;
      expect(answer.choice).toBe("deny-once");
      expect(f.gate.allowsPolicyTransition(answer, before, f.manager.getPolicyEpoch())).toBe(false);
      return;
    }
    const { promise: held, resolve: release } = f.hold();
    const entered = deferred<void>();
    const add = f.manager.addRulePersist.bind(f.manager);
    vi.spyOn(f.manager, "addRulePersist").mockImplementationOnce(async (...args) => { entered.resolve(); await held; await add(...args); });
    const saving = save();
    try {
      await entered.promise;
      if (scenario === "parallel saves") {
        expect(await save()).toMatchObject({ ok: true });
        release();
        expect(await saving).toMatchObject({ ok: true });
        invoke(PERMISSIONS.approvalRespond, frameEvent(f.windowA), allowOnceCardAnswer(card));
      } else {
        invoke(PERMISSIONS.approvalRespond, frameEvent(f.windowA), allowOnceCardAnswer(card));
        release();
        expect(await saving).toMatchObject({ ok: false });
      }
      const answer = await result;
      expect(f.gate.allowsPolicyTransition(answer, before, f.manager.getPolicyEpoch())).toBe(false);
    } finally {
      release();
      await saving;
    }
  });

  it.each(["one save", "sequential saves", "before", "during", "between", "after", "failed save", "deny save"] as const)("binds policy transition proof to its exact card: %s", async (scenario) => {
    const f = await subject("strict");
    vi.stubEnv("AVE_HOME", f.root);
    const { request, result } = f.queueCard({ toolName: "bash", toolCategory: "shell", args: { command: "printf ready" } });
    const card = await f.waitForCard();
    const before = f.manager.getPolicyEpoch();
    const save = (pattern = "Bash(printf *)", action: "allow" | "deny" = "allow") => invoke(PERMISSIONS.userApprovalRecord, frameEvent(f.windowA), {
      requestId: request.id, args: JSON.stringify(request.args), decision: action, scope: "persistent", verdictAtApproval: "low",
      rule: { action, scope: "always", pattern }, intent: { inputOrigin: "user-keyboard", userActivation: true },
    });
    if (scenario === "before") f.manager.setRules([]);
    if (scenario === "during") {
      const add = f.manager.addRulePersist.bind(f.manager);
      vi.spyOn(f.manager, "addRulePersist").mockImplementation(async (...args) => { await add(...args); f.manager.setRules([]); });
    }
    if (scenario === "deny save") expect(await save("Bash(printf *)", "deny")).toMatchObject({ ok: true });
    else if (scenario === "failed save") expect(await save("Bash(unrelated *)")).toMatchObject({ ok: false });
    else expect(await save()).toMatchObject({ ok: true });
    if (scenario === "between" || scenario === "after") f.manager.setRules([]);
    if (scenario === "between" || scenario === "sequential saves") expect(await save("Bash(printf ready)")).toMatchObject({ ok: true });
    invoke(PERMISSIONS.approvalRespond, frameEvent(f.windowA), allowOnceCardAnswer(card));
    const answer = await result;
    expect(f.gate.allowsPolicyTransition({ ...answer }, before, f.manager.getPolicyEpoch())).toBe(false);
    const allowed = scenario === "one save" || scenario === "sequential saves" || scenario === "deny save";
    expect(f.gate.allowsPolicyTransition(answer, before, f.manager.getPolicyEpoch())).toBe(allowed);
    expect(f.gate.allowsPolicyTransition(answer, before, f.manager.getPolicyEpoch())).toBe(false);
    expect(f.execute).not.toHaveBeenCalled();
  });

  it.each(["own save", "unrelated before", "unrelated during", "unrelated after"] as const)("checks the exact host shell action after a prefix save: %s", async (scenario) => {
    const f = await subject("strict");
    vi.stubEnv("AVE_HOME", f.root);
    const bash = new BashTool();
    const execute = vi.spyOn(bash, "execute");
    f.registry.register(bash);
    const running = f.executeAll([{
      id: "prefix-host-action", name: "bash",
      input: { command: "printf prefix-proof", executionMode: "host", justification: "Print one local value", timeoutSeconds: 1 },
    }], {
      sessionId: SESSION_ID, executionCwd: f.root,
      permissionContext: userPermissionContext({ additionalDirectories: [f.root] }),
    });
    const card = await f.waitForCard();
    expect(execute).not.toHaveBeenCalled();
    expect(card.shellRule?.persistentAllowed).toBe(true);
    if (scenario === "unrelated before") f.manager.setRules([]);
    if (scenario === "unrelated during") {
      const add = f.manager.addRulePersist.bind(f.manager);
      vi.spyOn(f.manager, "addRulePersist").mockImplementation(async (...args) => { await add(...args); f.manager.setRules([]); });
    }
    const epochAtSave = f.manager.getPolicyEpoch();
    expect(await invoke(PERMISSIONS.userApprovalRecord, frameEvent(f.windowA), {
      requestId: card.id, args: JSON.stringify(card.args), decision: "allow", scope: "persistent",
      verdictAtApproval: f.gate.getRequestSnapshot(card.id)?.verdictAtApproval,
      rule: { action: "allow", scope: "always", pattern: "Bash(printf *)" },
      intent: { inputOrigin: "user-keyboard", userActivation: true },
    })).toMatchObject({ ok: true });
    // The rule is held until the owner judges the answer.
    expect(f.manager.getPolicyEpoch()).toBe(epochAtSave);
    if (scenario === "unrelated after") f.manager.setRules([]);
    invoke(PERMISSIONS.approvalRespond, frameEvent(f.windowA), allowOnceCardAnswer(card));
    const [result] = await running;
    if (scenario === "own save") {
      expect(result.is_error, JSON.stringify(result)).toBeUndefined();
      expect(result.content).toBe("prefix-proof");
      expect(execute).toHaveBeenCalledOnce();
    } else {
      expect(result.is_error).toBe(true);
      expect(result.content).toContain("Permission policy changed");
      expect(execute).not.toHaveBeenCalled();
    }
  });

  it.each(["session allow, refused", "always allow, refused", "always allow, stands", "always deny, refused"] as const)("saves a card's rule only for the answer the owner judged: %s", async (scenario) => {
    const f = await subject("strict");
    vi.stubEnv("AVE_HOME", f.root);
    const bash = new BashTool();
    const execute = vi.spyOn(bash, "execute");
    f.registry.register(bash);
    const running = f.executeAll([{
      id: "judged-rule-save", name: "bash",
      input: { command: "printf prefix-proof", executionMode: "host", justification: "Print one local value", timeoutSeconds: 1 },
    }], { sessionId: SESSION_ID, executionCwd: f.root, permissionContext: userPermissionContext({ additionalDirectories: [f.root] }) });
    const card = await f.waitForCard();
    const action = scenario.startsWith("always deny") ? "deny" : "allow";
    const scope = scenario.startsWith("session") ? "session" : "always";
    const persist = vi.spyOn(f.manager, "addRulePersist");
    const rows = () => f.logs.events.filter(({ event }) => event === "approval_remembered");
    expect(await invoke(PERMISSIONS.userApprovalRecord, frameEvent(f.windowA), {
      requestId: card.id, args: JSON.stringify(card.args), decision: action, scope: scope === "session" ? "session" : "persistent",
      verdictAtApproval: f.gate.getRequestSnapshot(card.id)?.verdictAtApproval,
      rule: { action, scope, pattern: "Bash(printf *)" },
      intent: { inputOrigin: "user-keyboard", userActivation: true },
    })).toMatchObject({ ok: true });
    // An allow waits for the owner's judgement; a deny is saved as the person's deny whatever follows.
    expect(persist).toHaveBeenCalledTimes(action === "deny" ? 1 : 0);
    expect(f.manager.listSessionRules(SESSION_ID)).toEqual([]);
    expect(rows()).toHaveLength(action === "deny" ? 1 : 0);
    if (scenario.endsWith("refused")) await f.manager.addRulePersist({ pattern: "Bash(unrelated *)", action: "deny" }, { kind: "user" });
    persist.mockClear();
    invoke(PERMISSIONS.approvalRespond, frameEvent(f.windowA), { ...allowOnceCardAnswer(card), choice: action === "deny" ? "deny-always" : "allow-once" });
    const [result] = await running;
    if (scenario === "always allow, stands") {
      expect(result.is_error, JSON.stringify(result)).toBeUndefined();
      expect(execute).toHaveBeenCalledOnce();
      expect(persist.mock.calls.map(([rule]) => rule)).toEqual([{ pattern: "Bash(printf *)", action: "allow" }]);
      expect(rows()).toHaveLength(1);
      return;
    }
    expect(result.is_error).toBe(true);
    expect(execute).not.toHaveBeenCalled();
    expect(persist).not.toHaveBeenCalled();
    expect(f.manager.listSessionRules(SESSION_ID)).toEqual([]);
    expect(rows()).toHaveLength(action === "deny" ? 1 : 0);
    if (action === "allow") expect(result.content).toContain("Permission policy changed");
  });

  it.each(["stands", "policy changed", "destination refused", "declined"] as const)("holds the edited network allow when consent %s", async (outcome) => {
    const f = await subject("strict");
    vi.stubEnv("AVE_HOME", f.root);
    const request = createApprovalGateEgressRequester(f.gate, f.manager)({
      origin: "shell", sessionId: SESSION_ID, toolName: "bash", toolUseId: "network-call",
      destination: { host: "downloads.example.com", port: 443 }, network: "public",
      scopes: ["once", "session", "always"], workspaceRoot: f.root, abortSignal: undefined,
    });
    const card = await f.waitForCard();
    expect(card.egressHost?.scopes).toContain("always");
    const pattern = "Network(*.example.com)";
    const persist = vi.spyOn(f.manager, "addRulePersist");
    const currentCheck = f.manager.checkLoadedNetworkPermission.bind(f.manager);
    const check = vi.spyOn(f.manager, "checkLoadedNetworkPermission");
    expect(await invoke(PERMISSIONS.userApprovalRecord, frameEvent(f.windowA), {
      requestId: card.id, args: JSON.stringify(card.args), decision: "allow", scope: "persistent",
      verdictAtApproval: f.gate.getRequestSnapshot(card.id)?.verdictAtApproval,
      rule: { action: "allow", scope: "always", pattern },
      intent: { inputOrigin: "user-keyboard", userActivation: true },
    })).toMatchObject({ ok: true });
    expect.soft(persist).not.toHaveBeenCalled();
    if (outcome === "policy changed") f.manager.setMode("auto");
    if (outcome === "destination refused") {
      check.mockImplementationOnce((...args) => {
        const current = currentCheck(...args);
        return { ...current, permission: { decision: "deny", reason: "Destination refused.", provenance: RULE_PROVENANCE } };
      });
    }
    const answer = allowOnceCardAnswer(card);
    invoke(PERMISSIONS.approvalRespond, frameEvent(f.windowA), outcome === "declined"
      ? { ...answer, choice: "deny-once" }
      : { ...answer, egressScope: "once" });
    expect(await request).toMatchObject({ allow: outcome === "stands" });
    if (outcome === "stands") {
      expect(check).toHaveBeenCalledBefore(persist);
      expect(persist.mock.calls.map(([rule]) => rule)).toEqual([{ pattern, action: "allow" }]);
    } else {
      expect(persist).not.toHaveBeenCalled();
    }
  });


  it("applies an edited conversation network rule to another matching destination", async () => {
    const f = await subject("strict");
    vi.stubEnv("AVE_HOME", f.root);
    setAveHomeConfigurationRefusedAtBoot(f.root);
    onTestFinished(_resetAveHomePrivacyForTest);
    const destination = { host: "downloads.example.com", port: 443, source: "builtin", network: "public", ruleScopes: ["session"] } as const;
    const answer = createApprovalGateEgressRequester(f.gate, f.manager)({
      origin: "shell", sessionId: SESSION_ID, toolName: "bash", toolUseId: "network-call", destination,
      network: "public", scopes: ["once", "session"], workspaceRoot: f.root, abortSignal: undefined,
    });
    const card = await f.waitForCard();
    const egress = card.egressHost;
    if (egress === undefined) throw new Error("Missing egress card");
    const pattern = "Network(*.example.com)";
    const outcome = describeChoiceOutcome({ model: networkDecisionModel(egress, card.sessionId), request: card }, "allow-session", { editedRule: pattern });
    expect(outcome).toMatchObject({ lifetime: "conversation", persisted: false, subject: {
      kind: "rule", destination: { host: "example.com", subdomains: true },
    } });
    expect(await invoke(PERMISSIONS.userApprovalRecord, frameEvent(f.windowA), {
      requestId: card.id, args: JSON.stringify(card.args), decision: "allow", scope: "session",
      verdictAtApproval: f.gate.getRequestSnapshot(card.id)?.verdictAtApproval,
      rule: { action: "allow", scope: "session", pattern },
      intent: { inputOrigin: "user-keyboard", userActivation: true },
    })).toEqual({ ok: true, warning: "wildcard-allow-sandboxed-only" });
    expect(f.manager.listSessionRules(SESSION_ID)).toEqual([]);
    invoke(PERMISSIONS.approvalRespond, frameEvent(f.windowA), { ...allowOnceCardAnswer(card), egressScope: "once" });
    await expect(answer).resolves.toMatchObject({ allow: true, scope: "once" });

    const context = { sessionId: SESSION_ID, projectRulesCwd: f.root, approvalSurface: "interactive" } as const;
    const later = { ...destination, host: "mirror.example.com", port: 8443 };
    expect((await f.manager.checkNetworkPermission(later, context)).rule).toMatchObject({ decision: "allow", scope: "session" });
    expect((await f.manager.checkNetworkPermission({ ...later, host: "example.com" }, context)).rule).toBeUndefined();
    expect((await f.manager.checkNetworkPermission(later, { ...context, sessionId: "other-conversation" })).rule).toBeUndefined();
  });

  it("saves a public conversation rule while granting the named local destination for one invocation", async () => {
    const f = await subject("strict");
    vi.stubEnv("AVE_HOME", f.root);
    const destination = { host: "nas.local", port: 445 };
    const requester = createApprovalGateEgressRequester(f.gate, f.manager);
    const requested = vi.fn(requester);
    const grants = new EgressGrantStore(join(f.root, "egress-grants.json"));
    const owners = new Map<string, ShellEgressOwner>(["first-invocation", "fresh-invocation"].map(token => [token, {
      kind: "shell", toolName: "bash", toolUseId: token, context: {
        sessionId: SESSION_ID, workspaceRoot: f.root, approvalSurface: "interactive",
      },
    }]));
    const ask = createEgressAskCallback({
      identityStrength: () => "kernel-channel",
      ownerOf: token => owners.get(token),
      abortSignalOf: () => undefined,
      workerAllowedDomains: () => [],
      grants,
      evaluateShellPermission: createShellNetworkPermissionEvaluator(f.manager),
      shellAskEnabled: () => true,
      requester: () => requested,
      audit: () => {},
    });
    const connect = (attributionKey: string) => ask(destination, {
      phase: "resolved", identity: "listener", attributionKey, addresses: ["192.168.1.10"], resolution: "pinned",
    });
    const first = connect("first-invocation");
    onTestFinished(async () => {
      f.gate.disposeAll();
      await first;
    });
    const card = await Promise.race([f.waitForCard(), first.then(result => {
      throw new Error(`Connection settled before the approval card: ${JSON.stringify(result)}`);
    })]);
    const egress = card.egressHost;
    if (egress === undefined) throw new Error("Missing egress card");
    expect(egress).toMatchObject({ network: "local", scopes: ["once", "session"] });
    const pattern = "Network(nas.local)";
    const plan = networkAnswer(egress, "allow-session", pattern);
    expect(plan.egressScope).toBe("once");
    expect(await invoke(PERMISSIONS.userApprovalRecord, frameEvent(f.windowA), {
      requestId: card.id, args: JSON.stringify(card.args), decision: "allow", scope: "session",
      verdictAtApproval: f.gate.getRequestSnapshot(card.id)?.verdictAtApproval,
      rule: plan.rule, intent: { inputOrigin: "user-keyboard", userActivation: true },
    })).toEqual({ ok: true });
    expect(f.manager.listSessionRules(SESSION_ID)).toEqual([]);
    invoke(PERMISSIONS.approvalRespond, frameEvent(f.windowA), {
      ...allowOnceCardAnswer(card), choice: plan.choice, egressScope: plan.egressScope,
    });
    await expect(first).resolves.toBe(true);
    await expect(connect("first-invocation")).resolves.toBe(true);
    expect(requested).toHaveBeenCalledTimes(1);

    requested.mockResolvedValueOnce({ allow: false, reason: "Declined the fresh invocation" });
    await expect(connect("fresh-invocation")).resolves.toMatchObject({ allow: false, reason: "Declined the fresh invocation" });
    expect(requested).toHaveBeenCalledTimes(2);
    const context = { sessionId: SESSION_ID, projectRulesCwd: f.root, approvalSurface: "interactive" } as const;
    const publicSubject = { ...destination, port: 8443, source: "builtin", network: "public", ruleScopes: ["session"] } as const;
    expect((await f.manager.checkNetworkPermission(publicSubject, context)).rule).toMatchObject({ decision: "allow", scope: "session" });
    expect((await f.manager.checkNetworkPermission(publicSubject, { ...context, sessionId: "other" })).rule).toBeUndefined();

    const outcome = describeChoiceOutcome({ model: networkDecisionModel(egress, card.sessionId), request: card }, "allow-session", { editedRule: pattern });
    expect(outcome).toMatchObject({ lifetime: "conversation", invocationGrant: { kind: "destination", network: "local", ...destination } });
    if (outcome === null) throw new Error("Missing edited outcome");
    const copy = choiceOutcomeText((key, vars) => translate("en", key, vars), outcome);
    expect(copy).toMatch(/public connections.*this conversation/i);
    expect(copy).toMatch(/local.*current invocation.*new invocation.*ask/i);
  });

  it("keeps a direct network ask answer only for the same destination and conversation", async () => {
    const f = await subject("strict");
    vi.stubEnv("AVE_HOME", f.root);
    await f.manager.addRulePersist({ pattern: "Network(*.example.com)", action: "ask" }, { kind: "user" });
    const destination = { host: "downloads.example.com", port: 443, source: "builtin", network: "public" } as const;
    const answer = createApprovalGateEgressRequester(f.gate, f.manager)({
      origin: "shell", sessionId: SESSION_ID, toolName: "bash", toolUseId: "network-call", destination,
      network: "public", scopes: ["once", "session"], workspaceRoot: f.root, abortSignal: undefined,
    });
    const card = await f.waitForCard();
    expect(card.allowedChoices).toContain("allow-session");
    expect(card.explicitAskRule).toBe(true);
    const outcome = describeChoiceOutcome({ model: conversationAskDecisionModel(true), request: card }, "allow-session");
    expect(outcome).toMatchObject({ lifetime: "conversation", persisted: false, subject: {
      kind: "destination", host: destination.host, port: destination.port, directAsk: true,
    } });
    invoke(PERMISSIONS.approvalRespond, frameEvent(f.windowA), {
      ...allowOnceCardAnswer(card), choice: "allow-session", egressScope: "once",
    });
    await expect(answer).resolves.toEqual({ allow: true, scope: "once", oneConnection: true });

    const context = { sessionId: SESSION_ID, projectRulesCwd: f.root, approvalSurface: "interactive" } as const;
    expect((await f.manager.checkNetworkPermission(destination, context)).permission).toMatchObject({
      decision: "allow", reasonCode: "ask-rule-conversation-allow",
    });
    expect((await f.manager.checkNetworkPermission({ ...destination, port: 8443 }, context)).permission.decision).toBe("ask");
    expect((await f.manager.checkNetworkPermission(destination, { ...context, sessionId: "other-conversation" })).permission.decision).toBe("ask");
    expect(f.manager.listSessionRules(SESSION_ID)).toEqual([]);
  });

  it.each(["stands", "stale", "denied", "declined"] as const)("holds a child card's remembered allow when the answer %s", async (outcome) => {
    const f = await subject("strict");
    vi.stubEnv("AVE_HOME", f.root);
    const childGate = makeSubAgentApprovalAdapter(f.gate, "child task", null);
    const id = randomUUID();
    const asked: PermissionCheckResult = { decision: "ask", reason: "manual review", provenance: RULE_PROVENANCE };
    let current = asked;
    const opened = openPendingAnswerCard(f.manager, asked, () => current, "stale-refused", {
      gate: childGate, requestId: id, action: "tool-use:child", uses: ["rule-save"],
    });
    const { result } = f.queueCard({ id }, opened, childGate);
    const card = await f.waitForCard();
    expect(card.reason).toContain("child task");
    expect(card.persistentAllowAllowed).toBe(true);
    expect(await invoke(PERMISSIONS.userApprovalRecord, frameEvent(f.windowA), {
      requestId: card.id, args: JSON.stringify(card.args), decision: "allow", scope: "persistent",
      verdictAtApproval: "low", intent: { inputOrigin: "user-keyboard", userActivation: true },
    })).toEqual({ ok: true });
    expect.soft(await approvals.listApprovals()).toEqual([]);

    if (outcome === "stale") current = { ...asked, forceModal: true };
    if (outcome === "denied") current = { decision: "deny", reason: "The current policy denies this action.", provenance: RULE_PROVENANCE };
    invoke(PERMISSIONS.approvalRespond, frameEvent(f.windowA), {
      ...allowOnceCardAnswer(card), choice: outcome === "declined" ? "deny-once" : "allow-always",
    });
    const answer = await result;
    expect(personAnswerStands(opened, answer)).toBe(outcome === "stands");
    expect(opened.verdict?.kind).toBe(outcome);
    expect(await saveStandingAnswerRule(opened, answer)).toEqual({ saved: outcome === "stands" });
    expect(await approvals.listApprovals()).toEqual(outcome === "stands"
      ? [expect.objectContaining({ decision: "allow", scope: "persistent", toolName: "write_probe" })]
      : []);
  });

  it("leaves a later request unaffected when a card was opened but never asked", async () => {
    const f = await subject("strict");
    const id = randomUUID();
    const asked = { decision: "ask" as const, reason: "manual review", provenance: RULE_PROVENANCE };
    openPendingAnswerCard(f.manager, asked, () => asked, "stale-refused", {
      gate: f.gate, requestId: id, action: "tool-use:abandoned", uses: ["rule-save"],
    });
    const { result } = f.queueCard({ id });
    const card = await f.waitForCard();
    expect(f.gate.defersAllowSaves(id)).toBe(false);
    invoke(PERMISSIONS.approvalRespond, frameEvent(f.windowA), { ...allowOnceCardAnswer(card), choice: "deny-once" });
    expect((await result).choice).toBe("deny-once");
  });

  it("holds only one save on a card", async () => {
    const f = await subject("strict");
    const id = randomUUID();
    const asked = { decision: "ask" as const, reason: "manual review", provenance: RULE_PROVENANCE };
    const opened = openPendingAnswerCard(f.manager, asked, () => asked, "stale-refused", {
      gate: f.gate, requestId: id, action: "tool-use:save", uses: ["rule-save"],
    });
    const { result } = f.queueCard({ id }, opened);
    const card = await f.waitForCard();
    const first = vi.fn(async () => {
      const from = f.manager.getPolicyEpoch();
      f.manager.addSessionRule(SESSION_ID, "Bash(printf ready)");
      return { ok: true, store: "rules", from, to: f.manager.getPolicyEpoch(), scope: "session" } as const;
    });
    const second = vi.fn(async () => ({ ok: false, error: "rule-save-failed" }) as const);
    expect(f.gate.stageAllowSave(id, first)).toBe(true);
    expect.soft(f.gate.stageAllowSave(id, second)).toBe(false);
    invoke(PERMISSIONS.approvalRespond, frameEvent(f.windowA), allowOnceCardAnswer(card));
    const answer = await result;
    expect(personAnswerStands(opened, answer)).toBe(true);
    expect(first).not.toHaveBeenCalled();
    expect(await saveStandingAnswerRule(opened, answer)).toEqual({ saved: true });
    expect(first).toHaveBeenCalledOnce();
    expect(second).not.toHaveBeenCalled();
    expect(await saveStandingAnswerRule(opened, answer)).toEqual({ saved: false });
  });

  it("writes a held allow only against a standing answer that names the rule-save use", async () => {
    const f = await subject("strict");
    vi.stubEnv("AVE_HOME", f.root);
    const id = randomUUID();
    const asked = { decision: "ask" as const, reason: "manual review", provenance: RULE_PROVENANCE };
    const opened = openPendingAnswerCard(f.manager, asked, () => asked, "stale-refused", { gate: f.gate, requestId: id, action: "tool-use:held", uses: ["shell-permit"] });
    const savingCard = openPendingAnswerCard(f.manager, asked, () => asked, "stale-refused", { gate: f.gate, requestId: id, action: "tool-use:held", uses: ["rule-save"] });
    const { request, result } = f.queueCard({ id, toolName: "bash", toolCategory: "shell", args: { command: "printf ready" } }, savingCard);
    const card = await f.waitForCard();
    const persist = vi.spyOn(f.manager, "addRulePersist");
    expect(await invoke(PERMISSIONS.userApprovalRecord, frameEvent(f.windowA), {
      requestId: request.id, args: JSON.stringify(request.args), decision: "allow", scope: "persistent", verdictAtApproval: "low",
      rule: { action: "allow", scope: "always" }, intent: { inputOrigin: "user-keyboard", userActivation: true },
    })).toMatchObject({ ok: true });
    invoke(PERMISSIONS.approvalRespond, frameEvent(f.windowA), allowOnceCardAnswer(card));
    const answer = await result;
    expect(personAnswerStands(opened, answer)).toBe(true);
    if (opened.verdict?.kind !== "stands") throw new Error("The answer did not stand");
    const proof = opened.verdict.proof;
    expect(await f.gate.commitStagedAllowSaves(answer, proof, "tool-use:held")).toEqual({ saved: false, refusal: "Permission policy changed while approval was pending" });
    // The held save went with the refused attempt.
    expect(await f.gate.commitStagedAllowSaves(answer, proof, "tool-use:held")).toEqual({ saved: false });
    expect(persist).not.toHaveBeenCalled();
  });

  it("lets only the current owner record a durable exact approval from a pending card", async () => {
    const f = await subject("strict");
    vi.stubEnv("AVE_HOME", f.root);
    const { request } = f.queueCard();
    const card = await f.waitForCard();
    expect(f.gate.getRequestSnapshot(request.id)).toMatchObject({ durableApprovalRecordAllowed: true, persistentAllowAllowed: true, verdictAtApproval: "low" });
    const payload = { requestId: request.id, args: JSON.stringify(request.args), scope: "persistent", verdictAtApproval: "low", intent: { inputOrigin: "user-keyboard", userActivation: true }, nlJustification: "owner one approved" };
    expect(await invoke(PERMISSIONS.userApprovalRecord, frameEvent(f.windowB), payload)).toEqual(UNAUTHORIZED_FRAME);
    expect(await approvals.listApprovals()).toEqual([]);
    expect(await invoke(PERMISSIONS.userApprovalRecord, frameEvent(f.windowA), payload)).toEqual({ ok: true });
    expect(await approvals.listApprovals()).toEqual([expect.objectContaining({ decision: "allow", scope: "persistent", toolName: "write_probe", nlJustification: "owner one approved" })]);
    const stored = readFileSync(approvals.userApprovalFilePath(), "utf8");
    const generation = approvals.getUserApprovalGeneration();
    f.setOwner(f.windowB);
    expect(await invoke(PERMISSIONS.userApprovalRecord, frameEvent(f.windowA), { ...payload, nlJustification: "stale owner" })).toEqual(UNAUTHORIZED_FRAME);
    expect(approvals.getUserApprovalGeneration()).toBe(generation);
    expect(readFileSync(approvals.userApprovalFilePath(), "utf8")).toBe(stored);
    expect(await invoke(PERMISSIONS.userApprovalRecord, frameEvent(f.windowB), { ...payload, nlJustification: "owner two approved" })).toEqual({ ok: true });
    expect(await approvals.listApprovals()).toEqual([expect.objectContaining({ decision: "allow", nlJustification: "owner two approved" })]);
    expect(f.gate.pendingCount).toBe(1);
    expect(f.execute).not.toHaveBeenCalled();
    invoke(PERMISSIONS.approvalRespond, frameEvent(f.windowB), allowOnceCardAnswer(card));
  });

  it("reports a durable exact approval refused by a refused home folder and records nothing", async () => {
    const f = await subject("strict");
    vi.stubEnv("AVE_HOME", f.root);
    const { request } = f.queueCard();
    const card = await f.waitForCard();
    setAveHomeConfigurationRefusedAtBoot(f.root);
    try {
      expect(await invoke(PERMISSIONS.userApprovalRecord, frameEvent(f.windowA), {
        requestId: request.id, args: JSON.stringify(request.args), scope: "persistent", verdictAtApproval: "low",
        intent: { inputOrigin: "user-keyboard", userActivation: true }, nlJustification: null,
      })).toEqual({ ok: false, error: HOME_FOLDER_REFUSED, message: expect.stringMatching(/Fix the folder permissions first/) });
      expect(await approvals.listApprovals()).toEqual([]);
    } finally {
      _resetAveHomePrivacyForTest();
    }
    expect(existsSync(approvals.userApprovalFilePath())).toBe(false);
    invoke(PERMISSIONS.approvalRespond, frameEvent(f.windowA), allowOnceCardAnswer(card));
  });

  it.each(["session", "persistent", "global"] as const)("applies evidence choice %s when the home folder is refused", async scope => {
    const f = await subject("strict");
    vi.stubEnv("AVE_HOME", f.root);
    setAveHomeConfigurationRefusedAtBoot(f.root);
    onTestFinished(_resetAveHomePrivacyForTest);

    const pluginId = "fixture-writer";
    const instance = { handlers: {} };
    const factory = () => instance;
    recordPluginFactoryIntegrity(factory, pluginId, {
      installSource: "marketplace", artifactSha256: "a".repeat(64), signerKeyId: "fixture-signer", rung: null, sourceOrigin: null,
    });
    bindPluginInstanceIntegrity(instance, factory);
    const input = {
      toolName: "artifact_publish", source: "plugin" as const, category: "write" as const, pluginId, runtimeInstance: instance,
      finalInput: { operation: "publish" }, pathFields: ["path"], trustOrigin: "llm-tool-arg" as const, executionCwd: f.root,
      allowedDirectories: [f.root], sensitivePathsAdjacent: [], ownerPluginSandboxRoot: join(f.root, "plugin-state"),
      sandboxCapability: { kind: "none" as const, confidence: "verified" as const, platform: process.platform, reason: "unconfined" },
    };
    const ruleVerdict = new RuleBasedRiskClassifier().classify(input);
    const basis = createPluginReadjudicationBasis({ ...input, ruleVerdict });
    expect(basis).toBeDefined();
    const { result } = f.queueCard({
      toolName: input.toolName, source: input.source, toolCategory: input.category, sourcePluginId: pluginId,
      args: input.finalInput, trustOrigin: input.trustOrigin, ruleVerdict, reviewerVerdict: undefined, readjudicationBasis: basis,
      evaluationContext: buildPermissionEvaluationContext({
        policyMode: "strict", headless: false, source: input.source, category: input.category, trustOrigin: input.trustOrigin,
        executionCwd: f.root, allowedDirectories: [f.root], pathFields: ["path"], targetFilePaths: [], sensitivePathsAdjacent: [],
      }),
    });
    const card = await f.waitForCard();
    expect(card.readjudication).toEqual(basis?.evidence);
    expect(card.homeFolderRefused).toBe(true);
    const model = exactDecisionModel({
      sessionOnly: false, hasSession: true, allowRefusalKey: null, denyRefusalKey: null, settingsEditing: false,
    });
    const choice = scope === "session" ? "allow-session" : scope === "persistent" ? "allow-project" : "allow-everywhere";
    const outcome = describeChoiceOutcome({ model, request: card }, choice, { readjudicate: true });
    expect(outcome).toMatchObject({ lifetime: scope === "session" ? "conversation" : "pending", persisted: false, readjudicate: true });
    const recorded = await invoke(PERMISSIONS.userApprovalRecord, frameEvent(f.windowA), {
      requestId: card.id, args: JSON.stringify(card.args), decision: "allow", scope, readjudicate: true,
      verdictAtApproval: "high", intent: { inputOrigin: "user-keyboard", userActivation: true },
    });
    if (scope === "session") {
      expect(recorded).toEqual({ ok: true });
      invoke(PERMISSIONS.approvalRespond, frameEvent(f.windowA), { ...allowOnceCardAnswer(card), choice: "allow-session" });
      await expect(result).resolves.toMatchObject({ choice: "allow-session" });
      expect(f.gate.pendingCount).toBe(0);
      expect(await approvals.lookupReadjudicationApproval(input.toolName, JSON.stringify(card.args), input.source,
        pluginId, input.trustOrigin, f.root, SESSION_ID)).toMatchObject({ scope: "session", verdictAtApproval: "medium" });
    } else {
      expect(recorded).toMatchObject({ ok: false, error: HOME_FOLDER_REFUSED });
      expect(f.gate.pendingCount).toBe(1);
      expect(await approvals.listApprovals()).toEqual([]);
    }
    expect(existsSync(approvals.userApprovalFilePath())).toBe(false);
  });

  it("rejects a different rule kind before the home-folder fallback", async () => {
    const f = await subject("strict");
    vi.stubEnv("AVE_HOME", f.root);
    setAveHomeConfigurationRefusedAtBoot(f.root);
    onTestFinished(_resetAveHomePrivacyForTest);
    f.queueCard({ toolName: "bash", toolCategory: "shell", args: { command: "printf ready" } });
    const card = await f.waitForCard();
    expect(card.homeFolderRefused).toBe(true);
    const shellRule = card.shellRule;
    if (shellRule === undefined) throw new Error("Missing shell card");
    const pattern = "Network(example.test:443)";
    const persist = vi.spyOn(f.manager, "addRulePersist");
    expect(await invoke(PERMISSIONS.userApprovalRecord, frameEvent(f.windowA), {
      requestId: card.id, args: JSON.stringify(card.args), decision: "allow", scope: "persistent",
      verdictAtApproval: "low", rule: { action: "allow", scope: "project", pattern },
      intent: { inputOrigin: "user-keyboard", userActivation: true },
    })).toMatchObject({ ok: false, error: "rule-does-not-match" });
    expect(f.gate.pendingCount).toBe(1);
    expect(persist).not.toHaveBeenCalled();
    expect(f.execute).not.toHaveBeenCalled();

    const outcome = describeChoiceOutcome({ model: shellDecisionModel(shellRule), request: card }, "allow-project", { editedRule: pattern });
    expect(outcome).toMatchObject({ lifetime: "pending", persisted: false });
    if (outcome === null) throw new Error("Missing edited outcome");
    expect(choiceOutcomeText((key, vars) => translate("en", key, vars), outcome)).toMatch(/invalid draft.*not saved.*request stays pending/i);
  });

  const showOnPairedComputer = (window: AppWindow, laptop = remoteConnectionFixture()) => {
    const surface = testSurface(window.webContents);
    updateApprovalSurface({ kind: "surface/detached", surface });
    updateApprovalSurface({ kind: "surface/attached", surface, state: "running", connection: laptop.authority });
  };

  /** The pending card as another system or route makes it. */
  const shownAs = (f: Awaited<ReturnType<typeof subject>>, id: string, change: Partial<ApprovalRequest>): ApprovalRequest => {
    const entry = (f.gate as unknown as { pending: Map<string, { rendererRequest: ApprovalRequest }> }).pending.get(id);
    if (!entry) throw new Error("No card is pending");
    Object.assign(entry, change, { rendererRequest: { ...entry.rendererRequest, ...change } });
    const [card] = f.gate.listPendingRendererRequests(testSurface(f.windowA.webContents));
    if (!card) throw new Error("No card is shown");
    return card;
  };

  it("takes from a paired computer only the rule that the card offers", async () => {
    const f = await subject("strict");
    showOnPairedComputer(f.windowA);
    const addRule = vi.spyOn(f.manager, "addRulePersist");
    const { request } = f.queueCard({ toolName: "bash", toolCategory: "shell", args: { command: "printf ready" } });
    await f.waitForCard();
    const card = shownAs(f, request.id, { executionPlan: { sandboxed: true } as ApprovalRequest["executionPlan"] });
    expect(card).toMatchObject({ offeredRulesOnly: true });
    expect(card.noSavedAllow).toBeUndefined();
    const save = (rule: object) => invoke(PERMISSIONS.userApprovalRecord, frameEvent(f.windowA), {
      requestId: request.id, args: JSON.stringify(request.args), scope: "persistent", verdictAtApproval: "low",
      rule: { action: "allow", scope: "always", ...rule }, intent: { inputOrigin: "user-keyboard", userActivation: true },
    });
    await expect(save({ pattern: "Bash(printf *)" })).resolves.toMatchObject({ ok: false, error: "only-at-this-computer" });
    expect(addRule).not.toHaveBeenCalled();
    await expect(save({})).resolves.toEqual({ ok: true });
    expect(addRule).toHaveBeenCalledOnce();
    invoke(PERMISSIONS.approvalRespond, frameEvent(f.windowA), allowOnceCardAnswer(card));
  });

  it.each([
    ["shell", {}],
    ["Git Bash", { exactRule: "GitBash(git status)", gitBashPrefixRule: "GitBashPrefix(git status)", conversationAllowed: true }],
  ] as const)("saves from a paired computer no allow rule for a %s command that runs without isolation", async (_kind, rule) => {
    const f = await subject("strict");
    showOnPairedComputer(f.windowA);
    const addRule = vi.spyOn(f.manager, "addRulePersist");
    const { request } = f.queueCard({ toolName: "bash", toolCategory: "shell", args: { command: "git status" } });
    await f.waitForCard();
    const card = shownAs(f, request.id, { shellRule: { ...(await f.waitForCard()).shellRule, ...rule } as ApprovalRequest["shellRule"] });
    expect(card.noSavedAllow).toBe(true);
    for (const scope of ["project", "always", undefined]) {
      await expect(invoke(PERMISSIONS.userApprovalRecord, frameEvent(f.windowA), {
        requestId: request.id, args: JSON.stringify(request.args), scope: "persistent",
        verdictAtApproval: "low", ...(scope && { rule: { action: "allow", scope } }), intent: { inputOrigin: "user-keyboard", userActivation: true },
      }), String(scope)).resolves.toMatchObject({ ok: false, error: "only-at-this-computer" });
    }
    await invoke(PERMISSIONS.approvalRespond, frameEvent(f.windowA), { ...allowOnceCardAnswer(card), choice: "allow-always" });
    expect(f.gate.pendingCount).toBe(1);
    expect(addRule).not.toHaveBeenCalled();
    await invoke(PERMISSIONS.approvalRespond, frameEvent(f.windowA), allowOnceCardAnswer(card));
    expect(f.gate.pendingCount).toBe(0);
  });

  describe("the approval card on a paired page", () => {
    /** A phone paired on paper that shows the conversation; what its answers remember is saved as the host saves it. */
    const phoneAt = (f: { gate: ApprovalGate; manager: PermissionManager }, beforeSaving?: () => Promise<void>) => {
      const save = createCardAnswerRecorder({ approvalGate: f.gate, conversationLoop: { permissionManager: f.manager }, configChanged: () => undefined });
      f.gate.setCardAnswerRecorder(async (body, surface) => { await beforeSaving?.(); return save(body, surface); });
      const phone = remoteConnectionFixture({ phone: true });
      const isCurrent = () => phone.pairing.current;
      const page: RequestedOutputPage = {
        id: "phone-page", login: "owner@example.com", authority: { isCurrent, refreshCurrent: async () => isCurrent() }, canViewProject: () => false,
        conversation: { sessionId: SESSION_ID, controller: phone.authority as TailnetControllerAuthority },
      };
      const answer = async (choice: RequestedOutputCardChoice) => {
        const card = f.gate.listRequestedOutputCards(page).find((view) => "handle" in view);
        if (!card || !("handle" in card) || !("choices" in card.content)) throw new Error("Expected an approval card on the page");
        expect(card.content.choices).toContain(choice);
        return f.gate.resolveWithFreshIdentity(card.handle, choice, page);
      };
      return { ...phone, page, answer };
    };

    it("keeps an exact tool approval for the conversation", async () => {
      const f = await subject();
      const phone = phoneAt(f);
      const { result } = f.queueCard();
      await expect(phone.answer("allow-session")).resolves.toBe("accepted");
      await expect(result).resolves.toMatchObject({ choice: "allow-session" });
      expect(approvals.listSessionApprovals()).toEqual([expect.objectContaining({ toolName: "write_probe", decision: "allow", scope: "session" })]);
    });

    it("keeps nothing when the window refuses while the page's answer is being saved", async () => {
      const f = await subject();
      const saving = deferred<void>();
      const held = f.hold();
      const phone = phoneAt(f, () => { saving.resolve(); return held.promise; });
      const { request, result } = f.queueCard();
      const card = await f.waitForCard();
      const late = phone.answer("allow-session");
      await saving.promise;
      await invoke(PERMISSIONS.approvalRespond, frameEvent(f.windowA), { requestId: request.id, choice: "deny-once", nonce: card.nonce, hmac: card.hmac });
      await expect(result).resolves.toMatchObject({ choice: "deny-once" });
      held.resolve();
      await expect(late).resolves.toBe("approval-already-resolved");
      expect(approvals.listSessionApprovals()).toEqual([]);
    });

    it("leaves the window's late click as it was when nobody answered a listed card", async () => {
      const f = await subject();
      const phone = phoneAt(f);
      const gone = new AbortController();
      const { request, result } = f.queueCard({ abortSignal: gone.signal });
      const card = await f.waitForCard();
      expect(f.gate.listRequestedOutputCards(phone.page)).toHaveLength(1);
      gone.abort();
      await result.catch(() => undefined);
      await expect(invoke(PERMISSIONS.approvalRespond, frameEvent(f.windowA), { requestId: request.id, choice: "deny-once", nonce: card.nonce, hmac: card.hmac })).resolves.toEqual({ ok: true });
    });

    it.each([
      ["the mode and the rules", "write_file", (home: string) => ({ path: join(home, "permissions.json"), content: "{}" })],
      ["the settings", "write_file", (home: string) => ({ path: join(home, "settings.json"), content: "{}" })],
      ["an extension", "write_file", (home: string) => ({ path: join(home, "plugins", "new", "plugin.json"), content: "{}" })],
      ["a skill", "write_file", (home: string) => ({ path: join(home, "skills", "new", "SKILL.md"), content: "{}" })],
      ["the servers of the project", "write_file", (_home: string, root: string) => ({ path: join(root, ".mcp.json"), content: "{}" })],
      ["the mode and the rules, by a command", "bash", (home: string) => ({ command: `printf x > "${join(home, "permissions.json").replaceAll("\\", "/")}"` })],
      ["an extension, by a command that also changes Git's hooks", "bash", (home: string) => ({ command: `cp a .git/hooks/pre-commit && cp a "${join(home, "plugins", "a").replaceAll("\\", "/")}"` })],
    ] as const)("lets the page refuse a change of %s, and allow it only at the computer", async (_what, tool, input) => {
      const f = await subject();
      const phone = phoneAt(f);
      const execute = vi.fn();
      const registered = tool === "bash" ? new BashTool() : new WriteFileTool();
      vi.spyOn(registered, "execute").mockImplementation(execute);
      f.registry.register(registered);
      const running = f.executeAll([{ id: "change", name: tool, input: input(aveHome(), f.root) }], {
        sessionId: SESSION_ID, executionCwd: f.root, permissionContext: userPermissionContext({ additionalDirectories: [f.root] }),
      });
      await f.waitForCard();
      const [view] = f.gate.listRequestedOutputCards(phone.page);
      if (!("handle" in view) || !("choices" in view.content)) throw new Error("Expected an approval card on the page");
      expect(view.content).toMatchObject({ choices: ["deny-once"], allowAtComputer: true });
      for (const choice of ["allow-session", "allow-once"] as const) {
        await expect(f.gate.resolveWithFreshIdentity(view.handle, choice, phone.page)).resolves.toBe("requested-output-card-unavailable");
      }
      await expect(f.gate.resolveWithFreshIdentity(view.handle, "deny-once", phone.page)).resolves.toBe("accepted");
      await expect(running).resolves.toMatchObject([{ is_error: true, content: t("be_executor.approvalOnlyAtComputer", { name: tool }) }]);
      expect(execute).not.toHaveBeenCalled();
    });

    it("tells the agent to write out a path that the command leaves open", async () => {
      const f = await subject();
      const phone = phoneAt(f);
      const registered = new BashTool();
      const execute = vi.spyOn(registered, "execute");
      f.registry.register(registered);
      const running = f.executeAll([{ id: "open", name: "bash", input: { command: 'cp a "$X/b"' } }], {
        sessionId: SESSION_ID, executionCwd: f.root, permissionContext: userPermissionContext({ additionalDirectories: [f.root] }),
      });
      await f.waitForCard();
      const [view] = f.gate.listRequestedOutputCards(phone.page);
      if (!("handle" in view)) throw new Error("Expected an approval card on the page");
      expect(view.content).toMatchObject({ choices: ["deny-once"], allowAtComputer: true });
      await expect(f.gate.resolveWithFreshIdentity(view.handle, "deny-once", phone.page)).resolves.toBe("accepted");
      await expect(running).resolves.toMatchObject([{ is_error: true, content: t("be_executor.approvalPathUnreadable", { name: "bash" }) }]);
      expect(execute).not.toHaveBeenCalled();
    });

    it("tells the window that the page was first", async () => {
      const f = await subject();
      const phone = phoneAt(f);
      const { request, result } = f.queueCard();
      const card = await f.waitForCard();
      await expect(phone.answer("allow-once")).resolves.toBe("accepted");
      await result;
      await expect(invoke(PERMISSIONS.approvalRespond, frameEvent(f.windowA), { requestId: request.id, choice: "deny-once", nonce: card.nonce, hmac: card.hmac }))
        .resolves.toEqual({ ok: false, error: "approval-already-resolved" });
    });

    it("saves a command's own rule for the conversation and answers the command once", async () => {
      const f = await subject("strict");
      const phone = phoneAt(f);
      const addRule = vi.spyOn(f.manager, "addSessionRule");
      const { result } = f.queueCard({ toolName: "bash", toolCategory: "shell", args: { command: "printf ready" } });
      await expect(phone.answer("allow-session")).resolves.toBe("accepted");
      await expect(result).resolves.toMatchObject({ choice: "allow-once" });
      expect(addRule).toHaveBeenCalledWith(SESSION_ID, "Bash(printf ready)", expect.anything());
    });

    it("lets a folder answer grant that folder for the conversation", async () => {
      const f = await subject();
      const phone = phoneAt(f);
      const folder = join(f.root, "elsewhere");
      const { result } = f.queueCard({
        kind: "out-of-allowed-dir", allowedChoices: ["allow-once", "allow-session", "deny-once"],
        outOfAllowedDir: { candidatePath: join(folder, "a.txt"), suggestedParent: folder, currentAllowed: [f.root], adjacencyWarnings: [] },
      });
      await expect(phone.answer("allow-session")).resolves.toBe("accepted");
      const decision = await result;
      expect(decision).toMatchObject({ choice: "allow-session", rememberPattern: folder });
      expect(() => f.gate.recordApprovedDirectoryMutation(decision, { scope: "session", directory: folder, from: [], to: [folder] })).not.toThrow();
    });

    it("lets a command run without isolation once, and for the conversation", async () => {
      const f = await terminalFloorSubject();
      const phone = phoneAt(f);
      const run = (turnId: string, command: string) => runWithHostTerminalTurn({ sessionId: SESSION_ID, turnId },
        () => f.runTerminal(turnId, command, phone.in(SESSION_ID)));
      const first = run("first", "printf ready");
      await f.waitForCard();
      await expect(phone.answer("allow-session")).resolves.toBe("accepted");
      await first;
      await run("second", "printf again");
      expect(f.write).toHaveBeenCalledTimes(2);
      expect(f.gate.pendingCount).toBe(0);
    });
  });

  describe.each(["over the remote connection", "at this computer"] as const)("a conversation shown on a paired computer, in a turn started %s", (started) => {
    const shown = async () => {
      const f = await terminalFloorSubject();
      const laptop = remoteConnectionFixture();
      showOnPairedComputer(f.windowA, laptop);
      const run = (turnId: string, command = "printf ready") => runWithHostTerminalTurn({ sessionId: SESSION_ID, turnId },
        () => f.runTerminal(turnId, command, started === "at this computer" ? undefined : laptop.in(SESSION_ID)));
      /** The pairing ended; the conversation is open at this computer again, and its next command asks. */
      const asksAfterwards = async () => {
        laptop.pairing.current = false;
        const later = runWithHostTerminalTurn({ sessionId: SESSION_ID, turnId: "later" }, () => f.runTerminal("later", "printf ready"));
        await vi.waitFor(() => expect(f.gate.pendingCount).toBe(1));
        f.gate.disposeAll();
        await later;
      };
      return { ...f, run, asksAfterwards };
    };

    it("allows commands without isolation there for as long as the connection lasts, and saves no rule", async () => {
      const f = await shown();
      const first = f.run("first");
      const card = await f.waitForCard();
      expect(card).toMatchObject({ noSavedAllow: true, shellRule: { floorSessionOnly: true, sessionAllowed: true } });
      for (const [scope, rule] of [["persistent", { action: "allow", scope: "project" }], ["persistent", { action: "allow", scope: "always" }],
        ["session", { action: "allow", scope: "session", pattern: "Bash(printf *)" }]] as const) {
        await expect(invoke(PERMISSIONS.userApprovalRecord, frameEvent(f.windowA), {
          requestId: card.id, args: JSON.stringify(card.args), scope, verdictAtApproval: card.reviewerVerdict?.level ?? "high",
          rule, intent: { inputOrigin: "user-keyboard", userActivation: true },
        }), JSON.stringify(rule)).resolves.toMatchObject({ ok: false, error: "only-at-this-computer" });
      }
      await expect(f.recordTerminalWaiver(card)).resolves.toMatchObject({ ok: true });
      await invoke(PERMISSIONS.approvalRespond, frameEvent(f.windowA), allowOnceCardAnswer(card));
      await first;
      await f.run("second", "printf again");
      expect(f.write).toHaveBeenCalledTimes(2);
      expect(f.gate.pendingCount).toBe(0);
      await f.asksAfterwards();
    });

    it("takes the choice for all of the person's own tabs and terminal there", async () => {
      const f = await shown();
      setShellSandboxRequestedAtBoot(false);
      f.manager.clearUserOwnedSurfaceChoices(SESSION_ID);
      const first = f.run("first");
      const card = await f.waitForCard();
      expect(card.userOwnedSurface).toBe("host-terminal");
      await invoke(PERMISSIONS.approvalRespond, frameEvent(f.windowA), { ...allowOnceCardAnswer(card), userOwnedSurfaceChoice: "allow" });
      await first;
      await f.run("second", "printf again");
      expect(f.write).toHaveBeenCalledTimes(2);
      expect(f.gate.pendingCount).toBe(0);
      await f.asksAfterwards();
    });
  });

  it("lets only the current owner persist the host-derived exact shell rule", async () => {
    const f = await subject("strict");
    const addRule = vi.spyOn(f.manager, "addRulePersist");
    const { request } = f.queueCard({ toolName: "bash", toolCategory: "shell", args: { command: "printf ready" } });
    const card = await f.waitForCard();
    const payload = { requestId: request.id, args: JSON.stringify(request.args), scope: "persistent", verdictAtApproval: "low", rule: { action: "allow", scope: "always" }, intent: { inputOrigin: "user-keyboard", userActivation: true } };
    expect(card.shellRule).toMatchObject({ exactRule: "Bash(printf ready)", persistentAllowed: true });
    expect(await invoke(PERMISSIONS.userApprovalRecord, frameEvent(f.windowB), payload)).toEqual(UNAUTHORIZED_FRAME);
    expect(addRule).not.toHaveBeenCalled();
    expect(await invoke(PERMISSIONS.userApprovalRecord, frameEvent(f.windowA), payload)).toEqual({ ok: true });
    expect(addRule).toHaveBeenCalledOnce();
    expect(await f.manager.listPersistedRules()).toContainEqual(expect.objectContaining({ pattern: "Bash(printf ready)", action: "allow" }));
    f.setOwner(f.windowB);
    expect(await invoke(PERMISSIONS.userApprovalRecord, frameEvent(f.windowA), payload)).toEqual(UNAUTHORIZED_FRAME);
    expect(addRule).toHaveBeenCalledOnce();
    expect(await invoke(PERMISSIONS.userApprovalRecord, frameEvent(f.windowB), payload)).toEqual({ ok: true });
    expect(addRule).toHaveBeenCalledTimes(2);
    expect(f.gate.pendingCount).toBe(1);
    invoke(PERMISSIONS.approvalRespond, frameEvent(f.windowB), allowOnceCardAnswer(card));
  });

  it.each(["git status --short", "make build"])("does not let a current owner persist unproven %s", async (command) => {
    const f = await subject("strict");
    const addRule = vi.spyOn(f.manager, "addRulePersist");
    const { request } = f.queueCard({ toolName: "bash", toolCategory: "shell", args: { command } });
    const card = await f.waitForCard();
    const payload = { requestId: request.id, args: JSON.stringify(request.args), scope: "persistent", verdictAtApproval: "low", rule: { action: "allow", scope: "always" }, intent: { inputOrigin: "user-keyboard", userActivation: true } };
    expect(card.shellRule).toMatchObject({ exactRule: null, persistentAllowed: false });
    expect(await invoke(PERMISSIONS.userApprovalRecord, frameEvent(f.windowB), payload)).toEqual(UNAUTHORIZED_FRAME);
    expect(await invoke(PERMISSIONS.userApprovalRecord, frameEvent(f.windowA), payload)).toMatchObject({ ok: false, error: "one-shot-not-recordable" });
    f.setOwner(f.windowB);
    expect(await invoke(PERMISSIONS.userApprovalRecord, frameEvent(f.windowA), payload)).toEqual(UNAUTHORIZED_FRAME);
    expect(await invoke(PERMISSIONS.userApprovalRecord, frameEvent(f.windowB), payload)).toMatchObject({ ok: false, error: "one-shot-not-recordable" });
    expect(addRule).not.toHaveBeenCalled();
    expect(f.gate.pendingCount).toBe(1);
    expect(f.execute).not.toHaveBeenCalled();
    invoke(PERMISSIONS.approvalRespond, frameEvent(f.windowB), allowOnceCardAnswer(card));
  });

  it("discloses proposal context only to the current owner and never settles from a proposal", async () => {
    const f = await subject();
    const { request } = f.queueCard({
      kind: "out-of-allowed-dir", toolName: "read_file", toolCategory: "read",
      outOfAllowedDir: { candidatePath: join(f.root, "private-target.txt"), suggestedParent: f.root, currentAllowed: [], adjacencyWarnings: [] },
    });
    const card = await f.waitForCard();
    const payload = { requestId: request.id, input: "/allow allow just this target once", intent: { inputOrigin: "user-keyboard", userActivation: true } };
    expect(await invoke(PERMISSIONS.approvalSentenceSelect, frameEvent(f.windowB), payload)).toEqual(UNAUTHORIZED_FRAME);
    expect(f.selectComplete).not.toHaveBeenCalled();
    expect(await invoke(PERMISSIONS.approvalSentenceSelect, frameEvent(f.windowA), payload)).toEqual({ ok: true, requestId: request.id, choice: "allow-once" });
    expect(f.selectComplete).toHaveBeenCalledOnce();
    const prompt = JSON.parse(f.selectComplete.mock.calls[0][0].userPrompt);
    expect(prompt.request).toMatchObject({ toolName: "read_file", candidatePath: request.outOfAllowedDir?.candidatePath });
    f.setOwner(f.windowB);
    expect(await invoke(PERMISSIONS.approvalSentenceSelect, frameEvent(f.windowA), payload)).toEqual(UNAUTHORIZED_FRAME);
    expect(f.selectComplete).toHaveBeenCalledOnce();
    expect(await invoke(PERMISSIONS.approvalSentenceSelect, frameEvent(f.windowB), payload)).toEqual({ ok: true, requestId: request.id, choice: "allow-once" });
    expect(f.selectComplete).toHaveBeenCalledTimes(2);
    expect(f.gate.pendingCount).toBe(1);
    expect(f.execute).not.toHaveBeenCalled();
    invoke(PERMISSIONS.approvalRespond, frameEvent(f.windowB), allowOnceCardAnswer(card));
  });

  it.each(["subframe", "unregistered renderer"] as const)("rejects %s grant writes and proposal disclosure before host authority is consulted", async (source) => {
    const f = await subject();
    vi.stubEnv("AVE_HOME", f.root);
    const { request } = f.queueCard({
      kind: "out-of-allowed-dir", toolName: "read_file", toolCategory: "read",
      outOfAllowedDir: { candidatePath: join(f.root, "private-target.txt"), suggestedParent: f.root, currentAllowed: [], adjacencyWarnings: [] },
    });
    const card = await f.waitForCard();
    const event = source === "subframe" ? frameEvent(f.windowA, { url: f.windowA.webContents.mainFrame.url }) : frameEvent(appWindow(303));
    const snapshot = vi.spyOn(f.gate, "getRequestSnapshot");
    const state = vi.spyOn(f.gate, "getApprovalSentenceState");
    const addRule = vi.spyOn(f.manager, "addRulePersist");
    const record = { requestId: request.id, args: JSON.stringify(request.args), scope: "persistent", verdictAtApproval: "low", intent: { inputOrigin: "user-keyboard", userActivation: true } };
    expect(await invoke(PERMISSIONS.userApprovalRecord, event, record)).toEqual(UNAUTHORIZED_FRAME);
    expect(await invoke(PERMISSIONS.userApprovalRecord, event, { ...record, rule: { scope: "always" } })).toEqual(UNAUTHORIZED_FRAME);
    expect(await invoke(PERMISSIONS.approvalSentenceSelect, event, { requestId: request.id, input: "/allow just once", intent: record.intent })).toEqual(UNAUTHORIZED_FRAME);
    expect(snapshot).not.toHaveBeenCalled();
    expect(state).not.toHaveBeenCalled();
    expect(addRule).not.toHaveBeenCalled();
    expect(await approvals.listApprovals()).toEqual([]);
    expect(f.selectComplete).not.toHaveBeenCalled();
    expect(f.gate.pendingCount).toBe(1);
    invoke(PERMISSIONS.approvalRespond, frameEvent(f.windowA), allowOnceCardAnswer(card));
  });

  it.each(["paused automation", "late pause", "ordinary default"] as const)("keeps a valid signed %s card pending after another window answers", async (lane) => {
    const f = await subject(lane === "ordinary default" ? "strict" : "auto");
    if (lane === "paused automation") await f.pause();
    const held = lane === "late pause" ? f.holdNextPreToolUse() : undefined;
    const pending = f.start();
    if (held) {
      try {
        await held.reached;
        await f.pause();
      } finally {
        held.release();
      }
    }
    const card = await f.waitForCard();
    const decision = allowOnceCardAnswer(card);
    const breakerBefore = f.manager.getJudgeBreaker().snapshot(SESSION_ID);
    invoke(PERMISSIONS.approvalRespond, frameEvent(f.windowB), decision);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(f.gate.pendingCount).toBe(1);
    expect(f.execute).not.toHaveBeenCalled();
    expect(f.manager.getJudgeBreaker().snapshot(SESSION_ID)).toEqual(breakerBefore);
    expect(f.manager.isAutomatedApprovalPaused(SESSION_ID)).toBe(lane !== "ordinary default");
    expect(f.logs.events).toContainEqual(expect.objectContaining({ event: "approval_response_rejected", sessionId: SESSION_ID, reasonCode: "surface-owner-required" }));
    expect(await invoke(PERMISSIONS.approvalPending, frameEvent(f.windowB))).toEqual([]);
    expect(await invoke(PERMISSIONS.approvalPending, frameEvent(f.windowA))).toEqual([card]);
    invoke(PERMISSIONS.approvalRespond, frameEvent(f.windowA), allowOnceCardAnswer(card));
    expect((await pending)[0].is_error).toBeUndefined();
    expect(f.execute).toHaveBeenCalledOnce();
    expect(f.manager.isAutomatedApprovalPaused(SESSION_ID)).toBe(lane !== "ordinary default");
    if (lane === "ordinary default") expect(f.complete).not.toHaveBeenCalled();
  });

  it("filters a paused card to its live session owner and follows ownership moves", async () => {
    const f = await subject();
    await f.pause();
    const pending = f.start();
    const card = await f.waitForCard();
    expect(await invoke(PERMISSIONS.approvalPending, frameEvent(f.windowB))).toEqual([]);
    expect(await invoke(PERMISSIONS.approvalPending, frameEvent(f.windowA))).toEqual([card]);
    f.setOwner(f.windowB);
    expect(await invoke(PERMISSIONS.approvalPending, frameEvent(f.windowA))).toEqual([]);
    expect(await invoke(PERMISSIONS.approvalPending, frameEvent(f.windowB))).toEqual([card]);
    invoke(PERMISSIONS.approvalRespond, frameEvent(f.windowA), allowOnceCardAnswer(card));
    expect(f.gate.pendingCount).toBe(1);
    expect(f.execute).not.toHaveBeenCalled();
    expect(f.manager.isAutomatedApprovalPaused(SESSION_ID)).toBe(true);
    invoke(PERMISSIONS.approvalRespond, frameEvent(f.windowB), allowOnceCardAnswer(card));
    expect((await pending)[0].is_error).toBeUndefined();
    expect(f.execute).toHaveBeenCalledOnce();
    expect(f.manager.isAutomatedApprovalPaused(SESSION_ID)).toBe(true);
  });

  it("fails closed while the pending session has no live owner", async () => {
    const f = await subject();
    await f.pause();
    const pending = f.start();
    const card = await f.waitForCard();
    f.setOwner(undefined);
    for (const window of [f.windowA, f.windowB]) {
      expect(await invoke(PERMISSIONS.approvalPending, frameEvent(window))).toEqual([]);
      invoke(PERMISSIONS.approvalRespond, frameEvent(window), allowOnceCardAnswer(card));
    }
    expect(f.gate.pendingCount).toBe(1);
    expect(f.execute).not.toHaveBeenCalled();
    expect(f.manager.isAutomatedApprovalPaused(SESSION_ID)).toBe(true);
    f.setOwner(f.windowB);
    invoke(PERMISSIONS.approvalRespond, frameEvent(f.windowB), allowOnceCardAnswer(card));
    expect((await pending)[0].is_error).toBeUndefined();
    expect(f.execute).toHaveBeenCalledOnce();
  });

  it.each(["subframe", "unregistered renderer", "destroyed window", "destroyed contents"] as const)("rejects a %s before listing or settling a native card", async (source) => {
    const f = await subject();
    await f.pause();
    const pending = f.start();
    const card = await f.waitForCard();
    const stranger = appWindow(303);
    const event = source === "subframe"
      ? frameEvent(f.windowA, { url: f.windowA.webContents.mainFrame.url })
      : source === "unregistered renderer" ? frameEvent(stranger) : frameEvent(f.windowA);
    if (source === "destroyed window") f.windowA.isDestroyed.mockReturnValue(true);
    if (source === "destroyed contents") f.windowA.webContents.isDestroyed.mockReturnValue(true);
    expect(await invoke(PERMISSIONS.approvalPending, event)).toEqual(UNAUTHORIZED_FRAME);
    expect(await invoke(PERMISSIONS.approvalRespond, event, allowOnceCardAnswer(card))).toEqual(UNAUTHORIZED_FRAME);
    expect(f.gate.pendingCount).toBe(1);
    expect(f.execute).not.toHaveBeenCalled();
    expect(f.manager.isAutomatedApprovalPaused(SESSION_ID)).toBe(true);
    expect(f.logs.events.filter(({ event }) => event === "ipc_sender_refused")).toHaveLength(2);
    f.windowA.isDestroyed.mockReturnValue(false);
    f.windowA.webContents.isDestroyed.mockReturnValue(false);
    invoke(PERMISSIONS.approvalRespond, frameEvent(f.windowA), allowOnceCardAnswer(card));
    expect((await pending)[0].is_error).toBeUndefined();
    expect(f.execute).toHaveBeenCalledOnce();
  });

  it("denies a paused headless invocation without exposing a native card or approval authority", async () => {
    const f = await subject();
    await f.pause();
    const [result] = await f.start(true);
    expect(result.is_error).toBe(true);
    expect(result.content).toContain("Nobody can approve this request; do not retry.");
    expect(f.cards(f.windowA)).toHaveLength(0);
    expect(f.cards(f.windowB)).toHaveLength(0);
    expect(f.gate.pendingCount).toBe(0);
    expect(f.execute).not.toHaveBeenCalled();
    expect(await invoke(PERMISSIONS.approvalPending, frameEvent(f.windowA))).toEqual([]);
    invoke(PERMISSIONS.approvalRespond, frameEvent(f.windowA), { requestId: "headless", choice: "allow-once" });
    expect(f.gate.pendingCount).toBe(0);
    expect(f.execute).not.toHaveBeenCalled();
    expect(f.manager.isAutomatedApprovalPaused(SESSION_ID)).toBe(true);
  });

  it("logs one saved-rule denial when the host approval owner leaves before the decision", async () => {
    const f = await subject("strict");
    vi.stubEnv("AVE_HOME", f.root);
    setShellSandboxRequestedAtBoot(false);
    const bash = new BashTool();
    const execute = vi.spyOn(bash, "execute").mockResolvedValue({ output: "unexpected execution", isError: false });
    f.registry.register(bash);
    const held = f.holdNextPreToolUse();
    const correlations = await captureInvocationCorrelations();
    onTestFinished(correlations.restore);
    const running = f.executeAll([{
      id: "host-approval-during-cleanup", name: "bash",
      input: { command: "printf approval", executionMode: "host", justification: "Check approval cleanup" },
    }], {
      sessionId: SESSION_ID, executionCwd: f.root,
      permissionContext: userPermissionContext({ additionalDirectories: [f.root] }),
    });
    let closing: Promise<void>;
    try {
      await held.reached;
      closing = closeFixtures();
    } finally {
      held.release();
    }
    await closing;

    expect(await running).toMatchObject([{ is_error: true, content: expect.stringContaining("no approver and no matching saved allow rule; do not retry") }]);
    expect(f.cards(f.windowA)).toEqual([]);
    expect(execute).not.toHaveBeenCalled();
    const correlationId = correlations.get("host-approval-during-cleanup");
    expect(correlationId).toEqual(expect.any(String));
    expect(f.logs.events.filter((entry) => entry.correlationId === correlationId && entry.event === "permission_decision")).toEqual([
      expect.objectContaining({ event: "permission_decision", decision: "deny", tool: "bash", reasonCode: "headless-host-rule-required" }),
    ]);
  });
});
import { requestBoundShellCard } from "../../../__tests__/support/host-shell-approval.js";

withSourceHostResources();
