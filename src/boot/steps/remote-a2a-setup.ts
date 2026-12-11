/** Remote startup failure disables only that feature for this run; retain the owner’s switch and deny requests. */
import { isA2ARemoteEnabled, type A2ARemoteGateSnapshot } from "../../main/a2a-remote-gates.js";
import type { A2ARemoteRuntime, CreateA2ARemoteRuntimeOptions } from "../../main/a2a-remote-runtime.js";
import type {
  CreateRemoteA2AActionControllerOptions,
  RemoteA2AActionController,
} from "../../main/remote-a2a-action-controller.js";

const REASON_CODE = /^a2a-remote-[a-z0-9-]{1,96}$/;
const UNCLASSIFIED_REASON = "a2a-remote-start-failed";

export interface RemoteA2ASetupOptions {
  /** Null when neither gate is on. May throw when a gate is on but unprovisioned. */
  readonly createRuntime: () => Promise<A2ARemoteRuntime | null> | A2ARemoteRuntime | null;
  readonly createController: (runtime: A2ARemoteRuntime) => RemoteA2AActionController;
  /** Receives the reason code only; never the thrown value. */
  readonly audit: (code: string) => void;
  readonly logError: (err: unknown, message: string) => void;
}

export interface RemoteA2ASetup {
  readonly runtime?: A2ARemoteRuntime;
  readonly controller?: RemoteA2AActionController;
  /** Return only a clamped reason code to renderers, never a thrown message. */
  readonly startFailureReason?: string;
}

/** How the remote A2A modules load. Boot uses the real dynamic imports; a test may substitute modules. */
interface RemoteA2AModuleLoaders {
  readonly runtime: () => Promise<Pick<typeof import("../../main/a2a-remote-runtime.js"), "createA2ARemoteRuntime">>;
  readonly controller: () => Promise<
    Pick<typeof import("../../main/remote-a2a-action-controller.js"), "createRemoteA2AActionController">
  >;
}

const REMOTE_A2A_MODULES: RemoteA2AModuleLoaders = Object.freeze({
  runtime: () => import("../../main/a2a-remote-runtime.js"),
  controller: () => import("../../main/remote-a2a-action-controller.js"),
});

export interface DeferredRemoteA2AFactoryOptions {
  readonly gates: Readonly<A2ARemoteGateSnapshot>;
  readonly runtime: Omit<CreateA2ARemoteRuntimeOptions, "gates">;
  /** Read when the controller is built, so it sees the settings of that moment. */
  readonly controller: () => Omit<CreateRemoteA2AActionControllerOptions, "runtime">;
  /** Replace either loader; the other keeps its real dynamic import. */
  readonly load?: Partial<RemoteA2AModuleLoaders>;
}

/**
 * Remote A2A is default-off. Its runtime and action controller (durable store, client, transport) load only when a gate
 * is on, so a launch with both gates off never parses them. An import failure throws inside createRuntime and takes
 * setupRemoteA2A's start-failure path. setupRemoteA2A builds the controller only for a runtime createRuntime returned,
 * which loaded the controller factory first; anything else is a wiring defect and fails with its own reason code.
 */
export function deferredRemoteA2AFactories(
  options: DeferredRemoteA2AFactoryOptions,
): Pick<RemoteA2ASetupOptions, "createRuntime" | "createController"> {
  const load: RemoteA2AModuleLoaders = { ...REMOTE_A2A_MODULES, ...options.load };
  let createController: ((options: CreateRemoteA2AActionControllerOptions) => RemoteA2AActionController) | undefined;
  return {
    createRuntime: async () => {
      if (!isA2ARemoteEnabled(options.gates)) return null;
      const [runtimeModule, controllerModule] = await Promise.all([load.runtime(), load.controller()]);
      createController = controllerModule.createRemoteA2AActionController;
      return runtimeModule.createA2ARemoteRuntime({ ...options.runtime, gates: options.gates });
    },
    createController: (runtime) => {
      if (!createController) throw new Error("a2a-remote-action-controller-not-loaded");
      return createController({ ...options.controller(), runtime });
    },
  };
}

export function remoteA2AStartFailureReason(err: unknown): string {
  const message = err instanceof Error ? err.message : undefined;
  return message !== undefined && REASON_CODE.test(message) ? message : UNCLASSIFIED_REASON;
}

export async function setupRemoteA2A(options: RemoteA2ASetupOptions): Promise<RemoteA2ASetup> {
  let runtime: A2ARemoteRuntime | null = null;
  try {
    runtime = await options.createRuntime();
    if (runtime === null) return Object.freeze({});
    await runtime.ready();
    const controller = runtime.gates.outboundRouting ? options.createController(runtime) : undefined;
    return Object.freeze({ runtime, ...(controller ? { controller } : {}) });
  } catch (err) {
    const reason = remoteA2AStartFailureReason(err);
    try {
      runtime?.dispose();
    } catch (disposeErr) {
      options.logError(disposeErr, "remote A2A runtime dispose failed after a start failure");
    }
    options.audit(`start-failed:${reason}`);
    options.logError(err, `remote A2A is unavailable for this run (${reason}); continuing boot`);
    return Object.freeze({ startFailureReason: reason });
  }
}
