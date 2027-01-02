import type { AppServices } from "../boot/types.js";
import { createConversationSurfaceRuntime } from "../engine/conversation-surface-runtime.js";
import { createConversationCommandPort } from "./conversation-command-port.js";
import { registerTransportShutdown } from "./app-shutdown.js";
import { maybeStartLocalApiServer, stopLocalApiServer } from "./local-api-server.js";
import { createA2ALoopbackRuntime } from "./a2a-loopback-runtime.js";
import { getAveAppVersion } from "../shared/app-version.js";
import { maybeStartTailnetObserverServer, stopTailnetObserverServer } from "./tailnet-surface-server.js";

type LocalApiStart = Parameters<typeof maybeStartLocalApiServer>[0];
type TailnetStart = Parameters<typeof maybeStartTailnetObserverServer>[0];
type TransportStops = Parameters<typeof registerTransportShutdown>[0];

/**
 * One event timeline and command owner over a booted service graph, for every client the host attaches. It opens no listener:
 * each host decides when to start one, and what a failed start means.
 */
export function startCore(
  services: AppServices,
  host: Pick<LocalApiStart, "getMainWindow" | "getAppWindows"> & Pick<TailnetStart, "encryption">,
  otherTransports?: Omit<TransportStops, "stopLocalApiServer" | "stopTailnetObserverServer">,
) {
  const { getMainWindow, getAppWindows, encryption } = host;
  registerTransportShutdown({ stopLocalApiServer, stopTailnetObserverServer, ...otherTransports });
  const conversationSurfaceRuntime = createConversationSurfaceRuntime();
  conversationSurfaceRuntime.activity.bindSessionTransitionGuard(
    () => services.conversationLoop.isSessionTransitioning(),
    (notify) => services.conversationLoop.onSessionTransitionSettled(notify),
  );
  // Commands, like events, have one entrypoint. Surface adapters receive this instance rather than recreating their own send path.
  const conversationCommandPort = createConversationCommandPort(
    { ...services, getMainWindow, getAppWindows, conversationSurfaceRuntime },
    conversationSurfaceRuntime,
  );
  const shared = { conversationSurfaceRuntime, conversationCommandPort };
  return {
    ...shared,
    startLocalApi: (desktop?: Pick<LocalApiStart, "settings" | "mutations" | "log">) => maybeStartLocalApiServer({
      ...shared,
      services,
      getMainWindow,
      getAppWindows,
      createA2ARouter: ({ approveAgentAction }) => {
        const project = services.conversationLoop.getSessionProjectContext();
        return createA2ALoopbackRuntime({
          services,
          project: {
            root: project.projectRoot ?? services.conversationLoop.getSessionExecutionCwd(),
            ...(project.projectName ? { name: project.projectName } : {}),
          },
          appVersion: getAveAppVersion(),
          approveAgentAction,
        });
      },
      ...desktop,
    }),
    startTailnetSurface: (desktop?: Pick<TailnetStart, "tailnetPairedSharingRuntime" | "ownComputers" | "ownComputerJobs" | "remoteEnvironment" | "log">) => maybeStartTailnetObserverServer({
      ...shared,
      encryption,
      getCurrentConversationId: () => services.conversationLoop.getSessionId(),
      isConversationBusy: () => conversationSurfaceRuntime.activity.isBusy(),
      waitingMessageCount: (conversationId: string) => conversationSurfaceRuntime.waitingMessages?.(conversationId)?.waitingCount() ?? 0,
      workDecisions: services.tailnetWorkDecisions,
      ...desktop,
    }),
  };
}
