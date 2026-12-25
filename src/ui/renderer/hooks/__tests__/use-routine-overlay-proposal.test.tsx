// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useRoutineOverlay } from "../use-routine-overlay.js";
import { useOnboardingTourController } from "../use-onboarding-tour-controller.js";
import { ApprovalDock, ApprovalLaneCard } from "../../components/permissions/ApprovalDock.js";
import { BrowserPagePrompts } from "../../components/BrowserPagePrompts.js";
import { QuestionOverlay } from "../../components/QuestionOverlay.js";
import { WelcomeDialog } from "../../components/WelcomeDialog.js";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "../../../../components/ui/dialog.js";
import { countOnboardingBlockers, getOnboardingBlockerCount, OnboardingSurfaceVisibilityContext } from "../../../../components/ui/modal-presence.js";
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
 * Accepting performs the DECLARED action and nothing else: the shown sentence
 * sent as the user's message, or the settings view onto a settings section. A
 * proposal must never travel the `imported_trigger` path the insertion cards use.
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
      onAutoTipAvailable: () => () => undefined,
      onReleaseSeen: () => () => undefined,
      onTipsEnabledChanged: () => () => undefined,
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

/** A returning profile's onboarding with Welcome started by hand, as Help's replay or a late host start does. */
function welcomeApi(dismiss?: () => Promise<unknown>) {
  let start: ((payload: { scenarioId: string }) => void) | undefined;
  const saved = async () => ({ ok: true, state: DEFAULT_TOUR_STATE });
  const api = {
    hasApiKey: async () => true,
    tour: {
      onAutoTipAvailable: () => () => undefined,
      onReleaseSeen: () => () => undefined,
      onTipsEnabledChanged: () => () => undefined,
      getState: async () => ({
        ok: true,
        state: DEFAULT_TOUR_STATE,
        decision: { welcomeOutcome: null, returning: true, autoWelcome: false, releaseProposals: true },
      }),
      start: async () => ({ ok: true, scenarioId: FIRST_BOOT_SCENARIO_ID }),
      onStart: (listener: (payload: { scenarioId: string }) => void) => {
        start = listener;
        return () => { start = undefined; };
      },
      markSeen: saved,
      markComplete: saved,
      dismiss: dismiss ?? saved,
      completeMilestone: saved,
      setGuideHidden: saved,
    },
    // Welcome's own controller; the proposal request under test comes from `bootProposalController`.
    onboarding: { listPending: async () => ({ ok: true, pending: [] }) },
  };
  return { api: api as never, emitStart: () => start?.({ scenarioId: FIRST_BOOT_SCENARIO_ID }) };
}

/** The window's onboarding controller driving Welcome, as App wires them. */
function WelcomeHarness({ api }: { api: never }) {
  const onboarding = useOnboardingTourController(api);
  return (
    <WelcomeDialog
      request={onboarding.welcomeRequest}
      workspaceReady
      providerReady
      modelMissing={false} modelChosen
      onOpenModelPicker={() => "model-picker:chat"}
      onShown={onboarding.markWelcomeSeen}
      onOpenProviderSettings={() => "settings:pane"}
      onReturnFromProviderSettings={() => undefined}
      onSettle={onboarding.settleWelcome}
      onCloseForNow={onboarding.closeWelcomeForNow}
      onGoToChat={() => undefined}
      onFocusComposer={() => undefined}
      onOpenGettingStarted={() => undefined}
    />
  );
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
  let dismissOverlay: ((id: string) => void) | undefined;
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
    onOverlayDismiss: vi.fn((handler: (id: string) => void) => {
      dismissOverlay = handler;
      return () => {};
    }),
    onboarding: { answer },
  };

  const sendSuggestion = vi.fn(async (_text: string) => true);
  const dismiss = vi.fn();
  const ask = vi.fn();
  const registry = {
    read: vi.fn((id: string) =>
      id === TILE ? { sendSuggestion, ask } : undefined),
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
  hook.result.current.dismissRef.current = dismiss;

  return {
    hook,
    answer,
    sendSuggestion,
    dismiss,
    ask,
    onNavigateToSettings,
    onSuggestionStaged,
    queueAdd,
    show: (item: OverlayItem) => act(() => showOverlay?.(item)),
    withdraw: (id: string) => act(() => dismissOverlay?.(id)),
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
    const { api, emitStart } = welcomeApi();
    const welcome = render(<WelcomeHarness api={api} />);
    await act(async () => { bootProposalController(listPending); });
    s.show(item);

    act(() => emitStart());
    expect(welcome.queryByTestId(TEST_IDS.welcomeDialog)).toBeNull();
    // The question and waiting Welcome's own entry; the start's token went once Welcome took the start.
    expect(countOnboardingBlockers([])).toBe(2);
    expect(countOnboardingBlockers(["decision"])).toBe(1);
    expect(listPending).not.toHaveBeenCalled();
    expect(s.queueAdd).not.toHaveBeenCalled();

    if (outcome === "dropped") welcome.unmount();
    question.unmount();
    if (outcome === "dismissed") {
      await welcome.findByTestId(TEST_IDS.welcomeDialog);
      // Welcome's own entry and its dialog.
      expect(getOnboardingBlockerCount()).toBe(2);
      expect(listPending).not.toHaveBeenCalled();
      expect(s.queueAdd).not.toHaveBeenCalled();
      fireEvent.click(welcome.getByTestId("welcome-dialog:skip"));
    }
    await waitFor(() => {
      expect(listPending).toHaveBeenCalledOnce();
      expect(s.queueAdd).toHaveBeenCalledExactlyOnceWith(item);
    });
    expect(getOnboardingBlockerCount()).toBe(0);
  });

  it("keeps proposals behind a shown Welcome that steps aside for another dialog and comes back", async () => {
    const s = setup();
    const { pending, item } = manifestProposal();
    const listPending = vi.fn(async () => ({ ok: true, pending }));
    const { api, emitStart } = welcomeApi();
    const welcome = render(<WelcomeHarness api={api} />);
    await act(async () => { await Promise.resolve(); });
    act(() => emitStart());
    await welcome.findByTestId(TEST_IDS.welcomeDialog);

    const other = render(<Dialog open><DialogContent>
      <DialogTitle>Other</DialogTitle><DialogDescription>Another decision.</DialogDescription>
    </DialogContent></Dialog>);
    await waitFor(() => expect(welcome.queryByTestId(TEST_IDS.welcomeDialog)).toBeNull());
    await act(async () => { bootProposalController(listPending); });
    s.show(item);

    await act(async () => { other.unmount(); });
    await welcome.findByTestId(TEST_IDS.welcomeDialog);
    await act(async () => { await Promise.resolve(); });
    expect(listPending).not.toHaveBeenCalled();
    expect(s.queueAdd).not.toHaveBeenCalled();

    fireEvent.click(welcome.getByTestId("welcome-dialog:skip"));
    await waitFor(() => {
      expect(listPending).toHaveBeenCalledOnce();
      expect(s.queueAdd).toHaveBeenCalledExactlyOnceWith(item);
    });
    expect(getOnboardingBlockerCount()).toBe(0);
  });

  it("leaves no blocker behind when a second start lands while a stepped-aside Welcome is still saving Skip", async () => {
    const s = setup();
    const { pending, item } = manifestProposal();
    const listPending = vi.fn(async () => ({ ok: true, pending }));
    const save = deferred<void>();
    const { api, emitStart } = welcomeApi(async () => {
      await save.promise;
      return { ok: true, state: DEFAULT_TOUR_STATE };
    });
    const welcome = render(<WelcomeHarness api={api} />);
    await act(async () => { await Promise.resolve(); });
    act(() => emitStart());
    await welcome.findByTestId(TEST_IDS.welcomeDialog);
    fireEvent.click(welcome.getByTestId("welcome-dialog:skip"));

    // Another dialog takes the screen while the save is in flight, and a second start arrives behind it.
    const other = render(<Dialog open><DialogContent>
      <DialogTitle>Other</DialogTitle><DialogDescription>Another decision.</DialogDescription>
    </DialogContent></Dialog>);
    await waitFor(() => expect(welcome.queryByTestId(TEST_IDS.welcomeDialog)).toBeNull());
    act(() => emitStart());
    await act(async () => { bootProposalController(listPending); });
    s.show(item);

    await act(async () => { save.resolve(); });
    await act(async () => { other.unmount(); });
    await waitFor(() => {
      expect(listPending).toHaveBeenCalledOnce();
      expect(s.queueAdd).toHaveBeenCalledExactlyOnceWith(item);
    });
    expect(welcome.queryByTestId(TEST_IDS.welcomeDialog)).toBeNull();
    expect(getOnboardingBlockerCount()).toBe(0);
  });

  it("opens Welcome past an approval in a hidden pane, and releases proposals after it", async () => {
    const s = setup();
    const { pending, item } = manifestProposal();
    const listPending = vi.fn(async () => ({ ok: true, pending }));
    // A Work Board approval left in a pane the split tree hides (maximized away): mounted, but drawn nowhere.
    const hiddenPane = render(
      <OnboardingSurfaceVisibilityContext.Provider value={false}>
        <div data-hidden="true" style={{ display: "none" }}>
          <ApprovalDock conversationLabel="Work Board" onDecide={vi.fn()} queue={[{
            id: "board-approval", category: "tool", toolName: "read_file", toolCategory: "read", args: {},
            reason: "Review the file operation", createdAt: Date.now(), requireExplicit: false,
          }]} />
        </div>
      </OnboardingSurfaceVisibilityContext.Provider>,
    );
    expect(hiddenPane.getByTestId(TEST_IDS.approvalDock)).toBeTruthy();
    expect(getOnboardingBlockerCount()).toBe(0);
    const { api, emitStart } = welcomeApi();
    const welcome = render(<WelcomeHarness api={api} />);
    await act(async () => { await Promise.resolve(); });
    act(() => emitStart());
    // The window's proposal request boots behind the accepted start: its token holds the request.
    await act(async () => { bootProposalController(listPending); });
    s.show(item);
    await welcome.findByTestId(TEST_IDS.welcomeDialog);
    expect(listPending).not.toHaveBeenCalled();
    expect(s.queueAdd).not.toHaveBeenCalled();

    fireEvent.click(welcome.getByTestId("welcome-dialog:skip"));
    await waitFor(() => {
      expect(listPending).toHaveBeenCalledOnce();
      expect(s.queueAdd).toHaveBeenCalledExactlyOnceWith(item);
    });
    expect(getOnboardingBlockerCount()).toBe(0);
    hiddenPane.unmount();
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

  it("sends the card's sentence in its tile and dismisses the card on an accepted composer action", async () => {
    const s = setup();
    s.show(proposalItem({ kind: "composer", prompt: "Start recording the meeting" }));

    await act(async () => {
      await s.hook.result.current.handleProposalAnswer(
        "proposal:meeting:first-task",
        "accepted",
        TILE,
      );
    });

    expect(s.sendSuggestion).toHaveBeenCalledExactlyOnceWith("Start recording the meeting");
    expect(s.ask).not.toHaveBeenCalled();
    expect(s.dismiss).toHaveBeenCalledWith("proposal:meeting:first-task");
    expect(s.answer).toHaveBeenCalledWith("meeting:first-task", "accepted", "en");
  });

  it.each([
    ["the send is refused", TILE],
    ["the tile is gone", "closed-tile"],
  ])("keeps the card unanswered when %s, and it can be answered again", async (_case, tileId) => {
    const s = setup();
    s.show(proposalItem({ kind: "composer", prompt: "Start recording the meeting" }));
    s.sendSuggestion.mockResolvedValue(false);
    const answer = (tile: string) => act(async () => {
      await s.hook.result.current.handleProposalAnswer("proposal:meeting:first-task", "accepted", tile);
    });

    await answer(tileId);
    expect(s.dismiss).not.toHaveBeenCalled();
    expect(s.answer).not.toHaveBeenCalled();

    s.sendSuggestion.mockResolvedValue(true);
    await answer(TILE);
    expect(s.answer).toHaveBeenCalledExactlyOnceWith("meeting:first-task", "accepted", "en");
  });

  it("sends once for repeated presses while the first send is pending", async () => {
    const s = setup();
    s.show(proposalItem({ kind: "composer", prompt: "Start recording the meeting" }));
    const pending = deferred<boolean>();
    s.sendSuggestion.mockReturnValue(pending.promise);
    const press = (disposition: "accepted" | "later") =>
      s.hook.result.current.handleProposalAnswer("proposal:meeting:first-task", disposition, TILE);

    await act(async () => {
      const presses = [press("accepted"), press("accepted"), press("later")];
      pending.resolve(true);
      await Promise.all(presses);
    });

    expect(s.sendSuggestion).toHaveBeenCalledOnce();
    expect(s.answer).toHaveBeenCalledExactlyOnceWith("meeting:first-task", "accepted", "en");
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
    expect(s.sendSuggestion).not.toHaveBeenCalled();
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

    expect(s.sendSuggestion).not.toHaveBeenCalled();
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

    expect(s.sendSuggestion).not.toHaveBeenCalled();
    expect(s.onNavigateToSettings).not.toHaveBeenCalled();
    expect(s.answer).toHaveBeenCalledWith("meeting:first-task", "accepted", "en");
  });

  it("sends and records nothing for a card that main has withdrawn", async () => {
    const { hook, answer, sendSuggestion, dismiss, show, withdraw } = setup();
    show(proposalItem({ kind: "composer", prompt: "Start recording" }));
    withdraw("proposal:meeting:first-task");
    expect(dismiss).toHaveBeenCalledExactlyOnceWith("proposal:meeting:first-task");
    await act(() => hook.result.current.handleProposalAnswer("proposal:meeting:first-task", "accepted", TILE));
    expect(sendSuggestion).not.toHaveBeenCalled();
    expect(answer).not.toHaveBeenCalled();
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
    expect(s.sendSuggestion).not.toHaveBeenCalled();
  });
});
