/**
 * The conversation delete core, registered by the chat handlers when they run. It guards a conversation a window holds and
 * drops that window's transcript. Unset in a headless run and before the handlers register; then no window can hold one.
 */
type ConversationDeleteCore = (ids: readonly string[]) => Promise<unknown>;

let registered: ConversationDeleteCore | undefined;

export function registerConversationDeleteCore(core: ConversationDeleteCore): void {
  registered = core;
}

export function conversationDeleteCore(): ConversationDeleteCore | undefined {
  return registered;
}
