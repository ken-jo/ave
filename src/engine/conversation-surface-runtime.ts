/** Compose one host-owned surface runtime and inject it into every local transport. */
import type { ChatSendContext } from "../ipc/handlers/chat.js";
import type { LiveChatHistory } from "../shared/chat-history-types.js";
import {
  createConversationActivityCoordinator,
  type ConversationActivityCoordinator,
} from "./conversation-activity-coordinator.js";
import {
  createConversationTurnRegistry,
  type ConversationTurnRegistry,
} from "./conversation-turn-registry.js";
import {
  createSharedConversationProjectionStore,
  type SharedConversationProjectionStore,
} from "./shared-conversation-projection.js";
import {
  createPlatformConversationTimeline,
  type PlatformConversationTimeline,
} from "./conversation-platform-protocol.js";

/** Publication stays behind all conversation leases in this host. */
function createConversationPublicationBarrier(primary: ConversationActivityCoordinator) {
  const coordinators = new Map([[primary, primary.onIdle(notify)]]);
  const listeners = new Set<() => void>();
  const isBusy = () => [...coordinators.keys()].some((activity) => activity.isBusy());
  function notify() {
    if (isBusy()) return;
    for (const listener of [...listeners]) {
      if (isBusy()) return;
      if (listeners.has(listener)) listener();
    }
  }
  return {
    isBusy,
    onIdle(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    add(activity: ConversationActivityCoordinator) {
      coordinators.set(activity, activity.onIdle(notify));
      return () => {
        coordinators.get(activity)?.();
        coordinators.delete(activity);
        notify();
      };
    },
  };
}

/** Starts the turn of a held message from the page. Only the host has it: the row that windows see does not. */
export type SendFromPage = (text: string, context: Pick<ChatSendContext, "queueAdmission" | "trackStreamTurn">) => Promise<unknown>;

/** The messages that wait in a window of this computer, for the phone page that shows the same conversation. */
interface WaitingMessages {
  /** `held`: a Stop or a failed answer keeps them until the person goes on. */
  waiting(): { readonly count: number; readonly held: boolean };
  /** The running turn is being stopped: nothing that waits is sent after it. */
  pauseForStop(): void;
  /** The person sent a message from the page while an answer runs: it waits with the others, and `send` starts its turn. Undefined: it cannot wait. */
  holdFromPage(text: string, send: SendFromPage): "held" | "queue-full" | undefined;
  /** The person sent a message from the page: once it is answered, what waits goes on. */
  releaseAfterAnswer(): void;
}

export interface ConversationSurfaceRuntime {
  readonly timeline: PlatformConversationTimeline;
  replay?: LiveChatHistory["replay"];
  /** Derived safe state used only by explicitly authorized shared surfaces. */
  readonly sharedProjection: SharedConversationProjectionStore;
  // Share execution leases and compatibility correlation IDs across surfaces.
  readonly activity: ConversationActivityCoordinator;
  readonly publication: ReturnType<typeof createConversationPublicationBarrier>;
  /** Live public-turn ownership; only a matching host actor/share can cancel. */
  readonly turns: ConversationTurnRegistry;
  /** Absent until a window shows the conversation; only a window can hold waiting messages. */
  waitingMessages?: (sessionId: string) => WaitingMessages | undefined;
}

export function createConversationSurfaceRuntime(): ConversationSurfaceRuntime {
  const timeline = createPlatformConversationTimeline();
  const sharedProjection = createSharedConversationProjectionStore(timeline);
  // Runtime ownership prevents one optional transport from silencing another.
  sharedProjection.start();
  const activity = createConversationActivityCoordinator();
  return {
    timeline,
    sharedProjection,
    activity,
    publication: createConversationPublicationBarrier(activity),
    turns: createConversationTurnRegistry(),
  };
}
