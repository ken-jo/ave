import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatStreamEvent } from "../../../../lib/chat-stream-state.js";
import { clearActiveSurface, showActiveSurface } from "../../preview/active-surface.js";
import { useGuideMilestoneEvents } from "../use-guide-milestone-events.js";
import { announceReplyShown, announceSideToolTabShown, ReplyShownTracker } from "../../onboarding/guide-signals.js";

function setup(initial: { providerReady?: boolean | null; activeView?: string } = {}) {
  const completeMilestone = vi.fn();
  const props = { providerReady: initial.providerReady ?? null, activeView: initial.activeView ?? "home" };
  const hook = renderHook((current: typeof props) => useGuideMilestoneEvents({ completeMilestone, ...current }), { initialProps: props });
  return { completeMilestone, rerender: hook.rerender, unmount: hook.unmount };
}

/** Feeds frames to one stream's tracker and reports which frames ended a shown reply. */
function replies(frames: ChatStreamEvent[]): number[] {
  const tracker = new ReplyShownTracker("pane");
  return frames.flatMap((frame, index) => (tracker.observe(frame) ? [index] : []));
}

afterEach(() => {
  clearActiveSurface();
});

describe("useGuideMilestoneEvents", () => {
  it("completes provider-ready from chat readiness, not while it is loading or unavailable", () => {
    const { completeMilestone, rerender } = setup({ providerReady: null });
    rerender({ providerReady: false, activeView: "home" });
    expect(completeMilestone).not.toHaveBeenCalledWith("provider-ready");
    rerender({ providerReady: true, activeView: "home" });
    expect(completeMilestone).toHaveBeenCalledWith("provider-ready");
  });

  it("a stream's turn counts as a shown reply only when reply text came before a clean finish", () => {
    expect(replies([
      { type: "text_delta", streamId: 1, text: "Hi" },
      { type: "error", streamId: 1, error: "boom" },
      { type: "text_delta", streamId: 2, text: "Hi" },
      { type: "done", streamId: 2, interrupted: true },
      { type: "text_delta", streamId: 3, text: "/help" },
      { type: "done", streamId: 3, route: "command" } as ChatStreamEvent,
      // A completion frame with no reply before it.
      { type: "done", streamId: 4 },
      { type: "text_delta", streamId: 5, text: "  " },
      { type: "done", streamId: 5 },
      { type: "text_delta", streamId: 6, text: "Hello" },
      { type: "done", streamId: 6 },
    ])).toEqual([10]);
  });

  it("does not carry reply text from a superseded turn into the next one", () => {
    expect(replies([
      { type: "text_delta", streamId: 1, text: "partial" },
      { type: "llm_status", streamId: 2 },
      { type: "done", streamId: 2 },
    ])).toEqual([]);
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

  it.each(["terminal", "web"])("completes first-tool-tab when the focused pane shows a %s tab", (view) => {
    const { completeMilestone, rerender } = setup();
    expect(completeMilestone).not.toHaveBeenCalledWith("first-tool-tab");
    rerender({ providerReady: null, activeView: view });
    expect(completeMilestone).toHaveBeenCalledWith("first-tool-tab");
  });

  it("completes first-tool-tab when a drawn side panel shows a tool tab", () => {
    const { completeMilestone } = setup();
    act(() => announceSideToolTabShown());
    expect(completeMilestone).toHaveBeenCalledWith("first-tool-tab");
  });

  it.each(["work-board", "memory"])("completes first-knowledge-view when %s is shown", (view) => {
    const { completeMilestone, rerender } = setup();
    rerender({ providerReady: null, activeView: "routines" });
    expect(completeMilestone).not.toHaveBeenCalledWith("first-knowledge-view");
    rerender({ providerReady: null, activeView: view });
    expect(completeMilestone).toHaveBeenCalledWith("first-knowledge-view");
  });

  it("stops listening for replies on unmount", () => {
    const { completeMilestone, unmount } = setup();
    unmount();
    act(() => announceReplyShown());
    expect(completeMilestone).not.toHaveBeenCalledWith("first-reply");
  });
});
