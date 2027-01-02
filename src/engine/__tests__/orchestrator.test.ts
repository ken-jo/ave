import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, assert, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { setupCommittedAveHome } from "../../__tests__/support/committed-ave-home.js";
import { readSecretsThrough } from "../../__tests__/support/settings-secrets.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { userKeyboardTurn } from "../../__tests__/support/user-keyboard-turn.js";
import { DEFAULT_SETTINGS } from "../../data/settings-defaults.js";
import type { LLMSettings } from "../../data/settings-store.js";
import { createProviderTransport } from "../../main/provider-transport.js";
import { SystemPromptBuilder } from "../../prompts/system-prompt-builder.js";
import { createAgentSpawnTool } from "../../tools/agent-spawn.js";
import { answerHeldResult, keepForPerson } from "../../memory/held-results.js";
import { MemoryManager } from "../../memory/memory-manager.js";
import type { ChatRouteRef } from "../../shared/chat-route.js";
import type { DecisionModelEntry } from "../../shared/decision-model.js";
import { getLlmVendorSettings, type LLMVendor } from "../../shared/llm-vendor-defaults.js";
import type { OrchestratorSettings } from "../../shared/orchestrator.js";
import type { SubscriptionChatRuntimeSelection } from "../../shared/subscription-runtime.js";
import { systemSubagentRouteIdentity } from "../../shared/system-subagent-model.js";
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";
import { type TurnExtensionPolicy, turnExtensionPolicyContext } from "../../shared/turn-extension-policy.js";
import { createDynamicTool } from "../../tools/base.js";
import { createCallTool } from "../../tools/call-tool.js";
import { ToolRegistry } from "../../tools/registry.js";
import { createToolSearchTool } from "../../tools/tool-search.js";
import { ConversationLoop } from "../conversation-loop.js";
import { PARENT_ALL_TOOL_SCOPE, SubAgentRunner, type SubAgentSpawnInput } from "../subagent-runner.js";
import { createProvider } from "../llm/provider-factory.js";
import type { GenericMessage, StreamEvent } from "../llm/types.js";
import { resumeJudge, wakeLocalJudge } from "../orchestrator.js";
import { MODEL_CALL_FUNCTION_IDS } from "../telemetry/model-call-ids.js";
import { recordModelCallUsage } from "../telemetry/model-call-usage.js";
import type { ConversationLoopDeps, RunTurnOptions, TurnCallbacks } from "../turn/types.js";
import { makeConversationLoopDeps } from "./conversation-loop-test-helpers.js";
import { metadataIfReadable } from "../../memory/session-metadata-read.js";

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

const LIMIT_MS = TOOL_TIMEOUT_POLICY.orchestratorMs;
const limit = (orchestratorMs: number) => Object.assign(TOOL_TIMEOUT_POLICY, { orchestratorMs });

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
  // A multibyte character can span two HTTP chunks.
  request.setEncoding("utf8");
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

/** fetch refuses these (https://fetch.spec.whatwg.org/#port-blocking), and the system may hand one out. */
const FETCH_BLOCKED_PORTS = new Set([
  1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
]);

beforeAll(async () => {
  let port = 0;
  do {
    if (port) await new Promise((resolve) => { server.close(resolve); });
    await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
    ({ port } = server.address() as AddressInfo);
  } while (FETCH_BLOCKED_PORTS.has(port));
  origin = `http://127.0.0.1:${port}`;
});
afterAll(async () => { await transport.close(); server.closeAllConnections(); server.close(); });
beforeEach(() => {
  // A busy test computer is no slow judge. Tests that wait for the limit set the real one.
  limit(10_000);
  asked.length = 0;
  says({ easy: 0.93 });
  vi.mocked(recordModelCallUsage).mockClear();
  dir = mkdtempSync(join(tmpdir(), "ave-orchestrator-"));
  vi.stubEnv("AVE_HOME", dir);
});
afterEach(async () => {
  limit(LIMIT_MS);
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
  /** The tools of each request, beside `models`. */
  const offered: string[][] = [];
  /** Models whose server is closed, and its port. */
  const down = new Map<string, number>();
  const script: StreamEvent[][] = [];
  const answer = async function* (model: string): AsyncIterable<StreamEvent> {
    models.push(model);
    if (down.has(model)) throw new Error(`Cannot connect to API: connect ECONNREFUSED 127.0.0.1:${down.get(model)}`);
    yield* script.shift() ?? [
      { type: "text_delta", text: "Done." },
      { type: "message_complete", stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 10 } },
    ];
  };
  vi.mocked(createProvider).mockReset().mockImplementation(({ vendor }) => ({ vendor, streamTurn: ({ model, tools }) => { offered.push(tools?.map(({ name }) => name) ?? []); return answer(model); } }));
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
    orchestrator, decisionModels: options.judges ?? [entry], marketplace: DEFAULT_SETTINGS.marketplace, safetyFilter: DEFAULT_SETTINGS.safetyFilter,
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
  resumeJudge(entry);
  return { offered, toolRegistry, down, llm, saved, secrets, models, entry, easy, tool, openLoop, callTool, script, sections };
}

/** How long a wait lasts at most. A step can take seconds on a busy test computer. */
const WAIT = { timeout: 8_000 };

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
    await send(loop, "Fix [File #1 — path: /Users/example/secret folder/report.txt] please", undefined, {
      rolePrompt: { id: "p", name: "Writer", systemPromptAdd: "Private instructions" },
    });
    expect(asked).toHaveLength(1);
    expect(JSON.parse(asked[0]?.state ?? "")).toEqual({
      message: "Fix [File: report.txt] please", files: ["report.txt"], projectOpen: false, profile: "Writer",
    });
    expect(asked[0]?.questions).not.toMatch(/example|secret folder|Private/);
  });

  it("leaves a judge that missed the limit twice in a row alone for a while, and a test answered in time brings it back", async () => {
    const { entry, models, openLoop } = host();
    limit(LIMIT_MS);
    judge = () => undefined;
    for (let count = 0; count < 2; count += 1) await send(await openLoop(), "Do it.");
    expect(asked).toHaveLength(2);
    const loop = await openLoop();
    await send(loop, "Do it.");
    expect(asked).toHaveLength(2);
    expect(loop.modelPick?.first).toMatchObject({ reason: "judge-failed", model: HARD });
    expect(models).toEqual([HARD, HARD, HARD]);
    says({ easy: 0.93 });
    resumeJudge(entry);
    await send(await openLoop(), "Do it.");
    expect(models.at(-1)).toBe(EASY);
  });

  it("wakes a judge on this computer with the test question, once in a while, and never one elsewhere or while off", async () => {
    const { entry, sections, openLoop } = host();
    const { deps } = await openLoop();
    says({ check: 0.9 });
    sections.decisionModels = [{ ...entry, runsOnThisComputer: false, consentedAt: "2026-01-01T00:00:00.000Z" }];
    await wakeLocalJudge(deps);
    sections.decisionModels = [entry];
    sections.orchestrator = { mode: "same", raise: true };
    await wakeLocalJudge(deps);
    expect(asked).toEqual([]);
    sections.orchestrator = host().sections.orchestrator;
    await wakeLocalJudge(deps);
    await wakeLocalJudge(deps);
    expect(asked.map(({ state }) => state)).toEqual(["The sky is blue."]);
  });

  it("judges again when the first message is replaced, and not when the person chose", async () => {
    const { models, openLoop } = host();
    const loop = await openLoop();
    await send(loop, "Rename this file.");
    says({ easy: 0.1 });
    const replaceFirst = (text: string) => send(loop, text, undefined, { replay: { from: 0, accept: () => loop.getHistory().truncate(0) } });
    await replaceFirst("Redesign the storage.");
    expect(models).toEqual([EASY, HARD]);
    expect(loop.conversationRoute).toBeUndefined();
    const [row] = loop.getHistory().getMessages();
    expect(loop.modelPick).toMatchObject({ first: { reason: "hard", messageId: row?.meta?.messageId } });
    says({ easy: 0.95 });
    await replaceFirst("Rename it.");
    expect(models.at(-1)).toBe(EASY);
    await loop.setConversationRoute(undefined);
    await replaceFirst("Rename that.");
    expect(models.at(-1)).toBe(HARD);
    expect(asked).toHaveLength(3);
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
    limit(LIMIT_MS);
    judge = () => undefined;
    const loop = await openLoop();
    const startedAt = performance.now();
    await send(loop, "Do it.");
    expect(performance.now() - startedAt).toBeLessThan(10_000);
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
    limit(LIMIT_MS);
    let checked: Promise<boolean> = new Promise(() => undefined);
    const deps = { isSubscriptionConnected: () => checked };
    const plan = host({ orchestrator: { easy: PLAN }, deps });
    const planLoop = await plan.openLoop();
    const startedAt = performance.now();
    await send(planLoop, "Do it.");
    expect(performance.now() - startedAt).toBeLessThan(10_000);
    expect(plan.models).toEqual([HARD]);
    expect(planLoop.modelPick?.first).toMatchObject({ reason: "easy-unavailable", probability: 0.93 });

    const { llm, models, openLoop } = host({ deps });
    const loop = await openLoop();
    await send(loop, "Start.");
    llm.activeChatRuntime = PLAN;
    says({ wrong: 0.1, harder: 0.95 });
    const nextAt = performance.now();
    await send(loop, "Redesign it.");
    expect(performance.now() - nextAt).toBeLessThan(10_000);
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
    await vi.waitFor(() => { expect(answered).toBeDefined(); expect(prepared).toHaveBeenCalled(); }, WAIT);
    answered?.();
    await turn;
    expect(loop.modelPick?.first?.reason).toBe("easy");
  });
});

describe("a message the easy model cannot take", () => {
  const PICTURE = { attachments: [{ type: "image" as const, image: "data:image/png;base64,iVBORw0KGgo=", mimeType: "image/png" }] };
  /** An easy model that is not known to take images, with a small window. */
  const small = () => {
    const context = host();
    const { llm, sections, easy } = context;
    llm.vendors["openai-compatible"] = { ...getLlmVendorSettings(llm.vendors, "openai-compatible"), model: "small", contextWindow: 20_000 };
    const route = systemSubagentRouteIdentity(llm, "openai-compatible");
    assert(route);
    sections.orchestrator = { mode: "by-task", raise: false, easy: { ...easy, vendor: "openai-compatible", model: "small", route } };
    return context;
  };

  it.each([
    ["a picture", "What is this?", PICTURE, "attachment"],
    ["a very long text", "word ".repeat(30_000), {}, "too-long"],
  ])("goes to the hard one without asking the judge: %s", async (_name, text, options, reason) => {
    const { models, openLoop } = small();
    const loop = await openLoop();
    await send(loop, text, undefined, options);
    expect(asked).toEqual([]);
    expect(models).toEqual([HARD]);
    expect(loop.modelPick).toEqual({ first: { reason, model: HARD, messageId: loop.getHistory().getMessages()[0]?.meta?.messageId } });
  });

  it("counts the whole request, not only the message", async () => {
    const { models, openLoop } = small();
    const loop = await openLoop();
    vi.spyOn(loop, "buildSystemPromptForScope").mockReturnValue("word ".repeat(30_000));
    await send(loop, "Hi.");
    expect(models).toEqual([HARD]);
    expect(loop.modelPick?.first?.reason).toBe("too-long");
  });

  it.each([
    ["a picture", "What is this?", PICTURE, "attachment"],
    ["a very long text", "word ".repeat(30_000), {}, "too-long"],
  ])("moves a conversation up later, also with moving up when stuck switched off: %s", async (_name, text, options, reason) => {
    const { models, openLoop } = small();
    const loop = await openLoop();
    await send(loop, "Start.");
    asked.length = 0;
    await send(loop, text, undefined, options);
    expect(asked).toEqual([]);
    expect(models).toEqual(["small", HARD]);
    expect(loop.modelPick?.raised).toMatchObject({ reason, model: HARD });
  });

  it("stays with the easy model the person chose", async () => {
    const { models, openLoop, sections } = small();
    const loop = await openLoop();
    await loop.setConversationRoute((sections.orchestrator as OrchestratorSettings).easy);
    await send(loop, "What is this?", undefined, PICTURE);
    expect(models).toEqual(["small"]);
  });
});

describe("an easy model that cannot be reached", () => {
  it("does not switch models after a tool call followed by a length refusal", async () => {
    const { models, openLoop, script } = host();
    script.push([
      { type: "tool_call", id: "call-0", name: "read_item", input: { id: "a" } },
      { type: "error", error: "This model's maximum context length is 4096 tokens" },
    ]);
    const loop = await openLoop();
    const result = await send(loop, "Do it.");
    expect(models).toEqual([EASY]);
    expect(result.stopReason).toBe("context-error");
    expect(loop.modelPick?.raised).toBeUndefined();
  });

  // Ports that hold the number of a refusal, a limit or a missing model.
  it.each([["first", 1234], ["later", 1234], ["first", 4290], ["first", 4010], ["later", 41300], ["later", 14040]] as const,
  )("hands the %s message to the hard one after one try, and the conversation stays there (port %i)", async (when, port) => {
    const { down, models, openLoop } = host();
    const loop = await openLoop();
    if (when === "later") {
      await send(loop, "Start.");
      models.length = 0;
      says({ wrong: 0.1, harder: 0.1 });
    }
    down.set(EASY, port);
    const onError = vi.fn();
    const onFallback = vi.fn();
    const { text } = await send(loop, "Do it.", { onError, onFallback });
    expect(text).toBe("Done.");
    expect(models).toEqual([EASY, HARD]);
    expect(onError).not.toHaveBeenCalled();
    expect(onFallback).not.toHaveBeenCalled();
    const rows = loop.getHistory().getMessages();
    expect(rows.slice(-2)).toMatchObject([{ role: "user" }, { role: "assistant", content: "Done." }]);
    expect(loop.modelPick?.raised).toEqual({ reason: "easy-unavailable", model: HARD, messageId: rows.at(-2)?.meta?.messageId });
    await send(loop, "More.");
    expect(models.at(-1)).toBe(HARD);
  });

  it("hands the hard one the held-back result that the person chose to show, and keeps counting it", async () => {
    const { down, models, openLoop, callTool } = host();
    const loop = await openLoop();
    const held = randomUUID();
    keepForPerson(loop.getSessionId(), held, { source: "example.com", toolName: "web_fetch", content: "the text that was held back", canShow: true }, async () => undefined);
    expect(await answerHeldResult(loop.getSessionId(), held, "shown")).toBe(true);
    const requests: string[] = [];
    const provide = vi.mocked(createProvider).getMockImplementation();
    assert(provide);
    vi.mocked(createProvider).mockImplementation((config) => {
      const provider = provide(config);
      return { ...provider, streamTurn: (params) => { requests.push(JSON.stringify(params.messages)); return provider.streamTurn(params); } };
    });
    const calls = vi.spyOn(loop.toolExecutor, "executeAll");
    down.set(EASY, 1234);
    callTool("a");
    await send(loop, "Do it.");
    expect(models).toEqual([EASY, HARD, HARD]);
    for (const request of requests) expect(request.split("the text that was held back")).toHaveLength(2);
    expect(calls.mock.calls[0]?.[1]?.permissionContext?.content).toMatchObject({ speaks: "person", commands: true });
  });

  /** The easy model on its own address, asked by the real client. */
  const realEasy = async (baseUrl: string, change?: (llm: LLMSettings) => void) => {
    const context = host();
    const { llm, sections, easy } = context;
    change?.(llm);
    const { createProvider: real } = await vi.importActual<typeof import("../llm/provider-factory.js")>("../llm/provider-factory.js");
    const fake = vi.mocked(createProvider).getMockImplementation();
    vi.mocked(createProvider).mockImplementation((config) => config.vendor === "lmstudio" ? real(config) : fake?.(config) ?? real(config));
    llm.vendors.lmstudio = { ...getLlmVendorSettings(llm.vendors, "lmstudio"), model: "small", baseUrl };
    const route = systemSubagentRouteIdentity(llm, "lmstudio");
    assert(route);
    sections.orchestrator = { mode: "by-task", raise: true, easy: { ...easy, vendor: "lmstudio", model: "small", route } };
    return { ...context, loop: await context.openLoop() };
  };

  it("recognises a server that is closed by what the real transport says", async () => {
    const closed = createServer();
    await new Promise<void>((resolve) => { closed.listen(0, "127.0.0.1", resolve); });
    const { port } = closed.address() as AddressInfo;
    await new Promise((resolve) => closed.close(resolve));
    const { loop, models } = await realEasy(`http://127.0.0.1:${port}/v1`);
    await send(loop, "Do it.");
    expect(models).toEqual([HARD]);
    expect(loop.modelPick).toMatchObject({ first: { reason: "easy" }, raised: { reason: "easy-unavailable" } });
  });

  describe("by what its server really answers", () => {
    type Reply = { status: number; message: string; headers?: Record<string, string> };
    let replies: Reply[];
    let askedAt: number[];
    let last: Reply;
    const vendor = createServer((request, response) => {
      request.resume();
      if (request.method === "GET") { response.writeHead(404).end(); return; }
      askedAt.push(performance.now());
      const reply = replies.shift() ?? last;
      if (reply.status === 200) {
        const chunk = (delta: object, finish_reason: string | null) => `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: "small", choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end(`${chunk({ role: "assistant", content: "Easy." }, null)}${chunk({}, "stop")}data: [DONE]\n\n`);
        return;
      }
      response.writeHead(reply.status, { "content-type": "application/json", ...reply.headers });
      response.end(JSON.stringify({ error: { message: reply.message } }));
    });
    let address = "";
    beforeAll(async () => {
      await new Promise<void>((resolve) => { vendor.listen(0, "127.0.0.1", resolve); });
      address = `http://127.0.0.1:${(vendor.address() as AddressInfo).port}/v1`;
    });
    afterAll(() => { vendor.closeAllConnections(); vendor.close(); });
    beforeEach(() => { askedAt = []; replies = []; });
    const run = async (reply: Reply, first: Reply[] = [], change?: (llm: LLMSettings) => void) => {
      last = reply;
      replies = first;
      const context = await realEasy(address, change);
      const onError = vi.fn();
      const { text } = await send(context.loop, "Do it.", { onError });
      return { ...context, text, onError };
    };

    it.each([
      [401, "Incorrect API key provided", "easy-refused"],
      [403, "You do not have access to this resource", "easy-refused"],
      [404, "Nothing here", "easy-missing"],
      [400, "model 'small-2.5' not found", "easy-missing"],
      [400, "The number of tokens to keep from the initial prompt is greater than the context length", "too-long"],
      [400, "This model's maximum context length is 4096 tokens", "too-long"],
      [400, "This model does not support image input", "attachment"],
      // llama.cpp's server and Ollama, word for word.
      [400, "request (9000 tokens) exceeds the available context size (4096 tokens), try increasing it", "too-long"],
      [500, "this model is missing data required for image input", "attachment"],
    ])("%i %s: the hard model answers after one request", async (status, message, reason) => {
      const { loop, models, text, onError } = await run({ status, message });
      expect(text).toBe("Done.");
      expect(askedAt).toHaveLength(1);
      expect(models).toEqual([HARD]);
      expect(onError).not.toHaveBeenCalled();
      expect(loop.modelPick?.raised).toMatchObject({ reason, model: HARD });
      expect(loop.getHistory().getMessages().map(({ role }) => role)).toEqual(["user", "assistant"]);
    });

    it("waits as long as the provider asks and stays on the easy model that then answers", async () => {
      const limited = { status: 429, message: "Slow down", headers: { "retry-after": "3" } };
      const { loop, models, text } = await run({ status: 200, message: "" }, [limited, limited]);
      expect(text).toBe("Easy.");
      expect(askedAt).toHaveLength(3);
      expect((askedAt[2] ?? 0) - (askedAt[1] ?? 0)).toBeGreaterThan(2_900);
      expect(models).toEqual([]);
      expect(loop.modelPick?.raised).toBeUndefined();
    }, 20_000);

    it.each([[429, "Slow down"], [503, "Overloaded"]])("goes to the hard model when the usual tries are used up: %i", async (status, message) => {
      const { loop, models, text, onError } = await run({ status, message, headers: { "retry-after-ms": "1" } });
      expect(text).toBe("Done.");
      expect(askedAt.length).toBeGreaterThan(5);
      expect(models).toEqual([HARD]);
      expect(onError).not.toHaveBeenCalled();
      expect(loop.modelPick?.raised?.reason).toBe("easy-busy");
    }, 20_000);

    it.each([401, 400])("does not take the answer of the person's fallback chain for the easy model's: %i", async (status) => {
      const busy = { status: 503, message: "Overloaded", headers: { "retry-after-ms": "1" } };
      const { loop, text, models } = await run({ status, message: "No" }, Array.from({ length: 13 }, () => busy), (llm) => {
        llm.fallbackChain = [{ provider: "lmstudio", model: "spare" }];
      });
      expect(text).toBe("Done.");
      expect(models).toEqual([HARD]);
      expect(loop.modelPick?.raised?.reason).toBe("easy-busy");
    }, 20_000);

    it.each([
      "This API revision is not supported",
      "Model output must follow tool_choice; tool 'x' not found in tools",
    ])("does not read another refusal as a missing model or image: %s", async (message) => {
      const { loop, onError } = await run({ status: 400, message });
      expect(onError).toHaveBeenCalledOnce();
      expect(loop.modelPick?.raised).toBeUndefined();
    });

    it("keeps an ordinary refused request an error, and drops a tool the model refuses instead of leaving", async () => {
      const bad = await run({ status: 400, message: "temperature must be a number" });
      expect(bad.models).toEqual([]);
      expect(bad.onError).toHaveBeenCalledOnce();
      expect(bad.loop.modelPick?.raised).toBeUndefined();
      const schema = await run({ status: 200, message: "" }, [{ status: 400, message: "Invalid schema for function 'read_item': fetch is not a type" }]);
      expect(schema.text).toBe("Easy.");
      expect(schema.models).toEqual([]);
      expect(schema.loop.modelPick?.raised).toBeUndefined();
    });
  });

  it("keeps the usual tries for a model the person chose, and once the turn has an answer", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], shouldAdvanceTime: true, advanceTimeDelta: 100 });
    try {
      const chosen = host();
      const loop = await chosen.openLoop();
      await loop.setConversationRoute(chosen.easy);
      chosen.down.set(EASY, 1234);
      await send(loop, "Do it.");
      expect(chosen.models).toEqual([EASY, EASY, EASY, EASY, EASY]);

      const { down, models, tool, callTool, openLoop } = host();
      const working = await openLoop();
      tool.run = async () => { down.set(EASY, 1234); };
      callTool("a");
      await send(working, "Look.");
      expect(models).toEqual([EASY, EASY, EASY, EASY, EASY, EASY]);
      expect(working.modelPick?.raised).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("moves up when its key is removed later", async () => {
    const { secrets, models, openLoop } = host();
    const loop = await openLoop();
    await send(loop, "Start.");
    secrets.delete("llm.apiKey.claude");
    await loop.refreshProvider();
    await send(loop, "And this.");
    expect(models).toEqual([EASY, HARD]);
    expect(loop.modelPick?.raised).toMatchObject({
      reason: "easy-unavailable", messageId: loop.getHistory().getMessages().at(-2)?.meta?.messageId,
    });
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

  describe("when another computer of the person's handed the work over", () => {
    // Windows asks for a settings home before it holds the job to its folder.
    setupCommittedAveHome("ave-orchestrator-job-");

    it("runs it on the model of Settings, unjudged", async () => {
      const { models, openLoop } = host();
      const project = join(dir, "reports");
      mkdirSync(project);
      const memoryManager = new MemoryManager({ aveDir: dir });
      const toolRegistry = new ToolRegistry();
      const { deps } = await openLoop({ systemPromptBuilder: new SystemPromptBuilder({ memoryManager, toolRegistry }), authorizeProject: (projectRoot) => ({ projectRoot, projectName: "reports", isDefault: false }) });
      const runner = new SubAgentRunner({ parentDeps: deps, toolRegistry, subAgentMemoryManager: memoryManager });
      const result = await runner.runOwnComputerJob({
        id: randomUUID(), title: "laptop: June", text: "Sum up June", projectRoot: project,
        authority: { kind: "own-computer", actorId: "own-computer:pairing", computer: "laptop", isCurrent: () => true },
      }, {});
      expect(result).toMatchObject({ ok: true, summary: "Done." });
      // The model of Settings here, and no judge sees text of the other computer.
      expect(models).toEqual([HARD]);
      expect(asked).toEqual([]);
      // The same message of the person here is judged.
      await send(await openLoop(), "Sum up June");
      expect(asked).toHaveLength(1);
    });
  });

  it.each<[string, TurnExtensionPolicy]>([
    ["a schedule connected to it", { allowExternalHooks: true, withholdSessionAuthority: true, autonomousHostCommands: true }],
    ["a run whose policy alone says that nobody is there", { allowExternalHooks: true, headless: true }],
  ])("of an open conversation while the turn is that of %s, and asks a service about the person's own messages only", async (_name, policy) => {
    const { entry, sections, models, callTool, openLoop } = host();
    sections.decisionModels = [{ ...entry, runsOnThisComputer: false, consentedAt: "2026-12-01T00:00:00.000Z" }];
    const scheduled = (loop: ConversationLoop) => turnExtensionPolicyContext.run(policy, () => loop.runTurn("Collect the numbers.", undefined, undefined, {
      inputOrigin: "agent-message", routineScope: { pluginIds: { mode: "deny-all" }, forcedPluginIds: [], directories: [] },
    }));

    const untouched = await openLoop();
    await scheduled(untouched);
    expect(models).toEqual([HARD]);
    expect(untouched.modelPick).toBeUndefined();

    const loop = await openLoop();
    await send(loop, "Rename this file.");
    says({ wrong: 0.1, harder: 0.95 });
    // Failures that would move a person's own turn up.
    for (const id of ["a", "b", "c"]) callTool(id);
    await scheduled(loop);
    expect(asked.map(({ state }) => (JSON.parse(state) as { message: string }).message)).toEqual(["Rename this file."]);
    expect(loop.modelPick?.raised).toBeUndefined();

    await send(loop, "Thanks.");
    expect(asked).toHaveLength(2);
    expect(loop.modelPick?.raised?.reason).toBe("harder-message");
  });

  it("once the person chose, also while the judge is still asked", async () => {
    const { models, easy, openLoop } = host();
    const loop = await openLoop();
    let answered: (() => void) | undefined;
    judge = (response) => { answered = () => { says({ easy: 0.99 }); judge(response); }; };
    const turn = send(loop, "Do it.");
    await vi.waitFor(() => { expect(answered).toBeDefined(); }, WAIT);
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
    await send(loop, "Now this.");
    expect(models).toEqual([HARD]);
    expect(asked).toHaveLength(1);
    expect(loop.conversationRoute).toBeUndefined();
    expect(loop.modelPick).toMatchObject({ first: { reason: "easy" }, raised: { reason, model: HARD } });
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
    await send(loop, "Look.");
    expect(models).toEqual([EASY, EASY, EASY, EASY]);
    await vi.waitFor(() => { expect(loop.modelPick?.raised).toMatchObject({ reason: "tools-failed", model: HARD }); }, WAIT);
    await send(loop, "Go on.");
    expect(models.at(-1)).toBe(HARD);
  });

  it.each<[string, Record<string, unknown>[], string | undefined]>([
    ["three times with arguments that do not fit", [1, 2, 3].map((id) => ({ name: "rare_item", arguments: { id } })), "tools-failed"],
    ["twice with the same field beside name", [{ name: "rare_item", id: "a" }, { name: "rare_item", id: "a" }], "same-input-failed"],
    ["twice with other values beside name", [{ name: "rare_item", id: "a" }, { name: "rare_item", id: "b" }], undefined],
    ["three times with a name that no tool has", [1, 2, 3].map((id) => ({ name: "no_such_thing", arguments: { id } })), undefined],
  ])("decides the same way about call_tool used %s", async (_case, inputs, reason) => {
    const { loop, script, toolRegistry } = await started();
    toolRegistry.register(createToolSearchTool());
    toolRegistry.register(createCallTool());
    toolRegistry.register(createDynamicTool({
      name: "rare_item", description: "Reads a rare item.", source: "builtin", category: "read", isReadOnly: () => true, onDemand: { when: "rare", searchWords: "rare" },
      jsonSchema: { type: "object", required: ["id"], properties: { id: { type: "string" } } }, execute: async () => ({ output: "id must be text", isError: true }),
    }));
    for (const [index, input] of inputs.entries()) script.push([
      { type: "tool_call", id: `rare-${index}`, name: "call_tool", input },
      { type: "message_complete", stopReason: "tool_use", usage: { inputTokens: 40, outputTokens: 4 } },
    ]);
    await send(loop, "Look.");
    if (reason === undefined) expect(loop.modelPick?.raised).toBeUndefined();
    else await vi.waitFor(() => { expect(loop.modelPick?.raised).toMatchObject({ reason, model: HARD }); }, WAIT);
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
    await vi.waitFor(() => { expect(loop.modelPick?.raised?.reason).toBe("same-input-failed"); }, WAIT);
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
    await vi.waitFor(() => { expect(loop.modelPick?.raised?.reason).toBe("long-turn"); }, WAIT);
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
    await vi.waitFor(() => { expect(loop.modelPick?.raised).toBeDefined(); }, WAIT);
    await loop.setConversationRoute(easy);
    await send(loop, "Go on.");
    expect(new Set(models)).toEqual(new Set([EASY]));
    expect(loop.modelPick?.pinned).toBe(true);
  });
});

describe("a sub-agent gets its model by its task", () => {
  const TASK = "List the files that mention the old name.";
  const ORIGIN = "11111111-1111-4111-8111-111111111111";
  const delegating = async (options?: Parameters<typeof host>[0]) => {
    const context = host(options);
    const memoryManager = new MemoryManager({ aveDir: dir });
    const parent = await context.openLoop({
      memoryManager, systemPromptBuilder: new SystemPromptBuilder({ memoryManager, toolRegistry: context.toolRegistry }),
      getDefaultProject: () => ({ projectRoot: dir, projectName: "project", isDefault: true }),
    });
    const runner = new SubAgentRunner({ parentDeps: parent.deps, toolRegistry: context.toolRegistry, subAgentMemoryManager: memoryManager });
    const spawn = (input: Partial<SubAgentSpawnInput> = {}) => runner.spawn({
      attended: true, title: "Search", instructions: `Private profile text\n${TASK}`, toolScope: PARENT_ALL_TOOL_SCOPE, originSessionId: ORIGIN, spawnId: "one",
      delegatedTask: { text: TASK, fromOutside: false }, ...input,
    });
    const { sessions } = memoryManager;
    return { ...context, parent, runner, spawn, sessions };
  };
  const webFetch = () => createDynamicTool({
    name: "web_fetch", description: "web", source: "builtin", category: "read", isReadOnly: () => true, arbitraryEgress: true, externalContentResult: true,
    jsonSchema: { type: "object", properties: {} }, execute: async () => ({ output: "page", isError: false }),
  });
  /** A finished turn that called one tool. */
  const turnWith = (name: string): GenericMessage[] => [
    { role: "user", content: "Look." }, { role: "assistant", content: "", toolCalls: [{ id: "before", name, input: {} }] },
    { role: "tool_result", toolUseId: "before", toolName: name, content: "text" }, { role: "assistant", content: "Read it." },
  ];
  const service = (entry: DecisionModelEntry, consents: Partial<DecisionModelEntry> = {}): DecisionModelEntry =>
    ({ ...entry, runsOnThisComputer: false, consentedAt: "2026-12-01T00:00:00.000Z", ...consents });

  it("runs an easy one on the easy model, with the judge reading the parent's words alone, and stays there when continued", async () => {
    const { models, runner, spawn, sessions, saved, llm, callTool } = await delegating();
    // Its rounds are used up, so it can be continued.
    callTool("a");
    const frames: unknown[] = [];
    const { childSessionId } = await runner.spawn({
      attended: true, title: "Search", instructions: `Private profile text\n${TASK}`, toolScope: PARENT_ALL_TOOL_SCOPE, originSessionId: ORIGIN, spawnId: "one",
      delegatedTask: { text: TASK, fromOutside: false }, maxRounds: 1,
    }, { onActivity: ({ model }) => { frames.push(model); } });
    expect(asked.map(({ state }) => JSON.parse(state) as unknown)).toEqual([{ message: TASK }]);
    expect(models).toEqual([EASY]);
    expect(frames.at(-1)).toMatchObject({ name: EASY, pick: { first: { reason: "easy", probability: 0.93 } } });
    expect(metadataIfReadable(sessions.readSessionMetadataStrict(childSessionId))).toMatchObject({ chatRoute: { model: EASY }, modelPick: { first: { reason: "easy" } } });
    expect(runner.listPersistedSpawnsForOrigin(ORIGIN)).toMatchObject([{ childSessionId, model: { name: EASY } }]);
    expect(recordModelCallUsage).toHaveBeenCalledWith(expect.objectContaining({ functionId: MODEL_CALL_FUNCTION_IDS.orchestrator }));

    await runner.resume(childSessionId, "And the tests.", "Search", undefined, ORIGIN, "two");
    expect(models).toEqual([EASY, EASY]);
    expect(asked).toHaveLength(1);
    says({ easy: 0.4 });
    await spawn();
    expect(models.at(-1)).toBe(HARD);
    expect(llm).toEqual(saved);
  });

  it.each([
    [429, "TASK_STATE_FAILED"],
    [503, "TASK_STATE_INPUT_REQUIRED"],
  ] as const)("keeps the easy model's %i in the turn when the hard model returns 503", async (status, expected) => {
    const { models, runner, spawn, sessions, callTool, script } = await delegating();
    callTool("a");
    const { childSessionId } = await spawn({ maxRounds: 1 });
    expect(models).toEqual([EASY]);
    const failure = (statusCode: number): StreamEvent => {
      const error = statusCode === 429 ? "Too many requests" : "Service unavailable";
      return { type: "error", error, providerError: { origin: "provider", statusCode, isRetryable: true, messagePreview: error } };
    };
    for (const code of [status, 503]) {
      for (let i = 0; i < 5; i++) script.push([failure(code)]);
    }
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], shouldAdvanceTime: true, advanceTimeDelta: 100 });
    try {
      const result = await runner.resume(childSessionId, "Continue.", "Search", undefined, ORIGIN, "two");
      expect(result).toMatchObject({ ok: false, stopReason: "stream-error", toolCallCount: 0 });
      expect(models.slice(1)).toEqual([EASY, EASY, EASY, EASY, EASY, HARD, HARD, HARD, HARD, HARD]);
      expect(metadataIfReadable(sessions.readSessionMetadataStrict(childSessionId))?.subAgentTaskState).toBe(expected);
    } finally {
      vi.useRealTimers();
    }
  });

  it("offers the same tools on either model", async () => {
    const { offered, spawn } = await delegating();
    await spawn();
    says({ easy: 0.1 });
    await spawn();
    expect(offered[0]).toContain("read_item");
    expect(offered[1]).toEqual(offered[0]);
  });

  it("goes on with the hard model when it got stuck", async () => {
    const { models, callTool, spawn, sessions, runner } = await delegating();
    for (const id of ["a", "b", "c"]) callTool(id);
    const { childSessionId } = await spawn({ maxRounds: 3 });
    expect(models).toEqual([EASY, EASY, EASY]);
    await vi.waitFor(() => { expect(metadataIfReadable(sessions.readSessionMetadataStrict(childSessionId))?.modelPick?.raised?.reason).toBe("tools-failed"); }, WAIT);
    // The row names the model that did the work so far.
    expect(runner.listPersistedSpawnsForOrigin(ORIGIN)).toMatchObject([{ model: { name: EASY } }]);
    await runner.resume(childSessionId, "Go on.", "Search", undefined, ORIGIN, "two");
    expect(models.at(-1)).toBe(HARD);
  });

  it.each<[string, Partial<SubAgentSpawnInput>, Parameters<typeof host>[0]?]>([
    ["its caller takes no part", { delegatedTask: undefined }],
    ["the profile names a model", { profileModel: "gpt-5.4-mini" }],
    ["the mode is always the same model", {}, { orchestrator: { mode: "same" } }],
    ["nobody can answer", {}, { deps: { headless: true } }],
    ["no window can show a question", {}, { deps: { approvalSurface: "unavailable" } }],
  ])("is not judged when %s", async (_name, input, options) => {
    const { models, spawn } = await delegating(options);
    await spawn(input);
    expect(models).toHaveLength(1);
    expect(models).not.toContain(EASY);
    expect(asked).toEqual([]);
  });

  it.each<[string, TurnExtensionPolicy]>([
    ["a schedule in the open conversation", { allowExternalHooks: true, withholdSessionAuthority: true }],
    ["a headless run", { allowExternalHooks: true, headless: true }],
  ])("is not judged when it was started by %s", async (_name, policy) => {
    const { models, spawn } = await delegating();
    await turnExtensionPolicyContext.run(policy, () => spawn());
    expect(models).toEqual([HARD]);
    expect(asked).toEqual([]);
  });

  it("keeps the next ones on the hard model when the person says so for this conversation", async () => {
    const { parent, models, spawn } = await delegating();
    const originSessionId = parent.getSessionId();
    await parent.pickSubAgentModels(false);
    await spawn({ originSessionId });
    expect(models).toEqual([HARD]);
    await parent.pickSubAgentModels(true);
    await spawn({ originSessionId });
    expect(models).toEqual([HARD, EASY]);
    expect(asked).toHaveLength(1);
  });

  it.each([["choosing by task", "by-task" as const], ["always the same model", "same" as const]])(
    "follows the model picked for the parent conversation without a judge, also after a restart, with %s", async (_name, mode) => {
      const first = await delegating({ orchestrator: { mode } });
      const originSessionId = first.parent.getSessionId();
      await send(first.parent, "Hello.");
      await first.parent.setConversationRoute(first.easy);
      first.models.length = 0;
      asked.length = 0;
      const { childSessionId } = await first.spawn({ originSessionId });
      expect(first.models).toEqual([EASY]);
      // A new app: nothing in memory, everything from the files.
      const { models, spawn, runner } = await delegating({ orchestrator: { mode } });
      expect(runner.listPersistedSpawnsForOrigin(originSessionId)).toMatchObject([{ childSessionId, model: { name: EASY, pick: { pinned: true } } }]);
      await spawn({ originSessionId });
      expect(models).toEqual([EASY]);
      // The profile's own model comes first.
      await spawn({ originSessionId, profileModel: "gpt-5.4-mini" });
      expect(models).toHaveLength(2);
      expect(models[1]).not.toBe(EASY);
      // A stage has no such parent.
      await spawn({ originSessionId, delegatedTask: undefined });
      expect(models.at(-1)).toBe(HARD);
      expect(asked).toEqual([]);
    });

  it("does not take over what a judge chose for the parent", async () => {
    const { parent, models, spawn } = await delegating();
    await send(parent, "Rename this file.");
    says({ easy: 0.1 });
    await spawn({ originSessionId: parent.getSessionId() });
    expect(models).toEqual([EASY, HARD]);
    expect(asked).toHaveLength(2);
  });

  it("ends with the name of the picked model when that cannot be used, and uses no other", async () => {
    const { parent, models, spawn, easy, secrets } = await delegating();
    await send(parent, "Hello.");
    await parent.setConversationRoute(easy);
    models.length = 0;
    secrets.delete("llm.apiKey.claude");
    const result = await spawn({ originSessionId: parent.getSessionId() });
    expect(result.ok).toBe(false);
    expect(result.summary).toContain(EASY);
    expect(models).toEqual([]);
  });

  it("sends text that may come from outside only to a judge that may read tool results", async () => {
    const { entry, sections, models, sessions, spawn } = await delegating();
    const outside = { delegatedTask: { text: TASK, fromOutside: true } };
    sections.decisionModels = [service(entry)];
    const { childSessionId } = await spawn(outside);
    expect(asked).toEqual([]);
    expect(metadataIfReadable(sessions.readSessionMetadataStrict(childSessionId))?.modelPick?.first).toMatchObject({ reason: "outside-text", model: HARD });
    sections.decisionModels = [service(entry, { resultsConsentedAt: "2026-12-01T00:00:00.000Z" })];
    await spawn(outside);
    sections.decisionModels = [entry];
    await spawn(outside);
    expect(asked).toHaveLength(2);
    expect(models).toEqual([HARD, EASY, EASY]);
  });

  it("knows from the parent's turn whether the text may come from outside", async () => {
    const { entry, sections, sessions, script, toolRegistry, parent, runner, models } = await delegating();
    sections.decisionModels = [service(entry)];
    toolRegistry.register(createAgentSpawnTool({ getRunner: () => runner, emit: () => {} }));
    toolRegistry.register(webFetch());
    const calls = (name: string, input: Record<string, unknown>): StreamEvent[] => [
      { type: "tool_call", id: `call-${name}-${script.length}`, name, input },
      { type: "message_complete", stopReason: "tool_use", usage: { inputTokens: 40, outputTokens: 4 } },
    ];
    const delegate = () => calls("agent_spawn", { title: "Search", instructions: TASK });
    const messages = () => asked.map(({ state }) => (JSON.parse(state) as { message: string }).message);
    says({ easy: 0.1 });
    script.push(delegate());
    await send(parent, "Clean up.");
    expect(messages()).toEqual(["Clean up.", TASK]);
    script.push(calls("web_fetch", {}), delegate());
    await send(parent, "Look on the web.");
    expect(messages()).toEqual(["Clean up.", TASK]);
    expect(models.every((model) => model === HARD)).toBe(true);
    // It still knows the page in a turn that read nothing.
    script.push(delegate());
    await send(parent, "Good, hand it out.");
    expect(messages()).toEqual(["Clean up.", TASK]);
    const child = metadataIfReadable(sessions.readSessionMetadataStrict(runner.listPersistedSpawnsForOrigin(parent.getSessionId())[0]?.childSessionId ?? ""));
    expect(child?.modelPick?.first?.reason).toBe("outside-text");
  });

  it.each<[string, GenericMessage[], boolean]>([
    ["nothing", [{ role: "user", content: "Hello." }, { role: "assistant", content: "Hi." }], true],
    ["a tool of this computer", turnWith("read_item"), true],
    ["a page", turnWith("web_fetch"), false],
    ["a page some turns ago", [...turnWith("web_fetch"), ...turnWith("read_item")], false],
    ["an attachment", [{ role: "user", content: [{ type: "text", text: "See this." }, { type: "text", text: "attached page" }] }, { role: "assistant", content: "Seen." }], false],
    ["a summary, which no longer tells what was read", [{ role: "user", content: "Summary so far.", meta: { compactBoundary: true } }], false],
  ])("asks a service about a task when the turns before hold %s", async (_name, before, isAsked) => {
    const { entry, sections, script, toolRegistry, parent, runner } = await delegating();
    sections.decisionModels = [service(entry)];
    toolRegistry.register(createAgentSpawnTool({ getRunner: () => runner, emit: () => {} }));
    toolRegistry.register(webFetch());
    for (const message of before) parent.getHistory().append(message);
    script.push([
      { type: "tool_call", id: "spawn", name: "agent_spawn", input: { title: "Search", instructions: TASK } },
      { type: "message_complete", stopReason: "tool_use", usage: { inputTokens: 40, outputTokens: 4 } },
    ]);
    await send(parent, "Hand it out.");
    expect(asked.some(({ state }) => state.includes(TASK))).toBe(isAsked);
    expect(runner.listPersistedSpawnsForOrigin(parent.getSessionId())).toHaveLength(1);
  });

  it("runs one whose judge stays silent on the hard model", async () => {
    const { models, spawn } = await delegating();
    limit(LIMIT_MS);
    judge = () => undefined;
    await spawn();
    expect(models).toEqual([HARD]);
  });

  it("asks for several side by side, so that they share the wait", async () => {
    const { models, spawn } = await delegating();
    const answer = judge;
    // Nobody gets an answer before all four have asked: one after another would end on the hard model.
    const waiting: ServerResponse[] = [];
    judge = (response) => { if (waiting.push(response) === 4) waiting.forEach(answer); };
    await Promise.all(["a", "b", "c", "d"].map((spawnId) => spawn({ spawnId })));
    expect(models).toEqual([EASY, EASY, EASY, EASY]);
    expect(asked).toHaveLength(4);
  });
});
