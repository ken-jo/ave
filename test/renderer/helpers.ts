import type { AutoTipControls } from "../../src/ui/renderer/onboarding/auto-tip.js";
import { createElement, type ReactElement } from "react";
import { act, fireEvent, render, waitFor, within } from "@testing-library/react";
import { TooltipProvider } from "../../src/components/ui/tooltip.js";
import { SETTINGS_TABS } from "../../src/shared/settings-tabs.js";
import { MOCK_DEFAULT_SESSION_ID, MOCK_DEFAULT_SETTINGS, type MockAveApi } from "./mock-ave-api.js";
import { TEST_IDS, testIdSelector } from "../../src/shared/test-ids.js";
import type { ToolActivityState } from "../../src/ui/renderer/components/ToolActivity.js";
import { ApprovalSurfaceClaims, ApprovalSurfaceProvider, type ApprovalSurfaceContextValue } from "../../src/ui/renderer/hooks/use-approval.js";
import { expect, vi, type Mock } from "vitest";
import { DEFAULT_TOUR_STATE } from "../../src/shared/tour-contract.js";
import { GettingStartedContext } from "../../src/ui/renderer/onboarding/getting-started-context.js";
export { relativeLuminance } from "../contrast-helpers.js";
export { deferred } from "../../src/__tests__/support/deferred.js";

/** Exercise the composer's clipboard save and reclaim paths with a synthetic image. */
export function pasteComposerImage(textarea: HTMLTextAreaElement) {
  const path = "/tmp/composer-clipboard.png";
  const file = new File(["image"], "clipboard.png", { type: "image/png" });
  const release = vi.fn(async () => ({ ok: true }));
  const saveClipboardImage = vi.fn(async () => ({
    ok: true, path, mimeType: file.type, width: 1, height: 1, bytes: file.size, dataUrl: "data:image/png;base64,aW1hZ2U=",
  }));
  Object.assign(window.ave, { attach: { ...window.ave.attach, release, saveClipboardImage } });
  fireEvent.paste(textarea, { clipboardData: {
    files: [file],
    items: [{ kind: "file", type: file.type, getAsFile: () => file }],
  } });
  return { path, release };
}

// Supply empty approval context when rendering dock-owning bodies outside the app.
/** Window notices are visible only after opening the bell; return the matching row for its actions. */
export async function openWindowNotice(container: HTMLElement, text: string): Promise<HTMLElement> {
  const bell = within(container).getByTestId("notification-bell");
  if (bell.getAttribute("data-state") !== "open") {
    await waitFor(() => expect(within(document.body).queryAllByTestId("notification-history-row")).toHaveLength(0));
    await act(async () => { fireEvent.click(bell); });
  }
  return waitFor(() => {
    const row = within(document.body).queryAllByTestId("notification-history-row").find((item) => item.textContent?.includes(text));
    if (!row) throw new Error(`No window notice contains ${JSON.stringify(text)}`);
    expect(row).toBeVisible();
    return row;
  });
}

/**
 * Run one of the composer's "/" actions by typing `query` and pressing Enter once the menu offers `label`. The launchers wait
 * for the project selection, so this is the way to act while a held settings read keeps the selection unloaded.
 */
export async function runComposerSlashAction(container: HTMLElement, query: string, label: string): Promise<void> {
  const composer = await waitFor(() => {
    const el = container.querySelector<HTMLTextAreaElement>(testIdSelector(TEST_IDS.composerTextarea));
    expect(el).not.toBeNull();
    return el!;
  });
  const value = `/${query}`;
  await act(async () => {
    fireEvent.change(composer, { target: { value } });
    composer.setSelectionRange(value.length, value.length);
    fireEvent.keyUp(composer, { key: value.slice(-1) });
  });
  // The menu is portalled out of the app container.
  await waitFor(() => expect(document.querySelector('[data-testid="inline-slash-menu"]')?.textContent).toContain(label));
  await act(async () => { fireEvent.keyDown(composer, { key: "Enter" }); });
}

export function approvalSurfaceStub(): ApprovalSurfaceContextValue {
  return {
    queue: [],
    decide: vi.fn(async () => undefined),
    dropSettled: vi.fn((ids: readonly string[]) => ids),
    claims: new ApprovalSurfaceClaims(),
    openPermanentDeny: vi.fn(),
    lockedRequestId: null,
    proposal: null,
    reviewerSuggestion: null,
    notice: vi.fn(),
  };
}

/** Render a surface that draws approval cards (the work board) inside the window's approval context. */
export function withApprovalSurface(node: ReactElement, surface: ApprovalSurfaceContextValue = approvalSurfaceStub()): ReactElement {
  return createElement(ApprovalSurfaceProvider, { value: surface }, node);
}

type TourMocks = Record<
  "getState" | "markSeen" | "markComplete" | "dismiss" | "completeMilestone" | "setGuideHidden" | "setTipsEnabled" | "claimAutoTip" | "ackShown" | "release" | "start",
  Mock
>;
/** The mock API types each namespace as one `Mock`; this names the tour calls the app suites read. */
export const tourOf = (api: MockAveApi) => api.tour as unknown as TourMocks;

/** Lets the surface guide host run their queued evaluation and any claim it started. */
export async function flushOnboardingWork() {
  await act(async () => {
    for (let i = 0; i < 4; i += 1) await Promise.resolve();
  });
  await act(async () => {
    await new Promise<void>((resolve) => requestAnimationFrame(() => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    }));
  });
}

export function autoTipControls(claim: AutoTipControls["claim"] = vi.fn(async () => ({ token: "test-token" }))) {
  return { claim, ackShown: vi.fn(), release: vi.fn(), revision: 0 };
}

/** The surface guide callout open in this window, if any. */
export const openSurfaceGuide = () => document.querySelector<HTMLElement>('[data-testid="surface-guide"]');

/** Render settings outside the App inside the Getting Started context the App provides, so every tab can mount. */
export function withGettingStarted(node: ReactElement): ReactElement {
  return createElement(GettingStartedContext.Provider, {
    value: {
      state: DEFAULT_TOUR_STATE,
      open: vi.fn(),
      setHidden: vi.fn(async () => true),
      replayWelcome: vi.fn(),
      replayGuide: vi.fn(),
      setTipsEnabled: vi.fn(async () => true),
      whatsNew: null,
      focusRequestSeq: 0,
      takeFocusRequest: () => false,
    },
  }, node);
}

export async function submitChatMessage(
  container: HTMLElement,
  text: string,
): Promise<void> {
  const textarea = container.querySelector("textarea") as HTMLTextAreaElement | null;
  if (!textarea) throw new Error("main composer textarea not found");
  await act(async () => {
    fireEvent.change(textarea, { target: { value: text } });
  });
  await act(async () => {
    fireEvent.keyDown(textarea, { key: "Enter", code: "Enter" });
  });
}

/** Deliver an agent `browser.tabNew()` op the way main does: from a conversation, named on the op. The focused tile gets its
 * conversation from a first turn, so the op has a chat to belong to. */
export async function emitAgentTabNew(
  container: HTMLElement,
  api: MockAveApi,
  request: { requestId: string; url: string; active?: boolean },
): Promise<void> {
  const chatSend = api.chatSend;
  if (!chatSend) throw new Error("mock api has no chatSend");
  if (chatSend.mock.calls.length === 0) {
    await submitChatMessage(container, "open a page");
    await waitFor(() => expect(chatSend.mock.calls.length).toBeGreaterThan(0));
  }
  const browserTabs = api.browserTabs as unknown as { emitBrowserTabOp: (request: unknown) => void };
  await act(async () => browserTabs.emitBrowserTabOp({ op: "new", active: false, ...request, sessionId: MOCK_DEFAULT_SESSION_ID, ownerSessionId: MOCK_DEFAULT_SESSION_ID }));
}

export interface RenderedTile {
  chatGroupId: string;
  element: HTMLElement;
}

// Enumerate visible tiles only; hidden conversations stay mounted to retain stream subscriptions.
export function collectTiles(container: HTMLElement): RenderedTile[] {
  const prefix = "pane-cell:";
  return Array.from(container.querySelectorAll<HTMLElement>(`[data-testid^="${prefix}"]`))
    .filter((element) => element.getAttribute("data-hidden") !== "true")
    .map((element) => ({
      chatGroupId: element.getAttribute("data-testid")!.slice(prefix.length),
      element,
    }));
}

export function mountedTileIds(container: HTMLElement): string[] {
  const prefix = "pane-cell:";
  return Array.from(container.querySelectorAll<HTMLElement>(`[data-testid^="${prefix}"]`))
    .map((element) => element.getAttribute("data-testid")!.slice(prefix.length));
}

// Splitting creates a second conversation and moves focus to the new tile.
export async function splitIntoTwoTiles(container: HTMLElement): Promise<RenderedTile[]> {
  return splitWith(container, container, 2);
}

export async function splitIntoThreeTiles(container: HTMLElement): Promise<RenderedTile[]> {
  return splitIntoNTiles(container, 3);
}

export async function splitIntoNTiles(
  container: HTMLElement,
  count: number,
): Promise<RenderedTile[]> {
  let tiles = await splitIntoTwoTiles(container);
  for (let open = 3; open <= count; open += 1) {
    tiles = await splitWith(container, tiles[tiles.length - 1]!.element, open);
  }
  return tiles;
}

async function splitWith(
  container: HTMLElement,
  holder: HTMLElement,
  expectedTiles: number,
): Promise<RenderedTile[]> {
  const split = holder.querySelector<HTMLButtonElement>('[data-testid="pane-split"]');
  if (!split) throw new Error("no pane split control");
  await act(async () => {
    fireEvent.click(split);
  });
  // The split direction menu is portaled; query it from the document.
  const sideBySide = document.querySelector<HTMLButtonElement>('[data-testid="pane-split-row"]');
  if (!sideBySide) throw new Error("no split direction choice");
  await act(async () => {
    fireEvent.click(sideBySide);
  });
  const tiles = collectTiles(container);
  if (tiles.length !== expectedTiles) {
    throw new Error(`expected ${expectedTiles} tiles, got ${tiles.length}`);
  }
  return tiles;
}

// Maximizing unmounts other tiles, exercising approvals whose origin stops being visible.
export async function toggleTileMaximized(tile: RenderedTile): Promise<void> {
  const button = tile.element.querySelector<HTMLButtonElement>('[data-testid="pane-maximize"]');
  if (!button) throw new Error(`tile ${tile.chatGroupId} has no maximize control`);
  await act(async () => {
    fireEvent.click(button);
  });
}

// Simulate overflow because the DOM test environment computes no layout; return an undo function.
export function forceOverflowingSummaries(): () => void {
  const scrollDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollHeight");
  const clientDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight");
  Object.defineProperty(HTMLElement.prototype, "scrollHeight", { configurable: true, get: () => 120 });
  Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: () => 40 });
  return () => {
    if (scrollDesc) Object.defineProperty(HTMLElement.prototype, "scrollHeight", scrollDesc);
    if (clientDesc) Object.defineProperty(HTMLElement.prototype, "clientHeight", clientDesc);
  };
}

export async function focusTile(tile: RenderedTile): Promise<void> {
  const frame = tile.element.querySelector<HTMLElement>('[data-testid="pane"]');
  if (!frame) throw new Error(`tile ${tile.chatGroupId} has no frame`);
  await act(async () => {
    fireEvent.mouseDown(frame);
  });
}

// Address settings tabs by stable ids and scope away from unrelated tablists.
/** The element a query found, or a clear failure naming what was missing. */
export function required<T>(element: T | null, what: string): T {
  if (element === null) throw new Error(`missing ${what}`);
  return element;
}

export function endAnimation(element: Element): void {
  act(() => {
    element.dispatchEvent(new Event("webkitAnimationEnd", { bubbles: true }));
    element.dispatchEvent(new Event("animationend", { bubbles: true }));
  });
}

export function settingsTabTrigger(container: HTMLElement, value: string): HTMLElement {
  const el = container.querySelector<HTMLElement>(`[role="tab"][id$="-trigger-${value}"]`);
  if (!el) throw new Error(`no settings tab trigger for "${value}"`);
  return el;
}

export function clickSettingsTab(container: HTMLElement, value: string): void {
  const trigger = settingsTabTrigger(container, value);
  fireEvent.mouseDown(trigger, { button: 0 });
  fireEvent.click(trigger);
}

export function activeSettingsTab(container: HTMLElement): string | null {
  for (const value of SETTINGS_TABS) {
    const el = container.querySelector<HTMLElement>(`[role="tab"][id$="-trigger-${value}"]`);
    if (el?.getAttribute("data-state") === "active") return value;
  }
  return null;
}

// Share persisted-location fixtures so restore and visit-history assertions use identical input.
export function settingsWithActiveView(activeView: string, settingsTab?: string) {
  return {
    ...MOCK_DEFAULT_SETTINGS,
    system: {
      closeBehavior: "hide-to-tray",
      activeView,
      ...(settingsTab ? { settingsTab } : {}),
    },
  };
}

export function emptyToolActivity(): ToolActivityState {
  return {
    readFileCount: 0,
    changedFileCount: 0,
    mcpCallCount: 0,
    pluginCallCount: 0,
    toolCallCount: 0,
    fetchedPageCount: 0,
    readFiles: [],
    changedFiles: [],
    pluginCalls: [],
    mcpCalls: [],
    toolCalls: [],
    fetchedPages: [],
  };
}

export function renderWithTooltipProvider(ui: ReactElement) {
  return render(createElement(TooltipProvider, null, ui));
}

export type SidebarNavGroup = "features" | "plugins";

function sidebarGroupMenu(group: SidebarNavGroup): HTMLElement | null {
  return document.querySelector(`[data-testid="sidebar-group-${group}-menu"]`);
}

// Flyout rows are portaled; query the document rather than the render container.
export async function openSidebarGroup(group: SidebarNavGroup): Promise<HTMLElement> {
  const trigger = await waitFor(() => {
    const el = document.querySelector<HTMLButtonElement>(`[data-testid="sidebar-group-${group}"]`);
    expect(el, `missing sidebar group ${group}`).not.toBeNull();
    return el!;
  });
  if (trigger.getAttribute("aria-expanded") !== "true") {
    await act(async () => {
      fireEvent.click(trigger);
    });
  }
  return await waitFor(() => {
    const menu = sidebarGroupMenu(group);
    expect(menu, `flyout of ${group} did not open`).not.toBeNull();
    return menu!;
  });
}

export async function closeSidebarGroup(group: SidebarNavGroup): Promise<void> {
  const menu = sidebarGroupMenu(group);
  if (!menu) return;
  await act(async () => {
    fireEvent.keyDown(menu, { key: "Escape" });
  });
  await waitFor(() => expect(sidebarGroupMenu(group)).toBeNull());
}

// Modified clicks open a destination in another pane.
export async function clickSidebarNavRow(
  group: SidebarNavGroup,
  rowTestId: string,
  modifiers: { metaKey?: boolean; ctrlKey?: boolean } = {},
): Promise<void> {
  // The built-in views and the launchers are rail buttons of their own; only the extensions keep a flyout.
  if (group === "features") {
    const button = await waitFor(() => {
      const el = document.querySelector<HTMLButtonElement>(`[data-testid="sidebar-rail"] [data-testid="${rowTestId}"]`);
      expect(el, `missing [data-testid="${rowTestId}"] on the rail`).not.toBeNull();
      return el!;
    });
    await act(async () => {
      fireEvent.click(button, modifiers);
    });
    return;
  }
  const menu = await openSidebarGroup(group);
  const row = menu.querySelector<HTMLButtonElement>(`[data-testid="${rowTestId}"]`);
  expect(row, `missing [data-testid="${rowTestId}"] in the ${group} flyout`).not.toBeNull();
  await act(async () => {
    fireEvent.click(row!, modifiers);
  });
  await waitFor(() => expect(sidebarGroupMenu(group)).toBeNull());
}

export async function sidebarNavRowActive(group: SidebarNavGroup, rowTestId: string): Promise<boolean> {
  if (group === "features") {
    return document.querySelector(`[data-testid="sidebar-rail"] [data-testid="${rowTestId}"]`)?.getAttribute("aria-current") === "page";
  }
  const menu = await openSidebarGroup(group);
  const active = menu.querySelector(`[data-testid="${rowTestId}"]`)?.getAttribute("aria-current") === "page";
  await closeSidebarGroup(group);
  return active;
}

// Default approval fixtures use the read lane; override identity and grant fields for other cases.
export function approvalRequest(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: "req-approval",
    category: "tool",
    toolName: "read_file",
    toolCategory: "read",
    args: { path: "/tmp/notes.md" },
    reason: "read the notes",
    createdAt: Date.now(),
    requireExplicit: false,
    nonce: "nonce-approval",
    hmac: "hmac-approval",
    ...overrides,
  };
}
