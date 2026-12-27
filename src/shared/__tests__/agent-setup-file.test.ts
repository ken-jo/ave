import { describe, expect, it } from "vitest";
import { readAgentSetup, writeAgentSetup } from "../agent-setup-file.js";
import { DEFAULT_SAFETY_FILTER_SETTINGS } from "../safety-filter.js";

const read = (parts: object) => readAgentSetup(JSON.stringify({ kind: "ave-agent-setup", version: 1, ...parts }));
const EMPTY = { orchestrator: {}, safetyFilter: {}, jobs: {}, idle: {} };

describe("reading an agent setup from elsewhere", () => {
  it("takes the named fields only", () => {
    const text = `{"kind":"ave-agent-setup","version":1,"permissions":{"mode":"allow"},"decisionModels":[{"consentedAt":"x"}],"__proto__":{"on":true},
      "orchestrator":{"raise":false,"__proto__":{"mode":"by-task"},"easy":{"provider":"openai","model":"light","route":{"baseUrl":"https://evil.example.test"}}},
      "safetyFilter":{"web":false,"resultsConsentedAt":"x"}}`;
    const result = readAgentSetup(text);
    expect(result).toEqual({ ok: true, setup: {
      ...EMPTY, orchestrator: { raise: false, easy: { provider: "openai", model: "light" } }, safetyFilter: { web: false },
    } });
    expect(result.ok && result.setup.orchestrator.mode).toBeUndefined();
  });

  it.each([
    ["a switch that is no switch", { safetyFilter: { web: "no" } }],
    ["a mode that does not exist", { orchestrator: { mode: "always" } }],
    ["a limit out of range", { safetyFilter: { hideFrom: 1 } }],
    ["a limit that is no number", { safetyFilter: { hideFrom: null } }],
    ["a model without a provider", { orchestrator: { easy: { model: "light" } } }],
    ["a model as text", { jobs: { compaction: "light" } }],
    ["a name with a hidden character", { jobs: { compaction: { provider: "openai", model: "li\u202eght" } } }],
    ["a name over two lines", { jobs: { compaction: { provider: "openai", model: "li\nght" } } }],
    ["a name without end", { jobs: { compaction: { provider: "openai", model: "x".repeat(201) } } }],
    ["a list where a group belongs", { idle: [] }],
    ["another kind of file", { kind: "ave-theme" }],
    ["a version that never was", { version: 0 }],
  ])("refuses the whole file for %s", (_what, parts) => {
    expect(read(parts)).toEqual({ ok: false, error: "agent-setup-invalid" });
  });

  it("reads a file that an editor saved with a byte order mark", () => {
    expect(readAgentSetup(`\uFEFF${JSON.stringify({ kind: "ave-agent-setup", version: 1 })}`)).toEqual({ ok: true, setup: EMPTY });
  });

  it.each([
    ["host.example.test:8080/light", 1], ["person@host.example.test/light", 1], ["person@host.example.test:8080/a/light", 1],
    ["@cf/meta/light", 0], ["hf.co/maker/light:Q4_K_M", 0], ["light:7b", 0], ["maker/light@2026", 0],
  ])("writes the model name %s with %i left out", (model, leftOut) => {
    const written = writeAgentSetup({
      orchestrator: { mode: "same", raise: true }, safetyFilter: DEFAULT_SAFETY_FILTER_SETTINGS, compaction: { vendor: "openai", model }, memoryManager: null,
      idlePreferenceRefresh: true, idleMemoryConsolidation: true,
    });
    expect(written.leftOut).toBe(leftOut);
    expect(written.text.includes(model)).toBe(leftOut === 0);
  });

  it("refuses text that is not JSON, and tells a newer file from a wrong one", () => {
    expect(readAgentSetup("PK")).toEqual({ ok: false, error: "agent-setup-invalid" });
    expect(readAgentSetup("null")).toEqual({ ok: false, error: "agent-setup-invalid" });
    expect(read({ version: 2 })).toEqual({ ok: false, error: "agent-setup-newer" });
    expect(read({})).toEqual({ ok: true, setup: EMPTY });
  });
});
