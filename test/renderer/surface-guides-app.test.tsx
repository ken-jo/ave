import "./setup.js";
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import type { Mock } from "vitest";
import { renderApp } from "./render-app.js";
import { DEFAULT_APP_INFO, MOCK_DEFAULT_SESSION_ID, MOCK_DEFAULT_SETTINGS } from "./mock-ave-api.js";
import { approvalRequest, flushOnboardingWork, openSurfaceGuide, tourOf } from "./helpers.js";
import { deferred } from "../../src/__tests__/support/deferred.js";
import { DEFAULT_TOUR_STATE, type TourState } from "../../src/shared/tour-contract.js";


const terminal = { kind: "terminal", tabId: "terminal:abcd1234-1", ordinal: 1, cwd: null, url: null, projectRoot: "/ws" } as const;
const splitLayout = (focusedId: string) => ({
  version: 3, panels: {},
  tree: { kind: "split", axis: "row", children: [{ kind: "leaf", chatGroupId: "main" }, { kind: "leaf", chatGroupId: "group-2" }], sizes: [0.5, 0.5] },
  focusedId, surfaces: { "group-2": terminal }, openSurfaces: [terminal], panelOpenIds: [], thumbnailOpenIds: [], sideTabs: {},
});
const returning = (): { state: TourState } => ({
  state: { ...DEFAULT_TOUR_STATE, scenarios: { "welcome-v1": { completedAt: "2026-12-01T00:00:00.000Z" } } },
});
const guide = openSurfaceGuide;

vi.mock("@xterm/xterm", async () => ({ Terminal: (await import("./fake-xterm.js")).FakeXterm }));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class {
  proposeDimensions() {
    const host = document.querySelector('[data-testid="terminal-xterm-host"]');
    return { cols: 80, rows: Math.floor((host?.getBoundingClientRect().height ?? 24) / 16) };
  }
} }));
vi.mock("../../src/ui/renderer/components/terminal-fit.js", () => ({ terminalColumnsFor: () => 80 }));

beforeEach(() => {
  // jsdom lays nothing out; give every element a box so the chrome a guide points at counts as on screen.
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue({
    x: 0, y: 0, top: 0, left: 0, right: 160, bottom: 24, width: 160, height: 24, toJSON: () => ({}),
  } as DOMRect);
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("surface guides in the App", () => {
  it("opens the terminal guide on the focused pane's terminal header and records it seen", async () => {
    const store = returning();
    const { container, api } = await renderApp({
      hasApiKey: true, terminal: true, tourStore: store,
      settings: { ...MOCK_DEFAULT_SETTINGS, system: { closeBehavior: "hide-to-tray", mainLayout: splitLayout("group-2") } },
    });
    await waitFor(() => expect(guide()?.getAttribute("data-guide-lesson")).toBe("terminal-tab-v1"));
    expect(tourOf(api).claimAutoTip).toHaveBeenCalledExactlyOnceWith("terminal-tab-v1");
    await waitFor(() => expect(store.state.scenarios["terminal-tab-v1"]?.seenAt).toBeDefined());
    const pane = container.querySelector('[data-testid="pane-cell:group-2"]');
    expect(pane?.querySelector('[data-guide-anchor="terminal-access"]')).not.toBeNull();
    expect(pane?.contains(guide())).toBe(false);
  });

  it("leaves a terminal in a pane the user is not working in alone", async () => {
    const { api } = await renderApp({
      hasApiKey: true, terminal: true, tourStore: returning(),
      settings: { ...MOCK_DEFAULT_SETTINGS, system: { closeBehavior: "hide-to-tray", mainLayout: splitLayout("main") } },
    });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(tourOf(api).claimAutoTip).not.toHaveBeenCalled();
    expect(guide()).toBeNull();
  });

  it("opens a guide from Getting Started on its surface even with automatic guides off", async () => {
    const store = returning();
    store.state = { ...store.state, tipsEnabled: false };
    const { api } = await renderApp({
      hasApiKey: true, terminal: true, tourStore: store,
      settings: { ...MOCK_DEFAULT_SETTINGS, system: { closeBehavior: "hide-to-tray", mainLayout: splitLayout("group-2") } },
    });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(guide()).toBeNull();
    await act(async () => { fireEvent.keyDown(window, { key: "/", code: "Slash", shiftKey: true, ...(/Mac/i.test(navigator.platform) ? { metaKey: true } : { ctrlKey: true }) }); });
    fireEvent.click(await screen.findByTestId("getting-started:guide-terminal-tab-v1"));
    expect(tourOf(api).start).toHaveBeenCalledWith("terminal-tab-v1");
    await waitFor(() => expect(guide()?.getAttribute("data-guide-lesson")).toBe("terminal-tab-v1"));
    expect(tourOf(api).claimAutoTip).not.toHaveBeenCalled();
    expect(store.state.scenarios["terminal-tab-v1"]).toBeUndefined();
  });

  it("keeps extension onboarding proposals on their own path: a guide neither takes nor delays them", async () => {
    const { api, emitOverlayShow } = await renderApp({
      hasApiKey: true, terminal: true, tourStore: returning(),
      settings: { ...MOCK_DEFAULT_SETTINGS, system: { closeBehavior: "hide-to-tray", mainLayout: splitLayout("group-2") } },
    });
    const onboarding = api.onboarding as unknown as { listPending: Mock; answer: Mock };
    await waitFor(() => expect(guide()).not.toBeNull());
    // Proposals were released at boot, before the guide, and the open guide holds nothing back.
    expect(onboarding.listPending).toHaveBeenCalledOnce();
    // A proposal that arrives while a guide is open is shown at once, not queued behind the guide.
    act(() => emitOverlayShow({
      id: "proposal:example:next",
      source: { kind: "proposal", pluginId: "example", proposalId: "next", action: { kind: "none" } },
      title: "Try the next extension feature",
      summary: "Review the next feature.",
      running: false,
      primaryActionLabel: "Continue",
      createdAt: new Date().toISOString(),
    }));
    expect(await screen.findByText("Try the next extension feature")).toBeTruthy();
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(guide()).not.toBeNull();
    expect(onboarding.listPending).toHaveBeenCalledOnce();
    expect(onboarding.answer).not.toHaveBeenCalled();
    // Only the host's own scenario IDs reach the budget.
    for (const [scenarioId] of tourOf(api).claimAutoTip.mock.calls) expect(String(scenarioId)).toMatch(/^[a-z-]+-v\d+$/);
  });

  it("opens the Marketplace guide inside Settings from Getting Started", async () => {
    const { api } = await renderApp({ hasApiKey: true, tourStore: returning() });
    await act(async () => { fireEvent.keyDown(window, { key: "/", code: "Slash", shiftKey: true, ...(/Mac/i.test(navigator.platform) ? { metaKey: true } : { ctrlKey: true }) }); });
    fireEvent.click(await screen.findByTestId("getting-started:guide-marketplace-v1"));
    expect(tourOf(api).start).toHaveBeenCalledWith("marketplace-v1");
    await waitFor(() => expect(guide()?.getAttribute("data-guide-target")).toBe("marketplace-search"));
  });

  it("puts the release card in the route canvas and spends the automatic slot once", async () => {
    const store = returning();
    const { api, container } = await renderApp({
      hasApiKey: true, tourStore: store, appInfo: { ...DEFAULT_APP_INFO, version: "0.16.0" },
    });
    const card = await screen.findByTestId("release-card");
    expect(card.textContent).toContain("Ave 0.16.0의 새 기능");
    const routedContent = container.querySelector('[data-testid="chat-surface"]');
    expect(card.parentElement?.contains(routedContent)).toBe(true);
    if (!routedContent) throw new Error("Missing routed content");
    expect(card.compareDocumentPosition(routedContent) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(tourOf(api).claimAutoTip.mock.calls[0]).toEqual(["release-0.16.0"]);
    await waitFor(() => expect(store.state.scenarios["release-0.16.0"]?.seenAt).toBeDefined());
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(guide()).toBeNull();
    expect(store.state.scenarios["terminal-tab-v1"]).toBeUndefined();
  });

  it("floats release notes without resizing split panes or the PTY and clears both bottom controls", async () => {
    const version = deferred<unknown>();
    const dimensions = { shellWidth: 1600, canvasWidth: 1200 };
    // The DOM harness has no layout engine. Model the flex row's available height and the
    // card's rendered rectangle from its positioning and measured maximum height.
    vi.mocked(Element.prototype.getBoundingClientRect).mockImplementation(function (this: Element) {
      const card = document.querySelector<HTMLElement>('[data-testid="release-card"]');
      const takesSpace = card && !card.classList.contains("absolute");
      const paneHeight = takesSpace ? 240 : 400;
      if (this.getAttribute("data-testid") === "route-canvas") return new DOMRect(0, 0, 1200, 400);
      if (this === card) return new DOMRect(872, takesSpace ? 8 : 44, 320, Math.min(160, card.style.maxHeight ? Number.parseFloat(card.style.maxHeight) : 160));
      if (this.hasAttribute("data-composer-placement")) return new DOMRect(645, paneHeight - 72, 510, 72);
      if (this.hasAttribute("data-approval-dock-placement")) return new DOMRect(645, 140, 510, 235);
      const id = this.getAttribute("data-testid");
      if (id?.startsWith("pane-cell:")) return new DOMRect(id.endsWith("main") ? 600 : 0, 0, 600, paneHeight);
      if (id === "terminal-xterm-host") return new DOMRect(0, 44, 600, paneHeight - 44);
      return new DOMRect(0, 0, 160, 24);
    });
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.getBoundingClientRect().width;
    });
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
      return this.getBoundingClientRect().height;
    });
    const store = returning();
    store.state.scenarios["terminal-tab-v1"] = { seenAt: "2026-12-01T00:00:00.000Z" };
    const layout = splitLayout("group-2");
    layout.tree.children.reverse();
    const app = await renderApp({
      ...dimensions, hasApiKey: true, terminal: true, tourStore: store, appInfo: version.promise,
      history: { sessionId: MOCK_DEFAULT_SESSION_ID, messages: [{ index: 0, role: "user", content: "Review the notes" }] },
      settings: { ...MOCK_DEFAULT_SETTINGS, system: { closeBehavior: "hide-to-tray", mainLayout: layout } },
    });
    const paneRects = () => screen.getAllByTestId(/^pane-cell:/)
      .filter((pane) => pane.dataset.hidden !== "true").map((pane) => pane.getBoundingClientRect().toJSON());
    const resize = (app.api as unknown as { terminal?: { resize: Mock } }).terminal?.resize;
    if (!resize) throw new Error("Missing terminal resize bridge");
    await waitFor(() => expect(resize).toHaveBeenLastCalledWith(expect.anything(), 80, 22));
    expect(paneRects()).toHaveLength(2);
    const before = paneRects();
    const resizes = resize.mock.calls.length;
    await act(async () => version.resolve({ ...DEFAULT_APP_INFO, version: "0.16.0" }));
    const card = await screen.findByTestId("release-card");
    await waitFor(() => expect(store.state.scenarios["release-0.16.0"]?.seenAt).toBeDefined());
    expect(paneRects()).toEqual(before);
    const composer = app.container.querySelector("[data-composer-placement]");
    if (!composer) throw new Error("Missing composer");
    expect(card.getBoundingClientRect().bottom).toBeLessThanOrEqual(composer.getBoundingClientRect().top);
    act(() => app.emitApproval(approvalRequest({ id: "release-layout", sessionId: MOCK_DEFAULT_SESSION_ID })));
    await waitFor(() => {
      const dock = app.container.querySelector("[data-approval-dock-placement]");
      if (!dock) throw new Error("Missing approval dock");
      expect(card.getBoundingClientRect().bottom).toBeLessThanOrEqual(dock.getBoundingClientRect().top);
    });
    await app.resizeContainers(dimensions);
    await flushOnboardingWork();
    expect(screen.getByTestId("release-card")).toBe(card);
    expect(paneRects()).toEqual(before);
    expect(resize).toHaveBeenCalledTimes(resizes);
  });

  it("lets an eligible guide use the budget while release eligibility is still loading", async () => {
    let answerVersion: (info: unknown) => void = () => undefined;
    const version = new Promise((resolve) => { answerVersion = resolve; });
    const { api } = await renderApp({
      hasApiKey: true, terminal: true, tourStore: returning(), appInfo: version,
      settings: { ...MOCK_DEFAULT_SETTINGS, system: { closeBehavior: "hide-to-tray", mainLayout: splitLayout("group-2") } },
    });
    await waitFor(() => expect(guide()).not.toBeNull());
    expect(tourOf(api).claimAutoTip.mock.calls[0]).toEqual(["terminal-tab-v1"]);
    await act(async () => { answerVersion({ ...DEFAULT_APP_INFO, version: "0.16.0" }); });
    expect(screen.queryByTestId("release-card")).toBeNull();
  });

  it("replaces the automatic release card with a guide replay, then replaces that with a release replay", async () => {
    const store = returning();
    const { api } = await renderApp({ hasApiKey: true, terminal: true, tourStore: store, appInfo: { ...DEFAULT_APP_INFO, version: "0.16.0" } });
    await screen.findByTestId("release-card");
    await waitFor(() => expect(store.state.scenarios["release-0.16.0"]?.seenAt).toBeDefined());
    await act(async () => { await tourOf(api).start("terminal-tab-v1"); });
    await waitFor(() => expect(guide()?.getAttribute("data-guide-lesson")).toBe("terminal-tab-v1"));
    expect(screen.queryByTestId("release-card")).toBeNull();
    await act(async () => { await tourOf(api).start("release-0.16.0"); });
    expect(await screen.findByTestId("release-card")).toBeTruthy();
    expect(guide()).toBeNull();
    expect(tourOf(api).ackShown).toHaveBeenCalledOnce();
    expect(store.state.scenarios["terminal-tab-v1"]).toBeUndefined();
  });

  it("takes this release as seen on a first run and shows nothing", async () => {
    const store = { state: DEFAULT_TOUR_STATE, firstRun: true };
    await renderApp({ hasApiKey: false, tourStore: store, appInfo: { ...DEFAULT_APP_INFO, version: "0.16.0" } });
    await waitFor(() => expect(store.state.scenarios["release-0.16.0"]?.seenAt).toBeDefined());
    expect(screen.queryByTestId("release-card")).toBeNull();
  });

  it("opens what's new again from Getting Started", async () => {
    const store = returning();
    store.state = { ...store.state, scenarios: { ...store.state.scenarios, "release-0.16.0": { dismissedAt: "2026-12-13T00:00:00.000Z" } } };
    const { api } = await renderApp({ hasApiKey: true, tourStore: store, appInfo: { ...DEFAULT_APP_INFO, version: "0.16.0" } });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(screen.queryByTestId("release-card")).toBeNull();
    await act(async () => { fireEvent.keyDown(window, { key: "/", code: "Slash", shiftKey: true, ...(/Mac/i.test(navigator.platform) ? { metaKey: true } : { ctrlKey: true }) }); });
    fireEvent.click(await screen.findByTestId("getting-started:whats-new"));
    expect(tourOf(api).start).toHaveBeenCalledWith("release-0.16.0");
    expect(await screen.findByTestId("release-card")).toBeTruthy();
    expect(tourOf(api).claimAutoTip).not.toHaveBeenCalledWith("release-0.16.0");
  });
});
