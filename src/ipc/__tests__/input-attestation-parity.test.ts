import type { WebContents } from "electron";
import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import { testSurface } from "../../__tests__/support/approval-surface.js";
import { updateApprovalSurface } from "../../permissions/approval-surface-registry.js";
import { attachApprovalSurface } from "../../main/approval-surfaces.js";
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
      expect(admitted, JSON.stringify(payload)).toBe(inputOrigin === "user-keyboard" && userActivation === true);
    }
  }
});

it.each(["direct", "forwarded"])("checks %s native receipts against the allowed events and the five-second deadline", path => {
  const clock = vi.spyOn(Date, "now");
  try {
    for (const kind of ["keyDown", "mouseDown", "mouseUp", "keyUp", "repeat"]) {
      for (const change of ["none", "blur", "did-start-navigation", "destroyed", "render-process-gone", "offline", "destroyed-state", "replace", "channel", "payload", "limit", "expired", "backward"]) {
        clock.mockReturnValue(100);
        const surface = recipient();
        const ref = testSurface(surface);
        securitySettingsGestures.observe(surface);
        const press = () => surface.emit(kind.startsWith("mouse") ? "before-mouse-event" : "before-input-event", {},
          { type: kind === "repeat" ? "keyDown" : kind, isAutoRepeat: kind === "repeat" });
        press();
        const proof = securitySettingsGestures.consume(surface, OPERATION);
        const accepted = kind === "keyDown" || kind === "mouseDown" || kind === "mouseUp";
        expect(proof !== null, kind).toBe(accepted);
        if (!proof) continue;
        const decision = { surface, proof };
        const record = path === "forwarded" ? securitySettingsGestures.attest(decision, OPERATION) : undefined;
        if (change === "replace") press();
        if (change === "offline" || change === "destroyed-state") {
          updateApprovalSurface({ kind: "surface/process", surface: ref, state: change === "offline" ? "offline" : "destroyed" });
        }
        if (["blur", "did-start-navigation", "destroyed", "render-process-gone"].includes(change)) surface.emit(change);
        if (change === "limit") clock.mockReturnValue(5100);
        if (change === "expired") clock.mockReturnValue(5101);
        if (change === "backward") clock.mockReturnValue(99);
        const operation = change === "channel" ? { ...OPERATION, channel: "retry" }
          : change === "payload" ? { ...OPERATION, payload: ["other"] } : OPERATION;
        const expected = change === "none" || change === "limit";
        if (path === "direct") {
          expect(securitySettingsGestures.redeem(decision, operation), `${kind}/${change}`).toBe(expected ? surface : null);
        } else {
          if (!record) throw new Error("Missing native record");
          const result = securitySettingsGestures.redeemSurface(JSON.parse(JSON.stringify(record)), operation);
          if (expected) expect(result, `${kind}/${change}`).toBe(ref);
          else expect(result, `${kind}/${change}`).toBeInstanceOf(Error);
        }
      }
    }
  } finally {
    clock.mockRestore();
  }
});

it.each(["render-process-gone", "destroyed"])("refuses keyboard issuance after %s", event => {
  const contents = recipient();
  const ref = testSurface(contents);
  if (event === "destroyed") updateApprovalSurface({ kind: "surface/process", surface: ref, state: "destroyed" });
  else contents.emit(event);
  expect(() => mintUserKeyboardIntent(KEYBOARD, "one", "question", ref))
    .toThrow(expect.objectContaining({ code: "attestation-surface-mismatch" }));
});

it.each(["render-process-gone", "destroyed"])("burns a pending keyboard handoff after %s", event => {
  const contents = recipient();
  const ref = testSurface(contents);
  const record = mintUserKeyboardIntent(KEYBOARD, "one", "question", ref);
  if (event === "destroyed") updateApprovalSurface({ kind: "surface/process", surface: ref, state: "destroyed" });
  else contents.emit(event);
  const receive = () => receiveUserKeyboardIntent(record, "one", "question", ref);
  expect(receive).toThrow(expect.objectContaining({ code: "attestation-surface-mismatch" }));
  expect(receive).toThrow(expect.objectContaining({ code: "keyboard-intent-unavailable" }));
});

it("spends the core proof once even if the issuing renderer has since exited", () => {
  const contents = recipient();
  const ref = testSurface(contents);
  const record = mintUserKeyboardIntent(KEYBOARD, "one", "question", ref);
  const intent = receiveUserKeyboardIntent(record, "one", "question", ref);
  contents.emit("render-process-gone");
  expect(spendUserKeyboardIntent(intent)).toBe(true);
  contents.emit("dom-ready");
  expect(spendUserKeyboardIntent(intent)).toBe(false);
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
