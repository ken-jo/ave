import { DEFAULT_TOUR_STATE } from "../../../../shared/tour-contract.js";
import { FIRST_BOOT_SCENARIO_ID } from "../../../../shared/first-boot-tour.js";
import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { useOnboardingTourController } from "../use-onboarding-tour-controller.js";

function createApi(options: {
  completedScenario?: boolean;
  stateReadFailed?: boolean;
  welcomeSettled?: boolean;
  hasApiKey?: boolean;
  hasConversations?: boolean;
  stateExists?: boolean;
  legacyCompleted?: boolean;
  activeProvider?: boolean;
} = {}) {
  const start = vi.fn(async () => ({ ok: true, scenarioId: FIRST_BOOT_SCENARIO_ID }));
  const updateSettings = vi.fn(async () => ({ ok: true }));
  const hasApiKey = vi.fn(async () => options.hasApiKey ?? false);
  const getSettings = vi.fn(async () => ({
    features: { onboardingCompleted: options.legacyCompleted ?? false },
    llm: { activeChatRuntime: { kind: "api" } },
    activeChatModel: { kind: options.activeProvider ? "api" : "none" },
  }));
  const chatSessions = vi.fn(async () => ({ sessions: options.hasConversations ? [{ id: "prior-session" }] : [] }));
  const listPending = vi.fn(async () => ({ ok: true as const, pending: [] }));
  const api = {
    hasApiKey,
    getSettings,
    chatSessions,
    updateSettings,
    onboarding: { listPending },
    tour: {
      getState: vi.fn(async () => options.stateReadFailed ? {
        ok: false, error: "read-failed", message: "Unable to read tour state",
        ...(options.welcomeSettled && { welcomeSettled: true }),
      } : ({
        ok: true,
        stateExists: options.stateExists ?? options.completedScenario ?? false,
        state: {
          ...DEFAULT_TOUR_STATE,
          scenarios: options.completedScenario
            ? { [FIRST_BOOT_SCENARIO_ID]: { completedAt: "2026-01-01T00:00:00.000Z" } }
            : {},
        },
      })),
      start,
    },
  };
  return { api: api as never, getState: api.tour.getState, getSettings, hasApiKey, chatSessions, listPending, start, updateSettings };
}

describe("useOnboardingTourController", () => {
  it("starts the optional tour once for a fresh keyless workspace and handles a dismissal once without writing settings", async () => {
    const { api, start, updateSettings, listPending } = createApi();
    const { result, rerender } = renderHook(() => useOnboardingTourController(api));

    await waitFor(() => expect(start).toHaveBeenCalledWith(FIRST_BOOT_SCENARIO_ID));
    rerender();
    expect(start).toHaveBeenCalledTimes(1);

    act(() => result.current.onTourDismiss());
    expect(result.current.documentEngineOnboardingOpen).toBe(false);
    expect(updateSettings).not.toHaveBeenCalled();
    // A dismissal is not a completion: the user said they did not want to be walked through the app, so no proposal is put in
    // front of them either.
    expect(listPending).not.toHaveBeenCalled();

    act(() => result.current.onTourComplete());
    expect(updateSettings).not.toHaveBeenCalled();
  });

  it("asks the host for proposals once, after the tour completes", async () => {
    const { api, start, listPending, updateSettings } = createApi();
    const { result, rerender } = renderHook(() => useOnboardingTourController(api));

    await waitFor(() => expect(start).toHaveBeenCalledWith(FIRST_BOOT_SCENARIO_ID));
    expect(listPending).not.toHaveBeenCalled();

    act(() => result.current.onTourComplete());
    await waitFor(() => expect(listPending).toHaveBeenCalledTimes(1));
    expect(result.current.documentEngineOnboardingOpen).toBe(true);
    act(() => result.current.dismissDocumentEngineOnboarding());
    expect(result.current.documentEngineOnboardingOpen).toBe(false);

    // The gate opens once per launch, however many times the tree re-renders.
    rerender();
    act(() => result.current.onTourComplete());
    expect(listPending).toHaveBeenCalledTimes(1);
    expect(updateSettings).not.toHaveBeenCalled();
  });

  it("asks for proposals at boot for a returning user, who gets no tour", async () => {
    const returning = createApi({ completedScenario: true });
    renderHook(() => useOnboardingTourController(returning.api));

    await waitFor(() => expect(returning.listPending).toHaveBeenCalledTimes(1));
    expect(returning.start).not.toHaveBeenCalled();
    expect(returning.getSettings).not.toHaveBeenCalled();
  });

  it("does not start for a returning user or an already configured provider", async () => {
    const returning = createApi({ completedScenario: true });
    renderHook(() => useOnboardingTourController(returning.api));
    await waitFor(() => expect(returning.getState).toHaveBeenCalled());
    expect(returning.start).not.toHaveBeenCalled();

    const configured = createApi({ hasApiKey: true });
    renderHook(() => useOnboardingTourController(configured.api));
    await waitFor(() => expect(configured.hasApiKey).toHaveBeenCalled());
    expect(configured.start).not.toHaveBeenCalled();
  });
  it("does not automatically replay a tour when state is unavailable", async () => {
    const fresh = createApi();
    fresh.getState.mockRejectedValue(new Error("read failed"));
    renderHook(() => useOnboardingTourController(fresh.api));
    await waitFor(() => expect(fresh.getState).toHaveBeenCalledTimes(1));
    expect(fresh.start).not.toHaveBeenCalled();
    expect(fresh.listPending).not.toHaveBeenCalled();
    expect(fresh.updateSettings).not.toHaveBeenCalled();
  });

  it("does not start for a returning keyless workspace with no tour file", async () => {
    const returning = createApi({ hasConversations: true });
    renderHook(() => useOnboardingTourController(returning.api));
    await waitFor(() => expect(returning.chatSessions).toHaveBeenCalledWith(expect.objectContaining({ limit: 1 })));
    expect(returning.start).not.toHaveBeenCalled();
  });

  it("does not start for a configured keyless provider with no tour file", async () => {
    const returning = createApi({ activeProvider: true });
    await act(async () => { renderHook(() => useOnboardingTourController(returning.api)); });
    expect(returning.getState).toHaveBeenCalledOnce();
    expect(returning.start).not.toHaveBeenCalled();
  });

  it("does not start when only other tour state exists", async () => {
    const returning = createApi({ stateExists: true });
    await act(async () => { renderHook(() => useOnboardingTourController(returning.api)); });
    expect(returning.getState).toHaveBeenCalledOnce();
    expect(returning.start).not.toHaveBeenCalled();
  });

  it("requests proposals when the host read a legacy outcome but could not write its import", async () => {
    const returning = createApi({ stateReadFailed: true, welcomeSettled: true });
    renderHook(() => useOnboardingTourController(returning.api));
    await waitFor(() => expect(returning.listPending).toHaveBeenCalledOnce());
    expect(returning.getSettings).not.toHaveBeenCalled();
    expect(returning.start).not.toHaveBeenCalled();
  });

  it("requests proposals when the legacy completion is known despite a read or import failure", async () => {
    const returning = createApi({ stateReadFailed: true, legacyCompleted: true });
    renderHook(() => useOnboardingTourController(returning.api));
    await waitFor(() => expect(returning.listPending).toHaveBeenCalledOnce());
    expect(returning.getSettings).toHaveBeenCalledOnce();
    expect(returning.start).not.toHaveBeenCalled();
    expect(returning.updateSettings).not.toHaveBeenCalled();
  });

});
