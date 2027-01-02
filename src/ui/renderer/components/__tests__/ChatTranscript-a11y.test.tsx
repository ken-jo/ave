// @vitest-environment jsdom
import "../../../../../test/renderer/setup.js";
import { describe, expect, it, vi } from "vitest";
import { createRef } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { WorkGroupWithView as WorkGroup } from "../../../../__tests__/support/transcript-controls.js";
import { ResumeProgressNotice } from "../ResumeProgressNotice.js";
import { ChatTranscript, type ChatTranscriptProps } from "../ChatTranscript.js";
import { t } from "../../../../i18n/runtime.js";
import { TooltipProvider } from "../../../../components/ui/tooltip.js";
import { PermissionReviewStatusCard } from "../PermissionReviewStatusCard.js";

function props(streaming: boolean): ChatTranscriptProps {
  return {
    scrollViewportRef: createRef<HTMLDivElement>(),
    readingColumnClass: "",
    loadedSkills: [],
    visibleEntries: [{ kind: "user", text: "hi" }],
    hasApiKey: true,
    hasAskQuestions: false,
    suggestedRepliesActive: false,
    transcriptEntries: <p>entries</p>,
    chatEndRef: createRef<HTMLDivElement>(),
    streaming,
  };
}

describe("ChatTranscript accessibility", () => {
  it("is a labelled ARIA log that is busy while a turn streams and announces completion once", () => {
    const { rerender } = render(<ChatTranscript {...props(false)} />);
    const log = screen.getByRole("log");
    expect(log).toHaveAttribute("aria-label", t("chatView.transcriptLabel"));
    expect(log).toHaveAttribute("aria-busy", "false");
    expect(screen.getByTestId("chat-transcript-status").textContent).toBe("");
    // Not nested in the log: nested live regions announce inconsistently.
    expect(log.contains(screen.getByTestId("chat-transcript-status"))).toBe(false);

    rerender(<ChatTranscript {...props(true)} />);
    expect(log).toHaveAttribute("aria-busy", "true");
    expect(screen.getByTestId("chat-transcript-status").textContent).toBe("");

    rerender(<ChatTranscript {...props(false)} />);
    expect(log).toHaveAttribute("aria-busy", "false");
    expect(screen.getByTestId("chat-transcript-status").textContent).toBe(t("chatView.responseComplete"));

    // A new turn clears the previous notice so the next completion is announced again.
    rerender(<ChatTranscript {...props(true)} />);
    expect(screen.getByTestId("chat-transcript-status").textContent).toBe("");
  });

  it.each(["stopped", "restored"])("uses the thinking line for a reconnection and announces its outcome (%s)", outcome => {
    const chat = (streaming: boolean, reconnecting = false) => {
      const progress = reconnecting ? { stage: "reconnecting" as const } : undefined;
      return <>
        <ChatTranscript {...props(streaming)} resumeProgress={progress}
          transcriptEntries={<WorkGroup stepCount={0} streaming={streaming} revision="start">{null}</WorkGroup>} />
        <ResumeProgressNotice opening={false} progress={progress} />
      </>;
    };
    const { rerender } = render(chat(true));
    const header = screen.getByText(t("workGroup.working"));
    rerender(chat(true, true));
    expect(header).toHaveTextContent(t("chatView.reconnecting"));
    expect(screen.queryByTestId("chat-resume-progress")).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent(t("chatView.reconnecting"));
    if (outcome === "restored") {
      rerender(chat(true));
      expect(header).toHaveTextContent(t("workGroup.working"));
    }
    rerender(chat(false));
    expect(screen.getByRole("status")).toHaveTextContent(t(outcome === "stopped"
      ? "formatIpcError.turnStoppedBeforeStart" : "chatView.responseComplete"));
  });

  it("only loads in the direction of motion at a page edge and leaves newer-message retry manual", () => {
    const input = props(false);
    const earlier = vi.fn(async () => {});
    const later = vi.fn(async () => {});
    const renderPage = (status: "ready" | "loading" | "failed") => <ChatTranscript {...input}
      earlierMessages={{ status: "ready", load: earlier }} laterMessages={{ status, load: later }} />;
    const { rerender } = render(renderPage("ready"));
    const viewport = input.scrollViewportRef.current as HTMLDivElement;
    Object.defineProperties(viewport, { clientHeight: { value: 400 }, scrollHeight: { value: 1400 } });
    expect(later).not.toHaveBeenCalled();
    viewport.scrollTop = 500;
    fireEvent.scroll(viewport);
    expect(later).not.toHaveBeenCalled();
    viewport.scrollTop = 970;
    fireEvent.scroll(viewport);
    expect(later).toHaveBeenCalledTimes(1);
    fireEvent.wheel(viewport, { deltaY: -1 });
    expect(earlier).not.toHaveBeenCalled();
    expect(later).toHaveBeenCalledTimes(1);

    rerender(renderPage("loading"));
    expect(screen.getByTestId("load-later-messages")).toBeDisabled();
    expect(screen.getByTestId("chat-transcript-status")).toHaveTextContent(t("chatView.loadingLater"));
    rerender(renderPage("failed"));
    fireEvent.wheel(viewport, { deltaY: 50 });
    expect(later).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: t("chatView.laterFailed") }));
    expect(later).toHaveBeenCalledTimes(2);

    viewport.scrollTop = 0;
    fireEvent.scroll(viewport);
    expect(earlier).toHaveBeenCalledTimes(1);
  });

  it("protects selected text before and during a page read, and ignores a late reply after leaving the edge", () => {
    const input = props(false);
    const load = vi.fn(async (_canApply?: (applying?: boolean) => boolean) => {});
    const { rerender } = render(<ChatTranscript {...input} laterMessages={{ status: "ready", load }} />);
    const viewport = input.scrollViewportRef.current as HTMLDivElement;
    let height = 1400;
    Object.defineProperties(viewport, { clientHeight: { value: 400 }, scrollHeight: { get: () => height } });
    viewport.scrollTop = 1000;
    fireEvent.wheel(viewport, { deltaY: 50 });
    const canApply = load.mock.calls[0]?.[0];
    expect(canApply?.()).toBe(true);

    const selection = document.getSelection();
    selection?.selectAllChildren(screen.getByText("entries"));
    fireEvent.wheel(viewport, { deltaY: 50 });
    expect(load).toHaveBeenCalledTimes(1);
    expect(canApply?.(true)).toBe(false);
    selection?.removeAllRanges();
    expect(canApply?.()).toBe(true);
    viewport.scrollTop = 700;
    expect(canApply?.(true)).toBe(false);
    height = 1101;
    expect(canApply?.(true)).toBe(true);
    height = 1400;
    viewport.scrollTop = 1000;
    rerender(<ChatTranscript {...input} />);
    expect(canApply?.(true)).toBe(false);
  });

  it("keeps surviving skill badges mounted when a repeat moves a skill to the end", () => {
    const input = props(false);
    const draw = (...names: string[]) => <TooltipProvider><ChatTranscript {...input}
      loadedSkills={names.map((name) => ({ name, description: name }))} /></TooltipProvider>;
    const { rerender } = render(draw("a", "b", "c"));
    const original = screen.getAllByTestId("skill-badge");
    rerender(draw("b", "c", "a"));
    const moved = screen.getAllByTestId("skill-badge");
    expect(moved[0]).toBe(original[1]);
    expect(moved[1]).toBe(original[2]);
    expect(moved[2]).toBe(original[0]);
  });

  it("keeps status cards from being a second live region inside the log", () => {
    const entry = { kind: "permission_review", toolUseId: "t1", groupId: "g1", toolName: "shell", displayOrder: 0, status: "reviewing", source: "builtin" } as const;
    const card = <PermissionReviewStatusCard entry={entry} />;
    const { unmount } = render(<ChatTranscript {...props(false)} transcriptEntries={card} />);
    const inLog = screen.getByTestId("permission-review-status-card");
    expect(screen.getByRole("log").contains(inLog)).toBe(true);
    expect(inLog).not.toHaveAttribute("role");
    expect(inLog).not.toHaveAttribute("aria-live");
    unmount();

    // The side chat shares the card without a log: there it stays a live region.
    render(card);
    const standalone = screen.getByTestId("permission-review-status-card");
    expect(standalone).toHaveAttribute("role", "status");
    expect(standalone).toHaveAttribute("aria-live", "polite");
  });
});
