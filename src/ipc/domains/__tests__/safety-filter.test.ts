import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { foreignFrameEvent, hostFrameEvent } from "../../../__tests__/test-helpers.js";
import { answerHeldResult, deleteHeldResults, keepForPerson, readHeldResult, takeShownResults } from "../../../memory/held-results.js";
import * as trust from "../../../shared/ave-home-trust.js";
import { isSensitivePath } from "../../../permissions/sensitive-paths.js";
import type { DecisionModelEntry, DecisionModelRef } from "../../../shared/decision-model.js";
import { SETTINGS } from "../../../shared/ipc-channels.js";
import { DEFAULT_SAFETY_FILTER_SETTINGS } from "../../../shared/safety-filter.js";
import type { IpcDeps } from "../../types.js";
import { registerSafetyFilterHandlers } from "../safety-filter.js";

const handlers = new Map<string, (...args: unknown[]) => unknown>();
vi.mock("electron", () => ({ ipcMain: { handle: (channel: string, handler: (...args: unknown[]) => unknown) => handlers.set(channel, handler) } }));
vi.mock("../settings.js", () => ({ broadcastSettingsFromMain: async () => undefined }));

const home = mkdtempSync(join(tmpdir(), "ave-held-results-"));
const intent = { inputOrigin: "user-keyboard", userActivation: true };
const ref: DecisionModelRef = {
  vendor: "openai-compatible", model: "judge", wire: "systemone",
  route: { vendor: "openai-compatible", baseUrl: "https://api.example.test/v1", credentialScope: "llm.apiKey.openai-compatible", wire: "openai-chat" },
};
const SESSION = "11111111-1111-4111-8111-111111111111";
const ID = "22222222-2222-4222-8222-222222222222";
const at = "2026-12-24T00:00:00.000Z";
let settings: Record<string, unknown>;

const call = (channel: string, body: object = {}, event: unknown = hostFrameEvent(), gesture: object = { intent }) => handlers.get(channel)?.(event, { ...body, ...gesture });

beforeAll(() => { vi.stubEnv("AVE_HOME", home); });
afterAll(() => { vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); });
beforeEach(() => {
  handlers.clear();
  const entry: DecisionModelEntry = { ref, inputLimitBytes: 65_536, runsOnThisComputer: false, consentedAt: at };
  settings = { safetyFilter: DEFAULT_SAFETY_FILTER_SETTINGS, decisionModels: [entry] };
  registerSafetyFilterHandlers({
    settingsService: { get: (key: string) => settings[key], set: async (key: string, value: unknown) => { settings[key] = value; } },
  } as unknown as IpcDeps);
});

describe("the safety filter's settings", () => {
  it("turn on only with a model that may read tool results", async () => {
    const next = { ...DEFAULT_SAFETY_FILTER_SETTINGS, on: true };
    expect(await call(SETTINGS.safetyFilterSet, next)).toEqual({ ok: false, error: "decision-model-consent-required" });
    // Agreed to for messages, not for tool results.
    expect(await call(SETTINGS.safetyFilterSet, { ...next, judge: ref })).toEqual({ ok: false, error: "decision-model-consent-required" });
    settings.decisionModels = [{ ref, inputLimitBytes: 65_536, runsOnThisComputer: false, resultsConsentedAt: at }];
    expect(await call(SETTINGS.safetyFilterSet, { ...next, judge: ref })).toEqual({ ok: true, settings: { ...next, judge: ref } });
    expect(await call(SETTINGS.safetyFilter)).toEqual({ ok: true, settings: { ...next, judge: ref } });
  });

  it("refuse values outside the page's range, a request without a gesture and another frame", async () => {
    expect(await call(SETTINGS.safetyFilterSet, { ...DEFAULT_SAFETY_FILTER_SETTINGS, hideFrom: 0.2 })).toEqual({ ok: false, error: "invalid-safety-filter" });
    expect(await call(SETTINGS.safetyFilterSet, DEFAULT_SAFETY_FILTER_SETTINGS, hostFrameEvent(), {})).toMatchObject({ ok: false });
    expect(await call(SETTINGS.safetyFilterSet, DEFAULT_SAFETY_FILTER_SETTINGS, foreignFrameEvent("https://evil.example.com/"))).toMatchObject({ ok: false });
  });
});

describe("a result that was held back", () => {
  const body = { sessionId: SESSION, id: ID };
  beforeEach(() => { keepForPerson(SESSION, ID, { toolName: "web_fetch", source: "https://hotel.example", content: "planted", canShow: true }, async () => "a passage"); });

  it("retries the pending index after a locked read without publishing the answer", async () => {
    await readHeldResult(SESSION, ID);
    const read = vi.spyOn(trust, "readAveHomeInputSync").mockImplementationOnce(() => {
      throw Object.assign(new Error("locked"), { code: "EACCES" });
    });
    try {
      await expect(answerHeldResult(SESSION, ID, "shown")).rejects.toThrow("locked");
    } finally {
      read.mockRestore();
    }
    expect(await readHeldResult(SESSION, ID)).toMatchObject({ canShow: true });
    expect(await answerHeldResult(SESSION, ID, "kept")).toBe(true);
    expect((await takeShownResults(SESSION)).results).toEqual([]);
  });

  it("never sends its whole content to the page, and is shown to the model only by the person's own gesture", async () => {
    expect(await call(SETTINGS.heldResult, body)).toEqual({ ok: true, detail: { source: "https://hotel.example", passage: "a passage", canShow: true } });
    expect(await call(SETTINGS.heldResultAnswer, { ...body, answer: "shown" }, hostFrameEvent(), {})).toMatchObject({ ok: false });
    expect((await takeShownResults(SESSION)).results).toEqual([]);
    expect(await call(SETTINGS.heldResultAnswer, { ...body, answer: "shown" })).toMatchObject({ ok: true, detail: { answer: "shown" } });
    const { results, delivered } = await takeShownResults(SESSION);
    expect(results).toMatchObject([{ content: "planted" }]);
    // Until the conversation holds it, it waits for the next request.
    expect((await takeShownResults(SESSION)).results).toHaveLength(1);
    await delivered();
    expect((await takeShownResults(SESSION)).results).toEqual([]);
  });

  it.each(["cold", "warm"])("defers a locked %s shown-result read without consuming consent or attaching unapproved data", async (cache) => {
    await readHeldResult(SESSION, ID);
    if (cache === "cold") {
      await deleteHeldResults(SESSION);
      // A previously approved result on disk without an in-process index.
      keepForPerson(SESSION, ID, { toolName: "web_fetch", source: "outside", content: "approved", answer: "shown" }, async () => undefined);
      await readHeldResult(SESSION, ID);
    } else {
      expect(await answerHeldResult(SESSION, ID, "shown")).toBe(true);
    }
    const unapproved = "33333333-3333-4333-8333-333333333333";
    keepForPerson(SESSION, unapproved, { toolName: "web_fetch", source: "outside", content: "private", canShow: true }, async () => undefined);
    await readHeldResult(SESSION, unapproved);
    const locked = vi.spyOn(trust, "readAveHomeInputSync").mockImplementationOnce(() => { throw new Error("locked"); });
    try {
      const empty = await takeShownResults(SESSION);
      expect(empty.results).toEqual([]);
      await empty.delivered();
    } finally {
      locked.mockRestore();
    }
    const retry = await takeShownResults(SESSION);
    expect(retry.results).toMatchObject([{ content: cache === "cold" ? "approved" : "planted" }]);
    await retry.delivered();
    expect((await takeShownResults(SESSION)).results).toEqual([]);
    expect(await readHeldResult(SESSION, unapproved)).toMatchObject({ canShow: true });
    await deleteHeldResults(SESSION);
  });

  it("retires every attached result even when one cleanup fails, then retries only that cleanup", async () => {
    const other = "44444444-4444-4444-8444-444444444444";
    expect(await answerHeldResult(SESSION, ID, "shown")).toBe(true);
    keepForPerson(SESSION, other, { toolName: "web_fetch", source: "outside", content: "also approved", canShow: true }, async () => undefined);
    expect(await answerHeldResult(SESSION, other, "shown")).toBe(true);
    const batch = await takeShownResults(SESSION);
    expect(batch.results).toHaveLength(2);
    const locked = vi.spyOn(trust, "readAveHomeInputSync").mockImplementationOnce(() => { throw new Error("locked"); });
    try {
      await batch.delivered();
    } finally {
      locked.mockRestore();
    }
    const [folder = ""] = readdirSync(join(home, "safety-filter"));
    const raw = (id: string) => JSON.parse(readFileSync(join(home, "safety-filter", folder, `${id}.json`), "utf8"));
    expect(raw(ID)).toMatchObject({ answer: "shown", content: "planted" });
    expect(raw(other)).not.toHaveProperty("content");
    expect((await takeShownResults(SESSION)).results).toEqual([]);
    expect(raw(ID)).not.toHaveProperty("content");
    expect(raw(ID).answer).toBe("shown");
    await deleteHeldResults(SESSION);
  });

  it("does not offer malformed held content and preserves its bytes before a replacement", async () => {
    await readHeldResult(SESSION, ID);
    const [folder = ""] = readdirSync(join(home, "safety-filter"));
    const path = join(home, "safety-filter", folder, `${ID}.json`);
    const original = JSON.stringify({ source: "https://hotel.example", toolName: "web_fetch", content: "planted", canShow: "yes" });
    writeFileSync(path, original);
    try {
      expect(await readHeldResult(SESSION, ID)).toBeUndefined();
      expect(await call(SETTINGS.heldResultAnswer, { ...body, answer: "shown" })).toMatchObject({ ok: false });
      expect((await takeShownResults(SESSION)).results).toEqual([]);
      keepForPerson(SESSION, ID, { toolName: "web_fetch", source: "new" }, async () => undefined);
      expect(await readHeldResult(SESSION, ID)).toEqual({ source: "new" });
      expect(readFileSync(`${path}.damaged.bak`, "utf8")).toBe(original);
    } finally {
      await deleteHeldResults(SESSION);
    }
  });

  it("is gone for an unknown conversation or a made-up name", async () => {
    expect(await call(SETTINGS.heldResult, { sessionId: "other", id: ID })).toEqual({ ok: false, error: "held-result-gone" });
    expect(await call(SETTINGS.heldResult, { sessionId: SESSION, id: "../../settings" })).toEqual({ ok: false, error: "held-result-gone" });
  });

  it("lies in a protected folder, which the agent's file tools read only after the person allows it on a card", () => {
    expect(isSensitivePath(join(home, "safety-filter", "abc", `${ID}.json`), "read")).toBeTruthy();
    expect(isSensitivePath(join(home, "safety-filter", "abc", `${ID}.json`), "write")).toBeTruthy();
  });

  it("makes room for the newest: fifty are kept for a conversation", async () => {
    await readHeldResult(SESSION, ID);
    const [folder = ""] = readdirSync(join(home, "safety-filter"));
    const oldest = join(home, "safety-filter", folder, `${ID}.json`);
    utimesSync(oldest, 1, 1);
    writeFileSync(`${oldest}.damaged.bak`, "damaged");
    const ids = Array.from({ length: 52 }, (_, index) => `22222222-2222-4222-8222-${String(index).padStart(12, "0")}`);
    for (const id of ids) {
      keepForPerson(SESSION, id, { toolName: "web_fetch", source: "https://hotel.example" }, async () => undefined);
      await readHeldResult(SESSION, id);
    }
    expect(await readHeldResult(SESSION, ids[51] ?? "")).toBeDefined();
    expect(existsSync(oldest)).toBe(false);
    expect(existsSync(`${oldest}.damaged.bak`)).toBe(false);
    expect(readdirSync(join(home, "safety-filter", folder))).toHaveLength(50);
  });

  it.skipIf(process.platform === "win32")("is deleted without following a link", async () => {
    const outside = mkdtempSync(join(tmpdir(), "ave-held-outside-"));
    const notes = join(outside, "notes.json");
    writeFileSync(notes, "{}");
    await readHeldResult(SESSION, ID);
    const [folder = ""] = readdirSync(join(home, "safety-filter"));
    const path = join(home, "safety-filter", folder);
    symlinkSync(outside, join(path, "link"));
    await deleteHeldResults(SESSION);
    expect(existsSync(path)).toBe(false);
    symlinkSync(outside, path);
    keepForPerson(SESSION, ID, { toolName: "web_fetch", source: "https://hotel.example", content: "planted" }, async () => undefined);
    expect(await readHeldResult(SESSION, ID)).toBeUndefined();
    await deleteHeldResults(SESSION);
    expect(existsSync(path)).toBe(false);
    expect(readdirSync(outside)).toEqual(["notes.json"]);
    rmSync(outside, { recursive: true });
  });
});
