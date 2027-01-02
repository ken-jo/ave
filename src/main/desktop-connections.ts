// Desktop-only dependencies. Importing these modules must not start any listeners.
export { localMemoryEmbeddings } from "../ipc/domains/memory-retrieval-embeddings.js";
export { applySettingsPatchFromMain, broadcastSettingsFromMain, broadcastSettingsSnapshot } from "../ipc/domains/settings.js";
export { deleteConversations, isConversationHeldByTurn } from "../ipc/domains/chat.js";
export { setPluginEnabledState, uninstallPluginAndBroadcast } from "../ipc/domains/plugins.js";
export { previewWorkspaceRootRemoval, removeWorkspaceRoot } from "../ipc/domains/workspace.js";
export { startCore } from "./start-core.js";
export { maybeStartRemoteA2AReceiverServer, stopRemoteA2AReceiverServer } from "./a2a-remote-receiver-server.js";
export { loadTailnetObserverConfig } from "./tailnet-surface-server.js";
export { createTailnetObserverConfigService } from "./tailnet-observer-config-service.js";
export { ngrokComputerHost } from "./own-computer-ngrok.js";
export { createOwnComputers } from "./own-computers.js";
export { createTailnetPairedSharingRuntime } from "./tailnet-paired-sharing-runtime.js";
export { watchPairingEnds } from "./pairing-end-watch.js";
export { nudgeTelegramBridgeServer, stopTelegramBridgeServer } from "./telegram-bridge-server.js";
export { createTelegramConnectionStore } from "./telegram-connection-store.js";
export { createNetworkOnlineSource, createTelegramConnectionService } from "./telegram-connection-service.js";
export {
  reconcileTelegramActorKey,
  startTelegramConnectionActivation,
  telegramConversationDigest,
  telegramConversationDigestFor,
} from "./telegram-connection-activation.js";
export { createRemoteEnvironments } from "./remote-environments.js";
export { createRemoteEnvironmentViews } from "./remote-environment-view.js";
export { createTailnetSharingOwnerService } from "./tailnet-sharing-owner-service.js";
