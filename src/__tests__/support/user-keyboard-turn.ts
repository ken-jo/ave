import type { WebContents } from "electron";
import { attachApprovalSurface } from "../../main/approval-surfaces.js";
import { mintUserKeyboardIntent, receiveUserKeyboardIntent } from "../../shared/keyboard-intent.js";

// Also used by the standalone durability child, which has no test runner.
export const keyboardSurface = attachApprovalSurface({ isDestroyed: () => false } as WebContents, -7101).surface;

/** A send bound to the stream's session, with redaction off. */
export function streamedKeyboardTurn(loop: { getSessionId(): string }) {
  return {
    settingsService: { get: () => undefined } as never,
    inputOrigin: "user-keyboard" as const,
    keyboard: { gesture: { inputOrigin: "user-keyboard", userActivation: true }, sessionId: loop.getSessionId(), surface: keyboardSurface },
  };
}

/** Direct loop tests start after the stream has admitted the record. */
export function userKeyboardTurn() {
  const { keyboard: { gesture, surface }, inputOrigin } = streamedKeyboardTurn({ getSessionId: () => "session" });
  const record = mintUserKeyboardIntent(gesture, "session", "question", surface);
  return { inputOrigin, userKeyboardIntent: receiveUserKeyboardIntent(record, "session", "question", surface) };
}
