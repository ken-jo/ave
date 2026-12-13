import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { triggerIntersection } from "../../../../../test/renderer/setup.js";
import { afterEach, assert, describe, expect, it, vi } from "vitest";
import { FIRST_BOOT_SCENARIO_ID } from "../../../../shared/first-boot-tour.js";
import { DEFAULT_TOUR_STATE, type ApprovalHelpAckResult, type ApprovalHelpClaimResult, type OnboardingDecision, type TourState } from "../../../../shared/tour-contract.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "../../../../components/ui/dialog.js";
import { useState } from "react";
import type { ApprovalRequest } from "../../types.js";
import { ApprovalHelpContext } from "../../onboarding/approval-help-context.js";
import { ApprovalDock, ApprovalLaneCard } from "../../components/permissions/ApprovalDock.js";
import { useOnboardingTourController } from "../use-onboarding-tour-controller.js";
import { getOnboardingBlockerCount } from "../../../../components/ui/modal-presence.js";

const freshDecision: OnboardingDecision = {
  welcomeOutcome: null, returning: false, autoWelcome: true, releaseProposals: false,
};
const returningDecision: OnboardingDecision = {
  welcomeOutcome: "completed", returning: true, autoWelcome: false, releaseProposals: true,
};

function createApi(decision: OnboardingDecision = freshDecision) {
  const startHandlers = new Set<(payload: { scenarioId: string }) => void>();
  const saved = (state: TourState = DEFAULT_TOUR_STATE) => vi.fn(async (..._args: unknown[]) => ({ ok: true, state }) as { ok: boolean; state: TourState });
  const api = {
    hasApiKey: vi.fn(async () => true),
    onboarding: { listPending: vi.fn(async () => ({ ok: true, pending: [] })) },
    tour: {
      getState: vi.fn(async () => ({ ok: true, state: DEFAULT_TOUR_STATE, decision }) as unknown),
      start: vi.fn(async () => ({ ok: true, scenarioId: FIRST_BOOT_SCENARIO_ID })),
      markSeen: saved(),
      claimApprovalHelp: vi.fn<(token: string) => Promise<ApprovalHelpClaimResult>>(async () => ({ ok: true, claimed: false, state: DEFAULT_TOUR_STATE })),
      ackApprovalHelp: vi.fn<(token: string) => Promise<ApprovalHelpAckResult>>(async () => ({ ok: true, acknowledged: false, state: DEFAULT_TOUR_STATE })),
      releaseApprovalHelp: vi.fn(async (_token: string) => ({ ok: true as const })),
      markComplete: saved(),
      dismiss: saved(),
      completeMilestone: saved(),
      setGuideHidden: saved(),
      onStart: (handler: (payload: { scenarioId: string }) => void) => {
        startHandlers.add(handler);
        return () => startHandlers.delete(handler);
      },
    },
  };
  const emitStart = (scenarioId: string) => {
    for (const handler of startHandlers) handler({ scenarioId });
  };
  return { api: api as never, ...api.tour, listPending: api.onboarding.listPending, hasApiKey: api.hasApiKey, emitStart };
}

function FocusedApprovalPane({ api, request }: {
  api: Parameters<typeof useOnboardingTourController>[0];
  request: ApprovalRequest;
}) {
  const { approvalHelp } = useOnboardingTourController(api);
  const [focus, setFocus] = useState("left");
  return (
    <ApprovalHelpContext.Provider value={approvalHelp}>
      <button type="button" onFocus={() => setFocus("right")}>Right pane</button>
      <ApprovalLaneCard key={focus} conversationLabel={focus} queue={[request]} onDecide={vi.fn()} />
    </ApprovalHelpContext.Provider>
  );
}

describe("useOnboardingTourController", () => {
  afterEach(cleanup);

  it("starts Welcome from the host decision even if the independent composer key probe disagrees", async () => {
    const { api, start, listPending } = createApi();
    const { result, rerender } = renderHook(() => useOnboardingTourController(api));
    await waitFor(() => expect(start).toHaveBeenCalledExactlyOnceWith(FIRST_BOOT_SCENARIO_ID));
    expect(result.current.effectiveHasApiKey).toBe(true);
    rerender();
    expect(start).toHaveBeenCalledOnce();
    expect(listPending).not.toHaveBeenCalled();
  });

  it("turns each Welcome start event into a request, and ignores other scenarios", async () => {
    const fresh = createApi();
    const { result } = renderHook(() => useOnboardingTourController(fresh.api));
    await waitFor(() => expect(fresh.start).toHaveBeenCalledOnce());
    expect(result.current.welcomeRequest).toBeNull();
    act(() => fresh.emitStart(FIRST_BOOT_SCENARIO_ID));
    expect(result.current.welcomeRequest).toEqual({ seq: 1, kind: "automatic", invoker: null });
    act(() => fresh.emitStart("terminal-tab-v1"));
    expect(result.current.welcomeRequest?.seq).toBe(1);
  });

  it("takes the pending-surface token in the same task it accepts a start, once, and drops it on unmount", async () => {
    const { api, emitStart, start } = createApi(returningDecision);
    const { result, unmount } = renderHook(() => useOnboardingTourController(api));
    await waitFor(() => expect(result.current.tourState).not.toBeNull());
    expect(start).not.toHaveBeenCalled();
    const before = getOnboardingBlockerCount();
    act(() => emitStart(FIRST_BOOT_SCENARIO_ID));
    expect(getOnboardingBlockerCount()).toBe(before + 1);
    expect(result.current.welcomeQueueHold.held()).toBe(true);
    act(() => emitStart(FIRST_BOOT_SCENARIO_ID));
    expect(getOnboardingBlockerCount()).toBe(before + 1);
    unmount();
    expect(getOnboardingBlockerCount()).toBe(before);
  });

  it.each([
    ["complete", "markComplete"],
    ["dismiss", "dismiss"],
  ] as const)("saves a %s outcome and then releases proposals once", async (outcome, method) => {
    const fresh = createApi();
    const { result } = renderHook(() => useOnboardingTourController(fresh.api));
    await waitFor(() => expect(fresh.start).toHaveBeenCalledOnce());
    let saved = false;
    await act(async () => { saved = await result.current.settleWelcome(outcome); });
    expect(saved).toBe(true);
    expect(fresh[method]).toHaveBeenCalledWith(FIRST_BOOT_SCENARIO_ID);
    await waitFor(() => expect(fresh.listPending).toHaveBeenCalledOnce());
    await act(async () => { await result.current.settleWelcome(outcome); });
    expect(fresh.listPending).toHaveBeenCalledOnce();
  });

  it("reports a failed or rejected save and keeps proposals back until Close for now", async () => {
    const fresh = createApi();
    fresh.dismiss.mockResolvedValueOnce({ ok: false } as never);
    fresh.markComplete.mockRejectedValueOnce(new Error("write failed"));
    const { result } = renderHook(() => useOnboardingTourController(fresh.api));
    await waitFor(() => expect(fresh.start).toHaveBeenCalledOnce());
    await act(async () => { expect(await result.current.settleWelcome("dismiss")).toBe(false); });
    await act(async () => { expect(await result.current.settleWelcome("complete")).toBe(false); });
    expect(fresh.listPending).not.toHaveBeenCalled();

    act(() => result.current.closeWelcomeForNow());
    await waitFor(() => expect(fresh.listPending).toHaveBeenCalledOnce());
  });

  it("waits for a boot modal before requesting proposals on a returning profile", async () => {
    const { api, getState, start, listPending, hasApiKey } = createApi(returningDecision);
    hasApiKey.mockImplementation(() => new Promise(() => undefined));
    const modal = render(<Dialog open><DialogContent>
      <DialogTitle>Setup</DialogTitle><DialogDescription>Review the setup before continuing.</DialogDescription>
    </DialogContent></Dialog>);
    await act(async () => { renderHook(() => useOnboardingTourController(api)); });
    expect(getState).toHaveBeenCalledOnce();
    expect(start).not.toHaveBeenCalled();
    expect(listPending).not.toHaveBeenCalled();
    modal.unmount();
    await waitFor(() => expect(listPending).toHaveBeenCalledOnce());
  });

  it("waits for an approval arriving during Welcome before requesting proposals", async () => {
    const fresh = createApi();
    const { result } = renderHook(() => useOnboardingTourController(fresh.api));
    await waitFor(() => expect(fresh.start).toHaveBeenCalledOnce());
    const approval = render(<ApprovalDock conversationLabel="Conversation" onDecide={vi.fn()} queue={[{
      id: "approval", category: "tool", toolName: "read_file", toolCategory: "read", args: {},
      reason: "Review the file operation", createdAt: Date.now(), requireExplicit: false,
    }]} />);
    await act(async () => { await result.current.settleWelcome("dismiss"); });
    expect(fresh.listPending).not.toHaveBeenCalled();
    approval.unmount();
    await waitFor(() => expect(fresh.listPending).toHaveBeenCalledOnce());
  });

  it("requests proposals when the host suppresses Welcome for damaged canonical state", async () => {
    const { api, start, listPending } = createApi({ ...freshDecision, autoWelcome: false, releaseProposals: true });
    renderHook(() => useOnboardingTourController(api));
    await waitFor(() => expect(listPending).toHaveBeenCalledOnce());
    expect(start).not.toHaveBeenCalled();
  });

  it("does not present onboarding, or write a milestone, when the IPC itself fails", async () => {
    const { api, getState, start, listPending, completeMilestone } = createApi();
    getState.mockRejectedValue(new Error("read failed"));
    const hook = await act(async () => renderHook(() => useOnboardingTourController(api)));
    expect(getState).toHaveBeenCalledOnce();
    act(() => hook.result.current.completeMilestone("first-reply"));
    expect(start).not.toHaveBeenCalled();
    expect(listPending).not.toHaveBeenCalled();
    expect(completeMilestone).not.toHaveBeenCalled();
  });

  it("records that Welcome was shown and adopts the returned state", async () => {
    const fresh = createApi();
    const seen = { ...DEFAULT_TOUR_STATE, scenarios: { [FIRST_BOOT_SCENARIO_ID]: { seenAt: "2026-01-01T00:00:00.000Z" } } };
    fresh.markSeen.mockResolvedValueOnce({ ok: true, state: seen });
    const { result } = renderHook(() => useOnboardingTourController(fresh.api));
    await waitFor(() => expect(result.current.tourState).not.toBeNull());
    act(() => result.current.markWelcomeSeen());
    await waitFor(() => expect(result.current.tourState).toEqual(seen));
  });

  it("holds milestone events until the boot read returns, then writes each once", async () => {
    const fresh = createApi(returningDecision);
    let resolveRead: (value: unknown) => void = () => undefined;
    fresh.getState.mockImplementationOnce(() => new Promise((resolve) => { resolveRead = resolve; }));
    const { result } = renderHook(() => useOnboardingTourController(fresh.api));
    await waitFor(() => expect(fresh.getState).toHaveBeenCalledOnce());
    act(() => {
      result.current.completeMilestone("provider-ready");
      result.current.completeMilestone("provider-ready");
    });
    expect(fresh.completeMilestone).not.toHaveBeenCalled();
    await act(async () => { resolveRead({ ok: true, state: DEFAULT_TOUR_STATE, decision: returningDecision }); });
    await waitFor(() => expect(fresh.completeMilestone).toHaveBeenCalledTimes(1));
    expect(fresh.completeMilestone).toHaveBeenCalledWith("provider-ready");
  });

  it("saves each milestone once, skips milestones the state holds, and retries after a failed save", async () => {
    const done = { ...DEFAULT_TOUR_STATE, guideMilestones: { "first-reply": { completedAt: "2026-01-01T00:00:00.000Z" } } };
    const fresh = createApi(returningDecision);
    fresh.getState.mockResolvedValueOnce({ ok: true, state: done, decision: returningDecision });
    fresh.completeMilestone.mockResolvedValueOnce({ ok: false } as never);
    const { result } = renderHook(() => useOnboardingTourController(fresh.api));
    await waitFor(() => expect(result.current.tourState).toEqual(done));
    act(() => result.current.completeMilestone("first-reply"));
    expect(fresh.completeMilestone).not.toHaveBeenCalled();

    act(() => {
      result.current.completeMilestone("first-tool-tab");
      result.current.completeMilestone("first-tool-tab");
    });
    expect(fresh.completeMilestone).toHaveBeenCalledTimes(1);
    await act(async () => { await Promise.resolve(); });
    act(() => result.current.completeMilestone("first-tool-tab"));
    await waitFor(() => expect(fresh.completeMilestone).toHaveBeenCalledTimes(2));
  });

  it("hides and reopens the guide through the host state", async () => {
    const fresh = createApi(returningDecision);
    const hidden = { ...DEFAULT_TOUR_STATE, guideHidden: true };
    fresh.setGuideHidden.mockResolvedValueOnce({ ok: true, state: hidden }).mockResolvedValueOnce({ ok: false } as never);
    const { result } = renderHook(() => useOnboardingTourController(fresh.api));
    await waitFor(() => expect(result.current.tourState).not.toBeNull());
    await act(async () => { expect(await result.current.setGuideHidden(true)).toBe(true); });
    expect(result.current.tourState?.guideHidden).toBe(true);
    await act(async () => { expect(await result.current.setGuideHidden(false)).toBe(false); });
    expect(result.current.tourState?.guideHidden).toBe(true);
    expect(fresh.setGuideHidden).toHaveBeenLastCalledWith(false);
  });

  it("marks this window's own replay as the user's, with the control that asked, and leaves the next start automatic", async () => {
    const returning = createApi(returningDecision);
    const { result } = renderHook(() => useOnboardingTourController(returning.api));
    await waitFor(() => expect(returning.listPending).toHaveBeenCalled());
    const button = document.createElement("button");
    document.body.append(button);
    button.focus();
    try {
      act(() => result.current.replayWelcome());
      expect(returning.start).toHaveBeenCalledWith(FIRST_BOOT_SCENARIO_ID);
      act(() => returning.emitStart(FIRST_BOOT_SCENARIO_ID));
      expect(result.current.welcomeRequest).toEqual({ seq: 1, kind: "replay", invoker: button });
      act(() => returning.emitStart(FIRST_BOOT_SCENARIO_ID));
      expect(result.current.welcomeRequest).toEqual({ seq: 2, kind: "automatic", invoker: null });
    } finally {
      button.remove();
    }
  });

  it("does not answer the guide shortcut itself; the app routes it to Getting Started", async () => {
    const returning = createApi(returningDecision);
    renderHook(() => useOnboardingTourController(returning.api));
    await waitFor(() => expect(returning.listPending).toHaveBeenCalled());
    const chord = /Mac/i.test(navigator.platform) ? { metaKey: true } : { ctrlKey: true };
    const event = new KeyboardEvent("keydown", { key: "/", code: "Slash", shiftKey: true, bubbles: true, cancelable: true, ...chord });
    window.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
    expect(returning.start).not.toHaveBeenCalled();
  });

  describe("approval help", () => {
    const seenState = (tipsEnabled = true): TourState => ({ ...DEFAULT_TOUR_STATE, tipsEnabled, scenarios: { "approval-card-v1": { seenAt: "2026-01-01T00:00:00.000Z" } } });
    function withState(state: TourState) {
      const created = createApi(returningDecision);
      created.getState.mockImplementation(async () => ({ ok: true, state, decision: returningDecision }));
      return created;
    }

    it("opens in one window and returns the latest seen state to a second window with a stale boot read", async () => {
      const home = mkdtempSync(join(tmpdir(), "approval-help-windows-"));
      const previousHome = process.env.AVE_HOME;
      process.env.AVE_HOME = home;
      try {
        const host = await import("../../../../main/tour-state-store.js");
        const readLegacy = () => false;
        const first = withState(DEFAULT_TOUR_STATE);
        const second = withState(DEFAULT_TOUR_STATE);
        for (const window of [first, second]) {
          window.claimApprovalHelp.mockImplementation(async (token) => ({
            ok: true, ...await host.claimApprovalHelp({ token, owner: window, isCurrent: () => true }, readLegacy),
          }));
          window.ackApprovalHelp.mockImplementation(async (token) => ({
            ok: true, ...await host.ackApprovalHelp(token, window, readLegacy),
          }));
          window.releaseApprovalHelp.mockImplementation(async (token) => {
            await host.releaseApprovalHelp(token, window);
            return { ok: true };
          });
        }
        const card: ApprovalRequest = {
          id: "first-window", category: "tool", toolName: "web_fetch", toolCategory: "network",
          args: { url: "https://example.com" }, reason: "Review access", createdAt: 1, requireExplicit: false,
        };
        const secondWindow = renderHook(() => useOnboardingTourController(second.api));
        await waitFor(() => expect(secondWindow.result.current.tourState).toEqual(DEFAULT_TOUR_STATE));
        render(<FocusedApprovalPane api={first.api} request={card} />);
        const toggle = screen.getByTestId("approval-help-toggle");
        await waitFor(() => expect(toggle.getAttribute("aria-expanded")).toBe("true"));
        const opening = screen.getByTestId("approval-help").querySelector("p");
        assert(opening);
        act(() => { triggerIntersection(opening); });
        await waitFor(() => expect(first.ackApprovalHelp).toHaveBeenCalledOnce());
        await first.ackApprovalHelp.mock.results[0]?.value;
        fireEvent.click(toggle);
        const secondCard = render(
          <ApprovalHelpContext.Provider value={secondWindow.result.current.approvalHelp}>
            <ApprovalLaneCard conversationLabel="Second conversation" queue={[{ ...card, id: "second-window" }]} onDecide={vi.fn()} />
          </ApprovalHelpContext.Provider>,
        );
        await act(async () => {
          expect(await second.claimApprovalHelp.mock.results[0]?.value).toMatchObject({ ok: true, claimed: false });
        });
        expect(secondWindow.result.current.tourState?.scenarios["approval-card-v1"]?.seenAt).toEqual(expect.any(String));
        expect(second.claimApprovalHelp).toHaveBeenCalledOnce();
        expect(within(secondCard.container).getByTestId("approval-help-toggle").getAttribute("aria-expanded")).toBe("false");
        expect(toggle.getAttribute("aria-expanded")).toBe("false");
      } finally {
        if (previousHome === undefined) delete process.env.AVE_HOME;
        else process.env.AVE_HOME = previousHome;
        rmSync(home, { recursive: true, force: true });
      }
    });

    it("keeps a closed lesson closed when pane focus remounts the same unattributed request", async () => {
      const { api, claimApprovalHelp, ackApprovalHelp } = withState(DEFAULT_TOUR_STATE);
      claimApprovalHelp.mockResolvedValue({ ok: true, claimed: true, state: DEFAULT_TOUR_STATE });
      ackApprovalHelp.mockResolvedValue({ ok: true, acknowledged: true, state: seenState() });
      const request: ApprovalRequest = {
        id: "unattributed", category: "tool", toolName: "web_fetch", toolCategory: "network",
        args: { url: "https://example.com" }, reason: "Review access", createdAt: 1, requireExplicit: false,
      };
      render(<FocusedApprovalPane api={api} request={request} />);
      const first = screen.getByTestId("approval-help-toggle");
      await waitFor(() => expect(first.getAttribute("aria-expanded")).toBe("true"));
      const opening = screen.getByTestId("approval-help").querySelector("p");
      assert(opening);
      act(() => { triggerIntersection(opening); });
      await waitFor(() => expect(ackApprovalHelp).toHaveBeenCalledOnce());
      fireEvent.click(first);
      expect(first.getAttribute("aria-expanded")).toBe("false");
      act(() => screen.getByRole("button", { name: "Right pane" }).focus());
      const remounted = screen.getByTestId("approval-help-toggle");
      expect(remounted).not.toBe(first);
      expect(remounted.getAttribute("aria-expanded")).toBe("false");
      expect(claimApprovalHelp).toHaveBeenCalledOnce();
    });

    it("reads the current tips state even from a guide retained across a settings change", async () => {
      const { api, claimApprovalHelp, setGuideHidden } = withState(DEFAULT_TOUR_STATE);
      setGuideHidden.mockResolvedValue({ ok: true, state: { ...DEFAULT_TOUR_STATE, tipsEnabled: false } });
      const { result } = renderHook(() => useOnboardingTourController(api));
      await waitFor(() => expect(result.current.tourState).not.toBeNull());
      const guide = result.current.approvalHelp;
      await act(async () => { await result.current.setGuideHidden(true); });
      expect(await guide.claim("req-1")).toBe(false);
      expect(claimApprovalHelp).not.toHaveBeenCalled();
    });

    it("never opens the help by itself before the state is read, once it was seen, or with tips turned off", async () => {
      const unread = createApi(returningDecision);
      unread.getState.mockImplementation(() => new Promise(() => undefined));
      const pending = renderHook(() => useOnboardingTourController(unread.api));
      expect(await pending.result.current.approvalHelp.claim("req-1")).toBe(false);
      pending.unmount();

      for (const state of [seenState(), { ...DEFAULT_TOUR_STATE, tipsEnabled: false }]) {
        const { api, claimApprovalHelp } = withState(state);
        const { result, unmount } = renderHook(() => useOnboardingTourController(api));
        await waitFor(() => expect(result.current.tourState).not.toBeNull());
        expect(await result.current.approvalHelp.claim("req-1")).toBe(false);
        expect(claimApprovalHelp).not.toHaveBeenCalled();
        unmount();
      }
      expect(unread.claimApprovalHelp).not.toHaveBeenCalled();
    });
  });
});
