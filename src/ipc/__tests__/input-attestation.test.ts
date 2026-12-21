import type { WebContents } from "electron";
import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import { USER_GESTURE_LIFETIME_MS } from "../../shared/chat-origin.js";
import { mintUserKeyboardIntent, receiveUserKeyboardIntent, spendUserKeyboardIntent } from "../../shared/keyboard-intent.js";
import { securitySettingsGestures } from "../security-settings-gesture.js";

const KEYBOARD = { inputOrigin: "user-keyboard", userActivation: true };

it("admits one cloned keyboard record and spends the core proof once", () => {
  const record = mintUserKeyboardIntent(KEYBOARD, "one", "question");
  const intent = receiveUserKeyboardIntent(structuredClone(record), "one", "question");
  expect(spendUserKeyboardIntent(intent)).toBe(true);
  expect(spendUserKeyboardIntent(intent)).toBe(false);
  expect(receiveUserKeyboardIntent(record, "one", "question")).toBeUndefined();
  expect(receiveUserKeyboardIntent(record, "two", "question")).toBeUndefined();
});

it("rejects missing, renderer-shaped, unissued and misbound keyboard records", () => {
  const mint = () => mintUserKeyboardIntent(KEYBOARD, "one", "question");
  for (const record of [undefined, KEYBOARD, { ...mint(), intentId: "unissued" }, { ...mint(), origin: "queue-auto" },
    { ...mint(), textDigest: "changed" }]) {
    expect(receiveUserKeyboardIntent(record, "one", "question")).toBeUndefined();
  }
  expect(receiveUserKeyboardIntent(mint(), "two", "question")).toBeUndefined();
  expect(receiveUserKeyboardIntent(mint(), "one", "other")).toBeUndefined();
});

it("expires an undelivered keyboard record after synchronous forwarding", async () => {
  const record = mintUserKeyboardIntent(KEYBOARD, "one", "question");
  await Promise.resolve();
  expect(receiveUserKeyboardIntent(record, "one", "question")).toBeUndefined();
});

const OPERATION = { channel: "decide", payload: ["run", 1] };
function nativeGesture() {
  const surface = new EventEmitter() as unknown as WebContents;
  securitySettingsGestures.observe(surface);
  surface.emit("before-input-event", {}, { type: "keyDown" });
  const proof = securitySettingsGestures.consume(surface, OPERATION);
  if (!proof) throw new Error("Missing native input");
  const decision = { surface, proof };
  const record = securitySettingsGestures.attest(decision, OPERATION);
  return { surface, decision, record };
}

it("redeems native input in main once and admits a single cloned answer for its surface", () => {
  const { surface, decision, record } = nativeGesture();
  expect(securitySettingsGestures.attest(decision, OPERATION)).toBeUndefined();
  expect(securitySettingsGestures.redeemAttestation(structuredClone(record), OPERATION)).toBe(surface);
  expect(securitySettingsGestures.redeemAttestation(record, OPERATION)).toBeNull();
  expect(securitySettingsGestures.redeemAttestation(record, { ...OPERATION, payload: ["other", 1] })).toBeNull();
});

it("refuses missing, forged, superseded and misbound native answers", () => {
  const { surface, record } = nativeGesture();
  if (!record) throw new Error("Missing attestation");
  expect(securitySettingsGestures.redeemAttestation(undefined, OPERATION)).toBeNull();
  expect(securitySettingsGestures.redeemAttestation({ ...record, epoch: "renderer" }, OPERATION)).toBeNull();
  expect(securitySettingsGestures.redeemAttestation(nativeGesture().record, { ...OPERATION, payload: ["other", 1] })).toBeNull();
  surface.emit("blur");
  expect(securitySettingsGestures.redeemAttestation(record, OPERATION)).toBeNull();
});

it("checks native input freshness again after asynchronous work recovery", () => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(100);
  try {
    const { record } = nativeGesture();
    clock.mockReturnValue(101 + USER_GESTURE_LIFETIME_MS);
    expect(securitySettingsGestures.redeemAttestation(record, OPERATION)).toBeNull();
  } finally {
    clock.mockRestore();
  }
});
