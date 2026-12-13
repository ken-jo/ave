import "../../../../../test/renderer/setup.js";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { userEvent } from "@testing-library/user-event";
import { DEFAULT_TOUR_STATE, type TourState } from "../../../../shared/tour-contract.js";
import { deferred } from "../../../../__tests__/support/deferred.js";
import { registerOpenModal, registerPendingSurface } from "../../../../components/ui/modal-presence.js";
import { EDITING_QUIET_MS } from "../../onboarding/guide-attention.js";
import { useState } from "react";
import { useGuideHostingBlocker } from "../../onboarding/GuideCue.js";
import type { AutoTipClaimOutcome } from "../../onboarding/auto-tip.js";
import { ReleaseCornerCard, type ReleaseCornerCardProps } from "../ReleaseCornerCard.js";
import { autoTipControls, flushOnboardingWork as flush } from "../../../../../test/renderer/helpers.js";

function Settings({ label }: { label: string }) {
  const [element, setElement] = useState<HTMLElement | null>(null);
  useGuideHostingBlocker(element);
  return <section ref={setElement} aria-label={label}><button type="button">What's new</button></section>;
}

function setup(overrides: Partial<ReleaseCornerCardProps> = {}) {
  const props: ReleaseCornerCardProps = {
    version: "0.16.0",
    launch: "returning",
    tourState: DEFAULT_TOUR_STATE,
    autoReady: true,
    replay: null,
    autoTip: autoTipControls(),
    record: vi.fn(),
    ...overrides,
  };
  const tree = () => (
    <>
      <ReleaseCornerCard {...props} />
      <main><textarea aria-label="composer" /><button type="button">What's new</button></main>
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
    expect(props.autoTip.claim).toHaveBeenCalledExactlyOnceWith("release-0.16.0");
    expect(card()?.textContent).toContain("Ave 0.16.0의 새 기능");
    expect(card()?.querySelectorAll("li")).toHaveLength(5);
    expect(card()?.classList.contains("fixed")).toBe(false);
    expect(document.activeElement).toBe(composer);
    expect(props.autoTip.ackShown).toHaveBeenCalledExactlyOnceWith("test-token");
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
      expect(props.autoTip.claim).not.toHaveBeenCalled();
      expect(card()).toBeNull();
      expect(props.record).not.toHaveBeenCalled();
      cleanup();
    }
  });

  it("takes this release as already seen on a first run, so a new user never gets it later", async () => {
    const { props } = setup({ launch: "first-run" });
    await flush();
    expect(props.autoTip.claim).not.toHaveBeenCalled();
    expect(card()).toBeNull();
    expect(props.record).toHaveBeenCalledExactlyOnceWith("release-0.16.0", "seen");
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
    expect(props.autoTip.claim).not.toHaveBeenCalled();
    update({ autoReady: true });
    await flush();
    expect(props.autoTip.claim).toHaveBeenCalledOnce();
  });

  it("stays closed when the host spends this launch's tip elsewhere", async () => {
    const { props } = setup({ autoTip: autoTipControls(vi.fn(async (): Promise<AutoTipClaimOutcome> => "budget-spent")) });
    await flush();
    expect(props.autoTip.claim).toHaveBeenCalledOnce();
    expect(card()).toBeNull();
    expect(props.record).not.toHaveBeenCalled();
  });

  it("waits for existing blockers and keeps the same card when a decision opens", async () => {
    const hold = registerOpenModal();
    const { props } = setup();
    await flush();
    expect(props.autoTip.claim).not.toHaveBeenCalled();
    act(() => hold());
    await flush();
    const open = card();
    expect(open).not.toBeNull();
    const decision = document.createElement("button");
    document.body.append(decision);
    const second = registerPendingSurface("decision");
    try {
      decision.focus();
      await flush();
      expect(card()).toBe(open);
      expect(document.activeElement).toBe(decision);
    } finally {
      act(second);
    }
    await flush();
    expect(card()).toBe(open);
    expect(props.autoTip.ackShown).toHaveBeenCalledTimes(1);
  });

  it("waits while the window is hidden or the user is typing", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    visibility = "hidden";
    const { props } = setup();
    await flush();
    expect(props.autoTip.claim).not.toHaveBeenCalled();
    act(() => {
      fireEvent.keyDown(window, { key: "a" });
    });
    visibility = "visible";
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await flush();
    expect(props.autoTip.claim).not.toHaveBeenCalled();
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
    expect(props.autoTip.ackShown).toHaveBeenCalledTimes(1);
  });

  it("moves focus into a replay and records it seen on completion before giving focus back", async () => {
    const user = userEvent.setup();
    const invoker = () => screen.getByRole("button", { name: "What's new" });
    const { props, update } = setup({ tourState: settled({ tipsEnabled: false }) });
    await flush();
    expect(card()).toBeNull();
    invoker().focus();
    update({ replay: { seq: 1, scenarioId: "release-0.16.0", invoker: invoker() } });
    await flush();
    expect(card()).not.toBeNull();
    expect(document.activeElement).toBe(screen.getByTestId("release-card:close"));
    await user.tab();
    expect(document.activeElement).toBe(screen.getByTestId("release-card:done"));
    await user.keyboard("{Enter}");
    expect(card()).toBeNull();
    expect(props.autoTip.claim).not.toHaveBeenCalled();
    expect(props.record).toHaveBeenCalledExactlyOnceWith("release-0.16.0", "seen");
    expect(document.activeElement).toBe(invoker());
  });

  it("rechecks editing after an automatic claim resolves", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const claim = deferred<AutoTipClaimOutcome>();
    const { props } = setup({ autoTip: autoTipControls(() => claim.promise) });
    await flush();
    fireEvent.compositionStart(screen.getByLabelText("composer"));
    claim.resolve({ token: "test-token" });
    await flush();
    expect(card()).toBeNull();
    expect(props.record).not.toHaveBeenCalled();
    fireEvent.compositionEnd(screen.getByLabelText("composer"));
    await act(async () => { vi.advanceTimersByTime(EDITING_QUIET_MS); });
    await flush();
    expect(card()).not.toBeNull();
  });

  it("releases a late grant after tips are switched off before paint", async () => {
    const answer = deferred<AutoTipClaimOutcome>();
    const autoTip = autoTipControls(vi.fn(() => answer.promise));
    const { update } = setup({ autoTip });
    await flush();
    expect(autoTip.claim).toHaveBeenCalledOnce();
    update({ tourState: { ...DEFAULT_TOUR_STATE, tipsEnabled: false } });
    await flush();
    await act(async () => answer.resolve({ token: "late-token" }));
    await flush();
    expect(card()).toBeNull();
    expect(autoTip.release).toHaveBeenCalledExactlyOnceWith("late-token");
    expect(autoTip.ackShown).not.toHaveBeenCalled();
  });

  it("releases a mounted card that is displaced before its first painted frame", async () => {
    const frame = vi.spyOn(window, "requestAnimationFrame").mockReturnValue(1);
    const { props, update } = setup();
    await act(async () => {});
    expect(card()).not.toBeNull();
    expect(frame).toHaveBeenCalled();
    expect(props.autoTip.ackShown).not.toHaveBeenCalled();
    update({ otherReplay: true });
    await act(async () => {});
    expect(card()).toBeNull();
    expect(props.autoTip.release).toHaveBeenCalledExactlyOnceWith("test-token");
    expect(props.autoTip.ackShown).not.toHaveBeenCalled();
  });

  it("spends at the first visible rendering opportunity before displacement can release the grant", async () => {
    const frame = vi.spyOn(window, "requestAnimationFrame").mockReturnValue(1);
    const { props, update } = setup();
    await act(async () => {});
    expect(props.autoTip.ackShown).not.toHaveBeenCalled();
    act(() => frame.mock.calls.at(-1)?.[0](0));
    expect(props.autoTip.ackShown).toHaveBeenCalledExactlyOnceWith("test-token");
    update({ otherReplay: true });
    await act(async () => {});
    expect(props.autoTip.release).not.toHaveBeenCalled();
  });

  it("exempts only the invoking Settings pane while replaying", async () => {
    const mount = (replay: ReleaseCornerCardProps["replay"], other: boolean) => (
      <>
        <Settings label="Invoking settings" />
        {other && <Settings label="Other settings" />}
        <ReleaseCornerCard version="0.16.0" launch="returning" tourState={settled()} autoReady
          replay={replay} autoTip={autoTipControls()} record={vi.fn()} />
      </>
    );
    const { rerender } = render(mount(null, true));
    const invoker = within(screen.getByRole("region", { name: "Invoking settings" })).getByRole("button");
    const replay = { seq: 1, scenarioId: "release-0.16.0", invoker } as const;
    rerender(mount(replay, true));
    await flush();
    expect(card()).toBeNull();
    rerender(mount(replay, false));
    await flush();
    expect(card()).not.toBeNull();
    const decision = registerOpenModal();
    try {
      await flush();
      expect(card()).not.toBeNull();
    } finally {
      act(decision);
    }
    await flush();
    expect(card()).not.toBeNull();
  });

  it("defers an explicit replay behind a blocker and while editing after it clears", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const hold = registerOpenModal();
    try {
      const { update } = setup({ tourState: settled() });
      update({ replay: { seq: 1, scenarioId: "release-0.16.0", invoker: null } });
      await flush();
      expect(card()).toBeNull();
      fireEvent.keyDown(screen.getByLabelText("composer"), { key: "a" });
      act(hold);
      await flush();
      expect(card()).toBeNull();
      await act(async () => { vi.advanceTimersByTime(EDITING_QUIET_MS); });
      await flush();
      expect(card()).not.toBeNull();
    } finally {
      act(hold);
    }
  });
});
