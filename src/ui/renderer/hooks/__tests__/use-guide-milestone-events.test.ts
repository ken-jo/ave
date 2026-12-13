import { act, render, renderHook } from "@testing-library/react";
import { createElement, Fragment } from "react";
import { GuideShownMark } from "../../onboarding/GuideShownMark.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatStreamEvent } from "../../../../lib/chat-stream-state.js";
import { clearActiveSurface, showActiveSurface } from "../../preview/active-surface.js";
import { useGuideMilestoneEvents } from "../use-guide-milestone-events.js";
import type { ChatEntry } from "../../../../lib/chat-stream-state.js";
import { announceReplyShown, announceToolTabShown, hasDisplayedReply, ReplyTurnTracker } from "../../onboarding/guide-signals.js";

function setup(initial: { providerReady?: boolean | null } = {}) {
  const completeMilestone = vi.fn();
  const props = { providerReady: initial.providerReady ?? null };
  const hook = renderHook((current: typeof props) => useGuideMilestoneEvents({ completeMilestone, ...current }), { initialProps: props });
  return { completeMilestone, rerender: hook.rerender, unmount: hook.unmount };
}

/** Feeds frames to one stream's tracker and lists each turn outcome it reported, with the frame that ended the turn. */
function outcomes(frames: ChatStreamEvent[]): Array<[number, string]> {
  const tracker = new ReplyTurnTracker("pane");
  return frames.flatMap((frame, index) => {
    const outcome = tracker.observe(frame);
    return outcome === null ? [] : [[index, outcome] as [number, string]];
  });
}

const user = (text: string): ChatEntry => ({ kind: "user", text });
/** A settled answer, "Hello" unless the case gives its own text; `extra` marks what kind of entry it is. */
const answer = (extra: Partial<Extract<ChatEntry, { kind: "assistant" }>> = {}): ChatEntry => ({ kind: "assistant", text: "Hello", ...extra });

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

  it("reports a clean finish as a success, an error, an interruption or a command route as a failure, and a user message as a start", () => {
    expect(outcomes([
      { type: "text_delta", streamId: 1, text: "Hi" },
      { type: "error", streamId: 1, error: "boom" },
      { type: "text_delta", streamId: 2, text: "Hi" },
      { type: "done", streamId: 2, interrupted: true },
      { type: "text_delta", streamId: 3, text: "/help" },
      { type: "done", streamId: 3, route: "command" } as ChatStreamEvent,
      { type: "done", streamId: 4 },
      // A straggler of a settled turn reports nothing.
      { type: "done", streamId: 4 },
      // A new user message starts a turn, which drops credit a turn the user stopped left behind.
      { type: "user_message", streamId: 5, sessionId: "s" } as ChatStreamEvent,
    ])).toEqual([[1, "failed"], [3, "failed"], [5, "failed"], [6, "succeeded"], [8, "started"]]);
  });

  it("finds a shown reply only in a settled answer to the latest user message", () => {
    expect(hasDisplayedReply([user("hi"), answer()])).toBe(true);
    expect(hasDisplayedReply([user("hi"), answer({ phase: "final" })])).toBe(true);
    expect(hasDisplayedReply([user("hi")])).toBe(false);
    expect(hasDisplayedReply([user("hi"), answer({ text: "   " })])).toBe(false);
    expect(hasDisplayedReply([user("hi"), answer({ text: "Hel", streaming: true })])).toBe(false);
    expect(hasDisplayedReply([user("hi"), answer({ interrupted: true })])).toBe(false);
    expect(hasDisplayedReply([user("hi"), answer({ text: "boom", systemNotice: "stream-error" })])).toBe(false);
    expect(hasDisplayedReply([user("hi"), answer({ text: "boom", terminalError: true })])).toBe(false);
    expect(hasDisplayedReply([user("/help"), answer({ text: "Commands", route: "command" })])).toBe(false);
    expect(hasDisplayedReply([user("hi"), answer({ text: "Thinking", phase: "status" })])).toBe(false);
    // An earlier turn's answer does not answer the latest message.
    expect(hasDisplayedReply([user("hi"), answer(), user("again")])).toBe(false);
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
