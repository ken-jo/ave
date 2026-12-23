import { act, render, renderHook } from "@testing-library/react";
import { createElement, Fragment } from "react";
import { GuideShownMark } from "../../onboarding/GuideShownMark.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clearActiveSurface, showActiveSurface } from "../../preview/active-surface.js";
import { useGuideMilestoneEvents } from "../use-guide-milestone-events.js";
import { announceModelByTaskOn, announceReplyShown, announceToolTabShown } from "../../onboarding/guide-signals.js";

function setup(initial: { providerReady?: boolean | null } = {}) {
  const completeMilestone = vi.fn();
  const props = { providerReady: initial.providerReady ?? null };
  const hook = renderHook((current: typeof props) => useGuideMilestoneEvents({ completeMilestone, ...current }), { initialProps: props });
  return { completeMilestone, rerender: hook.rerender, unmount: hook.unmount };
}

afterEach(() => {
  clearActiveSurface();
});

describe("useGuideMilestoneEvents", () => {
  it("completes provider-ready from chat readiness, not while it is loading or unavailable", () => {
    const { completeMilestone, rerender } = setup({ providerReady: null });
    rerender({ providerReady: false });
    expect(completeMilestone).not.toHaveBeenCalledWith("provider-ready");
    rerender({ providerReady: true });
    expect(completeMilestone).toHaveBeenCalledWith("provider-ready");
  });

  it("completes first-reply when any conversation in the window announces a shown reply", () => {
    const { completeMilestone } = setup();
    expect(completeMilestone).not.toHaveBeenCalledWith("first-reply");
    act(() => announceReplyShown());
    expect(completeMilestone).toHaveBeenCalledWith("first-reply");
  });

  it("does not complete first-tool-tab from the agent's target alone", () => {
    const { completeMilestone } = setup();
    act(() => showActiveSurface({ kind: "browser", tabId: "tab-1", label: "Browser 1" }));
    expect(completeMilestone).not.toHaveBeenCalledWith("first-tool-tab");
  });

  it("completes model-by-task once the choice by task is on", () => {
    const { completeMilestone } = setup();
    expect(completeMilestone).not.toHaveBeenCalled();
    act(() => { announceModelByTaskOn(); });
    expect(completeMilestone).toHaveBeenCalledExactlyOnceWith("model-by-task");
  });

  it("completes first-tool-tab when a drawn side panel shows a tool tab", () => {
    const { completeMilestone } = setup();
    act(() => announceToolTabShown());
    expect(completeMilestone).toHaveBeenCalledWith("first-tool-tab");
  });

  it("completes first-tool-tab and first-knowledge-view from a drawn mark, and nothing while its tile is hidden", () => {
    const { completeMilestone } = setup();
    const marks = render(createElement(Fragment, null,
      createElement(GuideShownMark, { milestone: "tool-tab", shown: false }),
      createElement(GuideShownMark, { milestone: "knowledge-view", shown: false })));
    expect(completeMilestone).not.toHaveBeenCalledWith("first-tool-tab");
    expect(completeMilestone).not.toHaveBeenCalledWith("first-knowledge-view");
    marks.rerender(createElement(Fragment, null,
      createElement(GuideShownMark, { milestone: "tool-tab", shown: true }),
      createElement(GuideShownMark, { milestone: "knowledge-view", shown: true })));
    expect(completeMilestone).toHaveBeenCalledWith("first-tool-tab");
    expect(completeMilestone).toHaveBeenCalledWith("first-knowledge-view");
  });

  it("stops listening for replies on unmount", () => {
    const { completeMilestone, unmount } = setup();
    unmount();
    act(() => announceReplyShown());
    expect(completeMilestone).not.toHaveBeenCalledWith("first-reply");
  });
});
