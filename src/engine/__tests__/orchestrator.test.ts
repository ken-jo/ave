import { mkdtempSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, assert, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { readSecretsThrough } from "../../__tests__/support/settings-secrets.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { userKeyboardTurn } from "../../__tests__/support/user-keyboard-turn.js";
import { DEFAULT_SETTINGS } from "../../data/settings-defaults.js";
import type { LLMSettings } from "../../data/settings-store.js";
import { createProviderTransport } from "../../main/provider-transport.js";
import { MemoryManager } from "../../memory/memory-manager.js";
import type { ChatRouteRef } from "../../shared/chat-route.js";
import type { DecisionModelEntry } from "../../shared/decision-model.js";
import { getLlmVendorSettings, type LLMVendor } from "../../shared/llm-vendor-defaults.js";
import type { OrchestratorSettings } from "../../shared/orchestrator.js";
import type { SubscriptionChatRuntimeSelection } from "../../shared/subscription-runtime.js";
import { systemSubagentRouteIdentity } from "../../shared/system-subagent-model.js";
import { createDynamicTool } from "../../tools/base.js";
import { ToolRegistry } from "../../tools/registry.js";
import { ConversationLoop } from "../conversation-loop.js";
import { createProvider } from "../llm/provider-factory.js";
import type { StreamEvent } from "../llm/types.js";
import { MODEL_CALL_FUNCTION_IDS } from "../telemetry/model-call-ids.js";
import { recordModelCallUsage } from "../telemetry/model-call-usage.js";
import type { ConversationLoopDeps, RunTurnOptions, TurnCallbacks } from "../turn/types.js";
import { makeConversationLoopDeps } from "./conversation-loop-test-helpers.js";

vi.mock("../llm/provider-factory.js", async (original) => ({
  ...await original<typeof import("../llm/provider-factory.js")>(),
  createProvider: vi.fn(),
}));
vi.mock("../telemetry/model-call-usage.js", async (original) => ({
  ...await original<typeof import("../telemetry/model-call-usage.js")>(),
  recordModelCallUsage: vi.fn(),
}));

const EASY = "claude-sonnet-4-5";
const HARD = "gpt-5.4";
const PLAN: SubscriptionChatRuntimeSelection = { kind: "subscription", provider: "claude-code", model: "claude-opus-4-5" };

/** What the judge on 127.0.0.1 was asked, and how it answers. */
const asked: { state: string; questions: string }[] = [];
let judge: (response: ServerResponse) => void;
const says = (probabilities: Record<string, number>) => {
  judge = (response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({
      model: "judge",
      answers: Object.fromEntries(Object.entries(probabilities).map(([id, noul]) => [id, { type: "noul", noul }])),
      usage: { input_tokens: 120, output_tokens: 2 },
    }));
  };
};
const server = createServer((request, response) => {
  let text = "";
  request.on("data", (chunk) => { text += chunk; });
  request.on("end", () => {
    const { state, ...rest } = JSON.parse(text);
    asked.push({ state: typeof state === "string" ? state : JSON.stringify(state), questions: JSON.stringify(rest) });
    judge(response);
  });
});
const transport = createProviderTransport({ env: () => ({}) });
let origin = "";
let dir: string;

beforeAll(async () => {
  await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { await transport.close(); server.closeAllConnections(); server.close(); });
beforeEach(() => {
  asked.length = 0;
  says({ easy: 0.93 });
  vi.mocked(recordModelCallUsage).mockClear();
  dir = mkdtempSync(join(tmpdir(), "ave-orchestrator-"));
  vi.stubEnv("AVE_HOME", dir);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await cleanupTmpDir(dir);
});

/** The hard model in Settings, an easy one of another provider, and a connected judge. */
function host(options: { orchestrator?: Partial<OrchestratorSettings>; judges?: DecisionModelEntry[]; deps?: Partial<ConversationLoopDeps> } = {}) {
  const llm: LLMSettings = structuredClone(DEFAULT_SETTINGS.llm);
  llm.provider = "openai";
  llm.vendors.openai = { ...getLlmVendorSettings(llm.vendors, "openai"), model: HARD };
  llm.vendors["openai-compatible"] = { ...getLlmVendorSettings(llm.vendors, "openai-compatible"), baseUrl: `${origin}/v1` };
  const saved = structuredClone(llm);
  const routeOf = (vendor: LLMVendor) => {
    const route = systemSubagentRouteIdentity(llm, vendor);
    assert(route);
    return route;
  };
  const easy: ChatRouteRef = { kind: "api", vendor: "claude", model: EASY, route: routeOf("claude") };
  const entry: DecisionModelEntry = {
    ref: { vendor: "openai-compatible", model: "judge", route: routeOf("openai-compatible"), wire: "systemone" },
    inputLimitBytes: 64 * 1024, runsOnThisComputer: true,
  };
  const orchestrator: OrchestratorSettings = { mode: "by-task", easy, raise: true, ...options.orchestrator };
  const secrets = new Map<string, string>([["llm.apiKey.claude", "claude-key"], ["llm.apiKey.openai", "openai-key"]]);
  const models: string[] = [];
  const script: StreamEvent[][] = [];
  const answer = async function* (model: string): AsyncIterable<StreamEvent> {
    models.push(model);
    yield* script.shift() ?? [
      { type: "text_delta", text: "Done." },
      { type: "message_complete", stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 10 } },
    ];
  };
  vi.mocked(createProvider).mockReset().mockImplementation(({ vendor }) => ({ vendor, streamTurn: ({ model }) => answer(model) }));
  const tool = { fails: true, run: undefined as undefined | (() => Promise<void>) };
  const toolRegistry = new ToolRegistry();
  toolRegistry.register(createDynamicTool({
    name: "read_item", description: "Read an item", source: "builtin", category: "read",
    jsonSchema: { type: "object", properties: { id: { type: "string" } } },
    execute: async () => {
      await tool.run?.();
      return { output: "item text", isError: tool.fails };
    },
  }));
  const sections: Record<string, unknown> = {
    orchestrator, decisionModels: options.judges ?? [entry], marketplace: DEFAULT_SETTINGS.marketplace,
    chat: { autoCompact: false, progressNudgeRounds: 10 }, features: { suggestedRepliesEnabled: false },
  };
  // Reads only: a write to Settings would throw.
  const settingsService = {
    get: (key: string) => structuredClone(key === "llm" ? llm : sections[key]),
    getSecret: (key: string) => secrets.get(key) ?? null,
    getSecrets: (keys: readonly string[]) => readSecretsThrough({ getSecret: (key) => secrets.get(key) ?? null }, keys),
  } as unknown as ConversationLoopDeps["settingsService"];
  const openLoop = async (extra: Partial<ConversationLoopDeps> = {}) => {
    const loop = new ConversationLoop(makeConversationLoopDeps({
      settingsService, toolRegistry, providerFetch: transport.providerFetch, picksModelByTask: true,
      memoryManager: new MemoryManager({ aveDir: dir }), ...options.deps, ...extra,
    }));
    await loop.whenProviderReady();
    return loop;
  };
  const callTool = (id: string): void => {
    script.push([
      { type: "tool_call", id: `call-${script.length}`, name: "read_item", input: { id } },
      { type: "message_complete", stopReason: "tool_use", usage: { inputTokens: 40, outputTokens: 4 } },
    ]);
  };
  return { llm, saved, secrets, models, entry, easy, tool, openLoop, callTool, script, sections };
}

const send = (loop: ConversationLoop, text: string, callbacks?: TurnCallbacks, options: Partial<RunTurnOptions> = {}) =>
  loop.runTurn(text, callbacks, undefined, { ...userKeyboardTurn(), ...options });

describe("a new conversation gets its model by its task", () => {
  it("runs the first message on the easy model, keeps Settings, and stays there after reopening", async () => {
    const { llm, saved, models, openLoop } = host();
    const loop = await openLoop();
    await send(loop, "Rename this file.");
    expect(models).toEqual([EASY]);
    expect(llm).toEqual(saved);
    expect(loop.modelPick?.first).toMatchObject({
      reason: "easy", model: EASY, probability: 0.93, judge: { model: "judge", onThisComputer: true },
      messageId: loop.getHistory().getMessages()[0]?.meta?.messageId,
    });
    expect(recordModelCallUsage).toHaveBeenCalledWith(expect.objectContaining({ functionId: MODEL_CALL_FUNCTION_IDS.orchestrator }));

    const reopened = await openLoop();
    await reopened.loadSession(loop.getSessionId());
    expect(reopened.modelPick).toEqual(loop.modelPick);
    says({ wrong: 0.1, harder: 0.2 });
    await send(reopened, "And the other one.");
    expect(models).toEqual([EASY, EASY]);
  });

  it("tells the judge the message, file names, open project and profile, and nothing else", async () => {
    const { openLoop } = host();
    const loop = await openLoop();
    await send(loop, "Fix [File #1 — path: /Users/someone/secret folder/report.txt] please", undefined, {
      rolePrompt: { id: "p", name: "Writer", systemPromptAdd: "Private instructions" },
    });
    expect(asked).toHaveLength(1);
    expect(JSON.parse(asked[0]?.state ?? "")).toEqual({
      message: "Fix [File: report.txt] please", files: ["report.txt"], projectOpen: false, profile: "Writer",
    });
    expect(asked[0]?.questions).not.toMatch(/someone|secret folder|Private/);
  });

  it("goes back to what was decided when the person gives the choice back, without asking again", async () => {
    const { models, openLoop } = host();
    const loop = await openLoop();
    await send(loop, "Rename this file.");
    await loop.setConversationRoute(undefined);
    await send(loop, "On the hard one.");
    expect(models).toEqual([EASY, HARD]);
    await loop.resumeModelPick();
    expect(loop.modelPick?.pinned).toBeUndefined();
    says({ wrong: 0.1, harder: 0.1 });
    await send(loop, "And back.");
    expect(models).toEqual([EASY, HARD, EASY]);
    expect(asked.filter(({ questions }) => questions.includes("easy"))).toHaveLength(1);
  });

  it("judges the first message after an empty chat's own model was given back", async () => {
    const { models, openLoop } = host();
    const loop = await openLoop();
    await loop.setConversationRoute(undefined);
    await loop.resumeModelPick();
    expect(loop.modelPick).toBeUndefined();
    await send(loop, "Rename this file.");
    expect(models).toEqual([EASY]);
  });

  it("cuts a long first message at 8,000 characters", async () => {
    const { openLoop } = host();
    await send(await openLoop(), "가".repeat(9_000));
    expect(JSON.parse(asked[0]?.state ?? "").message).toHaveLength(8_000);
  });

  it.each([
    ["the judge is not sure", () => says({ easy: 0.79 }), "hard"],
    ["the judge fails", () => { judge = (response) => { response.writeHead(500); response.end(); }; }, "judge-failed"],
  ])("uses the hard model when %s", async (_name, prepare, reason) => {
    const { models, openLoop } = host();
    prepare();
    const loop = await openLoop();
    await send(loop, "Do it.");
    expect(models).toEqual([HARD]);
    expect(loop.conversationRoute).toBeUndefined();
    expect(loop.modelPick?.first).toMatchObject({ reason, model: HARD });
    await send(loop, "More.");
    expect(asked).toHaveLength(1);
  });

  it("waits one second at most for a judge that does not answer", async () => {
    const { models, openLoop } = host();
    judge = () => undefined;
    const loop = await openLoop();
    const startedAt = performance.now();
    await send(loop, "Do it.");
    expect(performance.now() - startedAt).toBeLessThan(2_000);
    expect(models).toEqual([HARD]);
    expect(loop.modelPick?.first?.reason).toBe("judge-failed");
  });

  it("uses the hard model and says so when the easy one has no key or a signed-out plan", async () => {
    const withoutKey = host();
    withoutKey.secrets.delete("llm.apiKey.claude");
    const loop = await withoutKey.openLoop();
    await send(loop, "Do it.");
    expect(withoutKey.models).toEqual([HARD]);
    expect(loop.modelPick?.first).toMatchObject({ reason: "easy-unavailable", model: HARD });

    const signedOut = host({ orchestrator: { easy: PLAN }, deps: { isSubscriptionConnected: async () => false } });
    const planLoop = await signedOut.openLoop();
    await send(planLoop, "Do it.");
    expect(signedOut.models).toEqual([HARD]);
    expect(planLoop.modelPick?.first?.reason).toBe("easy-unavailable");
  });

  it("does not wait longer for a sign-in check that takes its time, on either side", async () => {
    let checked: Promise<boolean> = new Promise(() => undefined);
    const deps = { isSubscriptionConnected: () => checked };
    const plan = host({ orchestrator: { easy: PLAN }, deps });
    const planLoop = await plan.openLoop();
    const startedAt = performance.now();
    await send(planLoop, "Do it.");
    expect(performance.now() - startedAt).toBeLessThan(2_000);
    expect(plan.models).toEqual([HARD]);
    expect(planLoop.modelPick?.first).toMatchObject({ reason: "easy-unavailable", probability: 0.93 });

    const { llm, models, openLoop } = host({ deps });
    const loop = await openLoop();
    await send(loop, "Start.");
    llm.activeChatRuntime = PLAN;
    says({ wrong: 0.1, harder: 0.95 });
    const nextAt = performance.now();
    await send(loop, "Redesign it.");
    expect(performance.now() - nextAt).toBeLessThan(2_000);
    expect(models).toEqual([EASY, EASY]);
    expect(loop.modelPick?.raised).toBeUndefined();
    checked = Promise.resolve(false);
    await send(loop, "Redesign it now.");
    expect(loop.modelPick?.raised?.held).toBe(EASY);
  });

  it("asks while the parts of the turn that need no model run", async () => {
    const { openLoop } = host();
    const loop = await openLoop();
    let answered: (() => void) | undefined;
    judge = (response) => { answered = () => { says({ easy: 0.9 }); judge(response); }; };
    const prepared = vi.spyOn(loop, "prepareMemoryQuery");
    const turn = send(loop, "Do it.");
    await vi.waitFor(() => { expect(answered).toBeDefined(); expect(prepared).toHaveBeenCalled(); });
    answered?.();
    await turn;
    expect(loop.modelPick?.first?.reason).toBe("easy");
  });
});

describe("the orchestrator stays out", () => {
  it.each([
    ["the mode is always the same model", { orchestrator: { mode: "same" as const } }],
    ["no judge is connected", { judges: [] }],
    ["no easy model is chosen", { orchestrator: { easy: undefined } }],
    ["the conversation is not a person's chat", { deps: { picksModelByTask: false } }],
    ["nobody can answer", { deps: { headless: true } }],
  ])("when %s", async (_name, options) => {
    const { models, openLoop } = host(options);
    const loop = await openLoop();
    await send(loop, "Do it.");
    expect(models).toEqual([HARD]);
    expect(asked).toEqual([]);
    expect(loop.modelPick).toBeUndefined();
  });

  it("when the judge may not receive content", async () => {
    const { entry, sections, openLoop } = host();
    sections.decisionModels = [{ ...entry, runsOnThisComputer: false }];
    await send(await openLoop(), "Do it.");
    expect(asked).toEqual([]);
  });

  it("when a scheduled run or an app wrote the message", async () => {
    const { models, openLoop } = host();
    const loop = await openLoop();
    await loop.runTurn("Do it.", undefined, undefined, { inputOrigin: "agent-message" });
    expect(models).toEqual([HARD]);
    expect(asked).toEqual([]);
  });

  it("once the person chose, also while the judge is still asked", async () => {
    const { models, easy, openLoop } = host();
    const loop = await openLoop();
    let answered: (() => void) | undefined;
    judge = (response) => { answered = () => { says({ easy: 0.99 }); judge(response); }; };
    const turn = send(loop, "Do it.");
    await vi.waitFor(() => { expect(answered).toBeDefined(); });
    await loop.setConversationRoute(undefined);
    answered?.();
    await turn;
    expect(models).toEqual([HARD]);
    expect(loop.modelPick).toEqual({ pinned: true });

    await loop.setConversationRoute(easy);
    await send(loop, "That was wrong.");
    expect(models).toEqual([HARD, EASY]);
    expect(asked).toHaveLength(1);
  });

  it("after /model default in a conversation that has not started", async () => {
    const { models, openLoop } = host();
    const loop = await openLoop();
    await send(loop, "/model default");
    await send(loop, "Do it.");
    expect(models).toEqual([HARD]);
    expect(asked).toEqual([]);
  });
});

describe("a conversation on the easy model moves up, once", () => {
  const started = async (options?: Parameters<typeof host>[0]) => {
    const context = host(options);
    const loop = await context.openLoop();
    await send(loop, "Start.");
    context.models.length = 0;
    asked.length = 0;
    says({ wrong: 0.1, harder: 0.1 });
    return { ...context, loop };
  };

  it.each([
    [{ wrong: 0.2, harder: 0.85 }, "harder-message"],
    [{ wrong: 0.9, harder: 0.2 }, "answer-was-wrong"],
  ])("when the next message calls for it (%o)", async (probabilities, reason) => {
    const { loop, models } = await started();
    says(probabilities);
    const onFallback = vi.fn();
    await send(loop, "Now this.", { onFallback });
    expect(models).toEqual([HARD]);
    expect(asked).toHaveLength(1);
    expect(loop.conversationRoute).toBeUndefined();
    expect(loop.modelPick).toMatchObject({ first: { reason: "easy" }, raised: { reason, model: HARD } });
    expect(onFallback.mock.calls).toEqual([[EASY, HARD, reason]]);
    await send(loop, "And this.");
    expect(models).toEqual([HARD, HARD]);
    expect(asked).toHaveLength(1);
  });

  it("not when the judge is unsure or fails, and then a later message still can", async () => {
    const { loop, models } = await started();
    await send(loop, "Thanks.");
    judge = (response) => { response.writeHead(500); response.end(); };
    await send(loop, "Next.");
    expect(models).toEqual([EASY, EASY]);
    expect(loop.modelPick?.raised).toBeUndefined();
    says({ wrong: 0.1, harder: 0.95 });
    await send(loop, "Redesign it.");
    expect(models.at(-1)).toBe(HARD);
  });

  it("from the next turn on after three failed tool calls in a row", async () => {
    const { loop, models, callTool } = await started();
    for (const id of ["a", "b", "c"]) callTool(id);
    const onFallback = vi.fn();
    await send(loop, "Look.", { onFallback });
    expect(models).toEqual([EASY, EASY, EASY, EASY]);
    await vi.waitFor(() => { expect(loop.modelPick?.raised).toMatchObject({ reason: "tools-failed", model: HARD }); });
    expect(onFallback).toHaveBeenCalledWith(EASY, HARD, "tools-failed");
    await send(loop, "Go on.");
    expect(models.at(-1)).toBe(HARD);
  });

  it("after the same input failed again, but not after different failures with a success between", async () => {
    const { loop, models, callTool, tool } = await started();
    let calls = 0;
    tool.run = async () => { tool.fails = ++calls !== 2; };
    for (const id of ["a", "b", "c", "d"]) callTool(id);
    await send(loop, "Look.");
    expect(loop.modelPick?.raised).toBeUndefined();
    for (const id of ["a", "a"]) callTool(id);
    await send(loop, "Look again.");
    await vi.waitFor(() => { expect(loop.modelPick?.raised?.reason).toBe("same-input-failed"); });
    await send(loop, "Go on.");
    expect(models.at(-1)).toBe(HARD);
  });

  it("after the second progress note of one turn", async () => {
    const { loop, callTool, tool, sections } = await started();
    sections.chat = { autoCompact: false, progressNudgeRounds: 1 };
    tool.fails = false;
    callTool("a");
    await send(loop, "Look.");
    expect(loop.modelPick?.raised).toBeUndefined();
    for (const id of ["b", "c"]) callTool(id);
    await send(loop, "Look on.");
    await vi.waitFor(() => { expect(loop.modelPick?.raised?.reason).toBe("long-turn"); });
  });

  it("not when moving up is off", async () => {
    const { loop, models, callTool } = await started({ orchestrator: { raise: false } });
    for (const id of ["a", "a", "a"]) callTool(id);
    await send(loop, "Look.");
    await send(loop, "That was wrong.");
    expect(new Set(models)).toEqual(new Set([EASY]));
    expect(asked).toEqual([]);
  });

  it("stays on the easy model and says so while the hard one cannot be used", async () => {
    const { loop, models, secrets } = await started();
    secrets.delete("llm.apiKey.openai");
    says({ wrong: 0.1, harder: 0.95 });
    await send(loop, "Redesign it.");
    expect(models).toEqual([EASY]);
    expect(loop.modelPick?.raised).toMatchObject({ reason: "harder-message", model: HARD, held: EASY });
    secrets.set("llm.apiKey.openai", "openai-key");
    await send(loop, "Redesign it now.");
    expect(models.at(-1)).toBe(HARD);
    expect(loop.modelPick?.raised?.held).toBeUndefined();
  });

  it("not when the person keeps the easy model before the next turn", async () => {
    const { loop, models, callTool, easy } = await started();
    for (const id of ["a", "b", "c"]) callTool(id);
    await send(loop, "Look.");
    await vi.waitFor(() => { expect(loop.modelPick?.raised).toBeDefined(); });
    await loop.setConversationRoute(easy);
    await send(loop, "Go on.");
    expect(new Set(models)).toEqual(new Set([EASY]));
    expect(loop.modelPick?.pinned).toBe(true);
  });
});
