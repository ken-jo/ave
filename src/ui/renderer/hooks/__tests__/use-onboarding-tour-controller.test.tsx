import { act, cleanup, render, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FIRST_BOOT_SCENARIO_ID } from "../../../../shared/first-boot-tour.js";
import { DEFAULT_TOUR_STATE, type OnboardingDecision } from "../../../../shared/tour-contract.js";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "../../../../components/ui/dialog.js";
import { ApprovalDock } from "../../components/permissions/ApprovalDock.js";
import { useOnboardingTourController } from "../use-onboarding-tour-controller.js";

const freshDecision: OnboardingDecision = {
  welcomeOutcome: null, returning: false, autoWelcome: true, releaseProposals: false,
};

function createApi(decision: OnboardingDecision = freshDecision) {
  const api = {
    hasApiKey: vi.fn(async () => true),
    onboarding: { listPending: vi.fn(async () => ({ ok: true, pending: [] })) },
    tour: {
      getState: vi.fn(async () => ({ ok: true, state: DEFAULT_TOUR_STATE, decision })),
      start: vi.fn(async () => ({ ok: true, scenarioId: FIRST_BOOT_SCENARIO_ID })),
    },
  };
  return { api: api as never, ...api.tour, listPending: api.onboarding.listPending, hasApiKey: api.hasApiKey };
}

describe("useOnboardingTourController", () => {
  afterEach(cleanup);

  it("uses the main decision even if the independent composer key probe disagrees", async () => {
    const { api, start, listPending } = createApi();
    const { result, rerender } = renderHook(() => useOnboardingTourController(api));
    await waitFor(() => expect(start).toHaveBeenCalledExactlyOnceWith(FIRST_BOOT_SCENARIO_ID));
    expect(result.current.effectiveHasApiKey).toBe(true);
    rerender();
    expect(start).toHaveBeenCalledOnce();
    expect(listPending).not.toHaveBeenCalled();
  });

  it("releases proposals once on Welcome completion and opens the installer", async () => {
    const { api, start, listPending } = createApi();
    const { result, rerender } = renderHook(() => useOnboardingTourController(api));
    await waitFor(() => expect(start).toHaveBeenCalledOnce());
    act(() => result.current.onTourComplete(FIRST_BOOT_SCENARIO_ID));
    await waitFor(() => expect(listPending).toHaveBeenCalledOnce());
    expect(result.current.documentEngineOnboardingOpen).toBe(true);
    act(() => result.current.dismissDocumentEngineOnboarding());
    rerender();
    act(() => result.current.onTourComplete(FIRST_BOOT_SCENARIO_ID));
    expect(result.current.documentEngineOnboardingOpen).toBe(false);
    expect(listPending).toHaveBeenCalledOnce();
  });

  it("releases proposals on Skip or Close for now without opening the installer", async () => {
    const { api, start, listPending } = createApi();
    const { result } = renderHook(() => useOnboardingTourController(api));
    await waitFor(() => expect(start).toHaveBeenCalledOnce());
    act(() => result.current.onTourClose("terminal-tab-v1"));
    expect(listPending).not.toHaveBeenCalled();
    act(() => result.current.onTourClose(FIRST_BOOT_SCENARIO_ID));
    await waitFor(() => expect(listPending).toHaveBeenCalledOnce());
    expect(result.current.documentEngineOnboardingOpen).toBe(false);
  });

  it("waits for a boot modal before requesting proposals on a returning profile", async () => {
    const { api, getState, start, listPending, hasApiKey } = createApi({
      ...freshDecision, returning: true, autoWelcome: false, releaseProposals: true,
    });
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
    const { api, start, listPending } = createApi();
    const { result } = renderHook(() => useOnboardingTourController(api));
    await waitFor(() => expect(start).toHaveBeenCalledOnce());
    const approval = render(<ApprovalDock conversationLabel="Conversation" onDecide={vi.fn()} queue={[{
      id: "approval", category: "tool", toolName: "read_file", toolCategory: "read", args: {},
      reason: "Review the file operation", createdAt: Date.now(), requireExplicit: false,
    }]} />);
    act(() => result.current.onTourClose(FIRST_BOOT_SCENARIO_ID));
    expect(listPending).not.toHaveBeenCalled();
    approval.unmount();
    await waitFor(() => expect(listPending).toHaveBeenCalledOnce());
  });

  it("requests proposals when the host suppresses Welcome for damaged canonical state", async () => {
    const { api, start, listPending } = createApi({
      ...freshDecision, autoWelcome: false, releaseProposals: true,
    });
    renderHook(() => useOnboardingTourController(api));
    await waitFor(() => expect(listPending).toHaveBeenCalledOnce());
    expect(start).not.toHaveBeenCalled();
  });

  it("does not present onboarding when the IPC itself fails", async () => {
    const { api, getState, start, listPending } = createApi();
    getState.mockRejectedValue(new Error("read failed"));
    await act(async () => { renderHook(() => useOnboardingTourController(api)); });
    expect(getState).toHaveBeenCalledOnce();
    expect(start).not.toHaveBeenCalled();
    expect(listPending).not.toHaveBeenCalled();
  });
});
