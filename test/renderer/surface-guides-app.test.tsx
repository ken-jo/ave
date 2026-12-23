import { triggerIntersection } from "./setup.js";
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { Mock } from "vitest";
import { userEvent } from "@testing-library/user-event";
import { renderApp } from "./render-app.js";
import { makeMockAveApi, DEFAULT_APP_INFO, MOCK_DEFAULT_SETTINGS } from "./mock-ave-api.js";
import { clickSidebarNavRow, openSurfaceGuide, tourOf } from "./helpers.js";
import { deferred } from "../../src/__tests__/support/deferred.js";
import { DEFAULT_TOUR_STATE, type TourState } from "../../src/shared/tour-contract.js";


import { useState } from "react";
import { NotificationBell } from "../../src/ui/renderer/components/NotificationBell.js";
import { ReleaseNotice } from "../../src/ui/renderer/components/ReleaseNotice.js";
import { NotificationHistoryContext } from "../../src/ui/renderer/context/NotificationHistoryContext.js";
import { createNotificationHistory } from "../../src/ui/renderer/notification-history.js";
import { useOnboardingTourController } from "../../src/ui/renderer/hooks/use-onboarding-tour-controller.js";

function SecondWindowInbox({ api }: { api: Parameters<typeof useOnboardingTourController>[0] }) {
  const tour = useOnboardingTourController(api);
  const [history] = useState(createNotificationHistory);
  return (
    <NotificationHistoryContext.Provider value={history}>
      <ReleaseNotice scenarioId={tour.releaseNotice} onOpen={tour.markReleaseSeen} onDismiss={tour.markReleaseSeen} />
      <NotificationBell history={history} />
    </NotificationHistoryContext.Provider>
  );
}

const UNREAD = { name: /알림 1개$/ };
const RELEASE_ROW = '[data-notice-id="release-notes"]';
const releaseRow = () => document.querySelector<HTMLElement>(RELEASE_ROW);
async function openInbox(root: HTMLElement = document.body) {
  fireEvent.click(await within(root).findByRole("button", UNREAD));
  await waitFor(() => expect(releaseRow()).toHaveTextContent("0.16 새 기능"));
  return within(releaseRow() as HTMLElement);
}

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
  it("spends this launch's tip on Welcome, then offers the Terminal guide next launch", async () => {
    const store = { state: DEFAULT_TOUR_STATE, firstRun: true };
    const first = await renderApp({ hasApiKey: false, terminal: true, tourStore: store });
    const skip = await screen.findByTestId("welcome-dialog:skip");
    expect.soft(tourOf(first.api).claimAutoTip).toHaveBeenCalledExactlyOnceWith("welcome-v1");
    expect.soft(tourOf(first.api).ackShown).toHaveBeenCalledOnce();
    fireEvent.click(skip);
    await waitFor(() => expect(store.state.scenarios["welcome-v1"]?.dismissedAt).toBeDefined());
    await clickSidebarNavRow("features", "sidebar-terminal");
    await waitFor(() => expect(tourOf(first.api).claimAutoTip).toHaveBeenCalledWith("terminal-tab-v1"));
    expect(guide()).toBeNull();
    expect(store.state.scenarios["terminal-tab-v1"]).toBeUndefined();
    first.unmount();

    const next = await renderApp({ terminal: true, tourStore: { state: store.state } });
    await clickSidebarNavRow("features", "sidebar-terminal");
    await waitFor(() => expect(guide()?.getAttribute("data-guide-lesson")).toBe("terminal-tab-v1"));
    expect(tourOf(next.api).claimAutoTip).toHaveBeenCalledExactlyOnceWith("terminal-tab-v1");
  });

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

  it("lists the upgrade as unread news in both windows and opening it records seen across them", async () => {
    const tourStore = returning();
    const version = deferred<unknown>();
    const first = await renderApp({ hasApiKey: true, tourStore, appInfo: version.promise });
    expect(within(first.container).queryByRole("button", UNREAD)).toBeNull();
    const appInfo = { ...DEFAULT_APP_INFO, version: "0.16.0" };
    await act(async () => version.resolve(appInfo));
    const { api: secondApi } = makeMockAveApi({ hasApiKey: true, tourStore, appInfo });
    const second = render(<SecondWindowInbox api={secondApi as never} />);
    expect(await within(second.container).findByRole("button", UNREAD)).toBeTruthy();
    // News: a dot, never the number, and nothing on screen until the inbox is opened.
    expect(within(first.container).queryByTestId("notification-bell-count")).toBeNull();
    expect(within(first.container).queryByTestId("status-toast")).toBeNull();
    const row = await openInbox(first.container);
    expect(tourStore.state.scenarios["release-0.16.0"]).toBeUndefined();
    const button = row.getByRole("button", { name: "새 기능 보기" });
    const scroll = vi.spyOn(Element.prototype, "scrollIntoView");
    await userEvent.setup().click(button);
    expect(await within(first.container).findByRole("heading", { name: "0.16 새 기능" })).toBeTruthy();
    const section = first.container.querySelector('[data-settings-section="getting-started-release-notes"]');
    if (!section) throw new Error("Missing release notes section");
    await waitFor(() => expect(document.activeElement).toBe(section));
    expect(scroll.mock.contexts).toContain(section);
    expect(tourOf(first.api).markSeen).not.toHaveBeenCalled();
    act(() => { expect(triggerIntersection(section)).toBeGreaterThan(0); });
    expect(tourOf(first.api).markSeen).toHaveBeenCalledExactlyOnceWith("release-0.16.0");
    await waitFor(() => expect(tourStore.state.scenarios["release-0.16.0"]?.seenAt).toBeDefined());
    await waitFor(() => expect(within(second.container).queryByRole("button", UNREAD)).toBeNull());
    fireEvent.click(within(first.container).getByTestId("notification-bell"));
    await screen.findByTestId("notification-center");
    expect(releaseRow()).toBeNull();
    expect(tourOf(first.api).claimAutoTip).not.toHaveBeenCalled();
    expect(tourOf(secondApi).claimAutoTip).not.toHaveBeenCalled();
  });

  it.each(["modified", "search"] as const)("clears the %s Settings filter and waits for visible release notes", async (filter) => {
    const user = userEvent.setup();
    const { api } = await renderApp({ hasApiKey: true, tourStore: returning(), appInfo: { ...DEFAULT_APP_INFO, version: "0.16.0" } });
    await act(async () => {
      fireEvent.keyDown(window, { key: "/", code: "Slash", shiftKey: true, ...(/Mac/i.test(navigator.platform) ? { metaKey: true } : { ctrlKey: true }) });
    });
    const search = await screen.findByRole("searchbox", { name: "설정 검색" });
    const modified = screen.getByRole("button", { name: "변경한 설정" });
    if (filter === "modified") {
      await user.click(modified);
      expect(modified).toHaveAttribute("aria-pressed", "true");
    } else {
      fireEvent.change(search, { target: { value: "unrelated search" } });
      expect(search).toHaveValue("unrelated search");
    }
    const open = (await openInbox()).getByRole("button", { name: "새 기능 보기" });
    open.focus();
    expect(open).toHaveFocus();
    await user.keyboard("{Enter}");
    await waitFor(() => {
      expect(screen.getByRole("searchbox", { name: "설정 검색" })).toHaveValue("");
      expect(screen.getByRole("button", { name: "변경한 설정" })).toHaveAttribute("aria-pressed", "false");
    });
    const section = (await screen.findByRole("heading", { name: "0.16 새 기능" })).closest("section");
    if (!section) throw new Error("Missing release notes section");
    await waitFor(() => expect(section).toHaveFocus());
    act(() => { triggerIntersection(section, false); });
    expect(tourOf(api).markSeen).not.toHaveBeenCalled();
    act(() => { expect(triggerIntersection(section)).toBeGreaterThan(0); });
    await waitFor(() => expect(tourOf(api).markSeen).toHaveBeenCalledExactlyOnceWith("release-0.16.0"));
  });

  it.each(["row", "all"] as const)("records the release as seen when the user clears it (%s), without opening Settings", async (clear) => {
    const tourStore = returning();
    const { api } = await renderApp({ hasApiKey: true, tourStore, appInfo: { ...DEFAULT_APP_INFO, version: "0.16.0" } });
    const user = userEvent.setup();
    const row = await openInbox();
    const target = clear === "row" ? row.getByTestId("notification-history-clear") : screen.getByTestId("notification-history-clear-all");
    target.focus();
    await user.keyboard(" ");
    await waitFor(() => expect(tourStore.state.scenarios["release-0.16.0"]?.seenAt).toBeDefined());
    expect(tourOf(api).markSeen).toHaveBeenCalledExactlyOnceWith("release-0.16.0");
    expect(releaseRow()).toBeNull();
    expect(screen.queryByRole("heading", { name: "0.16 새 기능" })).toBeNull();
  });

  it("reading the inbox alone does not record it: the next start lists it again, and not once it was cleared", async () => {
    const tourStore = returning();
    const appInfo = { ...DEFAULT_APP_INFO, version: "0.16.0" };
    const start = () => render(<SecondWindowInbox api={makeMockAveApi({ hasApiKey: true, tourStore, appInfo }).api as never} />);
    const first = start();
    await openInbox();
    first.unmount();
    expect(tourStore.state.scenarios["release-0.16.0"]).toBeUndefined();
    const second = start();
    const row = await openInbox();
    fireEvent.click(row.getByTestId("notification-history-clear"));
    await waitFor(() => expect(tourStore.state.scenarios["release-0.16.0"]?.seenAt).toBeDefined());
    second.unmount();
    const api = makeMockAveApi({ hasApiKey: true, tourStore, appInfo }).api;
    render(<SecondWindowInbox api={api as never} />);
    await waitFor(() => expect(tourOf(api).getState).toHaveBeenCalled());
    await act(async () => { await Promise.resolve(); });
    expect(screen.queryByRole("button", UNREAD)).toBeNull();
  });

  it("removes the entry when tips turn off, without recording it, and keeps the notes in Getting Started", async () => {
    const tourStore = returning();
    const { api } = await renderApp({ hasApiKey: true, tourStore, appInfo: { ...DEFAULT_APP_INFO, version: "0.16.0" } });
    await openInbox();
    await act(async () => { await tourOf(api).setTipsEnabled(false); });
    expect(releaseRow()).toBeNull();
    expect(tourStore.state.scenarios["release-0.16.0"]).toBeUndefined();
    await act(async () => { fireEvent.keyDown(window, { key: "/", code: "Slash", shiftKey: true, ...(/Mac/i.test(navigator.platform) ? { metaKey: true } : { ctrlKey: true }) }); });
    expect(await screen.findByRole("heading", { name: "0.16 새 기능" })).toBeTruthy();
  });

  it("lists the release even after Terminal takes the automatic slot", async () => {
    const version = deferred<unknown>();
    const { api } = await renderApp({
      hasApiKey: true, terminal: true, tourStore: returning(), appInfo: version.promise,
      settings: { ...MOCK_DEFAULT_SETTINGS, system: { closeBehavior: "hide-to-tray", mainLayout: splitLayout("group-2") } },
    });
    await waitFor(() => expect(tourOf(api).ackShown).toHaveBeenCalledOnce());
    await act(async () => version.resolve({ ...DEFAULT_APP_INFO, version: "0.16.0" }));
    expect(await screen.findByRole("button", UNREAD)).toBeTruthy();
    expect(tourOf(api).claimAutoTip).toHaveBeenCalledExactlyOnceWith("terminal-tab-v1");
    expect(guide()).not.toBeNull();
  });

  it("takes this release as seen on a first run and skips the entry", async () => {
    const store = { state: DEFAULT_TOUR_STATE, firstRun: true };
    await renderApp({ hasApiKey: false, tourStore: store, appInfo: { ...DEFAULT_APP_INFO, version: "0.16.0" } });
    await waitFor(() => expect(store.state.scenarios["release-0.16.0"]?.seenAt).toBeDefined());
    expect(screen.queryByRole("button", UNREAD)).toBeNull();
  });
});
