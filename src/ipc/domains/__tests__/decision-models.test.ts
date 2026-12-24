import { beforeEach, describe, expect, it, vi } from "vitest";
import { foreignFrameEvent, hostFrameEvent } from "../../../__tests__/test-helpers.js";
import { DEFAULT_SETTINGS } from "../../../data/settings-defaults.js";
import { MAX_DECISION_MODELS, normalizeDecisionModels, type DecisionModelEntry, type DecisionModelRef } from "../../../shared/decision-model.js";
import { SETTINGS } from "../../../shared/ipc-channels.js";
import { getLlmVendorSettings } from "../../../shared/llm-vendor-defaults.js";
import type { AppSettings } from "../../../data/settings-store.js";
import type { IpcDeps } from "../../types.js";
import { registerDecisionModelHandlers } from "../decision-models.js";

const handlers = new Map<string, (...args: unknown[]) => unknown>();
vi.mock("electron", () => ({ ipcMain: { handle: (channel: string, handler: (...args: unknown[]) => unknown) => handlers.set(channel, handler) } }));

vi.mock("../settings.js", () => ({ broadcastSettingsFromMain: async () => undefined }));

const intent = { inputOrigin: "user-keyboard", userActivation: true };
const baseUrl = "http://localhost:9000/v1";
const ref: DecisionModelRef = {
  vendor: "openai-compatible", model: "judge", wire: "systemone",
  route: { vendor: "openai-compatible", baseUrl, credentialScope: "llm.apiKey.openai-compatible", wire: "openai-chat" },
};
const draft = { ref, inputLimitBytes: 65_536, runsOnThisComputer: false };
const send = vi.fn<typeof fetch>();
let stored: DecisionModelEntry[];
let using: Pick<AppSettings, "orchestrator" | "safetyFilter">;

const call = (channel: string, body: object = {}, event: unknown = hostFrameEvent(), gesture: object = { intent }) => {
  const handler = handlers.get(channel);
  if (!handler) throw new Error("handler missing");
  return handler(event, { ...body, ...gesture });
};

beforeEach(() => {
  handlers.clear();
  stored = [];
  using = { orchestrator: DEFAULT_SETTINGS.orchestrator, safetyFilter: DEFAULT_SETTINGS.safetyFilter };
  send.mockReset();
  send.mockImplementation(async () => Response.json({ answers: { check: { type: "noul", noul: 0.99 } } }));
  const llm = structuredClone(DEFAULT_SETTINGS.llm);
  llm.vendors["openai-compatible"] = { ...getLlmVendorSettings(llm.vendors, "openai-compatible"), baseUrl };
  registerDecisionModelHandlers({
    settingsService: {
      get: (key: string) => key === "llm" ? llm : key === "decisionModels" ? stored : key === "orchestrator" || key === "safetyFilter" ? using[key] : DEFAULT_SETTINGS.marketplace,
      getSecret: async () => null,
      set: async (_key: string, value: DecisionModelEntry[]) => { stored = value; },
    },
    providerFetch: () => send,
    getMainWindow: () => null,
  } as unknown as IpcDeps);
});

describe("decision model settings", () => {
  it("saves a model after it answered and the user agreed", async () => {
    await expect(call(SETTINGS.decisionModelAdd, { ...draft, consent: true })).resolves.toEqual({
      ok: true, latencyMs: expect.any(Number), models: [{ ...draft, consentedAt: expect.any(String) }],
    });
    await expect(call(SETTINGS.decisionModels)).resolves.toEqual({ ok: true, models: stored });
    expect(stored).toHaveLength(1);
  });

  it("asks for consent before anything is sent, also when the address is on this computer", async () => {
    await expect(call(SETTINGS.decisionModelAdd, draft)).resolves.toEqual({ ok: false, error: "decision-model-consent-required" });
    expect(send).not.toHaveBeenCalled();
    expect(stored).toEqual([]);
  });

  it("needs no consent for a model that runs on this computer", async () => {
    await expect(call(SETTINGS.decisionModelAdd, { ...draft, runsOnThisComputer: true })).resolves.toMatchObject({ ok: true });
    expect(stored).toEqual([{ ...draft, runsOnThisComputer: true }]);
  });

  it("does not accept a service elsewhere as this computer", async () => {
    const elsewhere = { ...ref, route: { ...ref.route, baseUrl: "https://service.example/v1" } } as DecisionModelRef;
    await expect(call(SETTINGS.decisionModelAdd, { ...draft, ref: elsewhere, runsOnThisComputer: true })).resolves.toEqual({ ok: false, error: "invalid-decision-model" });
    expect(send).not.toHaveBeenCalled();
    expect(normalizeDecisionModels([{ ...draft, ref: elsewhere, runsOnThisComputer: true }])).toEqual([]);
  });

  it("saves nothing when the test fails and says why", async () => {
    send.mockImplementation(async () => Response.json({ error: "no" }, { status: 401 }));
    await expect(call(SETTINGS.decisionModelAdd, { ...draft, consent: true })).resolves.toEqual({
      ok: false, error: "decision-model-check-failed", reason: "unauthorized", status: 401,
    });
    expect(stored).toEqual([]);
  });

  it("tests a saved model again, and only a saved one", async () => {
    await expect(call(SETTINGS.decisionModelCheck, { ref })).resolves.toEqual({ ok: false, error: "invalid-decision-model" });
    expect(send).not.toHaveBeenCalled();
    stored = [{ ...draft, runsOnThisComputer: true }];
    await expect(call(SETTINGS.decisionModelCheck, { ref })).resolves.toEqual({ ok: true, latencyMs: expect.any(Number) });
  });

  it("asks a slow model a second time, when its loading no longer counts, and says when it stays too slow", async () => {
    stored = [{ ...draft, runsOnThisComputer: true }];
    const answer = send.getMockImplementation();
    const slowly = async (...args: Parameters<typeof fetch>) => { await new Promise((resolve) => setTimeout(resolve, 1_050)); return answer?.(...args) ?? new Response(); };
    send.mockImplementationOnce(slowly);
    const warm = await call(SETTINGS.decisionModelCheck, { ref }) as { latencyMs: number };
    expect(warm).toEqual({ ok: true, latencyMs: expect.any(Number) });
    expect(warm.latencyMs).toBeLessThan(1_000);
    expect(send).toHaveBeenCalledTimes(2);
    send.mockImplementation(slowly);
    await expect(call(SETTINGS.decisionModelCheck, { ref })).resolves.toMatchObject({ ok: true, tooSlow: true });
  });

  it("replaces a model added again and removes it", async () => {
    await call(SETTINGS.decisionModelAdd, { ...draft, consent: true });
    await call(SETTINGS.decisionModelAdd, { ...draft, inputLimitBytes: 32_000, consent: true });
    expect(stored.map((entry) => entry.inputLimitBytes)).toEqual([32_000]);
    await expect(call(SETTINGS.decisionModelRemove, { ref })).resolves.toEqual({ ok: true, models: [] });
    expect(stored).toEqual([]);
  });

  it.each([
    { ...draft, ref: { ...ref, wire: "guess" } },
    { ...draft, ref: { ...ref, route: undefined } },
    { ...draft, inputLimitBytes: 0 },
  ])("refuses an incomplete model", async (body) => {
    await expect(call(SETTINGS.decisionModelAdd, { ...body, consent: true })).resolves.toEqual({ ok: false, error: "invalid-decision-model" });
    expect(send).not.toHaveBeenCalled();
  });

  it.each([SETTINGS.decisionModelAdd, SETTINGS.decisionModelCheck, SETTINGS.decisionModelRemove])("%s needs Ave's own window and the user's gesture", async (channel) => {
    stored = [{ ...draft, runsOnThisComputer: true }];
    expect(await call(channel, { ...draft, consent: true }, foreignFrameEvent("https://untrusted.example/"))).toEqual({ ok: false, error: "unauthorized-frame" });
    expect(await call(channel, { ...draft, consent: true }, hostFrameEvent(), {})).toMatchObject({ ok: false, error: "user-keyboard-required" });
    expect(send).not.toHaveBeenCalled();
    expect(stored).toHaveLength(1);
  });
});

describe("stored decision models", () => {
  it("drops an entry without consent, a broken one and a repeated one", () => {
    const consented = { ...draft, consentedAt: "2026-01-02T03:04:05.000Z" };
    expect(normalizeDecisionModels([draft, { ...draft, consentedAt: "yes" }, { ...consented, ref: { vendor: "openai", model: "x" } }, consented, consented, null]))
      .toEqual([consented]);
    expect(normalizeDecisionModels({})).toEqual([]);
  });

  it("keeps no more than the limit", () => {
    const many = Array.from({ length: MAX_DECISION_MODELS + 2 }, (_, index) => ({ ...draft, runsOnThisComputer: true, ref: { ...ref, model: `judge-${index}` } }));
    expect(normalizeDecisionModels(many)).toHaveLength(MAX_DECISION_MODELS);
  });
});

describe("one model for messages and for tool results", () => {
  it("records each agreement apart and drops only the one that is taken back", async () => {
    await call(SETTINGS.decisionModelAdd, { ...draft, consent: true });
    expect(stored).toMatchObject([{ consentedAt: expect.any(String) }]);
    expect(stored[0]).not.toHaveProperty("resultsConsentedAt");
    expect(await call(SETTINGS.decisionModelAdd, { ...draft, uses: ["tool-results"] })).toEqual({ ok: false, error: "decision-model-consent-required" });
    await call(SETTINGS.decisionModelAdd, { ...draft, uses: ["tool-results"], consent: true });
    expect(stored).toMatchObject([{ consentedAt: expect.any(String), resultsConsentedAt: expect.any(String) }]);

    using = { ...using, safetyFilter: { ...using.safetyFilter, on: true, judge: ref } };
    await call(SETTINGS.decisionModelRemove, { ref, use: "message" });
    expect(stored).toHaveLength(1);
    expect(stored[0]).not.toHaveProperty("consentedAt");
    using = { ...using, safetyFilter: DEFAULT_SETTINGS.safetyFilter };
    await call(SETTINGS.decisionModelRemove, { ref, use: "tool-results" });
    expect(stored).toEqual([]);
  });
});
