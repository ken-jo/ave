import type { WebContents } from "electron";
import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import { testSurface } from "../../__tests__/support/approval-surface.js";
import { USER_GESTURE_LIFETIME_MS } from "../../shared/chat-origin.js";
import { issuedKeyboardProof } from "../../__tests__/support/user-keyboard-turn.js";
import type { CoreKeyboardIntent } from "../../core-protocol/messages.js";
import {
  bindUserKeyboardIntent, receiveUserKeyboardIntent, sendWithKeyboardProof, spendUserKeyboardIntent,
} from "../../shared/keyboard-intent.js";
import { securitySettingsGestures } from "../security-settings-gesture.js";

const KEYBOARD = { inputOrigin: "user-keyboard", userActivation: true };

function keyboardSend() {
  const surface = testSurface({ isDestroyed: () => false });
  const issue = () => {
    const proof = issuedKeyboardProof("question", surface, KEYBOARD);
    if (!proof) throw new Error("Main issued no proof");
    return proof;
  };
  const changed = (intent: Partial<Record<keyof CoreKeyboardIntent, string>>) => {
    const proof = issue();
    return { ...proof, intent: { ...proof.intent, ...intent } as CoreKeyboardIntent };
  };
  return { issue, changed, surface };
}

it("admits one cloned keyboard record and spends the core proof once", () => {
  const { issue } = keyboardSend();
  const proof = issue();
  const intent = bindUserKeyboardIntent(receiveUserKeyboardIntent(structuredClone(proof), "question"));
  expect(spendUserKeyboardIntent(intent)).toBe(true);
  expect(spendUserKeyboardIntent(intent)).toBe(false);
  expect(() => receiveUserKeyboardIntent(proof, "question")).toThrow(expect.objectContaining({ code: "keyboard-intent-unavailable" }));
});

it("rejects unissued and changed keyboard records, and text main did not send", () => {
  const { issue, changed } = keyboardSend();
  for (const proof of [changed({ intentId: "unissued" }), changed({ origin: "queue-auto" }), changed({ textDigest: "changed" })]) {
    expect(() => receiveUserKeyboardIntent(proof, "question")).toThrow(expect.objectContaining({ name: "InputAttestationError" }));
  }
  expect(() => receiveUserKeyboardIntent(issue(), "other")).toThrow(expect.objectContaining({ code: "keyboard-intent-mismatch" }));
});

it("starts a turn only with a proof that was bound after redaction, and binds it once", () => {
  const { issue } = keyboardSend();
  const received = receiveUserKeyboardIntent(issue(), "question");
  expect(spendUserKeyboardIntent(received)).toBe(false);
  expect(spendUserKeyboardIntent(bindUserKeyboardIntent(received))).toBe(true);
  for (const again of [received, undefined]) {
    expect(() => bindUserKeyboardIntent(again)).toThrow(expect.objectContaining({ code: "keyboard-intent-unavailable" }));
  }
});

it.each(["answers", "fails"])("drops a keyboard record the core never took when its request %s", async (end) => {
  const { surface } = keyboardSend();
  let proof: Parameters<typeof receiveUserKeyboardIntent>[0];
  const request = sendWithKeyboardProof({ gesture: KEYBOARD, surface }, "question", async (sent) => {
    proof = sent;
    if (end === "fails") throw new Error("offline");
  });
  await (end === "fails" ? expect(request).rejects.toThrow("offline") : request);
  expect(proof).toBeDefined();
  expect(() => receiveUserKeyboardIntent(proof, "question")).toThrow(expect.objectContaining({ code: "keyboard-intent-unavailable" }));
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
