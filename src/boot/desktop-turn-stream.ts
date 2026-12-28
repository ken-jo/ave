import type { CoreTurnLoop } from "../core-protocol/messages.js";
import { createLegacyStreamProjector } from "../api/platform-conversation-legacy-adapter.js";
import type { PlatformConversationEvent, PlatformConversationTimeline } from "../engine/conversation-platform-protocol.js";
import { createLogger } from "../lib/logger.js";
import type { ConversationInputState } from "../shared/conversation-input-command.js";
import { desktopNotice, wireObject } from "./desktop-loopback.js";

const log = createLogger("core-protocol");
// The core never restarts while it shares this process.
const EPOCH = 1;

/** Core sends one loop's timeline as `turn/event`. Main projects each event to the frame its window's renderer reads. */
export function desktopTurnStream(
  loop: CoreTurnLoop,
  timeline: PlatformConversationTimeline,
  projection: Parameters<typeof createLegacyStreamProjector>[0],
  deliver: (channel: string, payload: Record<string, unknown>, moreQueued: boolean) => void,
): () => void {
  const project = createLegacyStreamProjector(projection);
  // An isolated event needs no renderer batch or extra microtask. This count is
  // only a scheduling hint; the protocol still delivers each cursor separately.
  let queued = 0;
  const publish = desktopNotice("core", "turn/event", ({ threadId, turnId, event }) => {
    queued--;
    const frame = project({ conversationId: threadId, turnId, event: event as unknown as PlatformConversationEvent });
    if (frame) deliver(frame.channel, frame.payload, queued > 0);
  });
  return timeline.subscribe(({ conversationId, turnId, cursor, event }) => {
    // Only for an event that cannot be put on the wire: the delivery itself runs later.
    try {
      publish({
        epoch: EPOCH, loop, threadId: conversationId, seq: cursor,
        ...(turnId === undefined ? {} : { turnId }),
        event: wireObject(event) as unknown as Parameters<typeof publish>[0]["event"],
      });
      queued++;
    } catch (error) {
      log.warn({ err: error, kind: event.kind }, "A conversation event could not be sent to the desktop");
    }
  }).unsubscribe;
}

/** Queue changes take the same path as the stream, so a composer never sees its queue go idle before the turn's last frame. */
export function desktopTurnQueue(loop: CoreTurnLoop, deliver: (state: object) => void): (state: ConversationInputState) => void {
  const publish = desktopNotice("core", "turn/queue", ({ state }) => { deliver(state); });
  return state => { publish({ loop, state: wireObject(state) }); };
}
