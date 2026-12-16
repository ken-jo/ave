import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import { DEFAULT_TOUR_STATE, type TourState } from "../../../../shared/tour-contract.js";
import { getOnboardingBlockerCount, registerOpenModal } from "../../../../components/ui/modal-presence.js";
import { GuideCue, useGuideHostingBlocker } from "../../onboarding/GuideCue.js";
import { guideAnchor, type GuideReplayRequest } from "../../onboarding/surface-guides.js";
import type { AutoTipClaimOutcome } from "../../onboarding/auto-tip.js";
import { EDITING_QUIET_MS } from "../../onboarding/guide-attention.js";
import {
  GUIDE_STALE_GRACE_MS,
  SurfaceGuideHost,
  type SurfaceGuideHostProps,
} from "../SurfaceGuide.js";
import { WEB_SURFACE_LAYER_Z } from "../WebSurfaceLayer.js";
import { autoTipControls, flushOnboardingWork as flush } from "../../../../../test/renderer/helpers.js";

/** jsdom draws nothing; an element is on screen unless it or an ancestor says `data-box="none"`. */
function stubLayout() {
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const hidden = this.closest("[data-box='none']") !== null;
    return { x: 0, y: 0, top: 0, left: 0, right: hidden ? 0 : 120, bottom: hidden ? 0 : 24, width: hidden ? 0 : 120, height: hidden ? 0 : 24, toJSON: () => ({}) } as DOMRect;
  });
}

function TerminalPane({ surfaceKey = "term-1", shown = true, anchors = true, blocks = true }: {
  surfaceKey?: string; shown?: boolean; anchors?: boolean; blocks?: boolean;
}) {
  return (
    <div data-testid={`pane-${surfaceKey}`}>
      <GuideCue lesson="terminal-tab-v1" shown={shown} surfaceKey={surfaceKey} />
      {anchors ? <span {...guideAnchor("terminal-access")} data-testid={`access-${surfaceKey}`}>Host</span> : null}
      {blocks ? <span {...guideAnchor("terminal-blocks")}>Blocks</span> : null}
      <textarea aria-label="terminal input" />
    </div>
  );
}

/** A pane that holds the onboarding blocker registry the way Settings does while it is shown. */
function SettingsSurface() {
  useGuideHostingBlocker();
  return <section aria-label="settings" />;
}

function MemoryPane({ search }: { search: boolean }) {
  return (
    <div>
      <GuideCue lesson="memory-v1" shown surfaceKey="memory:main" />
      <span {...guideAnchor("memory-views")}>Views</span>
      <span {...guideAnchor("memory-manage")}>Search and manage</span>
      {search ? <input {...guideAnchor("memory-search")} aria-label="search memories" /> : null}
    </div>
  );
}

function setup(overrides: Partial<SurfaceGuideHostProps> = {}, children: ReactNode = <TerminalPane />) {
  const props: SurfaceGuideHostProps = {
    tourState: DEFAULT_TOUR_STATE,
    autoReady: true,
    replay: null,
    autoTip: autoTipControls(),
    record: vi.fn(),
    onOpenDestination: vi.fn(),
    ...overrides,
  };
  let content: ReactNode = children;
  const tree = () => (
    <>
      <main>{content}</main>
      <SurfaceGuideHost {...props} />
    </>
  );
  const view = render(tree());
  return {
    props,
    update: (next: Partial<SurfaceGuideHostProps>) => {
      Object.assign(props, next);
      view.rerender(tree());
    },
    setContent: (next: ReactNode) => {
      content = next;
      view.rerender(tree());
    },
  };
}

const guide = () => screen.queryByTestId("surface-guide");


let visibility: DocumentVisibilityState;

beforeEach(() => {
  stubLayout();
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

describe("SurfaceGuideHost", () => {
  it("opens beside the focused surface's chrome without taking focus, and records it seen when drawn", async () => {
    const { props } = setup();
    const terminal = screen.getByLabelText("terminal input");
    terminal.focus();
    await flush();
    expect(props.autoTip.claim).toHaveBeenCalledExactlyOnceWith("terminal-tab-v1");
    expect(guide()?.getAttribute("data-guide-lesson")).toBe("terminal-tab-v1");
    expect(guide()?.getAttribute("role")).toBe("dialog");
    expect(guide()?.textContent).toContain("이 터미널이 실행되는 곳");
    // A focused terminal is not editing, and the guide leaves the focus where the user put it.
    expect(document.activeElement).toBe(terminal);
    expect(props.autoTip.ackShown).toHaveBeenCalledExactlyOnceWith("test-token");
    expect(screen.getByTestId("surface-guide:announcer")?.textContent).toContain("이 터미널이 실행되는 곳");
  });

  it("portals to the body at the callout layer", async () => {
    setup();
    await flush();
    const content = guide();
    if (!content) throw new Error("the guide did not open");
    expect(screen.getByTestId("pane-term-1").contains(content)).toBe(false);
    const portal = content.closest("[data-radix-popper-content-wrapper]") ?? content;
    expect(portal.parentElement?.parentElement).toBe(document.body);
    expect(portal.parentElement?.classList.contains("pointer-events-none")).toBe(true);
    expect(content.classList.contains("pointer-events-auto")).toBe(true);
    expect(content.className).toMatch(/\bz-50\b/);
    expect(WEB_SURFACE_LAYER_Z).toBeLessThan(50);
  });

  it("waits for Welcome to settle and the host state, and respects the tips switch", async () => {
    const { props, update } = setup({ autoReady: false, tourState: null });
    await flush();
    update({ tourState: DEFAULT_TOUR_STATE });
    await flush();
    update({ tourState: { ...DEFAULT_TOUR_STATE, tipsEnabled: false }, autoReady: true });
    await flush();
    expect(props.autoTip.claim).not.toHaveBeenCalled();
    expect(guide()).toBeNull();
    update({ tourState: DEFAULT_TOUR_STATE });
    await flush();
    expect(guide()).not.toBeNull();
  });

  it("skips a lesson the user has already seen", async () => {
    const seen: TourState = { ...DEFAULT_TOUR_STATE, scenarios: { "terminal-tab-v1": { seenAt: "2026-12-01T00:00:00.000Z" } } };
    const { props } = setup({ tourState: seen });
    await flush();
    expect(props.autoTip.claim).not.toHaveBeenCalled();
    expect(guide()).toBeNull();
  });

  it("waits for an anchor that arrives later instead of pointing at nothing", async () => {
    const { props, setContent } = setup({}, <TerminalPane anchors={false} blocks={false} />);
    await flush();
    expect(props.autoTip.claim).not.toHaveBeenCalled();
    setContent(<TerminalPane />);
    await flush();
    expect(guide()?.textContent).toContain("이 터미널이 실행되는 곳");
  });

  it("holds while its anchor is detached and comes back without counting a second showing", async () => {
    const { props, setContent } = setup();
    await flush();
    expect(guide()).not.toBeNull();
    setContent(<TerminalPane anchors={false} />);
    await flush();
    expect(guide()).toBeNull();
    setContent(<TerminalPane />);
    await flush();
    expect(guide()?.textContent).toContain("이 터미널이 실행되는 곳");
    expect(props.autoTip.ackShown).toHaveBeenCalledExactlyOnceWith("test-token");
  });

  it("follows its surface to another pane and drops a guide whose surface left", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { props, setContent } = setup({}, <div data-testid="left"><TerminalPane /></div>);
    await flush();
    expect(guide()).not.toBeNull();
    // The tab moves: its old pane unmounts and a new one mounts with the same surface.
    setContent(<section data-testid="right"><TerminalPane /></section>);
    await flush();
    expect(guide()).not.toBeNull();
    expect(screen.getByTestId("right").contains(screen.getByTestId("access-term-1"))).toBe(true);
    // The tab leaves the front: the guide goes after the grace period and records nothing more.
    setContent(<TerminalPane shown={false} />);
    await flush();
    await act(async () => {
      vi.advanceTimersByTime(GUIDE_STALE_GRACE_MS + 10);
    });
    await flush();
    expect(guide()).toBeNull();
    expect(props.autoTip.ackShown).toHaveBeenCalledExactlyOnceWith("test-token");
  });

  it("drops a request whose surface changed while the host was deciding", async () => {
    let grant!: (outcome: AutoTipClaimOutcome) => void;
    const claim = vi.fn(() => new Promise<AutoTipClaimOutcome>((resolve) => { grant = resolve; }));
    const { setContent, props } = setup({ autoTip: autoTipControls(claim) });
    await flush();
    setContent(<TerminalPane shown={false} />);
    await act(async () => grant({ token: "test-token" }));
    await flush();
    expect(guide()).toBeNull();
    expect(props.autoTip.release).toHaveBeenCalledExactlyOnceWith("test-token");
    expect(props.autoTip.ackShown).not.toHaveBeenCalled();
    expect(props.record).not.toHaveBeenCalled();
  });

  it("defers behind a modal and holds an open guide while one is up", async () => {
    let release = registerOpenModal();
    const { props } = setup();
    await flush();
    expect(props.autoTip.claim).not.toHaveBeenCalled();
    act(() => release());
    await flush();
    expect(guide()).not.toBeNull();
    release = registerOpenModal();
    await flush();
    expect(guide()).toBeNull();
    act(() => release());
    await flush();
    expect(guide()).not.toBeNull();
    expect(props.autoTip.ackShown).toHaveBeenCalledTimes(1);
  });

  it("waits while the window is hidden or the user is composing or typing", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    visibility = "hidden";
    const { props } = setup();
    await flush();
    expect(props.autoTip.claim).not.toHaveBeenCalled();
    act(() => {
      fireEvent.compositionStart(window);
    });
    visibility = "visible";
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await flush();
    expect(props.autoTip.claim).not.toHaveBeenCalled();
    act(() => {
      fireEvent.compositionEnd(window);
    });
    await flush();
    expect(props.autoTip.claim).not.toHaveBeenCalled();
    await act(async () => {
      vi.advanceTimersByTime(EDITING_QUIET_MS + 10);
    });
    await flush();
    expect(props.autoTip.claim).toHaveBeenCalledTimes(1);
    expect(guide()).not.toBeNull();
  });

  it("opens after a pause in typing", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { props, update } = setup({ autoReady: false });
    act(() => {
      fireEvent.keyDown(window, { key: "a" });
    });
    update({ autoReady: true });
    await flush();
    expect(props.autoTip.claim).not.toHaveBeenCalled();
    await act(async () => {
      vi.advanceTimersByTime(EDITING_QUIET_MS + 10);
    });
    await flush();
    expect(guide()).not.toBeNull();
  });

  it("opens at most once per launch: a refused claim or a finished guide ends automatic guides in this window", async () => {
    const claim = vi.fn(async (): Promise<AutoTipClaimOutcome> => "budget-spent");
    const { props, setContent } = setup({ autoTip: autoTipControls(claim) });
    await flush();
    expect(guide()).toBeNull();
    setContent(<TerminalPane surfaceKey="term-2" />);
    await flush();
    expect(props.autoTip.claim).toHaveBeenCalledTimes(1);
    cleanup();

    const second = setup();
    await flush();
    fireEvent.click(screen.getByTestId("surface-guide:next"));
    fireEvent.click(screen.getByTestId("surface-guide:next"));
    expect(second.props.record).toHaveBeenLastCalledWith("terminal-tab-v1", "complete");
    expect(guide()).toBeNull();
    second.setContent(<TerminalPane surfaceKey="term-3" />);
    await flush();
    expect(second.props.autoTip.claim).toHaveBeenCalledTimes(1);
  });

  it("walks the steps it can point at and finishes on the last one", async () => {
    const { props } = setup({}, <TerminalPane blocks={false} />);
    await flush();
    // The blocks step has no anchor here, so the first step is the last.
    expect(screen.getByTestId("surface-guide:next")?.textContent).toContain("확인");
    fireEvent.click(screen.getByTestId("surface-guide:next"));
    expect(props.record).toHaveBeenLastCalledWith("terminal-tab-v1", "complete");
  });

  it("leaves Terminal Escape and IME events untouched and dismisses only from its own controls", async () => {
    const { props } = setup();
    await flush();
    const terminal = screen.getByLabelText("terminal input");
    terminal.focus();
    const seen = vi.fn((event: Event) => event.defaultPrevented);
    terminal.addEventListener("keydown", seen);
    for (const isComposing of [false, true]) {
      expect(fireEvent.keyDown(terminal, { key: "Escape", isComposing })).toBe(true);
      expect(guide()).not.toBeNull();
    }
    expect(seen.mock.results.map((result) => result.value)).toEqual([false, false]);
    const close = screen.getByTestId("surface-guide:close");
    close.focus();
    expect(fireEvent.keyDown(close, { key: "Escape", isComposing: true })).toBe(true);
    expect(guide()).not.toBeNull();
    fireEvent.keyDown(close, { key: "Escape" });
    expect(guide()).toBeNull();
    expect(props.record).toHaveBeenLastCalledWith("terminal-tab-v1", "dismiss");
  });

  it("defers a replay whose anchor arrives during IME composition", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { update, setContent } = setup({ autoReady: false }, null);
    update({ replay: { seq: 1, lesson: "terminal-tab-v1", invoker: null } });
    await flush();
    fireEvent.compositionStart(window);
    setContent(<TerminalPane />);
    await flush();
    expect(guide()).toBeNull();
    fireEvent.compositionEnd(window);
    await act(async () => { vi.advanceTimersByTime(EDITING_QUIET_MS); });
    await flush();
    expect(guide()).not.toBeNull();
  });

  it("stays open when the user clicks elsewhere", async () => {
    setup();
    await flush();
    // The layer starts listening for outside presses a task after it opens.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    const elsewhere = screen.getByLabelText("terminal input");
    // Radix defers a left press outside to the click that ends it.
    fireEvent.pointerDown(elsewhere, { button: 0, ctrlKey: false });
    fireEvent.pointerUp(elsewhere, { button: 0 });
    fireEvent.click(elsewhere);
    act(() => elsewhere.focus());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(guide()).not.toBeNull();
  });

  it.each(["close", "next"])("records explicit replay seen on %s without claiming the automatic slot", async (action) => {
    const invoker = document.createElement("button");
    document.body.append(invoker);
    const { props, update, setContent } = setup({}, null);
    const request: GuideReplayRequest = { seq: 1, lesson: "terminal-tab-v1", invoker };
    update({ replay: request });
    await flush();
    expect(props.onOpenDestination).toHaveBeenCalledExactlyOnceWith("terminal");
    setContent(<TerminalPane />);
    await flush();
    expect(guide()).not.toBeNull();
    expect(props.autoTip.claim).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId(`surface-guide:${action}`));
    if (guide() && action === "next") fireEvent.click(screen.getByTestId("surface-guide:next"));
    update({ replay: null });
    await flush();
    expect(guide()).toBeNull();
    expect(props.record).toHaveBeenCalledExactlyOnceWith("terminal-tab-v1", "seen");
    expect(props.autoTip.claim).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(invoker);
  });

  it("records a visible replay when its anchor goes stale and suppresses the next automatic cue", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const onReplayClosed = vi.fn();
    const { props, update, setContent } = setup({ onReplayClosed }, null);
    update({ replay: { seq: 1, lesson: "terminal-tab-v1", invoker: null } });
    setContent(<TerminalPane />);
    await flush();
    expect(guide()).not.toBeNull();
    setContent(<TerminalPane anchors={false} />);
    await flush();
    await act(async () => { vi.advanceTimersByTime(GUIDE_STALE_GRACE_MS + 1); });
    expect(onReplayClosed).toHaveBeenCalledExactlyOnceWith(1);
    expect(props.record).toHaveBeenCalledExactlyOnceWith("terminal-tab-v1", "seen");
    update({ replay: null });
    setContent(<TerminalPane />);
    await flush();
    expect(guide()).toBeNull();
    expect(props.autoTip.claim).not.toHaveBeenCalled();
  });

  it("leaves the history alone when a replay loses its anchor before its first visible frame", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "requestAnimationFrame", "cancelAnimationFrame"] });
    const onReplayClosed = vi.fn();
    const { props, update, setContent } = setup({ autoReady: false, onReplayClosed });
    update({ replay: { seq: 1, lesson: "terminal-tab-v1", invoker: null } });
    await act(async () => {});
    expect(guide()).not.toBeNull();
    setContent(null);
    await act(async () => {});
    await act(async () => { vi.advanceTimersByTime(GUIDE_STALE_GRACE_MS + 1); });
    expect(onReplayClosed).toHaveBeenCalledExactlyOnceWith(1);
    expect(props.record).not.toHaveBeenCalled();
  });

  it("records a visible replay that another replay replaces", async () => {
    const { props, update } = setup({ autoReady: false });
    update({ replay: { seq: 1, lesson: "terminal-tab-v1", invoker: null } });
    await flush();
    update({ replay: { seq: 2, lesson: "memory-v1", invoker: null } });
    await flush();
    expect(props.record).toHaveBeenCalledExactlyOnceWith("terminal-tab-v1", "seen");
    expect(props.autoTip.claim).not.toHaveBeenCalled();
  });

  it("opens a requested guide in place when its surface is already on screen", async () => {
    const { props, update } = setup({ tourState: { ...DEFAULT_TOUR_STATE, tipsEnabled: false } });
    update({ replay: { seq: 1, lesson: "terminal-tab-v1", invoker: null } });
    await flush();
    expect(props.onOpenDestination).not.toHaveBeenCalled();
    expect(guide()).not.toBeNull();
  });

  it("points a step at its best anchor on screen and falls back to the next one", async () => {
    const { setContent } = setup({}, <MemoryPane search={false} />);
    await flush();
    fireEvent.click(screen.getByTestId("surface-guide:next"));
    await flush();
    expect(guide()?.getAttribute("data-guide-step")).toBe("1");
    expect(guide()?.textContent).toContain("검색, 범위, 출처");
    // The anchor the guide points at is the Manage tab while search is not on screen, and search once it is.
    expect(guide()?.getAttribute("data-guide-target")).toBe("memory-manage");
    setContent(<MemoryPane search />);
    await flush();
    expect(guide()?.getAttribute("data-guide-step")).toBe("1");
    expect(guide()?.getAttribute("data-guide-target")).toBe("memory-search");
  });

  it("does not wait for the Settings surfaces it lives in, however many are shown, but holds for anything opened over them", async () => {
    setup({}, (
      <div>
        <SettingsSurface />
        <SettingsSurface />
        <div>
          <GuideCue lesson="marketplace-v1" shown surfaceKey="marketplace" insideBlocker />
          <input {...guideAnchor("marketplace-search")} />
        </div>
      </div>
    ));
    await flush();
    expect(getOnboardingBlockerCount()).toBe(2);
    expect(guide()?.getAttribute("data-guide-lesson")).toBe("marketplace-v1");
    const modal = registerOpenModal();
    await flush();
    expect(guide()).toBeNull();
    act(() => modal());
    await flush();
    expect(guide()).not.toBeNull();
  });

  it("holds a terminal guide while Settings is open in another pane", async () => {
    const { props } = setup({}, <><SettingsSurface /><TerminalPane /></>);
    await flush();
    expect(props.autoTip.claim).not.toHaveBeenCalled();
  });
});
