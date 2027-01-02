// Revalidate renderer proposals with the boot resolver and persist in the tailnet namespace; settings cannot grant this authority.
import { createSerialQueue } from "../lib/serial-queue.js";
import { EndedNotSavedError } from "../shared/ended-not-saved.js";
import { resolveTailnetObserverApply } from "./tailnet-observer-apply.js";
import type { TailnetSharing } from "./tailnet-sharing-host.js";
import { assertTailnetListenerPortAllowed } from "../permissions/tailnet-listener-policy.js";
import {
  chooseObserverPort,
  configureTailscaleServe,
  getTailnetObserverRuntimeState,
  closeTailnetObserverListener,
  IMPLICIT_TAILNET_OBSERVER_PORT,
  isTailnetOwnDeviceAdmissionEnabled,
  loadTailnetObserverConfig,
  probeTailscaleEnvironment,
  readTailnetObserverConfigFile,
  reduceTailnetObserverCapabilities,
  restartTailnetObserverServer,
  setTailnetOwnDeviceAdmission,
  tailnetObserverEnableOverride,
  tailnetWebOriginFor,
  tailscaleServeCommandText,
  writeTailnetObserverConfigFile,
  type TailnetObserverConfigFile,
  type TailnetObserverResolution,
  type TailscaleEnvironment,
} from "./tailnet-surface-server.js";
import {
  isTailnetWatchOnly,
  DEFAULT_TAILNET_OBSERVER_PORT,
  type TailnetGuidedSetupResult,
  type TailnetObserverApplyStatus,
  type TailnetObserverConfigView,
  type TailnetObserverSnapshot,
  type TailnetServeResult,
  type TailscaleEnvironmentView,
} from "../shared/tailnet-observer-config.js";

export interface TailnetObserverConfigService {
  snapshot(): Promise<TailnetObserverSnapshot>;
  apply(config: TailnetObserverConfigView): Promise<TailnetObserverApplyStatus>;
  // Run the Serve command the owner has just been shown and approved.
  configureServe(): Promise<TailnetServeResult>;
  // Derive the recommended port and web origin from host state rather than asking the owner.
  guidedSetup(): Promise<TailnetGuidedSetupResult>;
  // Admit — or stop admitting — this desktop's own Tailscale account without an approval click, taking back what a previous admission granted.
  setOwnDeviceAdmission(enabled: boolean): Promise<void>;
}

export interface TailnetObserverConfigServiceOptions {
  // Boot already knows whether paired-sharing setup failed; it cannot be re-derived.
  readonly sharing: Pick<TailnetSharing, "start" | "end" | "failed">;
  // @internal deterministic injection for tests.
  readonly readConfigFile?: () => Promise<TailnetObserverConfigFile | null>;
  // @internal deterministic injection for tests.
  readonly writeConfigFile?: (file: TailnetObserverConfigFile) => Promise<void>;
  // @internal deterministic injection for tests.
  readonly env?: NodeJS.ProcessEnv;
  // @internal deterministic injection for tests.
  readonly runtimeState?: typeof getTailnetObserverRuntimeState;
  // @internal deterministic injection for tests.
  readonly probeEnvironment?: () => Promise<TailscaleEnvironment>;
  // @internal deterministic injection for tests.
  readonly restartListener?: (mode?: "apply") => Promise<unknown>;
  // @internal deterministic injection for tests.
  readonly closeListener?: () => Promise<void>;
  // @internal deterministic injection for tests.
  readonly runServe?: typeof configureTailscaleServe;
  // @internal deterministic injection for tests.
  readonly choosePort?: typeof chooseObserverPort;
  // @internal deterministic injection for tests.
  readonly readOwnDeviceAdmission?: () => Promise<boolean | null>;
  // @internal deterministic injection for tests.
  readonly writeOwnDeviceAdmission?: (enabled: boolean) => Promise<void>;
}

function observerDraftPort(file: TailnetObserverConfigFile | null, env: NodeJS.ProcessEnv): number {
  const inForce = file?.enabled === true || tailnetObserverEnableOverride(env) === true;
  return file?.port ?? (inForce ? IMPLICIT_TAILNET_OBSERVER_PORT : DEFAULT_TAILNET_OBSERVER_PORT);
}

// Display saved settings with a port for the draft.
function savedView(file: TailnetObserverConfigFile | null, port: number): TailnetObserverConfigView {
  return Object.freeze({
    enabled: file?.enabled === true,
    authorization: file?.authorization ?? { kind: "tailnet-identity" as const },
    port,
    controllerEnabled: file?.controllerEnabled === true,
    pairedSharingEnabled: file?.pairedSharingEnabled === true,
    webEnabled: file?.webEnabled === true,
    webOrigin: file?.webOrigin ?? "",
  });
}

// The resolved configuration as a view. A resolution of `null` is not an absence of information — it is the observer being OFF — so it flattens to a
// disabled view rather than to nothing.
function effectiveView(
  resolution: TailnetObserverResolution,
  saved: TailnetObserverConfigView,
): TailnetObserverConfigView {
  const config = resolution.config;
  if (config === null) {
    return Object.freeze({ ...saved, enabled: false });
  }
  return Object.freeze({
    enabled: true,
    authorization: config.authorization,
    port: config.port,
    controllerEnabled: config.controllerEnabled,
    pairedSharingEnabled: config.pairedSharingEnabled,
    webEnabled: config.webOrigin !== undefined,
    webOrigin: config.webOrigin ?? "",
  });
}

// Persist only chosen values. webOrigin is the desktop’s reported DNS identity or what was saved of it before, never a retyped renderer value.
function proposalToFile(
  config: TailnetObserverConfigView,
  webOrigin: string | null,
): TailnetObserverConfigFile {
  if (config.enabled && config.webEnabled && webOrigin === null) {
    throw new Error("tailnet-web-origin-underivable");
  }
  const web = config.webEnabled && webOrigin !== null
    ? { webEnabled: true, webOrigin }
    : {};
  return {
    ...(config.enabled ? { enabled: true } : {}),
    // Authorization is always a chosen value, never a negative: the form has no "no boundary" position, so persisting it is persisting what was picked.
    authorization: config.authorization,
    port: config.port,
    ...(config.controllerEnabled ? { controllerEnabled: true } : {}),
    ...(config.pairedSharingEnabled ? { pairedSharingEnabled: true } : {}),
    ...web,
  };
}

// Drop the CLI path: the renderer sees the command, never a bare binary path.
function environmentView(environment: TailscaleEnvironment): TailscaleEnvironmentView {
  return Object.freeze({
    state: environment.state,
    login: environment.login,
    dnsName: environment.dnsName,
    tailnetName: environment.tailnetName,
    serveConfigured: environment.serveConfigured,
    serveTargetPort: environment.serveTargetPort,
    detail: environment.detail,
  });
}

function serveFailure(error: string, output: string | null): TailnetServeResult {
  return Object.freeze({ ok: false as const, error, output });
}

function guidedFailure(error: string, output: string | null = null): TailnetGuidedSetupResult {
  return Object.freeze({ ok: false as const, error, output });
}

// Return recognized resolver codes or a generic host-fault code; never expose raw errors.
function guidedErrorCode(err: unknown): string {
  const code = err instanceof Error ? err.message : "";
  return /^[a-z0-9-]+$/.test(code) ? code : "tailnet-observer-write-failed";
}

// A phone that finishes guided setup can send messages and answer cards. A computer set up while that was off keeps it off until the owner turns it on.
function recommendedConfig(port: number, file: TailnetObserverConfigFile | null): TailnetObserverConfigView {
  return Object.freeze({
    enabled: true,
    authorization: { kind: "tailnet-identity" as const },
    port,
    controllerEnabled: !isTailnetWatchOnly(savedView(file, port)),
    pairedSharingEnabled: true,
    webEnabled: true,
    webOrigin: "",
  });
}

export function createTailnetObserverConfigService(
  options: TailnetObserverConfigServiceOptions,
): TailnetObserverConfigService {
  const env = options.env ?? process.env;
  const readConfigFile = options.readConfigFile ?? (() => readTailnetObserverConfigFile());
  const writeConfigFile = options.writeConfigFile
    ?? ((file: TailnetObserverConfigFile) => writeTailnetObserverConfigFile(file));
  const runtimeState = options.runtimeState ?? getTailnetObserverRuntimeState;
  const probeEnvironment = options.probeEnvironment ?? (() => probeTailscaleEnvironment());
  const restartListener = options.restartListener ?? restartTailnetObserverServer;
  const closeListener = options.closeListener ?? closeTailnetObserverListener;
  const runServe = options.runServe ?? configureTailscaleServe;
  const choosePort = options.choosePort ?? chooseObserverPort;
  const readOwnDeviceAdmission = options.readOwnDeviceAdmission
    ?? (() => isTailnetOwnDeviceAdmissionEnabled());
  const writeOwnDeviceAdmission = options.writeOwnDeviceAdmission
    ?? ((enabled: boolean) => setTailnetOwnDeviceAdmission(enabled));

  const inTurn = createSerialQueue();
  let presses = 0;
  /** Counted when the person presses, before anything that waits. */
  const press = () => {
    const mine = ++presses;
    return () => mine !== presses;
  };

  function statusOf(file: TailnetObserverConfigFile | null, port: number | null, startupFailed = false): TailnetObserverApplyStatus {
    const { listeningPort, portBlock, lastStartError } = runtimeState();
    return resolveTailnetObserverApply(file?.enabled === true, tailnetObserverEnableOverride(env), port, {
      boundPort: listeningPort, startupFailed, portBlock, lastStartError,
    }).status;
  }

  /** What is in force once the presses that overtook this one are through. */
  const statusNow = () => inTurn(async () => {
    const file = await readConfigFile();
    const { config } = await loadTailnetObserverConfig({ env, readConfigFile: async () => file });
    return statusOf(file, config?.port ?? null);
  });

  /** Null: a later press overtook this one, so it saved nothing and ended what it had started. Switching off is always carried out. */
  async function saveAndRestart(
    file: TailnetObserverConfigFile,
    mode: "apply" | "guided",
    isOvertaken: () => boolean,
  ): Promise<TailnetObserverApplyStatus | null> {
    const enableOverride = tailnetObserverEnableOverride(env);
    const { config } = await loadTailnetObserverConfig({ env, readConfigFile: async () => file });
    const reduceOnly = mode === "apply" && config !== null && file.enabled !== true && enableOverride === true;
    if (config && !reduceOnly) await assertTailnetListenerPortAllowed(config.port);
    const paired = config?.pairedSharingEnabled === true;
    const starts = paired && !reduceOnly;
    if (starts && isOvertaken()) return null;
    // Before saving, so that a start that fails leaves the switch as it was.
    const startedNow = starts && await options.sharing.start();
    if (starts && isOvertaken()) {
      if (startedNow) await options.sharing.end();
      return null;
    }
    try {
      await writeConfigFile(file);
    } catch (error) {
      if (startedNow) await options.sharing.end();
      // Switching it off holds for this run even when it cannot be saved; the failure is still the answer.
      if (config !== null) throw error;
      await closeListener();
      await options.sharing.end();
      throw new EndedNotSavedError(error);
    }
    let startupFailed = false;
    if (reduceOnly) await reduceTailnetObserverCapabilities(config);
    else startupFailed = await restartListener(mode === "apply" ? "apply" : undefined) === "startup-failed";
    // After the listener let go of it.
    if (!paired) await options.sharing.end();

    return statusOf(file, config?.port ?? null, startupFailed);
  }

  const service: TailnetObserverConfigService = Object.freeze({
    async snapshot(): Promise<TailnetObserverSnapshot> {
      // A damaged file is reported, not thrown. Throwing left the section with a Refresh button and no draft, so the one action that would have fixed it —
      // saving a good configuration over the bad bytes — was unreachable.
      let file: TailnetObserverConfigFile | null = null;
      let configFileError: string | null = null;
      try {
        file = await readConfigFile();
      } catch (err) {
        configFileError = err instanceof Error && /^[a-z0-9-]+$/.test(err.message)
          ? err.message
          : "tailnet-observer-config-file-unreadable";
      }
      const resolution = await loadTailnetObserverConfig({
        env,
        readConfigFile: async () => file,
      });
      const saved = savedView(file, observerDraftPort(file, env));
      const effective = effectiveView(resolution, saved);
      const environment = await probeEnvironment();
      const ownDeviceAdmission = await readOwnDeviceAdmission();
      const state = runtimeState();
      const derivedWebOrigin = tailnetWebOriginFor(environment.dnsName);
      const verifiedWebOrigin = state.listeningPort !== null
        && environment.privateServePort === state.listeningPort
        && state.activeConfig?.webOrigin === derivedWebOrigin
        ? derivedWebOrigin : null;
      return Object.freeze({
        saved,
        effective,
        provenance: resolution.provenance,
        listeningPort: state.listeningPort,
        lastStartError: state.lastStartError,
        portBlock: state.portBlock,
        pairedSharingBootstrapFailed: options.sharing.failed(),
        ownDeviceAdmission,
        environment: environmentView(environment),
        derivedWebOrigin,
        verifiedWebOrigin,
        serveCommand: environment.cliPath === null || state.listeningPort === null
          ? null
          : tailscaleServeCommandText(environment.cliPath, state.listeningPort),
        configFileError,
      });
    },

    async apply(config: TailnetObserverConfigView) {
      const isOvertaken = press();
      // Switching off asks Tailscale nothing: it has to work in every state of it.
      if (!config.enabled) {
        const off = await inTurn(async () => {
          const webOrigin = config.webEnabled ? (await readConfigFile().catch(() => null))?.webOrigin : undefined;
          return saveAndRestart(proposalToFile(config, webOrigin ?? null), "apply", isOvertaken);
        });
        return off ?? statusNow();
      }
      const webOrigin = config.webEnabled ? tailnetWebOriginFor((await probeEnvironment()).dnsName) : null;
      const file = proposalToFile(config, webOrigin);
      return await inTurn(() => saveAndRestart(file, "apply", isOvertaken)) ?? statusNow();
    },

    // No restart: the listener reads this policy per request, so a running remote session is not dropped to change who may skip an approval click.
    setOwnDeviceAdmission(enabled: boolean): Promise<void> {
      return writeOwnDeviceAdmission(enabled);
    },

    async configureServe(): Promise<TailnetServeResult> {
      const { listeningPort } = runtimeState();
      if (listeningPort === null) return serveFailure("tailnet-serve-not-listening", null);
      const environment = await probeEnvironment();
      if (environment.state !== "ready" || environment.cliPath === null) {
        return serveFailure("tailnet-serve-tailscale-" + environment.state, environment.detail);
      }
      if (environment.dnsName === null) {
        return serveFailure("tailnet-serve-magic-dns-missing", null);
      }
      const outcome = await runServe({ cliPath: environment.cliPath, port: listeningPort });
      if (!outcome.ok) {
        return serveFailure("tailnet-serve-" + outcome.reason, outcome.output);
      }
      return Object.freeze({ ok: true as const, url: "https://" + environment.dnsName + "/" });
    },

    async guidedSetup(): Promise<TailnetGuidedSetupResult> {
      const isOvertaken = press();
      const enableOverride = tailnetObserverEnableOverride(env);
      if (enableOverride === false) return guidedFailure("tailnet-serve-not-listening");
      const environment = await probeEnvironment();
      // Only `ready` can be set up. Every other state needs an action outside this app — install, sign in, start the daemon — and the surface that asked for
      // this already knows the sentence for each one.
      if (environment.state !== "ready") {
        return guidedFailure("tailnet-guided-setup-not-ready");
      }

      // A damaged file is not a reason to refuse: this writes a whole configuration over it, which is the same recovery the manual form offers, so there is
      // nothing in the old bytes worth failing for.
      let file: TailnetObserverConfigFile | null = null;
      try {
        file = await readConfigFile();
      } catch {
        file = null;
      }

      const preferred = observerDraftPort(file, env);
      try {
        const port = await choosePort(preferred, {
          explicit: file?.port !== undefined,
          listeningPort: runtimeState().listeningPort,
        });
        if (port === null) return guidedFailure("tailnet-guided-setup-port-unavailable");
        const proposal = proposalToFile(recommendedConfig(port, file), tailnetWebOriginFor(environment.dnsName));
        await inTurn(() => saveAndRestart(proposal, "guided", isOvertaken));
        if (isOvertaken()) await inTurn.flush();
      } catch (err) {
        return guidedFailure(guidedErrorCode(err));
      }

      const { listeningPort: port } = runtimeState();
      if (port === null) return guidedFailure("tailnet-serve-not-listening");

      // Serve already pointing at this exact port is the finished state, not a reason to run a command: re-running it is harmless but asks Tailscale for a
      // certificate the owner may not be able to obtain.
      let serve: "configured" | "already-configured" = "already-configured";
      if (!(environment.serveConfigured && environment.serveTargetPort === port)) {
        const outcome = await service.configureServe();
        if (!outcome.ok) return guidedFailure(outcome.error, outcome.output);
        serve = "configured";
      }
      // Switched off while Tailscale was asked.
      if (runtimeState().listeningPort !== port) return guidedFailure("tailnet-serve-not-listening");

      const snapshot = await service.snapshot();
      return Object.freeze({
        ok: true as const,
        snapshot,
        webOrigin: snapshot.derivedWebOrigin,
        port,
        serve,
      });
    },
  });

  return service;
}
