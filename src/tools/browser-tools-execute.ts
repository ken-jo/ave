// Lazy-loaded browser actions re-resolve tabs within the caller's window and recheck approved page scope at execution.
// Frame every page read as untrusted web data.
import { BrowserCodeCaptures } from "./browser-code-captures.js";
import { browserApprovalErrorOf } from "./pipeline/approval-outcome.js";
import type { ToolExecutionContext, ToolExecutionResult } from "./types.js";
import { authorizedApprovalMemoryScope } from "./approval-memory-context.js";
import { observeAgentBrowserCommand } from "./agent-browser-observation.js";
import type { BrowserObservationAction, BrowserObservationElement } from "../shared/agent-observation.js";
import { toolSessionId } from "./base.js";
import { BrowserCaptureTimeout } from "../main/browser/browser-capture-operation.js";
import { markHostRefusal } from "./host-refusal.js";
import { searchBrowserCodeCatalog } from "./browser-code-catalog.js";
import type { BrowserCodeCallPayload } from "../main/browser/browser-code-sandbox-protocol.js";
import { neutralizeFenceClose, neutralizeFenceOpen } from "../shared/fence-sanitizer.js";
import { validateExternalUrl } from "../shared/external-url.js";
import { BROWSER_HUMAN_VERIFICATION_GUIDANCE } from "../shared/browser-challenge.js";
import {
  BROWSER_BATCH_ACTIONS,
  BROWSER_CODE_METHODS,
  BROWSER_CONTENT_FENCE_OPEN,
  BROWSER_MODIFIER_KEYS,
  BROWSER_MOUSE_BUTTONS,
  BROWSER_OUTPUT_MAX_CHARS,
  BROWSER_EVAL_MAX_EXPRESSION_CHARS,
  BROWSER_PAGE_STRING_MAX_CHARS,
  BROWSER_TOOL,
  isAllowedBrowserFetchRequestHeader,
  browserToolResultHeader,
  type BrowserBatchAction,
  type BrowserClickOptions,
  type BrowserModifierKey,
  type BrowserMouseButton,
  type BrowserToolName,
} from "../shared/browser-tools.js";
import { TOOL_TIMEOUT_POLICY } from "../shared/tool-timeout-policy.js";
import { BrowserActionError, DialogOpenError } from "../main/browser/browser-action-guard.js";
import { browserControlLifecycle } from "../main/browser/browser-control-lifecycle.js";
import { dismissedPageDialogs, withDismissedDialogs } from "../main/browser/browser-page-dialogs.js";
import { awaitBrowserPopupNavigation } from "../main/browser/browser-popup-navigation.js";
import type { BrowserGuest, BrowserTabRecord } from "../main/browser/browser-tab-registry.js";
import {
  BROWSER_PRESSABLE_KEYS,
  BROWSER_TAB_ID_PATTERN,
  browserOrigin,
  type BrowserActionTab,
  type BrowserPageActions,
  type BrowserToolDeps,
  type BrowserToolInput,
  type BrowserToolPolicy,
  type ResolvedBrowserTab,
} from "./browser-tools.js";
import type { BrowserSessionActor } from "../shared/browser-surface.js";
import type { BrowserPreviewImage } from "../shared/browser-workspace.js";
import { t } from "../i18n/index.js";
import { parseBrowserScreenshotOptions } from "../shared/browser-capture.js";
import { estimateTokens } from "../shared/token-estimate.js";
import { errorMessage } from "../shared/error-message.js";
import { MAX_TOOL_RESULT_TOKENS } from "../shared/tool-result-trim.js";

const MAX_TYPED_CHARS = 10_000;
const MAX_WAIT_MS = TOOL_TIMEOUT_POLICY.browserWaitMaxMs;
const MAX_BATCH_STEPS = 20;
const REF_PATTERN = /^(?:f\d+)?e\d+$/;
const PAGE_OBSERVATION_ACTIONS = Object.freeze({
  [BROWSER_TOOL.click]: "click", [BROWSER_TOOL.type]: "type", [BROWSER_TOOL.pressKey]: "press-key",
  [BROWSER_TOOL.hover]: "hover", [BROWSER_TOOL.drag]: "drag", [BROWSER_TOOL.select]: "select",
  [BROWSER_TOOL.scroll]: "scroll", [BROWSER_TOOL.batch]: "batch", [BROWSER_TOOL.eval]: "eval",
  [BROWSER_TOOL.fetch]: "fetch",
} as const);

const BATCH_STEP_TOOL_NAMES: Readonly<Record<BrowserBatchAction, BrowserToolName>> = {
  click: BROWSER_TOOL.click,
  type: BROWSER_TOOL.type,
  press_key: BROWSER_TOOL.pressKey,
  select: BROWSER_TOOL.select,
  hover: BROWSER_TOOL.hover,
  scroll: BROWSER_TOOL.scroll,
  wait: BROWSER_TOOL.wait,
};

const NO_WINDOW = "the browser tools are available only to a conversation in an app window (or its sub-agents); this session has no browser";

function failure(error: string): ToolExecutionResult {
  return { output: fenceBrowserContent({ error }), isError: true };
}

function neutralize(value: string): string {
  return neutralizeFenceOpen(neutralizeFenceClose(value, "browser-content"), "browser-content");
}

function pageString(value: string, state: { truncated: boolean }): string {
  const safe = neutralize(value.slice(0, BROWSER_PAGE_STRING_MAX_CHARS));
  if (value.length <= BROWSER_PAGE_STRING_MAX_CHARS && safe.length <= BROWSER_PAGE_STRING_MAX_CHARS) return safe;
  state.truncated = true;
  return `${safe.slice(0, BROWSER_PAGE_STRING_MAX_CHARS - 1)}…`;
}

// Preserve valid JSON while bounding header entries.
function boundedHeader(value: unknown, budget: number, state: { truncated: boolean }, depth = 0): string | undefined {
  if (depth > 20) {
    state.truncated = true;
    return budget >= 4 ? "null" : undefined;
  }
  if (value !== null && typeof value === "object") {
    if (budget < 2) return undefined;
    const array = Array.isArray(value);
    const parts: string[] = [];
    let used = 2;
    const entries = array ? value.map((entry) => ["", entry] as const) : Object.entries(value);
    for (const [key, entry] of entries) {
      const prefix = array ? "" : `${JSON.stringify(pageString(key, state))}:`;
      const separator = parts.length > 0 ? 1 : 0;
      const encoded = boundedHeader(entry, budget - used - separator - prefix.length, state, depth + 1);
      if (encoded === undefined) {
        state.truncated = true;
        break;
      }
      parts.push(`${prefix}${encoded}`);
      used += separator + prefix.length + encoded.length;
    }
    return `${array ? "[" : "{"}${parts.join(",")}${array ? "]" : "}"}`;
  }
  // The fixed verification hint exceeds the per-page-string limit and still counts toward the total budget.
  const encoded = JSON.stringify(typeof value === "string" && value !== BROWSER_HUMAN_VERIFICATION_GUIDANCE ? pageString(value, state) : value) ?? "null";
  return encoded.length <= budget ? encoded : undefined;
}

// Neutralize all page strings before framing so content cannot close or forge a trust boundary.
export function fenceBrowserContent(header: unknown, body?: string): string {
  const prefix = `${BROWSER_CONTENT_FENCE_OPEN}\n${t("be_browserTools.untrusted")}\n`;
  const suffix = "\n</browser-content>";
  const separator = body === undefined ? "" : "\n";
  const budget = BROWSER_OUTPUT_MAX_CHARS - prefix.length - suffix.length - separator.length;
  const state = { truncated: false };
  const record = header !== null && typeof header === "object" && !Array.isArray(header) ? header : { result: header };
  // Reserve the truncation field before allocating the header and page outline.
  let json = boundedHeader(record, budget - 20, state) ?? "{}";
  const safeBody = body === undefined ? "" : neutralize(body.slice(0, BROWSER_OUTPUT_MAX_CHARS));
  if (body !== undefined && (body.length > BROWSER_OUTPUT_MAX_CHARS || safeBody.length > budget - json.length)) state.truncated = true;
  if (state.truncated) json = JSON.stringify({ ...JSON.parse(json) as Record<string, unknown>, truncated: true });
  const outline = safeBody.slice(0, Math.max(0, budget - json.length));
  return `${prefix}${json}${separator}${outline}${suffix}`;
}

function fenced(header: unknown, body?: string): ToolExecutionResult {
  return { output: fenceBrowserContent(header, body), isError: false };
}

// Bound both the host's raw result and its escaped transport form with shared estimation and headroom.
export function fenceBrowserReadContent(header: Record<string, unknown>, body: string): string {
  const budget = Math.floor(MAX_TOOL_RESULT_TOKENS * 0.8);
  const fits = (output: string) => estimateTokens(output) <= budget && estimateTokens(JSON.stringify(output)) <= budget;
  const render = (length: number) => {
    const truncated = length < body.length;
    let end = length;
    if (end > 0 && /[\uD800-\uDBFF]/.test(body[end - 1] as string)) end--;
    return fenceBrowserContent({ ...header, ...(truncated ? { truncated: true } : {}) },
      body.slice(0, end) + (truncated ? "\n[truncated]" : ""));
  };
  const full = render(body.length);
  if (fits(full)) return full;
  let low = 0, high = Math.min(body.length, BROWSER_OUTPUT_MAX_CHARS);
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fits(render(middle))) low = middle;
    else high = middle - 1;
  }
  return render(low);
}

function parseFencedBrowserResult(output: string): { header: Record<string, unknown>; body: string } | null {
  const expectedPrefix = `${BROWSER_CONTENT_FENCE_OPEN}\n${t("be_browserTools.untrusted")}\n`;
  const expectedSuffix = "\n</browser-content>";
  if (!output.startsWith(expectedPrefix) || !output.endsWith(expectedSuffix)) return null;
  const inner = output.slice(expectedPrefix.length, output.length - expectedSuffix.length);
  const nl = inner.indexOf("\n");
  const headerJson = nl < 0 ? inner : inner.slice(0, nl);
  const body = nl < 0 ? "" : inner.slice(nl + 1);
  try {
    const parsed = JSON.parse(headerJson) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return { header: parsed as Record<string, unknown>, body };
  } catch {
    return null;
  }
}

async function previewOf<G extends BrowserGuest>(actions: BrowserPageActions<G>, target: BrowserActionTab<G>, png?: string): Promise<BrowserPreviewImage | undefined> {
  try { return await actions.capturePreview?.(target, png); } catch { return undefined; }
}

function withPreview(result: ToolExecutionResult, browserPreview: BrowserPreviewImage | undefined): ToolExecutionResult {
  return browserPreview ? { ...result, browserPreview } : result;
}

function needsHandbackSnapshot(tab: BrowserTabRecord<BrowserGuest>, sessionId: string): boolean {
  const snapshots = tab.handback?.snapshotsBySession;
  if (!snapshots) return false;
  const snapshot = snapshots.get(sessionId);
  return snapshot?.documentId !== tab.documentId || snapshot.controlGeneration !== tab.controlGeneration;
}

function parseInnerCodeCallPayload(content: string, isError: boolean, hasImage: boolean): BrowserCodeCallPayload {
  const header = browserToolResultHeader(content);
  let body = content;
  const openPrefix = `${BROWSER_CONTENT_FENCE_OPEN}\n`;
  if (content.startsWith(openPrefix)) {
    const firstNl = content.indexOf("\n");
    const secondNl = firstNl === -1 ? -1 : content.indexOf("\n", firstNl + 1);
    const thirdNl = secondNl === -1 ? -1 : content.indexOf("\n", secondNl + 1);
    if (thirdNl !== -1) {
      const rest = content.slice(thirdNl + 1);
      if (rest === "</browser-content>") {
        body = "";
      } else if (rest.endsWith("\n</browser-content>")) {
        body = rest.slice(0, rest.length - "\n</browser-content>".length);
      } else {
        body = rest;
      }
    }
  }
  return {
    ok: !isError,
    isError,
    header,
    body: body.slice(0, BROWSER_OUTPUT_MAX_CHARS),
    raw: content.slice(0, BROWSER_OUTPUT_MAX_CHARS),
    hasImage,
  };
}

/** Dialog watch over every tab a browser_execute run touches; the first dialog noted aborts the run. */
function watchRunDialogs(windowId: number): {
  readonly signal: AbortSignal;
  watch(tab: BrowserTabRecord<BrowserGuest> | undefined): void;
  opened(): { type: string; message: string } | undefined;
  stop(): void;
} {
  const abort = new AbortController();
  const stops = new Map<number, () => void>();
  let opened: { type: string; message: string } | undefined;
  return {
    signal: abort.signal,
    watch(tab) {
      const guestId = tab?.windowId === windowId ? tab.guest?.id : undefined;
      if (guestId === undefined || stops.has(guestId) || abort.signal.aborted) return;
      stops.set(guestId, dismissedPageDialogs.onDialogNoted(guestId, (dialog) => {
        if (opened) return;
        opened = dialog;
        abort.abort(new DialogOpenError(dialog.type, dialog.message));
      }));
    },
    opened: () => opened,
    stop() {
      for (const stop of stops.values()) stop();
      stops.clear();
    },
  };
}

function signalOptions(ctx: ToolExecutionContext): { signal?: AbortSignal } {
  return ctx.abortSignal ? { signal: ctx.abortSignal } : {};
}

export type BrowserToolExecutors = Record<BrowserToolName, (input: BrowserToolInput, ctx: ToolExecutionContext) => Promise<ToolExecutionResult>>;

function actorOf<G extends BrowserGuest>(ctx: ToolExecutionContext, deps: BrowserToolDeps<G>): BrowserSessionActor {
  const sessionId = toolSessionId(ctx);
  if (!sessionId) throw new Error("Missing browser session identity");
  const directParentSessionId = deps.liveOriginSessionId(sessionId);
  return { sessionId, ...(directParentSessionId ? { directParentSessionId } : {}) };
}

export function createBrowserToolExecutors<G extends BrowserGuest>(
  deps: BrowserToolDeps<G>,
  policy: BrowserToolPolicy<G>,
): BrowserToolExecutors {
  const live = (
    input: BrowserToolInput,
    ctx: ToolExecutionContext,
    mutation = false,
  ): { ok: true; windowId: number; resolved: ResolvedBrowserTab<G>; signal: AbortSignal } | { ok: false; result: ToolExecutionResult } => {
    const sessionId = toolSessionId(ctx);
    const scope = policy.windowOf(sessionId);
    if (!scope) return { ok: false, result: failure(NO_WINDOW) };
    if (input.tabId !== undefined && (typeof input.tabId !== "string" || !BROWSER_TAB_ID_PATTERN.test(input.tabId))) {
      return { ok: false, result: failure("tabId must be a tab id from browser_tabs, like \"tab-2\"") };
    }
    const approved = authorizedApprovalMemoryScope(ctx);
    const approvedTabId = approved?.kind === "browser-origin" || approved?.kind === "browser-agent-tabs" ? approved.tabId : undefined;
    let handle = (input.tabId as string | undefined) ?? approvedTabId;
    if (handle === undefined) {
      const fallback = deps.tabs.workingBrowserTab(scope.windowId, scope.hostSessionId, sessionId);
      if (!fallback.ok) return { ok: false, result: failure(fallback.error) };
      handle = fallback.handle;
    }
    const resolved = policy.resolveTab({ ...input, tabId: handle }, sessionId);
    if (!resolved) {
      // Another window's tab answers exactly like one that does not exist.
      return { ok: false, result: failure(`no browser tab ${JSON.stringify(handle)}; call browser_tabs to list this window's tabs`) };
    }
    const signals = [...(mutation ? [resolved.tab.actions.signal] : []), ...(ctx.abortSignal ? [ctx.abortSignal] : [])];
    return { ok: true, windowId: scope.windowId, resolved, signal: AbortSignal.any(signals) };
  };

  const mutationTarget = async (input: BrowserToolInput, ctx: ToolExecutionContext): Promise<ReturnType<typeof live>> => {
    const target = live(input, ctx, true);
    if (!target.ok || !target.resolved.paused) return target;
    const { tab } = target.resolved;
    const actor = actorOf(ctx, deps);
    const approval = authorizedApprovalMemoryScope(ctx);
    // A takeover during an approval card invalidates that call before it can wait.
    const approvedWhilePaused = approval?.kind === "browser-origin" && approval.tabId === tab.handle
      && approval.documentId === tab.documentId && approval.controlGeneration === tab.controlGeneration;
    const resumed = approvedWhilePaused && !ctx.headless && await deps.tabs.waitForResume(tab, actor, ctx.abortSignal);
    if (resumed) {
      return { ok: false, result: failure("The previous browser action was stopped. Take a fresh browser_snapshot before sending page input.") };
    }
    return { ok: false, result: failure("browser control is paused; ask the user to resume this tab") };
  };

  // Recheck the exact approved tab and document to prevent page changes during approval.
  const unchangedSinceApproval = (
    ctx: ToolExecutionContext,
    resolved: ResolvedBrowserTab<G>,
  ): ToolExecutionResult | null => {
    const scope = authorizedApprovalMemoryScope(ctx);
    if (scope?.kind !== "browser-origin") {
      return failure("this call was not approved for the page the tab shows; nothing was done. Call it again to ask.");
    }
    if (!Number.isSafeInteger(scope.documentId) || scope.tabId !== resolved.tab.handle || scope.documentId !== resolved.tab.documentId
      || scope.origin !== resolved.origin || scope.tabOpener !== resolved.opener || scope.controlGeneration !== resolved.tab.controlGeneration) {
      const now = resolved.origin ?? "a page that is not an http(s) site";
      const who = scope.tabOpener !== resolved.opener ? " and the user has taken over the tab" : "";
      return failure(
        `the tab changed after approval (approved for ${scope.origin}; it now shows ${now}${who}); nothing was done. Call again.`,
      );
    }
    return null;
  };

  const recheck = (
    input: BrowserToolInput,
    ctx: ToolExecutionContext,
    target: Extract<ReturnType<typeof live>, { ok: true }>,
  ): ReturnType<typeof live> => {
    if (target.signal.aborted) return { ok: false, result: failure("the browser action was cancelled; nothing was done. Call again.") };
    const fresh = live({ ...input, tabId: target.resolved.tab.handle }, ctx);
    return fresh.ok ? { ...fresh, signal: AbortSignal.any([fresh.signal, target.signal]) } : fresh;
  };

  const pageTarget = (ctx: ToolExecutionContext, target: Extract<ReturnType<typeof live>, { ok: true }>, leaseSignal?: AbortSignal): BrowserActionTab<G> => {
    const popupSignal = leaseSignal ?? target.signal;
    const scope = authorizedApprovalMemoryScope(ctx);
    if (scope?.kind !== "browser-origin" || scope.tabId === undefined || scope.documentId === undefined) {
      throw new Error("Missing browser approval identity");
    }
    return {
      tab: target.resolved.tab,
      signal: target.signal,
      ...(target.resolved.opener === "agent" ? {
        authorizeSite: async (url: string, signal?: AbortSignal) => {
          const tab = target.resolved.tab;
          const guest = tab.guest;
          const leaseId = tab.lease?.id;
          if (!ctx.authorizeBrowserSite || !leaseId) throw new Error("Missing browser site authority");
          const authorizationSignal = leaseSignal ? AbortSignal.any([leaseSignal, ...(signal ? [signal] : [])]) : signal ?? target.signal;
          await ctx.authorizeBrowserSite(url, authorizationSignal);
          if (tab.guest !== guest || guest?.isDestroyed() || tab.lease?.id !== leaseId || tab.controlMode === "human-paused" || ctx.abortSignal?.aborted) throw new Error("Browser site authority changed");
          tab.agentOrigin = browserOrigin(url);
        },
        openSitePopup: async (url: string) => {
          const checked = validUrl(url);
          if (!checked.ok || target.resolved.tab.lease?.id === undefined || popupSignal.aborted) throw new Error("Browser popup authority unavailable");
          const guest = target.resolved.tab.guest;
          const leaseId = target.resolved.tab.lease?.id;
          const result = await openAgentTab(checked, ctx, () => {
            if (target.resolved.tab.guest !== guest || guest?.isDestroyed() || target.resolved.tab.lease?.id !== leaseId || target.resolved.tab.controlMode === "human-paused" || ctx.abortSignal?.aborted) throw new Error("Browser popup authority changed");
          }, popupSignal);
          if (result.isError) throw new Error(result.output);
        },
      } : {}),
      ...(ctx.abortSignal ? { callerSignal: ctx.abortSignal } : {}),
      approval: { tabId: scope.tabId, origin: scope.origin, documentId: scope.documentId, controlGeneration: scope.controlGeneration! },
      ...(target.resolved.tab.lease ? { leaseId: target.resolved.tab.lease.id } : {}),
    };
  };

  const navigationUnchangedSinceApproval = (
    ctx: ToolExecutionContext,
    resolved: ResolvedBrowserTab<G>,
    origin: string,
  ): ToolExecutionResult | null => {
    const scope = authorizedApprovalMemoryScope(ctx);
    return scope?.kind === "browser-origin" && scope.origin === origin && scope.tabOpener === resolved.opener
      && scope.tabId === resolved.tab.handle && Number.isSafeInteger(scope.documentId) && scope.documentId === resolved.tab.documentId && scope.controlGeneration === resolved.tab.controlGeneration
      ? null
      : failure("this navigation was not approved for this tab as it is now; nothing was done. Call it again to ask.");
  };

  const safely = async (work: () => Promise<ToolExecutionResult>): Promise<ToolExecutionResult> => {
    try {
      return await work();
    } catch (err) {
      if (browserApprovalErrorOf(err)) throw err;
      if (err instanceof BrowserCaptureTimeout && !await err.drained()) {
        return markHostRefusal(failure("Screenshot timed out and image readback is still pending. Stopped further captures."));
      }
      const error = err as { name?: string; message?: string };
      if (err instanceof BrowserActionError || error?.name === "BrowserActionError" || error?.name === "DialogOpenError") {
        return failure(error.message ?? "the browser action failed");
      }
      return failure(`the browser action failed: ${error?.message ?? String(err)}`);
    }
  };

  const run = (work: (actions: BrowserPageActions<G>) => Promise<ToolExecutionResult>): Promise<ToolExecutionResult> =>
    safely(async () => work(await deps.loadActions()));

  const runMutation = (ctx: ToolExecutionContext, target: Extract<ReturnType<typeof live>, { ok: true }>,
    action: BrowserObservationAction,
    work: (actions: BrowserPageActions<G>, onTarget: ((element: BrowserObservationElement, downloadUrl?: string) => void) | undefined, leaseSignal: AbortSignal) => Promise<ToolExecutionResult>,
    expectedDownloadUrl?: string) => safely(async () => {
    const tab = target.resolved.tab;
    const actor = actorOf(ctx, deps);
    const initialNavigation = action === "navigate" && target.resolved.origin === null;
    if (!initialNavigation && needsHandbackSnapshot(tab, actor.sessionId)) {
      return failure("The user changed this page; take a snapshot first. Call browser_snapshot and use its refs.");
    }
    const lease = deps.tabs.acquireControl(tab, actor);
    let lifecycle: ReturnType<typeof browserControlLifecycle> | undefined;
    try {
      const guest = target.resolved.tab.guest;
      if (!guest) throw new Error("Browser tab unavailable");
      lifecycle = browserControlLifecycle({ tab: target.resolved.tab, signal: target.signal, leaseId: lease.id, ...(ctx.abortSignal ? { callerSignal: ctx.abortSignal } : {}) }, guest);
      const leaseSignal = lifecycle.signal;
      return await observeAgentBrowserCommand(target.resolved.tab, action,
      async (onTarget) => {
        const result = await work(await deps.loadActions(), onTarget, leaseSignal);
        const guest = target.resolved.tab.guest;
        if (guest) await awaitBrowserPopupNavigation(guest, lease.id);
        return result;
      }, ctx.abortSignal, expectedDownloadUrl); }
    finally { lifecycle?.cancel(); deps.tabs.releaseControl(target.resolved.tab.handle, lease.id); }
  });

  // Model URLs allow only HTTP(S) without embedded credentials.
  const validUrl = (value: unknown): { ok: true; url: string; origin: string } | { ok: false; result: ToolExecutionResult } => {
    if (typeof value !== "string" || value.length === 0) return { ok: false, result: failure("url must be an http:// or https:// URL") };
    const checked = validateExternalUrl(value);
    const origin = checked.ok ? browserOrigin(checked.url) : null;
    if (!checked.ok || origin === null) {
      return { ok: false, result: failure("refused: only http:// and https:// URLs without credentials can be opened (file:, javascript:, data: and other schemes are denied)") };
    }
    return { ok: true, url: checked.url, origin };
  };

  const openAgentTab = async (url: { url: string; origin: string }, ctx: ToolExecutionContext, beforeOpen: () => void = () => {}, lifecycleSignal?: AbortSignal): Promise<ToolExecutionResult> => {
      const sessionId = toolSessionId(ctx);
      const scope = policy.windowOf(sessionId);
      if (!scope) return failure(NO_WINDOW);
      const opening = policy.tabNewTarget(scope, sessionId);
      if (!opening.ok) return failure(opening.reason);
      const authorizeSite = ctx.authorizeBrowserSite;
      if (!authorizeSite) return failure("Missing browser site authorization");
      const openingSignal = lifecycleSignal ? AbortSignal.any([lifecycleSignal, ...(ctx.abortSignal ? [ctx.abortSignal] : [])]) : ctx.abortSignal;
      await authorizeSite(url.url, openingSignal);
      openingSignal?.throwIfAborted();
      beforeOpen();
      if (opening.inTabId !== undefined && deps.tabs.emptyBrowserPaneTab(scope.windowId, scope.hostSessionId) !== opening.inTabId) {
        return failure("this chat's browser pane is no longer empty; nothing was done");
      }
      const outcome = await deps.tabs.requestTabOp(
        scope.windowId,
        { op: "new", url: url.url, sessionId: scope.hostSessionId, ...(opening.inTabId === undefined ? {} : { inTabId: opening.inTabId }),
          actor: actorOf(ctx, deps), active: false },
        openingSignal ? { signal: openingSignal } : {},
      );
      if (!outcome.ok) return failure(`could not open the tab (${outcome.error})`);
      const tab = deps.tabs.liveTabInWindow(outcome.tabId, scope.windowId);
      if (!tab) return failure(`the tab ${outcome.tabId} closed as it opened`);
      const guest = tab.guest;
      await (await deps.loadActions()).prepare({ tab, signal: openingSignal ?? new AbortController().signal });
      openingSignal?.throwIfAborted();
      beforeOpen();
      const documentId = tab.documentId;
      const signal = AbortSignal.any([tab.actions.signal, ...(openingSignal ? [openingSignal] : [])]);
      // Install the origin guard before navigating the blank bound view or following redirects.
      const lease = deps.tabs.acquireControl(tab, actorOf(ctx, deps));
      let lifecycle: ReturnType<typeof browserControlLifecycle> | undefined;
      try {
        if (!guest) throw new Error("Browser tab unavailable");
        lifecycle = browserControlLifecycle({ tab, signal: tab.actions.signal, leaseId: lease.id, ...(openingSignal ? { callerSignal: openingSignal } : {}) }, guest);
        const leaseSignal = lifecycle.signal;
        return await observeAgentBrowserCommand(tab, "tab-open", () => run(async (actions) => {
        const fresh = deps.tabs.liveTabInWindow(outcome.tabId, scope.windowId);
        if (!fresh || signal.aborted || fresh.guest !== guest || fresh.documentId !== documentId || fresh.opener !== "agent") {
          return failure("the new tab changed before navigation; nothing was done. Call again.");
        }
        const current = () => {
          if (fresh.guest !== guest || guest?.isDestroyed() || fresh.lease?.id !== lease.id || fresh.controlMode === "human-paused" || leaseSignal.aborted) throw new Error("Browser site authority changed");
        };
        const loaded = await actions.navigate({ tab: fresh, signal, leaseId: lease.id,
          authorizeSite: async (destination, lifecycleSignal) => { await authorizeSite(destination, AbortSignal.any([leaseSignal, ...(lifecycleSignal ? [lifecycleSignal] : [])])); current(); fresh.agentOrigin = browserOrigin(destination); },
          openSitePopup: async (destination) => {
            const next = validUrl(destination);
            if (!next.ok) throw new Error("Invalid browser popup destination");
            current();
            const result = await openAgentTab(next, ctx, current, leaseSignal);
            if (result.isError) throw new Error(result.output);
          },
          ...(ctx.abortSignal ? { callerSignal: ctx.abortSignal } : {}) }, url.url, url.origin);
        if (guest) await awaitBrowserPopupNavigation(guest, lease.id);
        return fenced(withDismissedDialogs(tab.guest?.id, { tabId: outcome.tabId, ...loaded, title: tab.guest?.getTitle() ?? "", openedBy: "agent" }));
      }), ctx.abortSignal, url.url); } finally { lifecycle?.cancel(); deps.tabs.releaseControl(tab.handle, lease.id); }
  };

  const validRef = (input: BrowserToolInput): string | null =>
    typeof input.ref === "string" && REF_PATTERN.test(input.ref) ? null : "ref must be an element ref from browser_snapshot, like \"e12\"";

  const validModifiers = (input: BrowserToolInput): string | null => {
    if (input.modifiers === undefined) return null;
    if (!Array.isArray(input.modifiers) || input.modifiers.length > 4) {
      return `modifiers must be an array of at most 4 of: ${BROWSER_MODIFIER_KEYS.join(", ")}`;
    }
    const seen = new Set<string>();
    for (const key of input.modifiers) {
      if (typeof key !== "string" || !(BROWSER_MODIFIER_KEYS as readonly string[]).includes(key) || seen.has(key)) {
        return `modifiers must contain unique values from: ${BROWSER_MODIFIER_KEYS.join(", ")}`;
      }
      seen.add(key);
    }
    return null;
  };

  const validClickInput = (input: BrowserToolInput): string | null => {
    const modError = validModifiers(input);
    if (modError) return modError;
    if (input.button !== undefined && (typeof input.button !== "string" || !(BROWSER_MOUSE_BUTTONS as readonly string[]).includes(input.button))) {
      return `button must be one of ${BROWSER_MOUSE_BUTTONS.join(", ")}`;
    }
    if (input.clickCount !== undefined && input.clickCount !== 1 && input.clickCount !== 2) {
      return "clickCount must be 1 or 2";
    }
    const hasRef = input.ref !== undefined;
    const hasX = input.x !== undefined;
    const hasY = input.y !== undefined;
    if (hasRef && (hasX || hasY)) return "provide either ref or coordinates x and y, not both";
    if (!hasRef && !hasX && !hasY) return "provide ref or both coordinates x and y";
    if (hasRef) return validRef(input);
    if (typeof input.x !== "number" || !Number.isFinite(input.x) || input.x < 0
      || typeof input.y !== "number" || !Number.isFinite(input.y) || input.y < 0) {
      return "x and y must be finite non-negative numbers";
    }
    return null;
  };

  const BATCH_ALLOWED_FIELDS: Readonly<Record<string, readonly string[]>> = {
    click: ["action", "ref", "x", "y", "button", "clickCount", "modifiers"],
    type: ["action", "ref", "text", "submit"],
    press_key: ["action", "ref", "key", "modifiers"],
    select: ["action", "ref", "value"],
    hover: ["action", "ref"],
    scroll: ["action", "ref", "direction", "pixels"],
    wait: ["action", "text", "timeMs"],
  };

  const validateBatchStep = (rawStep: unknown, index: number): string | null => {
    if (rawStep === null || typeof rawStep !== "object" || Array.isArray(rawStep)) {
      return `steps[${index}] must be an object`;
    }
    const step = rawStep as BrowserToolInput;
    const action = step.action;
    if (typeof action !== "string" || !(BROWSER_BATCH_ACTIONS as readonly string[]).includes(action)) {
      return `steps[${index}].action must be one of ${BROWSER_BATCH_ACTIONS.join(", ")}`;
    }
    const allowedKeys = BATCH_ALLOWED_FIELDS[action] ?? [];
    if (Object.keys(step).some((key) => !allowedKeys.includes(key))) {
      return `steps[${index}] contains unexpected field for ${action}`;
    }
    switch (action) {
      case "click": return validClickInput(step) ? `steps[${index}]: ${validClickInput(step)}` : null;
      case "hover": return validRef(step) ? `steps[${index}]: ${validRef(step)}` : null;
      case "type": {
        const refErr = validRef(step);
        if (refErr) return `steps[${index}]: ${refErr}`;
        if (typeof step.text !== "string" || step.text.length > MAX_TYPED_CHARS) return `steps[${index}]: text must be a string of at most ${MAX_TYPED_CHARS} characters`;
        if (step.submit !== undefined && typeof step.submit !== "boolean") return `steps[${index}]: submit must be a boolean`;
        return null;
      }
      case "press_key": {
        const modErr = validModifiers(step);
        if (modErr) return `steps[${index}]: ${modErr}`;
        if (typeof step.key !== "string" || !(BROWSER_PRESSABLE_KEYS as readonly string[]).includes(step.key)) {
          return `steps[${index}]: key must be one of ${BROWSER_PRESSABLE_KEYS.join(", ")}`;
        }
        return step.ref === undefined ? null : validRef(step) ? `steps[${index}]: ${validRef(step)}` : null;
      }
      case "select": {
        const refErr = validRef(step);
        if (refErr) return `steps[${index}]: ${refErr}`;
        return typeof step.value === "string" && step.value.length <= 1000 ? null : `steps[${index}]: value must be a string of at most 1000 characters`;
      }
      case "scroll": {
        const refErr = validRef(step);
        if (refErr) return `steps[${index}]: ${refErr}`;
        return ["up", "down", "left", "right"].includes(step.direction as string)
          && Number.isInteger(step.pixels) && (step.pixels as number) >= 1 && (step.pixels as number) <= 2000
          ? null : `steps[${index}]: scroll needs a direction and 1 to 2000 pixels`;
      }
      case "wait": {
        if (step.text !== undefined && (typeof step.text !== "string" || step.text.length === 0 || step.text.length > 500)) {
          return `steps[${index}]: text must be a non-empty string of at most 500 characters`;
        }
        if (step.timeMs !== undefined && (!Number.isInteger(step.timeMs) || (step.timeMs as number) < 1 || (step.timeMs as number) > MAX_WAIT_MS)) {
          return `steps[${index}]: timeMs must be an integer from 1 to ${MAX_WAIT_MS}`;
        }
        if (step.text === undefined && step.timeMs === undefined) return `steps[${index}]: wait requires text, timeMs, or both`;
        return null;
      }
      default:
        return `steps[${index}].action is unsupported`;
    }
  };

  const pageAction = (
    name: keyof typeof PAGE_OBSERVATION_ACTIONS,
    validate: (input: BrowserToolInput) => string | null,
    act: (actions: BrowserPageActions<G>, target: BrowserActionTab<G>, input: BrowserToolInput) => Promise<void>,
  ) => async (input: BrowserToolInput, ctx: ToolExecutionContext): Promise<ToolExecutionResult> => {
    const invalid = validate(input);
    if (invalid) return failure(invalid);
    const target = await mutationTarget(input, ctx);
    if (!target.ok) return target.result;
    const changed = unchangedSinceApproval(ctx, target.resolved);
    if (changed) return changed;
    return runMutation(ctx, target, PAGE_OBSERVATION_ACTIONS[name], async (actions, onTarget, leaseSignal) => {
      const fresh = recheck(input, ctx, target);
      if (!fresh.ok) return fresh.result;
      const changed = unchangedSinceApproval(ctx, fresh.resolved);
      if (changed) return changed;
      await act(actions, { ...pageTarget(ctx, fresh, leaseSignal), onObservationTarget: onTarget }, input);
      const outcome = await actions.settle({ tab: fresh.resolved.tab, signal: ctx.abortSignal ?? new AbortController().signal });
      return fenced(withDismissedDialogs(target.resolved.tab.guest?.id, {
        tabId: target.resolved.tab.handle,
        done: name,
        url: outcome.url,
        origin: browserOrigin(outcome.url),
        title: target.resolved.tab.guest?.getTitle() ?? "",
      }));
    });
  };

  const executors: BrowserToolExecutors = {
    [BROWSER_TOOL.tabs]: async (input, ctx) => {
      const scope = policy.windowOf(toolSessionId(ctx));
      if (!scope) return failure(NO_WINDOW);
      if (input.scope !== undefined && input.scope !== "window" && input.scope !== "conversation") return failure("scope must be window or conversation");
      if (input.includeDirectChildren !== undefined && typeof input.includeDirectChildren !== "boolean") return failure("includeDirectChildren must be a boolean");
      if (input.includeDirectChildren !== undefined && input.scope !== "conversation") return failure("includeDirectChildren requires conversation scope");
      const actor = actorOf(ctx, deps);
      if (input.select !== undefined) {
        if (typeof input.select !== "string" || !BROWSER_TAB_ID_PATTERN.test(input.select)) {
          return failure("select must be a tab id from browser_tabs, like \"tab-2\"");
        }
        const selected = deps.tabs.liveTabInWindow(input.select, scope.windowId);
        if (!selected) return failure(`no browser tab ${JSON.stringify(input.select)}; call browser_tabs to list this window's tabs`);
        const result = await observeAgentBrowserCommand(selected, "tab-switch", async () => {
          const outcome = await deps.tabs.requestTabOp(scope.windowId, { op: "select", tabId: selected.handle, actor }, signalOptions(ctx));
          return outcome.ok ? fenced({ selected: selected.handle }) : failure(outcome.error === "no-such-tab"
            ? `no browser tab ${JSON.stringify(input.select)}; call browser_tabs to list this window's tabs`
            : `could not show the tab (${outcome.error})`);
        }, ctx.abortSignal);
        if (result.isError) return result;
      }
      const tabs = input.scope === "conversation" ? deps.tabs.listSessionTabs(scope.windowId, actor, input.includeDirectChildren === true) : deps.tabs.listTabs(scope.windowId);
      const opening = policy.tabNewTarget(scope, actor.sessionId);
      const note = !opening.ok ? opening.reason
        : opening.inTabId !== undefined ? "This chat's page is empty; browser_tab_new loads a URL into it."
          : tabs.length === 0 ? t("be_browserTools.noTabs") : undefined;
      return fenced({ tabs, ...(note !== undefined ? { note } : {}) });
    },

    [BROWSER_TOOL.snapshot]: async (input, ctx) => {
      if (input.maxChars !== undefined && (!Number.isInteger(input.maxChars) || (input.maxChars as number) < 500 || (input.maxChars as number) > BROWSER_OUTPUT_MAX_CHARS)) {
        return failure("maxChars must be an integer from 500 through 50000");
      }
      for (const flag of ["interactive", "delta"] as const) {
        if (input[flag] !== undefined && typeof input[flag] !== "boolean") return failure(`${flag} must be a boolean`);
      }
      const target = live(input, ctx);
      if (!target.ok) return target.result;
      const changed = unchangedSinceApproval(ctx, target.resolved);
      if (changed) return changed;
      return observeAgentBrowserCommand(target.resolved.tab, "snapshot", () => run(async (actions) => {
        const fresh = recheck(input, ctx, target);
        if (!fresh.ok) return fresh.result;
        const changed = unchangedSinceApproval(ctx, fresh.resolved);
        if (changed) return changed;
        const { tab } = fresh.resolved;
        const sessionId = actorOf(ctx, deps).sessionId;
        const needsSnapshot = needsHandbackSnapshot(tab, sessionId);
        const [shot, browserPreview] = await Promise.all([
          actions.snapshot(pageTarget(ctx, fresh), {
            interactive: input.interactive === true,
            delta: !needsSnapshot && input.delta === true,
            conversationId: sessionId,
            ...(typeof input.maxChars === "number" ? { maxChars: input.maxChars } : {}),
          }),
          previewOf(actions, pageTarget(ctx, fresh)),
        ]);
        const completed = recheck(input, ctx, fresh);
        if (!completed.ok) return completed.result;
        const changedAfterSnapshot = unchangedSinceApproval(ctx, completed.resolved);
        if (changedAfterSnapshot) return changedAfterSnapshot;
        const render = needsSnapshot || input.maxChars !== undefined ? fenceBrowserContent : fenceBrowserReadContent;
        // A download begins after the click that asked for it has already returned, so the page's next reading carries it.
        const result = withPreview({ output: render(withDismissedDialogs(target.resolved.tab.guest?.id, {
          tabId: target.resolved.tab.handle,
          url: shot.url,
          title: shot.title,
          refs: shot.refCount,
          ...(shot.challenge ? { challenge: shot.challenge } : {}),
          ...(shot.delta ? { delta: true } : {}),
          ...(shot.truncated ? { truncated: true } : {}),
        }), shot.text), isError: false }, browserPreview);
        if (!completed.resolved.paused) {
          tab.handback?.snapshotsBySession.set(sessionId, { documentId: tab.documentId, controlGeneration: tab.controlGeneration });
        }
        return result;
      }), ctx.abortSignal);
    },

    [BROWSER_TOOL.readText]: async (input, ctx) => {
      const target = live(input, ctx);
      if (!target.ok) return target.result;
      const changed = unchangedSinceApproval(ctx, target.resolved);
      if (changed) return changed;
      return observeAgentBrowserCommand(target.resolved.tab, "snapshot", () => run(async (actions) => {
        const fresh = recheck(input, ctx, target);
        if (!fresh.ok) return fresh.result;
        const changed = unchangedSinceApproval(ctx, fresh.resolved);
        if (changed) return changed;
        const page = await actions.readText(pageTarget(ctx, fresh));
        return { output: fenceBrowserReadContent(withDismissedDialogs(fresh.resolved.tab.guest?.id, { tabId: fresh.resolved.tab.handle, url: page.url, title: page.title,
          ...(page.truncated ? { truncated: true } : {}), ...(page.challenge ? { challenge: page.challenge } : {}) }), page.text), isError: false };
      }), ctx.abortSignal);
    },

    [BROWSER_TOOL.screenshot]: async (input, ctx) => {
      const options = parseBrowserScreenshotOptions({
        ...(input.fullPage !== undefined ? { fullPage: input.fullPage } : {}),
        ...(input.annotate !== undefined ? { annotate: input.annotate } : {}),
        ...(input.ref !== undefined ? { ref: input.ref } : {}),
        ...(input.clip !== undefined ? { clip: input.clip } : {}),
        ...(input.format !== undefined ? { format: input.format } : {}),
        ...(input.quality !== undefined ? { quality: input.quality } : {}),
      });
      if (!options) return failure("use one capture mode: fullPage, annotate, a snapshot ref, or a clip with finite non-negative x/y and positive width/height");
      const target = live(input, ctx);
      if (!target.ok) return target.result;
      const changed = unchangedSinceApproval(ctx, target.resolved);
      if (changed) return changed;
      return observeAgentBrowserCommand(target.resolved.tab, "screenshot", () => run(async (actions) => {
        const fresh = recheck(input, ctx, target);
        if (!fresh.ok) return fresh.result;
        const changed = unchangedSinceApproval(ctx, fresh.resolved);
        if (changed) return changed;
        const image = await actions.screenshot(pageTarget(ctx, fresh), options);
        const browserPreview = await previewOf(actions, pageTarget(ctx, fresh), image.mimeType === "image/png" ? image.data : undefined);
        return withPreview({
          output: fenceBrowserContent({ tabId: target.resolved.tab.handle, url: target.resolved.tab.guest?.getURL() ?? "", fullPage: input.fullPage === true, mimeType: image.mimeType, width: image.width, height: image.height, originalWidth: image.originalWidth, originalHeight: image.originalHeight, scale: image.scale, truncated: image.truncated,
            ...(image.captureMethod ? { captureMethod: image.captureMethod, stickyHeadersDeduplicated: image.stickyHeadersDeduplicated } : {}),
            ...(image.annotatedRefs !== undefined ? { annotatedRefs: image.annotatedRefs } : {}),
            ...(image.imageScaleNote ? { imageScaleNote: image.imageScaleNote } : {}),
          }),
          isError: false,
          image: { data: image.data, mimeType: image.mimeType, bytes: image.bytes },
        }, browserPreview);
      }), ctx.abortSignal);
    },

    [BROWSER_TOOL.wait]: async (input, ctx) => {
      if (input.text !== undefined && (typeof input.text !== "string" || input.text.length === 0 || input.text.length > 500)) {
        return failure("text must be a non-empty string of at most 500 characters");
      }
      if (input.timeMs !== undefined && (!Number.isInteger(input.timeMs) || (input.timeMs as number) < 1 || (input.timeMs as number) > MAX_WAIT_MS)) {
        return failure(`timeMs must be an integer from 1 to ${MAX_WAIT_MS}`);
      }
      if (input.download !== undefined && typeof input.download !== "boolean") return failure("download must be true or false");
      if (input.download === true && (input.text !== undefined || input.timeMs === undefined)) return failure("download waits only with timeMs, the most to wait, and without text");
      if (input.text === undefined && input.timeMs === undefined) return failure("give text to wait for, timeMs, or both");
      const target = live(input, ctx);
      if (!target.ok) return target.result;
      const changed = unchangedSinceApproval(ctx, target.resolved);
      if (changed) return changed;
      return observeAgentBrowserCommand(target.resolved.tab, "wait", () => run(async (actions) => {
        const fresh = recheck(input, ctx, target);
        if (!fresh.ok) return fresh.result;
        const changed = unchangedSinceApproval(ctx, fresh.resolved);
        if (changed) return changed;
        const waited = await actions.waitFor(
          pageTarget(ctx, fresh),
          {
            ...(typeof input.text === "string" ? { text: input.text } : {}),
            ...(typeof input.timeMs === "number" ? { timeMs: input.timeMs } : {}),
            ...(input.download === true ? { download: true } : {}),
          },
        );
        const completed = recheck(input, ctx, fresh);
        if (!completed.ok) return completed.result;
        const changedAfterWait = unchangedSinceApproval(ctx, completed.resolved);
        if (changedAfterWait) return changedAfterWait;
        return fenced(withDismissedDialogs(target.resolved.tab.guest?.id, { tabId: target.resolved.tab.handle, ...waited }));
      }), ctx.abortSignal);
    },

    [BROWSER_TOOL.navigate]: async (input, ctx) => {
      const url = validUrl(input.url);
      if (!url.ok) return url.result;
      const approved = authorizedApprovalMemoryScope(ctx);
      if (input.tabId === undefined && approved?.kind === "browser-origin" && approved.tabOpener === "agent" && approved.tabId === undefined) {
        return openAgentTab(url, ctx);
      }
      const target = await mutationTarget(input, ctx);
      if (!target.ok) return target.result;
      const changed = navigationUnchangedSinceApproval(ctx, target.resolved, url.origin);
      if (changed) return changed;
      return runMutation(ctx, target, "navigate", async (actions, _onTarget, leaseSignal) => {
        const fresh = recheck(input, ctx, target);
        if (!fresh.ok) return fresh.result;
        const changed = navigationUnchangedSinceApproval(ctx, fresh.resolved, url.origin);
        if (changed) return changed;
        if (fresh.resolved.opener === "agent") {
          if (!ctx.authorizeBrowserSite) return failure("Missing browser site authorization");
          await ctx.authorizeBrowserSite(url.url, fresh.signal);
          const current = recheck(input, ctx, fresh);
          if (!current.ok) return current.result;
          const changed = navigationUnchangedSinceApproval(ctx, current.resolved, url.origin);
          if (changed) return changed;
        }
        const loaded = await actions.navigate(pageTarget(ctx, fresh, leaseSignal), url.url, url.origin);
        return fenced(withDismissedDialogs(target.resolved.tab.guest?.id, { tabId: target.resolved.tab.handle, ...loaded, title: target.resolved.tab.guest?.getTitle() ?? "" }));
      }, url.url);
    },

    [BROWSER_TOOL.hover]: pageAction(BROWSER_TOOL.hover, validRef, (actions, target, input) => actions.hover(target, input.ref as string)),
    [BROWSER_TOOL.drag]: pageAction(BROWSER_TOOL.drag, (input) =>
      validRef({ ref: input.sourceRef }) ?? validRef({ ref: input.targetRef }),
      (actions, target, input) => actions.drag(target, input.sourceRef as string, input.targetRef as string)),
    [BROWSER_TOOL.select]: pageAction(BROWSER_TOOL.select, (input) => validRef(input)
      ?? (typeof input.value === "string" && input.value.length <= 1000 ? null : "value must be a string of at most 1000 characters"),
      (actions, target, input) => actions.select(target, input.ref as string, input.value as string)),
    [BROWSER_TOOL.scroll]: pageAction(BROWSER_TOOL.scroll, (input) => validRef(input)
      ?? (["up", "down", "left", "right"].includes(input.direction as string) && Number.isInteger(input.pixels) && (input.pixels as number) >= 1 && (input.pixels as number) <= 2000 ? null : "scroll needs a direction and 1 to 2000 pixels"),
      (actions, target, input) => actions.scroll(target, input.ref as string, input.direction as "up" | "down" | "left" | "right", input.pixels as number)),
    [BROWSER_TOOL.upload]: async (input, ctx) => {
      const invalid = validRef(input);
      if (invalid) return failure(invalid);
      const target = await mutationTarget(input, ctx);
      if (!target.ok) return target.result;
      const changed = unchangedSinceApproval(ctx, target.resolved);
      if (changed) return changed;
      return runMutation(ctx, target, "upload", async (actions, _onTarget, leaseSignal) => {
        const fresh = recheck(input, ctx, target);
        if (!fresh.ok) return fresh.result;
        const changed = unchangedSinceApproval(ctx, fresh.resolved);
        if (changed) return changed;
        const result = await actions.upload(pageTarget(ctx, fresh, leaseSignal), input.ref as string, { windowId: target.windowId, sessionId: actorOf(ctx, deps).sessionId, pickFiles: deps.pickUploadFiles });
        return fenced({ tabId: target.resolved.tab.handle, ...result });
      });
    },
    [BROWSER_TOOL.click]: pageAction(
      BROWSER_TOOL.click,
      validClickInput,
      (actions, target, input) => {
        const modifiers = input.modifiers as readonly BrowserModifierKey[] | undefined;
        const button = input.button as BrowserMouseButton | undefined;
        const clickCount = input.clickCount as 1 | 2 | undefined;
        const hasDesktopOpts = button !== undefined || clickCount !== undefined;
        const extra: readonly BrowserModifierKey[] | BrowserClickOptions | undefined = hasDesktopOpts
          ? {
              ...(modifiers ? { modifiers } : {}),
              ...(button !== undefined ? { button } : {}),
              ...(clickCount !== undefined ? { clickCount } : {}),
            }
          : modifiers;
        if (typeof input.ref === "string") {
          return extra !== undefined ? actions.click(target, input.ref, extra) : actions.click(target, input.ref);
        }
        return extra !== undefined
          ? actions.clickAt(target, input.x as number, input.y as number, extra)
          : actions.clickAt(target, input.x as number, input.y as number);
      },
    ),

    [BROWSER_TOOL.type]: pageAction(
      BROWSER_TOOL.type,
      (input) => validRef(input)
        ?? (typeof input.text !== "string" || input.text.length > MAX_TYPED_CHARS
          ? `text must be a string of at most ${MAX_TYPED_CHARS} characters`
          : input.submit !== undefined && typeof input.submit !== "boolean" ? "submit must be a boolean" : null),
      (actions, target, input) => actions.type(target, input.ref as string, input.text as string, { submit: input.submit === true }),
    ),

    [BROWSER_TOOL.pressKey]: pageAction(
      BROWSER_TOOL.pressKey,
      (input) => validModifiers(input)
        ?? (typeof input.key !== "string" || !(BROWSER_PRESSABLE_KEYS as readonly string[]).includes(input.key)
          ? `key must be one of ${BROWSER_PRESSABLE_KEYS.join(", ")}`
          : input.ref === undefined ? null : validRef(input)),
      (actions, target, input) => {
        const modifiers = input.modifiers as readonly BrowserModifierKey[] | undefined;
        return modifiers
          ? actions.pressKey(target, input.key as string, input.ref as string | undefined, modifiers)
          : actions.pressKey(target, input.key as string, input.ref as string | undefined);
      },
    ),

    [BROWSER_TOOL.batch]: async (input, ctx) => {
      if (!Array.isArray(input.steps) || input.steps.length === 0 || input.steps.length > MAX_BATCH_STEPS) {
        return failure(`steps must be an array of 1 to ${MAX_BATCH_STEPS} page actions`);
      }
      if (input.returnDelta !== undefined && typeof input.returnDelta !== "boolean") {
        return failure("returnDelta must be a boolean");
      }
      for (const [index, step] of input.steps.entries()) {
        const err = validateBatchStep(step, index);
        if (err) return failure(err);
      }
      const target = await mutationTarget(input, ctx);
      if (!target.ok) return target.result;
      const changed = unchangedSinceApproval(ctx, target.resolved);
      if (changed) return changed;
      const actor = actorOf(ctx, deps);
      if (needsHandbackSnapshot(target.resolved.tab, actor.sessionId)) {
        return failure("The user changed this page; take a snapshot first. Call browser_snapshot and use its refs.");
      }
      const steps = input.steps as readonly BrowserToolInput[];
      const tabHandle = target.resolved.tab.handle;
      const initialGuest = target.resolved.tab.guest;
      const initialDocumentId = target.resolved.tab.documentId;
      const initialControlGeneration = target.resolved.tab.controlGeneration;
      const initialOrigin = target.resolved.origin;
      const guestId = initialGuest?.id;
      return safely(async () => {
        const batchAbort = new AbortController();
        let completedSteps = 0;
        const dialogState: { opened?: { type: string; message: string } } = {};
        const budgetTimer = setTimeout(() => {
          batchAbort.abort(new BrowserActionError("batch-timeout", `browser_batch exceeded its ${TOOL_TIMEOUT_POLICY.browserBatchMaxMs}ms execution budget`, completedSteps > 0));
        }, TOOL_TIMEOUT_POLICY.browserBatchMaxMs);
        const stopDialogWatch = guestId === undefined
          ? () => {}
          : dismissedPageDialogs.onDialogNoted(guestId, (dialog) => {
              dialogState.opened = dialog;
              batchAbort.abort(new DialogOpenError(dialog.type, dialog.message));
            });
        const combinedSignal = AbortSignal.any([...(ctx.abortSignal ? [ctx.abortSignal] : []), batchAbort.signal]);
        const failStep = (index: number, action: string, error: string, extra?: Record<string, unknown>, hostRefused?: true): ToolExecutionResult => ({
          output: fenceBrowserContent(withDismissedDialogs(guestId, {
            tabId: tabHandle,
            completedSteps,
            failedStepIndex: index,
            failedAction: action,
            ...(extra ?? {}),
            error,
          })),
          isError: true,
          ...(hostRefused ? { hostRefused: true as const } : {}),
        });
        const failIfDialogOpened = (index: number, action: string): ToolExecutionResult | undefined => {
          const dialog = dialogState.opened;
          if (!dialog) return undefined;
          return failStep(
            index,
            action,
            `page opened a ${dialog.type} dialog (${JSON.stringify(dialog.message)}); stopping batch cleanly after step ${completedSteps}. Use browser_read_text or browser_snapshot to inspect the page before continuing.`,
            { dialog },
          );
        };
        try {
          for (let index = 0; index < steps.length; index++) {
            const step = steps[index] as BrowserToolInput;
            const actionName = step.action as string;
            const earlyDialog = failIfDialogOpened(index, actionName);
            if (earlyDialog) return earlyDialog;
            if (batchAbort.signal.aborted) {
              const reason = batchAbort.signal.reason;
              return failStep(index, actionName, reason instanceof Error ? reason.message : "batch aborted");
            }
            if (ctx.abortSignal?.aborted) {
              return failStep(index, actionName, "the browser action was cancelled; nothing was done. Call again.");
            }
            const fresh = live({ tabId: tabHandle }, ctx);
            if (!fresh.ok
              || fresh.resolved.tab.guest !== initialGuest
              || fresh.resolved.tab.documentId !== initialDocumentId
              || fresh.resolved.tab.controlGeneration !== initialControlGeneration
              || fresh.resolved.origin !== initialOrigin) {
              return failStep(
                index,
                actionName,
                !fresh.ok ? "the tab is no longer available; stopping batch cleanly" : `the tab changed after step ${completedSteps}; stopping batch cleanly`,
              );
            }
            try {
              if (!ctx.runBrowserBatchStep) {
                throw new BrowserActionError("step-runner-missing", "Missing browser batch step runner", completedSteps > 0);
              }
              const stepToolName = BATCH_STEP_TOOL_NAMES[step.action as BrowserBatchAction];
              const { action: _omittedAction, ...stepArgs } = step;
              const stepResult = await ctx.runBrowserBatchStep(stepToolName, { tabId: tabHandle, ...stepArgs }, combinedSignal);
              const stepDialog = failIfDialogOpened(index, actionName);
              if (stepDialog) return stepDialog;
              if (batchAbort.signal.aborted) {
                const reason = batchAbort.signal.reason;
                return failStep(index, actionName, reason instanceof Error ? reason.message : "batch aborted");
              }
              if (stepResult.isError) {
                return failStep(index, actionName, stepResult.content, undefined, stepResult.hostRefused);
              }
              completedSteps++;
            } catch (err) {
              if (browserApprovalErrorOf(err)) throw err;
              const message = errorMessage(err);
              return failStep(index, actionName, message);
            }
          }
          const finalLive = live({ tabId: tabHandle }, ctx);
          if (!finalLive.ok) return finalLive.result;
          const actions = await deps.loadActions();
          const outcome = await actions.settle({ tab: finalLive.resolved.tab, signal: combinedSignal });
          let deltaBody: string | undefined;
          let deltaMeta: { delta?: boolean; refs?: number; truncated?: boolean } = {};
          if (input.returnDelta === true
            && finalLive.resolved.tab.guest === initialGuest
            && finalLive.resolved.tab.documentId === initialDocumentId
            && finalLive.resolved.tab.controlGeneration === initialControlGeneration
            && finalLive.resolved.origin === initialOrigin
            && unchangedSinceApproval(ctx, finalLive.resolved) === null) {
            if (!ctx.runBrowserBatchDeltaSnapshot) {
              return {
                output: fenceBrowserContent(withDismissedDialogs(guestId, {
                  tabId: tabHandle,
                  done: BROWSER_TOOL.batch,
                  completedSteps,
                  error: "Missing browser batch delta snapshot runner",
                })),
                isError: true,
              };
            }
            const deltaStep = await ctx.runBrowserBatchDeltaSnapshot(tabHandle, combinedSignal);
            if (deltaStep.isError) {
              return {
                output: fenceBrowserContent({
                  tabId: tabHandle,
                  done: BROWSER_TOOL.batch,
                  completedSteps,
                  error: deltaStep.content,
                }),
                isError: true,
                ...(deltaStep.hostRefused ? { hostRefused: true as const } : {}),
              };
            }
            const parsedDelta = parseFencedBrowserResult(deltaStep.content);
            if (!parsedDelta) {
              return failure("browser_batch delta snapshot returned an invalid result envelope");
            }
            deltaBody = parsedDelta.body;
            deltaMeta = {
              ...(typeof parsedDelta.header.delta === "boolean" ? { delta: parsedDelta.header.delta } : {}),
              ...(typeof parsedDelta.header.refs === "number" ? { refs: parsedDelta.header.refs } : {}),
              ...(parsedDelta.header.truncated === true ? { truncated: true } : {}),
            };
          }
          const header = withDismissedDialogs(guestId, {
            tabId: tabHandle,
            done: BROWSER_TOOL.batch,
            completedSteps,
            url: outcome.url,
            origin: browserOrigin(outcome.url),
            title: finalLive.resolved.tab.guest?.getTitle() ?? "",
            ...deltaMeta,
          });
          return deltaBody !== undefined
            ? { output: fenceBrowserReadContent(header, deltaBody), isError: false }
            : fenced(header);
        } finally {
          clearTimeout(budgetTimer);
          stopDialogWatch();
        }
      });
    },

    [BROWSER_TOOL.eval]: async (input, ctx) => {
      if (typeof input.expression !== "string" || input.expression.trim().length === 0 || input.expression.length > BROWSER_EVAL_MAX_EXPRESSION_CHARS) {
        return failure("expression must be a non-empty string of at most 32768 characters");
      }
      if (input.args !== undefined && (!Array.isArray(input.args) || input.args.length > 16)) {
        return failure("args must be an array of at most 16 items");
      }
      const target = await mutationTarget(input, ctx);
      if (!target.ok) return target.result;
      const changed = unchangedSinceApproval(ctx, target.resolved);
      if (changed) return changed;
      if (target.resolved.tab.targetKind === "popup" || target.resolved.tab.openerTabId !== null) {
        return failure("browser_eval is not allowed in popup tabs with an opener");
      }
      if (!target.resolved.origin) {
        return failure("browser_eval requires a tab on an http:// or https:// origin");
      }
      if (target.resolved.opener === "agent" && !ctx.hasExactBrowserSiteGrant?.(target.resolved.origin)) {
        return failure("browser_eval requires an exact-origin this-site grant; any-site grants do not cover it");
      }
      return runMutation(ctx, target, "eval", async (actions, _onTarget, leaseSignal) => {
        const revokeController = new AbortController();
        const targetOrigin = target.resolved.origin ?? "";
        const stopRevoke = target.resolved.opener === "agent" && ctx.onBrowserSiteRevoked
          ? ctx.onBrowserSiteRevoked(targetOrigin, () => revokeController.abort(new Error("this-site grant was revoked")))
          : () => {};
        const evalSignal = AbortSignal.any([leaseSignal, revokeController.signal]);
        try {
          if (evalSignal.aborted) {
            return failure("browser_eval requires an active exact-origin this-site grant; any-site grants do not cover it");
          }
          const fresh = recheck(input, ctx, target);
          if (!fresh.ok) return fresh.result;
          const stepChanged = unchangedSinceApproval(ctx, fresh.resolved);
          if (stepChanged) return stepChanged;
          if (fresh.resolved.tab.targetKind === "popup" || fresh.resolved.tab.openerTabId !== null) {
            return failure("browser_eval is not allowed in popup tabs with an opener");
          }
          if (!fresh.resolved.origin) {
            return failure("browser_eval requires a tab on an http:// or https:// origin");
          }
          const freshOrigin = fresh.resolved.origin;
          const assertGrantCurrent = () => {
            if (revokeController.signal.aborted) {
              throw new BrowserActionError(
                "site-grant-revoked",
                "browser_eval requires an active exact-origin this-site grant; any-site grants do not cover it",
              );
            }
            if (fresh.resolved.opener === "agent" && !ctx.hasExactBrowserSiteGrant?.(freshOrigin)) {
              throw new BrowserActionError(
                "site-grant-revoked",
                "browser_eval requires an exact-origin this-site grant; any-site grants do not cover it",
              );
            }
          };
          assertGrantCurrent();
          const evalTarget: BrowserActionTab<G> = {
            ...pageTarget(ctx, fresh, evalSignal),
            signal: AbortSignal.any([fresh.signal, evalSignal]),
            assertGrantCurrent,
          };
          const evalResult = await actions.evalPage(
            evalTarget,
            input.expression as string,
            input.args as readonly unknown[] | undefined,
            TOOL_TIMEOUT_POLICY.browserEvalMs,
          );
          assertGrantCurrent();
          const outcome = await actions.settle({ tab: fresh.resolved.tab, signal: evalSignal });
          const header = withDismissedDialogs(fresh.resolved.tab.guest?.id, {
            tabId: target.resolved.tab.handle,
            done: BROWSER_TOOL.eval,
            url: outcome.url,
            origin: browserOrigin(outcome.url),
            title: fresh.resolved.tab.guest?.getTitle() ?? evalResult.title,
            ...(evalResult.truncated ? { truncated: true } : {}),
          });
          return {
            output: fenceBrowserReadContent(header, JSON.stringify(evalResult.value) ?? "null"),
            isError: false,
          };
        } finally {
          stopRevoke();
        }
      });
    },

    [BROWSER_TOOL.fetch]: async (input, ctx) => {
      if (input.method !== undefined && (typeof input.method !== "string" || !/^(?:GET|HEAD)$/i.test(input.method.trim()))) {
        return failure("browser_fetch only supports read-only GET and HEAD requests");
      }
      const method = input.method === undefined ? "GET" : (input.method.trim().toUpperCase() as "GET" | "HEAD");
      const url = validUrl(input.url);
      if (!url.ok) return url.result;
      let headers: Record<string, string> | undefined;
      if (input.headers !== undefined) {
        if (input.headers === null || typeof input.headers !== "object" || Array.isArray(input.headers)) {
          return failure("headers must be a plain object mapping safe read-only header names to strings");
        }
        const entries: Record<string, string> = {};
        for (const [k, v] of Object.entries(input.headers as Record<string, unknown>)) {
          if (typeof v !== "string") return failure(`header ${k} must have a string value`);
          if (!isAllowedBrowserFetchRequestHeader(k)) {
            return failure(`header ${k} is not allowed on read-only browser_fetch`);
          }
          entries[k] = v;
        }
        headers = entries;
      }
      const target = live(input, ctx, true);
      if (!target.ok) return target.result;
      const changed = unchangedSinceApproval(ctx, target.resolved);
      if (changed) return changed;
      if (target.resolved.tab.targetKind === "popup" || target.resolved.tab.openerTabId !== null) {
        return failure("browser_fetch is not allowed in popup tabs with an opener");
      }
      if (!target.resolved.origin) {
        return failure("browser_fetch requires a tab on an http:// or https:// origin");
      }
      if (url.origin !== target.resolved.origin) {
        return failure(`browser_fetch URL must match the tab's exact origin (${target.resolved.origin})`);
      }
      if (target.resolved.opener === "agent" && !ctx.hasExactBrowserSiteGrant?.(target.resolved.origin)) {
        return failure("browser_fetch requires an exact-origin this-site grant; any-site grants do not cover it");
      }
      const initialGuest = target.resolved.tab.guest;
      const initialDocumentId = target.resolved.tab.documentId;
      const initialControlGeneration = target.resolved.tab.controlGeneration;
      const initialOrigin = target.resolved.origin;
      const revokeController = new AbortController();
      const stopRevoke = target.resolved.opener === "agent" && ctx.onBrowserSiteRevoked
        ? ctx.onBrowserSiteRevoked(initialOrigin, () => revokeController.abort(new Error("this-site grant was revoked")))
        : () => {};
      const fetchSignal = AbortSignal.any([target.signal, revokeController.signal]);
      const scopedTarget = { ...target, signal: fetchSignal };

      try {
        return await observeAgentBrowserCommand(target.resolved.tab, "fetch", () => run(async (actions) => {
          const fresh = recheck(input, ctx, scopedTarget);
          if (!fresh.ok) return fresh.result;
          const stepChanged = unchangedSinceApproval(ctx, fresh.resolved);
          if (stepChanged) return stepChanged;
          const assertAuthorized = () => {
            if (revokeController.signal.aborted) {
              throw new BrowserActionError("site-grant-revoked", "browser_fetch requires an active exact-origin this-site grant");
            }
            if (fetchSignal.aborted) {
              throw new BrowserActionError("cancelled", "browser_fetch was invalidated before completion");
            }
            const current = recheck(input, ctx, scopedTarget);
            if (!current.ok) {
              throw new BrowserActionError("tab-gone", current.result.output);
            }
            const currentChanged = unchangedSinceApproval(ctx, current.resolved);
            if (currentChanged) {
              throw new BrowserActionError("document-changed", currentChanged.output);
            }
            if (
              current.resolved.tab.guest !== initialGuest ||
              !initialGuest ||
              initialGuest.isDestroyed() ||
              current.resolved.tab.documentId !== initialDocumentId ||
              current.resolved.tab.controlGeneration !== initialControlGeneration ||
              current.resolved.origin !== initialOrigin ||
              current.resolved.tab.targetKind === "popup" ||
              current.resolved.tab.openerTabId !== null ||
              url.origin !== initialOrigin
            ) {
              throw new BrowserActionError("document-changed", "the tab or document changed before browser_fetch dispatched");
            }
            if (current.resolved.opener === "agent" && !ctx.hasExactBrowserSiteGrant?.(initialOrigin)) {
              throw new BrowserActionError("site-grant-revoked", "browser_fetch requires an exact-origin this-site grant; any-site grants do not cover it");
            }
          };
          assertAuthorized();
          const fetchTarget: BrowserActionTab<G> = {
            ...pageTarget(ctx, fresh, fetchSignal),
            assertGrantCurrent: assertAuthorized,
          };
          const fetched = await actions.fetchPage(fetchTarget, {
            url: url.url,
            method,
            ...(headers ? { headers } : {}),
            approvedOrigin: initialOrigin,
            timeoutMs: TOOL_TIMEOUT_POLICY.browserFetchMs,
            assertAuthorized,
            authorizeHop: async (hopUrl, hopSignal) => {
              assertAuthorized();
              await ctx.checkBrowserFetchTarget?.(hopUrl, hopSignal);
              assertAuthorized();
            },
          });
          assertAuthorized();
          const header = withDismissedDialogs(initialGuest?.id, {
            tabId: target.resolved.tab.handle,
            done: BROWSER_TOOL.fetch,
            url: fetched.url,
            finalUrl: fetched.finalUrl,
            status: fetched.status,
            statusText: fetched.statusText,
            headers: fetched.headers,
            ...(fetched.truncated ? { truncated: true } : {}),
          });
          return { output: fenceBrowserReadContent(header, fetched.body), isError: false };
        }), fetchSignal);
      } finally {
        stopRevoke();
      }
    },

    [BROWSER_TOOL.search]: async (input, ctx) => {
      if (ctx.headless) return markHostRefusal(failure("browser tools cannot run in a headless session"));
      const sessionId = toolSessionId(ctx);
      if (!policy.windowOf(sessionId)) return failure(NO_WINDOW);
      if (input.query !== undefined && (typeof input.query !== "string" || input.query.length > 500)) {
        return failure("query must be a string of at most 500 characters");
      }
      if (input.method !== undefined && (typeof input.method !== "string" || input.method.length > 100)) {
        return failure("method must be a string of at most 100 characters");
      }
      const catalog = searchBrowserCodeCatalog({
        ...(typeof input.query === "string" ? { query: input.query } : {}),
        ...(typeof input.method === "string" ? { method: input.method } : {}),
      });
      return {
        output: fenceBrowserReadContent({ done: BROWSER_TOOL.search, matches: catalog.matchCount }, catalog.text),
        isError: false,
      };
    },

    [BROWSER_TOOL.execute]: async (input, ctx) => {
      if (ctx.headless) return markHostRefusal(failure("browser tools cannot run in a headless session"));
      const sessionId = toolSessionId(ctx);
      const scope = policy.windowOf(sessionId);
      if (!scope) return failure(NO_WINDOW);
      if (typeof input.code !== "string" || input.code.trim().length === 0 || input.code.length > 32_768) {
        return failure("code must be a non-empty string of at most 32768 characters");
      }
      if (!ctx.runBrowserCodeCall) {
        return failure("Missing browser code runner");
      }
      const runBrowserCodeCall = ctx.runBrowserCodeCall;
      const { BrowserCodeHostRefusalError, runBrowserCodeInChild } = await import("../main/browser/browser-code-sandbox-process.js");
      const captures = new BrowserCodeCaptures();
      // A page dialog during the run stops the whole script: later calls would act on a page the model has not seen.
      const dialogs = watchRunDialogs(scope.windowId);
      let completedCalls = 0;
      let unconfined = false;
      // Every result of a run that started without OS confinement says so, including its errors.
      const isolation = () => unconfined ? { confinement: "none", isolation: t("be_browserTools.executeUnconfinedNotice") } : {};
      try {
        const outcome = await runBrowserCodeInChild({
          code: input.code,
          onConfinement: (confinement) => { unconfined = confinement === "none"; },
          signal: ctx.abortSignal ? AbortSignal.any([ctx.abortSignal, dialogs.signal]) : dialogs.signal,
          executionBudgetMs: TOOL_TIMEOUT_POLICY.browserCodeMaxMs,
          dispatch: async (method, args, callSignal) => {
            const targetTool = BROWSER_CODE_METHODS[method];
            if (!targetTool) {
              return { ok: false, error: `Unknown browser method ${method}` };
            }
            dialogs.watch(policy.resolveTab(args, sessionId)?.tab);
            const invoke = () => runBrowserCodeCall(targetTool, args, callSignal);
            const metadata = (inner: Awaited<ReturnType<typeof invoke>>) => {
              if (inner.hostRefused) {
                captures.refuse();
                return { ok: false, error: inner.content || "Browser action refused by host", hostRefused: true } as const;
              }
              const result = parseInnerCodeCallPayload(inner.content, inner.isError, Boolean(inner.image));
              if (typeof result.header?.tabId === "string") dialogs.watch(deps.tabs.liveTabInWindow(result.header.tabId, scope.windowId));
              completedCalls++;
              return { ok: true, result } as const;
            };
            return targetTool === BROWSER_TOOL.screenshot
              ? captures.run(callSignal, invoke, metadata)
              : metadata(await invoke());
          },
        });
        const payloadText = JSON.stringify({
          value: outcome.value ?? null,
          ...(outcome.logs.length > 0 ? { logs: outcome.logs } : {}),
        });
        const header = {
          done: BROWSER_TOOL.execute,
          calls: outcome.calls,
          confinement: outcome.confinement,
          ...isolation(),
          ...(outcome.logs.length > 0 ? { logCount: outcome.logs.length } : {}),
        };
        return {
          output: fenceBrowserReadContent(header, payloadText),
          isError: false,
          ...(captures.image ? { image: captures.image } : {}),
        };
      } catch (err) {
        if (browserApprovalErrorOf(err)) throw err;
        const dialog = dialogs.opened();
        if (dialog) {
          return {
            output: fenceBrowserContent({
              done: BROWSER_TOOL.execute,
              ...isolation(),
              completedCalls,
              dialog,
              error: `page opened a ${dialog.type} dialog (${JSON.stringify(dialog.message)}); stopped the script after ${completedCalls} browser calls. Read the page with browser.readText or browser.snapshot before continuing.`,
            }),
            isError: true,
          };
        }
        const failed = (error: string): ToolExecutionResult => unconfined
          ? { output: fenceBrowserContent({ done: BROWSER_TOOL.execute, ...isolation(), error }), isError: true }
          : failure(error);
        if (err instanceof BrowserCodeHostRefusalError) {
          return markHostRefusal(failed(err.message));
        }
        return failed(errorMessage(err));
      } finally {
        dialogs.stop();
      }
    },

    [BROWSER_TOOL.tabNew]: async (input, ctx) => {
      const url = validUrl(input.url);
      if (!url.ok) return url.result;
      const authorized = authorizedApprovalMemoryScope(ctx);
      if (authorized?.kind !== "browser-origin" || authorized.origin !== url.origin) return failure("this tab was not approved for that URL; nothing was done. Call it again to ask.");
      return openAgentTab(url, ctx);
    },

    [BROWSER_TOOL.tabClose]: async (input, ctx) => {
      if (input.tabId === undefined) return failure("tabId is required to close a tab");
      const target = live(input, ctx);
      if (!target.ok) return target.result;
      const authorized = authorizedApprovalMemoryScope(ctx);
      const correctKind = target.resolved.opener === "agent"
        ? authorized?.kind === "browser-agent-tabs"
        : authorized?.kind === "browser-origin" && authorized.tabOpener === target.resolved.opener && authorized.origin === target.resolved.origin;
      if (!correctKind || (authorized?.kind !== "browser-agent-tabs" && authorized?.kind !== "browser-origin")
        || authorized.tabId !== target.resolved.tab.handle || authorized.documentId !== target.resolved.tab.documentId
        || authorized.controlGeneration !== target.resolved.tab.controlGeneration) {
        return failure("the tab changed or the user took it over since approval; nothing was done. Call again to ask.");
      }
      return observeAgentBrowserCommand(target.resolved.tab, "tab-close", async () => {
        const outcome = await deps.tabs.requestTabOp(target.windowId, { op: "close", tabId: target.resolved.tab.handle, actor: actorOf(ctx, deps) }, signalOptions(ctx));
        if (!outcome.ok) return failure(`could not close the tab (${outcome.error})`);
        return fenced(outcome.retained ? { released: target.resolved.tab.handle, retained: true } : { closed: target.resolved.tab.handle });
      }, ctx.abortSignal);
    },
  };
  const allowed: Record<BrowserToolName, readonly string[]> = {
    [BROWSER_TOOL.tabs]: ["select", "scope", "includeDirectChildren"],
    [BROWSER_TOOL.snapshot]: ["tabId", "interactive", "delta", "maxChars"],
    [BROWSER_TOOL.readText]: ["tabId"],
    [BROWSER_TOOL.screenshot]: ["tabId", "fullPage", "annotate", "ref", "clip", "format", "quality"],
    [BROWSER_TOOL.wait]: ["tabId", "text", "timeMs", "download"],
    [BROWSER_TOOL.navigate]: ["tabId", "url"],
    [BROWSER_TOOL.click]: ["tabId", "ref", "x", "y", "button", "clickCount", "modifiers"],
    [BROWSER_TOOL.hover]: ["tabId", "ref"],
    [BROWSER_TOOL.drag]: ["tabId", "sourceRef", "targetRef"],
    [BROWSER_TOOL.select]: ["tabId", "ref", "value"],
    [BROWSER_TOOL.scroll]: ["tabId", "ref", "direction", "pixels"],
    [BROWSER_TOOL.upload]: ["tabId", "ref"],
    [BROWSER_TOOL.type]: ["tabId", "ref", "text", "submit"],
    [BROWSER_TOOL.pressKey]: ["tabId", "ref", "key", "modifiers"],
    [BROWSER_TOOL.batch]: ["tabId", "steps", "returnDelta"],
    [BROWSER_TOOL.eval]: ["tabId", "expression", "args"],
    [BROWSER_TOOL.fetch]: ["tabId", "url", "method", "headers"],
    [BROWSER_TOOL.search]: ["query", "method"],
    [BROWSER_TOOL.execute]: ["code"],
    [BROWSER_TOOL.tabNew]: ["url"],
    [BROWSER_TOOL.tabClose]: ["tabId"],
  };
  for (const name of Object.values(BROWSER_TOOL)) {
    const execute = executors[name];
    executors[name] = (input, ctx) => safely(async () => {
      if (Object.keys(input).some((key) => !allowed[name].includes(key))) return failure("unexpected browser tool input field");
      return execute(input, ctx);
    });
  }
  return executors;
}
