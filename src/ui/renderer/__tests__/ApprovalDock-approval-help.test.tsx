import "../../../../test/renderer/setup.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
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
  it("opens by itself on a visible side-chat dock, and not on a hidden one", () => {
    const claimFirstExpansion = vi.fn(() => true);
    const { unmount } = render(
      <ApprovalHelpContext.Provider value={{ claimFirstExpansion }}>
        <ApprovalDock visible={false} conversationLabel="Side chat" queue={[request("side-hidden")]} onDecide={vi.fn()} />
      </ApprovalHelpContext.Provider>,
    );
    expect(helpExpanded(screen.getByTestId(TEST_IDS.approvalDock))).toBe("false");
    expect(claimFirstExpansion).not.toHaveBeenCalled();
    unmount();

    render(
      <ApprovalHelpContext.Provider value={{ claimFirstExpansion }}>
        <ApprovalDock conversationLabel="Side chat" queue={[request("side-visible")]} onDecide={vi.fn()} />
      </ApprovalHelpContext.Provider>,
    );
    expect(claimFirstExpansion).toHaveBeenCalledExactlyOnceWith("side-visible");
    expect(helpExpanded(screen.getByTestId(TEST_IDS.approvalDock))).toBe("true");
  });

  it("opens by itself on a visible lane card only, and never inside a hidden retained pane", () => {
    const claimFirstExpansion = vi.fn(() => true);
    const hidden = render(
      <ApprovalHelpContext.Provider value={{ claimFirstExpansion }}>
        <ApprovalLaneCard visible={false} conversationLabel="Host request" queue={[request("lane-hidden")]} onDecide={vi.fn()} />
      </ApprovalHelpContext.Provider>,
    );
    hidden.unmount();
    const retained = render(
      <OnboardingSurfaceVisibilityContext.Provider value={false}>
        <ApprovalHelpContext.Provider value={{ claimFirstExpansion }}>
          <ApprovalLaneCard conversationLabel="Host request" queue={[request("lane-retained")]} onDecide={vi.fn()} />
        </ApprovalHelpContext.Provider>
      </OnboardingSurfaceVisibilityContext.Provider>,
    );
    retained.unmount();
    expect(claimFirstExpansion).not.toHaveBeenCalled();

    render(
      <ApprovalHelpContext.Provider value={{ claimFirstExpansion }}>
        <ApprovalLaneCard conversationLabel="Host request" queue={[request("lane-visible")]} onDecide={vi.fn()} />
      </ApprovalHelpContext.Provider>,
    );
    expect(claimFirstExpansion).toHaveBeenCalledExactlyOnceWith("lane-visible");
    expect(helpExpanded(screen.getByTestId(TEST_IDS.approvalLaneCard))).toBe("true");
  });

  it("waits behind an open modal and opens once it closes", () => {
    const claimFirstExpansion = vi.fn(() => true);
    const release = registerOpenModal();
    render(
      <ApprovalHelpContext.Provider value={{ claimFirstExpansion }}>
        <ApprovalLaneCard conversationLabel="Host request" queue={[request("lane-behind-modal")]} onDecide={vi.fn()} />
      </ApprovalHelpContext.Provider>,
    );
    expect(claimFirstExpansion).not.toHaveBeenCalled();
    act(() => release());
    expect(claimFirstExpansion).toHaveBeenCalledExactlyOnceWith("lane-behind-modal");
    expect(helpExpanded(screen.getByTestId(TEST_IDS.approvalLaneCard))).toBe("true");
  });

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
          // The lane card ignores keys until it is armed.
          await act(async () => { await new Promise((resolve) => setTimeout(resolve, 600)); });
          const element = target === "panel" ? within(lane).getByTestId("tool-approval-panel") : toggle;
          element.focus();
          fireEvent.keyDown(element, { key });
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
  }, 15_000);
});
