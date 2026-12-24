// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { supportsVision } from "../../../../engine/llm/vendor-capabilities.js";
import type { ConversationModelView } from "../../../../shared/conversation-model.js";
import type { ModelPick } from "../../../../shared/orchestrator.js";
import type { SubAgentModel } from "../../../../shared/subagent-events.js";
import { t } from "../../../../i18n/runtime.js";
import type { ChatGroupEnvironment } from "../../components/ChatGroupSession.js";
import { ModelPickLines, SubAgentModelLine } from "../../components/ModelPickLine.js";
import type { AveApi } from "../../types.js";
import { selectSubscriptionRuntimeUiPolicy } from "../../utils/subscription-runtime-ui-policy.js";
import { useReasoningLevel } from "../../components/ReasoningSlider.js";
import { choiceOfRow, ConversationModelContext, useConversationEnvironment, useConversationModel } from "../use-conversation-model.js";
import { useInputStatusRow } from "../use-input-status-row.js";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const EASY = "claude-sonnet-4-5";
const HARD = "gpt-5.4";
const judged: ModelPick = {
  first: { reason: "easy", messageId: "m1", model: EASY, probability: 0.91, latencyMs: 210, judge: { model: "judge", onThisComputer: true } },
};
const own = {
  active: { kind: "api", vendor: "claude", model: EASY },
  projection: {
    vendor: "claude", model: EASY, contextWindow: 200_000, pricing: {}, modalities: {}, imageTokenRoute: { kind: "conservative" },
    output: { requested: 8_000, requestedSource: "host-default", effective: 8_000, effectiveSource: "host-default" },
  },
  reasoning: { vendor: "claude", model: EASY, enableThinking: true, thinkingBudgetTokens: 4_000, outputTokenLimit: 32_000, catalogModel: undefined },
} satisfies ConversationModelView["own"];
const viewOf = (over: Partial<ConversationModelView> = {}): ConversationModelView => ({
  sessionId: "s1", own, pick: judged, automatic: true, movesUp: true, auto: "ready", picksHere: true, subAgentsByTask: null, hard: HARD, easy: EASY, ...over,
});

function host(initial: ConversationModelView) {
  let view = initial;
  const listeners = new Set<() => void>();
  const api = {
    chatConversationModel: vi.fn(async () => ({ ok: true as const, view })),
    chatConversationModelSet: vi.fn(async () => ({ ok: true as const })),
    onChatConversationModelChanged: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    onSettingsUpdated: () => () => undefined,
    onSubscriptionRuntimeStatusUpdated: () => () => undefined,
    subscriptionRuntimeStatus: async () => ({ ok: false }),
    getSettings: async () => ({ activeChatModel: { kind: "none", reason: "no-connected-provider" }, llm: { vendors: {} } }),
  } as unknown as AveApi;
  return { api, change: (next: ConversationModelView) => { view = next; for (const listener of listeners) listener(); } };
}

function Lines({ api, messageId = "m1" }: { api: AveApi; messageId?: string }) {
  return <ModelPickLines model={useConversationModel(api, "s1")} messageId={messageId} onOpenProviders={() => undefined} />;
}

function ReasoningButton({ onToggle }: { onToggle: () => void }) {
  const { level, apply } = useReasoningLevel({ enabled: false, onToggle });
  return <button type="button" onClick={() => { apply(level === 0 ? 3 : 0); }}>{level}</button>;
}

function ReasoningComposer({ api, settingsEnv, onToggle }: { api: AveApi; settingsEnv: ChatGroupEnvironment; onToggle: () => void }) {
  const model = useConversationModel(api, "s1");
  const { chatReasoningAvailable } = useConversationEnvironment(api, settingsEnv, model);
  return <ConversationModelContext.Provider value={model}>{chatReasoningAvailable ? <ReasoningButton onToggle={onToggle} /> : null}</ConversationModelContext.Provider>;
}

describe("the line about the model", () => {
  it("says why, shows the numbers on request and hands the choice to the person", async () => {
    const { api, change } = host(viewOf());
    render(<Lines api={api} />);
    expect((await screen.findByRole("status")).textContent).toContain(EASY);
    expect(screen.queryByTestId("model-pick-details")).toBeNull();
    fireEvent.click(screen.getByRole("button", { expanded: false }));
    expect(screen.getByTestId("model-pick-details").textContent).toMatch(/91%.*judge.*0\.2/);

    fireEvent.click(screen.getByTestId("model-pick-change"));
    expect(api.chatConversationModelSet).toHaveBeenCalledExactlyOnceWith({ sessionId: "s1", choice: { kind: "hard" } });
    act(() => { change(viewOf({ own: null, automatic: false, pick: { ...judged, pinned: true } })); });
    await waitFor(() => { expect(screen.queryByTestId("model-pick-change")).toBeNull(); });
    expect(screen.getByRole("status").textContent).toContain(HARD);
  });

  it("offers to keep the easy model after a move up, only there", async () => {
    const pick: ModelPick = { ...judged, raised: { reason: "tools-failed", messageId: "m2", model: HARD } };
    const { api } = host(viewOf({ own: null, pick }));
    render(<><Lines api={api} /><Lines api={api} messageId="m2" /></>);
    await waitFor(() => { expect(screen.getAllByTestId("model-pick-line")).toHaveLength(2); });
    const change = screen.getAllByTestId("model-pick-change");
    expect(change).toHaveLength(1);
    fireEvent.click(change[0] as HTMLElement);
    expect(api.chatConversationModelSet).toHaveBeenCalledWith({ sessionId: "s1", choice: { kind: "easy" } });
  });

  it("shows a refused change", async () => {
    const { api } = host(viewOf());
    vi.mocked(api.chatConversationModelSet).mockResolvedValue({ ok: false, error: "session-mismatch" });
    render(<Lines api={api} />);
    fireEvent.click(await screen.findByTestId("model-pick-change"));
    expect((await screen.findByRole("alert")).textContent).not.toBe("");
  });
});

describe("the composer of a conversation with its own model", () => {
  const settingsPolicy = selectSubscriptionRuntimeUiPolicy({ activeSubscriptionRuntime: null, settingsLoaded: true, capabilities: null });
  const env = {
    llmVendor: "openai", llmModel: HARD, llmContextWindow: 1, settingsLoaded: true, chatReasoningAvailable: true, effectiveLlmReady: false,
    chatReadyWithoutApiKey: false, activeChatModel: { kind: "none", reason: "no-connected-provider" }, subscriptionRuntimePolicy: settingsPolicy,
  } as unknown as ChatGroupEnvironment;

  it("shows that model and lets a message go although Settings have none", async () => {
    const { api } = host(viewOf());
    const { result } = renderHook(() => {
      const model = useConversationModel(api, "s1");
      return { env: useConversationEnvironment(api, env, model), row: useInputStatusRow(api, "s1", model?.view) };
    });
    await waitFor(() => { expect(result.current.env.llmModel).toBe(EASY); });
    expect(result.current.env).toMatchObject({
      llmVendor: "claude", llmContextWindow: 200_000, effectiveLlmReady: true, chatReadyWithoutApiKey: true, activeChatModel: { kind: "api", model: EASY },
    });
    expect(result.current.row.activeChatModel).toMatchObject({ kind: "api" });
    // Provider, then who chose, then the model.
    expect(result.current.row.vendorModel).toMatch(new RegExp(`^.+ · .+ · ${EASY}$`));
  });

  it("lets a picture be attached that would move the conversation up, and only then", async () => {
    const textOnly = { ...own, projection: { ...own.projection, modalities: { inputModalities: { input: ["text"], source: "vendor-setting" as const } } } };
    const { api, change } = host(viewOf({ own: textOnly }));
    const { result, rerender } = renderHook(({ settingsEnv }) => useConversationEnvironment(api, settingsEnv, useConversationModel(api, "s1")), { initialProps: { settingsEnv: env } });
    const takesPictures = () => supportsVision("claude", EASY, result.current.llmRouteModalities);
    await waitFor(() => { expect(result.current.llmModel).toBe(EASY); });
    expect(takesPictures()).toBe(true);
    // The model in Settings cannot take it either.
    rerender({ settingsEnv: { ...env, llmRouteModalities: { inputModalities: { input: ["text"], source: "vendor-setting" } } } });
    expect(takesPictures()).toBe(false);
    rerender({ settingsEnv: env });
    act(() => { change(viewOf({ own: textOnly, automatic: false, movesUp: false, pick: { ...judged, pinned: true } })); });
    await waitFor(() => { expect(takesPictures()).toBe(false); });
  });

  it("does not open attaching for a plan that would get the picture itself", async () => {
    const plan = { ...own, active: { kind: "subscription" as const, provider: "claude-code" as const, model: "claude-sonnet-4-5" }, reasoning: null };
    const { api } = host(viewOf({ own: plan }));
    const { result } = renderHook(() => useConversationEnvironment(api, env, useConversationModel(api, "s1")));
    await waitFor(() => { expect(result.current.subscriptionRuntimeSelected).toBe(true); });
    expect(result.current.subscriptionRuntimePolicy.imagesReady).not.toBe(true);
  });

  it.each([
    ["Settings on another provider", env],
    ["Settings on a plan", { ...env, chatReasoningAvailable: false }],
  ])("shows and saves the reasoning level of its own provider: %s", async (_name, settingsEnv) => {
    const { api, change } = host(viewOf());
    const updateSettings = vi.fn(async (_patch: unknown) => ({ ok: true }));
    vi.stubGlobal("aveApi", { getSettings: async () => ({ llm: { provider: "openai", vendors: {} } }), onSettingsUpdated: () => () => undefined, updateSettings });
    const onToggle = vi.fn();
    render(<ReasoningComposer api={api} settingsEnv={settingsEnv} onToggle={onToggle} />);
    const button = await screen.findByRole("button");
    await waitFor(() => { expect(button.textContent).toBe("1"); });
    fireEvent.click(button);
    expect(button.textContent).toBe("0");
    fireEvent.click(button);
    expect(button.textContent).toBe("3");
    expect(updateSettings.mock.calls).toEqual([
      [{ llm: { vendors: { claude: { enableThinking: false } } } }],
      [{ llm: { vendors: { claude: { enableThinking: true, thinkingBudgetTokens: 16_000 } } } }],
    ]);
    expect(onToggle).not.toHaveBeenCalled();
    act(() => { change(viewOf({ own: { ...own, reasoning: { ...own.reasoning, thinkingBudgetTokens: 8_000 } } })); });
    await waitFor(() => { expect(button.textContent).toBe("2"); });
  });

  it("offers no API reasoning level on a plan", async () => {
    const onPlan = viewOf({ own: { ...own, active: { kind: "subscription", provider: "claude-code", model: "m" }, reasoning: null } });
    const { api } = host(onPlan);
    const { result } = renderHook(() => useConversationEnvironment(api, env, useConversationModel(api, "s1")));
    await waitFor(() => { expect(result.current.subscriptionRuntimeSelected).toBe(true); });
    expect(result.current.chatReasoningAvailable).toBe(false);
  });

  it("changes nothing for a conversation that follows Settings, or for the answer of another session", async () => {
    for (const view of [viewOf({ own: null, pick: null, automatic: false }), viewOf({ sessionId: "s2" })]) {
      const { api } = host(view);
      const { result } = renderHook(() => useConversationEnvironment(api, env, useConversationModel(api, "s1")));
      await waitFor(() => { expect(api.chatConversationModel).toHaveBeenCalled(); });
      await act(async () => undefined);
      expect(result.current).toBe(env);
    }
  });

  it("reads a list row as a choice for one conversation", () => {
    expect(choiceOfRow("api:claude::m")).toEqual({ kind: "api", vendor: "claude", model: "m" });
    expect(choiceOfRow("claude-code::m")).toEqual({ kind: "subscription", provider: "claude-code", model: "m" });
    expect(choiceOfRow("api:nobody::m")).toBeNull();
  });
});

function OpenSubAgent({ api, model, parent = "s1" }: { api: AveApi; model: SubAgentModel; parent?: string }) {
  return (
    <ConversationModelContext.Provider value={useConversationModel(api, "s1")}><SubAgentModelLine model={model} parentSessionId={parent} /></ConversationModelContext.Provider>
  );
}

describe("the model of a sub-agent", () => {
  const easyModel: SubAgentModel = { name: EASY, pick: judged };

  it("says why, and lets the person choose for the next ones, there and back", async () => {
    const { api, change } = host(viewOf({ subAgentsByTask: true }));
    render(<OpenSubAgent api={api} model={easyModel} />);
    expect(screen.getByRole("status").textContent).toBe(t("modelPick.first.easy", { model: EASY }));
    fireEvent.click(await screen.findByRole("button", { name: t("modelPick.subAgent.keepHard", { model: HARD }) }));
    expect(api.chatConversationModelSet).toHaveBeenCalledWith(expect.objectContaining({ choice: { kind: "sub-agents", byTask: false } }));
    act(() => { change(viewOf({ subAgentsByTask: false })); });
    expect(await screen.findByRole("button", { name: t("modelPick.subAgent.byTask") })).toBeTruthy();
  });

  it("offers nothing while the choice is off, and for a sub-agent of another conversation", async () => {
    const { api } = host(viewOf({ subAgentsByTask: null }));
    const { unmount } = render(<OpenSubAgent api={api} model={{ name: HARD }} />);
    await act(async () => {});
    expect(screen.getByRole("status").textContent).toBe(t("modelPick.subAgent.model", { model: HARD }));
    expect(screen.queryByTestId("model-pick-change")).toBeNull();
    unmount();
    const picked = render(<OpenSubAgent api={api} model={{ name: EASY, pick: { pinned: true } }} />);
    await act(async () => {});
    expect(screen.getByRole("status").textContent).toBe(t("modelPick.subAgent.picked", { model: EASY }));
    picked.unmount();
    render(<OpenSubAgent api={host(viewOf({ subAgentsByTask: true })).api} model={easyModel} parent="other" />);
    await act(async () => {});
    expect(screen.queryByTestId("model-pick-change")).toBeNull();
  });
});
