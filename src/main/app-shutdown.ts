import { shutdownRuntime } from "../boot/shutdown-runtime.js";
import { bindServiceShutdown } from "./service-shutdown.js";

// Both hosts load this entry before acquiring service resources. The native
// quit listener can run earlier, while even the boot module is still loading.
bindServiceShutdown(shutdownRuntime);

export {
  configureAppShutdownHost,
  createAppBeforeQuitHandler,
  registerBootMcpDisconnect,
  registerBootPluginShutdown,
  registerBootRationaleHostStop,
  registerMarketplaceShutdown,
  registerShutdownHook,
  registerTransportShutdown,
  runAppShutdownCleanup,
  runIncompleteBootShutdown,
  runShutdownHooks,
} from "./app-quit.js";
