import { mintUserKeyboardIntent, receiveUserKeyboardIntent } from "../../shared/keyboard-intent.js";

/** A send bound to the stream's session and final input. */
export function streamedKeyboardTurn(loop: { getSessionId(): string }, input: string) {
  const userKeyboardIntent = mintUserKeyboardIntent({ inputOrigin: "user-keyboard", userActivation: true }, loop.getSessionId(), input);
  if (!userKeyboardIntent) throw new Error("Missing keyboard record");
  return { inputOrigin: "user-keyboard" as const, userKeyboardIntent };
}

/** Direct loop tests start after the stream has admitted the record. */
export function userKeyboardTurn() {
  const { userKeyboardIntent: record } = streamedKeyboardTurn({ getSessionId: () => "session" }, "question");
  const userKeyboardIntent = receiveUserKeyboardIntent(record, "session", "question");
  if (!userKeyboardIntent) throw new Error("Missing keyboard intent");
  return { inputOrigin: "user-keyboard" as const, userKeyboardIntent };
}
