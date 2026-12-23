import { testSurface } from "../../__tests__/support/approval-surface.js";
import { trackInvocationCorrelations, collectPermissionEvents } from "../../__tests__/support/permission-events.js";
import type { UserOwnedSurfaceChoice } from "../../shared/permissions-events.js";
import { NO_APPROVER_MESSAGE, SHELL_ANALYSIS_LIMIT_REASON } from "../../permissions/decision-pipeline.js";
import { randomUUID } from "node:crypto";
import { mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { t } from "../../i18n/index.js";
import { configureHostResources } from "../../main/host-resources.js";
import { answeredApprovalDecision } from "../../__tests__/support/answering-approval-gate.js";
import { setReviewerForTest } from "../../__tests__/support/reviewer-judge.js";
import { makeRecentlyDeniedStore } from "../../__tests__/support/recently-denied.js";
import { terminalSessionFixture } from "../../__tests__/support/terminal-session-fixtures.js";
import { TERMINAL_TEST_NONCE, terminalMarker } from "../../__tests__/support/terminal-markers.js";
import { TerminalBlockTracker, registerTerminalBlockTracker, __resetTerminalBlocksForTest } from "../../main/terminal/terminal-blocks.js";
import { ApprovalGate, type ApprovalRequest } from "../../permissions/approval-gate.js";
import { PermissionManager } from "../../permissions/permission-manager.js";
import * as terminalWriteAuthority from "../../permissions/host-terminal-write-authority.js";
import { PermissionTestResources } from "../../permissions/__tests__/test-resources.js";
import { formatRuleSpecifier } from "../../permissions/rules/rule-specifier.js";
import { ToolExecutor } from "../executor.js";
import * as invocationExecution from "../invocation-execution.js";
import { runWithHostTerminalTurn, noteToolResultsReturnedToModel } from "../host-terminal-turn.js";
import { runWithTurnDenials } from "../pipeline/turn-denials.js";
import { createTerminalRunTool } from "../terminal-run.js";
import { ToolRegistry } from "../registry.js";
import type { ToolResult } from "../executor.js";
import { userPermissionContext } from "./tool-context-fixture.js";
import { shellQuote } from "../../lib/shell-resolver.js";
import { HostExitAbortError } from "../../shared/host-exit-abort.js";

const invocationCorrelationId = trackInvocationCorrelations();

const resources = new PermissionTestResources();
const SESSION_ID = "late-host-terminal";
const TAB_ID = "terminal:0000c0de-2";
const WINDOW_ID = 8;
const COMMAND = "printf ready";
// Loaded runners deliver the outside-write card after the 1 s vi.waitFor default.
const CARD_WAIT = { timeout: 30_000 };

afterEach(async () => {
  vi.restoreAllMocks();
  __resetTerminalBlocksForTest();
  await resources.cleanup();
});

async function fixture(options: { outside?: boolean; mode?: "strict"; exactRule?: boolean; holdFinalizer?: boolean; surfaceChoice?: UserOwnedSurfaceChoice; logicalReview?: () => Promise<{ consistent: boolean; reason: string }>; headless?: boolean; command?: string; turnGrant?: boolean } = {}) {
  const root = realpathSync(resources.makeTmpDir("ave-late-terminal-"));
  const outside = realpathSync(resources.makeTmpDir("ave-terminal-outside-"));
  mkdirSync(join(root, "sub"));
  const command = options.command ?? (options.outside ? `printf ready > ${shellQuote(join(outside, "output.txt"))}` : COMMAND);
  const manager = new PermissionManager(join(root, "permissions.json"));
  manager.setMode(options.mode ?? "auto");
  if (options.holdFinalizer !== false) manager.setUserOwnedSurfaceChoice(SESSION_ID, "host-terminal", "allow");
  if (options.exactRule !== false) await manager.addRulePersist({ pattern: formatRuleSpecifier({
    kind: "bash", wildcard: false, tokens: command.split(" "),
  }), action: "allow" }, { kind: "user" });
  setReviewerForTest(manager, {
    classifier: { classify: () => ({ level: "high", reason: "Sibling action requires human approval" }), ...(options.logicalReview ? { reviewUserOwnedSurface: options.logicalReview } : {}) },
    cache: resources.makeVerdictCache(join(root, "verdicts.jsonl")),
    recentlyDenied: makeRecentlyDeniedStore(join(root, "recently-denied.json")),
  });
  const pause = async () => {
    for (let index = 0; index < 3; index += 1) await manager.dispatchReviewer("write_probe", {
      invocationId: randomUUID(), sessionId: SESSION_ID, source: "builtin", category: "write", pathFields: ["path"],
      finalInput: { path: join(root, `sibling-${index}.txt`) }, executionCwd: root, allowedDirectories: [root],
      sensitivePathsAdjacent: [], trustOrigin: "user-keyboard",
    });
    expect(manager.isAutomatedApprovalPaused(SESSION_ID)).toBe(true);
  };

  const tracker = new TerminalBlockTracker({ nonce: TERMINAL_TEST_NONCE, marksPromptEnd: true });
  const promptIn = (folder: string) => tracker.recordOutput(`${terminalMarker("D;0")}${terminalMarker(`P;Cwd=${folder};Keys=emacs;Paste=1`)}${terminalMarker("A")}% ${terminalMarker("B")}`);
  promptIn(root);
  const terminal = terminalSessionFixture(TAB_ID, "manual");
  registerTerminalBlockTracker(terminal, tracker, WINDOW_ID);
  const typed: string[] = [];
  const registry = new ToolRegistry();
  registry.register(createTerminalRunTool({
    windowIdForHostedSession: sessionId => sessionId === SESSION_ID ? WINDOW_ID : null,
    liveOriginSessionId: () => undefined,
    boundSurface: (_window, sessionId) => sessionId === SESSION_ID ? { kind: "terminal", tabId: TAB_ID } : undefined,
    auditMismatch: () => {},
    host: {
      session: tabId => tabId === TAB_ID ? terminal : undefined,
      placement: () => "workspace", shellName: () => "zsh",
      control: () => ({ mode: "available", generation: 1, agentInput: "supported" }),
      verifyShell: async (_ref, _window, cwd) => ({ ok: true, cwd }),
      typeCommand: async (_ref, _window, request) => {
        const effect = await request.effectCheck();
        if (!effect.ok) return { ok: false, reason: "effect-refused", message: effect.message };
        typed.push(request.line);
        return { ok: true, firstBlockId: 1 };
      },
      waitDisclosure: async (_ref, _window, _session, turnId) => ({
        requestingSessionId: SESSION_ID, turnId, command, cwd: root, blockId: 1,
        state: "done", exitCode: 0, output: "ready", outputChars: 5, truncated: false,
      }),
    },
  }));
  const cards: ApprovalRequest[] = [];
  const owner = { isDestroyed: () => false, send: (channel: string, card: ApprovalRequest) => {
    if (channel === "ave:approval:request") cards.push(card);
  } };
  const gate = new ApprovalGate(testSurface(owner));
  const request = vi.spyOn(gate, "requestAndWait");
  const approve = (card: ApprovalRequest, native: boolean) => {
    const decision = { requestId: card.id, choice: "allow-once" as const, ...(card.userOwnedSurface && !card.userOwnedSurfaceReviewFallback ? { userOwnedSurfaceChoice: options.surfaceChoice ?? "ask" } : {}), nonce: card.nonce, hmac: card.hmac };
    return native ? gate.resolveFromDesktopRenderer(card.id, decision, testSurface(owner)) : gate.resolve(card.id, decision);
  };
  const deny = (card: ApprovalRequest) => gate.resolveFromDesktopRenderer(card.id, {
    requestId: card.id, choice: "deny-once", nonce: card.nonce, hmac: card.hmac,
  }, testSurface(owner));
  let enter!: () => void;
  let release!: () => void;
  const reached = new Promise<void>(resolve => { enter = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  const execute = invocationExecution.executeAuthorizedToolInvocation;
  let attempts = 0;
  vi.spyOn(invocationExecution, "executeAuthorizedToolInvocation").mockImplementation(context => execute({
    ...context, finalizeExecutionRouteGrant: async () => {
      if (attempts++ === 0 && options.holdFinalizer !== false) { enter(); await held; }
      return context.finalizeExecutionRouteGrant?.();
    },
  }));
  const executor = new ToolExecutor(registry, undefined, manager, undefined, gate, undefined);
  const run = (abortSignal?: AbortSignal) => executor.executeAll([{ id: "late-terminal-command", name: "terminal_run", input: { command, waitSeconds: 0 } }], {
    ...(abortSignal ? { abortSignal } : {}),
    sessionId: SESSION_ID, executionCwd: root, permissionContext: userPermissionContext({ trustOrigin: "llm-tool-arg", userIntent: "Print ready in the selected terminal.", currentTaskStep: "Run the requested terminal status command.", ...(options.headless ? { headless: true } : {}), ...(options.turnGrant ? { onTurnDirectoryGrant: vi.fn() } : {}) }),
  });
  const capture = collectPermissionEvents();
  onTestFinished(capture.restore);
  return { root, promptIn, manager, pause, typed, cards, request, approve, deny, gate, reached, release, run, command, events: capture.events };
}

// Windows path admission pins through the shipped path-kind helper; boot configures its resources first.
beforeAll(() => configureHostResources({ resourcePath: join(process.cwd(), "resources"), isPackaged: false }));

describe("host terminal late native approval", () => {
  it.each(["deny", "allow"] as const)("rechecks a tainted late answer across a synthetic same-card transition: %s", async current => {
    const f = await fixture();
    const denial = "Current permission refuses the terminal command.";
    await runWithHostTerminalTurn({ sessionId: SESSION_ID, turnId: "late-waiver-turn" }, async () => {
      const pending = f.run();
      await f.reached;
      noteToolResultsReturnedToModel();
      f.release();
      await vi.waitFor(() => expect(f.cards).toHaveLength(1), CARD_WAIT);
      const card = f.cards[0];
      if (!card) throw new Error("No tainted late card");
      expect(card.allowedChoices).toEqual(["allow-once", "deny-once"]);
      expect(card.shellRule).toBeUndefined();
      // This card offers no waiver. Inject the transition to isolate the answer recheck.
      const token = f.gate.beginApprovalRuleSave(card.id, f.manager.getPolicyEpoch());
      f.manager.addFloorSessionGrant(SESSION_ID, { code: "sandbox-unavailable" });
      f.gate.completeApprovalRuleSave(token, f.manager.getPolicyEpoch(), "session");
      const transition = vi.spyOn(f.gate, "allowsPolicyTransition");
      const issueWriteAuthority = vi.spyOn(terminalWriteAuthority, "issueHostTerminalWriteAuthority");
      const check = f.manager.checkDetailed.bind(f.manager);
      if (current === "deny") {
        vi.spyOn(f.manager, "checkDetailed").mockImplementation((name, source, category, origin, context) =>
          check(name, source, category, origin, {
            ...context, admissionDenial: { code: "policy-changed", reason: denial },
          }));
      }
      f.approve(card, true);
      const [result] = await pending;
      expect(transition).toHaveReturnedWith(true);
      if (current === "deny") {
        expect(result).toMatchObject({ is_error: true, content: denial });
        expect(f.typed).toEqual([]);
        expect(issueWriteAuthority).not.toHaveBeenCalled();
      } else {
        expect(result.is_error, result.content).toBeFalsy();
        expect(f.typed).toEqual([COMMAND]);
      }
      expect(f.cards).toEqual([card]);
    });
  });

  it.each(["native", "non-native", "tainted"] as const)("rechecks a changed surface choice or taint before late native authority: %s", async kind => {
    const f = await fixture();
    await runWithHostTerminalTurn({ sessionId: SESSION_ID, turnId: "initial-turn" }, async () => {
      const pending = f.run();
      await f.reached;
      expect(f.cards).toHaveLength(0);
      expect(f.typed).toEqual([]);
      if (kind === "tainted") noteToolResultsReturnedToModel();
      else {
        await f.pause();
        f.manager.setUserOwnedSurfaceChoice(SESSION_ID, "host-terminal", "ask");
      }
      f.release();
      await vi.waitFor(() => expect(f.cards).toHaveLength(1));
      const card = f.cards[0];
      expect(f.request.mock.calls[0]?.[0]).toMatchObject({
        durableApprovalRecordAllowed: false,
        hostTerminal: { tabId: TAB_ID, sessionId: SESSION_ID, command: COMMAND, shell: "zsh" },
      });
      expect(card.sandboxCapability).toMatchObject({ kind: "none", confines: { filesystem: false, process: false, network: false } });
      expect(card.exactRecordAllowed).toBe(false);
      if (kind === "tainted") {
        expect(f.request.mock.calls[0]?.[0]).toMatchObject({ hostTerminal: { afterExternalContent: true }, forceExplicit: true });
        expect(card.allowedChoices).toEqual(["allow-once", "deny-once"]);
        expect(card.shellRule).toBeUndefined();
      }
      if (kind === "non-native") {
        expect(f.approve(card, false)).toBeNull();
        expect(f.gate.pendingCount).toBe(1);
        expect(f.typed).toEqual([]);
        f.deny(card);
      } else f.approve(card, true);
      const [result] = await pending;
      if (kind === "non-native") {
        expect(result.is_error).toBe(true);
        expect(f.typed).toEqual([]);
      } else {
        expect(result.is_error, result.content).toBeFalsy();
        expect(f.typed).toEqual([COMMAND]);
      }
      expect(f.cards).toHaveLength(1);
      expect(f.manager.isAutomatedApprovalPaused(SESSION_ID)).toBe(kind !== "tainted");
    });
  });

  it("asks a late card that is no longer a surface card without the surface card's reason code", async () => {
    const f = await fixture();
    await runWithHostTerminalTurn({ sessionId: SESSION_ID, turnId: "late-taint-turn" }, async () => {
      const pending = f.run();
      await f.reached;
      await f.pause();
      f.manager.setUserOwnedSurfaceChoice(SESSION_ID, "host-terminal", "ask");
      // After the hold the handler's admission finds the surface card, and the late card is prepared from the next recheck, which finds it too.
      // External content then reaches the turn before the card is asked, so the recheck that asks it finds a forced card instead.
      const recheck = f.manager.recheckPermission.bind(f.manager);
      const surfaceCards: string[] = [];
      vi.spyOn(f.manager, "recheckPermission").mockImplementation((permission) => {
        const result = recheck(permission);
        if (result.decision === "ask" && result.pipelineRequest?.userOwnedSurface !== undefined && result.forceModal !== true) {
          surfaceCards.push(result.reasonCode ?? "");
          if (surfaceCards.length === 2) noteToolResultsReturnedToModel();
        }
        return result;
      });
      f.release();
      await vi.waitFor(() => expect(f.cards).toHaveLength(1));
      expect(surfaceCards).toEqual(["user-owned-surface-ask", "user-owned-surface-ask"]);
      const asked = f.request.mock.calls[0]?.[0];
      if (!asked) throw new Error("no late card was asked");
      expect(asked).toMatchObject({ forceExplicit: true, hostTerminal: { afterExternalContent: true } });
      expect(asked.userOwnedSurface).toBeUndefined();
      expect(asked.reasonCode).toBeUndefined();
      const card = f.cards[0];
      expect(card).not.toHaveProperty("userOwnedSurface");
      expect(card).not.toHaveProperty("reasonCode");
      f.deny(card);
      const [result] = await pending;
      expect(result.is_error).toBe(true);
      expect(f.typed).toEqual([]);
    });
  });

  it("keeps an allowed surface command outside a newly tripped reviewer breaker", async () => {
    const f = await fixture();
    await runWithHostTerminalTurn({ sessionId: SESSION_ID, turnId: "paused-allow-turn" }, async () => {
      const pending = f.run();
      await f.reached;
      await f.pause();
      f.release();
      const [result] = await pending;
      expect(result.is_error, result.content).toBeFalsy();
      expect(f.typed).toEqual([COMMAND]);
      expect(f.cards).toEqual([]);
      expect(f.manager.isAutomatedApprovalPaused(SESSION_ID)).toBe(true);
    });
  });

  it("routes a logically reviewed surface command to a normal card when the reviewer pauses before typing", async () => {
    const logical = vi.fn(async () => ({ consistent: true, reason: "The command follows the current task." }));
    const f = await fixture({ logicalReview: logical, surfaceChoice: "auto" });
    f.manager.setUserOwnedSurfaceChoice(SESSION_ID, "host-terminal", "auto");
    await runWithHostTerminalTurn({ sessionId: SESSION_ID, turnId: "paused-auto-turn" }, async () => {
      const pending = f.run();
      await f.reached;
      expect(logical).toHaveBeenCalledOnce();
      expect(f.cards).toHaveLength(0);
      await f.pause();
      f.release();
      await vi.waitFor(() => expect(f.cards).toHaveLength(1));
      expect(f.typed).toEqual([]);
      expect(f.request.mock.calls[0]?.[0]).toMatchObject({
        reason: "Automated approval is paused for this turn; human approval is required.",
        userOwnedSurfaceReviewFallback: true,
      });
      expect(f.request.mock.calls[0]?.[0].forceExplicit).not.toBe(true);
      // The ordinary card draws the fallback with the host's reason: it is not sent the surface card's code.
      expect(f.request.mock.calls[0]?.[0].reasonCode).toBeUndefined();
      f.approve(f.cards[0], true);
      const [result] = await pending;
      expect(result.is_error, result.content).toBeFalsy();
      expect(f.typed).toEqual([COMMAND]);
      expect(logical).toHaveBeenCalledOnce();
    });
  });

  it("denies a changed user turn after rule admission before any card or PTY write", async () => {
    const f = await fixture();
    let pending: Promise<ToolResult[]> | undefined;
    await runWithHostTerminalTurn({ sessionId: SESSION_ID, turnId: "initial-turn" }, async () => {
      pending = f.run();
      await f.reached;
    });
    await runWithHostTerminalTurn({ sessionId: SESSION_ID, turnId: "replacement-turn" }, async () => {
      f.release();
      const [result] = await pending!;
      expect(result.is_error).toBe(true);
      expect(f.cards).toHaveLength(0);
      expect(f.typed).toEqual([]);
    });
  });
  it.each(["strict"] as const)("binds the first outside-write card to native terminal authority in %s", async mode => {
    const f = await fixture({ outside: true, mode, exactRule: false, holdFinalizer: false });
    await runWithHostTerminalTurn({ sessionId: SESSION_ID, turnId: "outside-command-turn" }, async () => {
      const pending = f.run();
      await vi.waitFor(() => expect(f.cards).toHaveLength(1), CARD_WAIT);
      const card = f.cards[0];
      expect(card.kind).toBe("out-of-allowed-dir");
      expect(f.request.mock.calls[0]?.[0]).toMatchObject({
        durableApprovalRecordAllowed: false,
        hostTerminal: { tabId: TAB_ID, sessionId: SESSION_ID, command: f.command },
        sandboxCapability: { kind: "none", confines: { filesystem: false, process: false, network: false } },
      });
      expect(f.typed).toEqual([]);
      expect(f.approve(card, false)).toBeNull();
      expect(f.gate.pendingCount).toBe(1);
      expect(f.typed).toEqual([]);
      f.approve(card, true);
      const [result] = await pending;
      expect(result.is_error, result.content).toBeFalsy();
      expect(f.typed).toEqual([f.command]);
      expect(f.cards).toHaveLength(1);
    });
  });

  it("asks again for a denied command once the terminal is in another folder", async () => {
    const f = await fixture({ command: "printf ready > ../output.txt", mode: "strict", exactRule: false, holdFinalizer: false });
    const deeper = join(f.root, "sub", "deeper");
    mkdirSync(deeper);
    const refused = t("be_executor.approvalDeniedEarlierInTurn", { name: "terminal_run" });
    await runWithHostTerminalTurn({ sessionId: SESSION_ID, turnId: "moved-terminal-turn" }, () => runWithTurnDenials(async () => {
      // The first folder raises the folder card; from the others the same text names a file of the project, on the tool card.
      for (const [index, folder] of [f.root, join(f.root, "sub"), deeper].entries()) {
        f.promptIn(folder);
        const pending = f.run();
        await vi.waitFor(() => expect(f.cards).toHaveLength(index + 1), CARD_WAIT);
        expect(f.cards[index]?.kind === "out-of-allowed-dir").toBe(index === 0);
        f.deny(f.cards[index]);
        expect((await pending)[0].content).not.toBe(refused);
        expect((await f.run())[0]).toMatchObject({ is_error: true, content: refused });
        expect(f.cards).toHaveLength(index + 1);
      }
      expect(f.typed).toEqual([]);
    }));
  });

  it("checks a relative write against the directory a failed cd leaves the user's shell in", async () => {
    const f = await fixture({ command: "cd sub; printf ready > ../output.txt", mode: "strict", exactRule: false, holdFinalizer: false });
    await runWithHostTerminalTurn({ sessionId: SESSION_ID, turnId: "cd-fault-turn" }, async () => {
      const pending = f.run();
      await vi.waitFor(() => expect(f.cards).toHaveLength(1), CARD_WAIT);
      expect(f.cards[0]?.kind).toBe("out-of-allowed-dir");
      expect(f.typed).toEqual([]);
      f.deny(f.cards[0]);
      await pending;
      expect(f.typed).toEqual([]);
    });
  });

  it.each([false, true])("asks a human once for exhausted path analysis, with a pending mode change of %s", async (changeMode) => {
    const command = Array.from({ length: 7 }, (_, index) => `if test -f q${index}; then v${index}=1; fi`).join("; ");
    const f = await fixture({ command, mode: "strict", exactRule: false, holdFinalizer: false });
    await runWithHostTerminalTurn({ sessionId: SESSION_ID, turnId: "analysis-limit-turn" }, async () => {
      const pending = f.run();
      await vi.waitFor(() => expect(f.cards).toHaveLength(1), CARD_WAIT);
      expect(f.cards[0]?.reason).toContain(SHELL_ANALYSIS_LIMIT_REASON);
      expect(f.cards[0]?.reasonCode).toBe("shell-analysis-limit");
      expect(f.cards[0]?.allowedChoices).toEqual(["allow-once", "deny-once"]);
      expect(f.typed).toEqual([]);
      if (changeMode) f.manager.setMode("allow");
      f.approve(f.cards[0], true);
      const [result] = await pending;
      if (changeMode) {
        expect(result.is_error).toBe(true);
        expect(result.content).toContain("Permission policy changed while approval was pending");
      } else {
        expect(result.is_error, result.content).toBeFalsy();
      }
      expect(f.cards).toHaveLength(1);
      expect(f.typed).toEqual(changeMode ? [] : [command]);
    });
  });

  it.each(["allow", "auto", "ask"] as const)("applies the native %s choice to this and later terminal commands", async choice => {
    const logical = vi.fn(async () => ({ consistent: true, reason: "The status command follows the user's task." }));
    const f = await fixture({ exactRule: false, holdFinalizer: false, surfaceChoice: choice, logicalReview: logical });
    await runWithHostTerminalTurn({ sessionId: SESSION_ID, turnId: "surface-choice-turn" }, async () => {
      const first = f.run();
      await vi.waitFor(() => expect(f.cards).toHaveLength(1));
      expect(f.cards[0].userOwnedSurface).toBe("host-terminal");
      expect(f.typed).toEqual([]);
      f.approve(f.cards[0], true);
      expect((await first)[0].is_error).toBeFalsy();
      expect(f.manager.getUserOwnedSurfaceChoice(SESSION_ID, "host-terminal")).toBe(choice);
      const second = f.run();
      if (choice === "ask") {
        await vi.waitFor(() => expect(f.cards).toHaveLength(2));
        f.approve(f.cards[1], true);
      }
      expect((await second)[0].is_error).toBeFalsy();
      expect(f.typed).toEqual([COMMAND, COMMAND]);
      expect(logical).toHaveBeenCalledTimes(choice === "auto" ? 2 : 0);
      expect(f.cards).toHaveLength(choice === "ask" ? 2 : 1);
    });
  });

  it.each(["allow", "auto"] as const)("keeps a single outside-write selector when the terminal choice is %s", async choice => {
    const logical = vi.fn(async () => ({ consistent: true, reason: "The requested redirected command follows the current task." }));
    const f = await fixture({ outside: true, mode: "strict", exactRule: false, holdFinalizer: false, surfaceChoice: choice, logicalReview: logical });
    await runWithHostTerminalTurn({ sessionId: SESSION_ID, turnId: "outside-choice-turn" }, async () => {
      const pending = f.run();
      await vi.waitFor(() => expect(f.cards).toHaveLength(1));
      expect(f.cards[0]).toMatchObject({ kind: "out-of-allowed-dir", userOwnedSurface: "host-terminal" });
      f.approve(f.cards[0], true);
      const [result] = await pending;
      expect(result.is_error, result.content).toBeFalsy();
      expect(f.cards).toHaveLength(1);
      expect(f.typed).toEqual([f.command]);
      expect(logical).toHaveBeenCalledTimes(choice === "auto" ? 1 : 0);
    });
  });

  it("denies a user-owned terminal in headless mode despite a saved surface Allow", async () => {
    const f = await fixture({ exactRule: false, holdFinalizer: false, headless: true });
    f.manager.setUserOwnedSurfaceChoice(SESSION_ID, "host-terminal", "allow");
    await runWithHostTerminalTurn({ sessionId: SESSION_ID, turnId: "headless-turn" }, async () => {
      const [result] = await f.run();
      expect(result.is_error).toBe(true);
      expect(result.content).toContain(NO_APPROVER_MESSAGE);
      expect(f.cards).toHaveLength(0);
      expect(f.typed).toEqual([]);
    });
  });

  it("refuses an outside command without a current user turn before its first directory card", async () => {
    const f = await fixture({ outside: true, mode: "strict", exactRule: false, holdFinalizer: false });
    const [result] = await runWithHostTerminalTurn(undefined, f.run);
    expect(result.is_error).toBe(true);
    expect(f.cards).toHaveLength(0);
    expect(f.request).not.toHaveBeenCalled();
    expect(f.typed).toEqual([]);
  });

  it("rechecks a replaced turn before outside directory admission", async () => {
    const f = await fixture({ outside: true, mode: "strict", exactRule: false, holdFinalizer: false });
    let entered!: () => void;
    let release!: () => void;
    const reached = new Promise<void>(resolve => { entered = resolve; });
    const held = new Promise<void>(resolve => { release = resolve; });
    const load = f.manager.ensureProjectRulesLoaded.bind(f.manager);
    vi.spyOn(f.manager, "ensureProjectRulesLoaded").mockImplementationOnce(async cwd => {
      await load(cwd);
      entered();
      await held;
    });
    let pending: Promise<ToolResult[]> | undefined;
    await runWithHostTerminalTurn({ sessionId: SESSION_ID, turnId: "original-outside-turn" }, async () => {
      pending = f.run();
      await reached;
    });
    await runWithHostTerminalTurn({ sessionId: SESSION_ID, turnId: "replacement-outside-turn" }, async () => {
      release();
      const [result] = await pending!;
      expect(result.is_error).toBe(true);
      expect(f.request).not.toHaveBeenCalled();
      expect(f.cards).toHaveLength(0);
      expect(f.typed).toEqual([]);
    });
  });

});

// Each terminal path writes exactly one terminal row, attributed by the provenance of the decision that ended it.
describe("one terminal row per surface invocation", () => {
  const terminalRows = (events: ReturnType<typeof collectPermissionEvents>["events"]) => events.filter((row) =>
    row.event === "permission_decision" && row.correlationId === invocationCorrelationId("late-terminal-command") && row.decision !== "ask");
  const inconsistent = async () => ({ consistent: false, reason: "The command does not follow the current task." });

  it.each([false, true])("records a deny on the second card as the desk's (outside directory: %s)", async outside => {
    const f = await fixture({ outside, ...(outside ? { mode: "strict" as const } : {}), exactRule: false, holdFinalizer: false, surfaceChoice: "auto", logicalReview: inconsistent });
    await runWithHostTerminalTurn({ sessionId: SESSION_ID, turnId: "fallback-deny-turn" }, async () => {
      const pending = f.run();
      await vi.waitFor(() => expect(f.cards).toHaveLength(1));
      f.approve(f.cards[0], true);
      await vi.waitFor(() => expect(f.cards).toHaveLength(2));
      expect(f.cards[1].userOwnedSurfaceReviewFallback).toBe(true);
      f.deny(f.cards[1]);
      const [result] = await pending;
      expect(result.is_error).toBe(true);
      expect(f.typed).toEqual([]);
      expect(terminalRows(f.events)).toEqual([expect.objectContaining({ decision: "deny", trustOrigin: "user-keyboard" })]);
    });
  });

  it("records the host's refusal of the outside directory's second card as the host's", async () => {
    const f = await fixture({ outside: true, mode: "strict", exactRule: false, holdFinalizer: false, surfaceChoice: "auto", logicalReview: inconsistent });
    await runWithHostTerminalTurn({ sessionId: SESSION_ID, turnId: "fallback-host-turn" }, async () => {
      const pending = f.run();
      await vi.waitFor(() => expect(f.cards).toHaveLength(1));
      f.approve(f.cards[0], true);
      await vi.waitFor(() => expect(f.cards).toHaveLength(2));
      expect(f.cards[1].userOwnedSurfaceReviewFallback).toBe(true);
      f.gate.disposeAll();
      const [result] = await pending;
      expect(result.is_error).toBe(true);
      expect(f.typed).toEqual([]);
      expect(terminalRows(f.events)).toEqual([expect.objectContaining({
        decision: "deny",
        terminalKind: "cancelled",
        trustOrigin: "unknown",
      })]);
    });
  });

  it.each([
    [false, "stop"], [true, "stop"], [false, "quit"], [true, "quit"],
  ] as const)("records one row when the review fallback card ends (outside directory: %s) by a %s, even if it is answered allow", async (outside, end) => {
    const f = await fixture({ outside, ...(outside ? { mode: "strict" as const } : {}), exactRule: false, holdFinalizer: false, surfaceChoice: "auto", logicalReview: inconsistent });
    const controller = new AbortController();
    await runWithHostTerminalTurn({ sessionId: SESSION_ID, turnId: `fallback-${end}-turn` }, async () => {
      const pending = f.run(controller.signal);
      await vi.waitFor(() => expect(f.cards).toHaveLength(1));
      f.approve(f.cards[0], true);
      await vi.waitFor(() => expect(f.cards).toHaveLength(2));
      controller.abort(end === "quit" ? new HostExitAbortError() : new Error("stopped"));
      f.approve(f.cards[1], true);
      const settled = await pending.then(results => results.map(result => result.is_error), (error: unknown) => error);
      expect(Array.isArray(settled) ? settled : [settled instanceof Error]).toEqual([true]);
      expect(f.typed).toEqual([]);
      // A stop is the invocation's own refusal; a quit is the host's. Neither is the desk's allow.
      expect(terminalRows(f.events)).toEqual([expect.objectContaining(end === "quit"
        ? { decision: "deny", trustOrigin: "unknown", terminalKind: "cancelled" }
        : { decision: "deny", trustOrigin: "llm-tool-arg" })]);
    });
  });

  it("records the host's refusal of the ordinary review fallback card as the host's", async () => {
    const f = await fixture({ exactRule: false, holdFinalizer: false, surfaceChoice: "auto", logicalReview: inconsistent });
    await runWithHostTerminalTurn({ sessionId: SESSION_ID, turnId: "fallback-quit-turn" }, async () => {
      const pending = f.run();
      await vi.waitFor(() => expect(f.cards).toHaveLength(1));
      f.approve(f.cards[0], true);
      await vi.waitFor(() => expect(f.cards).toHaveLength(2));
      f.gate.disposeAll();
      const [result] = await pending;
      expect(result.is_error).toBe(true);
      expect(f.typed).toEqual([]);
      expect(terminalRows(f.events)).toEqual([expect.objectContaining({ decision: "deny", trustOrigin: "unknown" })]);
    });
  });

  it.each([false, true])("records the host's timeout of the review fallback card as the host's (outside directory: %s)", async outside => {
    const f = await fixture({ outside, ...(outside ? { mode: "strict" as const } : {}), exactRule: false, holdFinalizer: false, surfaceChoice: "auto", logicalReview: inconsistent });
    await runWithHostTerminalTurn({ sessionId: SESSION_ID, turnId: "fallback-timeout-turn" }, async () => {
      const pending = f.run();
      await vi.waitFor(() => expect(f.cards).toHaveLength(1));
      // Only the fallback card is asked after this, so only it expires.
      Object.assign(f.gate, { timeoutMs: 20 });
      f.approve(f.cards[0], true);
      const [result] = await pending;
      expect(f.cards).toHaveLength(2);
      expect(f.cards[1].userOwnedSurfaceReviewFallback).toBe(true);
      expect(result.is_error).toBe(true);
      expect(f.typed).toEqual([]);
      expect(terminalRows(f.events)).toEqual([expect.objectContaining({ decision: "deny", trustOrigin: "unknown", terminalKind: "denied" })]);
    });
  });

  it.each([false, true])("records the policy's deny in place of an answered surface card with the invocation's origin (outside directory: %s)", async outside => {
    const f = await fixture({ outside, ...(outside ? { mode: "strict" as const } : {}), exactRule: false, holdFinalizer: false });
    await runWithHostTerminalTurn({ sessionId: SESSION_ID, turnId: "recheck-deny-turn" }, async () => {
      const pending = f.run();
      await vi.waitFor(() => expect(f.cards).toHaveLength(1));
      vi.spyOn(f.manager, "recheckPermission").mockImplementationOnce(permission => ({ ...permission, decision: "deny", reason: "The surface policy now refuses this command." }));
      f.approve(f.cards[0], true);
      const [result] = await pending;
      expect(result.is_error).toBe(true);
      expect(f.typed).toEqual([]);
      expect(terminalRows(f.events)).toEqual([expect.objectContaining({ decision: "deny", trustOrigin: "llm-tool-arg" })]);
    });
  });

  it.each([
    ["auto", "llm-tool-arg"],
    ["ask", "user-keyboard"],
  ] as const)("records a %s surface choice's turn grant and allow with the %s origin", async (choice, origin) => {
    const logical = vi.fn(async () => ({ consistent: true, reason: "The requested redirected command follows the current task." }));
    const f = await fixture({ outside: true, mode: "strict", exactRule: false, holdFinalizer: false, surfaceChoice: choice, logicalReview: logical, turnGrant: true });
    await runWithHostTerminalTurn({ sessionId: SESSION_ID, turnId: "surface-grant-turn" }, async () => {
      const pending = f.run();
      await vi.waitFor(() => expect(f.cards).toHaveLength(1));
      f.approve(f.cards[0], true);
      const [result] = await pending;
      expect(result.is_error, result.content).toBeFalsy();
      expect(logical).toHaveBeenCalledTimes(choice === "auto" ? 1 : 0);
      const grants = f.events.filter((row) => row.event === "permission_directory_grant");
      expect(grants).toEqual([expect.objectContaining({ grantLifetime: "turn", trustOrigin: origin })]);
      expect(terminalRows(f.events)).toEqual([expect.objectContaining({ decision: "allow", trustOrigin: origin })]);
    });
  });

  it("records a late deny on the second card as the desk's", async () => {
    const f = await fixture({ surfaceChoice: "auto" });
    await runWithHostTerminalTurn({ sessionId: SESSION_ID, turnId: "late-second-card-turn" }, async () => {
      const pending = f.run();
      await f.reached;
      await f.pause();
      f.manager.setUserOwnedSurfaceChoice(SESSION_ID, "host-terminal", "ask");
      f.release();
      await vi.waitFor(() => expect(f.cards).toHaveLength(1));
      f.approve(f.cards[0], true);
      await vi.waitFor(() => expect(f.cards).toHaveLength(2));
      expect(f.cards[1].userOwnedSurfaceReviewFallback).toBe(true);
      f.deny(f.cards[1]);
      const [result] = await pending;
      expect(result.is_error).toBe(true);
      expect(f.typed).toEqual([]);
      expect(terminalRows(f.events)).toEqual([expect.objectContaining({ decision: "deny", trustOrigin: "user-keyboard" })]);
    });
  });

  it.each([false, true])("records a late host refusal or cancellation (cancelled=%s)", async (cancelled) => {
    const f = await fixture({ surfaceChoice: "auto" });
    await runWithHostTerminalTurn({ sessionId: SESSION_ID, turnId: "late-host-refusal-turn" }, async () => {
      const pending = f.run();
      await f.reached;
      await f.pause();
      f.manager.setUserOwnedSurfaceChoice(SESSION_ID, "host-terminal", "ask");
      if (!cancelled) f.request.mockImplementationOnce(async request => ({ requestId: request.id, choice: "deny-once" }));
      f.release();
      if (cancelled) {
        await vi.waitFor(() => expect(f.cards).toHaveLength(1));
        f.gate.disposeAll();
      }
      const [result] = await pending;
      expect(result).toMatchObject({ is_error: true, content: cancelled ? t("be_executor.toolExecutionCancelled")
        : t("be_executor.approvalRejectedByHost", { name: "terminal_run", reason: t("be_executor.approvalHostRejectedReason") }) });
      expect(f.typed).toEqual([]);
      expect(terminalRows(f.events)).toEqual([expect.objectContaining({
        decision: "deny", trustOrigin: "unknown", terminalKind: cancelled ? "cancelled" : "denied",
      })]);
    });
  });

  it("records a late deny on the review fallback card as the desk's", async () => {
    const logical = vi.fn(async () => ({ consistent: true, reason: "The command follows the current task." }));
    const f = await fixture({ logicalReview: logical, surfaceChoice: "auto" });
    f.manager.setUserOwnedSurfaceChoice(SESSION_ID, "host-terminal", "auto");
    await runWithHostTerminalTurn({ sessionId: SESSION_ID, turnId: "late-fallback-deny-turn" }, async () => {
      const pending = f.run();
      await f.reached;
      await f.pause();
      f.release();
      await vi.waitFor(() => expect(f.cards).toHaveLength(1));
      f.deny(f.cards[0]);
      const [result] = await pending;
      expect(result.is_error).toBe(true);
      expect(f.typed).toEqual([]);
      expect(terminalRows(f.events)).toEqual([expect.objectContaining({ decision: "deny", trustOrigin: "user-keyboard" })]);
    });
  });

  it("keeps a late Deny on the second card terminal after the live surface preference turns to allow", async () => {
    const f = await fixture({ surfaceChoice: "auto" });
    await runWithHostTerminalTurn({ sessionId: SESSION_ID, turnId: "late-deny-after-preference-turn" }, async () => {
      const pending = f.run();
      await f.reached;
      await f.pause();
      f.manager.setUserOwnedSurfaceChoice(SESSION_ID, "host-terminal", "ask");
      f.release();
      await vi.waitFor(() => expect(f.cards).toHaveLength(1));
      f.approve(f.cards[0], true);
      await vi.waitFor(() => expect(f.cards).toHaveLength(2));
      f.manager.setUserOwnedSurfaceChoice(SESSION_ID, "host-terminal", "allow");
      f.deny(f.cards[1]);
      const [result] = await pending;
      expect(result.is_error).toBe(true);
      expect(f.typed).toEqual([]);
      expect(terminalRows(f.events)).toEqual([expect.objectContaining({ decision: "deny", trustOrigin: "user-keyboard" })]);
    });
  });

  it("keeps a Deny on the ordinary card terminal when the policy moves while it is open", async () => {
    const f = await fixture({ exactRule: false, holdFinalizer: false });
    await runWithHostTerminalTurn({ sessionId: SESSION_ID, turnId: "deny-across-policy-turn" }, async () => {
      const pending = f.run();
      await vi.waitFor(() => expect(f.cards).toHaveLength(1));
      const epoch = f.manager.getPolicyEpoch();
      vi.spyOn(f.manager, "getPolicyEpoch").mockReturnValue(epoch + 1);
      f.deny(f.cards[0]);
      const [result] = await pending;
      expect(result.is_error).toBe(true);
      expect(f.typed).toEqual([]);
      expect(terminalRows(f.events)).toEqual([expect.objectContaining({ decision: "deny", trustOrigin: "user-keyboard" })]);
    });
  });

  it("keeps a late Deny on the first card terminal when the policy moves while it is open", async () => {
    const f = await fixture({ surfaceChoice: "auto" });
    await runWithHostTerminalTurn({ sessionId: SESSION_ID, turnId: "late-deny-across-policy-turn" }, async () => {
      const pending = f.run();
      await f.reached;
      await f.pause();
      f.manager.setUserOwnedSurfaceChoice(SESSION_ID, "host-terminal", "ask");
      f.release();
      await vi.waitFor(() => expect(f.cards).toHaveLength(1));
      const epoch = f.manager.getPolicyEpoch();
      vi.spyOn(f.manager, "getPolicyEpoch").mockReturnValue(epoch + 1);
      f.deny(f.cards[0]);
      const [result] = await pending;
      expect(result.is_error).toBe(true);
      expect(f.typed).toEqual([]);
      expect(terminalRows(f.events)).toEqual([expect.objectContaining({ decision: "deny", trustOrigin: "user-keyboard" })]);
    });
  });

  // The gate's own record for this very call, of an answer to a card it never raised for it.
  const foreignAnswer = (choice: "allow-once" | "deny-once") => () => answeredApprovalDecision({ choice }, "desk", "terminal_run", "late-terminal-command");
  const hostIntegrityRow = [expect.objectContaining({ decision: "deny", trustOrigin: "unknown",
    terminalKind: "denied" })];

  it.each(["allow-once", "deny-once"] as const)("refuses a review fallback %s the gate settled for another card as the host's", async choice => {
    const f = await fixture({ exactRule: false, holdFinalizer: false, surfaceChoice: "auto", logicalReview: inconsistent });
    await runWithHostTerminalTurn({ sessionId: SESSION_ID, turnId: "fallback-foreign-turn" }, async () => {
      const pending = f.run();
      await vi.waitFor(() => expect(f.cards).toHaveLength(1));
      f.request.mockImplementationOnce(foreignAnswer(choice));
      f.approve(f.cards[0], true);
      const [result] = await pending;
      expect(result.is_error).toBe(true);
      expect(f.typed).toEqual([]);
      expect(f.cards).toHaveLength(1);
      expect(terminalRows(f.events)).toEqual(hostIntegrityRow);
    });
  });

  it.each(["allow-once", "deny-once"] as const)("refuses a late %s the gate settled for another card as the host's", async choice => {
    const f = await fixture({ surfaceChoice: "auto" });
    await runWithHostTerminalTurn({ sessionId: SESSION_ID, turnId: "late-foreign-turn" }, async () => {
      const pending = f.run();
      await f.reached;
      await f.pause();
      f.manager.setUserOwnedSurfaceChoice(SESSION_ID, "host-terminal", "ask");
      f.request.mockImplementationOnce(foreignAnswer(choice));
      f.release();
      const [result] = await pending;
      expect(result.is_error).toBe(true);
      expect(f.typed).toEqual([]);
      expect(f.cards).toEqual([]);
      expect(terminalRows(f.events)).toEqual(hostIntegrityRow);
    });
  });

  const secondCardRecheck = {
    throws: (manager: PermissionManager) => vi.spyOn(manager, "recheckPermission").mockImplementationOnce(() => { throw new Error("The rule store is unavailable."); }),
    denies: (manager: PermissionManager) => vi.spyOn(manager, "recheckPermission").mockImplementationOnce(permission => ({ ...permission, decision: "deny", reason: "The surface policy now refuses this command." })),
  };

  it.each([
    [false, "throws", "unknown"], [true, "throws", "unknown"],
    [false, "denies", "llm-tool-arg"], [true, "denies", "llm-tool-arg"],
  ] as const)("ends an approved second card with one terminal row (outside directory: %s, recheck %s, origin %s)", async (outside, recheck, origin) => {
    const f = await fixture({ outside, ...(outside ? { mode: "strict" as const } : {}), exactRule: false, holdFinalizer: false, surfaceChoice: "auto", logicalReview: inconsistent });
    await runWithHostTerminalTurn({ sessionId: SESSION_ID, turnId: "fallback-recheck-turn" }, async () => {
      const pending = f.run();
      await vi.waitFor(() => expect(f.cards).toHaveLength(1));
      f.approve(f.cards[0], true);
      await vi.waitFor(() => expect(f.cards).toHaveLength(2));
      secondCardRecheck[recheck](f.manager);
      f.approve(f.cards[1], true);
      const [result] = await pending;
      expect(result.is_error).toBe(true);
      expect(f.typed).toEqual([]);
      expect(terminalRows(f.events)).toEqual([expect.objectContaining({ decision: "deny", trustOrigin: origin })]);
    });
  });

  it.each([["throws", "unknown"], ["denies", "llm-tool-arg"]] as const)("ends an approved late second card with one terminal row (recheck %s, origin %s)", async (recheck, origin) => {
    const f = await fixture({ surfaceChoice: "auto" });
    await runWithHostTerminalTurn({ sessionId: SESSION_ID, turnId: "late-fallback-recheck-turn" }, async () => {
      const pending = f.run();
      await f.reached;
      await f.pause();
      f.manager.setUserOwnedSurfaceChoice(SESSION_ID, "host-terminal", "ask");
      f.release();
      await vi.waitFor(() => expect(f.cards).toHaveLength(1));
      f.approve(f.cards[0], true);
      await vi.waitFor(() => expect(f.cards).toHaveLength(2));
      secondCardRecheck[recheck](f.manager);
      f.approve(f.cards[1], true);
      const [result] = await pending;
      expect(result.is_error).toBe(true);
      expect(f.typed).toEqual([]);
      expect(terminalRows(f.events)).toEqual([expect.objectContaining({ decision: "deny", trustOrigin: origin })]);
    });
  });
});
