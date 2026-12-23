import type { WebContents } from "electron";
import type { CoreKeyboardProof } from "../../core-protocol/messages.js";
import { attachApprovalSurface } from "../../main/approval-surfaces.js";
import {
  bindUserKeyboardIntent, receiveUserKeyboardIntent, sendWithKeyboardProof,
} from "../../shared/keyboard-intent.js";
import { USER_GESTURE } from "../../shared/chat-origin.js";

// Also used by the standalone durability child, which has no test runner.
export const keyboardSurface = attachApprovalSurface({ isDestroyed: () => false } as WebContents, -7101).surface;

/** The proof main sends for `text`; undefined when main refuses to issue one. The handoff is synchronous. */
export function issuedKeyboardProof(text: string, surface = keyboardSurface, gesture: unknown = USER_GESTURE): CoreKeyboardProof | undefined {
  let sent: CoreKeyboardProof | undefined;
  void sendWithKeyboardProof({ gesture, surface }, text, async (proof) => { sent = proof; }).catch(() => undefined);
  return sent;
}

/** A proof the core has received for text the user typed, and not yet bound to a turn. */
export const receivedKeyboardIntent = (text = "question") => receiveUserKeyboardIntent(issuedKeyboardProof(text), text);

/** A send bound to the stream's session, with redaction off. */
export function streamedKeyboardTurn(loop: { getSessionId(): string }) {
  return {
    settingsService: { get: () => undefined } as never,
    inputOrigin: "user-keyboard" as const,
    keyboard: { intent: receivedKeyboardIntent(), sessionId: loop.getSessionId() },
  };
}

/** Direct loop tests start after the stream has admitted the record. */
export function userKeyboardTurn() {
  return { inputOrigin: "user-keyboard" as const, userKeyboardIntent: bindUserKeyboardIntent(receivedKeyboardIntent()) };
}
