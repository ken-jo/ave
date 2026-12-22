import { createLegacyStreamProjector } from "../../api/platform-conversation-legacy-adapter.js";
import { createPlatformTurnId, type LegacyChatStreamSink, type PlatformConversationEventSink } from "../../engine/conversation-platform-protocol.js";

/** The renderer frames of one turn, projected as main projects them. */
export function legacyChatSink(
  sink: LegacyChatStreamSink,
  { streamId, conversationId = "session", sendRequestId, ...projection }: {
    streamId?: number; conversationId?: string; sendRequestId?: string;
  } & Parameters<typeof createLegacyStreamProjector>[0] = {},
): PlatformConversationEventSink {
  const project = createLegacyStreamProjector(projection);
  return (input) => {
    const event = input.kind === "user.message" && sendRequestId !== undefined
      ? { ...input, ownerDetail: { ...input.ownerDetail, sendRequestId } } : input;
    const frame = project({ conversationId, event, turnId: streamId === undefined ? undefined : createPlatformTurnId(streamId) });
    if (frame) sink(frame.channel, frame.payload);
  };
}
