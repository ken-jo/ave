import type { ConversationLoop } from "../../engine/conversation-loop.js";

/** Model successful turn entry even when a test replaces the provider result or holds it pending. */
export function withTurnAdmission<T extends (...args: never[]) => unknown>(runTurn: T): T {
  return new Proxy(runTurn, {
    apply(target, receiver, args: Parameters<ConversationLoop["runTurn"]>) {
      args[1]?.onTurnAdmitted?.();
      return Reflect.apply(target, receiver, args);
    },
  });
}
