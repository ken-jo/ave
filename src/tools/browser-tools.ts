/** Browser tools reach only the calling conversation's window; sub-agents inherit it, while routines and headless lanes receive no schemas.
 * User tabs use their conversation's surface choice; main seals target identities and execution rechecks opener and origin after approval.
 * Refuse changed targets without acting, frame all page content as untrusted, and load main-owned actions on first use. */
import { createDynamicTool, type Tool, type ToolPolicyContext } from "./base.js";
import type { ToolExecutionContext, ToolExecutionResult } from "./types.js";
import { resolveSessionWindow, type SessionWindowScopeDeps } from "./session-window-scope.js";
import type { BrowserScreenshotOptions, BrowserScreenshot } from "../shared/browser-capture.js";
import { BROWSER_TOOL, BROWSER_OUTPUT_MAX_CHARS, browserOrigin, type BrowserToolName, type BrowserPageReadiness, type BrowserPageSnapshot, type BrowserPageText } from "../shared/browser-tools.js";
export { browserOrigin } from "../shared/browser-tools.js";
import { validateExternalUrl } from "../shared/external-url.js";
import type { ApprovalMemoryScope, BrowserTabOpener } from "../shared/permissions-events.js";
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
import { t } from "../i18n/index.js";
import { issueUserOwnedBrowserScope } from "../permissions/user-owned-browser-scope.js";
import type { ToolResult } from "./executor-contract.js";
import { stageToolResultCommit } from "./tool-result-commit.js";
import type { ApprovalRequestInput } from "../permissions/approval-gate.js";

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
  requestTabOp(
    windowId: number,
    op: { op: "new"; url: string; sessionId?: string; inTabId?: string; actor: BrowserSessionActor; active?: boolean } | { op: "select" | "close"; tabId: string; actor: BrowserSessionActor },
    options?: { signal?: AbortSignal },
  ): Promise<BrowserTabOpOutcome>;
}

export interface BrowserSnapshotOptions {
  interactive?: boolean;
  delta?: boolean;
  complete?: boolean;
  maxChars?: number;
  conversationId?: string;
}

/** One live tab handed to a page action, with the signal that cancels it. */
export interface BrowserActionTab<G extends BrowserGuest = BrowserGuest> {
  readonly tab: BrowserTabRecord<G>;
  readonly signal: AbortSignal;
  readonly leaseId?: string;
  readonly callerSignal?: AbortSignal;
  readonly authorizeSite?: (url: string, signal?: AbortSignal) => Promise<void>;
  readonly openSitePopup?: (url: string) => Promise<void>;
  readonly approval?: { readonly tabId: string; readonly origin: string; readonly documentId: number; readonly controlGeneration: number };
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
  click(target: BrowserActionTab<G>, ref: string): Promise<void>;
  hover(target: BrowserActionTab<G>, ref: string): Promise<void>;
  drag(target: BrowserActionTab<G>, sourceRef: string, targetRef: string): Promise<void>;
  select(target: BrowserActionTab<G>, ref: string, value: string): Promise<void>;
  scroll(target: BrowserActionTab<G>, ref: string, direction: "up" | "down" | "left" | "right", pixels: number): Promise<void>;
  upload(target: BrowserActionTab<G>, ref: string, options: {
    windowId: number; sessionId: string;
    pickFiles: (request: BrowserUploadPickerRequest) => Promise<readonly string[] | null>;
  }): Promise<BrowserUploadResult>;
  type(target: BrowserActionTab<G>, ref: string, text: string, options: { submit?: boolean }): Promise<void>;
  pressKey(target: BrowserActionTab<G>, key: string, ref?: string): Promise<void>;
  navigate(target: BrowserActionTab<G>, url: string, approvedOrigin: string): Promise<BrowserPageReadiness>;
  /** Wait for a committed main document; subresources may still be loading. */
  settle(target: BrowserActionTab<G>): Promise<BrowserPageReadiness>;
}

export interface BrowserToolDeps<G extends BrowserGuest = BrowserGuest> extends SessionWindowScopeDeps {
  readonly tabs: BrowserTabsAccess<G>;
  readonly pickUploadFiles: (request: BrowserUploadPickerRequest) => Promise<readonly string[] | null>;
  readonly loadActions: () => Promise<BrowserPageActions<G>>;
  /** False for a hosted conversation no renderer opens agent tabs for (side and pane chats); they act in their attached page. */
  readonly opensAgentTabs: (hostSessionId: string) => boolean;
}

/** Keys `browser_press_key` accepts (mirrors browser-actions.ts PRESSABLE_KEYS). */
export const BROWSER_PRESSABLE_KEYS = [
  "Enter", "Tab", "Escape", "Backspace", "Delete", "Space",
  "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown",
] as const;

const MAX_WAIT_MS = 30_000;
const canonicalBrowserNavigationTools = new WeakSet<object>();
const canonicalBrowserTools = new WeakSet<object>();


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

export function isCanonicalBrowserNavigationTool(tool: unknown): boolean {
  return typeof tool === "object" && tool !== null && canonicalBrowserNavigationTools.has(tool);
}

/** A tab handle from browser_tabs (minted by the main-side registry). */
export const BROWSER_TAB_ID_PATTERN = /^tab-\d+$/;

const opaqueNoticeTargets = new WeakMap<object, { sessionId: string; tab: BrowserTabRecord<BrowserGuest>; generation: number }>();
const handbackTabByTool = new WeakMap<Tool, (tabId: string, sessionId: string) => BrowserTabRecord<BrowserGuest> | undefined>();
const HANDBACK_NOTE = "The user returned control of this tab. The page may have changed. Take a fresh browser_snapshot before interacting. Keep the current values unless the user asks you to change them.";

export function browserHandbackNoticeFor(
  tool: Tool,
  scope: ApprovalMemoryScope | undefined,
  sessionId: string | undefined,
  input: object,
): ((result: ToolResult) => ToolResult) | undefined {
  if (!sessionId) return;
  const target = scope === undefined ? opaqueNoticeTargets.get(input) : undefined;
  opaqueNoticeTargets.delete(input);
  const tabScope = scope?.kind === "browser-origin" || scope?.kind === "browser-agent-tabs" ? scope : undefined;
  const tab = tabScope?.tabId !== undefined
    ? handbackTabByTool.get(tool)?.(tabScope.tabId, sessionId)
    : target?.sessionId === sessionId && handbackTabByTool.get(tool)?.(target.tab.handle, sessionId) === target.tab ? target.tab : undefined;
  if (!tab || tab.controlGeneration !== (tabScope?.controlGeneration ?? target?.generation)) return;
  return handbackNoticeForTab(tab, sessionId);
}

export function handbackNoticeForTab<T extends object>(tab: BrowserTabRecord<BrowserGuest>, sessionId: string): ((result: T) => T) | undefined {
  if (!tab.handback?.pendingNotices.has(sessionId)) return;
  const { generation, pendingNotices } = tab.handback;
  return (result) => {
    stageToolResultCommit(result, () => {
      if (tab.handback?.generation !== generation) return;
      const pending = pendingNotices.get(sessionId) ?? [];
      const notices = pending.filter((entry) => entry <= generation);
      if (!notices.length) return;
      const notice = `\n\n[Host browser control for ${tab.handle}]\n${HANDBACK_NOTE}`;
      return {
        suffix: notice.repeat(notices.length),
        acknowledge: () => {
          const remaining = pending.filter((entry) => entry > generation);
          if (remaining.length) pendingNotices.set(sessionId, remaining);
          else pendingNotices.delete(sessionId);
        },
      };
    });
    return result;
  };
}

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

export function createBrowserTools<G extends BrowserGuest>(deps: BrowserToolDeps<G>): Tool[] {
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
        return { ok: false, reason: `this chat cannot open browser tabs; it works in ${target.handle}. Load a URL there with browser_navigate and ${target.how}.` };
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
    if (resolved?.origin === null && ctx?.sessionId) {
      // An opaque page has a tab identity for notice delivery and no site approval scope.
      opaqueNoticeTargets.set(asInput(raw), { sessionId: ctx.sessionId, tab: resolved.tab, generation: resolved.tab.controlGeneration });
    }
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
  const common = { source: "builtin" as const, arbitraryEgress: true } as const;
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

  return [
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
        ref: { ...refProperty.ref, pattern: "^e\\d+$", maxLength: 100 },
        clip: { type: "object", additionalProperties: false, required: ["x", "y", "width", "height"], properties: {
          x: { type: "number", minimum: 0 }, y: { type: "number", minimum: 0 },
          width: { type: "number", exclusiveMinimum: 0 }, height: { type: "number", exclusiveMinimum: 0 },
        } },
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
      jsonSchema: object({ tabId: tabIdProperty, ...refProperty }, ["ref"]),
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
      }, ["key"]),
      execute: execute(BROWSER_TOOL.pressKey),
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
    handbackTabByTool.set(tool, (tabId, sessionId) => policy.resolveTab({ tabId }, sessionId)?.tab);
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
    return tool;
  });
}
