import { act, cleanup, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import "../../../../../test/renderer/setup.js";
import { FIRST_BOOT_SCENARIO_ID } from "../../../../shared/first-boot-tour.js";
import { DEFAULT_TOUR_STATE, type OnboardingDecision, type ReleaseScenarioId, type TourState } from "../../../../shared/tour-contract.js";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "../../../../components/ui/dialog.js";
import { ApprovalDock } from "../../components/permissions/ApprovalDock.js";
import { useOnboardingTourController } from "../use-onboarding-tour-controller.js";
import { getOnboardingBlockerCount } from "../../../../components/ui/modal-presence.js";
import { deferred } from "../../../../__tests__/support/deferred.js";
import { OnboardingEducation } from "../../components/OnboardingEducation.js";
import { GuideCue } from "../../onboarding/GuideCue.js";

const freshDecision: OnboardingDecision = {
  welcomeOutcome: null, returning: false, autoWelcome: true, releaseProposals: false,
};
const returningDecision: OnboardingDecision = {
  welcomeOutcome: "completed", returning: true, autoWelcome: false, releaseProposals: true,
};

function createApi(decision: OnboardingDecision = freshDecision) {
  const startHandlers = new Set<(payload: { scenarioId: string }) => void>();
  const tipsHandlers = new Set<(enabled: boolean) => void>();
  const releaseHandlers = new Set<(id: ReleaseScenarioId) => void>();
  const availabilityHandlers = new Set<() => void>();
  const saved = (state: TourState = DEFAULT_TOUR_STATE) => vi.fn(async (..._args: unknown[]) => ({ ok: true, state }) as { ok: boolean; state: TourState });
  const api = {
    hasApiKey: vi.fn(async () => true),
    getAppInfo: vi.fn(async () => ({ version: "0.16.0" })),
    onboarding: { listPending: vi.fn(async () => ({ ok: true, pending: [] })) },
    tour: {
      getState: vi.fn(async () => ({ ok: true, state: DEFAULT_TOUR_STATE, decision }) as unknown),
      start: vi.fn(async () => ({ ok: true, scenarioId: FIRST_BOOT_SCENARIO_ID })),
      markSeen: saved(),
      markComplete: saved(),
      dismiss: saved(),
      completeMilestone: saved(),
      setGuideHidden: saved(),
      setTipsEnabled: saved({ ...DEFAULT_TOUR_STATE, tipsEnabled: false }),
      claimAutoTip: vi.fn(async (..._args: unknown[]) => ({ ok: true, granted: true, token: "test-token" }) as unknown),
      ackShown: saved(),
      release: vi.fn(async (_token: string) => ({ ok: true })),
      onAutoTipAvailable: (handler: () => void) => {
        availabilityHandlers.add(handler);
        return () => availabilityHandlers.delete(handler);
      },
      onReleaseSeen: (handler: (id: ReleaseScenarioId) => void) => {
        releaseHandlers.add(handler);
        return () => releaseHandlers.delete(handler);
      },
      onTipsEnabledChanged: (handler: (enabled: boolean) => void) => {
        tipsHandlers.add(handler);
        return () => tipsHandlers.delete(handler);
      },
      onStart: (handler: (payload: { scenarioId: string }) => void) => {
        startHandlers.add(handler);
        return () => startHandlers.delete(handler);
      },
    },
  };
  const emitStart = (scenarioId: string) => {
    for (const handler of startHandlers) handler({ scenarioId });
  };
  const emitTips = (enabled: boolean) => { for (const handler of tipsHandlers) handler(enabled); };
  const emitAvailability = () => { for (const handler of availabilityHandlers) handler(); };
  return { api: api as never, ...api.tour, emitReleaseSeen: (id: ReleaseScenarioId) => { for (const handler of releaseHandlers) handler(id); }, emitAvailability, emitTips, listPending: api.onboarding.listPending, hasApiKey: api.hasApiKey, emitStart };
}

function CompetingEducation({ api }: { api: Parameters<typeof useOnboardingTourController>[0] }) {
  const onboarding = useOnboardingTourController(api);
  return (
    <main>
      <div>
        <GuideCue lesson="terminal-tab-v1" surfaceKey="terminal" shown />
        <button type="button" data-guide-anchor="terminal-access">Terminal</button>
      </div>
      <OnboardingEducation onboarding={onboarding} onOpenDestination={() => undefined} />
    </main>
  );
}

describe("useOnboardingTourController", () => {
  afterEach(cleanup);

  it.each(["before", "after"])("retries a guide when availability arrives %s their refusal", async (order) => {
    const host = createApi(returningDecision);
    const refusal = deferred<unknown>();
    const bounds = vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 160, 24));
    const focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    host.claimAutoTip
      .mockImplementationOnce(() => refusal.promise)
      .mockResolvedValue({ ok: true, granted: true, token: "terminal-token" });
    try {
      render(<CompetingEducation api={host.api} />);
      await waitFor(() => expect(host.claimAutoTip).toHaveBeenCalledOnce());
      if (order === "before") await act(async () => host.emitAvailability());
      expect(host.claimAutoTip).toHaveBeenCalledOnce();
      await act(async () => refusal.resolve({ ok: true, granted: false, reason: "budget-reserved" }));
      if (order === "after") {
        expect(host.claimAutoTip).toHaveBeenCalledOnce();
        await act(async () => host.emitAvailability());
      }
      expect(await screen.findByTestId("surface-guide")).toBeTruthy();
      await waitFor(() => expect(host.ackShown).toHaveBeenCalledExactlyOnceWith("terminal-token"));
      expect(host.claimAutoTip.mock.calls).toEqual([["terminal-tab-v1"], ["terminal-tab-v1"]]);
    } finally {
      cleanup();
      focus.mockRestore();
      bounds.mockRestore();
    }
  });

  it("starts Welcome from the host decision even if the independent composer key probe disagrees", async () => {
    const { api, start, listPending } = createApi();
    const { result, rerender } = renderHook(() => useOnboardingTourController(api));
    await waitFor(() => expect(start).toHaveBeenCalledExactlyOnceWith(FIRST_BOOT_SCENARIO_ID));
    expect(result.current.effectiveHasApiKey).toBe(true);
    rerender();
    expect(start).toHaveBeenCalledOnce();
    expect(listPending).not.toHaveBeenCalled();
  });

  it("starts Welcome only in the window that reserved it and acknowledges when shown", async () => {
    const winner = createApi();
    const other = createApi();
    other.claimAutoTip.mockResolvedValueOnce({ ok: true, granted: false, reason: "budget-reserved" });
    const first = renderHook(() => useOnboardingTourController(winner.api));
    const second = renderHook(() => useOnboardingTourController(other.api));
    await waitFor(() => expect(second.result.current.welcomeStartupSettled).toBe(true));
    await waitFor(() => expect(winner.start).toHaveBeenCalledOnce());
    expect(other.start).not.toHaveBeenCalled();
    act(() => winner.emitStart(FIRST_BOOT_SCENARIO_ID));
    expect(first.result.current.welcomeRequest?.kind).toBe("automatic");
    expect(second.result.current.welcomeRequest).toBeNull();
    expect(winner.ackShown).not.toHaveBeenCalled();
    act(() => first.result.current.markWelcomeSeen());
    expect(winner.ackShown).toHaveBeenCalledExactlyOnceWith("test-token");
    expect(other.ackShown).not.toHaveBeenCalled();
  });

  it("returns an unseen Welcome reservation when its window unmounts", async () => {
    const fresh = createApi();
    const { unmount } = renderHook(() => useOnboardingTourController(fresh.api));
    await waitFor(() => expect(fresh.start).toHaveBeenCalledOnce());
    act(() => fresh.emitStart(FIRST_BOOT_SCENARIO_ID));
    unmount();
    expect(fresh.release).toHaveBeenCalledExactlyOnceWith("test-token");
    expect(fresh.ackShown).not.toHaveBeenCalled();
  });

  it("settles Welcome startup after the automatic start finishes or the host declines to start", async () => {
    const fresh = createApi();
    const startResult = deferred<{ ok: boolean; scenarioId: string }>();
    fresh.start.mockReturnValueOnce(startResult.promise);
    const first = renderHook(() => useOnboardingTourController(fresh.api));
    expect(first.result.current.welcomeStartupSettled).toBe(false);
    expect(first.result.current.welcomeStartCount).toBe(0);
    await waitFor(() => expect(first.result.current.welcomeStartCount).toBe(1));
    expect(first.result.current.welcomeStartupSettled).toBe(false);
    startResult.resolve({ ok: true, scenarioId: FIRST_BOOT_SCENARIO_ID });
    await waitFor(() => expect(first.result.current.welcomeStartupSettled).toBe(true));
    expect(first.result.current.welcomeStartCount).toBe(1);
    expect(fresh.start).toHaveBeenCalledOnce();

    const returning = createApi(returningDecision);
    const second = renderHook(() => useOnboardingTourController(returning.api));
    await waitFor(() => expect(second.result.current.welcomeStartupSettled).toBe(true));
    expect(second.result.current.welcomeStartCount).toBe(0);
    expect(returning.start).not.toHaveBeenCalled();
  });

  it("turns each Welcome start event into a request, and ignores other scenarios", async () => {
    const fresh = createApi();
    const { result } = renderHook(() => useOnboardingTourController(fresh.api));
    await waitFor(() => expect(fresh.start).toHaveBeenCalledOnce());
    expect(result.current.welcomeRequest).toBeNull();
    act(() => fresh.emitStart(FIRST_BOOT_SCENARIO_ID));
    expect(result.current.welcomeRequest).toMatchObject({ seq: 1, kind: "automatic", invoker: null });
    act(() => fresh.emitStart("terminal-tab-v1"));
    expect(result.current.welcomeRequest?.seq).toBe(1);
  });

  it("takes each start's own token in the task it accepts it, a newer start replacing the older one, and drops it on unmount", async () => {
    const { api, emitStart, start } = createApi(returningDecision);
    const { result, unmount } = renderHook(() => useOnboardingTourController(api));
    await waitFor(() => expect(result.current.tourState).not.toBeNull());
    expect(start).not.toHaveBeenCalled();
    const before = getOnboardingBlockerCount();
    act(() => emitStart(FIRST_BOOT_SCENARIO_ID));
    expect(getOnboardingBlockerCount()).toBe(before + 1);
    const first = result.current.welcomeRequest;
    act(() => emitStart(FIRST_BOOT_SCENARIO_ID));
    // The second start's token replaces the first one's: one outstanding token, owned by the latest start.
    expect(getOnboardingBlockerCount()).toBe(before + 1);
    first?.releaseHold();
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
      expect(result.current.welcomeRequest).toMatchObject({ seq: 1, kind: "replay", invoker: button });
      act(() => returning.emitStart(FIRST_BOOT_SCENARIO_ID));
      expect(result.current.welcomeRequest).toMatchObject({ seq: 2, kind: "automatic", invoker: null });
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

  it("holds automatic guides until Welcome settles on a fresh profile, and releases them at once on a returning one", async () => {
    const fresh = createApi();
    const { result } = renderHook(() => useOnboardingTourController(fresh.api));
    await waitFor(() => expect(fresh.start).toHaveBeenCalledOnce());
    expect(result.current.educationReady).toBe(false);
    await act(async () => {
      await result.current.settleWelcome("dismiss");
    });
    expect(result.current.educationReady).toBe(true);
    cleanup();

    const returning = createApi(returningDecision);
    const second = renderHook(() => useOnboardingTourController(returning.api));
    await waitFor(() => expect(second.result.current.educationReady).toBe(true));
  });

  it("expects a grant only while the launch's tip is neither held nor shown", async () => {
    const returning = createApi(returningDecision);
    const { result } = renderHook(() => useOnboardingTourController(returning.api));
    const expects = () => result.current.autoTip.expectsGrant?.("approval-card-v1");
    expect(expects()).toBe(false);
    await waitFor(() => expect(result.current.tourState).not.toBeNull());
    expect(expects()).toBe(true);
    await result.current.autoTip.claim("approval-card-v1");
    expect(expects()).toBe(false);
    act(() => result.current.autoTip.release("test-token"));
    expect(expects()).toBe(true);
    await result.current.autoTip.claim("approval-card-v1");
    act(() => {
      result.current.autoTip.ackShown("test-token");
      result.current.autoTip.release("test-token");
    });
    expect(expects()).toBe(false);
  });

  it("asks the host for the launch's automatic opportunity and records each guide outcome", async () => {
    const returning = createApi(returningDecision);
    const { result } = renderHook(() => useOnboardingTourController(returning.api));
    await waitFor(() => expect(result.current.tourState).not.toBeNull());
    expect(await result.current.autoTip.claim("terminal-tab-v1")).toEqual({ token: "test-token" });
    returning.claimAutoTip.mockResolvedValueOnce({ ok: true, granted: false, reason: "budget-spent" });
    expect(await result.current.autoTip.claim("browser-tab-v1")).toBe("budget-spent");
    returning.claimAutoTip.mockResolvedValueOnce({ ok: false, error: "read-failed", message: "x" });
    expect(await result.current.autoTip.claim("browser-tab-v1")).toBe("failed");
    returning.claimAutoTip.mockRejectedValueOnce(new Error("gone"));
    expect(await result.current.autoTip.claim("browser-tab-v1")).toBe("failed");
    act(() => {
      result.current.recordGuide("terminal-tab-v1", "seen");
      result.current.recordGuide("terminal-tab-v1", "complete");
      result.current.recordGuide("browser-tab-v1", "dismiss");
    });
    expect(returning.markSeen).toHaveBeenCalledWith("terminal-tab-v1");
    expect(returning.markComplete).toHaveBeenCalledWith("terminal-tab-v1");
    expect(returning.dismiss).toHaveBeenCalledWith("browser-tab-v1");
  });

  it("turns this window's guide replay into a request with the control that asked, and saves the tips switch", async () => {
    const returning = createApi(returningDecision);
    const { result } = renderHook(() => useOnboardingTourController(returning.api));
    await waitFor(() => expect(result.current.tourState).not.toBeNull());
    const button = document.createElement("button");
    document.body.append(button);
    button.focus();
    try {
      act(() => result.current.replayGuide("browser-tab-v1"));
      expect(returning.start).toHaveBeenCalledWith("browser-tab-v1");
      act(() => returning.emitStart("browser-tab-v1"));
      expect(result.current.guideRequest).toEqual({ seq: 1, lesson: "browser-tab-v1", invoker: button });
      // Welcome's own start is not a guide request.
      act(() => returning.emitStart(FIRST_BOOT_SCENARIO_ID));
      expect(result.current.guideRequest?.seq).toBe(1);
    } finally {
      button.remove();
    }
    await act(async () => {
      expect(await result.current.setTipsEnabled(false)).toBe(true);
    });
    expect(returning.setTipsEnabled).toHaveBeenCalledWith(false);
    expect(result.current.tourState?.tipsEnabled).toBe(false);
  });

  it("applies another window's opt-out even if a stale mutation response arrives later", async () => {
    const returning = createApi(returningDecision);
    const { result } = renderHook(() => useOnboardingTourController(returning.api));
    await waitFor(() => expect(result.current.tourState?.tipsEnabled).toBe(true));
    act(() => returning.emitTips(false));
    expect(result.current.tourState?.tipsEnabled).toBe(false);
    await act(async () => { await result.current.setGuideHidden(true); });
    expect(result.current.tourState?.tipsEnabled).toBe(false);
    act(() => returning.emitTips(true));
    expect(result.current.tourState?.tipsEnabled).toBe(true);
  });

  it.each(["0.16.1", "0.17.0-beta.1", "0.18.0"])("offers no release notes in %s", async (version) => {
    const returning = createApi(returningDecision);
    const getAppInfo = vi.fn(async () => ({ version }));
    const api = Object.assign(returning.api as object, { getAppInfo }) as never;
    const { result } = renderHook(() => useOnboardingTourController(api));
    await act(async () => { await getAppInfo.mock.results[0]?.value; });
    expect(result.current.whatsNew).toBeNull();
    expect(result.current.releaseNotice).toBeNull();
  });

  it("offers the 0.17.4 notes after the 0.17.0 notes were seen", async () => {
    const returning = createApi(returningDecision);
    const api = Object.assign(returning.api as object, { getAppInfo: async () => ({ version: "0.17.4" }) }) as never;
    const { result } = renderHook(() => useOnboardingTourController(api));
    await waitFor(() => expect(result.current.releaseNotice).toBe("release-0.17.4"));
    act(() => returning.emitReleaseSeen("release-0.17.0"));
    expect(result.current.releaseNotice).toBe("release-0.17.4");
    act(() => returning.emitReleaseSeen("release-0.17.4"));
    expect(result.current.releaseNotice).toBeNull();
    expect(result.current.whatsNew).toBe("release-0.17.4");
  });

  it("keeps a cross-window release acknowledgement after an older state reply", async () => {
    const returning = createApi(returningDecision);
    const stale = deferred<{ ok: boolean; state: TourState }>();
    returning.setGuideHidden.mockReturnValueOnce(stale.promise);
    const { result } = renderHook(() => useOnboardingTourController(returning.api));
    await waitFor(() => expect(result.current.releaseNotice).toBe("release-0.16.0"));
    act(() => { void result.current.setGuideHidden(true); });
    act(() => returning.emitReleaseSeen("release-0.16.0"));
    expect(result.current.releaseNotice).toBeNull();
    await act(async () => stale.resolve({ ok: true, state: { ...DEFAULT_TOUR_STATE, guideHidden: true } }));
    expect(result.current.releaseNotice).toBeNull();
    expect(result.current.whatsNew).toBe("release-0.16.0");
  });

});
