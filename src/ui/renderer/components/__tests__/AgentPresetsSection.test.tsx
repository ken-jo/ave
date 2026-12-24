import "../../../../../test/renderer/setup.js";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeMockAveApi, makeMockAveNamespace } from "../../../../../test/renderer/mock-ave-api.js";
import { mergeLlmPatch } from "../../../../data/settings-normalization.js";
import { DEFAULT_SETTINGS } from "../../../../data/settings-defaults.js";
import { t } from "../../../../i18n/runtime.js";
import type { AgentSetupFile } from "../../../../shared/agent-setup-file.js";
import type { DecisionModelEntry } from "../../../../shared/decision-model.js";
import { getLlmVendorSettings } from "../../../../shared/llm-vendor-defaults.js";
import { llmModelListCacheKey } from "../../../../shared/llm-model-list.js";
import type { OrchestratorSettings } from "../../../../shared/orchestrator.js";
import { DEFAULT_SAFETY_FILTER_SETTINGS, type SafetyFilterSettings } from "../../../../shared/safety-filter.js";
import { announceModelByTaskOn } from "../../onboarding/guide-signals.js";
import { useOrchestrator } from "../../hooks/use-orchestrator.js";
import type { AppSettings, AveApi } from "../../types.js";
import { apiModelListBaseUrl, getVendorInfo } from "../../utils/model-options.js";
import { handleSettingsSectionRequests } from "../../utils/app-shell-requests.js";
import { AgentPresetsSection } from "../AgentPresetsSection.js";

vi.mock("../../tabs/SubscriptionProvidersController.js", () => ({ useSubscriptionProviders: () => ({ providers: [] }) }));

vi.mock("../../onboarding/guide-signals.js", async (original) => ({ ...await original<object>(), announceModelByTaskOn: vi.fn() }));

const BASE = "https://api.example.test/v1";
const refOf = (model: string) => ({ vendor: "openai" as const, model, route: { vendor: "openai" as const, baseUrl: BASE, credentialScope: "llm.apiKey.openai" } });
const EASY = { kind: "api" as const, ...refOf("light") };
const entry = (model: string): DecisionModelEntry => ({
  ref: { ...refOf(model), wire: "openai-decisions" }, inputLimitBytes: 65_536, runsOnThisComputer: false,
  consentedAt: "2026-12-01T00:00:00.000Z", resultsConsentedAt: "2026-12-01T00:00:00.000Z",
});
const JUDGE = entry("judge");

function appSettings(): AppSettings {
  const settings = { ...structuredClone(DEFAULT_SETTINGS), activeChatModel: { kind: "api", vendor: "openai", model: "heavy" } } as unknown as AppSettings;
  settings.llm.provider = "openai";
  settings.llm.vendors.openai = { ...getLlmVendorSettings(settings.llm.vendors, "openai"), model: "heavy" };
  settings.llm.modelListCache = {
    [llmModelListCacheKey("openai", apiModelListBaseUrl(settings.llm.vendors, "openai", undefined))]: {
      vendor: "openai", endpoint: BASE, models: ["heavy", "light"], fetchedAt: "2026-01-02T00:00:00.000Z",
      modelEntries: [{ id: "heavy", outputModalities: ["text"] }, { id: "light", outputModalities: ["text"] }],
    } as never,
  };
  return settings;
}

function Page({ api, held }: { api: AveApi; held: { settings: AppSettings } }) {
  const { orchestrator } = useOrchestrator(api);
  return orchestrator ? <AgentPresetsSection api={api} settings={held.settings} orchestrator={orchestrator} onSaved={() => undefined} /> : null;
}

/** Main's side: the settings it holds, and every call that changes one. */
function openSection({ orchestrator = {}, filter = {}, judges = [JUDGE], setup }: {
  orchestrator?: Partial<OrchestratorSettings>; filter?: Partial<SafetyFilterSettings>; judges?: DecisionModelEntry[]; setup?: Partial<AgentSetupFile>;
} = {}) {
  const listeners = new Set<() => void>();
  const held = {
    settings: appSettings(),
    orchestrator: { mode: "same", raise: true, ...orchestrator } as OrchestratorSettings,
    filter: { ...DEFAULT_SAFETY_FILTER_SETTINGS, ...filter },
    changed: () => { for (const listener of listeners) listener(); },
  };
  const { api: mock } = makeMockAveApi({ settings: held.settings });
  const { changed } = held;
  const writes = {
    orchestratorSet: vi.fn(async (next: OrchestratorSettings): ReturnType<AveApi["orchestratorSet"]> => { held.orchestrator = next; changed(); return { ok: true, settings: next }; }),
    safetyFilterSet: vi.fn(async (next: SafetyFilterSettings): ReturnType<AveApi["safetyFilterSet"]> => { held.filter = next; changed(); return { ok: true, settings: next }; }),
    updateSettings: vi.fn(async ({ llm, features }: { llm?: object; features?: object }) => {
      held.settings = { ...held.settings, llm: { ...held.settings.llm, ...llm }, features: { ...held.settings.features, ...features } } as AppSettings;
      changed();
      return held.settings;
    }),
    decisionModelAdd: vi.fn(),
  };
  const api = {
    ...mock, ...writes,
    orchestrator: async () => ({ ok: true, settings: held.orchestrator, proposedEasy: EASY }),
    safetyFilter: async () => ({ ok: true, settings: held.filter }),
    decisionModels: async () => ({ ok: true, models: judges }),
    hasApiKey: async () => true,
    chatRoute: async (choice: { model: string }) => ({ ok: true, route: { kind: "api", ...refOf(choice.model) } }),
    onSettingsUpdated: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    agentSetupImport: async () => ({ ok: true, setup: { orchestrator: {}, safetyFilter: {}, jobs: {}, idle: {}, ...setup } }),
  } as unknown as AveApi;
  window.aveApi = api;
  render(<Page api={api} held={held} />);
  const total = () => Object.values(writes).reduce((sum, { mock: { calls } }) => sum + calls.length, 0);
  return { api, held, writes, total };
}

const press = async (id: string) => { fireEvent.click(await screen.findByTestId(id)); };
/** The dialog, once its changes are listed. */
const review = async () => {
  const dialog = await screen.findByTestId("agent-setup-review");
  await waitFor(() => { expect(dialog).not.toHaveTextContent(t("agentPresets.waiting")); });
  return within(dialog);
};
const row = (id: string) => screen.getByTestId(`agent-setup-row:${id}`);

beforeEach(() => { window.ave = makeMockAveNamespace().ns as unknown as Window["ave"]; });
afterEach(cleanup);

describe("a preset", () => {
  it("shows what it changes, changes it once confirmed, and is undone in one step", async () => {
    const { held, writes, total } = openSection();
    expect(await screen.findByTestId("agent-preset-base")).toHaveAttribute("aria-pressed", "true");
    await press("agent-preset-save");
    await review();
    expect(row("orchestrator.mode")).toHaveTextContent(t("agentSetup.byTask"));
    expect(row("orchestrator.easy")).toHaveTextContent("light");
    expect(total()).toBe(0);

    await press("agent-setup-apply");
    await waitFor(() => { expect(screen.getByTestId("agent-preset-save")).toHaveAttribute("aria-pressed", "true"); });
    expect(writes.orchestratorSet).toHaveBeenCalledExactlyOnceWith({ mode: "by-task", raise: true, easy: EASY });
    expect(total()).toBe(1);
    expect(announceModelByTaskOn).toHaveBeenCalledOnce();

    await press("agent-setup-undo");
    await waitFor(() => { expect(screen.getByTestId("agent-preset-base")).toHaveAttribute("aria-pressed", "true"); });
    expect(held.orchestrator).toEqual({ mode: "same", raise: true });
    expect(screen.queryByTestId("agent-setup-undo")).toBeNull();
  });

  it("changes nothing without a tested model and leads to where one is chosen", async () => {
    const { total } = openSection({ judges: [] });
    const asked = vi.fn();
    const stop = handleSettingsSectionRequests(asked);
    for (const [preset, needed, section] of [["save", "orchestrator.judge", "agent-orchestrator"], ["care", "safetyFilter.judge", "agent-safety-filter"]] as const) {
      await press(`agent-preset-${preset}`);
      await review();
      expect(screen.getByTestId("agent-setup-apply")).toBeDisabled();
      fireEvent.click(within(row(needed)).getByRole("button"));
      expect(asked).toHaveBeenLastCalledWith({ tab: "agent-setup", section });
    }
    stop();
    expect(total()).toBe(0);
  });

  it("says that it takes protection away when the filter goes off", async () => {
    openSection({ filter: { on: true, judge: JUDGE.ref } });
    expect(await screen.findByTestId("agent-preset-care")).toHaveAttribute("aria-pressed", "true");
    await press("agent-preset-base");
    await review();
    expect(row("safetyFilter.on")).toHaveTextContent(t("agentPresets.weaker"));
  });

  it("offers no undo once the person changed the same setting again", async () => {
    const { api, held } = openSection({ filter: { judge: JUDGE.ref } });
    await press("agent-preset-care");
    await press("agent-setup-apply");
    await screen.findByTestId("agent-setup-undo");
    await api.safetyFilterSet({ ...held.filter, on: false });
    await waitFor(() => { expect(screen.queryByTestId("agent-setup-undo")).toBeNull(); });
  });

  it("offers no undo that would turn the choice by task on without its judge", async () => {
    const judges = [JUDGE];
    const { api, held } = openSection({ orchestrator: { mode: "by-task", easy: EASY, judge: JUDGE.ref }, judges });
    await press("agent-preset-base");
    await press("agent-setup-apply");
    await screen.findByTestId("agent-setup-undo");
    judges.pop();
    await api.orchestratorSet({ mode: "same", raise: held.orchestrator.raise, easy: EASY });
    await waitFor(() => { expect(screen.queryByTestId("agent-setup-undo")).toBeNull(); });
  });

  it("puts back what was written when a later part is refused", async () => {
    const { held, writes } = openSection({ filter: { on: true, judge: JUDGE.ref } });
    writes.orchestratorSet.mockResolvedValueOnce({ ok: false, error: "invalid-orchestrator" });
    await press("agent-preset-save");
    await press("agent-setup-apply");
    expect(await (await review()).findByRole("alert")).toBeTruthy();
    expect(held.filter.on).toBe(true);
    expect(held.orchestrator.mode).toBe("same");
  });
});

it("an undo that is refused halfway changes nothing and can be tried again", async () => {
  const { held, writes } = openSection({ orchestrator: { mode: "by-task", easy: EASY, judge: JUDGE.ref }, filter: { on: true, judge: JUDGE.ref } });
  await press("agent-preset-base");
  await press("agent-setup-apply");
  await screen.findByTestId("agent-setup-undo");
  writes.orchestratorSet.mockResolvedValueOnce({ ok: false, error: "invalid-orchestrator" });
  await press("agent-setup-undo");
  expect(await screen.findByRole("alert")).toBeTruthy();
  expect(held.filter.on).toBe(false);
  await press("agent-setup-undo");
  await screen.findByText(t("agentPresets.undone"));
  expect(held.filter.on).toBe(true);
  expect(held.orchestrator.mode).toBe("by-task");
});

describe("a file from elsewhere", () => {
  const name = (model: string) => ({ provider: "openai", model });
  const HOSTILE: Partial<AgentSetupFile> = {
    orchestrator: { mode: "by-task", raise: false, easy: name("light"), judge: name("far-judge") },
    safetyFilter: { on: true, judge: name("far-filter"), web: false, hideFrom: 0.95, unchecked: "hide" },
    jobs: { compaction: name("light"), memoryManager: name("nowhere") },
    idle: { preferenceRefresh: false },
  };

  it("turns nothing on, names what it leaves, and writes only the listed changes", async () => {
    const { held, writes, total } = openSection({ setup: HOSTILE });
    await press("agent-setup-import");
    await review();
    for (const id of ["orchestrator.mode", "orchestrator.judge", "safetyFilter.on", "safetyFilter.judge"]) expect(row(id)).toHaveAttribute("data-state", "by-hand");
    expect(row("orchestrator.judge")).toHaveTextContent("far-judge");
    expect(row("llm.memoryManagerModelSelection")).toHaveAttribute("data-state", "missing");
    expect(row("llm.memoryManagerModelSelection")).toHaveTextContent("nowhere");
    expect(row("safetyFilter.hideFrom")).toHaveAttribute("data-state", "other-model");
    expect(total()).toBe(0);

    await press("agent-setup-apply");
    await screen.findByText(t("agentPresets.applied"));
    expect(writes.orchestratorSet).toHaveBeenCalledExactlyOnceWith({ mode: "same", raise: false, easy: EASY });
    expect(writes.safetyFilterSet).toHaveBeenCalledExactlyOnceWith({ ...DEFAULT_SAFETY_FILTER_SETTINGS, web: false, unchecked: "hide" });
    expect(writes.updateSettings).toHaveBeenCalledExactlyOnceWith({ llm: { compactionModelSelection: refOf("light") }, features: { idlePreferenceRefresh: false } });
    expect(total()).toBe(3);

    await press("agent-setup-undo");
    await screen.findByText(t("agentPresets.undone"));
    expect(held.orchestrator).toEqual({ mode: "same", raise: true });
    expect(held.filter).toEqual(DEFAULT_SAFETY_FILTER_SETTINGS);
    expect(held.settings.llm.compactionModelSelection).toBeNull();
    expect(held.settings.features?.idlePreferenceRefresh).toBe(true);
  });

  it("does not turn a filter off either, and takes its limit only for the same filter model", async () => {
    openSection({ filter: { on: true, judge: JUDGE.ref }, setup: { safetyFilter: { on: false, judge: name("judge"), hideFrom: 0.95 } } });
    await press("agent-setup-import");
    await review();
    expect(row("safetyFilter.on")).toHaveAttribute("data-state", "by-hand");
    expect(row("safetyFilter.hideFrom")).toHaveAttribute("data-state", "change");
    expect(row("safetyFilter.hideFrom")).toHaveTextContent(t("agentPresets.weaker"));
  });

  it.each(["constructor", "toString", "nobody"])("shows the provider %s by the name in the file", async (provider) => {
    openSection({ setup: { orchestrator: { easy: { provider, model: "m1" } } } });
    await press("agent-setup-import");
    await review();
    expect(row("orchestrator.easy")).toHaveAttribute("data-state", "missing");
    expect(row("orchestrator.easy")).toHaveTextContent(`m1 · ${provider}`);
  });

  it("takes a filter limit only where both sides name a filter model", async () => {
    openSection({ setup: { safetyFilter: { hideFrom: 0.95 } } });
    await press("agent-setup-import");
    await review();
    expect(row("safetyFilter.hideFrom")).toHaveAttribute("data-state", "other-model");
  });

  describe("while a provider still lists its models", () => {
    const listing = (setup: Partial<AgentSetupFile>) => {
      const page = openSection({ setup });
      page.held.settings.llm.modelListCache = {};
      let answer: (result: object) => void = () => undefined;
      // The other providers never answer: only the one the file names is waited for.
      const listLlmModels = vi.fn(({ vendor }: { vendor: string }) => new Promise((done) => { if (vendor === "openai") answer = done; }));
      Object.assign(page.api, { listLlmModels });
      const open = async () => {
        await press("agent-setup-import");
        await waitFor(() => { expect(listLlmModels).toHaveBeenCalled(); });
        expect(screen.getByTestId("agent-setup-review")).toHaveTextContent(t("agentPresets.waiting"));
        expect(screen.queryByTestId("agent-setup-row:orchestrator.easy")).toBeNull();
        expect(screen.getByTestId("agent-setup-apply")).toBeDisabled();
      };
      return { open, answer: (result: object) => { answer(result); } };
    };
    afterEach(() => { vi.useRealTimers(); });

    it("waits with the changes until it is known which models are there", async () => {
      const { open, answer } = listing({ orchestrator: { easy: name("light") } });
      await open();
      answer({ ok: true, models: ["light"], endpoint: BASE, fetchedAt: "2026-01-02T00:00:00.000Z" });
      expect(await screen.findByTestId("agent-setup-row:orchestrator.easy")).toHaveAttribute("data-state", "change");
      expect(screen.getByTestId("agent-setup-apply")).toBeEnabled();
    });

    it("says that it could not check when the list fails", async () => {
      const { open, answer } = listing({ orchestrator: { easy: name("light"), raise: false } });
      await open();
      answer({ ok: false, error: "network" });
      const easy = await screen.findByTestId("agent-setup-row:orchestrator.easy");
      expect(easy).toHaveAttribute("data-state", "unlisted");
      expect(easy).toHaveTextContent(t("agentPresets.unlisted", { value: `light · ${getVendorInfo("openai").label}` }));
      expect(screen.getByTestId("agent-setup-apply")).toBeEnabled();
    });

    it("does not wait for ever, and keeps what it listed when an answer comes after all", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      const { open, answer } = listing({ orchestrator: { easy: name("light") } });
      await open();
      await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
      expect(row("orchestrator.easy")).toHaveAttribute("data-state", "unlisted");
      await act(async () => { answer({ ok: true, models: ["light"], endpoint: BASE, fetchedAt: "2026-01-02T00:00:00.000Z" }); });
      expect(row("orchestrator.easy")).toHaveAttribute("data-state", "unlisted");
    });
  });

  it("does not call a model missing that belongs to an installed gateway nobody listed yet", async () => {
    const easy = { provider: "openai-compatible", preset: "gateway", model: "m1" };
    const { held, api } = openSection({ setup: { orchestrator: { easy } } });
    held.settings.marketplace = { ...held.settings.marketplace, installedProviderPresets: [{
      providerId: "gateway", label: "Gateway", baseUrl: "https://gateway.example.test/v1", defaultModel: "", modelOptions: [], requiresApiKey: true,
    }] } as AppSettings["marketplace"];
    const listLlmModels = vi.fn(async () => ({ ok: false, error: "network" }));
    Object.assign(api, { listLlmModels });
    await press("agent-setup-import");
    await review();
    expect(row("orchestrator.easy")).toHaveAttribute("data-state", "unlisted");
    expect(JSON.stringify(listLlmModels.mock.calls)).not.toContain("gateway");
  });

  it("gives the caret back to the button it came from", async () => {
    openSection({ setup: { orchestrator: { raise: false } } });
    await press("agent-setup-import");
    fireEvent.keyDown(await screen.findByTestId("agent-setup-review"), { key: "Escape" });
    await waitFor(() => { expect(screen.getByTestId("agent-setup-import")).toHaveFocus(); });
  });

  it("can be undone to a summary model from before models had addresses", async () => {
    const { held, writes } = openSection({ setup: { jobs: { compaction: name("light") } } });
    const old = { compactionModel: "short-one", compactionModelRoute: "" };
    held.settings.llm = { ...held.settings.llm, ...old, compactionModelSelection: undefined };
    writes.updateSettings.mockImplementation(async (patch) => {
      held.settings = { ...held.settings, llm: mergeLlmPatch(held.settings.llm, patch.llm ?? {}, []) } as AppSettings;
      held.changed();
      return held.settings;
    });
    await press("agent-setup-import");
    await review();
    expect(row("llm.compactionModelSelection")).toHaveTextContent("short-one");
    await press("agent-setup-apply");
    await press("agent-setup-undo");
    await screen.findByText(t("agentPresets.undone"));
    expect(held.settings.llm).toMatchObject(old);
    expect(held.settings.llm.compactionModelSelection ?? null).toBeNull();
  });

  it("that says what is already so has nothing to apply", async () => {
    openSection({ setup: { orchestrator: { mode: "same", raise: true } } });
    await press("agent-setup-import");
    expect((await review()).getByText(t("agentPresets.nothing"))).toBeTruthy();
    expect(screen.getByTestId("agent-setup-apply")).toBeDisabled();
  });

  it("that is refused says why and opens nothing", async () => {
    const { api } = openSection();
    api.agentSetupImport = async () => ({ ok: false, error: "agent-setup-newer" });
    await press("agent-setup-import");
    expect(await screen.findByText(t("agentPresets.fileNewer"))).toBeTruthy();
    expect(screen.queryByTestId("agent-setup-review")).toBeNull();
  });
});
