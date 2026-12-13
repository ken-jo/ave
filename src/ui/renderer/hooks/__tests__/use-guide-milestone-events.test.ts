import { act, render, renderHook } from "@testing-library/react";
import { createElement, Fragment } from "react";
import { GuideShownMark } from "../../onboarding/GuideShownMark.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clearActiveSurface, showActiveSurface } from "../../preview/active-surface.js";
import { useGuideMilestoneEvents } from "../use-guide-milestone-events.js";
import type { ChatEntry } from "../../../../lib/chat-stream-state.js";
import { announceReplyShown, announceToolTabShown, isSucceededAnswer } from "../../onboarding/guide-signals.js";

function setup(initial: { providerReady?: boolean | null } = {}) {
  const completeMilestone = vi.fn();
  const props = { providerReady: initial.providerReady ?? null };
  const hook = renderHook((current: typeof props) => useGuideMilestoneEvents({ completeMilestone, ...current }), { initialProps: props });
  return { completeMilestone, rerender: hook.rerender, unmount: hook.unmount };
}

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

  it("counts a settled answer of a finished turn as succeeded, and nothing that failed, stopped or is still streaming", () => {
    const ok = (entry: ChatEntry, turn: ChatEntry[] = [entry], streaming = false) => isSucceededAnswer(entry, turn, streaming);
    expect(ok(answer())).toBe(true);
    expect(ok(answer({ phase: "final" }))).toBe(true);
    expect(ok(answer(), [answer()], true)).toBe(false);
    expect(ok(answer({ text: "   " }))).toBe(false);
    expect(ok(answer({ text: "Hel", streaming: true }))).toBe(false);
    expect(ok(answer({ interrupted: true }))).toBe(false);
    expect(ok(answer({ text: "boom", systemNotice: "stream-error" }))).toBe(false);
    expect(ok(answer({ text: "boom", terminalError: true }))).toBe(false);
    expect(ok(answer({ text: "Commands", route: "command" }))).toBe(false);
    expect(ok(answer({ text: "Thinking", phase: "status" }))).toBe(false);
    expect(ok(answer({ restored: true }))).toBe(false);
    // An answer whose turn then failed or was stopped is not a succeeded answer.
    const shown = answer({ phase: "final" });
    expect(ok(shown, [shown, answer({ text: "boom", terminalError: true })])).toBe(false);
    expect(ok(shown, [shown, answer({ interrupted: true })])).toBe(false);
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
