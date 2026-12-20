import { afterEach, describe, expect, it, vi } from "vitest";
import { VercelUnifiedProvider } from "../adapter.js";
import { noRetirementEvidence } from "../../model-wire-gate.js";
import type { StructuredOutputRequest } from "../../types.js";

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
      await expect(provider.generateStructured({ ...request(model, "catalogModel" in fixture ? fixture.catalogModel : undefined), prompt })).rejects.toThrow();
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
