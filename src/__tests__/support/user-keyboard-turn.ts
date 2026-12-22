import type { WebContents } from "electron";
import { attachApprovalSurface } from "../../main/approval-surfaces.js";
import { mintUserKeyboardIntent, receiveUserKeyboardIntent } from "../../shared/keyboard-intent.js";

// Also used by the standalone durability child, which has no test runner.
export const keyboardSurface = attachApprovalSurface({ isDestroyed: () => false } as WebContents, -7101).surface;

/** A send bound to the stream's session and final input. */
export function streamedKeyboardTurn(loop: { getSessionId(): string }, input: string) {
  const userKeyboardIntent = mintUserKeyboardIntent({ inputOrigin: "user-keyboard", userActivation: true }, loop.getSessionId(), input, keyboardSurface);
  if (!userKeyboardIntent) throw new Error("Missing keyboard record");
  return { inputOrigin: "user-keyboard" as const, userKeyboardIntent, keyboardSurface };
}

/** Direct loop tests start after the stream has admitted the record. */
export function userKeyboardTurn() {
  const { userKeyboardIntent: record } = streamedKeyboardTurn({ getSessionId: () => "session" }, "question");
  const userKeyboardIntent = receiveUserKeyboardIntent(record, "session", "question", keyboardSurface);
  return { inputOrigin: "user-keyboard" as const, userKeyboardIntent };
}
