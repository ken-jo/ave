import "../../../../test/renderer/setup.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, createEvent, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { ApprovalDock, ApprovalLaneCard } from "../components/permissions/ApprovalDock.js";
import { ApprovalHelpContext } from "../onboarding/approval-help-context.js";
import { OnboardingSurfaceVisibilityContext, registerOpenModal } from "../../../components/ui/modal-presence.js";
import type { ApprovalRequest } from "../types.js";
import { TEST_IDS } from "../../../shared/test-ids.js";

function request(id: string): ApprovalRequest {
  return {
    id, category: "tool", kind: "tool", toolName: "edit_file", toolCategory: "write", source: "builtin",
    args: { path: "/workspace/project/a.txt" }, reason: "Review edit", createdAt: 1, requireExplicit: false,
    reviewerVerdict: { level: "medium", reason: "Review edit" }, sessionId: "side-session",
    persistentAllowAllowed: true, exactRecordAllowed: true, persistentApprovalCwd: "/workspace/project",
  };
}

const helpExpanded = (scope: HTMLElement) => within(scope).getByTestId("approval-help-toggle").getAttribute("aria-expanded");

afterEach(cleanup);

describe("approval help on docked and lane cards", () => {
  it("opens by itself on a visible side-chat dock, and not on a hidden one", async () => {
    const claim = vi.fn(async (_token: string) => true);
    const { unmount } = render(
      <ApprovalHelpContext.Provider value={{ claim, ack: async () => {}, release: async () => {} }}>
        <ApprovalDock visible={false} conversationLabel="Side chat" queue={[request("side-hidden")]} onDecide={vi.fn()} />
      </ApprovalHelpContext.Provider>,
    );
    expect(helpExpanded(screen.getByTestId(TEST_IDS.approvalDock))).toBe("false");
    expect(claim).not.toHaveBeenCalled();
    unmount();

    render(
      <ApprovalHelpContext.Provider value={{ claim, ack: async () => {}, release: async () => {} }}>
        <ApprovalDock conversationLabel="Side chat" queue={[request("side-visible")]} onDecide={vi.fn()} />
      </ApprovalHelpContext.Provider>,
    );
    expect(claim).toHaveBeenCalledExactlyOnceWith(expect.any(String));
    await waitFor(() => expect(helpExpanded(screen.getByTestId(TEST_IDS.approvalDock))).toBe("true"));
  });

  it("opens by itself on a visible lane card only, and never inside a hidden retained pane", async () => {
    const claim = vi.fn(async (_token: string) => true);
    const hidden = render(
      <ApprovalHelpContext.Provider value={{ claim, ack: async () => {}, release: async () => {} }}>
        <ApprovalLaneCard visible={false} conversationLabel="Host request" queue={[request("lane-hidden")]} onDecide={vi.fn()} />
      </ApprovalHelpContext.Provider>,
    );
    hidden.unmount();
    const retained = render(
      <OnboardingSurfaceVisibilityContext.Provider value={false}>
        <ApprovalHelpContext.Provider value={{ claim, ack: async () => {}, release: async () => {} }}>
          <ApprovalLaneCard conversationLabel="Host request" queue={[request("lane-retained")]} onDecide={vi.fn()} />
        </ApprovalHelpContext.Provider>
      </OnboardingSurfaceVisibilityContext.Provider>,
    );
    retained.unmount();
    expect(claim).not.toHaveBeenCalled();

    render(
      <ApprovalHelpContext.Provider value={{ claim, ack: async () => {}, release: async () => {} }}>
        <ApprovalLaneCard conversationLabel="Host request" queue={[request("lane-visible")]} onDecide={vi.fn()} />
      </ApprovalHelpContext.Provider>,
    );
    expect(claim).toHaveBeenCalledExactlyOnceWith(expect.any(String));
    await waitFor(() => expect(helpExpanded(screen.getByTestId(TEST_IDS.approvalLaneCard))).toBe("true"));
  });

  it("waits behind an open modal and opens once it closes", async () => {
    const claim = vi.fn(async (_token: string) => true);
    const release = registerOpenModal();
    render(
      <ApprovalHelpContext.Provider value={{ claim, ack: async () => {}, release: async () => {} }}>
        <ApprovalLaneCard conversationLabel="Host request" queue={[request("lane-behind-modal")]} onDecide={vi.fn()} />
      </ApprovalHelpContext.Provider>,
    );
    expect(claim).not.toHaveBeenCalled();
    act(() => release());
    expect(claim).toHaveBeenCalledExactlyOnceWith(expect.any(String));
    await waitFor(() => expect(helpExpanded(screen.getByTestId(TEST_IDS.approvalLaneCard))).toBe("true"));
  });

  it("claims the lesson once when a hidden document becomes visible", async () => {
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    try {
      const claim = vi.fn(async (_token: string) => true);
      render(
        <ApprovalHelpContext.Provider value={{ claim, ack: async () => {}, release: async () => {} }}>
          <ApprovalLaneCard conversationLabel="Host request" queue={[request("hidden-window")]} onDecide={vi.fn()} />
        </ApprovalHelpContext.Provider>,
      );
      const lane = screen.getByTestId(TEST_IDS.approvalLaneCard);
      expect(claim).not.toHaveBeenCalled();
      expect(helpExpanded(lane)).toBe("false");
      visibility.mockReturnValue("visible");
      fireEvent(document, new Event("visibilitychange"));
      await waitFor(() => expect(helpExpanded(lane)).toBe("true"));
      fireEvent(document, new Event("visibilitychange"));
      expect(claim).toHaveBeenCalledExactlyOnceWith(expect.any(String));
    } finally {
      visibility.mockRestore();
    }
  });

  it("releases a pending claim when the pane hides before the help can paint", async () => {
    let finishClaim!: (claimed: boolean) => void;
    const claim = vi.fn((_token: string) => new Promise<boolean>((resolve) => { finishClaim = resolve; }));
    const release = vi.fn(async (_token: string) => {});
    const ack = vi.fn(async (_token: string) => {});
    const guide = { claim, release, ack };
    const pane = (visible: boolean) => (
      <OnboardingSurfaceVisibilityContext.Provider value={visible}>
        <ApprovalHelpContext.Provider value={guide}>
          <ApprovalLaneCard conversationLabel="Host request" queue={[request("pending-pane")]} onDecide={vi.fn()} />
        </ApprovalHelpContext.Provider>
      </OnboardingSurfaceVisibilityContext.Provider>
    );
    const { rerender } = render(pane(true));
    expect(claim).toHaveBeenCalledOnce();
    rerender(pane(false));
    await act(async () => finishClaim(true));
    expect(release).toHaveBeenCalledWith(claim.mock.calls[0]?.[0]);
    expect(ack).not.toHaveBeenCalled();
    expect(helpExpanded(screen.getByTestId(TEST_IDS.approvalLaneCard))).toBe("false");
  });

  it.each(["document hidden", "card closed", "pane switched"] as const)(
    "releases a committed expansion before paint when the %s", async (abandonment) => {
      const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
      const frames = new Map<number, FrameRequestCallback>();
      let frameId = 0;
      const schedule = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
        frames.set(++frameId, callback);
        return frameId;
      });
      const cancel = vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => { frames.delete(id); });
      const claim = vi.fn(async (_token: string) => true);
      const release = vi.fn(async (_token: string) => {});
      const ack = vi.fn(async (_token: string) => {});
      const queue = [request("abandoned")];
      const pane = (visible = true, cards = queue) => (
        <OnboardingSurfaceVisibilityContext.Provider value={visible}>
          <ApprovalHelpContext.Provider value={{ claim, release, ack }}>
            <ApprovalLaneCard conversationLabel="Host request" queue={cards} onDecide={vi.fn()} />
          </ApprovalHelpContext.Provider>
        </OnboardingSurfaceVisibilityContext.Provider>
      );
      const flushFrame = () => act(() => {
        const current = [...frames.values()];
        frames.clear();
        for (const callback of current) callback(performance.now());
      });
      try {
        const { rerender, unmount } = render(pane());
        await waitFor(() => expect(helpExpanded(screen.getByTestId(TEST_IDS.approvalLaneCard))).toBe("true"));
        expect(ack).not.toHaveBeenCalled();

        if (abandonment === "document hidden") {
          visibility.mockReturnValue("hidden");
          fireEvent(document, new Event("visibilitychange"));
        } else {
          rerender(abandonment === "pane switched" ? pane(false) : pane(true, []));
        }
        flushFrame();
        flushFrame();
        expect(release).toHaveBeenCalledExactlyOnceWith(claim.mock.calls[0]?.[0]);
        expect(ack).not.toHaveBeenCalled();
        unmount();

        visibility.mockReturnValue("visible");
        render(pane(true, [request("next-visible")]));
        await waitFor(() => expect(helpExpanded(screen.getByTestId(TEST_IDS.approvalLaneCard))).toBe("true"));
        flushFrame();
        expect(ack).not.toHaveBeenCalled();
        flushFrame();
        expect(ack).toHaveBeenCalledExactlyOnceWith(claim.mock.calls[1]?.[0]);
      } finally {
        cancel.mockRestore();
        schedule.mockRestore();
        visibility.mockRestore();
      }
    },
  );

  it("answers the lane card's decision keys the same with the help open or closed", async () => {
    vi.stubGlobal("ave", { userApproval: { record: vi.fn().mockResolvedValue({ ok: true }) } });
    const run = async (withHelp: boolean) => {
      const results: unknown[] = [];
      for (const key of ["a", "d", "Escape"]) {
        for (const target of ["panel", "help-toggle"] as const) {
          const onDecide = vi.fn();
          const { unmount } = render(<ApprovalLaneCard conversationLabel="Host request" queue={[request(`lane-${key}-${target}`)]} onDecide={onDecide} />);
          const lane = screen.getByTestId(TEST_IDS.approvalLaneCard);
          const toggle = within(lane).getByTestId("approval-help-toggle");
          if (withHelp) fireEvent.click(toggle);
          const element = target === "panel" ? within(lane).getByTestId("tool-approval-panel") : toggle;
          element.focus();
          const early = createEvent.keyDown(element, { key });
          Object.defineProperty(early, "timeStamp", { value: 0 });
          fireEvent(element, early);
          expect(onDecide).not.toHaveBeenCalled();
          expect(element).toHaveFocus();
          const armed = createEvent.keyDown(element, { key });
          Object.defineProperty(armed, "timeStamp", { value: armed.timeStamp + 600 });
          fireEvent(element, armed);
          expect(element).toHaveFocus();
          await act(async () => { await Promise.resolve(); });
          results.push([key, target, onDecide.mock.calls]);
          unmount();
        }
      }
      return results;
    };
    const closed = await run(false);
    expect(await run(true)).toEqual(closed);
    expect(closed).toContainEqual(["a", "panel", [["allow-once", undefined]]]);
    // The help's own toggle handles no decision key: they reach the card as from any other control on it.
    expect(closed).toContainEqual(["a", "help-toggle", [["allow-once", undefined]]]);
    expect(closed).toContainEqual(["d", "help-toggle", [["deny-once", undefined]]]);
    expect(closed).toContainEqual(["Escape", "help-toggle", [["deny-once", undefined]]]);
    vi.unstubAllGlobals();
  });
});
