import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "../../../../components/ui/tooltip.js";
import { DEFAULT_TOUR_STATE, type TourState } from "../../../../shared/tour-contract.js";
import { GettingStartedContext, type GettingStartedModel } from "../../onboarding/getting-started-context.js";
import { GettingStartedRailButton } from "../../components/sidebar/GettingStartedRailButton.js";
import { GettingStartedTab } from "../GettingStartedTab.js";
import { GUIDE_MILESTONES } from "../../onboarding/getting-started.js";
import { SURFACE_GUIDE_IDS } from "../../onboarding/surface-guides.js";
import { en } from "../../../../i18n/messages/en.js";
import { ko } from "../../../../i18n/messages/ko.js";
import { t } from "../../../../i18n/runtime.js";
import { retiredPluginIdsIn } from "../../../../../scripts/lib/retired-plugin-ids.mjs";

const DONE = { completedAt: "2026-01-01T00:00:00.000Z" };

function model(state: TourState | null, overrides: Partial<GettingStartedModel> = {}): GettingStartedModel {
  return {
    state,
    open: vi.fn(),
    setHidden: vi.fn(async () => true),
    replayWelcome: vi.fn(),
    focusRequestSeq: 0,
    takeFocusRequest: () => false,
    replayGuide: vi.fn(),
    setTipsEnabled: vi.fn(async () => true),
    whatsNew: null,
    ...overrides,
  };
}

function renderTab(guide: GettingStartedModel) {
  return render(
    <TooltipProvider>
      <GettingStartedContext.Provider value={guide}>
        <GettingStartedTab />
      </GettingStartedContext.Provider>
    </TooltipProvider>,
  );
}

afterEach(cleanup);

describe("GettingStartedTab", () => {
  it("lists every milestone with its live completion and progress", () => {
    renderTab(model({ ...DEFAULT_TOUR_STATE, guideMilestones: { "provider-ready": DONE, "first-tool-tab": DONE } }));
    expect(screen.getByTestId("getting-started:progress").textContent).toContain("2");
    const complete = (id: string) => screen.getByTestId(`getting-started:milestone-${id}`).getAttribute("data-complete");
    expect(complete("provider-ready")).toBe("true");
    expect(complete("first-reply")).toBe("false");
    expect(complete("first-tool-tab")).toBe("true");
    expect(complete("first-knowledge-view")).toBe("false");
  });

  it("links each row straight to its surface without completing anything", () => {
    const guide = model(DEFAULT_TOUR_STATE);
    renderTab(guide);
    for (const destination of ["provider", "chat", "terminal", "browser", "work-board", "memory", "document-engine"]) {
      fireEvent.click(screen.getByTestId(`getting-started:open-${destination}`));
      expect(guide.open).toHaveBeenLastCalledWith(destination);
    }
  });

  it("hides and reopens the sidebar entry, and reports a failed save", async () => {
    const setHidden = vi.fn(async () => true);
    const { rerender } = renderTab(model(DEFAULT_TOUR_STATE, { setHidden }));
    const toggle = screen.getByTestId("getting-started:show-in-sidebar");
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(toggle);
    expect(setHidden).toHaveBeenLastCalledWith(true);

    const failing = vi.fn(async () => false);
    rerender(
      <TooltipProvider>
        <GettingStartedContext.Provider value={model({ ...DEFAULT_TOUR_STATE, guideHidden: true }, { setHidden: failing })}>
          <GettingStartedTab />
        </GettingStartedContext.Provider>
      </TooltipProvider>,
    );
    const hidden = screen.getByTestId("getting-started:show-in-sidebar");
    expect(hidden.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(hidden);
    expect(failing).toHaveBeenLastCalledWith(false);
    await waitFor(() => expect(screen.getByRole("alert")).toBeTruthy());
  });

  it("replays Welcome", () => {
    const guide = model(DEFAULT_TOUR_STATE);
    renderTab(guide);
    fireEvent.click(screen.getByTestId("getting-started:replay-welcome"));
    expect(guide.replayWelcome).toHaveBeenCalledTimes(1);
  });

  it("replays the approval help on a read-only sample card that decides nothing", () => {
    const record = vi.fn();
    const decide = vi.fn();
    const markSeen = vi.fn();
    vi.stubGlobal("ave", { userApproval: { record }, approval: { decide }, tour: { markSeen } });
    const guide = model(DEFAULT_TOUR_STATE);
    renderTab(guide);
    expect(screen.queryByTestId("approval-help-sample")).toBeNull();
    fireEvent.click(screen.getByTestId("getting-started:approval-sample"));
    const sample = screen.getByTestId("approval-help-sample");
    expect(within(sample).getByTestId("approval-help-toggle").getAttribute("aria-expanded")).toBe("true");
    expect(within(sample).getAllByTestId("approval-help-scope").length).toBeGreaterThan(0);
    const reviewDetails = sample.querySelector("details");
    expect(reviewDetails?.querySelector("summary")).not.toBeNull();
    expect(reviewDetails?.textContent).toContain("https://example.com/docs");
    const buttons = within(sample).getByTestId("approval-decision-actions").querySelectorAll("button");
    expect(buttons.length).toBeGreaterThan(0);
    for (const button of buttons) {
      expect(button.disabled).toBe(true);
      fireEvent.click(button);
    }
    for (const key of ["a", "d", "Escape", "Enter", " "]) {
      fireEvent.keyDown(sample, { key });
      for (const button of buttons) fireEvent.keyDown(button, { key });
    }
    expect(record).not.toHaveBeenCalled();
    expect(decide).not.toHaveBeenCalled();
    expect(markSeen).not.toHaveBeenCalled();
    expect(guide.open).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it("fails clearly outside its provider", () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(() => render(<GettingStartedTab />)).toThrow(/GettingStartedContext/);
  });
});

describe("GettingStartedRailButton", () => {
  const renderRow = (state: TourState | null, onOpen = vi.fn()) => {
    render(<TooltipProvider><GettingStartedRailButton state={state} current={false} onOpen={onOpen} /></TooltipProvider>);
    return onOpen;
  };

  it("does not count the extra step", () => {
    renderRow({ ...DEFAULT_TOUR_STATE, guideMilestones: { "first-reply": DONE, "model-by-task": DONE } });
    expect(screen.getByTestId("sidebar-getting-started").getAttribute("aria-label")).toBe(t("gettingStarted.railLabel", { completed: "1", total: "4" }));
  });

  it("shows progress and opens the guide", () => {
    const onOpen = renderRow({ ...DEFAULT_TOUR_STATE, guideMilestones: { "first-reply": DONE } });
    const row = screen.getByTestId("sidebar-getting-started");
    expect(row.getAttribute("aria-label")).toContain("1");
    fireEvent.click(row);
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["state is not read yet", null],
    ["the user hid it", { ...DEFAULT_TOUR_STATE, guideHidden: true }],
    ["every milestone but the extra one is complete", {
      ...DEFAULT_TOUR_STATE,
      guideMilestones: { "provider-ready": DONE, "first-reply": DONE, "first-tool-tab": DONE, "first-knowledge-view": DONE },
    }],
  ])("is absent when %s", (_reason, state) => {
    renderRow(state);
    expect(screen.queryByTestId("sidebar-getting-started")).toBeNull();
  });
});

describe("host onboarding stays host-only", () => {
  // Extensions introduce themselves through manifest onboarding; host Welcome and guide copy must not walk a user through a
  // dissolved extension's UI. The ids come from the retired-name gate's one list.
  it("no milestone id or Welcome / Getting Started string names a dissolved extension", () => {
    for (const milestone of GUIDE_MILESTONES) expect(retiredPluginIdsIn(milestone.id)).toEqual([]);
    for (const catalog of [en, ko] as Record<string, string>[]) {
      const copy = Object.entries(catalog).filter(([key]) => key.startsWith("welcomeDialog.") || key.startsWith("gettingStarted."));
      expect(copy.length).toBeGreaterThan(0);
      for (const [, text] of copy) expect(retiredPluginIdsIn(text)).toEqual([]);
    }
  });

  it("keeps no strings for the retired six-step tour", () => {
    for (const catalog of [en, ko]) {
      expect(Object.keys(catalog).filter((key) => key.startsWith("defaultTourScenarios.") || key.startsWith("spotlightTour."))).toEqual([]);
    }
  });

  it("lists every surface guide with a way to open it here", () => {
    const guide = model(DEFAULT_TOUR_STATE);
    renderTab(guide);
    for (const lesson of SURFACE_GUIDE_IDS) {
      const button = screen.getByTestId(`getting-started:guide-${lesson}`);
      fireEvent.click(button);
      expect(guide.replayGuide).toHaveBeenLastCalledWith(lesson, button);
      expect(button.getAttribute("aria-label")).toBeTruthy();
    }
  });

  it("lists this version's release notes with tips off", () => {
    renderTab(model({ ...DEFAULT_TOUR_STATE, tipsEnabled: false }, { whatsNew: "release-0.16.0" }));
    expect(screen.getByRole("heading", { name: "0.16 새 기능" })).toBeTruthy();
    expect(screen.getByText("업무 보드 템플릿")).toBeTruthy();
    cleanup();
    renderTab(model({ ...DEFAULT_TOUR_STATE, tipsEnabled: false }, { whatsNew: "release-0.17.0" }));
    expect(screen.getByRole("heading", { name: "0.17 새 기능" })).toBeTruthy();
    expect(screen.getByText("더 잘 연결되는 MCP 서버")).toBeTruthy();
    cleanup();
    renderTab(model({ ...DEFAULT_TOUR_STATE, tipsEnabled: false }, { whatsNew: "release-0.17.4" }));
    expect(screen.getByRole("heading", { name: "0.17.4 새 기능" })).toBeTruthy();
    expect(screen.getByText("내 컴퓨터끼리 일 맡기기")).toBeTruthy();
    cleanup();
    renderTab(model(DEFAULT_TOUR_STATE));
    expect(screen.queryByRole("heading", { name: "0.16 새 기능" })).toBeNull();
  });

  it("turns automatic guides and tips off and on through the host state, and reports a failed save", async () => {
    const setTipsEnabled = vi.fn(async () => true);
    const { rerender } = renderTab(model(DEFAULT_TOUR_STATE, { setTipsEnabled }));
    const toggle = screen.getByTestId("getting-started:tips-enabled");
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(toggle);
    await waitFor(() => expect(setTipsEnabled).toHaveBeenCalledWith(false));
    const failing = vi.fn(async () => false);
    rerender(
      <TooltipProvider>
        <GettingStartedContext.Provider value={model({ ...DEFAULT_TOUR_STATE, tipsEnabled: false }, { setTipsEnabled: failing })}>
          <GettingStartedTab />
        </GettingStartedContext.Provider>
      </TooltipProvider>,
    );
    expect(screen.getByTestId("getting-started:tips-enabled").getAttribute("aria-checked")).toBe("false");
    fireEvent.click(screen.getByTestId("getting-started:tips-enabled"));
    await waitFor(() => expect(screen.getByTestId("getting-started:tips-save-failed")).toBeTruthy());
  });
});
