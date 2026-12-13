// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useRoutineOverlay } from "../use-routine-overlay.js";
import { useOnboardingTourController } from "../use-onboarding-tour-controller.js";
import { ApprovalLaneCard } from "../../components/permissions/ApprovalDock.js";
import { BrowserPagePrompts } from "../../components/BrowserPagePrompts.js";
import { QuestionOverlay } from "../../components/QuestionOverlay.js";
import { SpotlightTour, type SpotlightTourApi } from "../../components/SpotlightTour.js";
import { getOnboardingBlockerCount } from "../../../../components/ui/modal-presence.js";
import { __setBrowserPageStatusForTest } from "../../preview/browser-page-status.js";
import type { BrowserWorkspaceState } from "../../../../shared/browser-workspace.js";
import type { OverlayItem } from "../../context/OverlayContext.js";
import { pendingOnboardingProposals } from "../../../../main/onboarding-proposal-store.js";
import type { PluginManifestFields, PluginOnboardingAction } from "../../../../plugins/public-contract.js";
import { DEFAULT_TOUR_STATE } from "../../../../shared/tour-contract.js";
import { TEST_IDS } from "../../../../shared/test-ids.js";
import { FIRST_BOOT_SCENARIO_ID } from "../../../../shared/first-boot-tour.js";
import { deferred } from "../../../../__tests__/support/deferred.js";

/**
 * Answering an onboarding proposal from the renderer.
 *
 * The answer is recorded whichever way it went, and accepting performs the
 * DECLARED action and nothing else: text into a composer, or the settings view
 * onto a settings section. A proposal must never travel the `imported_trigger` path the
 * insertion cards use, because nothing about it starts a turn.
 */
const TILE = "group-1";

const manifest = {
  id: "example",
  onboarding: {
    highlights: [{
      id: "configure",
      copy: { en: { headline: "Configure the extension", body: "Review the available settings.", actionLabel: "Open Settings" } },
      action: { kind: "settings", path: "plugin-config" },
    }],
  },
} satisfies Pick<PluginManifestFields, "id" | "onboarding">;

function manifestProposal() {
  const pending = pendingOnboardingProposals(
    [{ pluginId: manifest.id, onboarding: manifest.onboarding }], { answers: {} }, new Set(), "en",
  );
  const [head] = pending;
  if (!head) throw new Error("Expected a manifest proposal");
  const item: OverlayItem = {
    id: `proposal:${head.key}`,
    source: { kind: "proposal", pluginId: head.pluginId, proposalId: head.proposalId, action: head.action },
    title: head.headline,
    summary: head.body,
    running: false,
    primaryActionLabel: head.actionLabel,
    createdAt: new Date().toISOString(),
  };
  return { pending, item };
}

function bootProposalController(listPending: () => Promise<unknown>) {
  const api = {
    hasApiKey: async () => true,
    tour: {
      getState: async () => ({
        ok: true,
        state: DEFAULT_TOUR_STATE,
        decision: { welcomeOutcome: null, returning: true, autoWelcome: false, releaseProposals: true },
      }),
      onStart: () => () => undefined,
    },
    onboarding: { listPending },
  };
  renderHook(() => useOnboardingTourController(api as never));
}

function proposalItem(action: PluginOnboardingAction): OverlayItem {
  return {
    id: "proposal:meeting:first-task",
    source: { kind: "proposal", pluginId: "meeting", proposalId: "first-task", action },
    title: "Record this meeting?",
    summary: "Recording, transcript and summary, in one step.",
    running: false,
    primaryActionLabel: "Start recording",
    createdAt: new Date().toISOString(),
  };
}

function setup() {
  let showOverlay: ((item: OverlayItem) => void) | undefined;
  const answer = vi.fn(async () => ({ ok: true as const, pending: [] }));
  const api = {
    onRoutineRunningStarted: vi.fn(() => () => {}),
    onRoutineRunningFinished: vi.fn(() => () => {}),
    onRoutineFailed: vi.fn(() => () => {}),
    onRoutineFired: vi.fn(() => () => {}),
    listPendingRoutineResults: vi.fn(async () => []),
    acknowledgeRoutineResult: vi.fn(async () => undefined),
    onOverlayShow: vi.fn((handler: (item: OverlayItem) => void) => {
      showOverlay = handler;
      return () => {};
    }),
    onOverlayDismiss: vi.fn(() => () => {}),
    onboarding: { answer },
  };

  const prefillComposer = vi.fn();
  const ask = vi.fn();
  const registry = {
    read: vi.fn((id: string) =>
      id === TILE ? { prefillComposer, ask } : undefined),
    readTiles: vi.fn(() => []),
  };
  const onNavigateToSettings = vi.fn();
  const onSuggestionStaged = vi.fn();
  const queueAdd = vi.fn();

  const hook = renderHook(() =>
    useRoutineOverlay({
      api: api as never,
      t: ((key: string) => key) as never,
      locale: "en",
      registry: registry as never,
      onNavigateToSettings,
      onSuggestionStaged,
    }));
  hook.result.current.addFireRef.current = queueAdd;

  return {
    hook,
    answer,
    prefillComposer,
    ask,
    onNavigateToSettings,
    onSuggestionStaged,
    queueAdd,
    show: (item: OverlayItem) => act(() => showOverlay?.(item)),
  };
}

describe("useRoutineOverlay — onboarding proposal answers", () => {
  afterEach(() => {
    cleanup();
    act(() => __setBrowserPageStatusForTest(null));
  });

  it("requests and stages one manifest proposal after a floating approval clears", async () => {
    const approval = render(
      <ApprovalLaneCard
        conversationLabel="Conversation"
        queue={[{
          id: "approval",
          category: "tool",
          toolName: "read_file",
          toolCategory: "read",
          args: {},
          reason: "Review the file operation",
          createdAt: Date.now(),
          requireExplicit: false,
        }]}
        onDecide={vi.fn()}
      />,
    );
    expect(approval.getByTestId(TEST_IDS.approvalLaneCard)).toBeTruthy();
    const s = setup();
    const { pending, item } = manifestProposal();
    const listPending = vi.fn(async () => {
      s.show(item);
      return { ok: true, pending };
    });
    await act(async () => { bootProposalController(listPending); });
    expect(listPending).not.toHaveBeenCalled();
    expect(s.queueAdd).not.toHaveBeenCalled();

    approval.unmount();
    await waitFor(() => expect(s.queueAdd).toHaveBeenCalledExactlyOnceWith(item));
    expect(listPending).toHaveBeenCalledOnce();
  });

  it("holds a host push when a question opens during listPending", async () => {
    const s = setup();
    const { pending, item } = manifestProposal();
    const response = deferred<void>();
    const listPending = vi.fn(async () => {
      await response.promise;
      s.show(item);
      return { ok: true, pending };
    });
    bootProposalController(listPending);
    await waitFor(() => expect(listPending).toHaveBeenCalledOnce());
    const question = render(<QuestionOverlay api={{} as never} requests={[{
      id: "question", sessionId: "conversation", createdAt: Date.now(),
      questions: [{ question: "Which option?", choices: ["First", "Second"] }],
    }]} onResolved={vi.fn()} />);
    expect(question.getByTestId(TEST_IDS.questionOverlay)).toBeTruthy();
    await act(async () => { response.resolve(); });
    expect(s.queueAdd).not.toHaveBeenCalled();

    question.unmount();
    await waitFor(() => expect(s.queueAdd).toHaveBeenCalledExactlyOnceWith(item));
    expect(listPending).toHaveBeenCalledOnce();
  });

  it.each(["dismissed", "dropped"])("keeps both proposal hooks on hold until the Welcome start is %s", async (outcome) => {
    const s = setup();
    const { pending, item } = manifestProposal();
    const listPending = vi.fn(async () => ({ ok: true, pending }));
    const question = render(<QuestionOverlay api={{} as never} requests={[{
      id: "question", sessionId: "conversation", createdAt: Date.now(),
      questions: [{ question: "Which option?", choices: ["First", "Second"] }],
    }]} onResolved={vi.fn()} />);
    expect(question.getByTestId(TEST_IDS.questionOverlay)).toBeTruthy();
    let start: Parameters<SpotlightTourApi["tour"]["onStart"]>[0] | undefined;
    const api: SpotlightTourApi = {
      tour: {
        onStart: (listener) => { start = listener; return () => { start = undefined; }; },
        markComplete: async () => ({ ok: true, state: DEFAULT_TOUR_STATE }),
        dismiss: async () => ({ ok: true, state: DEFAULT_TOUR_STATE }),
      },
    };
    const welcome = render(<SpotlightTour api={api} />);
    await act(async () => { bootProposalController(listPending); });
    s.show(item);

    act(() => start?.({ scenarioId: FIRST_BOOT_SCENARIO_ID }));
    expect(welcome.queryByTestId(TEST_IDS.spotlightTourCard)).toBeNull();
    expect(getOnboardingBlockerCount()).toBe(2);
    expect(listPending).not.toHaveBeenCalled();
    expect(s.queueAdd).not.toHaveBeenCalled();

    if (outcome === "dropped") welcome.unmount();
    question.unmount();
    if (outcome === "dismissed") {
      await welcome.findByTestId(TEST_IDS.spotlightTourCard);
      expect(getOnboardingBlockerCount()).toBe(1);
      expect(listPending).not.toHaveBeenCalled();
      expect(s.queueAdd).not.toHaveBeenCalled();
      fireEvent.click(welcome.getByTestId("spotlight-tour:skip"));
    }
    await waitFor(() => {
      expect(listPending).toHaveBeenCalledOnce();
      expect(s.queueAdd).toHaveBeenCalledExactlyOnceWith(item);
    });
    expect(getOnboardingBlockerCount()).toBe(0);
  });

  it.each(["initial request", "host push"])("holds the %s during a browser permission prompt", async (path) => {
    const s = setup();
    const { pending, item } = manifestProposal();
    const response = deferred<void>();
    const listPending = vi.fn(async () => {
      await response.promise;
      s.show(item);
      return { ok: true, pending };
    });
    const tabId = "browser:1";
    const promptId = "permission-request";
    const state: BrowserWorkspaceState = {
      revision: 1, bookmarks: [], history: [], sitePermissions: [], downloads: [], tabs: [],
      storageStatus: "ready", capabilities: { fullscreen: false },
      pages: [{ tabId, loading: false, loadError: null, prompts: [{
        id: promptId, kind: "permission", origin: "https://example.com", permissions: ["geolocation"],
      }] }],
    };
    const answerPrompt = vi.fn(async () => ({ ok: true, value: null }));
    const browserApi = { browserWorkspace: { answerPrompt } } as never;

    if (path === "host push") {
      bootProposalController(listPending);
      await waitFor(() => expect(listPending).toHaveBeenCalledOnce());
    }

    act(() => __setBrowserPageStatusForTest(state, browserApi));
    const prompt = render(<BrowserPagePrompts tabId={tabId} visible />);
    expect(prompt.getByRole("alertdialog")).toBeTruthy();
    if (path === "initial request") {
      await act(async () => { bootProposalController(listPending); });
      expect(listPending).not.toHaveBeenCalled();
    }
    await act(async () => { response.resolve(); });
    expect(s.queueAdd).not.toHaveBeenCalled();

    fireEvent.click(prompt.getByTestId("browser-page-prompt-block"));
    expect(answerPrompt).toHaveBeenCalledExactlyOnceWith({
      tabId, promptId, answer: { kind: "permission", choice: "block" },
    });
    act(() => __setBrowserPageStatusForTest({ ...state, revision: 2, pages: [] }, browserApi));
    expect(prompt.queryByRole("alertdialog")).toBeNull();
    await waitFor(() => expect(s.queueAdd).toHaveBeenCalledExactlyOnceWith(item));
    expect(listPending).toHaveBeenCalledOnce();
  });

  it("keeps a proposal inline where the user is, not in the Suggestions conversation", () => {
    const s = setup();
    const item = proposalItem({ kind: "composer", prompt: "Start recording the meeting" });
    s.show(item);
    expect(s.queueAdd).toHaveBeenCalledWith(item);
    expect((s.queueAdd.mock.calls[0]![0] as OverlayItem).originSessionId).toBeUndefined();
    expect(s.onSuggestionStaged).not.toHaveBeenCalled();
  });

  it("prefills the card's tile composer on an accepted composer action", async () => {
    const s = setup();
    s.show(proposalItem({ kind: "composer", prompt: "Start recording the meeting" }));

    await act(async () => {
      await s.hook.result.current.handleProposalAnswer(
        "proposal:meeting:first-task",
        "accepted",
        TILE,
      );
    });

    expect(s.prefillComposer).toHaveBeenCalledWith("Start recording the meeting");
    expect(s.ask).not.toHaveBeenCalled();
    expect(s.answer).toHaveBeenCalledWith("meeting:first-task", "accepted", "en");
  });

  it("moves the settings view onto the named tab on an accepted settings action", async () => {
    const s = setup();
    s.show(proposalItem({ kind: "settings", path: "plugin-config" }));

    await act(async () => {
      await s.hook.result.current.handleProposalAnswer(
        "proposal:meeting:first-task",
        "accepted",
        TILE,
      );
    });

    expect(s.onNavigateToSettings).toHaveBeenCalledWith({ tab: "plugin-config" });
    expect(s.prefillComposer).not.toHaveBeenCalled();
  });

  it("carries the section a two-level path names", async () => {
    const s = setup();
    s.show(proposalItem({ kind: "settings", path: "plugin-config/plugin-config-installed" }));

    await act(async () => {
      await s.hook.result.current.handleProposalAnswer(
        "proposal:meeting:first-task",
        "accepted",
        TILE,
      );
    });

    expect(s.onNavigateToSettings).toHaveBeenCalledWith({
      tab: "plugin-config",
      section: "plugin-config-installed",
    });
  });

  it.each([
    ["a tab id the host has retired", "plugin-perf"],
    ["a section the named tab does not anchor", "plugin-config/llm-providers"],
    ["a path with a third segment", "plugin-config/plugin-config-installed/on"],
  ])("navigates nowhere for %s", async (_case, path) => {
    // Manifest validation rejects these at load, so reaching one here means the declared destination is gone. Landing on the
    // default tab instead would answer the user's "yes" with a page they did not agree to.
    const s = setup();
    s.show(proposalItem({ kind: "settings", path }));

    await act(async () => {
      await s.hook.result.current.handleProposalAnswer(
        "proposal:meeting:first-task",
        "accepted",
        TILE,
      );
    });

    expect(s.onNavigateToSettings).not.toHaveBeenCalled();
    expect(s.answer).toHaveBeenCalledWith("meeting:first-task", "accepted", "en");
  });

  it.each(["later", "never"] as const)("records %s without performing the action", async (
    disposition,
  ) => {
    const s = setup();
    s.show(proposalItem({ kind: "composer", prompt: "Start recording the meeting" }));

    await act(async () => {
      await s.hook.result.current.handleProposalAnswer(
        "proposal:meeting:first-task",
        disposition,
        TILE,
      );
    });

    expect(s.prefillComposer).not.toHaveBeenCalled();
    expect(s.onNavigateToSettings).not.toHaveBeenCalled();
    expect(s.answer).toHaveBeenCalledWith("meeting:first-task", disposition, "en");
  });

  it("does nothing for an accepted `none` action beyond recording the answer", async () => {
    const s = setup();
    s.show(proposalItem({ kind: "none" }));

    await act(async () => {
      await s.hook.result.current.handleProposalAnswer(
        "proposal:meeting:first-task",
        "accepted",
        TILE,
      );
    });

    expect(s.prefillComposer).not.toHaveBeenCalled();
    expect(s.onNavigateToSettings).not.toHaveBeenCalled();
    expect(s.answer).toHaveBeenCalledWith("meeting:first-task", "accepted", "en");
  });

  it("answers a proposal once — a second click has nothing left to report", async () => {
    const s = setup();
    s.show(proposalItem({ kind: "composer", prompt: "Start recording the meeting" }));

    await act(async () => {
      await s.hook.result.current.handleProposalAnswer(
        "proposal:meeting:first-task",
        "accepted",
        TILE,
      );
      await s.hook.result.current.handleProposalAnswer(
        "proposal:meeting:first-task",
        "never",
        TILE,
      );
    });

    expect(s.answer).toHaveBeenCalledTimes(1);
  });

  it("refuses to answer a card that is not a proposal", async () => {
    const s = setup();
    s.show({
      id: "plugin:meeting:evt",
      source: { kind: "plugin", pluginId: "meeting", eventId: "evt" },
      title: "Meeting",
      summary: "summary",
      running: false,
      pendingPrompt: "do the thing",
      createdAt: new Date().toISOString(),
    });

    await act(async () => {
      await s.hook.result.current.handleProposalAnswer("plugin:meeting:evt", "accepted", TILE);
    });

    expect(s.answer).not.toHaveBeenCalled();
    expect(s.prefillComposer).not.toHaveBeenCalled();
  });
});
