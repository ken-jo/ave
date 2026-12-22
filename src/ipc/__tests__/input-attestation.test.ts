import type { WebContents } from "electron";
import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import { testSurface } from "../../__tests__/support/approval-surface.js";
import { USER_GESTURE_LIFETIME_MS } from "../../shared/chat-origin.js";
import { mintUserKeyboardIntent, receiveUserKeyboardIntent, spendUserKeyboardIntent } from "../../shared/keyboard-intent.js";
import { securitySettingsGestures } from "../security-settings-gesture.js";

const KEYBOARD = { inputOrigin: "user-keyboard", userActivation: true };

function keyboardSend() {
  const surface = testSurface({ isDestroyed: () => false });
  const mint = () => mintUserKeyboardIntent(KEYBOARD, "one", "question", surface);
  const receive = (value: unknown, session = "one", input = "question") => receiveUserKeyboardIntent(value, session, input, surface);
  return { mint, receive };
}

it("admits one cloned keyboard record and spends the core proof once", () => {
  const { mint, receive } = keyboardSend();
  const record = mint();
  const intent = receive(structuredClone(record));
  expect(spendUserKeyboardIntent(intent)).toBe(true);
  expect(spendUserKeyboardIntent(intent)).toBe(false);
  expect(() => receive(record)).toThrow(expect.objectContaining({ code: "keyboard-intent-unavailable" }));
  expect(() => receive(record, "two")).toThrow(expect.objectContaining({ code: "keyboard-intent-unavailable" }));
});

it("rejects missing, renderer-shaped, unissued and misbound keyboard records", () => {
  const { mint, receive } = keyboardSend();
  for (const record of [undefined, KEYBOARD, { ...mint(), intentId: "unissued" }, { ...mint(), origin: "queue-auto" },
    { ...mint(), textDigest: "changed" }]) {
    expect(() => receive(record)).toThrow(expect.objectContaining({ name: "InputAttestationError" }));
  }
  expect(() => receive(mint(), "two")).toThrow(expect.objectContaining({ code: "keyboard-intent-mismatch" }));
  expect(() => receive(mint(), "one", "other")).toThrow(expect.objectContaining({ code: "keyboard-intent-mismatch" }));
});

it("refuses non-records even with the fields of a pending send", () => {
  const { mint, receive } = keyboardSend();
  const lookalike = Object.assign(() => {}, mint());
  expect(() => receive(lookalike)).toThrow(expect.objectContaining({ name: "InputAttestationError" }));
});

it("expires an undelivered keyboard record after synchronous forwarding", async () => {
  const { mint, receive } = keyboardSend();
  const record = mint();
  await Promise.resolve();
  expect(() => receive(record)).toThrow(expect.objectContaining({ code: "keyboard-intent-unavailable" }));
});

const OPERATION = { channel: "decide", payload: ["run", 1] };
function nativeGesture() {
  const surface = Object.assign(new EventEmitter(), { isDestroyed: () => false }) as unknown as WebContents;
  const ref = testSurface(surface);
  securitySettingsGestures.observe(surface);
  surface.emit("before-input-event", {}, { type: "keyDown" });
  const proof = securitySettingsGestures.consume(surface, OPERATION);
  if (!proof) throw new Error("Missing native input");
  const decision = { surface, proof };
  const record = securitySettingsGestures.attest(decision, OPERATION);
  if (!record) throw new Error("Missing attestation");
  return { surface, decision, record, ref };
}

it("redeems native input in main once and admits a single cloned answer for its surface", () => {
  const { ref, decision, record } = nativeGesture();
  expect(securitySettingsGestures.attest(decision, OPERATION)).toBeUndefined();
  expect(securitySettingsGestures.redeemSurface(structuredClone(record), OPERATION)).toBe(ref);
  expect(securitySettingsGestures.redeemSurface(record, OPERATION)).toMatchObject({ code: "native-input-unavailable" });
  expect(securitySettingsGestures.redeemSurface(record, { ...OPERATION, payload: ["other", 1] })).toBeInstanceOf(Error);
});

it("refuses missing, forged, superseded and misbound native answers", () => {
  const { surface, record } = nativeGesture();
  expect(securitySettingsGestures.redeemSurface(undefined, OPERATION)).toBeInstanceOf(Error);
  expect(securitySettingsGestures.redeemSurface({ ...record, epoch: "renderer" }, OPERATION)).toBeInstanceOf(Error);
  expect(securitySettingsGestures.redeemSurface(nativeGesture().record, { ...OPERATION, payload: ["other", 1] })).toBeInstanceOf(Error);
  surface.emit("blur");
  expect(securitySettingsGestures.redeemSurface(record, OPERATION)).toBeInstanceOf(Error);
});

it("checks native input freshness again after asynchronous work recovery", () => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(100);
  try {
    const { record } = nativeGesture();
    clock.mockReturnValue(101 + USER_GESTURE_LIFETIME_MS);
    expect(securitySettingsGestures.redeemSurface(record, OPERATION)).toMatchObject({ code: "native-input-expired" });
  } finally {
    clock.mockRestore();
  }
});
