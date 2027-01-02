import "./main/bare-program-lookup.js";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { bootstrap } from "./boot.js";
import { createNodeBootHost } from "./boot/node-host-runtime.js";
import { getIsPackaged } from "./boot/dev-flags.js";
import { projectRoot } from "./main/main-paths.js";
import { ensureWorkspaceCwd } from "./main/ensure-workspace-cwd.js";
import { acquireHostInstanceLock } from "./main/host-instance-lock.js";
import { getTailnetObserverRuntimeState } from "./main/tailnet-surface-server.js";
import { startCore } from "./main/start-core.js";
import { runCoreExec } from "./main/run-core-exec.js";
import { probeHostRuntimeResources } from "./main/host-runtime-probe.js";
import { aveHome } from "./shared/ave-home.js";
import { configureWindowsQueryCore } from "./main/windows-paths/query-core.js";
import { configureHostResources } from "./main/host-resources.js";
import { runAppShutdownCleanup, runIncompleteBootShutdown, runShutdownHooks } from "./main/app-shutdown.js";
import { sealManagedChildProcessAdmission } from "./main/managed-child-processes.js";
import { setAppShutdownStarted, setServices } from "./main/app-state.js";
import { TAILNET_OBSERVER_PORT_BLOCKED } from "./shared/tailnet-observer-config.js";
import { errorMessage } from "./shared/error-message.js";
import { HostExitAbortError } from "./shared/host-exit-abort.js";
import { AveHomeConfigurationNotOwnerError } from "./shared/ave-home-configuration-access.js";
import {
  EXEC_FAILURE_EXIT_CODE,
  EXEC_LOCKED_EXIT_CODE,
  EXEC_USAGE_EXIT_CODE,
  parseExecFlags,
  waitForExecRelease,
} from "./main/exec-mode.js";
import {
  initializeWorkloadBroker,
  isActiveWorkloadBrokerCwd,
} from "./workload/runtime.js";

function userDataPath(argv: readonly string[]): string {
  const argument = argv.find((value) => value.startsWith("--user-data-dir="));
  const explicit = argument?.slice("--user-data-dir=".length) ?? process.env.AVE_USER_DATA_DIR;
  if (explicit !== undefined) {
    if (!explicit) throw new Error("user-data-directory-empty");
    return resolve(explicit);
  }
  if (process.platform === "darwin") return join(homedir(), "Library", "Application Support", "Ave");
  if (process.platform === "win32") {
    if (!process.env.APPDATA) throw new Error("user-data-directory-unavailable");
    return join(process.env.APPDATA, "Ave");
  }
  return join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "Ave");
}

export async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  const resources = {
    resourcePath: process.env.AVE_RESOURCES_DIR ?? join(projectRoot, "resources"),
    isPackaged: getIsPackaged(),
  };
  if (argv.includes("--runtime-check")) {
    if (argv.length !== 1) {
      process.stderr.write("--runtime-check must be used alone\n");
      return EXEC_USAGE_EXIT_CODE;
    }
    process.stdout.write(`${JSON.stringify(probeHostRuntimeResources(resources))}\n`);
    return 0;
  }
  const serve = argv.includes("--serve");
  const request = parseExecFlags(argv, process.cwd());
  const invalidServeArguments = serve && argv.some((arg) => arg !== "--serve" && !arg.startsWith("--user-data-dir="));
  if (invalidServeArguments || (serve && request !== null) || (!serve && request === null) || (request && "error" in request)) {
    process.stderr.write(`${request && "error" in request ? request.error : "Use --exec, --set-secret, or --serve"}\n`);
    return EXEC_USAGE_EXIT_CODE;
  }
  configureHostResources(resources);
  configureWindowsQueryCore(() => aveHome());
  if (request?.workloadBroker) {
    await initializeWorkloadBroker(request.workloadBroker);
    if (!request.turn || !isActiveWorkloadBrokerCwd(request.turn.cwd)) {
      throw new Error("workload-broker:cwd-binding-mismatch");
    }
  }
  const profile = userDataPath(argv);
  ensureWorkspaceCwd();
  await acquireHostInstanceLock();
  let host: Awaited<ReturnType<typeof createNodeBootHost>> | undefined;
  let interrupted = false;
  let starting = true;
  let services: Awaited<ReturnType<typeof bootstrap>> | undefined;
  let core: ReturnType<typeof startCore> | undefined;
  let releaseServe: (() => void) | undefined;
  let interruptBootstrap: ((error: Error) => void) | undefined;
  const bootstrapInterruption = new Promise<never>((_resolve, reject) => { interruptBootstrap = reject; });
  const onSignal = () => {
    interrupted = true;
    if (starting) {
      process.exitCode = EXEC_FAILURE_EXIT_CODE;
      setAppShutdownStarted(true);
      sealManagedChildProcessAdmission("host bootstrap interrupted");
      interruptBootstrap?.(new Error("host-bootstrap-interrupted"));
    }
    services?.conversationLoop.abortCurrentTurn(new HostExitAbortError());
    releaseServe?.();
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  // These handlers lead to the quit sequence, which drains confined children before it resets the sandbox runtime; the runtime must not reset
  // itself on the same signal first.
  try {
    await Promise.race([(async () => {
      const createHost = () => createNodeBootHost({
        ...resources,
        userDataPath: profile,
        keyFilePath: process.env.AVE_SECRET_KEY_FILE,
      });
      const attestationPath = request && !("error" in request)
        ? request.operatorAttestationPath
        : undefined;
      host = attestationPath !== undefined
        ? await (await import("./main/operator-attestation-boot.js"))
          .startAfterOperatorAttestation(attestationPath, createHost)
        : await createHost();
      if (interrupted) throw new Error("host-bootstrap-interrupted");
      const booted = await bootstrap(projectRoot, null, () => null, "headless", host);
      core = startCore(booted, { encryption: host.encryption, getMainWindow: () => null, getAppWindows: () => [] });
      setServices(booted);
      services = booted;
    })(), bootstrapInterruption]);
    if (interrupted) return EXEC_FAILURE_EXIT_CODE;
    if (!services || !core) throw new Error("host-runtime-unavailable");
    if (serve) {
      // This explicit command opts into the existing authenticated listener.
      process.env.AVE_LOCAL_API = "1";
      const listener = await Promise.race([core.startLocalApi(), bootstrapInterruption]);
      if (!listener) throw new Error("local-api-server-unavailable");
      // The Tailnet surface is a separate opt-in beside the listener this
      // command asked for. The desktop logs its start failure and keeps booting;
      // here it used to abort `--serve` and take the local API down with it.
      // The reason stays in the observer's own `lastStartError`; stderr gets a
      // fixed line, because a start error can carry configuration paths.
      try {
        await Promise.race([core.startTailnetSurface(), bootstrapInterruption]);
      } catch (error) {
        if (interrupted) throw error;
        const block = errorMessage(error) === TAILNET_OBSERVER_PORT_BLOCKED
          ? getTailnetObserverRuntimeState().portBlock
          : null;
        process.stderr.write(block === null
          ? "headless: tailnet surface failed to start; serving the local API without it\n"
          : `headless: tailnet observer port ${block.port} is blocked or in use; set AVE_TAILNET_OBSERVER_PORT\n`);
      }
      starting = false;
      process.stdout.write(`${JSON.stringify({ type: "server-ready", port: listener.port, pid: process.pid })}\n`);
      await new Promise<void>((done) => {
        releaseServe = done;
        if (interrupted) done();
      });
      return 0;
    }
    starting = false;
    if (!request || "error" in request) throw new Error("exec-request-unavailable");
    return await runCoreExec(services, request, () => interrupted ? Promise.resolve() : waitForExecRelease());
  } catch (error) {
    process.exitCode = EXEC_FAILURE_EXIT_CODE;
    throw error;
  } finally {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
    // Hold the signals until cleanup ends. With no listener a repeated signal ends the process at once, without an 'exit' event, so neither this
    // cleanup nor the sandbox runtime's exit handler (whose own signal reset this host claimed) would release the runtime.
    const onSignalDuringShutdown = () => { process.stderr.write("headless: shutdown already in progress\n"); };
    process.on("SIGINT", onSignalDuringShutdown);
    process.on("SIGTERM", onSignalDuringShutdown);
    try {
      runShutdownHooks();
      const outcome = services
        ? await runAppShutdownCleanup({ reason: "before-quit", exitOnTimeout: false })
        : await runIncompleteBootShutdown(host);
      if (outcome === "failed" || outcome === "timed-out") process.exitCode = EXEC_FAILURE_EXIT_CODE;
      core?.conversationSurfaceRuntime.sharedProjection.stop();
    } finally {
      process.removeListener("SIGINT", onSignalDuringShutdown);
      process.removeListener("SIGTERM", onSignalDuringShutdown);
    }
  }
}

/**
 * The process entry: run {@link main} and exit with its code. Called once by
 * `headless.ts` after the runtime identity is configured; importing this
 * module runs nothing, so `main` can be driven under test.
 */
export function runHeadlessHost(): void {
  // Node ends with code 0 once nothing holds its loop, and a start may await what holds nothing: an unref'ed worker, Atomics.waitAsync.
  const hold = setInterval(() => {}, 2 ** 31 - 1);
  const onOpenExit = (code: number): void => {
    if (code !== 0) return;
    process.exitCode = EXEC_FAILURE_EXIT_CODE;
    process.stderr.write("headless: the process ended before the host had finished\n");
  };
  process.once("exit", onOpenExit);
  main().finally(() => {
    clearInterval(hold);
    process.removeListener("exit", onOpenExit);
  }).then((code) => {
    process.exit(typeof process.exitCode === "number" && process.exitCode !== 0 ? process.exitCode : code);
  }, (error: unknown) => {
    const message = errorMessage(error);
    process.stderr.write(`headless: ${message}\n`);
    process.exit(error instanceof AveHomeConfigurationNotOwnerError || message === "host-already-running" ? EXEC_LOCKED_EXIT_CODE : EXEC_FAILURE_EXIT_CODE);
  });
}
