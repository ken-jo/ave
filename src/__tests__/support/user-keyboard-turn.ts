import type { WebContents } from "electron";
import { attachApprovalSurface } from "../../main/approval-surfaces.js";
import { mintUserKeyboardIntent, receiveUserKeyboardIntent } from "../../shared/keyboard-intent.js";

// Also used by the standalone durability child, which has no test runner.
export const keyboardSurface = attachApprovalSurface({ isDestroyed: () => false } as WebContents, -7101).surface;

/** A send bound to the stream's session and final input. */
export function streamedKeyboardTurn(loop: { getSessionId(): string }, input: string) {
  const record = mintUserKeyboardIntent({ inputOrigin: "user-keyboard", userActivation: true }, loop.getSessionId(), input, keyboardSurface);
  const userKeyboardIntent = receiveUserKeyboardIntent(record, loop.getSessionId(), input, keyboardSurface);
  return { inputOrigin: "user-keyboard" as const, userKeyboardIntent };
}

/** Direct loop tests start after the stream has admitted the record. */
export function userKeyboardTurn() {
  return streamedKeyboardTurn({ getSessionId: () => "session" }, "question");
}
