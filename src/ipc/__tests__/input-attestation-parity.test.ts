import type { WebContents } from "electron";
import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import { testSurface } from "../../__tests__/support/approval-surface.js";
import { attachApprovalSurface } from "../../main/approval-surfaces.js";
import { sameSurface } from "../../permissions/approval-surface-registry.js";
import { hasUserKeyboardIntent, USER_GESTURE_LIFETIME_MS } from "../../shared/chat-origin.js";
import { mintUserKeyboardIntent, receiveUserKeyboardIntent, spendUserKeyboardIntent } from "../../shared/keyboard-intent.js";
import { securitySettingsGestures } from "../security-settings-gesture.js";

const KEYBOARD = { inputOrigin: "user-keyboard", userActivation: true };
const OPERATION = { channel: "decide", payload: ["run", 1] };

function recipient() {
  return Object.assign(new EventEmitter(), { isDestroyed: () => false }) as unknown as WebContents;
}

it("preserves the keyboard gesture predicate through a JSON handoff for every origin", () => {
  const surface = testSurface(recipient());
  for (const inputOrigin of ["user-keyboard", "plugin-emitted", "app-emitted", "mcp-prompt-emitted", "plugin-prompt-emitted",
    "llm-tool-arg", "agent-message", "file-content", "surface-user", "tailnet-surface", "platform-bridge", "queue-auto", undefined]) {
    for (const userActivation of [true, false, "true", undefined]) {
      const payload = { inputOrigin, userActivation };
      const record = mintUserKeyboardIntent(payload, "one", "question", surface);
      const admitted = record !== undefined && spendUserKeyboardIntent(
        receiveUserKeyboardIntent(JSON.parse(JSON.stringify(record)), "one", "question", structuredClone(surface)),
      );
      expect(admitted, JSON.stringify(payload)).toBe(hasUserKeyboardIntent(payload));
    }
  }
});

it("preserves direct native receipt verdicts across the workflow handoff", () => {
  const clock = vi.spyOn(Date, "now");
  try {
    for (const kind of ["keyDown", "mouseDown", "mouseUp", "keyUp", "repeat"]) {
      for (const change of ["none", "blur", "did-start-navigation", "destroyed", "replace", "channel", "payload", "limit", "expired", "backward"]) {
        const verdict = (forward: boolean) => {
          clock.mockReturnValue(100);
          const surface = recipient();
          const ref = testSurface(surface);
          securitySettingsGestures.observe(surface);
          const press = () => surface.emit(kind.startsWith("mouse") ? "before-mouse-event" : "before-input-event", {},
            { type: kind === "repeat" ? "keyDown" : kind, isAutoRepeat: kind === "repeat" });
          press();
          const proof = securitySettingsGestures.consume(surface, OPERATION);
          if (!proof) return false;
          const decision = { surface, proof };
          const record = forward && securitySettingsGestures.attest(decision, OPERATION);
          if (change === "replace") press();
          if (["blur", "did-start-navigation", "destroyed"].includes(change)) surface.emit(change);
          if (change === "limit" || change === "expired") clock.mockReturnValue(100 + USER_GESTURE_LIFETIME_MS + Number(change === "expired"));
          if (change === "backward") clock.mockReturnValue(99);
          const operation = change === "channel" ? { ...OPERATION, channel: "retry" }
            : change === "payload" ? { ...OPERATION, payload: ["other"] } : OPERATION;
          if (!forward) return securitySettingsGestures.redeem(decision, operation) === surface;
          if (!record) throw new Error("Missing native record");
          const result = securitySettingsGestures.redeemSurface(JSON.parse(JSON.stringify(record)), operation);
          return !(result instanceof Error) && sameSurface(result, ref);
        };
        expect(verdict(true), `${kind}/${change}`).toBe(verdict(false));
      }
    }
  } finally {
    clock.mockRestore();
  }
});

it("refuses a keyboard record on a different surface or generation and burns the attempted handoff", () => {
  const surface = testSurface(recipient());
  for (const other of [testSurface(recipient()), { ...surface, generation: surface.generation + 1 }, null]) {
    const record = mintUserKeyboardIntent(KEYBOARD, "one", "question", surface);
    expect(() => receiveUserKeyboardIntent(record, "one", "question", other))
      .toThrow(expect.objectContaining({ name: "InputAttestationError", code: "attestation-surface-mismatch" }));
    expect(() => receiveUserKeyboardIntent(record, "one", "question", surface))
      .toThrow(expect.objectContaining({ code: "keyboard-intent-unavailable" }));
  }
});

it("refuses both outstanding records after the same window id is reattached", () => {
  const surface = recipient();
  const first = attachApprovalSurface(surface, 493);
  securitySettingsGestures.observe(surface);
  surface.emit("before-mouse-event", {}, { type: "mouseDown" });
  const proof = securitySettingsGestures.consume(surface, OPERATION);
  if (!proof) throw new Error("Missing native proof");
  const native = securitySettingsGestures.attest({ surface, proof }, OPERATION);
  if (!native) throw new Error("Missing native record");
  const keyboard = mintUserKeyboardIntent(KEYBOARD, "one", "question", first.surface);
  first.detach();
  const next = attachApprovalSurface(surface, 493);
  try {
    expect(securitySettingsGestures.redeemSurface(native, OPERATION)).toMatchObject({ code: "attestation-surface-mismatch" });
    expect(() => receiveUserKeyboardIntent(keyboard, "one", "question", first.surface))
      .toThrow(expect.objectContaining({ code: "attestation-surface-mismatch" }));
  } finally {
    next.detach();
  }
});

it("rejects a copied native record with a substituted recipient", () => {
  const surface = recipient();
  testSurface(surface);
  securitySettingsGestures.observe(surface);
  surface.emit("before-input-event", {}, { type: "keyDown" });
  const proof = securitySettingsGestures.consume(surface, OPERATION);
  if (!proof) throw new Error("Missing native proof");
  const native = securitySettingsGestures.attest({ surface, proof }, OPERATION);
  if (!native) throw new Error("Missing native record");
  expect(securitySettingsGestures.redeemSurface({ ...native, surface: testSurface(recipient()) }, OPERATION))
    .toMatchObject({ name: "InputAttestationError", code: "attestation-surface-mismatch" });
});
