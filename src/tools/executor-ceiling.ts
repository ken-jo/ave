// Link parent cancellation and the execution ceiling; return promptly even if the task ignores abort.

import type { Tool } from "./base.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { MAX_TIMER_DELAY_MS, resolveShellTimeoutMs, TOOL_TIMEOUT_POLICY } from "../shared/tool-timeout-policy.js";
import { createWorkClock, type WorkClock } from "./work-clock.js";

type ToolCeilingTerminationReason = "ceiling" | "user-abort" | "error";

// Leave time for shell timeout cleanup and retryable error formatting before the executor ceiling fires.
const SHELL_CEILING_GRACE_MS = TOOL_TIMEOUT_POLICY.shellCeilingGraceMs;

// Only builtins may raise ceilings through host-derived loop budgets or shell timeoutSeconds; plugins and external tools cannot.
// Clamp both paths to MAX_TIMER_DELAY_MS so timer overflow cannot turn large budgets into 1ms aborts.
export function resolveEffectiveCeilingMs(
  tool: Pick<Tool, "name" | "source" | "category" | "resolveHostCeilingMs">,
  input: Record<string, unknown>,
): number {
  return Math.min(MAX_TIMER_DELAY_MS, resolveRequestedCeilingMs(tool, input));
}

// Only the clamping resolver may call this.
function resolveRequestedCeilingMs(
  tool: Pick<Tool, "name" | "source" | "category" | "resolveHostCeilingMs">,
  input: Record<string, unknown>,
): number {
  if (tool.source === "builtin" && tool.resolveHostCeilingMs) {
    return tool.resolveHostCeilingMs();
  }
  if (tool.source !== "builtin" || tool.category !== "shell") {
    return TOOL_TIMEOUT_POLICY.globalCeilingMs;
  }
  const requested = input.timeoutSeconds;
  if (typeof requested !== "number" || !Number.isFinite(requested) || requested <= 0) {
    return TOOL_TIMEOUT_POLICY.globalCeilingMs;
  }
  return Math.max(
    TOOL_TIMEOUT_POLICY.globalCeilingMs + SHELL_CEILING_GRACE_MS,
    resolveShellTimeoutMs(requested) + SHELL_CEILING_GRACE_MS,
  );
}

type ToolTaskOutcome<T> =
  | { ok: true; value: T }
  | { ok: false; reason: ToolCeilingTerminationReason; error: Error };

// After prompt interruption, settlement tracks actual completion so authority leases remain poisoned until the task stops.
export type ToolCeilingOutcome<T> = ToolTaskOutcome<T> & {
  readonly settlement?: Promise<ToolTaskOutcome<T>>;
};

const callClocks = new AsyncLocalStorage<WorkClock>();

// Host-only waiter; capture it before crossing an asynchronous transport boundary.
export type ToolApprovalWait = <T>(wait: () => Promise<T>) => Promise<T>;
const issuedApprovalWaiters = new WeakMap<ToolApprovalWait, WorkClock | undefined>();

function issueApprovalWait(clock: WorkClock | undefined): ToolApprovalWait {
  const waiter = async <T>(wait: () => Promise<T>): Promise<T> => {
    const resume = clock?.pause();
    try {
      return await wait();
    } finally {
      resume?.();
    }
  };
  issuedApprovalWaiters.set(waiter, clock);
  return waiter;
}

export function captureToolApprovalWait(): ToolApprovalWait {
  return issueApprovalWait(callClocks.getStore());
}

/** The clock of one command inside the current call, and the waiter for the questions that the command causes. */
export function openCommandClock(): { readonly clock: WorkClock; readonly approvalWait: ToolApprovalWait } {
  const clock = createWorkClock(callClocks.getStore());
  return { clock, approvalWait: issueApprovalWait(clock) };
}

export function isIssuedToolApprovalWait(value: unknown): value is ToolApprovalWait {
  return typeof value === "function" && issuedApprovalWaiters.has(value as ToolApprovalWait);
}

/** How long this question may stay open beside the card's own end. */
export function approvalWaitLeftMs(wait: ToolApprovalWait | undefined): number {
  return (wait && issuedApprovalWaiters.get(wait))?.waitLeftMs() ?? Infinity;
}

// Human waiting consumes no execution time. Other invocations keep their own timers.
export function withToolApprovalWait<T>(wait: () => Promise<T>): Promise<T> {
  return captureToolApprovalWait()(wait);
}

// Always clear the timer and detach parent listeners after ceiling, parent abort, or task failure.
export async function runWithCeiling<T>(
  task: (signal: AbortSignal) => Promise<T>,
  ceilingMs: number,
  parentAbortSignal: AbortSignal | undefined,
  taskName: string,
): Promise<ToolCeilingOutcome<T>> {
  const ceilingController = new AbortController();
  let resolveInterruption: (outcome: ToolTaskOutcome<T>) => void = () => {};
  let interruptionSettled = false;
  const interruptionOutcome = new Promise<ToolTaskOutcome<T>>((resolve) => {
    resolveInterruption = (outcome) => {
      if (interruptionSettled) return;
      interruptionSettled = true;
      resolve(outcome);
    };
  });
  const parentAbortError = (): Error =>
    parentAbortSignal?.reason instanceof Error
      ? parentAbortSignal.reason
      : new Error(String(parentAbortSignal?.reason ?? "parent aborted"));
  let ceilingFired = false;
  const clock = createWorkClock(callClocks.getStore());
  const ceiling = clock.limit(ceilingMs, () => {
    ceilingFired = true;
    const err = new Error(`tool execution exceeded global ceiling (${ceilingMs}ms): ${taskName}`);
    resolveInterruption({ ok: false, reason: "ceiling", error: err });
    ceilingController.abort(err);
  });

  // Already-aborted signals do not fire newly attached listeners; skip the task to avoid hanging.
  if (parentAbortSignal?.aborted) {
    ceiling.stop();
    return { ok: false, reason: "user-abort", error: parentAbortError() };
  }

  let parentAbortListener: (() => void) | undefined;
  if (parentAbortSignal) {
    parentAbortListener = () => {
      const err = parentAbortError();
      resolveInterruption({ ok: false, reason: "user-abort", error: err });
      ceilingController.abort(err);
    };
    parentAbortSignal.addEventListener("abort", parentAbortListener, { once: true });
  }

  const taskOutcome: Promise<ToolTaskOutcome<T>> = Promise.resolve()
    .then(() => callClocks.run(clock, () => task(ceilingController.signal)))
    .then((value): ToolTaskOutcome<T> => ({ ok: true, value }))
    .catch((err): ToolTaskOutcome<T> => {
      if (ceilingFired) {
        return {
          ok: false,
          reason: "ceiling",
          error: new Error(
            `tool execution exceeded global ceiling (${ceilingMs}ms): ${taskName}`,
          ),
        };
      }
      if (parentAbortSignal?.aborted) {
        return {
          ok: false,
          reason: "user-abort",
          error: err instanceof Error ? err : new Error(String(err)),
        };
      }
      return {
        ok: false,
        reason: "error",
        error: err instanceof Error ? err : new Error(String(err)),
      };
    });

  try {
    const winner = await Promise.race([
      taskOutcome.then((outcome) => ({ source: "task" as const, outcome })),
      interruptionOutcome.then((outcome) => ({
        source: "interruption" as const,
        outcome,
      })),
    ]);
    return winner.source === "task"
      ? winner.outcome
      : { ...winner.outcome, settlement: taskOutcome };
  } finally {
    ceiling.stop();
    interruptionSettled = true;
    if (parentAbortListener && parentAbortSignal) {
      parentAbortSignal.removeEventListener("abort", parentAbortListener);
    }
  }
}
