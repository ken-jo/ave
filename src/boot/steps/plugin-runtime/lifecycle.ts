import type { MainWindow } from "../../../main/main-window-host.js";
/** Read runtime and loopback bindings through getters; both are assigned after callback construction. */

import { CHANNELS } from "../../../contract/app-contract.js";
import { t } from "../../../i18n/index.js";
import { createLogger } from "../../../lib/logger.js";
import { fanOutToAllWindows } from "../../../ipc/window-fanout.js";
import { isMxcExtensionBackendSelected } from "../../../sandbox/wrap-bundled-command.js";
import { ManagedPythonUnverifiedError } from "../../../permissions/mxc-extension-errors.js";
import { declaresHostManagedPythonRuntime } from "./manifest.js";
import type { PluginRuntimeOptions,
} from "../../../plugins/runtime.js";
import type { PythonRuntimeBootstrapper, RuntimeResult } from "../../../main/python-runtime.js";
import type { LateBindingRefs } from "../plugin-runtime.js";
import type { PluginBundleLifecycleHandler } from "../../../plugins/plugin-bundle-lifecycle.js";

const log = createLogger("ave");

export interface LifecycleDeps {
  getAppWindows: () => MainWindow[];
  getAlertsService: () => import("../../../alerts/service.js").AlertsService | undefined;
  lateBinding: LateBindingRefs;
  getMainWindow?: () => MainWindow | null;
  mainWindow: MainWindow | null;
  pythonRuntime?: PythonRuntimeBootstrapper;
  getBundleLifecycle: () => PluginBundleLifecycleHandler | undefined;
}

export function createLifecycleCallbacks(
  deps: LifecycleDeps,
): Pick<PluginRuntimeOptions, "preparePluginStart" | "onDisable" | "onActiveStateChange" | "onEnable" | "onRuntimeUpdated"> {
  const {
    lateBinding,
    getMainWindow,
    mainWindow,
    pythonRuntime,
  } = deps;

  const reconcileAlerts = () => {
    void deps.getAlertsService()?.reconcileMigration().catch((error: unknown) => {
      log.warn({ error }, "alert inheritance lifecycle reconciliation failed");
    });
  };

  const preparePython = async (
    pluginId: string,
    manifestPath: string,
    reportProgress: ((status: { phase: string; message: string; progressPct: number }) => void) | undefined,
  ) => {
    if (!pythonRuntime) throw new Error(`plugin '${pluginId}' declares host-managed Python but the Python runtime is not wired`);
    const win = getMainWindow?.() ?? mainWindow;
    reportProgress?.({
      phase: "pending",
      message: t("be_pluginRuntime.pluginRuntimePreparationStarting"),
      progressPct: 5,
    });
    const confined = process.platform === "win32" && isMxcExtensionBackendSelected();
    let runtime: RuntimeResult | null;
    try {
      runtime = await pythonRuntime.ensureReadyForPluginManifest(manifestPath, win, (status) => {
        reportProgress?.({
          phase: status.phase,
          message: status.msg,
          progressPct: status.pct,
        });
      }, confined);
    } catch (error) {
      if (confined) throw new ManagedPythonUnverifiedError();
      throw error;
    }
    if (!runtime) {
      if (confined) throw new ManagedPythonUnverifiedError();
      throw new Error(`plugin '${pluginId}' declares host-managed Python but no accessible lockfile was found`,
      );
    }
    reportProgress?.({
      phase: "ready",
      message: t("be_pluginRuntime.pluginRuntimeReady"),
      progressPct: 100,
    });
    log.info("plugin dependency runtime ready: %s -> %s", pluginId, runtime.pythonPath,
    );
    return { configOverride: { pythonExecutable: runtime.pythonPath },
      ...(runtime.managedPython !== undefined ? { managedPython: runtime.managedPython } : {}) };
  };

  return {
    preparePluginStart: ({ pluginId, manifest, manifestPath, reportProgress,
    }) => {
      const declaresDependencies = (manifest.runtimeDependencies?.length ?? 0) > 0;
      const declaresPython = pythonRuntime !== undefined && pythonRuntime !== null && declaresHostManagedPythonRuntime(manifest);
      if (!declaresDependencies && !declaresPython) return undefined;
      return (async () => {
        if (declaresDependencies) {
          // Host install work, not a plugin effect: install or repair the declared pinned artifacts before plugin code runs.
          const { ensurePluginDependenciesForStart } = await import("../../../plugins/dependencies/host.js");
          await ensurePluginDependenciesForStart(manifest, (done, total) => reportProgress?.({
            phase: "pending",
            message: t("be_pluginRuntime.pluginDependenciesInstalling", { done, total }),
            progressPct: 5 + Math.round((done / Math.max(total, 1)) * 40),
          }));
        }
        return declaresPython ? preparePython(pluginId, manifestPath, reportProgress) : undefined;
      })();
    },
    onDisable: (pluginId) => {
      reconcileAlerts();
      lateBinding.conversationLoopRef.fn?.onPluginDisabled(pluginId);
    },
    onActiveStateChange: async (pluginId, enabled) => {
      const bundleLifecycle = deps.getBundleLifecycle?.();
      if (!bundleLifecycle) {
        throw new Error(`plugin generation lifecycle is not bound for active-state change: ${pluginId}`,
        );
      }
      if (!enabled) {
        lateBinding.conversationLoopRef.fn?.onPluginDisabled(pluginId);
      }
    },
    // Resync tools on enable; a sync failure must not turn a successful reload into a runtime failure.
    onEnable: () => reconcileAlerts(),
    onRuntimeUpdated: (pluginId) => {
      // Renderer refresh is best-effort; closed windows must not fail runtime reload.
      fanOutToAllWindows(deps.getAppWindows(), CHANNELS.plugins.runtimeUpdated, { pluginId }, { logger: log });
    },
  };
}
