import { BROWSER_OUTPUT_MAX_CHARS } from "../../shared/browser-tools.js";
import type { BrowserEvalResult } from "../../tools/browser-tools.js";
import { BrowserActionError, throwIfAborted, withGuardedAction, type ActionTarget } from "./browser-action-guard.js";
import type { BrowserGuest, BrowserTabRecord } from "./browser-tab-registry.js";

export const BROWSER_EVAL_MAX_EXPRESSION_CHARS = 32_768;
export const BROWSER_EVAL_MAX_ARGS_BYTES = 32_768;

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
    throw new BrowserActionError("popup-disallowed", "browser_eval is not allowed in popup tabs with an opener");
  }
  const evalSource = buildEvaluationSource(expression, args);
  let response: CdpEvaluateResponse | undefined;
  await withGuardedAction(target, async (guarded) => {
    throwIfAborted(guarded.signal);
    response = await guarded.finishWithInput(async () =>
      guarded.cdp.send("Runtime.evaluate", {
        expression: evalSource,
        returnByValue: true,
        awaitPromise: true,
        userGesture: false,
        timeout: timeoutMs,
      }) as Promise<CdpEvaluateResponse | undefined>,
    );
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
    throw new BrowserActionError("eval-unserializable", "browser_eval result is not JSON-serializable");
  }
  if (serialized === undefined) {
    throw new BrowserActionError("eval-unserializable", "browser_eval result is not JSON-serializable");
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
