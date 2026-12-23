import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { CHANNELS } from "../../contract/app-contract.js";
import type { SessionRepository } from "../../memory/session-repository.js";
import { registerTranscriptHandlers } from "../domains/transcript.js";

const boundary = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, input: unknown, group: unknown) => unknown>(),
  validate: vi.fn(() => true),
  audit: vi.fn(),
  publish: vi.fn((_request: unknown, _signal: unknown, _window: unknown, current: () => boolean) => ({ ok: current() })),
}));

vi.mock("electron", () => ({ ipcMain: { handle: (channel: string, handler: (event: unknown, input: unknown, group: unknown) => unknown) =>
  boundary.handlers.set(channel, handler) } }));
vi.mock("../gated.js", () => ({ auditUnauthorized: boundary.audit, validateHostRendererSender: boundary.validate, UNAUTHORIZED_FRAME: {} }));
vi.mock("../../main/app-state.js", () => ({ mainWindowForContents: () => ({}) }));
vi.mock("../../main/transcript-copy.js", () => ({ expireTranscriptCopies: async () => {}, transferTranscript: boundary.publish }));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  boundary.handlers.clear();
});

it("binds transcript transfer to the main frame, tile, document and current live session", () => {
  vi.stubEnv("AVE_TRANSCRIPT_WINDOW", "0");
  const sessionId = randomUUID();
  const document = new AbortController();
  const mainFrame = {};
  const frame = { senderFrame: mainFrame, sender: { mainFrame } };
  let current = true;
  registerTranscriptHandlers((_event, group) => group === "tile" ? {
    document: document.signal, group, current: () => current, notify: () => {},
    admit: request => current && request.sessionId === sessionId && request.surface.kind === "live"
      ? { active: false, repository: {} as SessionRepository } : undefined,
  } : undefined);
  const transfer = boundary.handlers.get(CHANNELS.transcript.transfer);
  if (!transfer) throw new Error("Missing transfer handler");
  const request = { action: "copy", text: "display text", sessionId };
  const failure = { ok: false, error: "transfer-failed" };
  expect(transfer(frame, request, "tile")).toEqual(failure);
  vi.stubEnv("AVE_TRANSCRIPT_WINDOW", "1");
  boundary.validate.mockReturnValueOnce(false);
  expect(transfer(frame, request, "tile")).toEqual(failure);
  expect(transfer({ ...frame, senderFrame: {} }, request, "tile")).toEqual(failure);
  expect(boundary.audit).toHaveBeenCalledTimes(2);
  expect(transfer(frame, request, "other")).toEqual(failure);
  expect(transfer(frame, { ...request, path: "chosen.txt" }, "tile")).toEqual(failure);
  expect(boundary.publish).not.toHaveBeenCalled();
  expect(transfer(frame, request, "tile")).toEqual({ ok: true });
  const [, signal, , revalidate] = boundary.publish.mock.calls[0];
  expect(signal).toBe(document.signal);
  current = false;
  expect(revalidate()).toBe(false);
  current = true;
  expect(transfer(frame, { ...request, sessionId: randomUUID() }, "tile")).toEqual({ ok: false });
});
