// Desktop-only dependencies loaded together after one-shot launches have returned.
export { localMemoryEmbeddings } from "../ipc/domains/memory-retrieval-embeddings.js";
export { applySettingsPatchFromMain, broadcastSettingsFromMain, broadcastSettingsSnapshot } from "../ipc/domains/settings.js";
export { deleteConversations, isConversationHeldByTurn } from "../ipc/domains/chat.js";
export { setPluginEnabledState, uninstallPluginAndBroadcast } from "../ipc/domains/plugins.js";
export { previewWorkspaceRootRemoval, removeWorkspaceRoot } from "../ipc/domains/workspace.js";
export { maybeStartLocalApiServer, stopLocalApiServer } from "./local-api-server.js";
export { createConversationSurfaceRuntime } from "../engine/conversation-surface-runtime.js";
export { createConversationCommandPort } from "./conversation-command-port.js";
export { createA2ALoopbackRuntime } from "./a2a-loopback-runtime.js";
export { maybeStartRemoteA2AReceiverServer, stopRemoteA2AReceiverServer } from "./a2a-remote-receiver-server.js";
export {
  maybeStartTailnetObserverServer,
  stopTailnetObserverServer,
  loadTailnetObserverConfig,
} from "./tailnet-surface-server.js";
export { createTailnetObserverConfigService } from "./tailnet-observer-config-service.js";
export { createTailnetPairedSharingRuntime } from "./tailnet-paired-sharing-runtime.js";
export { nudgeTelegramBridgeServer, stopTelegramBridgeServer } from "./telegram-bridge-server.js";
export { createTelegramConnectionStore } from "./telegram-connection-store.js";
export { createNetworkOnlineSource, createTelegramConnectionService } from "./telegram-connection-service.js";
export {
  reconcileTelegramActorKey,
  startTelegramConnectionActivation,
  telegramConversationDigest,
  telegramConversationDigestFor,
} from "./telegram-connection-activation.js";
export { createTailnetSharingOwnerService } from "./tailnet-sharing-owner-service.js";
