import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_TOUR_STATE, type ReleaseScenarioId, type TourState } from "../../../../shared/tour-contract.js";
import { registerOpenModal } from "../../../../components/ui/modal-presence.js";
import { EDITING_QUIET_MS } from "../../onboarding/guide-attention.js";
import type { AutoTipClaimOutcome } from "../../onboarding/surface-guides.js";
import { ReleaseCornerCard, type ReleaseCornerCardProps } from "../ReleaseCornerCard.js";
import { flushOnboardingWork as flush } from "../../../../../test/renderer/helpers.js";

function setup(overrides: Partial<ReleaseCornerCardProps> = {}) {
  const props: ReleaseCornerCardProps = {
    version: "0.16.0",
    launch: "returning",
    tourState: DEFAULT_TOUR_STATE,
    autoReady: true,
    replay: null,
    claim: vi.fn(async (_id: ReleaseScenarioId): Promise<AutoTipClaimOutcome> => "granted"),
    record: vi.fn(),
    onAutoResolved: vi.fn(),
    ...overrides,
  };
  const tree = () => (
    <>
      <main><textarea aria-label="composer" /><button type="button">What's new</button></main>
      <ReleaseCornerCard {...props} />
    </>
  );
  const view = render(tree());
  return {
    props,
    update: (next: Partial<ReleaseCornerCardProps>) => {
      Object.assign(props, next);
      view.rerender(tree());
    },
  };
}

const card = () => screen.queryByTestId("release-card");
const seenAt = "2026-12-01T00:00:00.000Z";
const settled = (patch: Partial<TourState> = {}): TourState => ({
  ...DEFAULT_TOUR_STATE,
  scenarios: { "release-0.16.0": { seenAt } },
  ...patch,
});


let visibility: DocumentVisibilityState;

beforeEach(() => {
  visibility = "visible";
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

describe("ReleaseCornerCard", () => {
  it("opens once for a returning user, without taking focus, and records it seen when drawn", async () => {
    const { props } = setup();
    const composer = screen.getByLabelText("composer");
    composer.focus();
    await flush();
    expect(props.claim).toHaveBeenCalledExactlyOnceWith("release-0.16.0");
    expect(card()?.textContent).toContain("Ave 0.16.0의 새 기능");
    expect(card()?.querySelectorAll("li")).toHaveLength(5);
    expect(document.activeElement).toBe(composer);
    expect(props.record).toHaveBeenCalledExactlyOnceWith("release-0.16.0", "seen");
    expect(props.onAutoResolved).toHaveBeenCalled();
    expect(screen.getByTestId("release-card:announcer").textContent).toBe("Ave 0.16.0의 새 기능");
  });

  it("does nothing on its own when tips are off, it was already seen, or this version has no card", async () => {
    for (const overrides of [
      { tourState: { ...DEFAULT_TOUR_STATE, tipsEnabled: false } },
      { tourState: settled() },
      { version: "0.0.0-test" },
      { launch: "other" as const },
    ]) {
      const { props } = setup(overrides);
      await flush();
      expect(props.claim).not.toHaveBeenCalled();
      expect(card()).toBeNull();
      expect(props.record).not.toHaveBeenCalled();
      expect(props.onAutoResolved).toHaveBeenCalled();
      cleanup();
    }
  });

  it("takes this release as already seen on a first run, so a new user never gets it later", async () => {
    const { props } = setup({ launch: "first-run" });
    await flush();
    expect(props.claim).not.toHaveBeenCalled();
    expect(card()).toBeNull();
    expect(props.record).toHaveBeenCalledExactlyOnceWith("release-0.16.0", "seen");
    expect(props.onAutoResolved).toHaveBeenCalled();
  });

  it("waits for the host state, the app version and Welcome before it decides", async () => {
    const { props, update } = setup({ tourState: null, version: undefined, launch: null, autoReady: false });
    await flush();
    update({ tourState: DEFAULT_TOUR_STATE });
    await flush();
    update({ version: "0.16.0" });
    await flush();
    update({ launch: "returning" });
    await flush();
    expect(props.claim).not.toHaveBeenCalled();
    expect(props.onAutoResolved).not.toHaveBeenCalled();
    update({ autoReady: true });
    await flush();
    expect(props.claim).toHaveBeenCalledOnce();
  });

  it("stays closed when the host spends this launch's tip elsewhere", async () => {
    const { props } = setup({ claim: vi.fn(async (): Promise<AutoTipClaimOutcome> => "budget-spent") });
    await flush();
    expect(props.claim).toHaveBeenCalledOnce();
    expect(card()).toBeNull();
    expect(props.record).not.toHaveBeenCalled();
    expect(props.onAutoResolved).toHaveBeenCalled();
  });

  it("waits behind anything in the onboarding blocker registry and steps aside for one opened over it", async () => {
    const hold = registerOpenModal();
    const { props } = setup();
    await flush();
    expect(props.claim).not.toHaveBeenCalled();
    act(() => hold());
    await flush();
    expect(card()).not.toBeNull();
    const second = registerOpenModal();
    await flush();
    expect(card()).toBeNull();
    act(() => second());
    await flush();
    expect(card()).not.toBeNull();
    expect(props.record).toHaveBeenCalledTimes(1);
  });

  it("waits while the window is hidden or the user is typing", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    visibility = "hidden";
    const { props } = setup();
    await flush();
    expect(props.claim).not.toHaveBeenCalled();
    act(() => {
      fireEvent.keyDown(window, { key: "a" });
    });
    visibility = "visible";
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await flush();
    expect(props.claim).not.toHaveBeenCalled();
    await act(async () => {
      vi.advanceTimersByTime(EDITING_QUIET_MS + 10);
    });
    await flush();
    expect(card()).not.toBeNull();
  });

  it("closes with Escape only when focus is inside it and no IME is composing", async () => {
    const { props } = setup();
    await flush();
    fireEvent.keyDown(screen.getByLabelText("composer"), { key: "Escape" });
    expect(card()).not.toBeNull();
    const close = screen.getByTestId("release-card:close");
    close.focus();
    fireEvent.keyDown(close, { key: "Escape", isComposing: true });
    expect(card()).not.toBeNull();
    fireEvent.keyDown(close, { key: "Escape" });
    expect(card()).toBeNull();
    expect(props.record).toHaveBeenLastCalledWith("release-0.16.0", "dismiss");
  });

  it("records the close button as dismissed and Got it as completed", async () => {
    const first = setup();
    await flush();
    fireEvent.click(screen.getByTestId("release-card:close"));
    expect(first.props.record).toHaveBeenLastCalledWith("release-0.16.0", "dismiss");
    cleanup();
    const second = setup();
    await flush();
    fireEvent.click(screen.getByTestId("release-card:done"));
    expect(card()).toBeNull();
    expect(second.props.record).toHaveBeenLastCalledWith("release-0.16.0", "complete");
  });

  it("closes an automatic card when tips are turned off", async () => {
    const { props, update } = setup();
    await flush();
    expect(card()).not.toBeNull();
    update({ tourState: { ...DEFAULT_TOUR_STATE, tipsEnabled: false } });
    await flush();
    expect(card()).toBeNull();
    expect(props.record).toHaveBeenCalledTimes(1);
  });

  it("opens on request whatever was seen or switched off, records nothing and gives focus back", async () => {
    const invoker = () => screen.getByRole("button", { name: "What's new" });
    const { props, update } = setup({ tourState: settled({ tipsEnabled: false }) });
    await flush();
    expect(card()).toBeNull();
    invoker().focus();
    update({ replay: { seq: 1, scenarioId: "release-0.16.0", invoker: invoker() } });
    await flush();
    expect(card()).not.toBeNull();
    expect(document.activeElement).toBe(invoker());
    screen.getByTestId("release-card:done").focus();
    fireEvent.click(screen.getByTestId("release-card:done"));
    expect(card()).toBeNull();
    expect(props.claim).not.toHaveBeenCalled();
    expect(props.record).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(invoker());
  });

  it("opens on request even while a surface such as Settings is in the blocker registry", async () => {
    const hold = registerOpenModal();
    try {
      const { update } = setup({ tourState: settled() });
      update({ replay: { seq: 1, scenarioId: "release-0.16.0", invoker: null } });
      await flush();
      expect(card()).not.toBeNull();
    } finally {
      act(() => hold());
    }
  });
});
