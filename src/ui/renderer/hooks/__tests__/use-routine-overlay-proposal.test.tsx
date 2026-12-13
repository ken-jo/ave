// @vitest-environment jsdom
import { act, render, renderHook, waitFor } from "@testing-library/react";
import { useImperativeHandle, useState, type Ref } from "react";
import { describe, expect, it, vi } from "vitest";
import { useRoutineOverlay } from "../use-routine-overlay.js";
import { useOnboardingTourController } from "../use-onboarding-tour-controller.js";
import { ApprovalLaneCard } from "../../components/permissions/ApprovalDock.js";
import type { OverlayItem } from "../../context/OverlayContext.js";
import { pendingOnboardingProposals } from "../../../../main/onboarding-proposal-store.js";
import type { PluginManifestFields, PluginOnboardingAction } from "../../../../plugins/public-contract.js";
import { DEFAULT_TOUR_STATE } from "../../../../shared/tour-contract.js";
import { TEST_IDS } from "../../../../shared/test-ids.js";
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

function SettingsPane({ onToggle }: { onToggle: Ref<(open: boolean) => void> }) {
  const [open, setOpen] = useState(false);
  useImperativeHandle(onToggle, () => setOpen, []);
  return open ? <div data-testid={TEST_IDS.mainPaneShell} data-view="settings" /> : null;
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
    const question = render(<div data-testid={TEST_IDS.questionOverlay} />);
    await act(async () => { response.resolve(); });
    expect(s.queueAdd).not.toHaveBeenCalled();

    question.unmount();
    await waitFor(() => expect(s.queueAdd).toHaveBeenCalledExactlyOnceWith(item));
    expect(listPending).toHaveBeenCalledOnce();
  });

  it("holds the next host push until Settings closes after acceptance", async () => {
    const s = setup();
    let setSettingsOpen: (open: boolean) => void = () => { throw new Error("Settings pane is missing"); };
    const settings = render(<SettingsPane onToggle={(toggle) => { if (toggle) setSettingsOpen = toggle; }} />);
    s.onNavigateToSettings.mockImplementation(() => setSettingsOpen(true));
    const { item } = manifestProposal();
    const next = proposalItem({ kind: "none" });
    s.answer.mockImplementation(async () => {
      s.show(next);
      return { ok: true, pending: [] };
    });

    s.show(item);
    expect(s.queueAdd).toHaveBeenCalledExactlyOnceWith(item);
    await act(async () => {
      await s.hook.result.current.handleProposalAnswer(item.id, "accepted", TILE);
    });
    expect(s.answer).toHaveBeenCalledExactlyOnceWith("example:configure", "accepted", "en");
    expect(settings.getByTestId(TEST_IDS.mainPaneShell)).toBeTruthy();
    expect(s.queueAdd).toHaveBeenCalledTimes(1);

    act(() => setSettingsOpen(false));
    await waitFor(() => expect(s.queueAdd).toHaveBeenCalledTimes(2));
    expect(s.queueAdd).toHaveBeenLastCalledWith(next);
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
