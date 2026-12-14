import "../../../../../test/renderer/setup.js";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import { DEFAULT_TOUR_STATE } from "../../../../shared/tour-contract.js";
import { makeMockAveApi } from "../../../../../test/renderer/mock-ave-api.js";
import { autoTipControls, openSurfaceGuide, withApprovalSurface } from "../../../../../test/renderer/helpers.js";
import type { AveApi } from "../../types.js";
import { GuideCue, useGuideHostingBlocker } from "../../onboarding/GuideCue.js";
import type { SurfaceGuideId } from "../../onboarding/surface-guides.js";
import { SurfaceGuideHost } from "../SurfaceGuide.js";
import { WorkBoardPanel } from "../WorkBoardPanel.js";
import { MemorySearchPanel } from "../MemorySearchPanel.js";
import { GitMarketplaceTab } from "../../tabs/git-marketplace/GitMarketplaceTab.js";
import { fakeMarketplace } from "../../tabs/git-marketplace/__tests__/fixtures.js";

/** jsdom draws nothing: an element has a box unless it, or an ancestor, is `hidden` by attribute or by Tailwind class. */
function stubLayout() {
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const none = this.closest("[hidden], .hidden") !== null;
    const size = none ? 0 : 100;
    return { x: 0, y: 0, top: 0, left: 0, right: size, bottom: size, width: size, height: size, toJSON: () => ({}) } as DOMRect;
  });
}

function renderSurface(lesson: SurfaceGuideId, surface: ReactNode, options: { insideBlocker?: boolean } = {}) {
  const record = vi.fn();
  const claim = vi.fn(async () => ({ token: "test-token" }));
  render(withApprovalSurface(
    <>
      <div>
        <GuideCue lesson={lesson} shown surfaceKey={lesson} insideBlocker={options.insideBlocker ?? false} />
        {surface}
      </div>
      <SurfaceGuideHost tourState={DEFAULT_TOUR_STATE} autoReady replay={null} autoTip={autoTipControls(claim)} record={record} onOpenDestination={vi.fn()} />
    </>,
  ));
  return { record, claim };
}

const guide = openSurfaceGuide;

/** Holds the onboarding blocker registry the way the Settings pane does while it is shown. */
function SettingsSurface({ children }: { children: ReactNode }) {
  useGuideHostingBlocker();
  return <>{children}</>;
}
const target = () => guide()?.getAttribute("data-guide-target");

async function settle() {
  await act(async () => {
    for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

beforeEach(() => {
  stubLayout();
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("surface guides on the real surfaces", () => {
  const project = { projectRoot: "/work/checkout", projectName: "checkout" };

  it("teaches a wide Work Board from its lane headings", async () => {
    const { api } = makeMockAveApi();
    renderSurface("work-board-v1", <WorkBoardPanel api={api as unknown as AveApi} project={project} />);
    await settle();
    expect(guide()?.getAttribute("data-guide-lesson")).toBe("work-board-v1");
    expect(target()).toBe("work-board-statuses");
    expect(screen.getByTestId("work-board-column-planned").contains(document.querySelector('[data-guide-anchor="work-board-statuses"]'))).toBe(true);
    fireEvent.click(screen.getByTestId("surface-guide:next"));
    await settle();
    expect(target()).toBe("work-board-review");
    const reviewAnchor = screen.getByTestId("work-board-column-review").querySelector('[data-guide-anchor="work-board-review"]');
    expect(reviewAnchor).not.toBeNull();
  });

  it("teaches a narrow Work Board from its status tabs and its approvals tabs", async () => {
    const observers: ResizeObserverCallback[] = [];
    vi.stubGlobal("ResizeObserver", class {
      constructor(callback: ResizeObserverCallback) { observers.push(callback); }
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    const { api } = makeMockAveApi();
    renderSurface("work-board-v1", <WorkBoardPanel api={api as unknown as AveApi} project={project} />);
    await act(async () => {
      for (const callback of observers) callback([{ contentRect: { width: 640 } } as ResizeObserverEntry], {} as ResizeObserver);
    });
    await settle();
    expect(screen.getByTestId("work-board-columns").getAttribute("data-layout")).toBe("tabs");
    expect(target()).toBe("work-board-statuses");
    expect(document.querySelector('[data-guide-anchor="work-board-statuses"][data-testid="work-board-status-tabs"]')).not.toBeNull();
    fireEvent.click(screen.getByTestId("surface-guide:next"));
    await settle();
    expect(target()).toBe("work-board-review");
    expect(screen.getByTestId("work-board-tabs").getAttribute("data-guide-anchor")).toBe("work-board-review");
  });

  it("teaches Marketplace from its own catalog controls even when the catalog is unavailable", async () => {
    const fake = fakeMarketplace();
    fake.market.listCatalog.mockResolvedValue({ ok: false, code: "unavailable", message: "The catalog could not be reached." });
    const { api } = makeMockAveApi();
    Object.assign(api, { gitMarketplace: fake.market, gitRuntime: fake.gitRuntime });
    // Marketplace lives in Settings, which holds its own place in the onboarding blocker registry while it is shown.
    renderSurface("marketplace-v1", (
      <SettingsSurface>
        <GitMarketplaceTab api={api as unknown as AveApi} onOpenMcpSettings={vi.fn()} onOpenPluginSettings={vi.fn()} />
      </SettingsSurface>
    ), { insideBlocker: true });
    await settle();
    expect(screen.getByTestId("git-marketplace:error")).toBeTruthy();
    expect(target()).toBe("marketplace-search");
    fireEvent.click(screen.getByTestId("surface-guide:next"));
    await settle();
    expect(target()).toBe("marketplace-installed");
  });

  it("points Memory's search step at the real search field once Search and manage is open", async () => {
    const { api } = makeMockAveApi();
    Object.assign(api, {
      memoryGetIndex: vi.fn(async () => ""),
      memoryGetSummaries: vi.fn(async () => ({ ok: true, notes: [], entries: [], scopeCounts: { project: 0, global: 0, defaultProject: 0, defaultProjectApplicable: false } })),
      memoryListSessions: vi.fn(async () => []),
    });
    renderSurface("memory-v1", <MemorySearchPanel api={api as unknown as AveApi} onAskAveToFix={vi.fn(async () => true)} />);
    await settle();
    expect(target()).toBe("memory-search");
    expect(document.querySelector('[data-guide-anchor="memory-search"]')?.tagName).toBe("INPUT");
  });
});
