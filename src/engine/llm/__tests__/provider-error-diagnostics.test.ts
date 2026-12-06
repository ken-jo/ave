import { describe, expect, it } from "vitest";

import { extractProviderErrorDiagnostics } from "../provider-error-diagnostics.js";

describe("provider error diagnostics", () => {
  it("extracts OpenAI TPM rate-limit numbers without retaining org ids", () => {
    const diagnostics = extractProviderErrorDiagnostics({
      type: "error",
      sequence_number: 2,
      error: {
        type: "tokens",
        code: "rate_limit_exceeded",
        message:
          "Rate limit reached for gpt-5.4-mini in organization org-IiSU6QTnhaSXVSkRxDCFuf3u on tokens per min (TPM): Limit 200000, Used 165785, Requested 47118. Please try again in 3.87s.",
      },
    });

    expect(diagnostics.origin).toBe("provider");
    expect(diagnostics.providerType).toBe("tokens");
    expect(diagnostics.providerCode).toBe("rate_limit_exceeded");
    expect(diagnostics.messagePreview).toContain("org-***");
    expect(diagnostics.messagePreview).not.toContain("org-IiSU6QTnhaSXVSkRxDCFuf3u");
    expect(diagnostics.rateLimit).toEqual({
      kind: "tokens-per-minute",
      limit: 200000,
      used: 165785,
      requested: 47118,
      retryAfterSeconds: 3.87,
    });
  });

  it("extracts APICallError-style response body fields and strips URL query", () => {
    const diagnostics = extractProviderErrorDiagnostics({
      message:
        "Rate limit reached on tokens per minute (TPM): Limit 200000, Used 158645, Requested 47118.",
      statusCode: 429,
      isRetryable: false,
      url: "https://aif.example.openai.azure.com/openai/v1/responses?api-version=v1",
      responseHeaders: { "retry-after": "2" },
      responseBody: JSON.stringify({
        error: {
          type: "tokens",
          code: "rate_limit_exceeded",
          message:
            "Rate limit reached on tokens per minute (TPM): Limit 200000, Used 158645, Requested 47118.",
        },
      }),
    });

    expect(diagnostics).toMatchObject({
      origin: "provider",
      providerType: "tokens",
      providerCode: "rate_limit_exceeded",
      statusCode: 429,
      isRetryable: false,
      urlHost: "aif.example.openai.azure.com",
      urlPath: "/openai/v1/responses",
      rateLimit: {
        kind: "tokens-per-minute",
        limit: 200000,
        used: 158645,
        requested: 47118,
        retryAfterSeconds: 2,
      },
    });
  });

  it("does not classify a nested array 'error' as a provider-origin error", () => {
    // Arrays are not provider-error records and cannot establish provider origin.
    const diagnostics = extractProviderErrorDiagnostics({ error: ["rate limited"] });
    expect(diagnostics.origin).toBe("unknown");
    expect(diagnostics.providerType).toBeUndefined();
    expect(diagnostics.providerCode).toBeUndefined();
  });

  function shownReason(raw: string): string {
    const diagnostics = extractProviderErrorDiagnostics({
      statusCode: 429,
      responseBody: JSON.stringify({ error: { message: "Provider returned error", metadata: { raw } } }),
    });
    expect(diagnostics.providerReason?.statusCode).toBe(429);
    return diagnostics.providerReason?.message ?? "";
  }

  it.each([
    ["a short sk- key", "Upstream 429: key sk-or-v1-abc rejected for monkey=ok task-sk-free", "sk-or-v1-abc", ["Upstream 429: key", "monkey=ok task-sk-free"]],
    ["an Authorization header", "monkey=ok first; Authorization: Bearer tok.123", "tok.123", ["monkey=ok first;"]],
    ["an api_key assignment", "task-sk-free then api_key=k1", "k1", ["task-sk-free then api_key="]],
    ["a JSON api_key field", 'bad body {"api_key":"jsonSecret1"}', "jsonSecret1", ["bad body"]],
    ["an api_key colon form", "rejected api_key: colonSecret2", "colonSecret2", ["rejected api_key:"]],
    ["an x-api-key header", "rejected x-api-key: headerSecret3", "headerSecret3", ["rejected x-api-key:"]],
    ["an auth_token assignment", "expired auth_token=authSecret4", "authSecret4", ["expired auth_token="]],
    ["a refresh_token assignment", "expired refresh_token=refreshSecret5", "refreshSecret5", ["expired refresh_token="]],
    ["a short AIza key", "API key AIzaShort6 is invalid", "AIzaShort6", ["API key", "is invalid"]],
  ])("redacts %s from the provider reason it shows", (_label, raw, secret, kept) => {
    const shown = shownReason(raw);
    expect(shown).not.toContain(secret);
    for (const text of kept) expect(shown).toContain(text);
  });

  it.each([
    "Missing bearer token in request",
    "Hot partition key=tenant-7 throttled",
  ])("keeps provider prose %j intact", (raw) => {
    expect(shownReason(raw)).toBe(raw);
  });
});
