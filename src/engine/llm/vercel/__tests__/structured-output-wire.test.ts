import { afterEach, describe, expect, it, vi } from "vitest";
import { VercelUnifiedProvider } from "../adapter.js";
import { noRetirementEvidence } from "../../model-wire-gate.js";
import type { StructuredOutputRequest } from "../../types.js";
import { TransientStructuredOutputError } from "../../structured-output-error.js";

const SCHEMA: StructuredOutputRequest["schema"] = {
  type: "object",
  properties: { suggestions: { type: "array", items: { type: "string" } } },
  required: ["suggestions"],
  additionalProperties: false,
};

function request(model: string, catalogModel?: string): StructuredOutputRequest {
  return {
    model,
    catalogModel,
    systemPrompt: "Suggest follow-ups",
    prompt: "Example conversation",
    schema: SCHEMA,
    outputTokenLimit: 1024,
    abortSignal: new AbortController().signal,
    onUsage: vi.fn(),
    functionId: "ave.suggested-replies",
  };
}

afterEach(() => vi.unstubAllEnvs());

describe("native structured output wire", () => {
  it.each([
    {
      vendor: "openai", model: "gpt-4.1", suffix: "/chat/completions",
      expected: { response_format: { type: "json_schema", json_schema: { name: "suggested_replies", strict: true, schema: SCHEMA } } },
    },
    {
      vendor: "openai", model: "gpt-4.1", suffix: "/responses", openaiWire: "responses",
      expected: { store: false, text: { format: { type: "json_schema", name: "suggested_replies", strict: true, schema: SCHEMA } } },
    },
    {
      vendor: "claude", model: "claude-haiku-4-5", suffix: "/messages",
      expected: { output_config: { format: { type: "json_schema", schema: SCHEMA } } },
    },
    {
      vendor: "gemini", model: "gemini-2.5-flash", suffix: ":generateContent",
      expected: { generationConfig: { responseMimeType: "application/json", responseJsonSchema: SCHEMA } },
    },
    {
      vendor: "vertex-ai", model: "gemini-2.5-flash", suffix: ":generateContent",
      expected: { generationConfig: { responseMimeType: "application/json", responseJsonSchema: SCHEMA } },
    },
    {
      vendor: "azure-foundry", model: "deployment-alias", catalogModel: "azure/gpt-5.4-mini",
      baseUrl: "https://fixture.openai.azure.com/openai/v1", suffix: "/responses",
      expected: { store: false, text: { format: { type: "json_schema", name: "suggested_replies", strict: true, schema: SCHEMA } } },
    },
  ] as const)("uses a stable native schema on $vendor $suffix", async (fixture) => {
    const { vendor, model, suffix, expected } = fixture;
    if (vendor === "vertex-ai") vi.stubEnv("GOOGLE_VERTEX_API_KEY", "fixture-key");
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ error: { message: "wire fixture" } }, { status: 503 }));
    const provider = new VercelUnifiedProvider(vendor, "fixture-key", "baseUrl" in fixture ? fixture.baseUrl : undefined, fetch, {
      ...("openaiWire" in fixture ? { openaiWire: fixture.openaiWire } : {}),
      vertexProject: "fixture-project",
      getRetiredModelId: noRetirementEvidence,
    });
    for (const prompt of ["First turn", "Next turn"]) {
      // The fixture answers 503, which the adapter reports as transient so the caller may retry.
      await expect(provider.generateStructured({ ...request(model, "catalogModel" in fixture ? fixture.catalogModel : undefined), prompt }))
        .rejects.toBeInstanceOf(TransientStructuredOutputError);
    }
    expect(fetch).toHaveBeenCalledTimes(2);
    for (const [url, init] of fetch.mock.calls) {
      expect(new URL(String(url)).pathname.endsWith(suffix)).toBe(true);
      const body = JSON.parse(String(init?.body));
      expect(body).toMatchObject(expected);
      expect(body.tools).toBeUndefined();
      expect(body.tool_choice).toBeUndefined();
      expect(body.stream).not.toBe(true);
    }
  });

  it.each([
    // Reasoning that cannot be turned off is held to the requested level (the nearest accepted one at or below it).
    { vendor: "claude", model: "claude-opus-5-5", suffix: "/messages", effortField: ["output_config", "effort"], sent: "low" },
    { vendor: "claude", model: "claude-fable-5-1", suffix: "/messages", effortField: ["output_config", "effort"], sent: "low" },
    // The catalog states no off switch for this entry, so it is held to the level as well.
    { vendor: "claude", model: "claude-opus-4-8", suffix: "/messages", effortField: ["output_config", "effort"], sent: "low" },
    { vendor: "openai", model: "gpt-6.1-sol", suffix: "/responses", openaiWire: "responses", effortField: ["reasoning", "effort"], sent: "low" },
    { vendor: "openai", model: "gpt-5-pro", suffix: "/responses", openaiWire: "responses", effortField: ["reasoning", "effort"], sent: "high" },
    // An OpenAI model that accepts `none` is told so: omitting the field leaves its documented default (medium).
    { vendor: "openai", model: "gpt-5.4", suffix: "/responses", openaiWire: "responses", effortField: ["reasoning", "effort"], sent: "none" },
    { vendor: "openai", model: "gpt-6-sol", suffix: "/responses", openaiWire: "responses", effortField: ["reasoning", "effort"], sent: "none" },
    // A Claude model with an off switch or a numeric budget gets no thinking setting, so it does not think.
    { vendor: "claude", model: "claude-sonnet-5", suffix: "/messages", effortField: ["output_config", "effort"], sent: undefined },
    { vendor: "claude", model: "claude-haiku-4-5", suffix: "/messages", effortField: ["output_config", "effort"], sent: undefined },
  ] as const)("sends reasoning effort $sent for $vendor $model", async (fixture) => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ error: { message: "wire fixture" } }, { status: 503 }));
    const provider = new VercelUnifiedProvider(fixture.vendor, "fixture-key", undefined, fetch, {
      ...("openaiWire" in fixture ? { openaiWire: fixture.openaiWire } : {}),
      getRetiredModelId: noRetirementEvidence,
    });
    await expect(provider.generateStructured({ ...request(fixture.model), reasoningEffort: "low" })).rejects.toThrow();
    const [url, init] = fetch.mock.calls[0] ?? [];
    expect(new URL(String(url)).pathname.endsWith(fixture.suffix)).toBe(true);
    const body = JSON.parse(String(init?.body));
    const [outer, inner] = fixture.effortField;
    expect(body[outer]?.[inner]).toBe(fixture.sent);
    if (fixture.vendor === "claude") {
      expect(body.thinking).toBeUndefined();
      expect(body.output_config.format).toMatchObject({ type: "json_schema" });
    } else {
      expect(body.store).toBe(false);
    }
  });

  it("sends no reasoning setting when the caller asks for none", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ error: { message: "wire fixture" } }, { status: 503 }));
    const provider = new VercelUnifiedProvider("claude", "fixture-key", undefined, fetch, { getRetiredModelId: noRetirementEvidence });
    await expect(provider.generateStructured(request("claude-opus-5-5"))).rejects.toThrow();
    const body = JSON.parse(String(fetch.mock.calls[0]?.[1]?.body));
    expect(body.output_config.effort).toBeUndefined();
    expect(body.thinking).toBeUndefined();
  });

  it.each([
    { vendor: "openai", model: "unknown-model", baseUrl: undefined },
    { vendor: "openai", model: "gpt-4.1", baseUrl: "https://custom.example.test/v1" },
    { vendor: "openai-compatible", model: "gpt-4.1", baseUrl: "https://custom.example.test/v1" },
  ] as const)("skips unverified schema capability for $vendor $model $baseUrl", async ({ vendor, model, baseUrl }) => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const provider = new VercelUnifiedProvider(vendor, "fixture-key", baseUrl, fetch, { getRetiredModelId: noRetirementEvidence });
    await expect(provider.generateStructured(request(model))).resolves.toBeUndefined();
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    { content: '{"suggestions":["Keep looking"]}', output: { suggestions: ["Keep looking"] } },
    { content: "not JSON", output: undefined },
  ])("reports billed usage when response content is $content", async ({ content, output }) => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({
      id: "completion-fixture", object: "chat.completion", created: 1, model: "gpt-4.1",
      choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
      usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
    }));
    const provider = new VercelUnifiedProvider("openai", "fixture-key", undefined, fetch, { getRetiredModelId: noRetirementEvidence });
    const params = request("gpt-4.1");
    await expect(provider.generateStructured(params)).resolves.toEqual(output);
    expect(params.onUsage).toHaveBeenCalledWith(expect.objectContaining({ inputTokens: 20, outputTokens: 10 }));
    expect(fetch).toHaveBeenCalledOnce();
  });
});
