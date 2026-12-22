import { BROWSER_EVAL_MAX_EXPRESSION_CHARS, BROWSER_OUTPUT_MAX_CHARS, browserOrigin } from "../../shared/browser-tools.js";
import type { BrowserEvalResult } from "../../tools/browser-tools.js";
import { BrowserActionError, throwIfAborted, withGuardedAction, type ActionTarget } from "./browser-action-guard.js";
import type { BrowserGuest, BrowserTabRecord } from "./browser-tab-registry.js";

export { BROWSER_EVAL_MAX_EXPRESSION_CHARS } from "../../shared/browser-tools.js";
export const BROWSER_EVAL_MAX_ARGS_BYTES = 32_768;

interface CdpExecutionContext {
  readonly id?: number;
  readonly origin?: string;
  readonly name?: string;
  readonly uniqueId?: string;
  readonly auxData?: {
    readonly isDefault?: boolean;
    readonly frameId?: string;
    readonly type?: string;
  };
}

interface BoundExecutionContext {
  readonly id: number;
  readonly uniqueId?: string;
}

interface CdpEvaluateResponse {
  result?: {
    type?: string;
    subtype?: string;
    value?: unknown;
    unserializableValue?: string;
    description?: string;
  };
  exceptionDetails?: {
    text?: string;
    exception?: {
      description?: string;
    };
  };
}

function buildEvaluationSource(expression: string, args: readonly unknown[] | undefined): string {
  if (typeof expression !== "string" || expression.trim().length === 0) {
    throw new BrowserActionError("invalid-eval-expression", "expression must be a non-empty string");
  }
  if (expression.length > BROWSER_EVAL_MAX_EXPRESSION_CHARS) {
    throw new BrowserActionError("invalid-eval-expression", `expression must not exceed ${BROWSER_EVAL_MAX_EXPRESSION_CHARS} characters`);
  }
  if (args === undefined) return expression;
  if (!Array.isArray(args)) {
    throw new BrowserActionError("invalid-eval-args", "args must be an array");
  }
  let serializedArgs: string;
  try {
    serializedArgs = JSON.stringify(args);
  } catch {
    throw new BrowserActionError("invalid-eval-args", "args must be JSON-serializable");
  }
  if (typeof serializedArgs !== "string" || serializedArgs.length > BROWSER_EVAL_MAX_ARGS_BYTES) {
    throw new BrowserActionError("invalid-eval-args", `serialized args must not exceed ${BROWSER_EVAL_MAX_ARGS_BYTES} bytes`);
  }
  return `(async (__aveArgs) => { const __aveVal = (${expression}); return typeof __aveVal === "function" ? await __aveVal(...__aveArgs) : await __aveVal; })(JSON.parse(${JSON.stringify(serializedArgs)}))`;
}

/**
 * Evaluates a caller expression in the main world of a guarded, non-popup page.
 * This module is the sole permitted dynamic evaluation entry point in the codebase.
 */
export async function evaluateBrowserExpression<G extends BrowserGuest>(
  target: ActionTarget,
  tab: Pick<BrowserTabRecord<G>, "targetKind" | "openerTabId">,
  expression: string,
  args: readonly unknown[] | undefined,
  timeoutMs: number,
): Promise<BrowserEvalResult> {
  if (tab.targetKind === "popup" || tab.openerTabId !== null) {
    throw new BrowserActionError("popup-disallowed", "browser.eval() is not allowed in popup tabs with an opener");
  }
  const expectedOrigin = browserOrigin(target.url());
  if (!expectedOrigin) {
    throw new BrowserActionError("eval-context-unavailable", "browser.eval() requires a page with an HTTP(S) origin");
  }
  const evalSource = buildEvaluationSource(expression, args);
  let response: CdpEvaluateResponse | undefined;
  await withGuardedAction(target, async (guarded) => {
    throwIfAborted(guarded.signal);
    const matchingContexts = new Map<number, BoundExecutionContext>();
    const stopContextWatch = guarded.cdp.onEvent((method, params) => {
      if (method === "Runtime.executionContextCreated") {
        const ctx = (params as { context?: CdpExecutionContext }).context;
        if (
          !ctx ||
          typeof ctx.id !== "number" ||
          !Number.isInteger(ctx.id) ||
          ctx.auxData?.isDefault !== true ||
          (ctx.auxData.type !== undefined && ctx.auxData.type !== "default") ||
          ctx.auxData.frameId !== guarded.initialFrameId ||
          browserOrigin(ctx.origin ?? "") !== expectedOrigin
        ) {
          return;
        }
        matchingContexts.set(ctx.id, {
          id: ctx.id,
          ...(typeof ctx.uniqueId === "string" && ctx.uniqueId.length > 0 ? { uniqueId: ctx.uniqueId } : {}),
        });
        return;
      }
      if (method === "Runtime.executionContextDestroyed") {
        const { executionContextId, executionContextUniqueId } = params as {
          executionContextId?: number;
          executionContextUniqueId?: string;
        };
        if (typeof executionContextId === "number") matchingContexts.delete(executionContextId);
        if (typeof executionContextUniqueId === "string" && executionContextUniqueId.length > 0) {
          for (const [id, entry] of matchingContexts) {
            if (entry.uniqueId === executionContextUniqueId) matchingContexts.delete(id);
          }
        }
        return;
      }
      if (method === "Runtime.executionContextsCleared") {
        matchingContexts.clear();
      }
    });

    try {
      await guarded.cdp.send("Runtime.enable");
      await guarded.confirmGrant?.();
      throwIfAborted(guarded.signal);
      guarded.assertCurrent?.(false);
      const boundContext = [...matchingContexts.values()].at(-1);
      if (!boundContext) {
        throw new BrowserActionError(
          "eval-context-unavailable",
          "browser.eval() requires an active main-world execution context for the approved document",
        );
      }
      const contextSelector = boundContext.uniqueId !== undefined
        ? { uniqueContextId: boundContext.uniqueId }
        : { contextId: boundContext.id };
      response = await guarded.finishWithInput(async () =>
        guarded.cdp.send("Runtime.evaluate", {
          expression: evalSource,
          ...contextSelector,
          returnByValue: true,
          awaitPromise: true,
          userGesture: false,
          timeout: timeoutMs,
        }) as Promise<CdpEvaluateResponse | undefined>,
      );
    } finally {
      stopContextWatch();
      if (!guarded.signal.aborted) {
        await target.cdp.send("Runtime.disable").catch(() => {});
      }
    }
  });

  if (response?.exceptionDetails) {
    const detail = response.exceptionDetails.exception?.description
      || response.exceptionDetails.text
      || "page script evaluation failed";
    throw new BrowserActionError("eval-exception", detail);
  }

  const rawValue = response?.result?.unserializableValue !== undefined
    ? response.result.unserializableValue
    : response?.result && "value" in response.result
      ? response.result.value ?? null
      : null;

  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(rawValue);
  } catch {
    throw new BrowserActionError("eval-unserializable", "browser.eval() result is not JSON-serializable");
  }
  if (serialized === undefined) {
    throw new BrowserActionError("eval-unserializable", "browser.eval() result is not JSON-serializable");
  }

  const maxValueChars = Math.max(1_024, BROWSER_OUTPUT_MAX_CHARS - 1_024);
  if (serialized.length > maxValueChars) {
    return {
      url: target.url(),
      title: target.title(),
      value: serialized.slice(0, maxValueChars),
      truncated: true,
    };
  }
  return {
    url: target.url(),
    title: target.title(),
    value: rawValue,
    truncated: false,
  };
}
