import { logPermissionEvent } from "../lib/permission-log.js";
import type { MainWindow } from "./main-window-host.js";
// Start no listener or discovery write unless an independently opted-in route family has a handler. A fresh per-boot bearer is never logged; discovery
// uses openFeatureNamespace and the local OS user boundary.
import { createHash, randomBytes } from "node:crypto";
import { retainedSessionLock } from "../shared/ave-home-configuration-access.js";
import { sessionCore } from "./session-runtime.js";
import { join } from "node:path";

import type { AppServices } from "../boot.js";
import type { SettingsService } from "../data/settings-store.js";
import { resolveEnvBackedBoolean } from "../shared/env-backed-settings.js";
import type { IpcDeps } from "../ipc/types.js";
import {
  createConversationCommandPort,
  type ConversationCommandPort,
} from "./conversation-command-port.js";
import {
  createConversationSurfaceRuntime,
  type ConversationSurfaceRuntime,
} from "../engine/conversation-surface-runtime.js";
import { createLocalApi, type ExternalMutationApprover } from "../api/local-api.js";
import type { AppCommandSettingsPort } from "../api/app-command-runner.js";
import { sanitizeAppCommandCaller, sanitizeDisplayText, type AppCommandCaller } from "../contract/app-commands.js";
import type {
  AppCommandCard,
  AppCommandCardApprover,
  AppCommandCardConsequence,
  AppCommandCardTarget,
  AppCommandMutationPort,
} from "../api/app-command-cards.js";
import { t } from "../i18n/index.js";
import { issueAppControlCardMark } from "../permissions/app-control-card-mark.js";
import { formatRelativeSessionTime } from "../shared/format-time.js";
import type { A2AHttpRouter } from "../api/a2a-router.js";
import { A2A_PROTOCOL_VERSION } from "../shared/a2a-wire.js";
import {
  startLocalApiHttpServer,
  type LocalApiHttpServer,
  type LoopbackRouteFamilies,
} from "../api/http-server.js";
import { createPlatformConversationLegacyStreamAdapter } from "../api/platform-conversation-legacy-adapter.js";
import type { ApprovalGate } from "../permissions/approval-gate.js";
import {
  buildSingleFlightAgentActionApprover,
  type AgentActionApprover,
} from "../permissions/agent-action-approver.js";
import { openFeatureNamespace, writeAuthorityFileAtomicAtPathIf } from "./storage/feature-namespace.js";
import { bindAveHomeAuthority } from "../shared/ave-home-authority.js";
import { createLogger } from "../lib/logger.js";
import { errorMessage } from "../shared/error-message.js";

const log = createLogger("local-api");

import { LOCAL_API_FEATURE, LOCAL_API_INFO_FILE, type LocalApiServerInfoFile } from "../shared/local-api-discovery.js";

export { LOCAL_API_FEATURE, LOCAL_API_INFO_FILE, type LocalApiServerInfoFile };

// Blank discovery atomically on stop so stale bearer/port data cannot survive; the namespace exposes atomic writes rather than deletion.
const LOCAL_API_TOMBSTONE: LocalApiServerInfoFile = { port: 0, secret: "", pid: 0 };

// Module-level handle to the running server (C17 shared-handle pattern).
let runningServer: LocalApiHttpServer | null = null;
let bootRouteFamilies: Readonly<LoopbackRouteFamilies> | undefined;
let bootA2ARuntime: Promise<A2ARouterRuntime | null> | undefined;
let initializedA2ARuntime: A2ARouterRuntime | null | undefined;
let bootAgentActionApprover: AgentActionApprover | undefined;
let bootAgentActionApproverInitialized = false;
let bootStartPromise: Promise<{ port: number } | null> | undefined;
let cancelBootStart: (() => void) | undefined;
let stopPromise: Promise<void> | undefined;
let lifecycleGeneration = 0;
let stopped = false;
let disposedA2ARuntimes = new WeakSet<object>();

const START_CANCELLED: unique symbol = Symbol("start-cancelled");

export interface A2ARouterRuntime {
  router: A2AHttpRouter;
  discovery: {
    protocolVersion: string;
    agentCardPaths: readonly string[];
  };
  dispose?: () => void | Promise<void>;
}

interface A2ARouterFactoryContext {
  approveAgentAction: AgentActionApprover | undefined;
}

type A2ARouterFactoryResult = A2AHttpRouter | A2ARouterRuntime | null;

type A2ARouterFactory = (
  context: A2ARouterFactoryContext,
) => A2ARouterFactoryResult | Promise<A2ARouterFactoryResult>;

export function resolveLoopbackRouteFamilies(
  settingsService: SettingsService,
  env: NodeJS.ProcessEnv = process.env,
): Readonly<LoopbackRouteFamilies> {
  // The environment registry owns precedence; this gate separately requires literal true so malformed settings fail closed.
  return Object.freeze({
    localApi: resolveEnvBackedBoolean(
      "system.localApiServer",
      settingsService.get("system").localApiServer === true,
      env,
      false,
    ),
    a2a: resolveEnvBackedBoolean(
      "features.a2aLoopbackServer",
      settingsService.get("features")?.a2aLoopbackServer === true,
      env,
      false,
    ),
  });
}

// Is the opt-in local API server enabled? True when the user turned it on in Settings OR the environment sets `AVE_LOCAL_API=1`. Fail-closed: anything
// else (undefined flag, malformed env) is OFF.
export function isLocalApiEnabled(
  settingsService: SettingsService,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return resolveLoopbackRouteFamilies(settingsService, env).localApi;
}

// Is the independently opt-in A2A loopback family enabled for this boot?
export function isA2ALoopbackEnabled(
  settingsService: SettingsService,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return resolveLoopbackRouteFamilies(settingsService, env).a2a;
}

function logA2ARouteDisabled(reason: "initialization-failed" | "no-routable-handler"): void {
  logPermissionEvent("local_agent_request_refused", { sessionId: "a2a-loopback", reasonCode: reason }, "warn");
}

function normalizeA2ARouterRuntime(result: A2ARouterFactoryResult): A2ARouterRuntime | null {
  if (!result) return null;
  const router = "router" in result ? result.router : result;
  if (router.handlerIds.length === 0) return null;
  const agentCardPaths = router.handlerIds.map(
    (id) => `/a2a/${id}/.well-known/agent-card.json`,
  );
  if ("router" in result) {
    if (
      result.discovery.protocolVersion !== A2A_PROTOCOL_VERSION
      || result.discovery.agentCardPaths.length !== agentCardPaths.length
      || result.discovery.agentCardPaths.some((path, index) => path !== agentCardPaths[index])
    ) {
      throw new Error("a2a-runtime-discovery-mismatch");
    }
    return result;
  }
  return {
    router,
    discovery: {
      protocolVersion: A2A_PROTOCOL_VERSION,
      agentCardPaths,
    },
  };
}

async function disposeA2ARuntime(runtime: A2ARouterRuntime | null): Promise<void> {
  if (!runtime || disposedA2ARuntimes.has(runtime)) return;
  disposedA2ARuntimes.add(runtime);
  try {
    await runtime.dispose?.();
  } catch {
    // Auxiliary runtime cleanup failure must not block app shutdown.
  }
}

async function invalidateA2ARuntime(runtime: A2ARouterRuntime | null): Promise<void> {
  if (!runtime) return;
  await disposeA2ARuntime(runtime);
  if (initializedA2ARuntime === runtime) initializedA2ARuntime = undefined;
  bootA2ARuntime = undefined;
}

async function initializeA2ARouter(
  factory: A2ARouterFactory | undefined,
  emit: (message: string) => void,
  approveAgentAction: AgentActionApprover | undefined,
): Promise<A2ARouterRuntime | null> {
  bootA2ARuntime ??= (async () => {
    if (!factory) {
      logA2ARouteDisabled("no-routable-handler");
      emit("[a2a] no routable handlers; route family disabled for this boot");
      return null;
    }
    try {
      const produced = await factory({ approveAgentAction });
      let runtime: A2ARouterRuntime | null;
      try {
        runtime = normalizeA2ARouterRuntime(produced);
      } catch (error) {
        if (produced && "router" in produced) await disposeA2ARuntime(produced);
        throw error;
      }
      if (runtime) return runtime;
      if (produced && "router" in produced) await disposeA2ARuntime(produced);
      logA2ARouteDisabled("no-routable-handler");
      emit("[a2a] no routable handlers; route family disabled for this boot");
      return null;
    } catch {
      logA2ARouteDisabled("initialization-failed");
      emit("[a2a] initialization failed; route family disabled for this boot");
      return null;
    }
  })();
  const runtime = await bootA2ARuntime;
  initializedA2ARuntime = runtime;
  return runtime;
}

// External mutations use the live agent-action ApprovalGate; absent gates, timeouts, errors, and non-allow choices deny.
// Never persist rememberPattern here: every allow choice grants one mutation only.
// Allow one pending prompt per server approver and refuse concurrent asks to prevent attention flooding.
export function buildExternalMutationApprover(
  approvalGate: ApprovalGate | undefined,
  emit: (message: string) => void,
): ExternalMutationApprover | undefined {
  const approve = buildLoopbackAgentActionApprover(approvalGate, emit);
  return buildExternalMutationApproverFromAgentAction(approve);
}

function buildLoopbackAgentActionApprover(
  approvalGate: ApprovalGate | undefined,
  emit: (message: string) => void,
): AgentActionApprover | undefined {
  return buildSingleFlightAgentActionApprover(approvalGate, {
    onConcurrent: ({ toolName, trustOrigin }) => {
      emit(
        `[local-api] external mutation approval already pending — denying concurrent request channel=${toolName} origin=${trustOrigin}`,
      );
    },
    onError: ({ toolName, trustOrigin }) => {
      emit(
        `[local-api] external-mutation approval errored channel=${toolName} origin=${trustOrigin} → denied`,
      );
    },
  });
}

function getBootAgentActionApprover(
  approvalGate: ApprovalGate | undefined,
  emit: (message: string) => void,
): AgentActionApprover | undefined {
  if (!bootAgentActionApproverInitialized) {
    bootAgentActionApprover = buildLoopbackAgentActionApprover(approvalGate, emit);
    bootAgentActionApproverInitialized = true;
  }
  return bootAgentActionApprover;
}

// The caller's name and task are its own claim: the card says so, and never treats them as who is asking. Each claim is
// shown as one quoted, escaped string (sanitized again here, whoever built the caller), so quotes or controls inside it
// cannot end the quotation and make the rest read as Ave's own words.
function externalRequesterLabel(raw: AppCommandCaller | undefined): string {
  const caller = sanitizeAppCommandCaller(raw);
  const via = caller?.via === "mcp" ? "an MCP client" : caller?.via === "sdk" ? "the SDK" : "the CLI/API";
  const claims = [
    caller?.claimedAgent ? `claiming to be ${JSON.stringify(caller.claimedAgent)}` : undefined,
    caller?.claimedTitle ? `for ${JSON.stringify(caller.claimedTitle)}` : undefined,
  ].filter(Boolean);
  return `An external caller (${[via, ...claims].join(", ")})`;
}

/**
 * One value on a card, quoted: a title or label can be renamed from outside, so it is shown as data, never as Ave's words.
 * The cleaned text has no controls and no double quotes left (they become '), so nothing inside can end the quotation, and a
 * Windows path keeps single backslashes.
 */
function quotedCardText(value: string, max = CARD_TEXT_MAX): string {
  return `"${(sanitizeDisplayText(value, max) ?? "").replaceAll('"', "'")}"`;
}

/** Where the request came from, in a fixed short form: the caller's claims are left to {@link cardCallerClaims}. */
function cardOutsideMarker(caller: AppCommandCaller | undefined): string {
  const via = t(caller?.via === "mcp" ? "appCommandCard.viaMcp" : caller?.via === "sdk" ? "appCommandCard.viaSdk" : "appCommandCard.viaCli");
  return t("appCommandCard.outsideRequest", { via });
}

/** The caller's own claims, quoted like any other value and marked unverified; empty when there are none. */
function cardCallerClaims(caller: AppCommandCaller | undefined): string {
  const claims = [
    caller?.claimedAgent ? t("appCommandCard.claimingToBe", { agent: quotedCardText(caller.claimedAgent) }) : undefined,
    caller?.claimedTitle ? t("appCommandCard.forTask", { title: quotedCardText(caller.claimedTitle) }) : undefined,
  ].filter(Boolean);
  return claims.length > 0 ? t("appCommandCard.callerClaims", { details: claims.join(", ") }) : "";
}

const CARD_TEXT_MAX = 120;
const CARD_PATH_MAX = 1024;

/** The card's display targets, cleaned the same way as the reason text. */
function cardTargets(targets: readonly AppCommandCardTarget[]): AppCommandCardTarget[] {
  const clean = (value: string, max = CARD_TEXT_MAX) => sanitizeDisplayText(value, max) ?? "";
  return targets.map((target) => {
    if ("id" in target) return { id: target.id, title: clean(target.title), modifiedAt: target.modifiedAt };
    if ("root" in target) return { root: clean(target.root, CARD_PATH_MAX), label: clean(target.label) };
    return { plugin: clean(target.plugin), name: clean(target.name) };
  });
}

// The summary line shows only its start: the headline names the first target, shortened, and the full list comes last.
const SUMMARY_TARGETS = 5;
const SUMMARY_TARGET_TEXT_MAX = 40;

function cardTargetText(target: AppCommandCardTarget): string {
  if ("id" in target) {
    const time = formatRelativeSessionTime(target.modifiedAt, t);
    return `${quotedCardText(target.title, SUMMARY_TARGET_TEXT_MAX)} (${t("appCommandCard.lastActive", { time })})`;
  }
  if ("root" in target) return `${quotedCardText(target.label, SUMMARY_TARGET_TEXT_MAX)} (${quotedCardText(target.root, CARD_PATH_MAX)})`;
  return `${quotedCardText(target.name, SUMMARY_TARGET_TEXT_MAX)} (${quotedCardText(target.plugin)})`;
}

function cardTargetsText(targets: readonly AppCommandCardTarget[]): string {
  const shown = targets.slice(0, SUMMARY_TARGETS).map(cardTargetText);
  const more = targets.length - shown.length;
  return t("appCommandCard.targets", { list: more > 0 ? `${shown.join(", ")} ${t("appCommandCard.moreTargets", { count: more })}` : shown.join(", ") });
}

function cardHeadline(card: AppCommandCard): string {
  const first = card.targets[0];
  const target = !first ? "" : quotedCardText("id" in first ? first.title : "root" in first ? first.label : first.name, SUMMARY_TARGET_TEXT_MAX);
  switch (card.consequence.kind) {
    case "archive-conversation":
      return t("appCommandCard.archiveConversation", { target });
    case "delete-conversations":
      return card.targets.length === 1
        ? t("appCommandCard.deleteConversation", { target })
        : t("appCommandCard.deleteConversations", { count: card.targets.length, target });
    case "archive-project":
      return t("appCommandCard.archiveProject", { target });
    case "remove-project":
      return t("appCommandCard.removeProject", { target });
    case "disable-plugin":
      return t("appCommandCard.disablePlugin", { target });
    case "uninstall-plugin":
      return t("appCommandCard.uninstallPlugin", { target });
  }
}

function cardConsequenceText(consequence: AppCommandCardConsequence): string {
  switch (consequence.kind) {
    case "archive-conversation":
    case "archive-project":
      return t("appCommandCard.archiveRestorable");
    case "delete-conversations": {
      const undone = t("appCommandCard.deleteCannotBeUndone");
      if (consequence.linkedSchedules === 0) return undone;
      const schedules = consequence.deleteSchedules ? "appCommandCard.schedulesDeleted" : "appCommandCard.schedulesKept";
      return `${undone} ${t(schedules, { count: consequence.linkedSchedules })}`;
    }
    case "remove-project":
      return t("appCommandCard.removeProjectEnds", { ...consequence.counts });
    case "disable-plugin":
      return t("appCommandCard.disablePluginEffect");
    case "uninstall-plugin":
      return t("appCommandCard.uninstallPluginEffect");
  }
}

/**
 * The card for one risky app-control command: the host's target and what the command ends, that it came from outside,
 * then the caller's quoted claims and the full target list. The display `args` carries every target; nothing the caller
 * sent reaches the card but the command id and its quoted claims.
 */
export function appCommandCardRequest(card: AppCommandCard, caller: AppCommandCaller | undefined): { args: unknown; reason: string } {
  const consequence = cardConsequenceText(card.consequence);
  const claimed = sanitizeAppCommandCaller(caller);
  return {
    args: { command: card.command, targets: cardTargets(card.targets), consequence },
    reason: [
      cardHeadline(card),
      consequence,
      cardOutsideMarker(claimed),
      cardCallerClaims(claimed),
      cardTargetsText(card.targets),
    ].filter(Boolean).join(" "),
  };
}

/** The boot approver, for the risky app-control commands: one host-built card, this time only, also answerable on the Tailnet owner page. */
export function buildAppCommandCardApprover(approve: AgentActionApprover | undefined): AppCommandCardApprover | undefined {
  if (!approve) return undefined;
  return ({ card, origin, caller, signal }) => {
    const { args, reason } = appCommandCardRequest(card, caller);
    return approve({
      toolName: card.command, args, reason, trustOrigin: origin, appControlCard: issueAppControlCardMark(), ...(signal ? { abortSignal: signal } : {}),
    });
  };
}

function buildExternalMutationApproverFromAgentAction(
  approve: AgentActionApprover | undefined,
): ExternalMutationApprover | undefined {
  if (!approve) return undefined;

  return ({ channel, args, origin, caller, signal }) => approve({
    toolName: channel,
    args,
    reason: `${externalRequesterLabel(caller)} requested a permission-mode change. Do you want to allow it?`,
    trustOrigin: origin,
    ...(signal ? { abortSignal: signal } : {}),
  });
}

// A disabled gate opens no socket and writes no state; repeated starts return the existing server.
interface LocalApiStartInput {
  services: AppServices;
  getMainWindow: () => MainWindow | null;
  getAppWindows: () => Array<MainWindow | null | undefined>;
  conversationSurfaceRuntime?: ConversationSurfaceRuntime;
  createA2ARouter?: A2ARouterFactory;
  log?: (message: string) => void;
  conversationCommandPort?: ConversationCommandPort;
  /** The desktop Settings pipeline for the app-control API; the headless host has none. */
  settings?: AppCommandSettingsPort;
  /** The desktop cores behind the risky app-control rows, bound to this server's deps; the headless host has none. */
  mutations?: (ipc: IpcDeps) => AppCommandMutationPort;
}

function bindLoopbackOwner() {
  const core = sessionCore();
  if (!core) return;
  const profile = core.profileSignal;
  profile.throwIfAborted();
  const closed = new AbortController();
  const reader = retainedSessionLock();
  const signal = AbortSignal.any([profile, reader, closed.signal]);
  const digest = (token: string) => createHash("sha256").update(token, "ascii").digest("hex");
  let registered: string | undefined;
  return {
    signal,
    profile,
    async open(token: string) {
      const value = digest(token);
      if (!await core.localApi("open", value, profile)) throw new Error("Local API registration refused");
      registered = value;
    },
    authorize: (token: string) => core.localApi("check", digest(token), profile),
    async close() {
      closed.abort();
      const value = registered;
      registered = undefined;
      if (value && !profile.aborted) {
        try {
          if (!await core.localApi("close", value, profile)) log.warn("Local API retirement not confirmed");
        } catch { log.warn("Local API owner unavailable during shutdown"); }
      }
    },
    async restored(cancel?: Promise<void>) {
      if (reader.aborted) return false;
      // Startup must finish before a user can send input. Only a previously
      // published listener can wait indefinitely for that input.
      let restored: boolean;
      if (cancel) {
        const stop = new AbortController();
        void cancel.then(() => stop.abort());
        restored = await core.listenerRestored(AbortSignal.any([reader, stop.signal]));
      } else {
        restored = await core.profileRestored();
      }
      return restored && !reader.aborted && reader === retainedSessionLock()
        && core === sessionCore()
        && core.profileSignal !== profile && !core.profileSignal.aborted;
    },
  };
}

function bindLoopbackApproval(approve: AgentActionApprover, signal: AbortSignal): AgentActionApprover {
  return async (request) => {
    const abortSignal = request.abortSignal ? AbortSignal.any([request.abortSignal, signal]) : signal;
    if (abortSignal.aborted) return { approved: false, outcome: "cancelled" };
    const result = await approve({ ...request, abortSignal });
    return abortSignal.aborted ? { approved: false, outcome: "cancelled" } : result;
  };
}

async function startLocalApiServerForBoot(
  input: LocalApiStartInput,
  generation: number,
  cancellation: Promise<void>,
  resuming: boolean,
): Promise<{ port: number } | null> {
  bootRouteFamilies ??= resolveLoopbackRouteFamilies(input.services.settingsService);
  if (!bootRouteFamilies.localApi && !bootRouteFamilies.a2a) return null;

  let owner = bindLoopbackOwner();
  for (;;) {
    // A replacement can disappear between registering a key and publishing
    // the listener. Only the process supervisor can supply another epoch.
    try {
      const result = await openLoopback(input, generation, cancellation, bootRouteFamilies, owner);
      if (result || !owner?.profile.aborted) return result;
    } catch (error) {
      if (!owner?.profile.aborted) throw error;
    }
    if (stopped || generation !== lifecycleGeneration) return null;
    if (!await Promise.race([owner.restored(resuming ? cancellation : undefined), cancellation.then(() => false)])) return null;
    if (stopped || generation !== lifecycleGeneration) return null;
    owner = bindLoopbackOwner();
    if (!owner) return null;
  }
}

async function openLoopback(
  input: LocalApiStartInput,
  generation: number,
  cancellation: Promise<void>,
  families: Readonly<LoopbackRouteFamilies>,
  owner: ReturnType<typeof bindLoopbackOwner>,
): Promise<{ port: number } | null> {
  const {
    services, getMainWindow, getAppWindows,
    conversationSurfaceRuntime: suppliedSurfaceRuntime,
    conversationCommandPort: suppliedConversationCommandPort,
  } = input;
  const emit = input.log ?? ((m: string) => log.info(m));

  const discovery = openFeatureNamespace(LOCAL_API_FEATURE, undefined, { role: "ordinary" });
  const discoveryPath = join(discovery.dir, LOCAL_API_INFO_FILE);
  const admitListen = process.platform === "win32" ? bindAveHomeAuthority(discoveryPath) : undefined;
  admitListen?.();
  const gate = getBootAgentActionApprover(services.approvalGate, emit);
  const approveAgentAction = gate && owner ? bindLoopbackApproval(gate, owner.signal) : gate;
  const conversationSurfaceRuntime = suppliedSurfaceRuntime ?? createConversationSurfaceRuntime();
  conversationSurfaceRuntime.activity.bindSessionTransitionGuard(
    () => services.conversationLoop.isSessionTransitioning?.() ?? false,
    (notify) => services.conversationLoop.onSessionTransitionSettled?.(notify) ?? (() => undefined),
  );
  const a2aRuntime = families.a2a
    ? await Promise.race([
      initializeA2ARouter(input.createA2ARouter, emit, approveAgentAction),
      cancellation.then((): typeof START_CANCELLED => START_CANCELLED),
    ])
    : null;
  if (a2aRuntime === START_CANCELLED) return null;
  if (generation !== lifecycleGeneration) {
    await invalidateA2ARuntime(a2aRuntime);
    return null;
  }
  const activeRouteFamilies = Object.freeze({
    localApi: families.localApi,
    a2a: a2aRuntime !== null,
  });
  if (!activeRouteFamilies.localApi && !activeRouteFamilies.a2a) {
    return null;
  }

  let server: LocalApiHttpServer;
  let secret = "";
  try {
    // Same DI bag the IPC registrars receive (see registerIpcHandlers).
    const ipc: IpcDeps = {
      ...services,
      getMainWindow,
      getAppWindows,
      conversationSurfaceRuntime,
    };

    // SSE is a compatibility adapter over the same Runtime Electron publishes to; it no longer owns a second stream id or turn lease.
    const broadcaster = createPlatformConversationLegacyStreamAdapter(
      conversationSurfaceRuntime.timeline,
    );
    const conversationCommandPort = suppliedConversationCommandPort
      ?? createConversationCommandPort(ipc, conversationSurfaceRuntime);

    // #1409 approval-mediated external-mutation gate. Undefined when no ApprovalGate is available → the dispatcher keeps its fail-closed default.
    const externalMutationApprover = buildExternalMutationApproverFromAgentAction(
      approveAgentAction,
    );
    const approve = buildAppCommandCardApprover(approveAgentAction);
    const api = createLocalApi({
      ipc,
      conversationCommandPort,
      externalMutationApprover,
      ...(input.settings ? { settings: input.settings } : {}),
      ...(input.mutations ? { mutations: input.mutations(ipc) } : {}),
      ...(approve ? { approve } : {}),
    });

    // Fresh per-boot bearer secret (64 hex chars). Never logged.
    secret = randomBytes(32).toString("hex");
    if (owner) {
      await owner.open(secret);
      owner.signal.throwIfAborted();
      if (generation !== lifecycleGeneration) {
        await owner.close();
        await invalidateA2ARuntime(a2aRuntime);
        return null;
      }
    }

    // Port 0 → OS-assigned ephemeral loopback port; the actual value is read back.
    const listener = await startLocalApiHttpServer({
      api,
      secret: owner ? "" : secret,
      ...(owner && { owner }),
      broadcaster,
      a2aRouter: a2aRuntime?.router,
      routeFamilies: activeRouteFamilies,
      admitListen,
      // Do NOT forward the secret into the transport log — startLocalApiHttpServer is documented to never receive it, and this callback only sees benign
      // dispatch/routing diagnostics.
      log: (message: string) => emit(`[local-api] ${message}`),
    });
    server = owner ? {
      port: listener.port,
      async close() {
        try { await listener.close(); } finally { await owner.close(); }
      },
    } : listener;
  } catch (error) {
    if (owner) await owner.close();
    await invalidateA2ARuntime(a2aRuntime);
    throw error;
  }
  if (generation !== lifecycleGeneration) {
    try {
      await server.close();
    } finally {
      await invalidateA2ARuntime(a2aRuntime);
    }
    return null;
  }
  if (!admitListen) runningServer = server;

  // Persist discovery info AFTER listen succeeds so the file never points at a dead port for this boot. 0o600 file mode (via openFeatureNamespace) is the
  // protection model for this capability token — same as an SSH key.
  const info: LocalApiServerInfoFile = {
    port: server.port,
    secret,
    pid: process.pid,
    ...(a2aRuntime
      ? {
          a2a: {
            protocolVersion: a2aRuntime.discovery.protocolVersion,
            agentCardPaths: [...a2aRuntime.discovery.agentCardPaths],
          },
        }
      : {}),
  };
  let discoveryPublished = false;
  try {
    if (admitListen) {
      await writeAuthorityFileAtomicAtPathIf(discoveryPath, `${JSON.stringify(info, null, 2)}\n`,
        () => generation === lifecycleGeneration && !owner?.signal.aborted,
        () => {
          discoveryPublished = true;
          runningServer = server;
        });
    } else {
      // Discovery is regenerated at every boot. Never preserve a damaged bearer in a recovery copy.
      await discovery.writeJson(LOCAL_API_INFO_FILE, info, { policy: "cache" });
      discoveryPublished = true;
    }
  } catch (err) {
    if (runningServer === server) runningServer = null;
    try {
      await server.close();
    } finally {
      await invalidateA2ARuntime(a2aRuntime);
    }
    if (!admitListen || discoveryPublished) await tombstoneDiscoveryFile();
    throw err;
  }

  if (generation !== lifecycleGeneration || owner?.signal.aborted) {
    if (runningServer === server || !discoveryPublished) {
      if (runningServer === server) runningServer = null;
      try {
        await server.close();
      } finally {
        await invalidateA2ARuntime(a2aRuntime);
      }
    } else {
      await invalidateA2ARuntime(a2aRuntime);
    }
    if (discoveryPublished) await tombstoneDiscoveryFile();
    return null;
  }

  if (owner) owner.signal.addEventListener("abort", () => {
    if (runningServer !== server || stopped || generation !== lifecycleGeneration) return;
    runningServer = null;
    // Retire connections and handlers before publishing a fresh endpoint.
    // Only the service is restarted. Requests and approvals are never replayed.
    void startLoopback(input, async (cancel) => {
      try {
        await closeAndTombstone(server);
      } finally {
        await invalidateA2ARuntime(a2aRuntime);
      }
      if (stopped || generation !== lifecycleGeneration) return false;
      if (!await Promise.race([owner.restored(cancel), cancel.then(() => false)])) return false;
      admitListen?.();
      return true;
    }).catch(() => log.warn("Local API could not resume after profile loss"));
  }, { once: true });

  emit(`[local-api] listening on 127.0.0.1:${server.port}`);
  return { port: server.port };
}

export async function maybeStartLocalApiServer(
  input: LocalApiStartInput,
): Promise<{ port: number } | null> {
  if (stopped) return null;
  if (stopPromise) {
    await stopPromise;
    return null;
  }
  if (bootStartPromise) return await bootStartPromise;
  if (runningServer) return { port: runningServer.port };

  return startLoopback(input);
}

async function startLoopback(
  input: LocalApiStartInput,
  resume?: (cancel: Promise<void>) => Promise<boolean>,
): Promise<{ port: number } | null> {
  let cancel!: () => void;
  const cancellation = new Promise<void>((resolve) => {
    cancel = resolve;
  });
  const generation = lifecycleGeneration;
  const start = () => startLocalApiServerForBoot(input, generation, cancellation, !!resume);
  const pending = resume
    ? resume(cancellation).then(ok => ok && !stopped && generation === lifecycleGeneration ? start() : null)
    : start();
  bootStartPromise = pending;
  cancelBootStart = cancel;
  try {
    return await pending;
  } finally {
    if (bootStartPromise === pending) bootStartPromise = undefined;
    if (cancelBootStart === cancel) cancelBootStart = undefined;
  }
}

async function tombstoneDiscoveryFile(): Promise<void> {
  try {
    await openFeatureNamespace(LOCAL_API_FEATURE, undefined, { role: "ordinary" }).writeJson(
      LOCAL_API_INFO_FILE,
      LOCAL_API_TOMBSTONE,
      { policy: "cache" },
    );
  } catch (err) {
    log.warn(
      "failed to blank local-api discovery file: %s",
      errorMessage(err),
    );
  }
}

async function closeAndTombstone(server: LocalApiHttpServer): Promise<void> {
  await server.close();
  await tombstoneDiscoveryFile();
}

// Close streams and idle sockets before blanking discovery; repeated stops are safe, including disabled boots.
async function stopLocalApiServerForShutdown(): Promise<void> {
  stopped = true;
  lifecycleGeneration += 1;
  const pending = bootStartPromise;
  cancelBootStart?.();
  const server = runningServer;
  runningServer = null;
  try {
    if (server) {
      await closeAndTombstone(server);
    }
    if (pending) {
      await pending.catch(() => undefined);
    }
    const lateServer = runningServer;
    if (lateServer) {
      runningServer = null;
      await closeAndTombstone(lateServer);
    }
  } finally {
    await disposeA2ARuntime(initializedA2ARuntime ?? null);
    void bootA2ARuntime?.then(disposeA2ARuntime, () => undefined);
  }
}

export function stopLocalApiServer(): Promise<void> {
  if (stopPromise) return stopPromise;
  const operation = stopLocalApiServerForShutdown();
  const tracked = operation.finally(() => {
    if (stopPromise === tracked) stopPromise = undefined;
  });
  stopPromise = tracked;
  return tracked;
}

// @internal Test-only module-state reset; production boot snapshots never reset.
export function resetLocalApiServerForTests(): void {
  if (process.env.NODE_ENV !== "test") {
    throw new Error("local-api-server-test-reset-outside-test");
  }
  if (runningServer || bootStartPromise || stopPromise) {
    throw new Error("local-api-server-test-reset-while-active");
  }
  bootRouteFamilies = undefined;
  bootA2ARuntime = undefined;
  initializedA2ARuntime = undefined;
  bootAgentActionApprover = undefined;
  bootAgentActionApproverInitialized = false;
  disposedA2ARuntimes = new WeakSet<object>();
  lifecycleGeneration += 1;
  stopped = false;
}
