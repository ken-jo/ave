import { beforeEach, describe, expect, it, vi } from "vitest";
import { installNativeChatWindow, invokeNativeChatHandler } from "../../../__tests__/support/native-chat-window.js";
import { foreignFrameEvent, hostFrameEvent } from "../../../__tests__/test-helpers.js";
import { DEFAULT_SETTINGS } from "../../../data/settings-defaults.js";
import type { ConversationLoop } from "../../../engine/conversation-loop.js";
import type { ChatRouteRef } from "../../../shared/chat-route.js";
import type { DecisionModelEntry } from "../../../shared/decision-model.js";
import { CHANNELS } from "../../../contract/app-contract.js";
import { SETTINGS } from "../../../shared/ipc-channels.js";
import { getLlmVendorSettings } from "../../../shared/llm-vendor-defaults.js";
import { normalizeModelPick, normalizeOrchestratorSettings, type ModelPick, type OrchestratorSettings } from "../../../shared/orchestrator.js";
import { systemSubagentRouteIdentity } from "../../../shared/system-subagent-model.js";
import { conversationModelView, isSubAgentChoice, routeOfChoice } from "../../handlers/conversation-model.js";
import type { IpcDeps } from "../../types.js";
import { registerOrchestratorHandlers } from "../orchestrator.js";

const handlers = new Map<string, (...args: unknown[]) => unknown>();
vi.mock("electron", () => ({
  ipcMain: { handle: (channel: string, handler: (...args: unknown[]) => unknown) => handlers.set(channel, handler) },
  dialog: {},
}));

const broadcast = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("../settings.js", async (original) => ({ ...await original<typeof import("../settings.js")>(), broadcastSettingsFromMain: broadcast }));

const intent = { inputOrigin: "user-keyboard", userActivation: true };
const llm = structuredClone(DEFAULT_SETTINGS.llm);
llm.provider = "openai";
llm.vendors.openai = { ...getLlmVendorSettings(llm.vendors, "openai"), model: "gpt-5.4" };
const routeOf = (vendor: "claude" | "openai") => {
  const route = systemSubagentRouteIdentity(llm, vendor);
  if (!route) throw new Error("route");
  return route;
};
const easy: ChatRouteRef = { kind: "api", vendor: "claude", model: "claude-sonnet-4-5", route: routeOf("claude") };
const judge: DecisionModelEntry = {
  ref: { vendor: "openai", model: "judge", route: routeOf("openai"), wire: "chat" }, inputLimitBytes: 65_536, runsOnThisComputer: false,
  consentedAt: "2026-01-02T03:04:05.000Z",
};
const byTask: OrchestratorSettings = { mode: "by-task", easy, raise: true };
let sections: Record<string, unknown>;
const settingsService = {
  get: (key: string) => key === "llm" ? llm : sections[key],
  set: async (key: string, value: unknown) => { sections[key] = value; },
} as unknown as IpcDeps["settingsService"];

beforeEach(() => {
  handlers.clear();
  broadcast.mockClear();
  sections = { orchestrator: DEFAULT_SETTINGS.orchestrator, decisionModels: [judge], marketplace: DEFAULT_SETTINGS.marketplace, chat: {} };
});

describe("orchestrator settings", () => {
  const call = (channel: string, body: object = {}, event: unknown = hostFrameEvent()) => handlers.get(channel)?.(event, body);
  beforeEach(() => { registerOrchestratorHandlers({ settingsService, getMainWindow: () => null } as unknown as IpcDeps); });

  it("starts off, offers a middle model and saves what the person chose", async () => {
    await expect(call(SETTINGS.orchestrator)).resolves.toEqual({
      ok: true, settings: { mode: "same", raise: true }, proposedEasy: expect.objectContaining({ kind: "api", vendor: "openai" }),
    });
    await expect(call(SETTINGS.orchestratorSet, { ...byTask, judge: judge.ref, intent })).resolves.toEqual({ ok: true, settings: { ...byTask, judge: judge.ref } });
    expect(sections.orchestrator).toEqual({ ...byTask, judge: judge.ref });
    expect(broadcast).toHaveBeenCalledOnce();
  });

  it("answers the route a model of the list has, and none for another choice", async () => {
    await expect(call(SETTINGS.chatRoute, { choice: { kind: "api", vendor: "claude", model: "claude-sonnet-4-5" } })).resolves.toEqual({ ok: true, route: easy });
    for (const choice of [{ kind: "hard" }, { kind: "auto" }, { kind: "api", vendor: "nobody", model: "m" }, undefined]) {
      await expect(call(SETTINGS.chatRoute, { choice })).resolves.toEqual({ ok: false, error: "invalid-args" });
    }
  });

  it("refuses a change without the person's click, from another frame, or with a judge nobody added", async () => {
    await call(SETTINGS.orchestratorSet, { ...byTask });
    await call(SETTINGS.orchestratorSet, { ...byTask, intent }, foreignFrameEvent("https://example.com/"));
    await expect(call(SETTINGS.orchestratorSet, { ...byTask, judge: { ...judge.ref, model: "other" }, intent }))
      .resolves.toEqual({ ok: false, error: "invalid-orchestrator" });
    await expect(call(SETTINGS.orchestratorSet, { ...byTask, easy: { kind: "api" }, intent })).resolves.toMatchObject({ ok: false });
    expect(sections.orchestrator).toEqual(DEFAULT_SETTINGS.orchestrator);
  });

  it("drops damaged stored values", () => {
    expect(normalizeOrchestratorSettings({ mode: "other", easy: { kind: "api" }, judge: 3 })).toEqual({ mode: "same", raise: true });
    expect(normalizeModelPick({ first: { reason: "easy", model: "m" } })).toBeUndefined();
    expect(normalizeModelPick({ pinned: true, first: { reason: "easy", messageId: "1", model: "m", probability: 7 } }))
      .toEqual({ pinned: true, first: { reason: "easy", messageId: "1", model: "m" } });
  });
});

const loopOf = ({ route, pick, rows = 0, subAgentsOnHard = false }: { route?: ChatRouteRef; pick?: ModelPick; rows?: number; subAgentsOnHard?: boolean } = {}) => ({
  subAgentsOnHard,
  nextConversationRoute: route, conversationRoute: route, modelPick: pick, getSessionId: () => "session-1", getSessionKind: () => "main",
  getHistory: () => ({ length: rows, getMessages: () => [] }), setConversationRoute: vi.fn(async () => undefined), resumeModelPick: vi.fn(async () => undefined),
}) as unknown as ConversationLoop;

describe("the model of one conversation", () => {
  it("says what Auto does here", () => {
    const pick: ModelPick = { first: { reason: "easy", messageId: "1", model: "claude-sonnet-4-5" }, pinned: true };
    const auto = (over: Parameters<typeof loopOf>[0]) => conversationModelView(settingsService, loopOf(over)).auto;
    expect(auto({})).toBe("setup");
    sections.orchestrator = byTask;
    expect(auto({})).toBe("ready");
    expect(auto({ pick, rows: 4 })).toBe("ready");
    expect(auto({ rows: 4 })).toBe("new-conversations");
  });

  it("offers the choice for the next sub-agents while it is on and the person has not picked the model here", () => {
    const next = (over: Parameters<typeof loopOf>[0]) => conversationModelView(settingsService, loopOf(over)).subAgentsByTask;
    sections.orchestrator = DEFAULT_SETTINGS.orchestrator;
    expect(next({})).toBeNull();
    sections.orchestrator = byTask;
    expect(next({})).toBe(true);
    expect(next({ subAgentsOnHard: true })).toBe(false);
    expect(next({ pick: { pinned: true } })).toBeNull();
    expect(isSubAgentChoice({ kind: "sub-agents", byTask: false })).toBe(true);
    for (const wrong of [null, { kind: "sub-agents" }, { kind: "sub-agents", byTask: "no" }, { kind: "easy", byTask: true }]) expect(isSubAgentChoice(wrong)).toBe(false);
  });

  it("shows the conversation's own model, not the one in Settings", () => {
    const pick: ModelPick = { first: { reason: "easy", messageId: "1", model: "claude-sonnet-4-5" } };
    expect(conversationModelView(settingsService, loopOf({ route: easy, pick, rows: 2 }))).toMatchObject({
      own: { active: { kind: "api", vendor: "claude", model: "claude-sonnet-4-5" }, projection: { vendor: "claude", model: "claude-sonnet-4-5" }, reasoning: { vendor: "claude", model: "claude-sonnet-4-5", thinkingBudgetTokens: expect.any(Number) } },
      automatic: true, picksHere: true, hard: "gpt-5.4", easy: null,
    });
    expect(conversationModelView(settingsService, loopOf({ route: easy, pick: { ...pick, pinned: true }, rows: 2 })))
      .toMatchObject({ automatic: false, movesUp: false });
    expect(conversationModelView(settingsService, loopOf({ route: easy, pick, rows: 2 })).movesUp).toBe(true);
    const plan: ChatRouteRef = { kind: "subscription", provider: "claude-code", model: "m" };
    expect(conversationModelView(settingsService, loopOf({ route: plan })).own).toMatchObject({ active: { kind: "subscription" }, reasoning: null });
  });

  it("sends a composer pick to an open conversation, and to Settings while the chat is empty and nothing chooses for it", () => {
    expect(conversationModelView(settingsService, loopOf({ rows: 2 }))).toMatchObject({ own: null, automatic: false, picksHere: true });
    expect(conversationModelView(settingsService, loopOf())).toMatchObject({ automatic: false, picksHere: false });
    sections.orchestrator = byTask;
    expect(conversationModelView(settingsService, loopOf())).toMatchObject({ automatic: true, picksHere: true });
  });

  it("turns a choice into a route, or refuses it", () => {
    sections.orchestrator = byTask;
    expect(routeOfChoice(settingsService, { kind: "hard" })).toEqual({ route: undefined });
    expect(routeOfChoice(settingsService, { kind: "easy" })).toEqual({ route: easy });
    expect(routeOfChoice(settingsService, { kind: "api", vendor: "claude", model: "claude-sonnet-4-5" })).toEqual({ route: easy });
    expect(routeOfChoice(settingsService, { kind: "subscription", provider: "claude-code", model: "m" }))
      .toEqual({ route: { kind: "subscription", provider: "claude-code", model: "m" } });
    for (const bad of [null, "hard", { kind: "api", vendor: "nobody", model: "m" }, { kind: "api", vendor: "claude" }, { kind: "subscription", provider: "x" }]) {
      expect(routeOfChoice(settingsService, bad)).toBeNull();
    }
  });

  it("moves the conversation on the person's click only", async () => {
    sections.orchestrator = byTask;
    const loop = loopOf({ rows: 2 });
    const deps = {
      conversationLoop: loop, settingsService, getMainWindow: vi.fn(() => null),
      memoryManager: { sessions: {} },
    };
    await installNativeChatWindow(deps.getMainWindow());
    const { registerChatHandlers } = await import("../chat.js");
    registerChatHandlers(deps as never);
    const set = (payload: object) => invokeNativeChatHandler(handlers, CHANNELS.chat.conversationModelSet, payload, "main");
    await set({ sessionId: "session-1", choice: { kind: "easy" } });
    await expect(set({ sessionId: "another", choice: { kind: "easy" }, intent })).resolves.toMatchObject({ ok: false, error: "session-mismatch" });
    expect(loop.setConversationRoute).not.toHaveBeenCalled();
    await expect(set({ sessionId: "session-1", choice: { kind: "easy" }, intent })).resolves.toEqual({ ok: true });
    expect(loop.setConversationRoute).toHaveBeenCalledExactlyOnceWith(easy);
    // Nothing was judged in this conversation, so there is nothing to go back to.
    await expect(set({ sessionId: "session-1", choice: { kind: "auto" }, intent })).resolves.toMatchObject({ ok: false });
    expect(loop.resumeModelPick).not.toHaveBeenCalled();
  });
});
