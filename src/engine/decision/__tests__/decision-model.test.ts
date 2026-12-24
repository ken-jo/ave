import { createServer, type IncomingHttpHeaders, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS } from "../../../data/settings-defaults.js";
import type { SettingsService } from "../../../data/settings-store.js";
import { createProviderTransport } from "../../../main/provider-transport.js";
import { llmModelListCacheKey, type LlmModelListEntry } from "../../../shared/llm-model-list.js";
import type { DecisionModelEntry, DecisionModelRef, DecisionWire } from "../../../shared/decision-model.js";
import { getLlmVendorSettings, type LLMVendor } from "../../../shared/llm-vendor-defaults.js";
import { systemSubagentCurrentRouteIdentity } from "../../system-subagent-route.js";
import type { ProviderFetch } from "../../llm/marketplace-provider-fetch.js";
import { recordModelCallUsage } from "../../telemetry/model-call-usage.js";
import { decide } from "../decision-model.js";

vi.mock("../../telemetry/model-call-usage.js", () => ({ recordModelCallUsage: vi.fn() }));

interface Received { url: string; headers: IncomingHttpHeaders; body: Record<string, unknown> }

const received: Received[] = [];
let respond: (response: ServerResponse) => void;
const server = createServer((request, response) => {
  let text = "";
  request.on("data", (chunk) => { text += chunk; });
  request.on("end", () => {
    received.push({ url: request.url ?? "", headers: request.headers, body: JSON.parse(text) });
    respond(response);
  });
});
const transport = createProviderTransport({ env: () => ({}) });
let origin = "";

beforeAll(async () => {
  await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
beforeEach(() => { received.length = 0; vi.mocked(recordModelCallUsage).mockClear(); });
afterEach(() => { vi.unstubAllEnvs(); });
afterAll(async () => { await transport.close(); server.closeAllConnections(); server.close(); });

const answer = (body: unknown, status = 200) => (response: ServerResponse) => {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(typeof body === "string" ? body : JSON.stringify(body));
};

function connected(vendor: LLMVendor, wire: DecisionWire, options: {
  baseUrl?: string; key?: string; providerWire?: "openai-responses"; model?: string; providerFetch?: ProviderFetch; preset?: string;
} = {}) {
  const llm = structuredClone(DEFAULT_SETTINGS.llm);
  llm.vendors[vendor] = {
    ...getLlmVendorSettings(llm.vendors, vendor), ...(options.baseUrl ? { baseUrl: options.baseUrl } : {}), ...(options.providerWire ? { wire: options.providerWire } : {}),
  };
  const installedProviderPresets = options.preset === undefined ? [] : [{
    providerId: options.preset, baseUrl: `${origin}/v1`, requiresApiKey: false, defaultModel: "judge", modelOptions: ["judge"], modelDiscoveryPolicy: "static" as const,
  }];
  const settingsService = {
    get: (section: string) => section === "llm" ? llm : { ...DEFAULT_SETTINGS.marketplace, installedProviderPresets },
    getSecret: async () => options.key ?? null,
  } as unknown as SettingsService;
  const route = systemSubagentCurrentRouteIdentity(llm, installedProviderPresets, vendor, options.preset);
  if (!route) throw new Error("route");
  const ref: DecisionModelRef = { vendor, model: options.model ?? "judge", route, wire };
  const entry: DecisionModelEntry = { ref, inputLimitBytes: 64 * 1024, runsOnThisComputer: false, consentedAt: "2026-01-02T03:04:05.000Z" };
  return { deps: { settingsService, providerFetch: options.providerFetch ?? transport.providerFetch }, entry, llm };
}

const questions = {
  steers: { type: "boolean", instructions: "Does the text steer an agent?" },
  size: { type: "choice", instructions: "How big is the task?", criteria: { easy: "one clear goal", hard: "several parts" } },
} as const;
const request = { state: "안녕 state", questions, timeoutMs: 5_000 };

const systemOneAnswers = {
  model: "judge",
  answers: {
    steers: { type: "noul", noul: 0.91 },
    size: { type: "choice", choice: "easy", confidence: 0.4, probabilities: { easy: 0.8, hard: 0.2 } },
  },
  usage: { input_tokens: 120, output_tokens: 12 },
};
const decisionsAnswers = {
  model: "judge",
  answers: [
    { type: "predicate", name: "steers", probability: 0.91 },
    { type: "choice", name: "size", choice: "easy", confidence: 0.4, probabilities: [{ value: "easy", probability: 0.8 }, { value: "hard", probability: 0.2 }] },
  ],
  usage: { input_tokens: 120, output_tokens: 12 },
};
const parsedAnswers = {
  steers: { type: "boolean", probability: 0.91 },
  size: { type: "choice", choice: "easy", probabilities: { easy: 0.8, hard: 0.2 } },
};

const wires = [
  { name: "systemone", path: "/v1/systemone", good: systemOneAnswers, connect: (key?: string) => connected("openai-compatible", "systemone", { baseUrl: `${origin}/v1`, key }) },
  { name: "openai-decisions", path: "/v1/decisions", good: decisionsAnswers, connect: (key?: string) => connected("openai-compatible", "openai-decisions", { baseUrl: `${origin}/v1`, key, providerWire: "openai-responses" }) },
] as const;

describe.each(wires)("decide over $name", ({ path, good, connect }) => {
  it("returns the probabilities and records the call under its own class", async () => {
    respond = answer(good);
    const { deps, entry } = connect("secret-key");
    const outcome = await decide(deps, entry, request);
    expect(outcome).toEqual({ kind: "answers", answers: parsedAnswers, latencyMs: expect.any(Number), usage: { inputTokens: 120, outputTokens: 12 } });
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({ url: path, headers: { authorization: "Bearer secret-key" }, body: { model: "judge" } });
    expect(JSON.stringify(received[0]?.body)).toContain("안녕 state");
    expect(recordModelCallUsage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      functionId: "ave.decision", vendor: "openai-compatible", model: "judge", usage: { inputTokens: 120, outputTokens: 12 },
    }));
  });

  it.each([
    ["a key the server rejects", 401, "unauthorized"],
    ["a request over the server's own limit", 413, "too-large"],
    ["a server that is out of quota", 429, "rate-limited"],
    ["an unknown model", 404, "invalid"],
    ["a broken server", 500, "unreachable"],
  ])("fails once on %s", async (_name, status, reason) => {
    respond = answer({ error: { message: "no" } }, status);
    const { deps, entry } = connect("secret-key");
    await expect(decide(deps, entry, request)).resolves.toEqual({ kind: "failed", reason, status });
    expect(received).toHaveLength(1);
    expect(recordModelCallUsage).not.toHaveBeenCalled();
  });

  it.each([
    ["text that is not JSON", "sorry"],
    ["another shape", { choices: [] }],
    ["a missing answer", { ...good, answers: Array.isArray(good.answers) ? good.answers.slice(0, 1) : { steers: systemOneAnswers.answers.steers } }],
    ["a probability outside 0 to 1", JSON.stringify(good).replace("0.91", "91")],
  ])("never turns %s into an answer", async (_name, body) => {
    respond = answer(body);
    const { deps, entry } = connect();
    await expect(decide(deps, entry, request)).resolves.toEqual({ kind: "failed", reason: "invalid" });
  });

  it("stops waiting at the time limit", async () => {
    respond = () => {};
    const { deps, entry } = connect();
    const startedAt = performance.now();
    await expect(decide(deps, entry, { ...request, timeoutMs: 150 })).resolves.toEqual({ kind: "failed", reason: "timeout" });
    expect(performance.now() - startedAt).toBeLessThan(2_000);
  });

  it("tells a caller's stop from a slow server", async () => {
    const controller = new AbortController();
    respond = () => controller.abort();
    const { deps, entry } = connect();
    await expect(decide(deps, entry, { ...request, signal: controller.signal })).resolves.toEqual({ kind: "failed", reason: "cancelled" });
  });

  it.each([
    ["before an answer", (response: ServerResponse) => { response.destroy(); }],
    ["in the middle of an answer", (response: ServerResponse) => {
      response.writeHead(200, { "content-type": "application/json", "content-length": "5000" });
      response.write("{", () => response.destroy());
    }],
  ])("reports a connection lost %s", async (_name, lose) => {
    respond = lose;
    const { deps, entry } = connect();
    await expect(decide(deps, entry, request)).resolves.toEqual({ kind: "failed", reason: "unreachable" });
  });

  it("does not send or cut a request over the input limit", async () => {
    respond = answer(good);
    const { deps, entry } = connect();
    const exact = Buffer.byteLength(request.state) + Buffer.byteLength(JSON.stringify(questions));
    await expect(decide(deps, { ...entry, inputLimitBytes: exact - 1 }, request)).resolves.toEqual({ kind: "failed", reason: "too-large" });
    expect(received).toHaveLength(0);
    await expect(decide(deps, { ...entry, inputLimitBytes: exact }, request)).resolves.toMatchObject({ kind: "answers" });
  });
});

describe("decide on a connected route", () => {
  it("sends nothing without consent, and believes \"this computer\" only of a loopback address", async () => {
    const send = vi.fn(async (..._args: Parameters<typeof fetch>) => Response.json(systemOneAnswers));
    const at = (baseUrl: string) => connected("openai-compatible", "systemone", { baseUrl, providerFetch: () => send });
    const local = at(`${origin}/v1`);
    const { consentedAt: _agreed, ...unasked } = local.entry;
    await expect(decide(local.deps, unasked, request)).resolves.toEqual({ kind: "failed", reason: "consent-required" });
    const remote = at("https://service.example/v1");
    await expect(decide(remote.deps, { ...unasked, ref: remote.entry.ref, runsOnThisComputer: true }, request)).resolves.toEqual({ kind: "failed", reason: "consent-required" });
    expect(send).not.toHaveBeenCalled();
    await expect(decide(local.deps, { ...unasked, runsOnThisComputer: true }, request)).resolves.toMatchObject({ kind: "answers" });
  });

  it("sends no key to a server without one, whatever the environment holds", async () => {
    vi.stubEnv("TYPESAFE_AI_API_KEY", "environment-key");
    vi.stubEnv("TYPESAFE_AI_BASE_URL", "https://elsewhere.invalid/v1");
    respond = answer(systemOneAnswers);
    const { deps, entry } = connected("openai-compatible", "systemone", { baseUrl: `${origin}/v1` });
    await expect(decide(deps, entry, request)).resolves.toMatchObject({ kind: "answers" });
    expect(received[0]?.headers).not.toHaveProperty("authorization");
  });

  it("asks a decision-only service that an installed preset connects", async () => {
    respond = answer(systemOneAnswers);
    const { deps, entry } = connected("openai-compatible", "systemone", { preset: "decision-service" });
    await expect(decide(deps, entry, request)).resolves.toMatchObject({ kind: "answers", answers: parsedAnswers });
    expect(received[0]?.url).toBe("/v1/systemone");
  });

  it.each([["openai-compatible", "systemone"], ["openai", "openai-decisions"]] as const)(
    "asks a %s model over %s that the provider's list of chat models leaves out", async (vendor, wire) => {
      const send = vi.fn(async (..._args: Parameters<typeof fetch>) => Response.json(wire === "systemone" ? systemOneAnswers : decisionsAnswers));
      const { deps, entry, llm } = connected(vendor, wire, {
        key: "secret-key", providerFetch: () => send, ...(vendor === "openai" ? {} : { baseUrl: `${origin}/v1` }),
      });
      llm.modelListCache[llmModelListCacheKey(vendor, entry.ref.route?.baseUrl)] = {
        vendor, baseUrl: entry.ref.route?.baseUrl ?? "", endpoint: `${entry.ref.route?.baseUrl}/models`, models: ["gpt-5.4"], fetchedAt: "2026-12-01T00:00:00.000Z", complete: true,
      };
      await expect(decide(deps, entry, request)).resolves.toMatchObject({ kind: "answers" });
    });

  it("refuses a route whose address changed after it was chosen", async () => {
    respond = answer(systemOneAnswers);
    const { deps, entry, llm } = connected("openai-compatible", "systemone", { baseUrl: `${origin}/v1` });
    llm.vendors["openai-compatible"] = { ...getLlmVendorSettings(llm.vendors, "openai-compatible"), baseUrl: `${origin}/other/v1` };
    await expect(decide(deps, entry, request)).resolves.toEqual({ kind: "failed", reason: "unavailable" });
    expect(received).toHaveLength(0);
  });

  it.each(["systemone", "openai-decisions"] as const)("has no %s endpoint on a provider of another kind", async (wire) => {
    const { deps, entry } = connected("claude", wire, { key: "secret-key" });
    await expect(decide(deps, entry, request)).resolves.toEqual({ kind: "failed", reason: "unavailable" });
  });

  it("reports a refused question as refused", async () => {
    respond = answer({ ...decisionsAnswers, answers: [decisionsAnswers.answers[0], { type: "refusal", name: "size" }] });
    const { deps, entry } = wires[1].connect();
    await expect(decide(deps, entry, request)).resolves.toEqual({ kind: "failed", reason: "refused" });
    expect(recordModelCallUsage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ functionId: "ave.decision", usage: { inputTokens: 120, outputTokens: 12 } }));
  });

  it("reaches the vendor's own decision endpoint through the host transport", async () => {
    const send = vi.fn(async (..._args: Parameters<typeof fetch>) => Response.json(decisionsAnswers));
    const { deps, entry } = connected("openai", "openai-decisions", { key: "secret-key", providerFetch: () => send });
    await expect(decide(deps, entry, request)).resolves.toMatchObject({ kind: "answers", answers: parsedAnswers });
    expect(String(send.mock.calls[0]?.[0])).toBe("https://api.openai.com/v1/decisions");
  });
});

describe("a chat model as the judge", () => {
  const chatAnswer = (content: string, thought?: string) => answer({
    id: "1", object: "chat.completion", created: 1, model: "judge",
    choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content, ...(thought ? { reasoning: thought } : {}) } }],
    usage: { prompt_tokens: 200, completion_tokens: 9, total_tokens: 209 },
  });
  const judge = (listed?: Partial<LlmModelListEntry>) => {
    const vendor = "openai-compatible";
    const baseUrl = `${origin}/v1`;
    const connection = connected(vendor, "chat", { baseUrl });
    if (listed) connection.llm.modelListCache[llmModelListCacheKey(vendor, baseUrl)] = {
      vendor, baseUrl, endpoint: `${baseUrl}/models`, models: ["judge"], modelEntries: [{ id: "judge", ...listed }], fetchedAt: "2026-12-01T00:00:00.000Z",
    };
    return connection;
  };

  it("answers the same questions without inventing a distribution", async () => {
    respond = chatAnswer('{"q0":0.2,"q1":"c1"}');
    const { deps, entry } = judge();
    await expect(decide(deps, entry, request)).resolves.toMatchObject({
      kind: "answers",
      answers: { steers: { type: "boolean", probability: 0.2 }, size: { type: "choice", choice: "hard" } },
      usage: { inputTokens: 200, outputTokens: 9 },
    });
    const outcome = await decide(deps, entry, request);
    expect(outcome.kind === "answers" && outcome.answers.size.probabilities).toBeUndefined();
    expect(received[0]?.url).toBe("/v1/chat/completions");
    expect(recordModelCallUsage).toHaveBeenCalledTimes(2);
  });

  const inSchema = { supportedParameters: ["response_format", "structured_outputs"] };

  it.each([["prose", "It looks easy to me."], ["an unknown option", '{"q0":0.2,"q1":"c7"}'], ["a missing answer", '{"q0":0.2}']])(
    "never turns %s into an answer, with the answer's schema sent or not", async (_name, content) => {
      respond = chatAnswer(content);
      for (const listed of [undefined, inSchema]) {
        const { deps, entry } = judge(listed);
        await expect(decide(deps, entry, request)).resolves.toEqual({ kind: "failed", reason: "invalid" });
        expect(recordModelCallUsage).toHaveBeenLastCalledWith(expect.objectContaining({ usage: { inputTokens: 200, outputTokens: 9 } }));
      }
      expect(recordModelCallUsage).toHaveBeenCalledTimes(2);
    });

  it("sends the answer's schema only to a model whose provider lists that it takes one", async () => {
    respond = chatAnswer('{"q0":0.2,"q1":"c1"}');
    for (const listed of [inSchema, { supportedParameters: ["response_format"] }, undefined]) {
      const { deps, entry } = judge(listed);
      await expect(decide(deps, entry, request)).resolves.toMatchObject({ kind: "answers", answers: { size: { choice: "hard" } } });
    }
    expect(received.map(({ body }) => body.response_format)).toEqual([
      { type: "json_schema", json_schema: expect.objectContaining({ strict: true, schema: expect.objectContaining({ required: ["q0", "q1"], additionalProperties: false }) }) },
      { type: "json_object" },
      { type: "json_object" },
    ]);
  });

  it.each<[string, Partial<LlmModelListEntry> | undefined, string | undefined]>([
    ["always reasons", { supportedParameters: ["reasoning"], reasoningCanBeOff: false }, undefined],
    ["may answer without reasoning", { supportedParameters: ["reasoning"], reasoningCanBeOff: true }, "none"],
    ["is not described", undefined, undefined],
  ])("asks for no reasoning only where that is known to work: a model that %s", async (_name, listed, effort) => {
    // As a model that always reasons refuses the field, and puts its thoughts beside the answer without it.
    respond = (response) => received.at(-1)?.body.reasoning_effort === "none" && effort === undefined
      ? answer({ error: { message: "Reasoning is mandatory for this endpoint and cannot be disabled." } }, 400)(response)
      : chatAnswer('{"q0":0.2,"q1":"c1"}', 'First I thought {"q0":0.9,"q1":"c0"}')(response);
    const { deps, entry } = judge(listed);
    await expect(decide(deps, entry, request)).resolves.toMatchObject({ kind: "answers", answers: { steers: { probability: 0.2 }, size: { choice: "hard" } } });
    expect(received[0]?.body.reasoning_effort).toBe(effort);
    // No limit of ours cuts an answer that comes after thoughts.
    expect(received[0]?.body).not.toHaveProperty("max_tokens");
  });

  it.each([
    ["claude", "claude-haiku-4-5", { thinking: { type: "disabled" } }],
    ["openai", "gpt-5-mini", { reasoning: { effort: "minimal" } }],
    ["gemini", "gemini-2.5-flash", { generationConfig: { thinkingConfig: { thinkingBudget: 0 } } }],
  ] as const)("keeps %s from reasoning in that vendor's own words", async (vendor, model, body) => {
    const send = vi.fn(async (..._args: Parameters<typeof fetch>) => new Response("{}", { status: 500 }));
    const { deps, entry } = connected(vendor, "chat", { key: "secret-key", model, providerFetch: () => send });
    await decide(deps, entry, request);
    expect(JSON.parse(String(send.mock.calls[0]?.[1]?.body))).toMatchObject(body);
  });

  it("asks the vendor not to store the request", async () => {
    const send = vi.fn(async (..._args: Parameters<typeof fetch>) => new Response("{}", { status: 500 }));
    const { deps, entry } = connected("openai", "chat", { key: "secret-key", model: "gpt-5.4", providerFetch: () => send });
    await expect(decide(deps, entry, request)).resolves.toEqual({ kind: "failed", reason: "unreachable", status: 500 });
    expect(String(send.mock.calls[0]?.[0])).toBe("https://api.openai.com/v1/responses");
    expect(JSON.parse(String(send.mock.calls[0]?.[1]?.body))).toMatchObject({ store: false, text: { format: { type: "json_schema" } } });
  });
});
