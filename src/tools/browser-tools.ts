/** Browser tools reach only the calling conversation's window; sub-agents inherit it, while routines and headless lanes receive no schemas.
 * User tabs use their conversation's surface choice; main seals target identities and execution rechecks opener and origin after approval.
 * Refuse changed targets without acting, frame all page content as untrusted, and load main-owned actions on first use. */
import { createDynamicTool, type Tool, type ToolPolicyContext } from "./base.js";
import type { ToolExecutionContext, ToolExecutionResult } from "./types.js";
import { resolveSessionWindow, type SessionWindowScopeDeps } from "./session-window-scope.js";
import type { BrowserScreenshotOptions, BrowserScreenshot } from "../shared/browser-capture.js";
import {
  BROWSER_CODE_METHODS,
  BROWSER_FETCH_ALLOWED_REQUEST_HEADERS,
  BROWSER_MODIFIER_KEYS,
  BROWSER_MOUSE_BUTTONS,
  BROWSER_OUTPUT_MAX_CHARS,
  BROWSER_EVAL_MAX_EXPRESSION_CHARS,
  BROWSER_TOOL,
  browserOrigin,
  isAllowedBrowserFetchRequestHeader,
  type BrowserClickOptions,
  type BrowserModifierKey,
  type BrowserPageReadiness,
  type BrowserPageSnapshot,
  type BrowserPageText,
  type BrowserToolName,
} from "../shared/browser-tools.js";
export { browserOrigin } from "../shared/browser-tools.js";
import { validateExternalUrl } from "../shared/external-url.js";
import type { ApprovalMemory, ApprovalMemoryScope, BrowserTabOpener } from "../shared/permissions-events.js";
import type { BrowserSitePermissions } from "../permissions/browser-site-permissions.js";
import type { ToolCategory } from "../shared/permission-review-status.js";
import type {
  BrowserGuest,
  BrowserTabOpOutcome,
  BrowserTabRecord,
  BrowserTabView,
  DefaultBrowserTab,
} from "../main/browser/browser-tab-registry.js";
import type { BrowserToolExecutors } from "./browser-tools-execute.js";
import type { BrowserSessionActor, BrowserControlLease } from "../shared/browser-surface.js";
import type { BrowserObservationElement } from "../shared/agent-observation.js";
import type { BrowserPreviewImage } from "../shared/browser-workspace.js";
import type { BrowserUploadPickerRequest, BrowserUploadResult } from "../main/browser/browser-upload.js";
import { TOOL_TIMEOUT_POLICY } from "../shared/tool-timeout-policy.js";
import { t } from "../i18n/index.js";
import { issueUserOwnedBrowserScope } from "../permissions/user-owned-browser-scope.js";
import type { ApprovalRequestInput } from "../permissions/approval-gate.js";
import { BROWSER_HUMAN_VERIFICATION_GUIDANCE } from "../shared/browser-challenge.js";
import { browserCodeLimits, browserCodeMethodReference, browserWorkflowGuidance } from "./browser-code-catalog.js";

/** What the tools need of the main-side tab registry. */
interface BrowserTabsAccess<G extends BrowserGuest = BrowserGuest> {
  liveTab(handle: string): BrowserTabRecord<G> | undefined;
  liveTabInWindow(handle: string, windowId: number): BrowserTabRecord<G> | undefined;
  listTabs(windowId: number): BrowserTabView[];
  listSessionTabs(windowId: number, actor: BrowserSessionActor, includeDirectChildren: boolean): BrowserTabView[];
  tabActionAccess(windowId: number, handle: string, actor: BrowserSessionActor): { tab: BrowserTabRecord<G>; paused: boolean } | undefined;
  waitForResume(tab: BrowserTabRecord<G>, actor: BrowserSessionActor, signal?: AbortSignal): Promise<boolean>;
  acquireControl(tab: BrowserTabRecord<G>, actor: BrowserSessionActor): BrowserControlLease;
  releaseControl(tabId: string, leaseId: string): void;
  /** The tab a conversation acts on when a call names none (its pane chat's tab, else the shown one). */
  defaultBrowserTab(windowId: number, sessionId: string, ownerSessionId?: string): DefaultBrowserTab;
  /** The tab a call that names none acts on: the page the conversation last selected, else its default tab. */
  workingBrowserTab(windowId: number, sessionId: string, ownerSessionId?: string): DefaultBrowserTab;
  /** The pane a pane chat is bound to, if any. */
  conversationSurface(windowId: number, sessionId: string): { kind: "browser" | "terminal"; tabId: string } | undefined;
  emptyBrowserPaneTab(windowId: number, sessionId: string): string | undefined;
}

export type RequestBrowserTabOp = (
  windowId: number,
  op: { op: "new"; url: string; sessionId?: string; inTabId?: string; actor: BrowserSessionActor; active?: boolean } | { op: "select" | "close"; tabId: string; actor: BrowserSessionActor },
  options?: { signal?: AbortSignal },
) => Promise<BrowserTabOpOutcome>;

export interface BrowserSnapshotOptions {
  interactive?: boolean;
  delta?: boolean;
  maxChars?: number;
  conversationId?: string;
}

/** One live tab handed to a page action, with the signal that cancels it. */
export interface BrowserActionTab<G extends BrowserGuest = BrowserGuest> {
  readonly tab: BrowserTabRecord<G>;
  readonly signal: AbortSignal;
  readonly leaseId?: string;
  readonly actor?: BrowserSessionActor;
  readonly callerSignal?: AbortSignal;
  readonly authorizeSite?: (url: string, signal?: AbortSignal) => Promise<void>;
  readonly openSitePopup?: (url: string) => Promise<void>;
  readonly approval?: { readonly tabId: string; readonly origin: string; readonly documentId: number; readonly controlGeneration: number };
  /** Ask core once more, right before a page script runs, whether its grant still stands. */
  readonly confirmGrant?: () => Promise<void>;
  readonly onObservationTarget?: (element: BrowserObservationElement, downloadUrl?: string) => void;
}

/** The page actions (main/browser/browser-actions.ts), loaded on first use. */
export interface BrowserPageActions<G extends BrowserGuest = BrowserGuest> {
  /** Establish document observation before approval captures its identity. */
  prepare(target: BrowserActionTab<G>): Promise<void>;
  snapshot(target: BrowserActionTab<G>, options: BrowserSnapshotOptions): Promise<BrowserPageSnapshot>;
  readText(target: BrowserActionTab<G>): Promise<BrowserPageText>;
  screenshot(target: BrowserActionTab<G>, options?: BrowserScreenshotOptions): Promise<BrowserScreenshot>;
  /** Best-effort display thumbnail of the tab (from `png` when given); never throws. */
  capturePreview?(target: BrowserActionTab<G>, png?: string): Promise<BrowserPreviewImage | undefined>;
  /** With `download`, ends when a download of the page ends that no result has reported yet. */
  waitFor(target: BrowserActionTab<G>, options: { text?: string; timeMs?: number; download?: boolean }): Promise<{ found: boolean; waitedMs: number }>;
  click(target: BrowserActionTab<G>, ref: string, clickOptions?: readonly BrowserModifierKey[] | BrowserClickOptions): Promise<void>;
  clickAt(target: BrowserActionTab<G>, x: number, y: number, clickOptions?: readonly BrowserModifierKey[] | BrowserClickOptions): Promise<void>;
  hover(target: BrowserActionTab<G>, ref: string): Promise<void>;
  drag(target: BrowserActionTab<G>, sourceRef: string, targetRef: string): Promise<void>;
  select(target: BrowserActionTab<G>, ref: string, value: string): Promise<void>;
  scroll(target: BrowserActionTab<G>, ref: string, direction: "up" | "down" | "left" | "right", pixels: number): Promise<void>;
  upload(target: BrowserActionTab<G>, ref: string, options: {
    windowId: number; sessionId: string;
    pickFiles: (request: BrowserUploadPickerRequest) => Promise<readonly string[] | null>;
  }): Promise<BrowserUploadResult>;
  type(target: BrowserActionTab<G>, ref: string, text: string, options: { submit?: boolean }): Promise<void>;
  pressKey(target: BrowserActionTab<G>, key: string, ref?: string, modifiers?: readonly BrowserModifierKey[]): Promise<void>;
  navigate(target: BrowserActionTab<G>, url: string, approvedOrigin: string): Promise<BrowserPageReadiness>;
  /** Wait for a committed main document; subresources may still be loading. */
  settle(target: BrowserActionTab<G>): Promise<BrowserPageReadiness>;
  evalPage(target: BrowserActionTab<G>, expression: string, args: readonly unknown[] | undefined, timeoutMs: number): Promise<BrowserEvalResult>;
  fetchPage(target: BrowserActionTab<G>, options: BrowserPageFetchOptions): Promise<BrowserPageFetchResult>;
}

type BrowserInputAction = "hover" | "drag" | "select" | "scroll" | "click" | "clickAt" | "type" | "pressKey" | "evalPage" | "navigate";
/** An input action's own value, and where it left the page once that settled. */
interface BrowserActed<V> { readonly value: V; readonly page: BrowserPageReadiness & { readonly title: string } }

/** What core can ask of main's page actions. Settling, popups and the file picker belong to the action. */
export type BrowserActionPort<G extends BrowserGuest = BrowserGuest> = Omit<BrowserPageActions<G>, BrowserInputAction | "upload" | "settle"> & {
  [K in BrowserInputAction]: BrowserPageActions<G>[K] extends (target: BrowserActionTab<G>, ...args: infer A) => Promise<infer V>
    ? (target: BrowserActionTab<G>, ...args: A) => Promise<BrowserActed<V>> : never;
} & { upload(target: BrowserActionTab<G>, ref: string): Promise<BrowserActed<BrowserUploadResult>> };

export interface BrowserEvalResult {
  readonly url: string;
  readonly title: string;
  readonly value: unknown;
  readonly truncated: boolean;
}

export interface BrowserPageFetchOptions {
  readonly url: string;
  readonly method?: "GET" | "HEAD";
  readonly headers?: Readonly<Record<string, string>>;
  readonly approvedOrigin: string;
  readonly timeoutMs: number;
  readonly assertAuthorized?: () => void;
  readonly checkBeforeExchange?: (signal?: AbortSignal) => Promise<void>;
  readonly authorizeHop?: (url: URL, signal?: AbortSignal) => Promise<void>;
}

export interface BrowserPageFetchResult {
  readonly url: string;
  readonly finalUrl: string;
  readonly status: number;
  readonly statusText: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly truncated: boolean;
}

export interface BrowserToolDeps<G extends BrowserGuest = BrowserGuest> extends SessionWindowScopeDeps {
  readonly tabs: BrowserTabsAccess<G>;
  readonly requestTabOp: RequestBrowserTabOp;
  readonly loadActions: () => Promise<BrowserActionPort<G>>;
  /** False for a hosted conversation no renderer opens agent tabs for (side and pane chats); they act in their attached page. */
  readonly opensAgentTabs: (hostSessionId: string) => boolean;
  /** Non-empty when browser_execute scripts run without OS confinement on this host; the model is told so. */
  readonly isolationGuidance?: () => string;
}

/** Keys `browser_press_key` accepts (mirrors browser-actions.ts PRESSABLE_KEYS). */
export const BROWSER_PRESSABLE_KEYS = [
  "Enter", "Tab", "Escape", "Backspace", "Delete", "Space",
  "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown",
] as const;

const MAX_WAIT_MS = TOOL_TIMEOUT_POLICY.browserWaitMaxMs;
const canonicalBrowserNavigationTools = new WeakSet<object>();
const canonicalBrowserFetchTools = new WeakSet<object>();
const canonicalBrowserTools = new WeakSet<object>();
/** Per-action tools are the browser action API: never registered for the model, reached only from their execute tool. */
const browserActionTools = new WeakSet<object>();
const browserActionsByExecuteTool = new WeakMap<object, ReadonlyMap<string, Tool>>();
const browserTabResolvers = new WeakMap<object, (raw: unknown, sessionId: string | undefined) => ResolvedBrowserTab<BrowserGuest> | undefined>();


export function userOwnedBrowserScopeOf(tool: Tool, memory: import("../shared/permissions-events.js").ApprovalMemory | undefined): Extract<ApprovalMemoryScope, { kind: "browser-origin" }> | undefined {
  return canonicalBrowserTools.has(tool) && memory?.kind === "key" && memory.scope.kind === "browser-origin" && memory.scope.tabOpener === "user"
    ? memory.scope : undefined;
}

export function isCanonicalBrowserTool(tool: unknown): boolean {
  return typeof tool === "object" && tool !== null && canonicalBrowserTools.has(tool);
}

export function browserApprovalCardFacts(tool: Tool, memory: import("../shared/permissions-events.js").ApprovalMemory | undefined): Pick<ApprovalRequestInput, "allowedChoices" | "durableApprovalRecordAllowed"> {
  return canonicalBrowserTools.has(tool) && memory?.kind === "key" && (memory.scope.kind === "browser-origin" || memory.scope.kind === "browser-agent-tabs")
    ? { allowedChoices: ["allow-once", "deny-once"], durableApprovalRecordAllowed: false }
    : {};
}

export function agentBrowserScopeOf(tool: Tool, memory: import("../shared/permissions-events.js").ApprovalMemory | undefined): true | undefined {
  return canonicalBrowserTools.has(tool) && tool.name !== BROWSER_TOOL.upload && memory?.kind === "key" && (memory.scope.kind === "browser-agent-tabs" || memory.scope.kind === "browser-origin" && memory.scope.tabOpener === "agent") ? true : undefined;
}

/** A per-action tool of the browser action API, which only browser_execute's dispatcher hands to the invocation pipeline. */
export function isBrowserActionTool(tool: unknown): tool is Tool {
  return typeof tool === "object" && tool !== null && browserActionTools.has(tool);
}

/** The action `name` of the browser action API behind this canonical browser_execute tool, or undefined. */
export function browserActionToolOf(executeTool: Tool, name: string): Tool | undefined {
  return browserActionsByExecuteTool.get(executeTool)?.get(name);
}

export function isCanonicalBrowserNavigationTool(tool: unknown): boolean {
  return typeof tool === "object" && tool !== null && canonicalBrowserNavigationTools.has(tool);
}

export function isCanonicalBrowserFetchTool(tool: unknown): boolean {
  return typeof tool === "object" && tool !== null && canonicalBrowserFetchTools.has(tool);
}

export function browserExactOriginAdmissionDenial(
  tool: Tool,
  input: BrowserToolInput,
  approvalMemory: ApprovalMemory | undefined,
  sessionId: string | undefined,
  browserSites: Pick<BrowserSitePermissions, "hasExactOriginGrant"> | undefined,
): { code: string; reason: string } | undefined {
  if (!canonicalBrowserTools.has(tool)) return undefined;
  if (tool.name !== BROWSER_TOOL.eval && tool.name !== BROWSER_TOOL.fetch) return undefined;
  if (tool.name === BROWSER_TOOL.fetch && input.method !== undefined) {
    if (typeof input.method !== "string" || !/^(?:GET|HEAD)$/i.test(input.method.trim())) {
      return {
        code: "browser-fetch-method-not-allowed",
        reason: "browser.fetch() only supports read-only GET and HEAD requests; mutating methods are not allowed.",
      };
    }
  }
  if (tool.name === BROWSER_TOOL.fetch && input.headers !== undefined) {
    if (input.headers === null || typeof input.headers !== "object" || Array.isArray(input.headers)) {
      return {
        code: "browser-fetch-header-not-allowed",
        reason: "browser.fetch() headers must be a plain object mapping safe read-only request header names to strings.",
      };
    }
    for (const [headerName, headerValue] of Object.entries(input.headers as Record<string, unknown>)) {
      if (typeof headerValue !== "string" || !isAllowedBrowserFetchRequestHeader(headerName)) {
        return {
          code: "browser-fetch-header-not-allowed",
          reason: `header ${headerName} is not allowed on read-only browser.fetch(); allowed headers: ${BROWSER_FETCH_ALLOWED_REQUEST_HEADERS.join(", ")}.`,
        };
      }
    }
  }
  const resolved = browserTabResolvers.get(tool)?.(input, sessionId);
  if (resolved) {
    if (resolved.tab.targetKind === "popup" || resolved.tab.openerTabId !== null) {
      return {
        code: "browser-popup-disallowed",
        reason: `${tool.name} is not allowed in popup tabs with an opener.`,
      };
    }
    if (resolved.origin === null) {
      return {
        code: "browser-origin-required",
        reason: `${tool.name} requires a tab on an http:// or https:// origin.`,
      };
    }
    if (tool.name === BROWSER_TOOL.fetch && typeof input.url === "string") {
      const checked = validateExternalUrl(input.url);
      if (!checked.ok || browserOrigin(checked.url) !== resolved.origin) {
        return {
          code: "browser-fetch-cross-origin",
          reason: `browser.fetch() URL must match the tab's exact origin (${resolved.origin}).`,
        };
      }
    }
  }
  const memoryScope = approvalMemory?.kind === "key" ? approvalMemory.scope : undefined;
  const memoryOrigin = memoryScope?.kind === "browser-origin" ? memoryScope : undefined;
  const isAgentOpened = memoryOrigin ? memoryOrigin.tabOpener === "agent" : resolved?.opener === "agent";
  if (isAgentOpened) {
    const origin = resolved?.origin ?? memoryOrigin?.origin ?? null;
    if (!origin || !sessionId || !browserSites?.hasExactOriginGrant(sessionId, origin)) {
      return {
        code: "browser-exact-origin-grant-required",
        reason: `${tool.name} requires an exact-origin this-site grant; any-site grants do not cover it.`,
      };
    }
  }
  return undefined;
}

/** A tab handle from browser_tabs (minted by the main-side registry). */
export const BROWSER_TAB_ID_PATTERN = /^tab-\d+$/;

export type BrowserToolInput = Record<string, unknown>;

function asInput(raw: unknown): BrowserToolInput {
  return raw !== null && typeof raw === "object" && !Array.isArray(raw) ? raw as BrowserToolInput : {};
}

export interface ResolvedBrowserTab<G extends BrowserGuest> {
  readonly tab: BrowserTabRecord<G>;
  readonly origin: string | null;
  readonly opener: BrowserTabOpener;
  readonly paused: boolean;
}

/** Scope resolution shared by the policy hooks and the execute bodies. */
export interface BrowserToolPolicy<G extends BrowserGuest> {
  windowOf(sessionId: string | undefined): { windowId: number; hostSessionId: string } | null;
  /** The tab an input names (or the window's shown tab), within the session's window. */
  resolveTab(input: BrowserToolInput, sessionId: string | undefined): ResolvedBrowserTab<G> | undefined;
  /** Where browser_tab_new opens a page: a new tab, the empty page a pane chat is bound to (`inTabId`), or nowhere (why). */
  tabNewTarget(scope: { windowId: number; hostSessionId: string }, sessionId: string | undefined): { ok: true; inTabId?: string } | { ok: false; reason: string };
}

/** The model-facing browser tools: browser_search and browser_execute. */
export function createBrowserTools<G extends BrowserGuest>(deps: BrowserToolDeps<G>): Tool[] {
  return createBrowserToolSurface(deps).modelTools;
}

/**
 * The model tools plus the browser action API behind browser_execute. Each action keeps the classification, approval
 * scope and guards it had as a direct tool; browser_execute's inner calls run it through the standalone permission
 * pipeline by binding, never by registry name, so a model that names an action gets an unknown tool.
 */
export function createBrowserToolSurface<G extends BrowserGuest>(deps: BrowserToolDeps<G>): {
  readonly modelTools: Tool[];
  readonly actionTools: ReadonlyMap<BrowserToolName, Tool>;
} {
  const tabAccess = (windowId: number, handle: string, sessionId: string) =>
    deps.tabs.tabActionAccess(windowId, handle, { sessionId, directParentSessionId: deps.liveOriginSessionId(sessionId) });
  const policy: BrowserToolPolicy<G> = {
    windowOf: (sessionId) => resolveSessionWindow(sessionId, deps),
    resolveTab: (input, sessionId) => {
      const scope = resolveSessionWindow(sessionId, deps);
      if (!scope) return undefined;
      if (input.tabId !== undefined && (typeof input.tabId !== "string" || !BROWSER_TAB_ID_PATTERN.test(input.tabId))) return undefined;
      const fallback = input.tabId === undefined ? deps.tabs.workingBrowserTab(scope.windowId, scope.hostSessionId, sessionId) : undefined;
      const handle = (input.tabId as string | undefined) ?? (fallback?.ok ? fallback.handle : undefined);
      if (handle === undefined || !sessionId) return undefined;
      const access = tabAccess(scope.windowId, handle, sessionId);
      if (!access?.tab.guest) return undefined;
      return { ...access, origin: browserOrigin(access.tab.guest.getURL()), opener: access.tab.opener };
    },
    // Only a main chat view opens new tabs. A side or pane chat acts in its attached page, or loads one into its empty pane.
    tabNewTarget: (scope, sessionId) => {
      if (deps.opensAgentTabs(scope.hostSessionId)) return { ok: true };
      // Whether the pane holds a page (else its empty slot takes the agent's page) is the pane's own binding; the page the
      // refusal points to is the one a tabless browser_navigate acts on: the caller's working tab.
      const attached = deps.tabs.defaultBrowserTab(scope.windowId, scope.hostSessionId);
      if (attached.ok) {
        // A delegated child with no page of its own and no selection has no working tab; the pane's page is still one it
        // may act on by naming it.
        const working = sessionId === undefined ? undefined : deps.tabs.workingBrowserTab(scope.windowId, scope.hostSessionId, sessionId);
        const target = working?.ok ? { handle: working.handle, how: "omit tabId" } : { handle: attached.handle, how: `pass tabId ${attached.handle}` };
        const access = sessionId === undefined ? undefined : tabAccess(scope.windowId, target.handle, sessionId);
        if (!access) return { ok: false, reason: "this chat cannot open browser tabs. It cannot access its attached page." };
        if (access.paused) return { ok: false, reason: "this chat cannot open browser tabs. Ask the user to resume browser control before navigating." };
        return { ok: false, reason: `this chat cannot open browser tabs; it works in ${target.handle}. Load a URL there with browser.navigate() and ${target.how}.` };
      }
      const inTabId = deps.tabs.emptyBrowserPaneTab(scope.windowId, scope.hostSessionId);
      if (inTabId !== undefined) return { ok: true, inTabId };
      return { ok: false, reason: `this chat cannot open browser tabs: ${attached.error}` };
    },
  };

  const observedTab = async (raw: unknown, ctx?: ToolPolicyContext): Promise<ResolvedBrowserTab<G> | undefined> => {
    const resolved = policy.resolveTab(asInput(raw), ctx?.sessionId);
    if (!resolved) return undefined;
    const guest = resolved.tab.guest;
    const actions = await deps.loadActions();
    await actions.prepare({ tab: resolved.tab, signal: new AbortController().signal });
    // Pin an omitted tab before awaiting; selecting another tab cannot retarget approval.
    const current = policy.resolveTab({ tabId: resolved.tab.handle }, ctx?.sessionId);
    if (!current || current.tab.guest !== guest || current.origin !== resolved.origin || current.opener !== resolved.opener) {
      throw new Error("Browser target changed while preparing approval");
    }
    return current;
  };
  const pageScope = async (raw: unknown, ctx?: ToolPolicyContext): Promise<ApprovalMemoryScope | undefined> => {
    const resolved = await observedTab(raw, ctx);
    return resolved?.origin ? {
      kind: "browser-origin",
      origin: resolved.origin,
      tabOpener: resolved.opener,
      tabId: resolved.tab.handle,
      documentId: resolved.tab.documentId,
      controlGeneration: resolved.tab.controlGeneration,
    } : undefined;
  };
  const onAgentTab = (raw: unknown, ctx?: ToolPolicyContext): boolean => {
    const scope = ctx?.approvalMemoryScope;
    if (scope?.kind === "browser-origin") return scope.tabOpener === "agent";
    if (scope?.kind === "browser-agent-tabs") return true;
    return policy.resolveTab(asInput(raw), ctx?.sessionId)?.opener === "agent";
  };
  const readOnAgentTab = (raw: unknown, ctx?: ToolPolicyContext): ToolCategory =>
    onAgentTab(raw, ctx) ? "read" : "network";
  /** A URL the tools will refuse (not http/https) opens nothing, so asking the user about it would only ask them to approve a refusal: it runs as a read and execute refuses it. */
  const urlCategory = (raw: unknown): ToolCategory => {
    const input = asInput(raw);
    if (typeof input.url !== "string") return "read";
    const checked = validateExternalUrl(input.url);
    return checked.ok && browserOrigin(checked.url) !== null ? "network" : "read";
  };
  /** The origin of the URL a call opens, in a tab of `opener`. */
  const urlScope = (
    raw: unknown,
    opener: BrowserTabOpener | undefined,
    tab?: BrowserTabRecord<G>,
  ): ApprovalMemoryScope | undefined => {
    const input = asInput(raw);
    const origin = typeof input.url === "string" ? browserOrigin(input.url) : null;
    return origin && opener ? {
      kind: "browser-origin",
      origin,
      tabOpener: opener,
      ...(tab ? { tabId: tab.handle, documentId: tab.documentId, controlGeneration: tab.controlGeneration } : {}),
    } : undefined;
  };

  // The execute bodies load on the first browser call, outside the initial bundle.
  let executors: Promise<BrowserToolExecutors> | undefined;
  const execute = (name: BrowserToolName) => async (raw: unknown, ctx: ToolExecutionContext): Promise<ToolExecutionResult> => {
    executors ??= import("./browser-tools-execute.js").then((module) => module.createBrowserToolExecutors(deps, policy));
    return (await executors)[name](asInput(raw), ctx);
  };

  const tabIdProperty = { type: "string", description: t("be_browserTools.tabIdDescription") };
  const refProperty = { ref: { type: "string", description: t("be_browserTools.refDescription") } };
  const modifiersProperty = {
    type: "array",
    items: { type: "string", enum: [...BROWSER_MODIFIER_KEYS] },
    maxItems: 4,
    uniqueItems: true,
    description: t("be_browserTools.modifiersDescription"),
  };
  const common = { source: "builtin" as const, arbitraryEgress: true } as const;
  const pageGuidance = (): string[] => [BROWSER_HUMAN_VERIFICATION_GUIDANCE, browserWorkflowGuidance()];
  const shownInSession = (sessionId: string): boolean => {
    const scope = resolveSessionWindow(sessionId, deps);
    return scope !== null && (deps.tabs.listTabs(scope.windowId).length > 0
      || deps.tabs.conversationSurface(scope.windowId, scope.hostSessionId)?.kind === "browser");
  };
  const pageAction = {
    category: "write" as const,
    approvalMemoryScope: pageScope,
  };
  const object = (properties: Record<string, unknown>, required?: string[]) => ({
    type: "object",
    properties,
    ...(required ? { required } : {}),
    additionalProperties: false,
  });

  const tools = [
    createDynamicTool({
      ...common,
      name: BROWSER_TOOL.tabs,
      description: t("be_browserTools.tabsDescription"),
      category: "read",
      isReadOnly: () => true,
      approvalMemoryScope: (raw, ctx) => {
        const input = asInput(raw);
        if (typeof input.select !== "string") return undefined;
        const resolved = policy.resolveTab({ tabId: input.select }, ctx?.sessionId);
        if (!resolved) return undefined;
        return {
          kind: "browser-origin", origin: resolved.origin ?? resolved.tab.guest!.getURL(), tabOpener: resolved.opener,
          tabId: resolved.tab.handle, documentId: resolved.tab.documentId, controlGeneration: resolved.tab.controlGeneration,
        };
      },
      jsonSchema: object({ select: { type: "string", description: t("be_browserTools.tabsSelectDescription") }, scope: { type: "string", enum: ["window", "conversation"] }, includeDirectChildren: { type: "boolean" } }),
      execute: execute(BROWSER_TOOL.tabs),
    }),
    createDynamicTool({
      ...common,
      name: BROWSER_TOOL.snapshot,
      description: t("be_browserTools.snapshotDescription"),
      category: "network",
      categoryForInput: readOnAgentTab,
      isReadOnly: (raw) => readOnAgentTab(raw) === "read",
      approvalMemoryScope: pageScope,
      jsonSchema: object({
        tabId: tabIdProperty,
        interactive: { type: "boolean", description: t("be_browserTools.snapshotInteractiveDescription") },
        delta: { type: "boolean", description: t("be_browserTools.snapshotDeltaDescription") },
        maxChars: { type: "integer", minimum: 500, maximum: BROWSER_OUTPUT_MAX_CHARS, description: t("be_browserTools.snapshotMaxCharsDescription") },
      }),
      execute: execute(BROWSER_TOOL.snapshot),
    }),
    createDynamicTool({
      ...common,
      name: BROWSER_TOOL.readText,
      description: t("be_browserTools.readTextDescription"),
      category: "network",
      categoryForInput: readOnAgentTab,
      isReadOnly: (raw) => readOnAgentTab(raw) === "read",
      approvalMemoryScope: pageScope,
      jsonSchema: object({ tabId: tabIdProperty }),
      execute: execute(BROWSER_TOOL.readText),
    }),
    createDynamicTool({
      ...common,
      name: BROWSER_TOOL.screenshot,
      description: t("be_browserTools.screenshotDescription"),
      category: "network",
      categoryForInput: readOnAgentTab,
      isReadOnly: (raw) => readOnAgentTab(raw) === "read",
      approvalMemoryScope: pageScope,
      jsonSchema: object({
        tabId: tabIdProperty,
        fullPage: { type: "boolean", description: t("be_browserTools.fullPageDescription") },
        annotate: { type: "boolean", description: t("be_browserTools.screenshotAnnotateDescription") },
        ref: { ...refProperty.ref, pattern: "^(?:f\\d+)?e\\d+$", maxLength: 100 },
        clip: { type: "object", additionalProperties: false, required: ["x", "y", "width", "height"], properties: {
          x: { type: "number", minimum: 0 }, y: { type: "number", minimum: 0 },
          width: { type: "number", exclusiveMinimum: 0 }, height: { type: "number", exclusiveMinimum: 0 },
        } },
        format: { type: "string", enum: ["jpeg", "png"] },
        quality: { type: "integer", minimum: 50, maximum: 95 },
      }),
      execute: execute(BROWSER_TOOL.screenshot),
    }),
    createDynamicTool({
      ...common,
      name: BROWSER_TOOL.wait,
      approvalMemoryScope: pageScope,
      description: t("be_browserTools.waitDescription"),
      category: "read",
      isReadOnly: () => true,
      resolveHostCeilingMs: () => MAX_WAIT_MS + 15_000,
      jsonSchema: object({
        tabId: tabIdProperty,
        text: { type: "string", description: t("be_browserTools.waitTextDescription") },
        timeMs: { type: "integer", minimum: 1, maximum: MAX_WAIT_MS, description: t("be_browserTools.waitTimeDescription") },
        download: { type: "boolean", description: t("be_browserTools.waitDownloadDescription") },
      }),
      execute: execute(BROWSER_TOOL.wait),
    }),
    createDynamicTool({
      ...common,
      name: BROWSER_TOOL.navigate,
      description: t("be_browserTools.navigateDescription"),
      category: "network",
      categoryForInput: urlCategory,
      approvalMemoryScope: async (raw, ctx) => {
        const resolved = await observedTab(raw, ctx);
        if (resolved) return urlScope(raw, resolved.opener, resolved.tab);
        const input = asInput(raw);
        const scope = policy.windowOf(ctx?.sessionId);
        if (input.tabId === undefined && scope && !deps.tabs.workingBrowserTab(scope.windowId, scope.hostSessionId, ctx?.sessionId).ok) {
          const opening = policy.tabNewTarget(scope, ctx?.sessionId);
          if (opening.ok && (deps.tabs.conversationSurface(scope.windowId, scope.hostSessionId) === undefined || opening.inTabId !== undefined)) return urlScope(raw, "agent");
        }
        return undefined;
      },
      jsonSchema: object({ tabId: tabIdProperty, url: { type: "string", description: t("be_browserTools.urlDescription") } }, ["url"]),
      execute: execute(BROWSER_TOOL.navigate),
    }),
    createDynamicTool({
      ...common,
      ...pageAction,
      name: BROWSER_TOOL.click,
      description: t("be_browserTools.clickDescription"),
      jsonSchema: object({
        tabId: tabIdProperty,
        ...refProperty,
        x: { type: "number", minimum: 0, description: t("be_browserTools.clickXDescription") },
        y: { type: "number", minimum: 0, description: t("be_browserTools.clickYDescription") },
        button: { type: "string", enum: [...BROWSER_MOUSE_BUTTONS], description: t("be_browserTools.clickButtonDescription") },
        clickCount: { type: "integer", enum: [1, 2], description: t("be_browserTools.clickCountDescription") },
        modifiers: modifiersProperty,
      }),
      execute: execute(BROWSER_TOOL.click),
    }),
    ...([
      [BROWSER_TOOL.hover, "be_browserTools.hoverDescription", { ...refProperty }, ["ref"]],
      [BROWSER_TOOL.drag, "be_browserTools.dragDescription", { sourceRef: refProperty.ref, targetRef: refProperty.ref }, ["sourceRef", "targetRef"]],
      [BROWSER_TOOL.select, "be_browserTools.selectDescription", { ...refProperty, value: { type: "string", maxLength: 1000 } }, ["ref", "value"]],
      [BROWSER_TOOL.scroll, "be_browserTools.scrollDescription", { ...refProperty, direction: { type: "string", enum: ["up", "down", "left", "right"] }, pixels: { type: "integer", minimum: 1, maximum: 2000 } }, ["ref", "direction", "pixels"]],
      [BROWSER_TOOL.upload, "be_browserTools.uploadDescription", { ...refProperty }, ["ref"]],
    ] as const).map(([name, description, properties, required]) => createDynamicTool({
      ...common,
      ...pageAction,
      name,
      description: t(description),
      jsonSchema: object({ tabId: tabIdProperty, ...properties }, [...required]),
      execute: execute(name),
    })),
    createDynamicTool({
      ...common,
      ...pageAction,
      name: BROWSER_TOOL.type,
      description: t("be_browserTools.typeDescription"),
      jsonSchema: object({
        tabId: tabIdProperty,
        ...refProperty,
        text: { type: "string", description: t("be_browserTools.typeTextDescription") },
        submit: { type: "boolean", description: t("be_browserTools.typeSubmitDescription") },
      }, ["ref", "text"]),
      execute: execute(BROWSER_TOOL.type),
    }),
    createDynamicTool({
      ...common,
      ...pageAction,
      name: BROWSER_TOOL.pressKey,
      description: t("be_browserTools.pressKeyDescription"),
      jsonSchema: object({
        tabId: tabIdProperty,
        ref: { type: "string", description: t("be_browserTools.pressKeyRefDescription") },
        key: {
          type: "string",
          enum: [...BROWSER_PRESSABLE_KEYS],
          description: t("be_browserTools.keyDescription", { keys: BROWSER_PRESSABLE_KEYS.join(", ") }),
        },
        modifiers: modifiersProperty,
      }, ["key"]),
      execute: execute(BROWSER_TOOL.pressKey),
    }),
    createDynamicTool({
      ...common,
      ...pageAction,
      name: BROWSER_TOOL.eval,
      description: t("be_browserTools.evalDescription"),
      resolveHostCeilingMs: () => TOOL_TIMEOUT_POLICY.browserEvalMs + 15_000,
      jsonSchema: object({
        tabId: tabIdProperty,
        expression: { type: "string", minLength: 1, maxLength: BROWSER_EVAL_MAX_EXPRESSION_CHARS, description: t("be_browserTools.evalExpressionDescription") },
        args: { type: "array", maxItems: 16, description: t("be_browserTools.evalArgsDescription") },
      }, ["expression"]),
      execute: execute(BROWSER_TOOL.eval),
    }),
    createDynamicTool({
      ...common,
      name: BROWSER_TOOL.fetch,
      description: t("be_browserTools.fetchDescription"),
      category: "network",
      isReadOnly: () => true,
      approvalMemoryScope: pageScope,
      resolveHostCeilingMs: () => TOOL_TIMEOUT_POLICY.browserFetchMs + 15_000,
      jsonSchema: object({
        tabId: tabIdProperty,
        url: { type: "string", minLength: 1, description: t("be_browserTools.fetchUrlDescription") },
        method: { type: "string", enum: ["GET", "HEAD"], description: t("be_browserTools.fetchMethodDescription") },
        headers: {
          type: "object",
          additionalProperties: { type: "string" },
          description: t("be_browserTools.fetchHeadersDescription"),
        },
      }, ["url"]),
      execute: execute(BROWSER_TOOL.fetch),
    }),
    createDynamicTool({
      ...common,
      name: BROWSER_TOOL.search,
      guidance: pageGuidance,
      onDemand: { when: t("be_browserTools.searchWhen"), searchWords: "browser code method reference 브라우저 코드 방법", shownInSession },
      description: t("be_browserTools.searchDescription"),
      category: "read",
      isReadOnly: () => true,
      jsonSchema: object({
        query: { type: "string", maxLength: 500, description: t("be_browserTools.searchQueryDescription") },
        method: { type: "string", maxLength: 100, description: t("be_browserTools.searchMethodDescription") },
      }),
      execute: execute(BROWSER_TOOL.search),
    }),
    createDynamicTool({
      ...common,
      name: BROWSER_TOOL.execute,
      guidance: () => [...pageGuidance(), ...[deps.isolationGuidance?.() ?? ""].filter(Boolean)],
      onDemand: {
        when: t("be_browserTools.executeWhen"),
        searchWords: "browser open page website tab click type fill form screenshot scroll 브라우저 사이트 웹페이지 열기 클릭 입력 화면 캡처",
        shownInSession,
      },
      description: `${t("be_browserTools.executeDescription", browserCodeLimits())}\n${browserCodeMethodReference()}`,
      category: "read",
      isReadOnly: () => true,
      // Derived from the script time cap, never set on its own: it follows the owner's cap (120 s gives 510 s).
      resolveHostCeilingMs: () => TOOL_TIMEOUT_POLICY.browserCodeMaxMs * 4 + 30_000,
      jsonSchema: object({
        code: { type: "string", minLength: 1, maxLength: 32_768, description: t("be_browserTools.executeCodeDescription") },
      }, ["code"]),
      execute: execute(BROWSER_TOOL.execute),
    }),
    createDynamicTool({
      ...common,
      name: BROWSER_TOOL.tabNew,
      description: t("be_browserTools.tabNewDescription"),
      category: "network",
      // Classified by its URL alone, like every other call. Whether this chat can open a tab is decided at execution, where the
      // pane may have changed since the card; a category taken from that state would let a later network open run as a read.
      categoryForInput: urlCategory,
      approvalMemoryScope: (raw) => urlScope(raw, "agent"),
      jsonSchema: object({ url: { type: "string", description: t("be_browserTools.urlDescription") } }, ["url"]),
      execute: execute(BROWSER_TOOL.tabNew),
    }),
    createDynamicTool({
      ...common,
      name: BROWSER_TOOL.tabClose,
      description: t("be_browserTools.tabCloseDescription"),
      category: "write",
      approvalMemoryScope: (raw, ctx) => {
        const resolved = policy.resolveTab(asInput(raw), ctx?.sessionId);
        if (!resolved) return undefined;
        const identity = { tabId: resolved.tab.handle, documentId: resolved.tab.documentId, controlGeneration: resolved.tab.controlGeneration };
        return resolved.opener === "agent"
          ? { kind: "browser-agent-tabs", ...identity }
          : resolved.origin === null ? undefined
            : { kind: "browser-origin", origin: resolved.origin, tabOpener: resolved.opener, ...identity };
      },
      jsonSchema: object({ tabId: tabIdProperty }, ["tabId"]),
      execute: execute(BROWSER_TOOL.tabClose),
    }),
  ].map((tool) => {
    canonicalBrowserTools.add(tool);
    const resolveScope = tool.approvalMemoryScope;
    if (resolveScope) tool.approvalMemoryScope = async (raw, ctx) => {
      const scope = await resolveScope(raw, ctx);
      if (scope?.kind !== "browser-origin" || scope.tabOpener !== "user") return scope;
      const observed = policy.resolveTab({ tabId: scope.tabId }, ctx?.sessionId);
      const guest = observed?.tab.guest;
      const origin = observed?.origin;
      const opaqueUrl = origin === null ? guest?.getURL() : undefined;
      return issueUserOwnedBrowserScope(scope, () => {
        const current = policy.resolveTab({ tabId: scope.tabId }, ctx?.sessionId);
        return current !== undefined && current.tab.guest === guest && current.origin === origin &&
          (opaqueUrl === undefined || current.tab.guest?.getURL() === opaqueUrl) &&
          current.opener === "user" && current.tab.documentId === scope.documentId &&
          current.tab.controlGeneration === scope.controlGeneration;
      });
    };
    if (tool.name === BROWSER_TOOL.navigate || tool.name === BROWSER_TOOL.tabNew) canonicalBrowserNavigationTools.add(tool);
    if (tool.name === BROWSER_TOOL.fetch) canonicalBrowserFetchTools.add(tool);
    browserTabResolvers.set(tool, (raw, sessionId) => policy.resolveTab(asInput(raw), sessionId));
    return tool;
  });
  const modelToolNames: ReadonlySet<string> = new Set([BROWSER_TOOL.search, BROWSER_TOOL.execute]);
  const modelTools = tools.filter((tool) => modelToolNames.has(tool.name));
  const actionTools = new Map(tools.filter((tool) => !modelToolNames.has(tool.name)).map((tool) => [tool.name as BrowserToolName, tool]));
  const methods: ReadonlySet<string> = new Set(Object.values(BROWSER_CODE_METHODS));
  for (const [name, tool] of actionTools) {
    if (!methods.has(name)) throw new Error(`Browser action ${name} has no browser_execute method`);
    browserActionTools.add(tool);
  }
  const executeTool = modelTools.find((tool) => tool.name === BROWSER_TOOL.execute);
  if (!executeTool) throw new Error("browser_execute is missing from the browser tools");
  browserActionsByExecuteTool.set(executeTool, actionTools);
  return { modelTools, actionTools };
}
