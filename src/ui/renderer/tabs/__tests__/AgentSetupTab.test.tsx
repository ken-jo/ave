import "../../../../../test/renderer/setup.js";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { makeMockAveApi, makeMockAveNamespace } from "../../../../../test/renderer/mock-ave-api.js";
import { DEFAULT_SETTINGS } from "../../../../data/settings-defaults.js";
import { t } from "../../../../i18n/runtime.js";
import type { ChatRouteRef } from "../../../../shared/chat-route.js";
import type { ConversationModelView } from "../../../../shared/conversation-model.js";
import type { DecisionModelDraft, DecisionModelEntry } from "../../../../shared/decision-model.js";
import { getLlmVendorSettings } from "../../../../shared/llm-vendor-defaults.js";
import { llmModelListCacheKey } from "../../../../shared/llm-model-list.js";
import type { ConversationModelChoice, OrchestratorSettings } from "../../../../shared/orchestrator.js";
import { DEFAULT_SAFETY_FILTER_SETTINGS, type SafetyFilterSettings } from "../../../../shared/safety-filter.js";
import { ModelPickerCard } from "../../components/ModelPickerCard.js";
import { SettingsEditorProvider, _unregisteredSettingsControlsForTest } from "../../context/SettingsEditorContext.js";
import { ConversationModelContext } from "../../hooks/use-conversation-model.js";
import type { AppSettings } from "../../types.js";
import { apiModelListBaseUrl } from "../../utils/model-options.js";
import { AgentSetupTab } from "../AgentSetupTab.js";

const useSubscriptionProvidersMock = vi.hoisted(() => vi.fn(() => ({ providers: [] })));
vi.mock("../SubscriptionProvidersController.js", () => ({ useSubscriptionProviders: useSubscriptionProvidersMock }));

const LOCAL = "http://127.0.0.1:9000/v1";
const REMOTE = "https://api.example.test/v1";
const routeOf = (vendor: "claude" | "openai" | "ollama", model: string, baseUrl: string): Extract<ChatRouteRef, { kind: "api" }> => ({
  kind: "api", vendor, model, route: { vendor, baseUrl, credentialScope: `llm.apiKey.${vendor}` },
});
const EASY = routeOf("openai", "light", REMOTE);

const settings = {
  ...structuredClone(DEFAULT_SETTINGS),
  activeChatModel: { kind: "api", vendor: "openai", model: "heavy" },
} as unknown as AppSettings;
settings.llm.provider = "openai";
settings.llm.vendors.openai = { ...getLlmVendorSettings(settings.llm.vendors, "openai"), model: "heavy" };
settings.llm.vendors.ollama = { ...getLlmVendorSettings(settings.llm.vendors, "ollama"), baseUrl: LOCAL, model: "chatty" };
settings.llm.modelListCache = {
  [llmModelListCacheKey("openai", apiModelListBaseUrl(settings.llm.vendors, "openai", undefined))]: { vendor: "openai", endpoint: REMOTE, models: ["heavy", "light"], fetchedAt: "2026-01-02T03:04:05.000Z",
    modelEntries: [{ id: "heavy", outputModalities: ["text"] }, { id: "light", outputModalities: ["text"] }, { id: "far-judge", outputModalities: ["decisions"] }] },
  [llmModelListCacheKey("ollama", LOCAL)]: { vendor: "ollama", baseUrl: LOCAL, endpoint: LOCAL, models: ["chatty"], fetchedAt: "2026-01-02T03:04:05.000Z",
    modelEntries: [{ id: "chatty", outputModalities: ["text"] }, { id: "near-judge", outputModalities: ["decision"] }] },
};

/** Main's side, as far as the page can tell. */
function host(initial: Partial<OrchestratorSettings> = {}, proposedEasy: ChatRouteRef | null = EASY) {
  let orchestrator: OrchestratorSettings = { mode: "same", raise: true, ...initial };
  let models: DecisionModelEntry[] = [];
  const { api } = makeMockAveApi({ settings });
  const calls = {
    orchestrator: vi.fn(async () => ({ ok: true, settings: orchestrator, proposedEasy })),
    orchestratorSet: vi.fn(async (next: OrchestratorSettings) => { orchestrator = next; return { ok: true, settings: next }; }),
    decisionModels: vi.fn(async () => ({ ok: true, models })),
    chatRoute: vi.fn(async (choice: ConversationModelChoice) => choice.kind !== "api" ? { ok: false, error: "invalid-args" } : {
      ok: true, route: choice.vendor === "ollama" ? routeOf("ollama", choice.model, LOCAL) : routeOf("openai", choice.model, REMOTE),
    }),
    decisionModelAdd: vi.fn(async ({ consent, ...entry }: DecisionModelDraft): Promise<object> => {
      models = [...models, { ...entry, ...(consent ? { consentedAt: "2026-01-02T03:04:05.000Z" } : {}) }];
      return { ok: true, latencyMs: 210, models };
    }),
    decisionModelCheck: vi.fn(async (): Promise<object> => ({ ok: true, latencyMs: 210 })),
    decisionModelRemove: vi.fn(async () => { models = []; return { ok: true, models }; }),
    hasApiKey: vi.fn(async (id: string) => id === "openai"),
  };
  Object.assign(api, calls);
  window.aveApi = api as never;
  return { api, calls, saved: () => orchestrator };
}

async function openPage(api: unknown) {
  const set = vi.fn();
  const view = render(
    <SettingsEditorProvider api={api as never} modifiedOnly={false}>
      <AgentSetupTab api={api as never} settingsLoaded onSaved={vi.fn()} onOpenProviders={vi.fn()}
        background={{ memoryRetrievalEmbeddings: { on: false, set }, idlePreferenceRefresh: { on: false, set }, idleMemoryConsolidation: { on: false, set } }} />
    </SettingsEditorProvider>,
  );
  await screen.findByTestId("agent-setup-judge");
  return { ...view, set };
}

async function pickModel(name: string, options: { showAll?: boolean } = {}) {
  const list = await screen.findByTestId("model-picker-list");
  if (options.showAll) fireEvent.click(within(list).getByRole("switch", { name: t("modelPicker.showAll") }));
  for (const tab of within(list).getAllByRole("tab")) {
    fireEvent.click(tab);
    const option = within(list).queryByRole("option", { name: new RegExp(`^${name}`) });
    if (option) { fireEvent.click(option); return; }
  }
  throw new Error(`${name} is not offered`);
}

beforeEach(() => { window.ave = makeMockAveNamespace().ns as unknown as Window["ave"]; });

describe("the page Agent setup", () => {
  it("turns on with the judge that was missing, after consent for a model elsewhere", async () => {
    const { api, calls, saved } = host();
    await openPage(api);
    expect(screen.getByTestId("agent-setup-easy")).toHaveTextContent("light");
    fireEvent.click(screen.getByTestId("agent-setup-by-task"));
    expect(calls.orchestratorSet).not.toHaveBeenCalled();
    // The list of judges opens by itself, with decision models only.
    const list = await screen.findByTestId("model-picker-list");
    expect(within(list).queryByRole("option", { name: /^heavy/ })).toBeNull();
    await pickModel("far-judge");

    const confirm = await screen.findByTestId("agent-setup-confirm");
    expect(confirm).toBeDisabled();
    expect(screen.queryByText(t("agentSetup.runsHere"))).toBeNull();
    fireEvent.click(screen.getByRole("checkbox", { name: /api\.example\.test/ }));
    fireEvent.click(confirm);
    await waitFor(() => { expect(saved().mode).toBe("by-task"); });
    expect(calls.decisionModelAdd).toHaveBeenCalledExactlyOnceWith({
      ref: { vendor: "openai", model: "far-judge", route: routeOf("openai", "", REMOTE).route, wire: "openai-decisions" },
      inputLimitBytes: 65_536, runsOnThisComputer: false, consent: true,
    });
    expect(saved()).toMatchObject({ easy: EASY, judge: { model: "far-judge", wire: "openai-decisions" } });
    expect(await screen.findByText(t("agentSetup.isOn"))).toBeTruthy();
  });

  it("asks for a model on this computer only whether it runs here, never assuming it", async () => {
    const { api, calls } = host();
    await openPage(api);
    fireEvent.click(screen.getByTestId("agent-setup-judge"));
    await pickModel("near-judge");
    const confirm = await screen.findByTestId("agent-setup-confirm");
    expect(confirm).toBeDisabled();
    const answers = within(screen.getByTestId("agent-setup-consent"));
    expect(answers.getAllByRole("radio", { checked: false })).toHaveLength(2);
    expect(answers.queryByRole("checkbox")).toBeNull();
    fireEvent.click(answers.getByRole("radio", { name: t("agentSetup.runsHere") }));
    fireEvent.click(confirm);
    await waitFor(() => { expect(calls.decisionModelAdd).toHaveBeenCalledWith(expect.objectContaining({ runsOnThisComputer: true, consent: false })); });
    // Picking a judge alone does not turn anything on.
    await waitFor(() => { expect(calls.orchestratorSet).toHaveBeenCalledWith(expect.objectContaining({ mode: "same" })); });
  });

  it.each(["invalid", "unavailable"])("tries the next request shape only when this one is %s, and shows why a model cannot judge", async (reason) => {
    const { api, calls } = host();
    calls.decisionModelAdd.mockResolvedValueOnce({ ok: false, error: "decision-model-check-failed", reason })
      .mockResolvedValueOnce({ ok: false, error: "decision-model-check-failed", reason: "unauthorized", status: 401 });
    await openPage(api);
    fireEvent.click(screen.getByTestId("agent-setup-judge"));
    await pickModel("far-judge");
    fireEvent.click(await screen.findByRole("checkbox", { name: /api\.example\.test/ }));
    fireEvent.click(screen.getByTestId("agent-setup-confirm"));
    expect(await screen.findByTestId("agent-setup-refusal")).toHaveTextContent(t("agentSetup.check.unauthorized"));
    expect(calls.decisionModelAdd.mock.calls.map(([{ ref }]) => ref.wire)).toEqual(["openai-decisions", "systemone"]);
    expect(calls.orchestratorSet).not.toHaveBeenCalled();
    expect(screen.getByTestId("agent-setup-consent")).toBeTruthy();
  });

  it("offers a chat model as judge under Show all", async () => {
    const { api, calls } = host();
    await openPage(api);
    fireEvent.click(screen.getByTestId("agent-setup-judge"));
    await pickModel("light", { showAll: true });
    fireEvent.click(await screen.findByRole("checkbox", { name: /api\.example\.test/ }));
    fireEvent.click(screen.getByTestId("agent-setup-confirm"));
    await waitFor(() => { expect(calls.decisionModelAdd.mock.calls.map(([{ ref }]) => ref.wire)).toEqual(["chat"]); });
  });

  it("tests a judge again, and turns the choice off with its judge", async () => {
    const { api, calls, saved } = host();
    await openPage(api);
    fireEvent.click(screen.getByTestId("agent-setup-by-task"));
    await pickModel("near-judge");
    fireEvent.click(await screen.findByRole("radio", { name: t("agentSetup.runsHere") }));
    fireEvent.click(screen.getByTestId("agent-setup-confirm"));
    const check = await screen.findByTestId("agent-setup-check");
    expect(screen.getByTestId("agent-setup-judge")).toHaveFocus();
    fireEvent.click(check);
    expect(await screen.findByText(t("agentSetup.answered", { seconds: "0.2" }))).toBeTruthy();
    calls.decisionModelCheck.mockResolvedValueOnce({ ok: true, latencyMs: 2_400, tooSlow: true });
    fireEvent.click(check);
    expect(await screen.findByText(t("agentSetup.tooSlow", { seconds: "2.4" }))).toBeTruthy();
    screen.getByTestId("agent-setup-remove").focus();
    fireEvent.click(screen.getByTestId("agent-setup-remove"));
    await waitFor(() => { expect(calls.decisionModelRemove).toHaveBeenCalled(); });
    expect(saved().mode).toBe("same");
    expect(saved().judge).toBeUndefined();
    await waitFor(() => { expect(screen.getByTestId("agent-setup-judge")).toHaveFocus(); });
    expect(screen.getByTestId("agent-setup-same")).toHaveAttribute("aria-checked", "true");
  });

  it("holds the moved settings, each registered under its own id", async () => {
    const { api } = host();
    const { container, set } = await openPage(api);
    const toggle = screen.getByTestId("memory-retrieval-embeddings-toggle");
    expect(toggle).toHaveAccessibleName(t("chatTab.memoryRetrievalEmbeddingsLabel"));
    fireEvent.click(toggle);
    expect(set).toHaveBeenCalledExactlyOnceWith(true);
    await waitFor(() => { expect(_unregisteredSettingsControlsForTest(container)).toEqual([]); });
    for (const id of ["orchestrator.mode", "orchestrator.easy", "orchestrator.judge", "orchestrator.raise", "llm.compactionModelSelection",
      "llm.memoryManagerModelSelection", "features.idlePreferenceRefresh", "features.idleMemoryConsolidation"]) {
      expect(container.querySelector(`[data-setting-registered="true"][data-setting-id="${id}"]`), id).toBeTruthy();
    }
  });
});

describe("Auto in the composer's list", () => {
  const view: ConversationModelView = { sessionId: "s1", own: null, pick: null, automatic: false, movesUp: false, auto: "setup", subAgentsByTask: null, hard: "heavy", easy: null };
  const openCard = (api: unknown, over: Partial<ConversationModelView> = {}) => {
    window.aveApi = api as never;
    const choose = vi.fn(async () => null);
    const onPicked = vi.fn();
    render(
      <ConversationModelContext.Provider value={{ view: { ...view, ...over }, value: null, choose }}>
        <ModelPickerCard settings={settings} pendingValue={null} refusal={null} onRefusal={vi.fn()} onPicked={onPicked} onOpenProvider={vi.fn()} onOpenSettings={vi.fn()}
          onPick={(_picked, save) => { void save(); }} />
      </ConversationModelContext.Provider>,
    );
    return { choose, onPicked, row: screen.getByRole("option", { name: new RegExp(`^${t("modelPick.auto")}`) }) };
  };

  it("opens its setup in place, filled from what is connected, and turns on with the judge", async () => {
    const { api, saved } = host();
    const { choose, row, onPicked } = openCard(api);
    fireEvent.click(row);
    expect(choose).not.toHaveBeenCalled();
    expect(await screen.findByTestId("agent-setup-easy")).toHaveTextContent("light");
    fireEvent.click(screen.getByTestId("agent-setup-judge"));
    await pickModel("near-judge");
    fireEvent.click(await screen.findByRole("radio", { name: t("agentSetup.runsHere") }));
    fireEvent.click(screen.getByTestId("agent-setup-confirm"));
    await waitFor(() => { expect(saved()).toMatchObject({ mode: "by-task", easy: EASY, judge: { model: "near-judge" } }); });
    fireEvent.click(await screen.findByRole("button", { name: t("agentSetup.done") }));
    expect(onPicked).toHaveBeenCalledOnce();
  });

  it("chooses in this chat once set up, in place of a model picked there before", async () => {
    const { api } = host();
    const judged = { ...view, auto: "setup" as const, pick: { pinned: true as const } };
    const choose = vi.fn(async () => null);
    window.aveApi = api as never;
    const card = (now: ConversationModelView) => (
      <ConversationModelContext.Provider value={{ view: now, value: null, choose }}>
        <ModelPickerCard settings={settings} pendingValue={null} refusal={null} onRefusal={vi.fn()} onPicked={vi.fn()} onOpenProvider={vi.fn()} onOpenSettings={vi.fn()}
          onPick={(_picked, save) => { void save(); }} />
      </ConversationModelContext.Provider>
    );
    const { rerender } = render(card(judged));
    fireEvent.click(screen.getByRole("option", { name: new RegExp(`^${t("modelPick.auto")}`) }));
    fireEvent.click(await screen.findByTestId("agent-setup-judge"));
    await pickModel("near-judge");
    fireEvent.click(await screen.findByRole("radio", { name: t("agentSetup.runsHere") }));
    fireEvent.click(screen.getByTestId("agent-setup-confirm"));
    const done = await screen.findByRole("button", { name: t("agentSetup.done") });
    rerender(card({ ...judged, auto: "ready" }));
    fireEvent.click(done);
    expect(choose).toHaveBeenCalledExactlyOnceWith({ kind: "auto" });
    await act(async () => undefined);
  });

  it("says where new chats get their model, unless it is chosen for them", () => {
    const { api } = host();
    openCard(api);
    expect(screen.getByTestId("model-picker-scope")).toHaveTextContent(t("modelPick.newChats"));
    cleanup();
    openCard(api, { auto: "ready" });
    expect(screen.queryByTestId("model-picker-scope")).toBeNull();
  });

  it("gives the choice back, and is marked while the orchestrator chooses", async () => {
    const { api } = host();
    const { choose, row } = openCard(api, { auto: "ready", easy: "light" });
    expect(row).toHaveTextContent(t("modelPick.autoDetail", { easy: "light", hard: "heavy" }));
    fireEvent.click(row);
    expect(choose).toHaveBeenCalledExactlyOnceWith({ kind: "auto" });
    await act(async () => undefined);
  });

  it("says that a conversation which started without it cannot use it", async () => {
    const { api } = host();
    const { choose, row } = openCard(api, { auto: "new-conversations" });
    expect(row).toHaveAttribute("aria-disabled", "true");
    expect(row).toHaveTextContent(t("modelPick.autoNewConversations"));
    fireEvent.click(row);
    expect(choose).not.toHaveBeenCalled();
    await act(async () => undefined);
  });
});

describe("the safety filter on the page", () => {
  function filterHost() {
    const page = host();
    let filter: SafetyFilterSettings = DEFAULT_SAFETY_FILTER_SETTINGS;
    let models: DecisionModelEntry[] = [];
    const calls = {
      safetyFilter: vi.fn(async () => ({ ok: true, settings: filter })),
      safetyFilterSet: vi.fn(async (next: SafetyFilterSettings) => { filter = next; return { ok: true, settings: next }; }),
      decisionModels: vi.fn(async () => ({ ok: true, models })),
      decisionModelAdd: vi.fn(async ({ consent, uses, ...entry }: DecisionModelDraft): Promise<object> => {
        const at = "2026-01-02T03:04:05.000Z";
        models = [...models, { ...entry, ...(consent && uses?.includes("tool-results") ? { resultsConsentedAt: at } : {}), ...(consent && (!uses || uses.includes("message")) ? { consentedAt: at } : {}) }];
        return { ok: true, latencyMs: 210, models };
      }),
    };
    Object.assign(page.api, calls);
    return { ...page, calls: { ...page.calls, ...calls }, filter: () => filter };
  }

  it("turns on with the model that was missing, after consent that names the provider and what is sent", async () => {
    const { api, calls, filter } = filterHost();
    await openPage(api);
    fireEvent.click(await screen.findByTestId("safety-filter-on"));
    expect(calls.safetyFilterSet).not.toHaveBeenCalled();
    await pickModel("far-judge");
    fireEvent.click(await screen.findByRole("checkbox", { name: t("safetyFilter.consent", { destination: "OpenAI (api.example.test)" }) }));
    fireEvent.click(screen.getByTestId("agent-setup-confirm"));
    await waitFor(() => { expect(filter()).toMatchObject({ on: true, judge: { model: "far-judge" } }); });
    expect(calls.decisionModelAdd).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ consent: true, uses: ["tool-results"] }));
    expect(await screen.findByText(t("safetyFilter.judgeSends", { destination: "OpenAI (api.example.test)" }))).toBeVisible();
    // Slow for a message, in time for a result.
    calls.decisionModelCheck.mockResolvedValueOnce({ ok: true, latencyMs: 1_500, tooSlow: true });
    fireEvent.click(screen.getByTestId("safety-filter-check"));
    expect(await screen.findByText(t("agentSetup.answered", { seconds: "1.5" }))).toBeVisible();
    calls.decisionModelCheck.mockResolvedValueOnce({ ok: true, latencyMs: 2_400, tooSlow: true });
    fireEvent.click(screen.getByTestId("safety-filter-check"));
    expect(await screen.findByText(t("safetyFilter.tooSlow", { seconds: "2.4", limit: 2 }))).toBeVisible();
    expect(screen.getByText(t("safetyFilter.uncheckedDetail", { limit: 2 }))).toBeVisible();
    // It judges tool results only: the choice by task has no judge from it.
    expect(screen.getByTestId("agent-setup-judge")).toHaveTextContent(t("agentSetup.choose"));
    fireEvent.click(screen.getByTestId("safety-filter-on"));
    await waitFor(() => { expect(filter().on).toBe(false); });
  });

  it("comes on with a new judge only where the person says so", async () => {
    const { api, filter } = filterHost();
    await openPage(api);
    fireEvent.click(screen.getByTestId("agent-setup-judge"));
    await pickModel("far-judge");
    await screen.findByTestId("agent-setup-confirm");
    expect(screen.queryByTestId("agent-setup-also-filter")).toBeNull();
    fireEvent.click(screen.getByRole("checkbox", { name: /api\.example\.test/ }));
    const also = screen.getByTestId("agent-setup-also-filter");
    expect(also).not.toBeChecked();
    fireEvent.click(also);
    fireEvent.click(screen.getByTestId("agent-setup-confirm"));
    await waitFor(() => { expect(filter()).toMatchObject({ on: true, judge: { model: "far-judge" } }); });
  });

  it("names no bill for a filter model on this computer, and keeps it for one elsewhere", async () => {
    const billed = () => within(document.querySelector('[data-setting-id="safetyFilter.judge"]') as HTMLElement).queryByTestId("llm-tab:model-billing");
    for (const [name, answer] of [["near-judge", t("agentSetup.runsHere")], ["far-judge", null]] as const) {
      const { api, filter } = filterHost();
      Object.assign(api, { hasApiKey: async () => true });
      const { unmount } = await openPage(api);
      fireEvent.click(await screen.findByTestId("safety-filter-on"));
      await pickModel(name);
      await waitFor(() => { expect(billed()).not.toBeNull(); });
      fireEvent.click(answer ? await screen.findByRole("radio", { name: answer }) : await screen.findByRole("checkbox", { name: /api\.example\.test/ }));
      fireEvent.click(screen.getByTestId("agent-setup-confirm"));
      await waitFor(() => { expect(filter().on).toBe(true); });
      await screen.findByTestId("safety-filter-check");
      expect(billed() === null).toBe(answer !== null);
      unmount();
    }
  });
});
