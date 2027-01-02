import { describe, expect, it } from "vitest";
import {
  containerHolderStopMs,
  commandQuestionWaitMs, containerLimitBehindQuestions,
  MAX_TIMER_DELAY_MS,
  nativePluginChildStopBudgetMs,
  resolveShellTimeoutMs,
  TOOL_TIMEOUT_POLICY,
  normalizeShutdownCleanupTimeoutMs,
  resolveWorkloadBrokerExecutorCeilingMs,
  resolveWorkloadBrokerInvocationBudgetMs,
  resolveSubAgentCeilingMs,
} from "../tool-timeout-policy.js";
import { applyUnansweredCardCloseMinutes, DEFAULT_UNANSWERED_CARD_CLOSE_MINUTES } from "../unanswered-card-close.js";
import {
  SUBAGENT_MAX_ROUNDS_DEFAULT,
  SUBAGENT_MAX_ROUNDS_MIN,
} from "../subagent-policy.js";

describe("TOOL_TIMEOUT_POLICY — single source of truth invariants", () => {
  it("budgets native child stop from the remaining lifecycle phases", () => {
    expect("pluginShutdownHandlerMs" in TOOL_TIMEOUT_POLICY).toBe(false);
    expect(nativePluginChildStopBudgetMs()).toBe(
      TOOL_TIMEOUT_POLICY.pluginStartupDefaultMs
        + TOOL_TIMEOUT_POLICY.pluginShutdownKillGraceMs
        + containerHolderStopMs(),
    );
    // The container's own stop: a Windows process tree kill; a macOS holder's grace, output drain, group kill and label sweep.
    expect(containerHolderStopMs("win32")).toBe(TOOL_TIMEOUT_POLICY.windowsProcessTreeKillMs);
    expect(containerHolderStopMs("darwin")).toBe(TOOL_TIMEOUT_POLICY.mxcMacHolderTermGraceMs + TOOL_TIMEOUT_POLICY.mxcMacHolderOutputDrainMs
      + TOOL_TIMEOUT_POLICY.processTreeKillMs + TOOL_TIMEOUT_POLICY.mxcMacHolderSweepMs);
  });

  it("reserves executor cleanup headroom for an oversized shell timeout", () => {
    expect(resolveShellTimeoutMs(3_000_000)).toBe(MAX_TIMER_DELAY_MS - TOOL_TIMEOUT_POLICY.shellCeilingGraceMs);
    expect(resolveShellTimeoutMs(120)).toBe(120_000);
  });
  it("keeps headless background deadlines ordered and contained stop waiting bounded", () => {
    expect(TOOL_TIMEOUT_POLICY.containedHeadlessBackgroundDefaultMs).toBe(1_800_000);
    expect(TOOL_TIMEOUT_POLICY.containedHeadlessBackgroundMaxMs).toBe(7_200_000);
    expect(TOOL_TIMEOUT_POLICY.containedBackgroundStopWaitMs).toBeLessThan(TOOL_TIMEOUT_POLICY.globalCeilingMs);
  });
  it("no shell max exists — a timed-out call must be able to retry with a larger budget", () => {
    expect("shellMaxMs" in TOOL_TIMEOUT_POLICY).toBe(false);
  });

  it("a shell default always exists, so an unspecified call still has a deadline", () => {
    expect(Number.isFinite(TOOL_TIMEOUT_POLICY.shellDefaultMs)).toBe(true);
    expect(TOOL_TIMEOUT_POLICY.shellDefaultMs).toBeGreaterThan(0);
  });

  it("MCP default never exceeds MCP max", () => {
    expect(TOOL_TIMEOUT_POLICY.mcpRequestDefaultMs).toBeLessThanOrEqual(
      TOOL_TIMEOUT_POLICY.mcpRequestMaxMs,
    );
  });

  it("plugin startup default never exceeds plugin startup max", () => {
    expect(TOOL_TIMEOUT_POLICY.pluginStartupDefaultMs).toBeLessThanOrEqual(
      TOOL_TIMEOUT_POLICY.pluginStartupMaxMs,
    );
  });

  it("every cap is finite and positive — no infinite-wait possible", () => {
    const finitePositive = (n: number) => Number.isFinite(n) && n > 0;
    expect(finitePositive(TOOL_TIMEOUT_POLICY.shellDefaultMs)).toBe(true);
    expect(finitePositive(TOOL_TIMEOUT_POLICY.globalCeilingMs)).toBe(true);
    expect(finitePositive(TOOL_TIMEOUT_POLICY.pluginStartupDefaultMs)).toBe(true);
    expect(finitePositive(TOOL_TIMEOUT_POLICY.pluginStartupMaxMs)).toBe(true);
    expect(finitePositive(TOOL_TIMEOUT_POLICY.subAgentCeilingFloorMs)).toBe(true);
    expect(finitePositive(TOOL_TIMEOUT_POLICY.mcpRequestDefaultMs)).toBe(true);
    expect(finitePositive(TOOL_TIMEOUT_POLICY.mcpRequestMaxMs)).toBe(true);
    expect(finitePositive(TOOL_TIMEOUT_POLICY.networkFetchDefaultMs)).toBe(true);
    expect(finitePositive(TOOL_TIMEOUT_POLICY.approvalGateUserWaitMs)).toBe(true);
  });

  it("user wait policy: 120_000ms across shell default / executor ceiling / MCP max", () => {
    expect(TOOL_TIMEOUT_POLICY.shellDefaultMs).toBe(120_000);
    expect(TOOL_TIMEOUT_POLICY.globalCeilingMs).toBe(120_000);
    expect(TOOL_TIMEOUT_POLICY.mcpRequestMaxMs).toBe(120_000);
  });

  it("executor global ceiling covers the independently configured MCP request max", () => {
    expect(TOOL_TIMEOUT_POLICY.globalCeilingMs).toBeGreaterThanOrEqual(
      TOOL_TIMEOUT_POLICY.mcpRequestMaxMs,
    );
  });

  it("derives the broker outer ceiling from every sequential phase", () => {
    const effectMs = TOOL_TIMEOUT_POLICY.workloadBrokerFileOperationMs;
    const invocationMs = resolveWorkloadBrokerInvocationBudgetMs(effectMs);
    expect(invocationMs).toBe(
      TOOL_TIMEOUT_POLICY.workloadBrokerPreEffectHandshakeMs
        + effectMs
        + TOOL_TIMEOUT_POLICY.workloadBrokerTransportGraceMs,
    );
    expect(resolveWorkloadBrokerExecutorCeilingMs(effectMs)).toBe(
      invocationMs + TOOL_TIMEOUT_POLICY.workloadBrokerOuterGuardMs,
    );
  });

  it("includes image decoding after the broker terminal receipt", () => {
    expect(resolveWorkloadBrokerExecutorCeilingMs(
      TOOL_TIMEOUT_POLICY.workloadBrokerFileOperationMs,
      TOOL_TIMEOUT_POLICY.imagePreparationMs,
    )).toBe(
      resolveWorkloadBrokerInvocationBudgetMs(
        TOOL_TIMEOUT_POLICY.workloadBrokerFileOperationMs,
      ) + TOOL_TIMEOUT_POLICY.imagePreparationMs
        + TOOL_TIMEOUT_POLICY.workloadBrokerOuterGuardMs,
    );
  });

  it("reserves all broker phases above a shell semantic timeout", () => {
    expect(TOOL_TIMEOUT_POLICY.shellCeilingGraceMs).toBe(
      TOOL_TIMEOUT_POLICY.workloadBrokerPreEffectHandshakeMs
        + TOOL_TIMEOUT_POLICY.workloadBrokerTransportGraceMs
        + TOOL_TIMEOUT_POLICY.workloadBrokerOuterGuardMs,
    );
  });

  it("allocates a complete broker cleanup request inside the default app shutdown window", () => {
    expect(resolveWorkloadBrokerExecutorCeilingMs(
      TOOL_TIMEOUT_POLICY.workloadBrokerBackgroundCleanupEffectMs,
    )).toBeLessThan(TOOL_TIMEOUT_POLICY.shutdownCleanupMs);
  });

  it("sub-agent ceiling exceeds the per-tool ceiling — sub-agents legitimately need more headroom", () => {
    expect(TOOL_TIMEOUT_POLICY.subAgentCeilingFloorMs).toBeGreaterThan(
      TOOL_TIMEOUT_POLICY.globalCeilingMs,
    );
  });

  it("the scaled sub-agent ceiling reproduces the shipped constant at the default round budget", () => {
    // Derive allowance per round from the policy defaults so configured rounds remain reachable.
    expect(resolveSubAgentCeilingMs(SUBAGENT_MAX_ROUNDS_DEFAULT)).toBe(
      TOOL_TIMEOUT_POLICY.subAgentCeilingFloorMs,
    );
  });

  it("a larger round budget buys proportionally more wall clock", () => {
    expect(resolveSubAgentCeilingMs(SUBAGENT_MAX_ROUNDS_DEFAULT * 10)).toBe(
      TOOL_TIMEOUT_POLICY.subAgentCeilingFloorMs * 10,
    );
  });

  it("a smaller round budget never drops below the shipped floor", () => {
    for (const rounds of [SUBAGENT_MAX_ROUNDS_MIN, 5, 0, Number.NaN]) {
      expect(resolveSubAgentCeilingMs(rounds)).toBe(
        TOOL_TIMEOUT_POLICY.subAgentCeilingFloorMs,
      );
    }
  });

  it("the scaled ceiling is always finite — a deadline still always exists", () => {
    for (const rounds of [SUBAGENT_MAX_ROUNDS_MIN, 60, 100_000]) {
      const ceiling = resolveSubAgentCeilingMs(rounds);
      expect(Number.isFinite(ceiling)).toBe(true);
      expect(ceiling).toBeGreaterThan(0);
    }
  });

  it("approval gate user-wait is independent of (and longer than) the tool execution cap — the user, not the runtime, is the slow party", () => {
    expect(TOOL_TIMEOUT_POLICY.approvalGateUserWaitMs).toBeGreaterThan(
      TOOL_TIMEOUT_POLICY.globalCeilingMs,
    );
  });

  it("shell SOT is ms-aligned — shellDefaultMs is divisible by 1000 so the Zod schema's `/ 1000` conversion yields an integer default", () => {
    expect(TOOL_TIMEOUT_POLICY.shellDefaultMs % 1000).toBe(0);
  });
});

describe("normalizeShutdownCleanupTimeoutMs", () => {
  it("accepts a positive number or its string form identically", () => {
    // Settings numbers and environment strings must share the same bounds.
    expect(normalizeShutdownCleanupTimeoutMs(30_000)).toBe(30_000);
    expect(normalizeShutdownCleanupTimeoutMs("30000")).toBe(30_000);
    expect(normalizeShutdownCleanupTimeoutMs("  30000  ")).toBe(30_000);
  });

  it("floors a fractional value rather than handing a fraction to setTimeout", () => {
    expect(normalizeShutdownCleanupTimeoutMs(1234.9)).toBe(1234);
  });

  it("rejects anything that could not be a deadline", () => {
    for (const value of [0, -1, "0", "-1", "abc", "", "   ", Number.NaN, Infinity, null, undefined, {}, []]) {
      expect(normalizeShutdownCleanupTimeoutMs(value)).toBeUndefined();
    }
  });

  it("clamps past Node's timer ceiling instead of overflowing it to ~1ms", () => {
    expect(normalizeShutdownCleanupTimeoutMs(MAX_TIMER_DELAY_MS)).toBe(MAX_TIMER_DELAY_MS);
    expect(normalizeShutdownCleanupTimeoutMs(MAX_TIMER_DELAY_MS + 1)).toBe(MAX_TIMER_DELAY_MS);
    expect(normalizeShutdownCleanupTimeoutMs("999999999999")).toBe(MAX_TIMER_DELAY_MS);
  });

  // The person's setting for unanswered cards decides how long a command may wait for answers: 15 minutes in all where
  // cards close by themselves, without end where they never close (the default).
  const LONGEST = MAX_TIMER_DELAY_MS - TOOL_TIMEOUT_POLICY.shellCeilingGraceMs;
  it.each([
    ["a person can be asked and cards close", 5, 120_000, true, 1_020_000],
    ["a person can be asked and cards never close", 0, 120_000, true, LONGEST],
    ["nobody is there", 5, 120_000, false, 120_000],
    ["nobody is there and cards never close", 0, 120_000, false, 120_000],
    ["the command has no limit", 0, 0, true, 0],
    ["the timer could not hold more", 5, LONGEST, true, LONGEST],
  ] as const)("keeps the container's limit behind the questions when %s", (_case, closeMinutes, limitMs, mayAsk, expected) => {
    applyUnansweredCardCloseMinutes(closeMinutes);
    try {
      expect(containerLimitBehindQuestions(limitMs, mayAsk)).toBe(expected);
    } finally { applyUnansweredCardCloseMinutes(DEFAULT_UNANSWERED_CARD_CLOSE_MINUTES); }
  });

  it.each([[1, 15], [5, 15], [10, 15], [0, Infinity]] as const)("lets a command wait for answers %s-minute setting: %s minutes in all", (closeMinutes, minutes) => {
    applyUnansweredCardCloseMinutes(closeMinutes);
    try {
      expect(commandQuestionWaitMs()).toBe(minutes * 60_000);
    } finally { applyUnansweredCardCloseMinutes(DEFAULT_UNANSWERED_CARD_CLOSE_MINUTES); }
  });

  it("accepts the shipped default — the control must be able to offer it back", () => {
    expect(normalizeShutdownCleanupTimeoutMs(TOOL_TIMEOUT_POLICY.shutdownCleanupMs))
      .toBe(TOOL_TIMEOUT_POLICY.shutdownCleanupMs);
  });
});
