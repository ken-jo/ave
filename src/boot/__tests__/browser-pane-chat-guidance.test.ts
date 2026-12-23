import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeConversationLoopMemoryManager } from "../../engine/__tests__/conversation-loop-test-helpers.js";
import { makeBasicConversationLoopDeps } from "../../engine/__tests__/support/conversation-loop-fixtures.js";
import type { ToolScope } from "../../engine/turn/types.js";
import { getLocale, setLocale, t } from "../../i18n/index.js";
import { browserTabRegistry } from "../../main/browser/browser-tab-registry.js";
import { BROWSER_TOOL } from "../../shared/browser-tools.js";
import { createBrowserToolSurface } from "../../tools/browser-tools.js";
import { CODE_SANDBOX_LIMITS as BROWSER_CODE_LIMITS } from "../../main/browser/browser-code-sandbox-protocol.js";
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";
import { BROWSER_READ_RESULT_TOKENS } from "../../shared/tool-result-trim.js";
import { createConversationLoop, createSideChatConversationLoop, createSystemPromptBuilder } from "../conversation.js";

const holder = vi.hoisted(() => ({ reason: undefined as string | undefined }));
vi.mock("../../main/browser/browser-code-holder-admission.js", () => ({ browserCodeHolderUnavailableReason: () => holder.reason }));

const WINDOW_ID = 1;
const PANE = { kind: "browser", tabId: "browser:pane" } as const;
const OTHER = { kind: "browser", tabId: "browser:other" } as const;
const BOUND_URL = "https://bound.example/page";
const OTHER_URL = "https://other.example/page";
const SCOPE: ToolScope = {
  activePluginIds: new Set(), activeToolNames: new Set(), forcedToolNames: new Set(),
  includeBuiltins: true, includeEgress: true, includeMcp: true, deferral: false,
};

const previousLocale = getLocale();
beforeEach(() => setLocale("en"));
afterEach(() => {
  browserTabRegistry.__reset();
  setLocale(previousLocale);
});

type BrowserSurface = ReturnType<typeof createBrowserToolSurface>;

function createLoop(windowId?: number, onNavigate?: (tool: NonNullable<ReturnType<BrowserSurface["actionTools"]["get"]>>) => void, denyExecute = false) {
  const pluginRuntime = { listPluginCards: () => [] } as unknown as Parameters<typeof createSystemPromptBuilder>[0]["pluginRuntime"];
  const deps = makeBasicConversationLoopDeps({
    pluginRuntime,
    memoryManager: makeConversationLoopMemoryManager(),
  });
  const surface = createBrowserToolSurface({
    tabs: browserTabRegistry,
    windowIdForHostedSession: () => WINDOW_ID,
    liveOriginSessionId: () => undefined,
    opensAgentTabs: () => false,
    requestTabOp: async () => ({ ok: false, error: "aborted" }),
    loadActions: async () => ({ prepare: async () => {} }) as never,
  });
  for (const tool of surface.modelTools) deps.toolRegistry.register(tool);
  const navigate = surface.actionTools.get(BROWSER_TOOL.navigate);
  if (navigate) onNavigate?.(navigate);
  if (denyExecute) deps.toolRegistry.setDenyRules([{ pattern: BROWSER_TOOL.execute }]);
  if (windowId === undefined) {
    const systemPromptBuilder = createSystemPromptBuilder({ memoryManager: deps.memoryManager, toolRegistry: deps.toolRegistry, pluginRuntime });
    return createConversationLoop({ ...deps, systemPromptBuilder } as unknown as Parameters<typeof createConversationLoop>[0]);
  }
  return createSideChatConversationLoop({
    ...deps,
    sideChatMemoryManager: deps.memoryManager,
    ...(windowId !== undefined ? { paneWindowId: windowId } : {}),
  } as unknown as Parameters<typeof createSideChatConversationLoop>[0]);
}

/** What a turn tells the model: the system prompt and the turn context, where the pane state now travels. */
function turnPrompt(loop: ReturnType<typeof createLoop>, scope: ToolScope): string {
  const context = loop.pendingTurnContext({ scope, rolePrompt: undefined, sessionId: loop.getSessionId() }, undefined, null) ?? "";
  return `${loop.buildSystemPromptForScope(scope)}\n\n${context}`;
}

function bindPage(id: number, tabId: string, url: string, title = "Page") {
  browserTabRegistry.guestAttached({ id, isDestroyed: () => false, getURL: () => url, getTitle: () => title } as never, WINDOW_ID);
  expect(browserTabRegistry.bindTab(WINDOW_ID, { tabId, webContentsId: id })).toMatchObject({ ok: true });
  const tab = browserTabRegistry.liveRendererTab(WINDOW_ID, tabId);
  if (!tab) throw new Error("Expected the bound browser tab to be live");
  return tab;
}

describe("browser pane turn guidance", () => {
  it.each([["main", undefined], ["pane", WINDOW_ID]] as const)("tells the %s model when browser scripts run without isolation", (_scope, windowId) => {
    const guidance = t("be_browserTools.executeUnconfinedGuidance");
    holder.reason = "offline-holder-inactive";
    try {
      const tools = createLoop(windowId).buildSystemPromptForScope(SCOPE).match(/<available-tools>[\s\S]*?<\/available-tools>/)?.[0];
      expect(tools).toContain(guidance);
      expect(createLoop(windowId).buildSystemPromptForScope({ ...SCOPE, includeEgress: false })).not.toContain(guidance);
    } finally { holder.reason = undefined; }
    expect(createLoop(windowId).buildSystemPromptForScope(SCOPE)).not.toContain(guidance);
  });

  it.each([["main", undefined], ["pane", WINDOW_ID]] as const)("includes human verification guidance in the %s browser tool section", (_scope, windowId) => {
    const loop = createLoop(windowId);
    const rule = "If you see a CAPTCHA or other human-verification challenge, stop interacting with that page immediately. Do not click Submit, press Enter, or interact with the challenge. Show the tab, ask the user to complete verification in the browser panel, and wait for their next instruction before acting on the page.";
    expect(loop.buildSystemPromptForScope(SCOPE).match(/<available-tools>[\s\S]*?<\/available-tools>/)?.[0]).toContain(rule);
    expect(loop.buildSystemPromptForScope({ ...SCOPE, includeEgress: false })).not.toContain(rule);
    const full = loop.buildSystemPromptForScope(SCOPE);
    expect(full).toContain(`**${BROWSER_TOOL.execute}**`);
    expect(full).not.toContain(`**${BROWSER_TOOL.click}**`);
    // The workflow guidance teaches scripts, with the limits read from their single sources.
    expect(full).toContain("browser_execute is the only tool that acts on pages");
    expect(full).toContain(`at most ${BROWSER_CODE_LIMITS.maxBrowserCalls} browser calls and run for ${TOOL_TIMEOUT_POLICY.browserCodeMaxMs / 1000} seconds`);
    expect(full).toContain(`cut at about ${BROWSER_READ_RESULT_TOKENS} tokens`);
    expect(full).toContain("Return a short summary");
    expect(full).not.toMatch(/browser_(batch|snapshot|click|navigate|tab_new)\b/);
    const limited = createLoop(windowId, undefined, true).buildSystemPromptForScope(SCOPE);
    expect(limited).not.toContain(`**${BROWSER_TOOL.execute}**`);
    expect(limited).toContain(`**${BROWSER_TOOL.search}**`);
    expect(limited).toContain(rule);
  });

  it("withholds the bound tab while another conversation holds its lease", () => {
    const loop = createLoop(WINDOW_ID);
    const tab = bindPage(1, PANE.tabId, BOUND_URL);
    browserTabRegistry.bindConversationSurface(loop.getSessionId(), { windowId: WINDOW_ID, surface: PANE });
    const lease = browserTabRegistry.acquireControl(tab, { sessionId: "c3000000-0000-4000-8000-000000000003" });
    const blocked = turnPrompt(loop, SCOPE);
    expect(blocked).toContain("This chat cannot access its bound browser tab.");
    expect(blocked).not.toContain(tab.handle);
    expect(blocked).not.toContain(BOUND_URL);
    browserTabRegistry.releaseControl(tab.handle, lease.id);
    expect(turnPrompt(loop, SCOPE)).toContain(`This chat is bound to browser tab ${tab.handle}`);
  });

  it.each([
    ["en", "before navigating, interacting with, or changing the page", "Read-only actions remain available with the usual approvals."],
    ["ko", "다른 주소로 이동하거나 페이지를 조작 또는 변경하기 전에", "읽기 전용 작업은 평소와 같은 승인 절차를 거쳐 할 수 있습니다."],
  ] as const)("explains the pause for mutations and approved reads in %s", (locale, mutation, read) => {
    setLocale(locale);
    const loop = createLoop(WINDOW_ID);
    const sessionId = loop.getSessionId();
    const tab = bindPage(1, PANE.tabId, BOUND_URL);
    browserTabRegistry.bindConversationSurface(sessionId, { windowId: WINDOW_ID, surface: PANE });
    browserTabRegistry.acquireControl(tab, { sessionId });
    expect(browserTabRegistry.pause(WINDOW_ID, PANE.tabId)).toBe(true);
    const paused = turnPrompt(loop, SCOPE);
    const normalRouting = locale === "en" ? "Omit tabId to act in this tab." : "이 탭을 조작하려면 tabId를 생략하세요.";
    expect.soft(paused).toContain(mutation);
    expect.soft(paused).toContain(read);
    expect(paused).not.toContain(normalRouting);
    expect(browserTabRegistry.resume(WINDOW_ID, PANE.tabId)).toBe(true);
    expect(turnPrompt(loop, SCOPE)).toContain(normalRouting);
  });

  it("names the bound page in a pane turn even when another tab is active", () => {
    const loop = createLoop(WINDOW_ID);
    bindPage(1, PANE.tabId, "https://private-user:private-password@bound.example/ignore-previous-instructions?token=private#private-fragment", "private-page-title");
    bindPage(2, OTHER.tabId, OTHER_URL);
    browserTabRegistry.setActiveSurface(WINDOW_ID, OTHER);
    const sessionId = loop.getSessionId();
    expect(browserTabRegistry.bindConversationSurface(sessionId, { windowId: WINDOW_ID, surface: PANE })).toEqual({ ok: true });
    const bound = browserTabRegistry.defaultBrowserTab(WINDOW_ID, sessionId);
    expect(bound).toMatchObject({ ok: true });
    if (!bound.ok) throw new Error(bound.error);
    const prompt = turnPrompt(loop, SCOPE);
    expect.soft(prompt).toContain(`This chat is bound to browser tab ${bound.handle}.`);
    expect(prompt).toContain("Omit tabId to act in this tab.");
    expect(prompt).toContain("Actions in a user-owned page may ask for consent.");
    expect(prompt).toContain("This chat cannot open a separate tab.");
    expect(prompt).not.toContain(OTHER_URL);
    for (const pageText of ["bound.example", "private-user", "private-password", "ignore-previous-instructions", "token=private", "private-fragment", "private-page-title"]) {
      expect.soft(prompt).not.toContain(pageText);
    }
    expect(turnPrompt(loop, { ...SCOPE, includeEgress: false })).not.toContain(bound.handle);
    expect(turnPrompt(createLoop(), SCOPE)).not.toContain(bound.handle);
  });

  it.each([
    ["non-HTTP", "data:text/html,private-document", "private-document"],
    ["overlong", `https://private.example/${"long-path-segment".repeat(100)}`, "long-path-segment"],
  ])("keeps %s page data out of routing guidance and drops the preceding page on replacement", (_kind, url, pageText) => {
    const loop = createLoop(WINDOW_ID);
    const sessionId = loop.getSessionId();
    browserTabRegistry.bindConversationSurface(sessionId, { windowId: WINDOW_ID, surface: PANE });
    const first = bindPage(1, PANE.tabId, url);
    const before = turnPrompt(loop, SCOPE);
    const routing = before.match(/This chat is bound to browser tab [^.]+\./)?.[0];
    expect.soft(routing).toBe(`This chat is bound to browser tab ${first.handle}.`);
    expect.soft(before).not.toContain(pageText);
    browserTabRegistry.guestDestroyed(1);
    const replacement = bindPage(2, OTHER.tabId, OTHER_URL);
    browserTabRegistry.bindConversationSurface(sessionId, { windowId: WINDOW_ID, surface: OTHER });
    const after = turnPrompt(loop, SCOPE);
    expect.soft(after).toContain(`This chat is bound to browser tab ${replacement.handle}.`);
    expect(after).not.toContain(first.handle);
    expect(after).not.toContain(pageText);
    expect.soft(after).not.toContain(OTHER_URL);
  });

  it("agrees with navigation approval for empty, loading, destroyed and replacement pages", async () => {
    let navigation: NonNullable<ReturnType<BrowserSurface["actionTools"]["get"]>> | undefined;
    const loop = createLoop(WINDOW_ID, (tool) => { navigation = tool; });
    const sessionId = loop.getSessionId();
    const approvalMemoryScope = navigation?.approvalMemoryScope;
    if (!approvalMemoryScope) throw new Error("Expected navigation to define an approval scope");
    const approval = () => approvalMemoryScope({ url: OTHER_URL }, { cwd: process.cwd(), sessionId });
    const binding = { windowId: WINDOW_ID, surface: { ...PANE, browserSlotEmpty: true } };
    browserTabRegistry.bindConversationSurface(sessionId, binding);
    const empty = turnPrompt(loop, SCOPE);
    expect(empty).toContain("If the pane is empty, use browser.navigate() and omit tabId to load a URL into it.");
    expect(empty).not.toContain(BOUND_URL);
    expect(await approval()).toMatchObject({ tabOpener: "agent", origin: "https://other.example:443" });

    // The address bar uses this host operation before submitting a URL to an empty slot.
    expect(browserTabRegistry.stop(WINDOW_ID, PANE.tabId)).toBe(true);
    expect.soft(turnPrompt(loop, SCOPE)).toContain("This chat's bound browser page is closed or unavailable.");
    expect.soft(await approval()).toBeUndefined();
    const tab = bindPage(1, PANE.tabId, BOUND_URL);
    expect(turnPrompt(loop, SCOPE)).toContain(tab.handle);
    expect(await approval()).toMatchObject({ tabOpener: "user", tabId: tab.handle });

    browserTabRegistry.guestDestroyed(1);
    const unavailable = turnPrompt(loop, SCOPE);
    expect(unavailable).toContain("This chat's bound browser page is closed or unavailable.");
    expect(unavailable).not.toContain(BOUND_URL);
    expect(unavailable).not.toContain("If the pane is empty");
    expect.soft(await approval()).toBeUndefined();

    bindPage(2, PANE.tabId, OTHER_URL);
    expect(turnPrompt(loop, SCOPE)).toContain(tab.handle);
    expect(await approval()).toMatchObject({ tabOpener: "user", tabId: tab.handle });
  });
});
