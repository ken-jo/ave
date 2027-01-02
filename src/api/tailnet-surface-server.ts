import { TAILNET_PAGE_BASE_STYLE } from "./tailnet-page-colours.js";
import { sessionTurnOwnerPaused } from "../shared/ave-home-configuration-access.js";
import { reserveTailnetListenerPort } from "../shared/tailnet-listener-port.js";
import { MAX_FREE_TEXT_LENGTH } from "../shared/ask-user-question-limits.js";
import { assertTailnetListenerPortAllowed } from "../permissions/tailnet-listener-policy.js";
import { TAILNET_OUTPUT_CARD_HEADER, TAILNET_WORK_DECISION_CAPABILITY, TAILNET_WORK_DECISION_PATH, type TailnetWorkDecisionRequest, type TailnetWorkDecisionResponse, type TailnetWorkReview, type TailnetWorkReviewSnapshot } from "../shared/tailnet-work-decisions.js";
import type { RemoteWorkDecisionEvidence } from "../main/workflow-template-decision.js";
import { parseTailnetWorkDecision } from "./tailnet-work-decision-input.js";
import { WORK_DECISION_AUTHORITY_REVOKED } from "../work-board/work-decision-authority.js";
import { TailnetOwnerIdentityError } from "../main/tailnet-owner-identity.js";
import type { TailnetOwnerIdentityEvidence } from "../main/tailnet-owner-policy.js";
import type { TailnetOwnerIdentityErrorCode } from "../shared/tailnet-sharing.js";
// Loopback observer ingress trusts injected identity headers only at the configured authorization boundary.
// Local processes can forge those headers; network isolation does not replace the local boundary.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo, Socket } from "node:net";
import {
  SHARED_CONVERSATION_PROTOCOL_VERSION,
  type SharedConversationEventEnvelope,
  type SharedConversationProjectionStore,
  type SharedConversationSnapshot,
} from "../engine/shared-conversation-projection.js";
import type {
  TailnetPairedShareAuthorization,
  TailnetPairedShareAuthorizer,
} from "../main/tailnet-paired-share-authorizer.js";
import { isTailnetWebOrigin } from "../shared/tailnet-web-origin.js";
import { isTailnetShareOver, sanitizeTailnetDeviceLabel, TAILNET_DEVICE_LABEL_MAX_LENGTH } from "../shared/tailnet-sharing.js";
import type { TailnetShareActorId } from "../main/tailnet-pairing-share-store.js";
import {
  createTailnetControllerActor,
  type ConversationCommandPort,
} from "../main/conversation-command-port.js";
import type { TailnetControllerReceiptStore } from "./tailnet-controller-receipt-store.js";
import { hasControlChars } from "../shared/display-safe-text.js";
import {
  createTailnetAttachmentStagingStore,
  type TailnetAttachmentStagingStore,
} from "./tailnet-attachment-staging-store.js";
import {
  MAX_SUBSCRIPTION_ATTACHMENT_BYTES,
  MAX_SUBSCRIPTION_PROMPT_ATTACHMENTS,
} from "../main/subscription-attachment-input.js";
import {
  createTailnetWebSessionStore,
  type TailnetWebSessionAuthorization,
  type TailnetWebSessionStore,
} from "./tailnet-web-session-store.js";
import { isRecord } from "../shared/is-record.js";
import { escapeHtml } from "../shared/escape-html.js";
import {
  isTailnetAppCapabilityKey,
  type TailnetAuthorization,
} from "../shared/tailnet-observer-config.js";
import {
  SSE_CONTENT_TYPE,
  SSE_HEARTBEAT_MS,
  SSE_RETRY_MS,
  createSseFrameWriter,
  sendJson as sendJsonResponse,
} from "./http-server.js";
import { UUID_PATTERN } from "../shared/uuid.js";
import { errorMessage } from "../shared/error-message.js";
import { sha256Hex } from "../lib/hex-digest-equal.js";
import type { OwnComputerReceiver } from "../main/own-computer-receiver.js";
import type { AnswerPaired } from "../main/own-computer-tailscale-way.js";
import { REMOTE_ENVIRONMENT_PATH, routeRemoteEnvironment, type RemoteEnvironmentIngress } from "./tailnet-remote-environment.js";
import { OWN_COMPUTER_JOB_MAX_BODY_BYTES, OWN_COMPUTER_JOB_PATH, OWN_COMPUTER_MAX_BODY_BYTES, OWN_COMPUTER_PATH, routeOwnComputer, routeOwnComputerJob } from "./tailnet-own-computers.js";
import { requirePositiveInteger } from "../shared/safe-integer.js";
import type { Locale } from "../i18n/locale.js";
import { loadLocaleMessages, type Messages } from "../i18n/messages/index.js";
import { MAX_PLAN_NOTE_LENGTH } from "../shared/work-board-types.js";
import { nameOutputCardFiles } from "./output-card-args.js";
import { loadTailnetWebMessages, tailnetWebLocale, TAILNET_WORK_REVIEW_SCRIPT, TAILNET_WORK_REVIEW_STYLE } from "./tailnet-web-work-reviews.js";

const LOOPBACK_HOST = "127.0.0.1";
const DEFAULT_SSE_MAX_LIFETIME_MS = 5 * 60_000;
const DEFAULT_MAX_CONNECTIONS = 16;
/** An opened work environment asks about 80 things at once when it starts, and holds calls that wait for an answer. */
const ENVIRONMENT_MAX_CONNECTIONS = 128;
/** Typing in a terminal sends up to 30 requests a second. */
const ENVIRONMENT_MAX_REQUESTS_PER_WINDOW = 6_000;
const MAX_CAPABILITY_HEADER_CHARS = 16 * 1024;
const MAX_COMMAND_BODY_BYTES = 32 * 1024;
const MAX_PAIRING_BODY_BYTES = 4 * 1024;
const MAX_TAILNET_ATTACHMENT_BYTES = MAX_SUBSCRIPTION_ATTACHMENT_BYTES;
const DEFAULT_MAX_REQUESTS_PER_WINDOW = 120;
const DEFAULT_MAX_WEB_READ_REQUESTS_PER_WINDOW = 1_280;
const DEFAULT_REQUEST_WINDOW_MS = 60_000;
const MAX_TRACKED_RATE_IDENTITIES = 128;
const WEB_COOKIE_NAME = "__Host-ave-tailnet-v2";
const WEB_CSRF_HEADER = "x-ave-tailnet-csrf";
const WEB_MAX_COOKIE_CHARS = 4 * 1024;
const TAILNET_ATTACHMENT_SCOPE_HEADER = "x-ave-tailnet-scope";
const WEB_MAX_SESSION_LIFETIME_MS = 60 * 60_000;

interface TailnetControllerOptions {
  readonly commandPort: ConversationCommandPort;
  readonly receiptStore: TailnetControllerReceiptStore;
  readonly attachmentStore?: TailnetAttachmentStagingStore;
}

export interface TailnetPairingOptions {
  claimInvitation(
    code: string,
    actorId: TailnetShareActorId,
    assertIdentity: () => void,
    label?: string,
  ): Promise<{ readonly expiresAt: number } | null>;
  // Pairing and approval are separate states; only state crosses this boundary, while the desktop enforces expiry.
  deviceStatus?(
    login: string,
    actorId: TailnetShareActorId,
    assertIdentity: () => void,
  ): Promise<TailnetPairingDeviceStatus>;
}

export interface TailnetPairingDeviceStatus {
  readonly pairing: "none" | "pending" | "active";
  // Own-account recognition affects presentation only and grants no authority.
  readonly ownDevice: boolean;
}
// Browser access requires paired sharing and same-origin checks; native routes reject browser context.
export type TailnetWorkDecisionHandler = (request: TailnetWorkDecisionRequest, evidence: RemoteWorkDecisionEvidence) => Promise<TailnetWorkDecisionResponse>;
/** Finish a prepared output snapshot synchronously at the response boundary. */
export type TailnetOutputSnapshot = () => Pick<TailnetWorkReviewSnapshot, "outputCards" | "questionCards" | "outputRetries" | "isolationOff">;

interface TailnetWebWorkDecisions {
  readonly decide: TailnetWorkDecisionHandler;
  readonly list?: (evidence: RemoteWorkDecisionEvidence) => Promise<readonly TailnetWorkReview[]>;
  readonly outputSnapshot?: (evidence: RemoteWorkDecisionEvidence) => Promise<TailnetOutputSnapshot | undefined>;
  readonly verifyServeTarget: () => Promise<boolean>;
  readonly receipts: TailnetControllerReceiptStore;
}

export interface TailnetWebOptions {
  readonly origin: string;
  readonly sessions?: TailnetWebSessionStore;
  readonly workDecisions?: TailnetWebWorkDecisions;
}

const ownerAdmittedRequests = new WeakSet<IncomingMessage>();

export interface TailnetSurfaceServerOptions {
  readonly probeOwnerIdentity: () => Promise<TailnetOwnerIdentityEvidence>;
  readonly ownerIdentityError: (login: string, evidence: TailnetOwnerIdentityEvidence) => TailnetOwnerIdentityErrorCode | null;
  readonly refreshOwnerIdentity?: () => Promise<boolean>;
  readonly assertOwnerIdentity?: () => void;
  readonly isControllerCurrent?: () => boolean;
  readonly requestOwnerEvidence?: TailnetOwnerIdentityEvidence;
  /** Must be the literal 127.0.0.1; a Tailnet IP is never a direct bind. */
  readonly host?: string;
  readonly port: number;
  readonly authorization: TailnetAuthorization;
  readonly projectionStore: SharedConversationProjectionStore;
  readonly getCurrentConversationId: () => string;
  readonly isConversationBusy: () => boolean;
  readonly waitingMessages?: (conversationId: string) => TailnetWorkReviewSnapshot["waitingMessages"];
  readonly maxConnections?: number;
  readonly maxStreamLifetimeMs?: number;
  readonly maxRequestsPerWindow?: number;
  readonly maxWebReadRequestsPerWindow?: number;
  readonly requestWindowMs?: number;
  // Conversation commands and work decisions have separate controller entry points.
  readonly controller?: TailnetControllerOptions;
  // Enabling paired sharing disables unpaired native access.
  readonly pairedSharing?: TailnetPairedShareAuthorizer;

  readonly log?: (message: string) => void;
  readonly pairing?: TailnetPairingOptions;
  readonly web?: TailnetWebOptions;
  /** The owner's other computers may pair with this one; needs paired sharing. */
  readonly ownComputers?: OwnComputerReceiver;
  /** Jobs of paired computers; needs `ownComputers`. */
  readonly ownComputerJobs?: AnswerPaired;
  /** Paired computers may open this one as a work environment; needs `ownComputers`. */
  readonly remoteEnvironment?: RemoteEnvironmentIngress;
}

interface TailnetListenerCapabilities {
  controllerEnabled: boolean;
  pairedSharingEnabled: boolean;
  webEnabled: boolean;
}

export interface TailnetSurfaceServer {
  readonly host: "127.0.0.1";
  readonly port: number;
  /** Applies a reduction to this bound listener and invalidates authority issued by removed routes. */
  reduceCapabilities(next: TailnetListenerCapabilities): void;
  close(): Promise<void>;
}

interface TailnetObserverEvent {
  readonly version: typeof SHARED_CONVERSATION_PROTOCOL_VERSION;
  readonly cursor: number;
  readonly emittedAt: number;
  readonly event: SharedConversationEventEnvelope["event"];
  readonly scope: string;
}

interface TailnetObserverSnapshot extends TailnetWorkReviewSnapshot {
  readonly version: typeof SHARED_CONVERSATION_PROTOCOL_VERSION;
  readonly cursor: number;
  readonly updatedAt: number | null;
  readonly busy: boolean;
  readonly awaitingLocalApproval: boolean;
  readonly assistantText: string;
  /** The running turn that this page started; only the page may stop it. */
  readonly ownTurn?: string;
}

interface TailnetObserverScope {
  readonly conversationId: string;
  readonly value: string;
}

type TailnetObserverScopeReader = () => TailnetObserverScope;

type TailnetControllerCommand =
  | {
      readonly id: string;
      readonly type: "conversation.send";
      readonly input: string;
      readonly attachmentIds?: readonly string[];
      readonly scope: string;
    }
  | {
      readonly id: string;
      readonly type: "turn.cancel-own";
      readonly turnId: string;
      readonly scope: string;
    };

type ControllerSubmitResult =
  | "authority-revoked"
  | "accepted"
  | "duplicate"
  | "idempotency-conflict"
  | "waiting"
  | "streaming-active"
  | "attachment-while-running"
  | "queue-full"
  | "command-outcome-unknown"
  | "receipt-unavailable"
  | "session-owner-paused"
  | "idempotency-capacity-reached"
  | "attachment-unavailable"
  | "turn-not-found";

interface TailnetControllerBroker {
  submit(
    command: TailnetControllerCommand,
    privateConversationId: string,
    pairedShare: TailnetPairedShareAuthorization,
    current: () => boolean,
  ): Promise<ControllerSubmitResult>;
  revalidatePairedTurns(): void;
  ownTurn(pairedShare: TailnetPairedShareAuthorization): string | undefined;
}

interface TailnetRequestLimiter {
  // Pin the rate bucket to the socket's first authorized login so rotating header claims cannot mint buckets.
  accept(login: string, socket: Socket): boolean;
}
interface TailnetWebRuntime {
  readonly origin: string;
  readonly sessions: TailnetWebSessionStore;
  readonly workDecisions?: TailnetWebWorkDecisions;
  readonly receiptOwnerId: string;
}

interface TailnetStreamSessionGuard {
  readonly isCurrent: () => boolean;
  readonly checks: Set<() => void>;
}

interface TailnetWebRequestAuthorization {
  readonly login: string;
  readonly cookieToken: string;
  readonly csrfToken: string;
  readonly pairedShare: TailnetPairedShareAuthorization;
  readonly scope: TailnetObserverScope;
  readonly session: TailnetWebSessionAuthorization;
}

type TailnetWebRequiredRole = "observe" | "control" | typeof TAILNET_WORK_DECISION_CAPABILITY;

interface TailnetWebPageState {
  readonly csrfToken: string;
  readonly canControl: boolean;
  readonly locale: Locale;
  readonly messages: Readonly<Record<string, string>>;
}

export function isAuthorizedTailnetObserver(
  headers: IncomingHttpHeaders,
  authorization: TailnetAuthorization,
): boolean {
  return authorizedTailnetLogin(headers, authorization, "observer") !== undefined;
}

export function isAuthorizedTailnetController(
  headers: IncomingHttpHeaders,
  authorization: TailnetAuthorization,
): boolean {
  return authorizedTailnetLogin(headers, authorization, "controller") !== undefined;
}

// Identity mode: the login is checked against this computer's own account, and the paired share decides the rest, approval cards included.
// Capability mode requires every requested role from policy.
function authorizedTailnetLogin(
  headers: IncomingHttpHeaders,
  authorization: TailnetAuthorization,
  role: "observer" | "controller" | "pairing" | typeof TAILNET_WORK_DECISION_CAPABILITY,
): string | undefined {
  const login = singleHeader(headers, "tailscale-user-login");
  if (!isSafeLogin(login)) return undefined;
  if (authorization.kind === "tailnet-identity") return login;
  const expectedAppCapability = authorization.capability;
  const rawCapabilities = singleHeader(headers, "tailscale-app-capabilities");
  if (
    !isTailnetAppCapabilityKey(expectedAppCapability)
    || !rawCapabilities
    || rawCapabilities.length > MAX_CAPABILITY_HEADER_CHARS
  ) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawCapabilities);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || !Object.prototype.hasOwnProperty.call(parsed, expectedAppCapability)) {
    return undefined;
  }
  const grants = parsed[expectedAppCapability];
  if (!Array.isArray(grants)) return undefined;
  const hasRole = (required: typeof role) => grants.some(grant => isRecord(grant) && grant.role === required);
  return hasRole(role) && (role !== TAILNET_WORK_DECISION_CAPABILITY || hasRole("controller")) ? login : undefined;
}
export async function startTailnetSurfaceServer(
  options: TailnetSurfaceServerOptions,
): Promise<TailnetSurfaceServer> {
  const host = options.host ?? LOOPBACK_HOST;
  if (host !== LOOPBACK_HOST) {
    return Promise.reject(new Error("tailnet surface server host must be literal 127.0.0.1"));
  }
  if (!Number.isSafeInteger(options.port) || options.port < 1 || options.port > 65_535) {
    return Promise.reject(new Error("tailnet surface server port must be a nonzero TCP port"));
  }
  await assertTailnetListenerPortAllowed(options.port);
  if (typeof options.probeOwnerIdentity !== "function" || typeof options.ownerIdentityError !== "function" || (options.pairedSharing !== undefined && typeof options.pairedSharing.ownerIdentityError !== "function")) {
    return Promise.reject(new Error("tailnet-owner-identity-policy-unavailable"));
  }
  if (!isValidTailnetAuthorization(options.authorization)) {
    return Promise.reject(new Error("tailnet surface server requires a valid authorization boundary"));
  }
  if (options.controller !== undefined && options.pairedSharing === undefined) {
    return Promise.reject(new Error("tailnet-controller-owner-pairing-required"));
  }
  if (
    options.controller !== undefined &&
    (typeof options.controller.commandPort.submit !== "function"
      || !isTailnetControllerReceiptStore(options.controller.receiptStore)
      || (
        options.controller.attachmentStore !== undefined
        && !isTailnetAttachmentStagingStore(options.controller.attachmentStore)
      ))
  ) {
    return Promise.reject(new Error("tailnet controller requires a reservable conversation command port"));
  }
  if (
    options.pairing !== undefined
    && (options.pairedSharing === undefined || typeof options.pairing.claimInvitation !== "function")
  ) {
    return Promise.reject(new Error("tailnet pairing requires paired sharing and a claim store"));
  }
  if (
    options.web !== undefined
    && (
      options.pairedSharing === undefined
      || !isTailnetWebOrigin(options.web.origin)
      || (options.web.sessions !== undefined && !isTailnetWebSessionStore(options.web.sessions))
    )
  ) {
    return Promise.reject(new Error("tailnet web requires paired sharing, a canonical origin, and a session store"));
  }
  const webRuntime: TailnetWebRuntime | undefined = options.web === undefined
    ? undefined
    : Object.freeze({
        origin: options.web.origin,
        sessions: options.web.sessions ?? createTailnetWebSessionStore(),
        workDecisions: options.web.workDecisions,
        receiptOwnerId: randomUUID(),
      });

  const maxConnections = requirePositiveInteger(options.maxConnections ?? DEFAULT_MAX_CONNECTIONS, `maxConnections must be a positive safe integer.`);
  const maxStreamLifetimeMs = requirePositiveInteger(
    options.maxStreamLifetimeMs ?? DEFAULT_SSE_MAX_LIFETIME_MS,
    `maxStreamLifetimeMs must be a positive safe integer.`,
  );
  const maxRequestsPerWindow = requirePositiveInteger(
    options.maxRequestsPerWindow ?? DEFAULT_MAX_REQUESTS_PER_WINDOW,
    `maxRequestsPerWindow must be a positive safe integer.`,
  );
  const requestWindowMs = requirePositiveInteger(options.requestWindowMs ?? DEFAULT_REQUEST_WINDOW_MS, `requestWindowMs must be a positive safe integer.`);
  const maxWebReadRequestsPerWindow = requirePositiveInteger(
    options.maxWebReadRequestsPerWindow ?? DEFAULT_MAX_WEB_READ_REQUESTS_PER_WINDOW,
    `maxWebReadRequestsPerWindow must be a positive safe integer.`,
  );
  const webReadRequestLimiter = createTailnetRequestLimiter(maxWebReadRequestsPerWindow, requestWindowMs);
  const environmentRequestLimiter = createTailnetRequestLimiter(ENVIRONMENT_MAX_REQUESTS_PER_WINDOW, requestWindowMs);
  const requestLimiter = createTailnetRequestLimiter(maxRequestsPerWindow, requestWindowMs);
  const attachmentStore = options.controller === undefined
    ? undefined
    : options.controller.attachmentStore ?? createTailnetAttachmentStagingStore();
  const controllerBroker = options.controller === undefined
    ? undefined
    : createTailnetControllerBroker(
        options.controller.commandPort,
        options.controller.receiptStore,
        attachmentStore!,
        options.log,
      );
  // Closing a transport must not stop the runtime projection subscription used by other adapters.
  options.projectionStore.start();
  const currentScope = createScopeTracker(options.getCurrentConversationId);

  const liveStreams = new Set<() => void>();
  const pairedShareStreamChecks = new Set<() => void>();
  const webSessionStreamChecks = new Set<() => void>();
  const unsubscribeWebSessions = webRuntime?.sessions.subscribe(() => {
    for (const check of [...webSessionStreamChecks]) check();
  });

  const unsubscribePairedSharing = options.pairedSharing?.subscribe(() => {
    controllerBroker?.revalidatePairedTurns();
    attachmentStore?.discardStale();
    for (const check of [...pairedShareStreamChecks]) check();
  });

  let capabilities: TailnetListenerCapabilities = {
    controllerEnabled: controllerBroker !== undefined || webRuntime?.workDecisions !== undefined,
    pairedSharingEnabled: options.pairedSharing !== undefined,
    webEnabled: webRuntime !== undefined,
  };
  function reduceCapabilities(next: TailnetListenerCapabilities): void {
    const pairedSharingEnabled = capabilities.pairedSharingEnabled && next.pairedSharingEnabled;
    const controllerEnabled = pairedSharingEnabled && capabilities.controllerEnabled && next.controllerEnabled;
    const webEnabled = pairedSharingEnabled && capabilities.webEnabled && next.webEnabled;
    if (pairedSharingEnabled === capabilities.pairedSharingEnabled && controllerEnabled === capabilities.controllerEnabled && webEnabled === capabilities.webEnabled) return;
    capabilities = { pairedSharingEnabled, controllerEnabled, webEnabled };
    if (!pairedSharingEnabled) options.remoteEnvironment?.admission.close();
    if (!webEnabled) webRuntime?.sessions.clear();
    if (!controllerEnabled) attachmentStore?.clear();
    controllerBroker?.revalidatePairedTurns();
    for (const check of [...pairedShareStreamChecks]) check();
  }

  const server: Server = createServer((req, res) => {
    void route(
      req,
      res,
      options,
      liveStreams,
      pairedShareStreamChecks,
      webSessionStreamChecks,
      maxConnections,
      maxStreamLifetimeMs,
      currentScope,
      controllerBroker,
      attachmentStore,
      requestLimiter,
      webReadRequestLimiter,
      environmentRequestLimiter,
      webRuntime,
      () => capabilities,
    ).catch((error) => {
      if (error instanceof TailnetOwnerIdentityError && !res.headersSent) { sendJson(res, 403, { ok: false, error: error.code }); return; }
      options.log?.(`tailnet observer routing error: ${errorMessage(error)}`);
      if (!res.headersSent) {
        sendJson(res, 500, { ok: false, error: "internal-error" });
      } else if (!res.destroyed) {
        res.end();
      }
    });
  });
  server.maxConnections = maxConnections + DEFAULT_MAX_CONNECTIONS + (options.remoteEnvironment === undefined ? 0 : ENVIRONMENT_MAX_CONNECTIONS);
  server.headersTimeout = 10_000;
  server.requestTimeout = 60_000;
  server.keepAliveTimeout = 5_000;

  return new Promise<TailnetSurfaceServer>((resolve, reject) => {
    let settled = false;
    let closing: Promise<void> | undefined;
    let releasePort: (() => void) | undefined;
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      server.removeListener("error", onError);
      if (server.listening) server.close();
      else releasePort?.();
      unsubscribePairedSharing?.();
      unsubscribeWebSessions?.();
      reject(error);
    };
    const onError = (error: Error) => fail(error);
    server.on("error", onError);
    try {
      releasePort = reserveTailnetListenerPort(options.port);
    } catch (error) {
      fail(error instanceof Error ? error : new Error("Tailnet listener port reservation failed"));
      return;
    }
    server.once("close", releasePort);
    server.listen(options.port, host, () => {
      if (settled) return;
      const boundPort = (server.address() as AddressInfo | null)?.port;
      if (boundPort !== options.port) {
        fail(new Error("tailnet surface server bound an unexpected port"));
        return;
      }
      settled = true;
      server.removeListener("error", onError);
      options.log?.(`tailnet observer listening on ${LOOPBACK_HOST}:${boundPort}`);
      resolve({
        host: LOOPBACK_HOST,
        port: boundPort,
        reduceCapabilities,
        close: () => {
          closing ??= new Promise<void>((resolveClose, rejectClose) => {
            reduceCapabilities({ controllerEnabled: false, pairedSharingEnabled: false, webEnabled: false });
            for (const endStream of [...liveStreams]) endStream();
            unsubscribePairedSharing?.();
            unsubscribeWebSessions?.();
            server.closeAllConnections();
            server.close((error) => {
              if (!error || (error as NodeJS.ErrnoException).code === "ERR_SERVER_NOT_RUNNING") {
                resolveClose();
                return;
              }
              rejectClose(error);
            });
          });
          return closing;
        },
      });
    });
  });
}

async function route(
  req: IncomingMessage,
  res: ServerResponse,
  options: TailnetSurfaceServerOptions,
  liveStreams: Set<() => void>,
  pairedShareStreamChecks: Set<() => void>,
  webSessionStreamChecks: Set<() => void>,
  maxConnections: number,
  maxStreamLifetimeMs: number,
  currentScope: TailnetObserverScopeReader,
  controllerBroker: TailnetControllerBroker | undefined,
  attachmentStore: TailnetAttachmentStagingStore | undefined,
  requestLimiter: TailnetRequestLimiter,
  webReadRequestLimiter: TailnetRequestLimiter,
  environmentRequestLimiter: TailnetRequestLimiter,
  web: TailnetWebRuntime | undefined,
  capabilities: () => TailnetListenerCapabilities,
): Promise<void> {
  const url = new URL(req.url ?? "/", "http://tailnet-observer.invalid");
  const path = url.pathname;
  const method = req.method ?? "GET";
  const observerRoute = path === "/tailnet/v1/status"
    || path === "/tailnet/v1/conversation/snapshot"
    || path === "/tailnet/v1/conversation/events";
  const controllerRoute = path === "/tailnet/v1/commands";
  const attachmentRoute = path === "/tailnet/v3/attachments";
  const pairingRoute = path === "/tailnet/v2/pairing/claim";
  const pairingEnabled = pairingRoute && capabilities().pairedSharingEnabled && options.pairing !== undefined && options.pairedSharing !== undefined;
  const ownComputerJobRoute = options.ownComputerJobs !== undefined && path.startsWith(OWN_COMPUTER_JOB_PATH);
  const ownComputerRoute = ownComputerJobRoute || path.startsWith(OWN_COMPUTER_PATH);
  const environmentRoute = options.remoteEnvironment !== undefined && path.startsWith(REMOTE_ENVIRONMENT_PATH);
  const webDocumentRoute = path === "/tailnet/v2/web" || path === "/";
  const webSnapshotRoute = path === "/tailnet/v2/web/snapshot";
  const webEventsRoute = path === "/tailnet/v2/web/events";
  const webCommandRoute = path === "/tailnet/v2/web/commands";
  const webWorkDecisionRoute = path === TAILNET_WORK_DECISION_PATH;
  const webAttachmentRoute = path === "/tailnet/v3/web/attachments";
  const webLogoutRoute = path === "/tailnet/v2/web/logout";
  const webPairingClaimRoute = path === "/tailnet/v2/web/pairing/claim";
  const webRoute = webDocumentRoute || webSnapshotRoute || webEventsRoute || webCommandRoute
    || webAttachmentRoute || webLogoutRoute || webPairingClaimRoute || webWorkDecisionRoute;
  const isControllerCurrent = () => capabilities().controllerEnabled && (!webRoute || capabilities().webEnabled);
  const controllerRequest = controllerRoute || attachmentRoute || webCommandRoute || webAttachmentRoute || webWorkDecisionRoute;
  const isCurrent = () => (!webRoute || capabilities().webEnabled)
    && (!controllerRequest || isControllerCurrent())
    && (options.pairedSharing === undefined || capabilities().pairedSharingEnabled);
  if (!capabilities().controllerEnabled) {
    controllerBroker = undefined;
    attachmentStore = undefined;
    if (web?.workDecisions) web = { ...web, workDecisions: undefined };
  }
  if (!capabilities().webEnabled) web = undefined;
  if (
    !observerRoute
    && !(controllerRoute && controllerBroker)
    && !(attachmentRoute && controllerBroker && attachmentStore)
    && !pairingEnabled
    && !((ownComputerRoute || environmentRoute) && options.ownComputers !== undefined && options.pairedSharing !== undefined && capabilities().pairedSharingEnabled)
    && !(webRoute && web !== undefined)
  ) {
    // Drain unknown writes before replying so they cannot occupy bounded sockets until timeout.
    if (method !== "GET") req.resume();
    sendJson(res, 404, { ok: false, error: "not-found" });
    return;
  }
  if (!webRoute && !environmentRoute && isTailnetNativeBrowserRequest(req.headers)) {
    req.resume();
    sendJson(res, 403, { ok: false, error: pairingRoute ? "browser-pairing-not-ready" : controllerRoute || attachmentRoute ? "browser-controller-not-ready" : "browser-observer-not-ready" });
    return;
  }
  const role = webWorkDecisionRoute ? TAILNET_WORK_DECISION_CAPABILITY
    : controllerRoute || attachmentRoute || webCommandRoute || webAttachmentRoute ? "controller"
    : pairingRoute || webPairingClaimRoute || ownComputerRoute || environmentRoute ? "pairing" : "observer";
  const authenticatedLogin = authorizedTailnetLogin(req.headers, options.authorization, role) ?? (webDocumentRoute ? authorizedTailnetLogin(req.headers, options.authorization, "pairing") : undefined);
  if (authenticatedLogin !== undefined && (!controllerRequest || isControllerCurrent())) {
    const admissionLimiter = environmentRoute ? environmentRequestLimiter : webSnapshotRoute || webEventsRoute ? webReadRequestLimiter : requestLimiter;
    if (!admissionLimiter.accept(authenticatedLogin, req.socket)) {
      if (method !== "GET") req.resume();
      sendJson(res, 429, { ok: false, error: "tailnet-rate-limited" });
      return;
    }
    const policy = options;
    const evidence = await policy.probeOwnerIdentity();
    const identityError = (observation: TailnetOwnerIdentityEvidence) => isCurrent()
      ? policy.ownerIdentityError(authenticatedLogin, observation) : "tailnet-owner-identity-unavailable";
    const error = identityError(evidence);
    if (error !== null) {
      if (error === "tailnet-owner-identity-unavailable" && webDocumentRoute && web !== undefined
        && await trySendTailnetWebReconnectDocument(req, res, web)) return;
      if (method !== "GET") req.resume();
      sendJson(res, 403, { ok: false, error, message: error === "tailnet-owner-identity-unavailable" ? "This desktop cannot verify its local account. Remote access is suspended." : "Remote access is limited to the account signed in on this desktop." });
      return;
    }
    ownerAdmittedRequests.add(req);
    const assertIdentity = (): void => { const error = identityError(evidence); if (error !== null) throw new TailnetOwnerIdentityError(error); };
    const authorizer = options.pairedSharing;
    const pairing = options.pairing;
    options = { ...options, assertOwnerIdentity: assertIdentity, requestOwnerEvidence: evidence, isControllerCurrent,
      ...(authorizer === undefined ? {} : { pairedSharing: {
        ...authorizer,
        actorIdFor: login => { assertIdentity(); return authorizer.actorIdFor(login); },
        authorize: (login, conversationId, required) => {
          const live = () => isCurrent() && (required !== "control" || isControllerCurrent());
          const share = live() ? authorizer.authorize(login, conversationId, required, evidence) : null;
          return share === null ? null : { ...share, pairedShareGuard: {
            isCurrent: binding => live() && share.pairedShareGuard.isCurrent(binding),
            refreshCurrent: async binding => live() && await share.pairedShareGuard.refreshCurrent(binding) && live(),
          } };
        },
      } }),
      ...(pairing === undefined ? {} : { pairing: { ...pairing,
        claimInvitation: async (code, actorId, _guard, label) => { assertIdentity(); const result = await (label === undefined ? pairing.claimInvitation(code, actorId, assertIdentity) : pairing.claimInvitation(code, actorId, assertIdentity, label)); assertIdentity(); return result; },
        ...(pairing.deviceStatus === undefined ? {} : { deviceStatus: async (login: string, actorId: TailnetShareActorId) => { assertIdentity(); const result = await pairing.deviceStatus!(login, actorId, assertIdentity); assertIdentity(); return result; } }),
      } }),
      refreshOwnerIdentity: async () => isCurrent() && identityError(await policy.probeOwnerIdentity()) === null,
    };
  }
  if (webRoute && web !== undefined) {
    await routeTailnetWeb(
      req,
      res,
      url,
      path,
      options,
      web,
      currentScope,
      controllerBroker,
      attachmentStore,
      webReadRequestLimiter,
      requestLimiter,
      liveStreams,
      pairedShareStreamChecks,
      webSessionStreamChecks,
      maxConnections,
      maxStreamLifetimeMs,
    );
    return;
  }

  const { ownComputers, pairedSharing, remoteEnvironment } = options;
  if (environmentRoute && remoteEnvironment && pairedSharing) {
    const actorId = authenticatedLogin === undefined ? null : pairedSharing.actorIdFor(authenticatedLogin);
    if (actorId === null) {
      req.resume();
      sendJson(res, 401, { ok: false, error: "unauthorized" });
      return;
    }
    await routeRemoteEnvironment(req, res, { url, actorId, ingress: remoteEnvironment, assertIdentity: requestOwnerGuard(options), sendJson });
    return;
  }
  if (ownComputerRoute && ownComputers && pairedSharing) {
    const login = authenticatedLogin;
    const cardRead = ownComputerJobRoute && method === "GET";
    if (method !== "POST" && !cardRead || login === undefined) {
      req.resume();
      sendJson(res, login === undefined ? 401 : 405, { ok: false, error: login === undefined ? "unauthorized" : "method-not-allowed" });
      return;
    }
    const body = cardRead ? { ok: true as const, value: undefined }
      : await readTailnetJsonBody(req, ownComputerJobRoute ? OWN_COMPUTER_JOB_MAX_BODY_BYTES : OWN_COMPUTER_MAX_BODY_BYTES);
    if (!body.ok) {
      sendJson(res, body.status, { ok: false, error: "bad-request" });
      return;
    }
    const actorId = pairedSharing.actorIdFor(login);
    if (actorId === null) throw new TailnetOwnerIdentityError("tailnet-owner-identity-unavailable");
    const request = { path, body: body.value, actorId, receiver: ownComputers, assertIdentity: requestOwnerGuard(options), sendJson,
      ...(remoteEnvironment ? { environmentTicket: remoteEnvironment.ticket } : {}) };
    if (ownComputerJobRoute && options.ownComputerJobs) await routeOwnComputerJob(req, res, { ...request, answer: options.ownComputerJobs });
    else await routeOwnComputer(req, res, request);
    return;
  }

  if (pairingRoute) {
    await routePairingClaim(req, res, options, requestLimiter);
    return;
  }
  if (controllerRoute) {
    await routeControllerCommand(req, res, options, currentScope, controllerBroker!, requestLimiter);
    return;
  }
  if (attachmentRoute) {
    await routeTailnetAttachmentUpload(
      req,
      res,
      options,
      currentScope,
      attachmentStore!,
      requestLimiter,
    );
    return;
  }
  // Native endpoints reject browsers; browser access requires the session and CSRF boundary.
  if (isTailnetNativeBrowserRequest(req.headers)) {
    req.resume();
    sendJson(res, 403, { ok: false, error: "browser-observer-not-ready" });
    return;
  }

  if (method !== "GET") {
    sendJson(res, 405, { ok: false, error: "method-not-allowed" });
    return;
  }
  if (hasRequestBody(req)) {
    res.setHeader("connection", "close");
    req.resume();
    sendJson(res, 400, { ok: false, error: "request-body-not-allowed" });
    return;
  }
  const login = authorizedTailnetLogin(req.headers, options.authorization, "observer");
  if (login === undefined) {
    sendJson(res, 401, { ok: false, error: "unauthorized" });
    return;
  }
  if (!ownerAdmittedRequests.has(req) && !requestLimiter.accept(login, req.socket)) {
    sendJson(res, 429, { ok: false, error: "tailnet-rate-limited" });
    return;
  }

  const scope = currentScope();
  const conversationId = scope.conversationId;
  const pairedShare = resolvePairedShare(options, login, conversationId, "observe");
  if (pairedShare === null) {
    sendJson(res, 403, { ok: false, error: "pairing-share-required" });
    return;
  }

  const busy = options.isConversationBusy();
  if (path === "/tailnet/v1/status") {
    const snapshot = options.projectionStore.snapshot(conversationId, { busy });
    sendJson(res, 200, {
      ok: true,
      protocolVersion: SHARED_CONVERSATION_PROTOCOL_VERSION,
      mode: "observer",
      conversation: {
        scope: scope.value,
        cursor: snapshot.cursor,
        busy: snapshot.busy,
        awaitingLocalApproval: snapshot.awaitingLocalApproval,
      },
    });
    return;
  }
  if (path === "/tailnet/v1/conversation/snapshot") {
    sendJson(res, 200, {
      ok: true,
      snapshot: toTailnetObserverSnapshot(options.projectionStore.snapshot(conversationId, { busy }), scope.value),
    });
    return;
  }

  const afterCursor = resolveAfterCursor(url.searchParams.get("afterCursor"), singleHeader(req.headers, "last-event-id"));
  const requestedScope = parseScope(url.searchParams.get("scope"));
  if (afterCursor === "invalid" || requestedScope === "invalid") {
    sendJson(res, 400, { ok: false, error: "invalid-after-cursor" });
    return;
  }
  if (afterCursor !== undefined && requestedScope === undefined) {
    sendSnapshotRequired(res, scope.value, options.projectionStore.snapshot(conversationId, { busy }).cursor);
    return;
  }
  if (requestedScope !== undefined && requestedScope !== scope.value) {
    sendSnapshotRequired(res, scope.value, options.projectionStore.snapshot(conversationId, { busy }).cursor);
    return;
  }
  if (liveStreams.size >= maxConnections) {
    sendJson(res, 429, { ok: false, error: "observer-capacity-reached" });
    return;
  }
  handleEvents(
    req,
    res,
    options.projectionStore,
    conversationId,
    afterCursor,
    liveStreams,
    pairedShare,
    pairedShareStreamChecks,
    scope,
    currentScope,
    maxStreamLifetimeMs,
    undefined, "reauthorize", options.refreshOwnerIdentity,
  );
}
async function routeTailnetWeb(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  path: string,
  options: TailnetSurfaceServerOptions,
  web: TailnetWebRuntime,
  currentScope: TailnetObserverScopeReader,
  controllerBroker: TailnetControllerBroker | undefined,
  attachmentStore: TailnetAttachmentStagingStore | undefined,
  webReadRequestLimiter: TailnetRequestLimiter,
  mutationRequestLimiter: TailnetRequestLimiter,
  liveStreams: Set<() => void>,
  pairedShareStreamChecks: Set<() => void>,
  webSessionStreamChecks: Set<() => void>,
  maxConnections: number,
  maxStreamLifetimeMs: number,
): Promise<void> {
  if (path === "/tailnet/v2/web" || path === "/") {
    try {
      await routeTailnetWebDocument(req, res, options, web, currentScope, controllerBroker, mutationRequestLimiter);
    } catch (error) {
      if (!(error instanceof TailnetOwnerIdentityError) || error.code !== "tailnet-owner-identity-unavailable"
        || !await trySendTailnetWebReconnectDocument(req, res, web)) throw error;
    }
    return;
  }
  if (path === "/tailnet/v2/web/pairing/claim") {
    await routeTailnetWebPairingClaim(req, res, options, web, mutationRequestLimiter);
    return;
  }
  if (path === "/tailnet/v2/web/snapshot") {
    await routeTailnetWebSnapshot(req, res, options, web, currentScope, webReadRequestLimiter, controllerBroker);
    return;
  }
  if (path === "/tailnet/v2/web/events") {
    routeTailnetWebEvents(
      req,
      res,
      url,
      options,
      web,
      currentScope,
      webReadRequestLimiter,
      liveStreams,
      pairedShareStreamChecks,
      webSessionStreamChecks,
      maxConnections,
      maxStreamLifetimeMs,
    );
    return;
  }
  if (path === TAILNET_WORK_DECISION_PATH) {
    await routeTailnetWebWorkDecision(req, res, options, web, currentScope, mutationRequestLimiter);
    return;
  }
  if (path === "/tailnet/v2/web/commands") {
    if (controllerBroker === undefined) {
      req.resume();
      sendTailnetWebJson(res, web, 404, { ok: false, error: "controller-disabled" });
      return;
    }
    await routeTailnetWebCommand(
      req,
      res,
      options,
      web,
      currentScope,
      controllerBroker,
      mutationRequestLimiter,
    );
    return;
  }
  if (path === "/tailnet/v3/web/attachments") {
    if (attachmentStore === undefined) {
      req.resume();
      sendTailnetWebJson(res, web, 404, { ok: false, error: "controller-disabled" });
      return;
    }
    await routeTailnetWebAttachmentUpload(
      req,
      res,
      options,
      web,
      currentScope,
      attachmentStore,
      mutationRequestLimiter,
    );
    return;
  }
  if (path === "/tailnet/v2/web/logout") {
    routeTailnetWebLogout(req, res, web);
    return;
  }
  req.resume();
  sendTailnetWebJson(res, web, 404, { ok: false, error: "not-found" });
}

async function routeTailnetWebDocument(
  req: IncomingMessage,
  res: ServerResponse,
  options: TailnetSurfaceServerOptions,
  web: TailnetWebRuntime,
  currentScope: TailnetObserverScopeReader,
  controllerBroker: TailnetControllerBroker | undefined,
  requestLimiter: TailnetRequestLimiter,
): Promise<void> {
  if ((req.method ?? "GET") !== "GET") {
    req.resume();
    sendTailnetWebJson(res, web, 405, { ok: false, error: "method-not-allowed" });
    return;
  }
  if (hasRequestBody(req)) {
    res.setHeader("connection", "close");
    req.resume();
    sendTailnetWebJson(res, web, 400, { ok: false, error: "request-body-not-allowed" });
    return;
  }
  if (!isTailnetWebDocumentNavigation(req.headers, web.origin)) {
    sendTailnetWebJson(res, web, 403, { ok: false, error: "same-origin-required" });
    return;
  }
  const login = authorizedTailnetLogin(req.headers, options.authorization, "observer");
  if (login === undefined) {
    sendTailnetWebJson(res, web, 401, { ok: false, error: "unauthorized" });
    return;
  }
  if (!ownerAdmittedRequests.has(req) && !requestLimiter.accept(login, req.socket)) {
    sendTailnetWebJson(res, web, 429, { ok: false, error: "tailnet-rate-limited" });
    return;
  }
  let scope: TailnetObserverScope;
  try {
    scope = currentScope();
  } catch {
    sendTailnetWebJson(res, web, 503, { ok: false, error: "conversation-unavailable" });
    return;
  }
  const pairedShare = resolvePairedShare(
    options,
    login,
    scope.conversationId,
    "observe",
  );
  if (pairedShare === null || pairedShare === undefined) {
    await sendTailnetWebPairingDocument(req, res, options, web);
    return;
  }

  // Tabs share an HttpOnly cookie but keep page-local CSRF tokens; replace only stale or reauthorized cookies.
  const previousCookie = readTailnetWebCookie(req.headers);
  let issued;
  try {
    const previous = previousCookie === undefined ? null : web.sessions.resolve(previousCookie);
    if (
      previousCookie !== undefined
      && previous !== null
      && sameTailnetWebSessionAuthority(previous, pairedShare)
    ) {
      issued = web.sessions.issuePageCsrf(previousCookie, {
        actorId: pairedShare.actorId,
        pairedShare: pairedShare.pairedShare,
      });
    } else {
      if (previousCookie !== undefined) web.sessions.revoke(previousCookie);
      issued = web.sessions.issue({
        actorId: pairedShare.actorId,
        pairedShare: pairedShare.pairedShare,
      });
    }
  } catch {
    sendTailnetWebJson(res, web, 503, { ok: false, error: "web-session-unavailable" });
    return;
  }
  if (issued === null) {
    sendTailnetWebJson(res, web, 503, { ok: false, error: "web-session-capacity-reached" });
    return;
  }
  const canControl = controllerBroker !== undefined
    && pairedShare.permission === "control"
    && authorizedTailnetLogin(req.headers, options.authorization, "controller") !== undefined;
  const locale = tailnetWebLocale(singleHeader(req.headers, "accept-language"));
  const messages = await loadTailnetWebMessages(locale);
  sendTailnetWebDocumentResponse(res, issued, (nonce) => renderTailnetWebDocument(nonce, {
    csrfToken: issued.csrfToken,
    canControl,
    locale,
    messages,
  }));
}

async function trySendTailnetWebReconnectDocument(
  req: IncomingMessage,
  res: ServerResponse,
  web: TailnetWebRuntime,
): Promise<boolean> {
  if (res.headersSent || (req.method ?? "GET") !== "GET" || hasRequestBody(req)
    || !isTailnetWebDocumentNavigation(req.headers, web.origin)) return false;
  const locale = tailnetWebLocale(singleHeader(req.headers, "accept-language"));
  const messages = await loadLocaleMessages(locale);
  sendTailnetWebDocumentResponse(res, null, nonce =>
    renderTailnetWebPairingDocument(nonce, { kind: "reconnect" }, locale, messages));
  return true;
}

// Issue share-less cookie/CSRF credentials for pairing only; desktop state selects code, approval, or share waiting.
async function sendTailnetWebPairingDocument(
  req: IncomingMessage,
  res: ServerResponse,
  options: TailnetSurfaceServerOptions,
  web: TailnetWebRuntime,
): Promise<void> {
  if (options.pairing === undefined) {
    sendTailnetWebJson(res, web, 403, { ok: false, error: "pairing-share-required" });
    return;
  }
  const device = await resolveTailnetDeviceStatus(req, options);
  requestOwnerGuard(options)();
  const previousCookie = readTailnetWebCookie(req.headers);
  if (previousCookie !== undefined) web.sessions.revoke(previousCookie);
  let entry;
  try {
    entry = web.sessions.issuePairingEntry();
  } catch {
    sendTailnetWebJson(res, web, 503, { ok: false, error: "web-session-unavailable" });
    return;
  }
  if (entry === null) {
    sendTailnetWebJson(res, web, 503, { ok: false, error: "web-session-capacity-reached" });
    return;
  }
  const csrfToken = entry.csrfToken;
  const locale = tailnetWebLocale(singleHeader(req.headers, "accept-language"));
  const messages = await loadLocaleMessages(locale);
  sendTailnetWebDocumentResponse(
    res,
    entry,
    (nonce) => renderTailnetWebPairingDocument(
      nonce,
      device.pairing === "none"
        ? { kind: "code-entry", csrfToken }
        : {
            kind: "awaiting",
            waitingFor: device.pairing === "pending" ? "approval" : "share",
            ownDevice: device.ownDevice,
          },
      locale,
      messages,
    ),
  );
}

// Unknown identity or failed desktop lookup yields no pairing state and grants no authority.
const UNPAIRED_DEVICE: TailnetPairingDeviceStatus = Object.freeze({
  pairing: "none" as const,
  ownDevice: false,
});

async function resolveTailnetDeviceStatus(
  req: IncomingMessage,
  options: TailnetSurfaceServerOptions,
): Promise<TailnetPairingDeviceStatus> {
  const deviceStatus = options.pairing?.deviceStatus;
  if (deviceStatus === undefined) return UNPAIRED_DEVICE;
  const login = authorizedTailnetLogin(req.headers, options.authorization, "pairing");
  if (login === undefined) return UNPAIRED_DEVICE;
  const actorId = options.pairedSharing?.actorIdFor(login);
  if (actorId === null || actorId === undefined) return UNPAIRED_DEVICE;
  try {
    return await deviceStatus(login, actorId, requestOwnerGuard(options));
  } catch (error) {
    if (error instanceof TailnetOwnerIdentityError) throw error;
    return UNPAIRED_DEVICE;
  }
}

async function routeTailnetWebSnapshot(
  req: IncomingMessage,
  res: ServerResponse,
  options: TailnetSurfaceServerOptions,
  web: TailnetWebRuntime,
  currentScope: TailnetObserverScopeReader,
  requestLimiter: TailnetRequestLimiter,
  broker: TailnetControllerBroker | undefined,
): Promise<void> {
  if ((req.method ?? "GET") !== "GET") {
    req.resume();
    sendTailnetWebJson(res, web, 405, { ok: false, error: "method-not-allowed" });
    return;
  }
  if (hasRequestBody(req)) {
    res.setHeader("connection", "close");
    req.resume();
    sendTailnetWebJson(res, web, 400, { ok: false, error: "request-body-not-allowed" });
    return;
  }
  const authorization = authorizeTailnetWebRequest(
    req,
    res,
    options,
    web,
    currentScope,
    requestLimiter,
    "observe",
    true,
  );
  if (authorization === null) return;
  const work = web.workDecisions;
  const { pairedShare, scope } = authorization;
  let workReviews: readonly TailnetWorkReview[] | undefined;
  let outputSnapshot: TailnetOutputSnapshot | undefined;
  if (work?.list && pairedShare.permission === "control"
    && authorizedTailnetLogin(req.headers, options.authorization, TAILNET_WORK_DECISION_CAPABILITY) !== undefined) {
    const supportsOutput = work.outputSnapshot !== undefined && singleHeader(req.headers, TAILNET_OUTPUT_CARD_HEADER) === "1";
    const evidence = webWorkEvidence(authorization, options, web, currentScope, work, supportsOutput, supportsOutput);
    const { isCurrent, refreshCurrent } = evidence.authority;
    if (!await refreshCurrent()) {
      sendTailnetWebJson(res, web, 401, { ok: false, error: "web-session-revoked" }, true);
      return;
    }
    try {
      // Register the page before the work list builds stage-gate review offers.
      if (evidence.outputPage && work.outputSnapshot) outputSnapshot = await work.outputSnapshot(evidence);
      workReviews = await work.list(evidence);
    } catch {
      sendTailnetWebJson(res, web, 503, { ok: false, error: "work-review-unavailable" });
      return;
    }
    if (!isCurrent()) {
      sendTailnetWebJson(res, web, 401, { ok: false, error: "web-session-revoked" }, true);
      return;
    }
  }
  const output = outputSnapshot?.();
  const waitingMessages = options.waitingMessages?.(scope.conversationId);
  const ownTurn = pairedShare.permission === "control" ? broker?.ownTurn(pairedShare) : undefined;
  const snapshot: TailnetObserverSnapshot = {
    ...toTailnetObserverSnapshot(options.projectionStore.snapshot(scope.conversationId, { busy: options.isConversationBusy() }), scope.value),
    ...(workReviews === undefined ? {} : { workReviews }),
    ...output,
    ...(output?.outputCards === undefined ? {} : { outputCards: nameOutputCardFiles(output.outputCards) }),
    ...(output?.questionCards === undefined ? {} : { questionCards: output.questionCards }),
    ...(waitingMessages !== undefined && waitingMessages.count > 0 && { waitingMessages }),
    ...(ownTurn !== undefined && { ownTurn }),
  };
  sendTailnetWebJson(res, web, 200, {
    ok: true,
    snapshot,
  });
}

function routeTailnetWebEvents(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  options: TailnetSurfaceServerOptions,
  web: TailnetWebRuntime,
  currentScope: TailnetObserverScopeReader,
  requestLimiter: TailnetRequestLimiter,
  liveStreams: Set<() => void>,
  pairedShareStreamChecks: Set<() => void>,
  webSessionStreamChecks: Set<() => void>,
  maxConnections: number,
  maxStreamLifetimeMs: number,
): void {
  if ((req.method ?? "GET") !== "GET") {
    req.resume();
    sendTailnetWebJson(res, web, 405, { ok: false, error: "method-not-allowed" });
    return;
  }
  if (hasRequestBody(req)) {
    res.setHeader("connection", "close");
    req.resume();
    sendTailnetWebJson(res, web, 400, { ok: false, error: "request-body-not-allowed" });
    return;
  }
  const authorization = authorizeTailnetWebRequest(
    req,
    res,
    options,
    web,
    currentScope,
    requestLimiter,
    "observe",
    true,
  );
  if (authorization === null) return;
  const afterCursor = resolveAfterCursor(
    url.searchParams.get("afterCursor"),
    singleHeader(req.headers, "last-event-id"),
  );
  const requestedScope = parseScope(url.searchParams.get("scope"));
  const snapshot = options.projectionStore.snapshot(authorization.scope.conversationId, {
    busy: options.isConversationBusy(),
  });
  if (afterCursor === "invalid" || requestedScope === "invalid") {
    sendTailnetWebJson(res, web, 400, { ok: false, error: "invalid-after-cursor" });
    return;
  }
  if (
    (afterCursor !== undefined && requestedScope === undefined)
    || (requestedScope !== undefined && requestedScope !== authorization.scope.value)
  ) {
    sendTailnetWebSnapshotRequired(res, web, authorization.scope.value, snapshot.cursor);
    return;
  }
  if (liveStreams.size >= maxConnections) {
    sendTailnetWebJson(res, web, 429, { ok: false, error: "observer-capacity-reached" });
    return;
  }
  const remainingSessionLifetimeMs = authorization.session.expiresAt - Date.now();
  if (!Number.isSafeInteger(remainingSessionLifetimeMs) || remainingSessionLifetimeMs < 1) {
    web.sessions.revoke(authorization.cookieToken);
    sendTailnetWebJson(res, web, 401, { ok: false, error: "web-session-expired" }, true);
    return;
  }
  applyTailnetWebSecurityHeaders(res, web.origin);
  handleEvents(
    req,
    res,
    options.projectionStore,
    authorization.scope.conversationId,
    afterCursor,
    liveStreams,
    authorization.pairedShare,
    pairedShareStreamChecks,
    authorization.scope,
    currentScope,
    Math.min(maxStreamLifetimeMs, remainingSessionLifetimeMs, WEB_MAX_SESSION_LIFETIME_MS),
    {
      isCurrent: () => {
        try {
          return web.sessions.resolve(authorization.cookieToken) !== null;
        } catch {
          return false;
        }
      },
      checks: webSessionStreamChecks,
    },
    "reconnect", options.refreshOwnerIdentity,
  );
}

async function routeTailnetWebWorkDecision(
  req: IncomingMessage,
  res: ServerResponse,
  options: TailnetSurfaceServerOptions,
  web: TailnetWebRuntime,
  currentScope: TailnetObserverScopeReader,
  requestLimiter: TailnetRequestLimiter,
): Promise<void> {
  const fail = (status: number, error: string) => {
    req.resume();
    sendTailnetWebJson(res, web, status, { ok: false, error } satisfies TailnetWorkDecisionResponse);
  };
  const work = web.workDecisions;
  if (!work) return fail(404, "work-decisions-disabled");
  if (req.method !== "POST") return fail(405, "method-not-allowed");
  const authorize = (consumeRateLimit: boolean) =>
    authorizeTailnetWebRequest(req, res, options, web, currentScope, requestLimiter, TAILNET_WORK_DECISION_CAPABILITY, consumeRateLimit);
  if (authorize(true) === null) return;
  const body = await readTailnetJsonBody(req, MAX_COMMAND_BODY_BYTES);
  if (!body.ok) return fail(body.status, "invalid-work-decision");
  const decision = parseTailnetWorkDecision(body.value);
  if (!decision) return fail(400, "invalid-work-decision");
  if (!await work.verifyServeTarget()) return fail(403, "work-decision-serve-required");
  const authorized = authorize(false);
  if (authorized === null) return;
  const { pairedShare, scope } = authorized;
  if (decision.scope !== scope.value) return fail(409, "work-decision-scope-mismatch");

  const evidence = webWorkEvidence(authorized, options, web, currentScope, work, true,
    work.outputSnapshot !== undefined && singleHeader(req.headers, TAILNET_OUTPUT_CARD_HEADER) === "1");
  if (!evidence.authority.isCurrent()) return fail(403, WORK_DECISION_AUTHORITY_REVOKED);

  const keyDigest = sha256Hex(`work-decision\u0000${pairedShare.actorId}\u0000${decision.id}`);
  const ownerId = web.receiptOwnerId;
  let reserved = false;
  try {
    const receipt = await work.receipts.reserve({
      keyDigest, ownerId,
      intentDigest: sha256Hex(JSON.stringify(decision)),
      conversationDigest: privateConversationDigest(scope.conversationId),
    }, () => evidence.authority.isCurrent());
    if (receipt.kind === "capacity-exhausted") return fail(503, "receipt-unavailable");
    if (receipt.kind === "conflict") return fail(409, "idempotency-conflict");
    if (receipt.kind !== "reserved") return fail(409, decision.kind === "output-execution-card" ? "approval-already-resolved" : "work-decision-replayed");
    if (!evidence.authority.isCurrent()) {
      await work.receipts.releaseReserved({ keyDigest, ownerId });
      return fail(403, WORK_DECISION_AUTHORITY_REVOKED);
    }
    reserved = true;
    const result = await work.decide(decision, evidence);
    sendTailnetWebJson(res, web, result.ok ? 200 : result.error === WORK_DECISION_AUTHORITY_REVOKED ? 403 : 409, result);
  } catch {
    if (!reserved && !evidence.authority.isCurrent()) return fail(403, WORK_DECISION_AUTHORITY_REVOKED);
    fail(500, reserved ? "work-decision-unavailable" : "receipt-unavailable");
  } finally {
    if (reserved) {
      try {
        await work.receipts.settle({ keyDigest, ownerId });
      } catch {
        options.log?.("Work decision receipt settlement failed; replay is blocked");
      }
    }
  }
}

function webWorkEvidence(
  authorization: TailnetWebRequestAuthorization,
  options: TailnetSurfaceServerOptions,
  web: TailnetWebRuntime,
  currentScope: TailnetObserverScopeReader,
  work: TailnetWebWorkDecisions,
  requireServe: boolean,
  supportsOutput: boolean,
): RemoteWorkDecisionEvidence {
  const { login, scope, pairedShare, cookieToken, csrfToken } = authorization;
  const { pairedShare: binding, actorId, pairedShareGuard } = pairedShare;
  const isSessionCurrent = () => {
    if (options.isControllerCurrent?.() !== true) return false;
    const session = web.sessions.resolve(cookieToken);
    return session !== null && sameTailnetWebSessionAuthority(session, pairedShare) && isTailnetShareScopeCurrent(pairedShare, currentScope, scope);
  };
  const isCurrent = () => isSessionCurrent() && web.sessions.resolveMutation(cookieToken, csrfToken) !== null;
  const refresh = async (current: () => boolean) => current() && (!requireServe || await work.verifyServeTarget())
    && await pairedShareGuard.refreshCurrent(binding) && current();
  return {
    login, conversationId: scope.conversationId,
    authority: { isCurrent, refreshCurrent: () => refresh(isCurrent) },
    device: { kind: "tailnet-controller", actorId, pairedShare: binding, pairedShareGuard },
    ...(supportsOutput ? { outputPage: {
      id: sha256Hex(JSON.stringify([actorId, binding, cookieToken, csrfToken])),
      controller: { kind: "tailnet-controller", actorId, pairedShare: binding,
        pairedShareGuard: { isCurrent: () => isSessionCurrent(), refreshCurrent: () => refresh(isSessionCurrent) } },
    } } : {}),
  };
}

async function routeTailnetWebCommand(
  req: IncomingMessage,
  res: ServerResponse,
  options: TailnetSurfaceServerOptions,
  web: TailnetWebRuntime,
  currentScope: TailnetObserverScopeReader,
  broker: TailnetControllerBroker,
  requestLimiter: TailnetRequestLimiter,
): Promise<void> {
  if ((req.method ?? "GET") !== "POST") {
    req.resume();
    sendTailnetWebJson(res, web, 405, { ok: false, error: "method-not-allowed" });
    return;
  }
  const authorization = authorizeTailnetWebRequest(
    req,
    res,
    options,
    web,
    currentScope,
    requestLimiter,
    "control",
    true,
  );
  if (authorization === null) return;
  const decoded = await readTailnetControllerCommand(req);
  if (!decoded.ok) {
    sendTailnetWebJson(res, web, decoded.status, { ok: false, error: decoded.error });
    return;
  }
  // Recheck session, identity, and share after body reads; revocation or conversation switches may race the read.
  const reauthorized = authorizeTailnetWebRequest(
    req,
    res,
    options,
    web,
    currentScope,
    requestLimiter,
    "control",
    false,
  );
  if (reauthorized === null) return;
  if (decoded.command.scope !== reauthorized.scope.value) {
    sendTailnetWebSnapshotRequired(
      res,
      web,
      reauthorized.scope.value,
      options.projectionStore.snapshot(reauthorized.scope.conversationId, {
        busy: options.isConversationBusy(),
      }).cursor,
    );
    return;
  }
  requestOwnerGuard(options)();
  const submitted = await broker.submit(
    decoded.command,
    reauthorized.scope.conversationId,
    reauthorized.pairedShare,
    () => {
      requestOwnerGuard(options)();
      const session = web.sessions.resolveMutation(reauthorized.cookieToken, reauthorized.csrfToken);
      return session !== null && sameTailnetWebSessionAuthority(session, reauthorized.pairedShare)
        && isTailnetShareScopeCurrent(reauthorized.pairedShare, currentScope, reauthorized.scope);
    },
  );
  switch (submitted) {
    case "authority-revoked":
      sendTailnetWebJson(res, web, 403, { ok: false, error: "pairing-share-required" });
      return;
    case "accepted":
      sendTailnetWebJson(res, web, 202, {
        ok: true,
        accepted: true,
        command: { id: decoded.command.id, scope: reauthorized.scope.value },
        ...publicTurnResponse(decoded.command, reauthorized.login, reauthorized.pairedShare, options),
      });
      return;
    case "duplicate":
      sendTailnetWebJson(res, web, 202, {
        ok: true,
        accepted: true,
        duplicate: true,
        command: { id: decoded.command.id, scope: reauthorized.scope.value },
        ...publicTurnResponse(decoded.command, reauthorized.login, reauthorized.pairedShare, options),
      });
      return;
    case "idempotency-conflict":
      sendTailnetWebJson(res, web, 409, { ok: false, error: "idempotency-conflict" });
      return;
    case "waiting":
      sendTailnetWebJson(res, web, 202, {
        ok: true,
        accepted: true,
        waiting: true,
        command: { id: decoded.command.id, scope: reauthorized.scope.value },
      });
      return;
    case "streaming-active":
    case "attachment-while-running":
    case "queue-full":
      sendTailnetWebJson(res, web, 409, { ok: false, error: submitted });
      return;
    case "command-outcome-unknown":
      sendTailnetWebJson(res, web, 409, { ok: false, error: "command-outcome-unknown" });
      return;
    case "idempotency-capacity-reached":
      sendTailnetWebJson(res, web, 503, { ok: false, error: "idempotency-capacity-reached" });
      return;
    case "session-owner-paused":
    case "receipt-unavailable":
      sendTailnetWebJson(res, web, 503, { ok: false, error: submitted });
      return;
    case "attachment-unavailable":
      sendTailnetWebJson(res, web, 409, { ok: false, error: "attachment-unavailable" });
      return;
    case "turn-not-found":
      sendTailnetWebJson(res, web, 404, { ok: false, error: "turn-not-found" });
      return;
  }
}

function routeTailnetWebLogout(
  req: IncomingMessage,
  res: ServerResponse,
  web: TailnetWebRuntime,
): void {
  if ((req.method ?? "GET") !== "POST") {
    req.resume();
    sendTailnetWebJson(res, web, 405, { ok: false, error: "method-not-allowed" });
    return;
  }
  if (hasRequestBody(req)) {
    res.setHeader("connection", "close");
    req.resume();
    sendTailnetWebJson(res, web, 400, { ok: false, error: "request-body-not-allowed" });
    return;
  }
  if (!isSameOriginTailnetWebRequest(req.headers, web.origin)) {
    sendTailnetWebJson(res, web, 403, { ok: false, error: "same-origin-required" });
    return;
  }
  const cookieToken = readTailnetWebCookie(req.headers);
  const csrfToken = singleHeader(req.headers, WEB_CSRF_HEADER);
  if (cookieToken === undefined) {
    sendTailnetWebJson(res, web, 401, { ok: false, error: "web-session-required" }, true);
    return;
  }
  const session = web.sessions.resolve(cookieToken);
  if (session === null) {
    sendTailnetWebJson(res, web, 401, { ok: false, error: "web-session-required" }, true);
    return;
  }
  if (csrfToken === undefined || web.sessions.resolveMutation(cookieToken, csrfToken) === null) {
    sendTailnetWebJson(res, web, 403, { ok: false, error: "csrf-required" });
    return;
  }
  web.sessions.revoke(cookieToken);
  sendTailnetWebJson(res, web, 200, { ok: true }, true);
}
function authorizeTailnetWebRequest(
  req: IncomingMessage,
  res: ServerResponse,
  options: TailnetSurfaceServerOptions,
  web: TailnetWebRuntime,
  currentScope: TailnetObserverScopeReader,
  requestLimiter: TailnetRequestLimiter,
  required: TailnetWebRequiredRole,
  consumeRateLimit: boolean,
): TailnetWebRequestAuthorization | null {
  if (!isSameOriginTailnetWebRequest(req.headers, web.origin)) {
    req.resume();
    sendTailnetWebJson(res, web, 403, { ok: false, error: "same-origin-required" });
    return null;
  }
  const cookieToken = readTailnetWebCookie(req.headers);
  if (cookieToken === undefined) {
    req.resume();
    sendTailnetWebJson(res, web, 401, { ok: false, error: "web-session-required" }, true);
    return null;
  }
  const session = web.sessions.resolve(cookieToken);
  if (session === null) {
    req.resume();
    sendTailnetWebJson(res, web, 401, { ok: false, error: "web-session-required" }, true);
    return null;
  }
  const csrfToken = singleHeader(req.headers, WEB_CSRF_HEADER);
  if (csrfToken === undefined || web.sessions.resolveMutation(cookieToken, csrfToken) === null) {
    req.resume();
    sendTailnetWebJson(res, web, 403, { ok: false, error: "csrf-required" });
    return null;
  }
  const role = required === "observe" ? "observer" : required === "control" ? "controller" : required;
  const login = authorizedTailnetLogin(req.headers, options.authorization, role);
  if (login === undefined) {
    req.resume();
    sendTailnetWebJson(res, web, 403, { ok: false, error: "tailnet-role-required" });
    return null;
  }
  if (consumeRateLimit && !ownerAdmittedRequests.has(req) && !requestLimiter.accept(login, req.socket)) {
    req.resume();
    sendTailnetWebJson(res, web, 429, { ok: false, error: "tailnet-rate-limited" });
    return null;
  }
  let scope: TailnetObserverScope;
  try {
    scope = currentScope();
  } catch {
    req.resume();
    sendTailnetWebJson(res, web, 503, { ok: false, error: "conversation-unavailable" });
    return null;
  }
  const pairedShare = resolvePairedShare(options, login, scope.conversationId, required === "observe" ? "observe" : "control");
  if (
    pairedShare === null
    || pairedShare === undefined
    || !sameTailnetWebSessionAuthority(session, pairedShare)
  ) {
    web.sessions.revoke(cookieToken);
    req.resume();
    sendTailnetWebJson(res, web, 401, { ok: false, error: "web-session-revoked" }, true);
    return null;
  }
  return {
    cookieToken,
    csrfToken,
    login,
    pairedShare,
    scope,
    session,
  };
}

function sameTailnetWebSessionAuthority(
  session: TailnetWebSessionAuthorization,
  pairedShare: TailnetPairedShareAuthorization,
): boolean {
  const binding = session.pairedShare;
  const fresh = pairedShare.pairedShare;
  return session.actorId === pairedShare.actorId
    && binding.pairingId === fresh.pairingId
    && binding.pairingEpoch === fresh.pairingEpoch
    && binding.shareId === fresh.shareId
    && binding.shareEpoch === fresh.shareEpoch
    && binding.scope === fresh.scope;
}

function isTailnetNativeBrowserRequest(headers: IncomingHttpHeaders): boolean {
  // A transport mode hint alone is insufficient; reject requests carrying browser-context fields.
  return hasHeader(headers, "origin")
    || hasHeader(headers, "sec-fetch-site")
    || hasHeader(headers, "sec-fetch-dest")
    || hasHeader(headers, "sec-fetch-user");
}

function isTailnetWebDocumentNavigation(headers: IncomingHttpHeaders, origin: string): boolean {
  const requestOrigin = singleHeader(headers, "origin");
  if (requestOrigin !== undefined && requestOrigin !== origin) return false;
  const site = singleHeader(headers, "sec-fetch-site");
  return (site === "none" || site === "same-origin")
    && singleHeader(headers, "sec-fetch-dest") === "document"
    && singleHeader(headers, "sec-fetch-mode") === "navigate";
}

function isSameOriginTailnetWebRequest(headers: IncomingHttpHeaders, origin: string): boolean {
  if (singleHeader(headers, "sec-fetch-site") !== "same-origin") return false;
  const requestOrigin = singleHeader(headers, "origin");
  if (requestOrigin !== undefined) return requestOrigin === origin;
  const referer = singleHeader(headers, "referer");
  if (referer === undefined) return false;
  try {
    return new URL(referer).origin === origin;
  } catch {
    return false;
  }
}

function readTailnetWebCookie(headers: IncomingHttpHeaders): string | undefined {
  const raw = singleHeader(headers, "cookie");
  if (raw === undefined || raw.length === 0 || raw.length > WEB_MAX_COOKIE_CHARS) return undefined;
  let result: string | undefined;
  for (const fragment of raw.split(";")) {
    const candidate = fragment.trim();
    const delimiter = candidate.indexOf("=");
    if (delimiter < 1 || candidate.slice(0, delimiter) !== WEB_COOKIE_NAME) continue;
    const value = candidate.slice(delimiter + 1);
    if (result !== undefined || !/^[A-Za-z0-9_-]{43}$/.test(value)) return undefined;
    result = value;
  }
  return result;
}

function sendTailnetWebSnapshotRequired(
  res: ServerResponse,
  web: TailnetWebRuntime,
  scope: string,
  latestCursor: number,
): void {
  sendTailnetWebJson(res, web, 409, {
    ok: false,
    error: "snapshot-required",
    scope,
    latestCursor,
  });
}

function sendTailnetWebJson(
  res: ServerResponse,
  _web: TailnetWebRuntime,
  status: number,
  payload: unknown,
  clearSession = false,
): void {
  sendJson(res, status, payload, {
    ...tailnetWebSecurityHeaders(),
    ...(clearSession ? { "set-cookie": clearTailnetWebCookie() } : {}),
  });
}

function applyTailnetWebSecurityHeaders(res: ServerResponse, _origin: string): void {
  for (const [name, value] of Object.entries(tailnetWebSecurityHeaders())) {
    res.setHeader(name, value);
  }
}

function tailnetWebSecurityHeaders(): Readonly<Record<string, string>> {
  return {
    "cache-control": "no-store, no-transform",
    "content-security-policy": "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    "cross-origin-opener-policy": "same-origin",
    "cross-origin-resource-policy": "same-origin",
    "permissions-policy": "camera=(), geolocation=(), microphone=(), payment=(), usb=()",
    "referrer-policy": "same-origin",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
  };
}

function sendTailnetWebDocumentResponse(
  res: ServerResponse,
  issued: Readonly<{ cookieToken: string; expiresAt: number }> | null,
  render: (nonce: string) => string,
): void {
  const nonce = randomBytes(16).toString("base64url");
  const remainingSeconds = Math.max(
    1,
    Math.min(
      Math.ceil(((issued?.expiresAt ?? 0) - Date.now()) / 1_000),
      Math.ceil(WEB_MAX_SESSION_LIFETIME_MS / 1_000),
    ),
  );
  res.writeHead(issued === null ? 403 : 200, {
    ...tailnetWebSecurityHeaders(),
    "cache-control": "no-store, no-transform",
    "content-security-policy": [
      "default-src 'none'",
      "base-uri 'none'",
      "connect-src 'self'",
      "form-action 'self'",
      "frame-ancestors 'none'",
      "img-src 'none'",
      "script-src 'nonce-" + nonce + "'",
      "style-src 'nonce-" + nonce + "'",
    ].join("; "),
    "content-type": "text/html; charset=utf-8",
    ...(issued === null ? {} : {
      "set-cookie": WEB_COOKIE_NAME + "=" + issued.cookieToken
        + "; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=" + remainingSeconds,
    }),
  });
  res.end(render(nonce));
}

function clearTailnetWebCookie(): string {
  return WEB_COOKIE_NAME + "=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0";
}
type TailnetWebPairingState =
  | { readonly kind: "code-entry"; readonly csrfToken: string }
  | { readonly kind: "reconnect" }
  | {
      readonly kind: "awaiting";
      readonly waitingFor: "approval" | "share";
      readonly ownDevice: boolean;
    };

const WEB_PAIRING_RELOAD_MS = 5_000;

function renderTailnetWebPairingDocument(
  nonce: string,
  state: TailnetWebPairingState,
  locale: Locale,
  messages: Messages,
): string {
  const text = (key: string) => escapeHtml(messages[key]);
  const retry = (key: string) => `<div class="row"><button id="check-status" type="button">${text(key)}</button></div>`;
  const body = state.kind === "code-entry"
    ? [
      `<p class="muted">${text("tailnetWebPairing.inviteGuidance")}</p>`,
      "<form id=\"pairing\" method=\"post\">",
      `<label for="code">${text("tailnetWebPairing.codeLabel")}</label>`,
      "<input id=\"code\" name=\"code\" autocomplete=\"off\" spellcheck=\"false\" maxlength=\"64\" placeholder=\"ave-pair-v1.…\">",
      `<label for="device-label">${text("tailnetWebPairing.deviceLabel")}</label>`,
      `<input id="device-label" name="label" autocomplete="off" maxlength="${TAILNET_DEVICE_LABEL_MAX_LENGTH}">`,
      `<div class="row"><button id="submit" type="submit">${text("tailnetWebPairing.connect")}</button></div>`,
      "</form>",
      "<p id=\"status\" class=\"muted\" aria-live=\"polite\"></p>",
    ]
    : state.kind === "reconnect" ? [
      `<h2>${text("tailnetWorkReviews.reauthorizeHeading")}</h2>`,
      `<p class="muted">${text("tailnetAccessTab.errorOwnerIdentityUnavailable")}</p>`,
      retry("tailnetWorkReviews.reauthorizeRetry"),
    ]
    : [
      `<p class="muted">${text(state.ownDevice ? "tailnetWebPairing.ownDevice" : "tailnetWebPairing.pairedDevice")}</p>`,
      `<h2>${text(state.waitingFor === "approval" ? "tailnetWebPairing.approvalHeading" : "tailnetWorkReviews.connected")}</h2>`,
      `<p id="status" class="muted" aria-live="polite">${text(state.waitingFor === "approval"
        ? "tailnetAccessTab.awaitApproval" : "tailnetAccessTab.awaitShare")}</p>`,
      retry("tailnetWebPairing.checkStatus"),
    ];
  const script = state.kind === "code-entry"
    ? renderTailnetWebPairingClaimScript(state.csrfToken, messages)
    : [
      "  document.getElementById(\"check-status\").addEventListener(\"click\", () => window.location.reload());",
      ...(state.kind === "awaiting" ? [
        `  window.setTimeout(() => { if (document.visibilityState === "visible") window.location.reload(); }, ${WEB_PAIRING_RELOAD_MS});`,
      ] : []),
    ];
  return [
    "<!doctype html>",
    `<html lang="${locale}">`,
    "<head>",
    "<meta charset=\"utf-8\">",
    "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">",
    "<title>Ave</title>",
    "<style nonce=\"" + nonce + "\">",
    TAILNET_PAGE_BASE_STYLE,
    "main { max-width: 32rem; margin: 0 auto; padding: 16px; }",
    "input { width: 100%; }",
    ".row { display: flex; gap: .75rem; align-items: center; margin-top: .75rem; }",
    "</style>",
    "</head>",
    "<body>",
    "<main>",
    "<h1>Ave</h1>",
    ...body,
    "</main>",
    "<script nonce=\"" + nonce + "\">",
    "(() => {",
    ...script,
    "})();",
    "</script>",
    "</body>",
    "</html>",
  ].join("\n");
}

function renderTailnetWebPairingClaimScript(csrfToken: string, messages: Messages): readonly string[] {
  const bootstrap = JSON.stringify({
    csrfToken,
    connecting: messages["tailnetWorkReviews.connecting"],
    approval: messages["tailnetAccessTab.awaitApproval"],
    offline: messages["tailnetWebPairing.offline"],
    failed: messages["tailnetWebPairing.failed"],
    errors: {
      "pairing-code-unavailable": messages["tailnetWebPairing.codeUnavailable"],
      "invalid-pairing-claim": messages["tailnetWebPairing.invalidCode"],
      "tailnet-rate-limited": messages["tailnetWebPairing.rateLimited"],
      "tailnet-role-required": messages["tailnetWebPairing.roleRequired"],
      "pairing-store-unavailable": messages["tailnetWebPairing.storeUnavailable"],
      "tailnet-owner-identity-unavailable": messages["tailnetAccessTab.errorOwnerIdentityUnavailable"],
    },
  }).replaceAll("<", "\\u003c");
  return [
    "  const boot = " + bootstrap + ";",
    "  const form = document.getElementById(\"pairing\");",
    "  const code = document.getElementById(\"code\");",
    "  const label = document.getElementById(\"device-label\");",
    "  const submit = document.getElementById(\"submit\");",
    "  const status = document.getElementById(\"status\");",
    "  async function claim(event) {",
    "    event.preventDefault();",
    "    submit.disabled = true;",
    "    status.textContent = boot.connecting;",
    "    let response;",
    "    try {",
    "      response = await fetch(\"/tailnet/v2/web/pairing/claim\", {",
    "        method: \"POST\",",
    "        cache: \"no-store\",",
    "        credentials: \"same-origin\",",
    "        headers: { \"content-type\": \"application/json\", \"x-ave-tailnet-csrf\": boot.csrfToken },",
    "        body: JSON.stringify({ code: code.value.trim(), label: label.value })",
    "      });",
    "    } catch {",
    "      submit.disabled = false;",
    "      status.textContent = boot.offline;",
    "      return;",
    "    }",
    "    if (response.status === 202) {",
    "      status.textContent = boot.approval;",
    "      code.value = label.value = \"\";",
    "      form.hidden = true;",
    "      window.setTimeout(() => window.location.reload(), " + WEB_PAIRING_RELOAD_MS + ");",
    "      return;",
    "    }",
    "    let error = null;",
    "    try { error = (await response.json()).error; } catch { error = null; }",
    "    submit.disabled = false;",
    "    status.textContent = Object.hasOwn(boot.errors, error) ? boot.errors[error] : boot.failed;",
    "  }",
    "  form.addEventListener(\"submit\", (event) => { void claim(event); });",
  ];
}

function renderTailnetWebDocument(nonce: string, state: TailnetWebPageState): string {
  const bootstrap = JSON.stringify({
    ...state,
    workDecisionPath: TAILNET_WORK_DECISION_PATH,
    outputCardHeader: TAILNET_OUTPUT_CARD_HEADER,
    maxNoteLength: MAX_PLAN_NOTE_LENGTH,
    maxQuestionAnswerLength: MAX_FREE_TEXT_LENGTH,
  }).replaceAll("<", "\\u003c");
  return [
    "<!doctype html>",
    `<html lang="${state.locale}">`,
    "<head>",
    "<meta charset=\"utf-8\">",
    "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">",
    "<title>Ave</title>",
    "<style nonce=\"" + nonce + "\">",
    TAILNET_PAGE_BASE_STYLE,
    "main { display: flex; flex-direction: column; max-width: 52rem; min-height: 100dvh; margin: 0 auto; padding: 16px; gap: 14px; }",
    "main > header { display: flex; align-items: baseline; justify-content: space-between; gap: 1rem; }",
    "#status { margin: 0; font-size: 12px; text-align: end; }",
    "#conversation-page { display: flex; flex: 1; flex-direction: column; gap: 14px; min-width: 0; }",
    "#assistant { overflow-wrap: anywhere; white-space: pre-wrap; }",
    "#compose { margin-block-start: auto; }",
    "#command { display: flex; align-items: center; gap: 8px; padding: 8px 8px 8px 14px; border: 1px solid hsl(var(--border)); border-radius: 12px; }",
    "#command:focus-within { border-color: hsl(var(--primary)); }",
    "#input { flex: 1; min-width: 0; max-height: 40dvh; padding: 0; border: 0; outline: 0; background: transparent; resize: none; field-sizing: content; }",
    "#compose-more { display: flex; flex-wrap: wrap; align-items: center; gap: 0 16px; font-size: 12px; }",
    "#compose-more :is(button, label) { display: inline-flex; align-items: center; min-height: 44px; padding: 0; border: 0; background: none; font-size: 12px; font-weight: 400; cursor: pointer; color: inherit; }",
    "#compose-more label:focus-within { outline: 2px solid hsl(var(--primary)); outline-offset: 2px; }",
    "#logout { margin-inline-start: auto; }",
    "#waiting, #isolation-effect, #command-status { margin: 0; font-size: 12px; word-break: keep-all; overflow-wrap: anywhere; }",
    "#waiting { margin-block-end: 8px; }",
    // Two lines stay free, so that a sentence here moves nothing.
    "#command-status { line-height: 18px; min-block-size: 36px; }",
    "#compose-more #isolation { gap: 8px; }",
    "#compose-more.broken #isolation { order: 1; flex-basis: 100%; }",
    "#isolation input { inline-size: 16px; block-size: 16px; margin: 0; flex: none; accent-color: hsl(var(--primary)); }",
    "#isolation:has(:checked) { color: hsl(var(--foreground)); }",
    ".visually-hidden { position: absolute; width: 1px; height: 1px; margin: -1px; padding: 0; overflow: hidden; clip-path: inset(50%); border: 0; white-space: nowrap; }",
    TAILNET_WORK_REVIEW_STYLE,
    "</style>",
    "</head>",
    "<body>",
    "<main>",
    "<header><h1>Ave</h1><p id=\"status\" class=\"muted\" aria-live=\"polite\" data-web-message=\"connecting\"></p></header>",
    "<section id=\"reconnect-state\" aria-labelledby=\"reconnect-heading\" hidden>",
    "<h2 id=\"reconnect-heading\" data-web-message=\"reauthorizeHeading\"></h2>",
    "<p class=\"muted\" data-web-message=\"reauthorizeRequired\"></p>",
    "<button id=\"reconnect\" type=\"button\" data-web-message=\"reauthorizeRetry\"></button>",
    "</section>",
    "<div id=\"conversation-page\">",
    "<div id=\"assistant\" role=\"region\" hidden></div>",
    "<div id=\"approval-cards\"></div>",
    "<section id=\"work-reviews\" aria-labelledby=\"work-review-heading\" hidden>",
    "<h2 id=\"work-review-heading\" tabindex=\"-1\" data-web-message=\"heading\"></h2>",
    "<p id=\"work-review-feedback\" role=\"status\" aria-atomic=\"true\"></p>",
    "<div id=\"work-review-recent\"><h3 id=\"work-review-recent-heading\" data-web-message=\"recentResults\" hidden></h3>",
    "<div id=\"work-review-recent-results\" role=\"status\" aria-atomic=\"true\"></div></div>",
    "<div id=\"work-review-list\"></div>",
    "<div id=\"output-execution-cards\"></div>",
    "<div id=\"output-retries\"></div>",
    "</section>",
    "<div id=\"compose\">",
    "<p id=\"waiting\" class=\"muted\" role=\"status\" hidden></p>",
    "<form id=\"command\" hidden>",
    "<label class=\"visually-hidden\" for=\"input\" data-web-message=\"message\"></label>",
    "<textarea id=\"input\" rows=\"1\" autocomplete=\"off\" maxlength=\"24000\"></textarea>",
    "<button id=\"send\" class=\"primary\" type=\"submit\" data-web-message=\"send\"></button>",
    "</form>",
    "<div id=\"compose-more\" class=\"muted\">",
    "<label id=\"attach\" hidden><span id=\"attach-text\" data-web-message=\"attachImages\"></span><input id=\"attachments\" class=\"visually-hidden\" type=\"file\" accept=\"image/png,image/jpeg,image/gif,image/webp,image/bmp\" multiple></label>",
    "<label id=\"isolation\" hidden><input id=\"isolation-off\" type=\"checkbox\" aria-describedby=\"isolation-effect\"><span id=\"isolation-text\"></span></label>",
    "<button id=\"cancel-turn\" type=\"button\" data-web-message=\"cancelTurn\" hidden></button>",
    "<button id=\"logout\" type=\"button\" data-web-message=\"logout\"></button>",
    "</div>",
    "<p id=\"isolation-effect\" class=\"muted\" hidden></p>",
    "<p id=\"command-status\" class=\"muted\" aria-live=\"polite\"></p>",
    "</div>",
    "</div>",
    "</main>",
    "<script nonce=\"" + nonce + "\">",
    "(() => {",
    "  const boot = " + bootstrap + ";",
    "  const endpoint = \"/tailnet/v2/web\";",
    "  const status = document.getElementById(\"status\");",
    "  const assistant = document.getElementById(\"assistant\");",
    "  const command = document.getElementById(\"command\");",
    "  const input = document.getElementById(\"input\");",
    "  const attachments = document.getElementById(\"attachments\");",
    "  const cancelTurn = document.getElementById(\"cancel-turn\");",
    "  const commandStatus = document.getElementById(\"command-status\");",
    "  const logout = document.getElementById(\"logout\");",
    "  const reconnect = document.getElementById(\"reconnect\");",
    "  const ACCEPTED_IMAGE_TYPES = new Set([\"image/png\", \"image/jpeg\", \"image/gif\", \"image/webp\", \"image/bmp\"]);",
    "  let activeTurnId = null;",
    "  let snapshot = null;",
    "  let stream = null;",
    "  let activeScope = null;",
    "  let refreshInFlight = false;",
    "  let refreshPending = false;",
    "  let refreshRestart = false;",
    "  let refreshTimer = null;",
    "  let outputPollTimer = null;",
    "  let lastSnapshotRefreshAt = 0;",
    "  let snapshotSequence = 0;",
    "  let pageEnded = false;",
    "  const MIN_SNAPSHOT_REFRESH_MS = 1000;",
    "  function setStatus(value) { status.textContent = value; }",
    "  const attach = document.getElementById(\"attach\");",
    "  function showAssistant(text) { assistant.textContent = text; assistant.hidden = !text; }",
    "  function showAttached() {",
    "    const count = attachments.files ? attachments.files.length : 0;",
    "    document.getElementById(\"attach-text\").textContent = count === 0 ? workText(\"attachImages\") : workText(\"attachedImages\", { count });",
    "  }",
    "  attachments.addEventListener(\"change\", showAttached);",
    "  function requireReauthorization() {",
    "    pageEnded = true;",
    "    snapshot = null;",
    "    command.hidden = attach.hidden = true;",
    "    logout.hidden = true;",
    "    showAssistant(\"\");",
    "    status.hidden = true;",
    "    workReviews.revoke(message(\"reasonCodes.remote-controller-authority-revoked\"));",
    "    document.getElementById(\"conversation-page\").hidden = true;",
    "    document.getElementById(\"reconnect-state\").hidden = false;",
    "    reconnect.focus();",
    "    stopStream();",
    "  }",
    "  reconnect.addEventListener(\"click\", () => window.location.reload());",
    "  function request(path, init) {",
    "    const headers = new Headers((init && init.headers) || undefined);",
    "    headers.set(\"x-ave-tailnet-csrf\", boot.csrfToken);",
    "    if (boot.outputCardHeader) headers.set(boot.outputCardHeader, \"1\");",
    "    return fetch(path, Object.assign({ cache: \"no-store\", credentials: \"same-origin\" }, init || {}, { headers }));",
    "  }",
    TAILNET_WORK_REVIEW_SCRIPT,
    "  for (const label of document.querySelectorAll(\"[data-web-message]\")) label.textContent = workText(label.dataset.webMessage);",
    "  input.placeholder = workText(\"message\");",
    "  attachments.title = workText(\"attachments\");",
    "  assistant.setAttribute(\"aria-label\", workText(\"assistant\"));",
    "  async function stageSelectedImages(scope) {",
    "    const files = Array.from(attachments.files || []);",
    "    if (files.length > 5) throw refused(\"too-many-images\");",
    "    const ids = [];",
    "    for (const file of files) {",
    "      if (!(file instanceof File) || !ACCEPTED_IMAGE_TYPES.has(file.type) || file.size <= 0) throw refused(\"image-content-type-required\");",
    "      const response = await request(\"/tailnet/v3/web/attachments\", {",
    "        method: \"POST\",",
    "        headers: { \"content-type\": file.type, \"x-ave-tailnet-scope\": scope },",
    "        body: file,",
    "      });",
    "      const body = await response.json();",
    "      if (!response.ok || !body.ok || !body.attachment || typeof body.attachment.id !== \"string\" || body.attachment.scope !== scope) {",
    "        throw refused(body.error);",
    "      }",
    "      ids.push(body.attachment.id);",
    "    }",
    "    return ids;",
    "  }",
    "  function stopStream() {",
    "    if (stream !== null) stream.abort();",
    "    stream = null;",
    "    activeScope = null;",
    "  }",
    "  const waiting = document.getElementById(\"waiting\");",
    "  const isolation = document.getElementById(\"isolation\");",
    "  const isolationOff = document.getElementById(\"isolation-off\");",
    "  const isolationEffect = document.getElementById(\"isolation-effect\");",
    "  document.getElementById(\"isolation-text\").textContent = message(\"inputActionBar.conversationIsolationLabel\");",
    "  isolationEffect.textContent = message(\"inputActionBar.conversationIsolationEffect\");",
    "  // A row that does not fit: the checkbox takes the last row, so that its warning stands right below it.",
    "  const composeMore = document.getElementById(\"compose-more\");",
    "  function placeIsolation() {",
    "    composeMore.classList.remove(\"broken\");",
    "    const first = [...composeMore.children].find((item) => item.offsetHeight > 0);",
    "    const last = document.getElementById(\"logout\");",
    "    composeMore.classList.toggle(\"broken\", first !== undefined && last.offsetTop >= first.offsetTop + first.offsetHeight);",
    "  }",
    "  window.addEventListener(\"resize\", placeIsolation);",
    "  function showCompose() {",
    "    const held = snapshot?.waitingMessages;",
    "    const line = held ? workText(held.count === 1 ? \"waitingOne\" : \"waitingMany\", { count: held.count }) + (held.held ? \" · \" + workText(\"waitingHeld\") : \"\") : \"\";",
    "    if (waiting.textContent !== line) waiting.textContent = line;",
    "    waiting.hidden = line === \"\";",
    "    isolation.hidden = snapshot?.isolationOff === undefined;",
    "    if (!isolationOff.disabled) isolationOff.checked = snapshot?.isolationOff === true;",
    "    isolationEffect.hidden = isolation.hidden || !isolationOff.checked;",
    "    placeIsolation();",
    "  }",
    "  isolationOff.addEventListener(\"change\", async () => {",
    "    const scope = snapshot?.scope;",
    "    if (!scope) { showCompose(); return; }",
    "    isolationOff.disabled = true;",
    "    showCompose();",
    "    commandStatus.textContent = \"\";",
    "    try {",
    "      const response = await request(boot.workDecisionPath, {",
    "        method: \"POST\", headers: { \"content-type\": \"application/json\" },",
    "        body: JSON.stringify({ id: crypto.randomUUID(), scope, kind: \"isolation\", input: { off: isolationOff.checked } }),",
    "      });",
    "      const result = await response.json();",
    "      if (snapshot && response.ok && result.ok) snapshot.isolationOff = isolationOff.checked;",
    "      else if (!response.ok || !result.ok) commandStatus.textContent = workText(\"isolationFailed\");",
    "    } catch {",
    "      commandStatus.textContent = workText(\"submissionUnknown\");",
    "    }",
    "    isolationOff.disabled = false;",
    "    showCompose();",
    "    scheduleRefresh(false, 0);",
    "  });",
    "  async function refresh(restart) {",
    "    try {",
    "      snapshotSequence++;",
    "      const response = await request(endpoint + \"/snapshot\");",
    "      const body = await response.json();",
    "      if (pageEnded) return;",
    "      if (!response.ok || !body.ok) throw refused(body.error);",
    "      snapshot = body.snapshot;",
    "      workReviews.update(snapshot);",
    "      showAssistant(snapshot.assistantText);",
    "      setStatus(snapshot.busy ? workText(\"connected\") + \" · \" + workText(\"busy\") : workText(\"connected\"));",
    "      activeTurnId = snapshot.busy && snapshot.ownTurn || null;",
    "      cancelTurn.hidden = activeTurnId === null;",
    "      if (boot.canControl) command.hidden = attach.hidden = false;",
    "      showCompose();",
    "      if (restart || activeScope !== snapshot.scope) startEvents(snapshot.scope, snapshot.cursor);",
    "    } catch (error) {",
    "      if (pageEnded) return;",
    "      snapshot = null;",
    "      command.hidden = attach.hidden = true;",
    "      showCompose();",
    "      stopStream();",
    "      const code = error?.code;",
    "      const text = refusalText(code, \"snapshotFailed\");",
    "      if ([\"web-session-revoked\", \"web-session-required\", \"tailnet-owner-identity-unavailable\", \"tailnet-owner-identity-mismatch\", \"tailnet-role-required\"].includes(code)) { requireReauthorization(); return; }",
    "      else workReviews.clear(text);",
    "      setStatus(text);",
    "    }",
    "  }",
    "  function scheduleRefresh(restart, delay) {",
    "    if (pageEnded) return;",
    "    refreshRestart = refreshRestart || restart;",
    "    refreshPending = true;",
    "    if (refreshInFlight || refreshTimer !== null) return;",
    "    const wait = delay === undefined",
    "      ? Math.max(0, MIN_SNAPSHOT_REFRESH_MS - (Date.now() - lastSnapshotRefreshAt))",
    "      : delay;",
    "    refreshTimer = window.setTimeout(() => {",
    "      refreshTimer = null;",
    "      if (!refreshPending || pageEnded) return;",
    "      refreshPending = false;",
    "      const restartNow = refreshRestart;",
    "      refreshRestart = false;",
    "      refreshInFlight = true;",
    "      lastSnapshotRefreshAt = Date.now();",
    "      void refresh(restartNow).finally(() => {",
    "        refreshInFlight = false;",
    "        clearTimeout(outputPollTimer);",
    "        if (refreshPending) scheduleRefresh(false);",
    "        else if (snapshot?.outputCards && document.visibilityState === \"visible\") outputPollTimer = window.setTimeout(() => {",
    "          if (document.visibilityState === \"visible\") scheduleRefresh(false, 0);",
    "        }, 2500);",
    "      });",
    "    }, wait);",
    "  }",
    "",
    "  function eventName(frame) {",
    "    for (const line of frame.split(/\\r?\\n/)) {",
    "      if (line.startsWith(\"event:\")) return line.slice(6).trim();",
    "    }",
    "    return \"message\";",
    "  }",
    "",
    "  async function startEvents(scope, cursor) {",
    "    if (stream !== null && activeScope === scope) return;",
    "    stopStream();",
    "    const controller = new AbortController();",
    "    stream = controller;",
    "    activeScope = scope;",
    "    try {",
    "      const response = await request(endpoint + \"/events?scope=\" + encodeURIComponent(scope) + \"&afterCursor=\" + cursor, { signal: controller.signal });",
    "      if (response.status === 409) { const retry = !controller.signal.aborted; stopStream(); if (retry) scheduleRefresh(true, 0); return; }",
    "      if (!response.ok || response.body === null) throw new Error(\"stream failed\");",
    "      const reader = response.body.getReader();",
    "      const decoder = new TextDecoder();",
    "      let buffer = \"\";",
    "      while (!controller.signal.aborted) {",
    "        const chunk = await reader.read();",
    "        if (chunk.done) break;",
    "        buffer += decoder.decode(chunk.value, { stream: true });",
    "        let boundary;",
    "        while ((boundary = buffer.indexOf(\"\\n\\n\")) >= 0) {",
    "          const frame = buffer.slice(0, boundary);",
    "          buffer = buffer.slice(boundary + 2);",
    "          const type = eventName(frame);",
    "          if (type === \"reauthorize-required\") {",
    "            requireReauthorization();",
    "            return;",
    "          }",
    "          if (type === \"resync-required\" || type === \"reconnect-required\") {",
    "            const retry = !controller.signal.aborted;",
    "            stopStream();",
    "            if (retry) scheduleRefresh(true, 0);",
    "            return;",
    "          }",
    "          if (type === \"conversation\" && !controller.signal.aborted) scheduleRefresh(false);",
    "        }",
    "      }",
    "      if (!controller.signal.aborted) {",
    "        setStatus(workText(\"reconnecting\"));",
    "        stopStream();",
    "        scheduleRefresh(true, 0);",
    "      }",
    "    } catch (error) {",
    "      if (!controller.signal.aborted) {",
    "        setStatus(workText(\"reconnecting\"));",
    "        stopStream(); window.setTimeout(() => scheduleRefresh(true, 0), 1500);",
    "      }",
    "    }",
    "  }",
    "  const sendButton = document.getElementById(\"send\");",
    "  let retrySend = null;",
    "  command.addEventListener(\"submit\", async (event) => {",
    "    event.preventDefault();",
    "    if (snapshot === null || pageEnded || sendButton.disabled) return;",
    "    const scope = snapshot.scope;",
    "    const draft = input.value;",
    "    const text = draft.trim();",
    "    if (!text) return;",
    "    const files = attachments.files;",
    "    sendButton.disabled = true;",
    "    commandStatus.textContent = workText(\"sending\");",
    "    try {",
    "      // A slow hook or history load may outlive the connection. A manual retry",
    "      // of this same draft must use the original receipt and staged handles.",
    "      if (!retrySend || retrySend.scope !== scope || retrySend.text !== text || retrySend.files !== files) {",
    "        const attachmentIds = await stageSelectedImages(scope);",
    "        if (pageEnded || snapshot?.scope !== scope) return;",
    "        const id = typeof crypto.randomUUID === \"function\"",
    "          ? crypto.randomUUID()",
    "          : String(Date.now()) + \"-\" + Math.random().toString(36).slice(2);",
    "        retrySend = { id, text, files, scope, attachmentIds };",
    "      }",
    "      const { id, attachmentIds } = retrySend;",
    "      const response = await request(endpoint + \"/commands\", {",
    "        method: \"POST\",",
    "        headers: { \"content-type\": \"application/json\" },",
    "        body: JSON.stringify({",
    "          id, type: \"conversation.send\", input: text, scope,",
    "          ...(attachmentIds.length === 0 ? {} : { attachmentIds }),",
    "        }),",
    "      });",
    "      const body = await response.json();",
    "      if (!response.ok || !body.ok) {",
    "        if (body.error === \"attachment-unavailable\") retrySend = null;",
    "        throw refused(body.error);",
    "      }",
    "      if (!body.accepted || body.command?.id !== id || body.command.scope !== scope) throw refused();",
    "      retrySend = null;",
    "      if (pageEnded || snapshot?.scope !== scope) return;",
    "      if (!body.waiting) activeTurnId = body.turn && typeof body.turn.id === \"string\" ? body.turn.id : null;",
    "      cancelTurn.hidden = activeTurnId === null;",
    "      if (input.value === draft) input.value = \"\";",
    "      if (attachments.files === files) attachments.value = \"\";",
    "      showAttached();",
    "      commandStatus.textContent = workText(body.duplicate ? \"alreadyReceived\" : \"received\");",
    "      scheduleRefresh(false, 0);",
    "    } catch (error) {",
    "      commandStatus.textContent = error?.code === \"command-outcome-unknown\"",
    "        ? workText(\"sendUnconfirmed\") : refusalText(error?.code, \"sendFailed\");",
    "    } finally {",
    "      sendButton.disabled = false;",
    "    }",
    "  });",
    "  cancelTurn.addEventListener(\"click\", async () => {",
    "    if (snapshot === null || activeTurnId === null) return;",
    "    commandStatus.textContent = workText(\"cancelling\");",
    "    try {",
    "      const id = typeof crypto.randomUUID === \"function\"",
    "        ? crypto.randomUUID()",
    "        : String(Date.now()) + \"-\" + Math.random().toString(36).slice(2);",
    "      const response = await request(endpoint + \"/commands\", {",
    "        method: \"POST\",",
    "        headers: { \"content-type\": \"application/json\" },",
    "        body: JSON.stringify({ id, type: \"turn.cancel-own\", turnId: activeTurnId, scope: snapshot.scope }),",
    "      });",
    "      const body = await response.json();",
    "      if (!response.ok || !body.ok) throw refused(body.error);",
    "      activeTurnId = null;",
    "      cancelTurn.hidden = true;",
    "      commandStatus.textContent = workText(\"cancelled\");",
    "      scheduleRefresh(false, 0);",
    "    } catch (error) {",
    "      commandStatus.textContent = refusalText(error?.code, \"cancelFailed\");",
    "    }",
    "  });",
    "  logout.addEventListener(\"click\", async () => {",
    "    pageEnded = true;",
    "    snapshot = null;",
    "    command.hidden = attach.hidden = true;",
    "    workReviews.revoke(workText(\"disconnected\"));",
    "    try { await request(endpoint + \"/logout\", { method: \"POST\" }); } finally {",
    "      stopStream();",
    "      document.body.textContent = workText(\"disconnected\");",
    "    }",
    "  });",
    "  document.addEventListener(\"visibilitychange\", () => {",
    "    if (document.visibilityState === \"visible\") scheduleRefresh(false);",
    "  });",
    "  scheduleRefresh(true, 0);",
    "})();",
    "</script>",
    "</body>",
    "</html>",
  ].join("\n");
}

// Native control rejects Origin headers; browsers require a separate same-origin CSRF session.
async function routeControllerCommand(
  req: IncomingMessage,
  res: ServerResponse,
  options: TailnetSurfaceServerOptions,
  currentScope: TailnetObserverScopeReader,
  broker: TailnetControllerBroker,
  requestLimiter: TailnetRequestLimiter,
): Promise<void> {
  if ((req.method ?? "GET") !== "POST") {
    req.resume();
    sendJson(res, 405, { ok: false, error: "method-not-allowed" });
    return;
  }
  if (isTailnetNativeBrowserRequest(req.headers)) {
    req.resume();
    sendJson(res, 403, { ok: false, error: "browser-controller-not-ready" });
    return;
  }

  const login = authorizedTailnetLogin(req.headers, options.authorization, "controller");
  if (login === undefined) {
    req.resume();
    sendJson(res, 401, { ok: false, error: "unauthorized" });
    return;
  }
  if (!ownerAdmittedRequests.has(req) && !requestLimiter.accept(login, req.socket)) {
    req.resume();
    sendJson(res, 429, { ok: false, error: "tailnet-rate-limited" });
    return;
  }
  if (isTailnetNativeBrowserRequest(req.headers)) {
    req.resume();
    sendJson(res, 403, { ok: false, error: "browser-controller-not-ready" });
    return;
  }
  const decoded = await readTailnetControllerCommand(req);
  if (!decoded.ok) {
    sendJson(res, decoded.status, { ok: false, error: decoded.error });
    return;
  }
  const scope = currentScope();
  const pairedShare = resolvePairedShare(options, login, scope.conversationId, "control");
  if (pairedShare === null) {
    sendJson(res, 403, { ok: false, error: "pairing-share-required" });
    return;
  }
  // Startup refuses a controller without owner pairing; reaching here without its authorizer is a host contract violation.
  if (pairedShare === undefined) throw new Error("tailnet-controller-owner-pairing-required");

  if (decoded.command.scope !== scope.value) {
    sendSnapshotRequired(
      res,
      scope.value,
      options.projectionStore.snapshot(scope.conversationId, { busy: options.isConversationBusy() }).cursor,
    );
    return;
  }
  requestOwnerGuard(options)();
  const submitted = await broker.submit(decoded.command, scope.conversationId, pairedShare, () => {
    requestOwnerGuard(options)();
    return isTailnetShareScopeCurrent(pairedShare, currentScope, scope);
  });
  switch (submitted) {
    case "authority-revoked":
      sendJson(res, 403, { ok: false, error: "pairing-share-required" });
      return;
    case "accepted":
      sendJson(res, 202, {
        ...publicTurnResponse(decoded.command, login, pairedShare, options),
        ok: true,
        accepted: true,
        command: { id: decoded.command.id, scope: scope.value },
      });
      return;
    case "duplicate":
      sendJson(res, 202, {
        ok: true,
        ...publicTurnResponse(decoded.command, login, pairedShare, options),
        accepted: true,
        duplicate: true,
        command: { id: decoded.command.id, scope: scope.value },
      });
      return;
    case "idempotency-conflict":
      sendJson(res, 409, { ok: false, error: "idempotency-conflict" });
      return;
    case "waiting":
      sendJson(res, 202, {
        ok: true,
        accepted: true,
        waiting: true,
        command: { id: decoded.command.id, scope: scope.value },
      });
      return;
    case "streaming-active":
    case "attachment-while-running":
    case "queue-full":
      sendJson(res, 409, { ok: false, error: submitted });
      return;
    case "command-outcome-unknown":
      sendJson(res, 409, { ok: false, error: "command-outcome-unknown" });
      return;
    case "idempotency-capacity-reached":
      sendJson(res, 503, { ok: false, error: "idempotency-capacity-reached" });
      return;
    case "session-owner-paused":
    case "receipt-unavailable":
      sendJson(res, 503, { ok: false, error: submitted });
      return;
    case "attachment-unavailable":
      sendJson(res, 409, { ok: false, error: "attachment-unavailable" });
      return;
    case "turn-not-found":
      sendJson(res, 404, { ok: false, error: "turn-not-found" });
      return;
  }
}
async function routeTailnetAttachmentUpload(
  req: IncomingMessage,
  res: ServerResponse,
  options: TailnetSurfaceServerOptions,
  currentScope: TailnetObserverScopeReader,
  attachmentStore: TailnetAttachmentStagingStore,
  requestLimiter: TailnetRequestLimiter,
): Promise<void> {
  if ((req.method ?? "GET") !== "POST") {
    req.resume();
    sendJson(res, 405, { ok: false, error: "method-not-allowed" });
    return;
  }
  if (isTailnetNativeBrowserRequest(req.headers)) {
    req.resume();
    sendJson(res, 403, { ok: false, error: "browser-controller-not-ready" });
    return;
  }
  const login = authorizedTailnetLogin(req.headers, options.authorization, "controller");
  if (login === undefined) {
    req.resume();
    sendJson(res, 401, { ok: false, error: "unauthorized" });
    return;
  }
  if (!ownerAdmittedRequests.has(req) && !requestLimiter.accept(login, req.socket)) {
    req.resume();
    sendJson(res, 429, { ok: false, error: "tailnet-rate-limited" });
    return;
  }
  const requestedScope = parseScope(singleHeader(req.headers, TAILNET_ATTACHMENT_SCOPE_HEADER) ?? null);
  const mimeType = tailnetAttachmentMimeType(singleHeader(req.headers, "content-type"));
  if (requestedScope === undefined || requestedScope === "invalid") {
    req.resume();
    sendJson(res, 400, { ok: false, error: "invalid-attachment-scope" });
    return;
  }
  if (mimeType === undefined) {
    req.resume();
    sendJson(res, 415, { ok: false, error: "image-content-type-required" });
    return;
  }

  let scope: TailnetObserverScope;
  try {
    scope = currentScope();
  } catch {
    req.resume();
    sendJson(res, 503, { ok: false, error: "conversation-unavailable" });
    return;
  }
  const pairedShare = resolvePairedShare(options, login, scope.conversationId, "control");
  if (pairedShare === null || pairedShare === undefined) {
    req.resume();
    sendJson(res, 403, { ok: false, error: "pairing-share-required" });
    return;
  }
  if (requestedScope !== scope.value) {
    req.resume();
    sendSnapshotRequired(
      res,
      scope.value,
      options.projectionStore.snapshot(scope.conversationId, { busy: options.isConversationBusy() }).cursor,
    );
    return;
  }

  const body = await readTailnetBodyBytes(req, MAX_TAILNET_ATTACHMENT_BYTES);
  if (!body.ok) {
    sendJson(res, body.status, {
      ok: false,
      error: body.status === 413 ? "attachment-body-too-large" : "invalid-attachment",
    });
    return;
  }

  // Recheck pairing and scope after uploads so revoked or switched shares cannot retain usable staged objects.
  let latestScope: TailnetObserverScope;
  try {
    latestScope = currentScope();
  } catch {
    sendJson(res, 503, { ok: false, error: "conversation-unavailable" });
    return;
  }
  const latestPairedShare = resolvePairedShare(
    options,
    login,
    latestScope.conversationId,
    "control",
  );
  if (latestPairedShare === null || latestPairedShare === undefined) {
    sendJson(res, 403, { ok: false, error: "pairing-share-required" });
    return;
  }
  if (requestedScope !== latestScope.value) {
    sendSnapshotRequired(
      res,
      latestScope.value,
      options.projectionStore.snapshot(latestScope.conversationId, {
        busy: options.isConversationBusy(),
      }).cursor,
    );
    return;
  }
  const staged = attachmentStore.stage({
    ownerKey: pairedAttachmentOwnerKey(latestPairedShare),
    isCurrent: () => isTailnetShareScopeCurrent(latestPairedShare, currentScope, latestScope),
    mimeType,
    bytes: body.bytes,
  });
  if (staged === null) {
    sendJson(res, 409, { ok: false, error: "attachment-unavailable" });
    return;
  }
  sendJson(res, 202, {
    ok: true,
    attachment: {
      id: staged.id,
      expiresAt: staged.expiresAt,
      scope: latestScope.value,
    },
  });
}

async function routeTailnetWebAttachmentUpload(
  req: IncomingMessage,
  res: ServerResponse,
  options: TailnetSurfaceServerOptions,
  web: TailnetWebRuntime,
  currentScope: TailnetObserverScopeReader,
  attachmentStore: TailnetAttachmentStagingStore,
  requestLimiter: TailnetRequestLimiter,
): Promise<void> {
  if ((req.method ?? "GET") !== "POST") {
    req.resume();
    sendTailnetWebJson(res, web, 405, { ok: false, error: "method-not-allowed" });
    return;
  }
  const authorization = authorizeTailnetWebRequest(
    req,
    res,
    options,
    web,
    currentScope,
    requestLimiter,
    "control",
    true,
  );
  if (authorization === null) return;
  const requestedScope = parseScope(singleHeader(req.headers, TAILNET_ATTACHMENT_SCOPE_HEADER) ?? null);
  const mimeType = tailnetAttachmentMimeType(singleHeader(req.headers, "content-type"));
  if (requestedScope === undefined || requestedScope === "invalid") {
    req.resume();
    sendTailnetWebJson(res, web, 400, { ok: false, error: "invalid-attachment-scope" });
    return;
  }
  if (mimeType === undefined) {
    req.resume();
    sendTailnetWebJson(res, web, 415, { ok: false, error: "image-content-type-required" });
    return;
  }
  if (requestedScope !== authorization.scope.value) {
    req.resume();
    sendTailnetWebSnapshotRequired(
      res,
      web,
      authorization.scope.value,
      options.projectionStore.snapshot(authorization.scope.conversationId, {
        busy: options.isConversationBusy(),
      }).cursor,
    );
    return;
  }
  const body = await readTailnetBodyBytes(req, MAX_TAILNET_ATTACHMENT_BYTES);
  if (!body.ok) {
    sendTailnetWebJson(res, web, body.status, {
      ok: false,
      error: body.status === 413 ? "attachment-body-too-large" : "invalid-attachment",
    });
    return;
  }
  const reauthorized = authorizeTailnetWebRequest(
    req,
    res,
    options,
    web,
    currentScope,
    requestLimiter,
    "control",
    false,
  );
  if (reauthorized === null) return;
  if (requestedScope !== reauthorized.scope.value) {
    sendTailnetWebSnapshotRequired(
      res,
      web,
      reauthorized.scope.value,
      options.projectionStore.snapshot(reauthorized.scope.conversationId, {
        busy: options.isConversationBusy(),
      }).cursor,
    );
    return;
  }
  const staged = attachmentStore.stage({
    ownerKey: pairedAttachmentOwnerKey(reauthorized.pairedShare),
    isCurrent: () => isTailnetShareScopeCurrent(
      reauthorized.pairedShare,
      currentScope,
      reauthorized.scope,
    ),
    mimeType,
    bytes: body.bytes,
  });
  if (staged === null) {
    sendTailnetWebJson(res, web, 409, { ok: false, error: "attachment-unavailable" });
    return;
  }
  sendTailnetWebJson(res, web, 202, {
    ok: true,
    attachment: {
      id: staged.id,
      expiresAt: staged.expiresAt,
      scope: reauthorized.scope.value,
    },
  });
}

function isTailnetShareScopeCurrent(
  pairedShare: TailnetPairedShareAuthorization,
  currentScope: TailnetObserverScopeReader,
  expectedScope: TailnetObserverScope,
): boolean {
  if (!isPairedShareCurrent(pairedShare)) return false;
  try {
    const latest = currentScope();
    return latest.conversationId === expectedScope.conversationId && latest.value === expectedScope.value;
  } catch {
    return false;
  }
}

// Redeeming a code creates a pending pairing; the local owner must approve and create a scoped share.
async function routePairingClaim(
  req: IncomingMessage,
  res: ServerResponse,
  options: TailnetSurfaceServerOptions,
  requestLimiter: TailnetRequestLimiter,
): Promise<void> {
  if ((req.method ?? "GET") !== "POST") {
    req.resume();
    sendJson(res, 405, { ok: false, error: "method-not-allowed" });
    return;
  }
  if (isTailnetNativeBrowserRequest(req.headers)) {
    req.resume();
    sendJson(res, 403, { ok: false, error: "browser-pairing-not-ready" });
    return;
  }

  const login = authorizedTailnetLogin(req.headers, options.authorization, "pairing");
  if (login === undefined) {
    req.resume();
    sendJson(res, 401, { ok: false, error: "unauthorized" });
    return;
  }
  if (!ownerAdmittedRequests.has(req) && !requestLimiter.accept(login, req.socket)) {
    req.resume();
    sendJson(res, 429, { ok: false, error: "tailnet-rate-limited" });
    return;
  }
  if (isTailnetNativeBrowserRequest(req.headers)) {
    req.resume();
    sendJson(res, 403, { ok: false, error: "browser-pairing-not-ready" });
    return;
  }
  const decoded = await readTailnetPairingClaim(req);
  if (!decoded.ok) {
    sendJson(res, decoded.status, { ok: false, error: decoded.error });
    return;
  }
  const actorId = options.pairedSharing?.actorIdFor(login);
  if (actorId === null || actorId === undefined || options.pairing === undefined) {
    sendJson(res, 401, { ok: false, error: "unauthorized" });
    return;
  }
  let claim: { readonly expiresAt: number } | null;
  try {
    claim = await options.pairing.claimInvitation(decoded.code, actorId, requestOwnerGuard(options));
  } catch (error) {
    if (error instanceof TailnetOwnerIdentityError) { sendJson(res, 403, { ok: false, error: error.code }); return; }
    sendJson(res, 503, { ok: false, error: "pairing-store-unavailable" });
    return;
  }
  if (claim === null) {
    sendJson(res, 409, { ok: false, error: "pairing-code-unavailable" });
    return;
  }
  sendJson(res, 202, {
    ok: true,
    pending: true,
    expiresAt: claim.expiresAt,
  });
}

// Browser pairing claims require Fetch Metadata, Origin, and cookie-bound CSRF; native claims still reject browsers.
async function routeTailnetWebPairingClaim(
  req: IncomingMessage,
  res: ServerResponse,
  options: TailnetSurfaceServerOptions,
  web: TailnetWebRuntime,
  requestLimiter: TailnetRequestLimiter,
): Promise<void> {
  if ((req.method ?? "GET") !== "POST") {
    req.resume();
    sendTailnetWebJson(res, web, 405, { ok: false, error: "method-not-allowed" });
    return;
  }
  if (!isSameOriginTailnetWebRequest(req.headers, web.origin)) {
    req.resume();
    sendTailnetWebJson(res, web, 403, { ok: false, error: "same-origin-required" });
    return;
  }
  const cookieToken = readTailnetWebCookie(req.headers);
  if (cookieToken === undefined) {
    req.resume();
    sendTailnetWebJson(res, web, 401, { ok: false, error: "web-session-required" }, true);
    return;
  }
  const csrfToken = singleHeader(req.headers, WEB_CSRF_HEADER);
  if (csrfToken === undefined || !web.sessions.resolvePairingEntryMutation(cookieToken, csrfToken)) {
    req.resume();
    sendTailnetWebJson(res, web, 403, { ok: false, error: "csrf-required" });
    return;
  }
  const login = authorizedTailnetLogin(req.headers, options.authorization, "pairing");
  if (login === undefined) {
    req.resume();
    sendTailnetWebJson(res, web, 403, { ok: false, error: "tailnet-role-required" });
    return;
  }
  if (!ownerAdmittedRequests.has(req) && !requestLimiter.accept(login, req.socket)) {
    req.resume();
    sendTailnetWebJson(res, web, 429, { ok: false, error: "tailnet-rate-limited" });
    return;
  }
  const decoded = await readTailnetPairingClaim(req, true);
  if (!decoded.ok) {
    sendTailnetWebJson(res, web, decoded.status, { ok: false, error: decoded.error });
    return;
  }
  const actorId = options.pairedSharing?.actorIdFor(login);
  if (actorId === null || actorId === undefined || options.pairing === undefined) {
    sendTailnetWebJson(res, web, 403, { ok: false, error: "tailnet-role-required" });
    return;
  }
  let claim: { readonly expiresAt: number } | null;
  try {
    claim = await options.pairing.claimInvitation(decoded.code, actorId, requestOwnerGuard(options), decoded.label);
  } catch (error) {
    if (error instanceof TailnetOwnerIdentityError) { sendTailnetWebJson(res, web, 403, { ok: false, error: error.code }); return; }
    sendTailnetWebJson(res, web, 503, { ok: false, error: "pairing-store-unavailable" });
    return;
  }
  if (claim === null) {
    sendTailnetWebJson(res, web, 409, { ok: false, error: "pairing-code-unavailable" });
    return;
  }
  sendTailnetWebJson(res, web, 202, { ok: true, pending: true, expiresAt: claim.expiresAt });
}

type DecodedTailnetControllerCommand =
  | { readonly ok: true; readonly command: TailnetControllerCommand }
  | {
    readonly ok: false;
    readonly status: 400 | 413 | 415;
    readonly error: "invalid-command" | "command-body-too-large" | "content-type-required";
  };

async function readTailnetControllerCommand(
  req: IncomingMessage,
): Promise<DecodedTailnetControllerCommand> {
  const body = await readTailnetJsonBody(req, MAX_COMMAND_BODY_BYTES);
  if (!body.ok) {
    return {
      ok: false,
      status: body.status,
      error: body.status === 415
        ? "content-type-required"
        : body.status === 413
          ? "command-body-too-large"
          : "invalid-command",
    };
  }
  const command = parseTailnetControllerCommand(body.value);
  return command === undefined
    ? { ok: false, status: 400, error: "invalid-command" }
    : { ok: true, command };
}
type DecodedTailnetJsonBody =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly status: 400 | 413 | 415 };

async function readTailnetJsonBody(
  req: IncomingMessage,
  maxBytes: number,
): Promise<DecodedTailnetJsonBody> {
  if (!isJsonContentType(singleHeader(req.headers, "content-type"))) {
    req.resume();
    return { ok: false, status: 415 };
  }
  const body = await readTailnetBodyBytes(req, maxBytes);
  if (!body.ok) return body;
  try {
    return { ok: true, value: JSON.parse(body.bytes.toString("utf8")) };
  } catch {
    return { ok: false, status: 400 };
  }
}

type TailnetBodyBytes =
  | { readonly ok: true; readonly bytes: Buffer }
  | { readonly ok: false; readonly status: 400 | 413 };

/** Bound declared and observed bytes, draining on early refusal; empty bodies are refused. */
async function readTailnetBodyBytes(
  req: IncomingMessage,
  maxBytes: number,
): Promise<TailnetBodyBytes> {
  const declaredLength = parseContentLength(singleHeader(req.headers, "content-length"));
  if (declaredLength === "invalid") {
    req.resume();
    return { ok: false, status: 400 };
  }
  if (declaredLength !== undefined && declaredLength > maxBytes) {
    req.resume();
    return { ok: false, status: 413 };
  }

  const chunks: Buffer[] = [];
  let length = 0;
  try {
    for await (const chunk of req) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      length += bytes.length;
      if (length > maxBytes) {
        req.resume();
        return { ok: false, status: 413 };
      }
      chunks.push(bytes);
    }
  } catch {
    return { ok: false, status: 400 };
  }
  return length === 0
    ? { ok: false, status: 400 }
    : { ok: true, bytes: Buffer.concat(chunks, length) };
}

type DecodedTailnetPairingClaim =
  | { readonly ok: true; readonly code: string; readonly label?: string }
  | {
    readonly ok: false;
    readonly status: 400 | 413 | 415;
    readonly error: "invalid-pairing-claim" | "pairing-body-too-large" | "content-type-required";
  };

async function readTailnetPairingClaim(
  req: IncomingMessage,
  allowLabel = false,
): Promise<DecodedTailnetPairingClaim> {
  const body = await readTailnetJsonBody(req, MAX_PAIRING_BODY_BYTES);
  if (!body.ok) {
    return {
      ok: false,
      status: body.status,
      error: body.status === 415
        ? "content-type-required"
        : body.status === 413
          ? "pairing-body-too-large"
          : "invalid-pairing-claim",
    };
  }
  if (
    !isRecord(body.value)
    || !hasExactOwnKeys(body.value, allowLabel && Object.hasOwn(body.value, "label") ? ["code", "label"] : ["code"])
    || !isPairingInvitationCode(body.value.code)
  ) {
    return { ok: false, status: 400, error: "invalid-pairing-claim" };
  }
  const label = sanitizeTailnetDeviceLabel(body.value.label);
  return { ok: true, code: body.value.code, ...(label === null ? {} : { label }) };
}

function isPairingInvitationCode(value: unknown): value is string {
  return typeof value === "string" && /^ave-pair-v1\.[A-Za-z0-9_-]{43}$/.test(value);
}

function parseTailnetControllerCommand(value: unknown): TailnetControllerCommand | undefined {
  if (!isRecord(value) || !isControllerCommandId(value.id)) return undefined;
  const scope = parseScope(typeof value.scope === "string" ? value.scope : null);
  if (scope === undefined || scope === "invalid") return undefined;

  if (value.type === "conversation.send") {
    const hasAttachments = Object.prototype.hasOwnProperty.call(value, "attachmentIds");
    if (
      !hasExactOwnKeys(
        value,
        hasAttachments
          ? ["id", "type", "input", "attachmentIds", "scope"]
          : ["id", "type", "input", "scope"],
      )
      || typeof value.input !== "string"
      || value.input.trim().length === 0
      || value.input.length > 24_000
    ) {
      return undefined;
    }
    const attachmentIds = value.attachmentIds;
    if (
      attachmentIds !== undefined
      && (
        !Array.isArray(attachmentIds)
        || attachmentIds.length === 0
        || attachmentIds.length > MAX_SUBSCRIPTION_PROMPT_ATTACHMENTS
        || !attachmentIds.every((id) => isTailnetAttachmentId(id))
        || new Set(attachmentIds).size !== attachmentIds.length
      )
    ) {
      return undefined;
    }
    return {
      id: value.id,
      type: value.type,
      input: value.input,
      ...(attachmentIds === undefined ? {} : { attachmentIds: Object.freeze([...attachmentIds]) }),
      scope,
    };
  }

  if (
    value.type !== "turn.cancel-own"
    || !hasExactOwnKeys(value, ["id", "type", "turnId", "scope"])
    || !isTailnetPublicTurnId(value.turnId)
  ) {
    return undefined;
  }
  return { id: value.id, type: value.type, turnId: value.turnId, scope };
}

function createTailnetControllerBroker(
  commandPort: ConversationCommandPort,
  receiptStore: TailnetControllerReceiptStore,
  attachmentStore: TailnetAttachmentStagingStore,
  log: ((message: string) => void) | undefined,
): TailnetControllerBroker {
  const submit = commandPort.submit;
  if (typeof submit !== "function" || typeof commandPort.execute !== "function") {
    throw new Error("tailnet controller requires a reservable conversation command port");
  }
  const ownerId = randomUUID();
  // Keep failed receipt persistence blocked locally and reserved durably so restart cannot replay uncertain work.
  const outcomeUnknownKeys = new Set<string>();
  // The receipt store calls a same-owner reservation a duplicate before the
  // profile has decided. A concurrent retry must see that same decision.
  const admissions = new Map<string, Promise<ControllerSubmitResult>>();
  const settle = async (keyDigest: string): Promise<void> => {
    try {
      await receiptStore.settle({ keyDigest, ownerId });
    } catch {
      outcomeUnknownKeys.add(keyDigest);
      log?.("controller receipt settlement failed; replay is blocked");
    }
  };
  const releaseReceipt = async (keyDigest: string): Promise<boolean> => {
    try {
      await receiptStore.releaseReserved({ keyDigest, ownerId });
      return true;
    } catch {
      outcomeUnknownKeys.add(keyDigest);
      log?.("controller receipt release failed; replay is blocked");
      return false;
    }
  };
  const actorOf = (pairedShare: TailnetPairedShareAuthorization) => createTailnetControllerActor(
    pairedShare.actorId.slice("tailnet:".length),
    {
      pairedShare: pairedShare.pairedShare,
      pairedShareGuard: pairedShare.pairedShareGuard,
    },
  );

  return {
    ownTurn: (pairedShare) => commandPort.ownTurn?.(actorOf(pairedShare)),

    async submit(command, privateConversationId, pairedShare, current): Promise<ControllerSubmitResult> {
      // Startup refuses a controller without owner pairing, so every submitted command carries a paired share.
      const actor = actorOf(pairedShare);
      const keyDigest = controllerReceiptKeyDigest(actor.actorId, command.id);
      let reservation;
      try {
        reservation = await receiptStore.reserve({
          keyDigest,
          intentDigest: commandDigest(command),
          conversationDigest: privateConversationDigest(privateConversationId),
          ownerId,
        }, current);
      } catch {
        if (!current()) return "authority-revoked";
        log?.("controller receipt reserve failed; command was not submitted");
        return "receipt-unavailable";
      }
      // The window, selected conversation, paired share or browser session can change during a locked write.
      let admitted = false;
      try {
        admitted = current();
      } finally {
        if (!admitted && reservation.kind === "reserved") await releaseReceipt(keyDigest);
      }
      if (!admitted) return "authority-revoked";
      switch (reservation.kind) {
        case "duplicate": {
          const pending = admissions.get(keyDigest);
          if (pending) {
            const result = await pending;
            if (result !== "accepted") return result;
          }
          return outcomeUnknownKeys.has(keyDigest) ? "command-outcome-unknown" : "duplicate";
        }
        case "outcome-unknown":
          return "command-outcome-unknown";
        case "conflict":
          return "idempotency-conflict";
        case "capacity-exhausted":
          return "idempotency-capacity-reached";
        case "reserved":
          break;
      }

      if (command.type === "turn.cancel-own") {
        try {
          const cancellation = await commandPort.execute(actor, {
            kind: "turn.cancel-own",
            turnId: command.turnId,
          });
          if (
            "ok" in cancellation
            && cancellation.ok === true
            && "cancelled" in cancellation
            && cancellation.cancelled === true
          ) {
            await settle(keyDigest);
            return "accepted";
          }
        } catch {
          outcomeUnknownKeys.add(keyDigest);
          log?.("controller cancellation admission threw; replay is blocked");
          return "command-outcome-unknown";
        }
        return await releaseReceipt(keyDigest) ? "turn-not-found" : "command-outcome-unknown";
      }

      let claim;
      if (command.attachmentIds !== undefined) {
        claim = attachmentStore.reserve(
          pairedAttachmentOwnerKey(pairedShare),
          command.attachmentIds,
        );
        if (claim === null) {
          return await releaseReceipt(keyDigest) ? "attachment-unavailable" : "command-outcome-unknown";
        }
      }

      const publicTurn = {
        turnId: tailnetPublicTurnId(actor.actorId, command.id),
        abortController: new AbortController(),
      };
      let submission;
      try {
        submission = submit.call(commandPort, actor, {
          kind: "message.send",
          // The host owns provenance, persona, session selection, and paths; the wire accepts only staged image handles.
          payload: {
            input: command.input,
            ...(claim === undefined ? {} : { attachments: claim.attachments }),
          },
          publicTurn,
        });
      } catch {
        // An adapter throw cannot prove the lease was never admitted; retain the reservation to prevent duplicate work.
        if (claim !== undefined) attachmentStore.release(claim);
        outcomeUnknownKeys.add(keyDigest);
        log?.("controller command admission threw; replay is blocked");
        return "command-outcome-unknown";
      }
      if (submission === null || submission.refused) {
        if (claim !== undefined) attachmentStore.release(claim);
        if (!await releaseReceipt(keyDigest)) return "command-outcome-unknown";
        return submission?.refused ?? "streaming-active";
      }

      const { admission, requestId, waiting, completion } = submission;
      const image = claim;
      const accept = (): ControllerSubmitResult => {
        try {
          if (image !== undefined) attachmentStore.commit(image);
        } catch {
          outcomeUnknownKeys.add(keyDigest);
          log?.("controller attachment commit failed; replay is blocked");
          return "command-outcome-unknown";
        }
        void completion.then(() => settle(keyDigest), () => settle(keyDigest));
        return waiting ? "waiting" : "accepted";
      };
      if (waiting) return accept();

      // Observe a possible early rejection without settling a receipt for
      // work that never started. Never wait for the model here.
      void completion.catch(() => {});
      const invalidReply = () => {
        outcomeUnknownKeys.add(keyDigest);
        return "command-outcome-unknown" as const;
      };
      if (!admission) return invalidReply();
      const decision = admission.then(async (reply): Promise<ControllerSubmitResult> => {
        if (requestId !== publicTurn.turnId || reply.requestId !== requestId) return invalidReply();
        if (reply.status === "accepted") return accept();
        if (image !== undefined) attachmentStore.release(image);
        if (!await releaseReceipt(keyDigest)) return "command-outcome-unknown";
        if (!isPairedShareCurrent(pairedShare)) return "authority-revoked";
        return sessionTurnOwnerPaused() ? "session-owner-paused" : "receipt-unavailable";
      }, invalidReply);
      admissions.set(keyDigest, decision);
      try {
        return await decision;
      } finally {
        admissions.delete(keyDigest);
      }
    },

    revalidatePairedTurns(): void {
      try {
        commandPort.revalidatePublicTurns?.();
      } catch {
        log?.("controller public-turn revalidation failed");
      }
    },
  };
}

function requestOwnerGuard(options: TailnetSurfaceServerOptions): () => void {
  if (!options.assertOwnerIdentity) throw new TailnetOwnerIdentityError("tailnet-owner-identity-unavailable");
  return options.assertOwnerIdentity;
}

function resolvePairedShare(
  options: TailnetSurfaceServerOptions,
  login: string,
  conversationId: string,
  required: "observe" | "control",
): TailnetPairedShareAuthorization | null | undefined {
  const authorizer = options.pairedSharing;
  if (authorizer === undefined) return undefined;
  if (options.requestOwnerEvidence === undefined) throw new Error("tailnet-owner-evidence-required");
  try {
    const authority = authorizer.authorize(login, conversationId, required, options.requestOwnerEvidence);
    return authority !== null && isPairedShareCurrent(authority) ? authority : null;
  } catch {
    return null;
  }
}

function isPairedShareCurrent(authority: TailnetPairedShareAuthorization): boolean {
  try {
    return authority.pairedShareGuard.isCurrent(authority.pairedShare);
  } catch {
    return false;
  }
}

function pairedAttachmentOwnerKey(authority: TailnetPairedShareAuthorization): string {
  const binding = authority.pairedShare;
  return createHash("sha256").update([
    "tailnet-attachment-v1",
    authority.actorId,
    binding.pairingId,
    String(binding.pairingEpoch),
    binding.shareId,
    String(binding.shareEpoch),
    binding.scope,
  ].join("\u0000"), "utf8").digest("hex");
}

function identityDigest(login: string): string {
  return sha256Hex(login);
}

function createTailnetRequestLimiter(
  maxRequestsPerWindow: number,
  windowMs: number,
): TailnetRequestLimiter {
  const buckets = new Map<string, { startedAt: number; count: number }>();
  // Pin identity to the socket's first authorized login; connection caps bound the number of buckets.
  // Store only login digests.
  const pinnedIdentity = new WeakMap<Socket, string>();
  return {
    accept(login, socket): boolean {
      const now = Date.now();
      for (const [key, bucket] of buckets) {
        if (now - bucket.startedAt >= windowMs) buckets.delete(key);
      }
      let key = pinnedIdentity.get(socket);
      if (key === undefined) {
        key = identityDigest(login);
        pinnedIdentity.set(socket, key);
      }
      const current = buckets.get(key);
      if (current === undefined) {
        if (buckets.size >= MAX_TRACKED_RATE_IDENTITIES) {
          // Evict the oldest bucket at capacity; accepting an early window reset avoids denying every new identity.
          const oldestKey = buckets.keys().next().value;
          if (oldestKey !== undefined) buckets.delete(oldestKey);
        }
        buckets.set(key, { startedAt: now, count: 1 });
        return true;
      }
      if (now - current.startedAt >= windowMs) {
        buckets.set(key, { startedAt: now, count: 1 });
        return true;
      }
      if (current.count >= maxRequestsPerWindow) return false;
      current.count += 1;
      return true;
    },
  };
}

function commandDigest(command: TailnetControllerCommand): string {
  const semantic = command.type === "conversation.send"
    ? {
      type: command.type,
      input: command.input,
      attachmentIds: command.attachmentIds ?? [],
    }
    : {
      type: command.type,
      turnId: command.turnId,
    };
  return sha256Hex(JSON.stringify(semantic));
}

function publicTurnResponse(
  command: TailnetControllerCommand,
  login: string,
  pairedShare: TailnetPairedShareAuthorization,
  options: TailnetSurfaceServerOptions,
): Readonly<Record<string, unknown>> {
  const denial = controllerAuthorityDenial(login, pairedShare, options);
  return command.type === "conversation.send"
    ? {
      turn: {
        id: tailnetPublicTurnId(pairedShare.actorId, command.id),
        ...(denial === undefined ? {} : { denied: true, error: denial }),
      },
    }
    : {};
}

// Suspension is recoverable by the same owner with a fresh request; revocation needs pairing again.
function controllerAuthorityDenial(
  login: string,
  pairedShare: TailnetPairedShareAuthorization,
  options: TailnetSurfaceServerOptions,
): "remote-controller-authority-suspended" | "remote-controller-authority-revoked" | undefined {
  try {
    requestOwnerGuard(options)();
  } catch {
    // The request's identity evidence no longer holds. Unavailable identity, or a recovery to this same owner, suspends; a confirmed different owner revokes.
    const owner = options.pairedSharing?.currentOwnerLogin();
    return owner === null || owner === login ? "remote-controller-authority-suspended" : "remote-controller-authority-revoked";
  }
  return isPairedShareCurrent(pairedShare) ? undefined : "remote-controller-authority-revoked";
}

function controllerReceiptKeyDigest(actorId: string, commandId: string): string {
  return sha256Hex(`${actorId}\u0000${commandId}`);
}

function tailnetPublicTurnId(actorId: string, commandId: string): string {
  const digest = controllerReceiptKeyDigest(actorId, commandId);
  return "tailnet-turn_" + Buffer.from(digest, "hex").toString("base64url");
}
function privateConversationDigest(conversationId: string): string {
  return sha256Hex(conversationId);
}

function isTailnetControllerReceiptStore(value: unknown): value is TailnetControllerReceiptStore {
  return typeof value === "object" && value !== null
    && typeof (value as { reserve?: unknown }).reserve === "function"
    && typeof (value as { releaseReserved?: unknown }).releaseReserved === "function"
    && typeof (value as { settle?: unknown }).settle === "function";
}

function isTailnetAttachmentStagingStore(value: unknown): value is TailnetAttachmentStagingStore {
  return typeof value === "object" && value !== null
    && typeof (value as { stage?: unknown }).stage === "function"
    && typeof (value as { reserve?: unknown }).reserve === "function"
    && typeof (value as { commit?: unknown }).commit === "function"
    && typeof (value as { release?: unknown }).release === "function"
    && typeof (value as { discardStale?: unknown }).discardStale === "function"
    && typeof (value as { clear?: unknown }).clear === "function";
}

function isTailnetWebSessionStore(value: unknown): value is TailnetWebSessionStore {
  return typeof value === "object"
    && value !== null
    && typeof (value as { issue?: unknown }).issue === "function"
    && typeof (value as { issuePageCsrf?: unknown }).issuePageCsrf === "function"
    && typeof (value as { issuePairingEntry?: unknown }).issuePairingEntry === "function"
    && typeof (value as { resolvePairingEntryMutation?: unknown }).resolvePairingEntryMutation === "function"
    && typeof (value as { resolve?: unknown }).resolve === "function"
    && typeof (value as { resolveMutation?: unknown }).resolveMutation === "function"
    && typeof (value as { revoke?: unknown }).revoke === "function"
    && typeof (value as { clear?: unknown }).clear === "function"
    && typeof (value as { subscribe?: unknown }).subscribe === "function";
}

function isJsonContentType(value: string | undefined): boolean {
  return value?.split(";", 1)[0]?.trim().toLowerCase() === "application/json";
}

function tailnetAttachmentMimeType(value: string | undefined): string | undefined {
  const mimeType = value?.trim().toLowerCase();
  return mimeType === "image/png"
    || mimeType === "image/jpeg"
    || mimeType === "image/gif"
    || mimeType === "image/webp"
    || mimeType === "image/bmp"
    ? mimeType
    : undefined;
}
function parseContentLength(value: string | undefined): number | undefined | "invalid" {
  if (value === undefined) return undefined;
  if (!/^(0|[1-9]\d*)$/.test(value)) return "invalid";
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : "invalid";
}

function isControllerCommandId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/.test(value);
}

function isTailnetAttachmentId(value: unknown): value is string {
  return typeof value === "string"
    && UUID_PATTERN.test(value);
}
function isTailnetPublicTurnId(value: unknown): value is string {
  return typeof value === "string" && /^tailnet-turn_[A-Za-z0-9_-]{43}$/.test(value);
}

function hasExactOwnKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const keys = Object.keys(value);
  return keys.length === expected.length
    && expected.every((key) => Object.prototype.hasOwnProperty.call(value, key));
}

function handleEvents(
  req: IncomingMessage,
  res: ServerResponse,
  store: SharedConversationProjectionStore,
  conversationId: string,
  afterCursor: number | undefined,
  liveStreams: Set<() => void>,
  pairedShare: TailnetPairedShareAuthorization | undefined,
  pairedShareStreamChecks: Set<() => void>,
  scope: TailnetObserverScope,
  currentScope: TailnetObserverScopeReader,
  maxStreamLifetimeMs: number,
  sessionGuard: TailnetStreamSessionGuard | undefined = undefined,
  lifetimeAction: "reauthorize" | "reconnect" = "reauthorize",
  refreshOwnerIdentity?: () => Promise<boolean>,
): void {
  let cleaned = false;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let scopeCheck: ReturnType<typeof setInterval> | undefined;
  let maximumLifetime: ReturnType<typeof setTimeout> | undefined;
  let unsubscribe: (() => void) | undefined;
  let endStream: () => void = () => {};

  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    if (heartbeat) {
      clearInterval(heartbeat);
      heartbeat = undefined;
    }
    if (scopeCheck) {
      clearInterval(scopeCheck);
      scopeCheck = undefined;
    }
    if (maximumLifetime) {
      clearTimeout(maximumLifetime);
      maximumLifetime = undefined;
    }
    unsubscribe?.();
    unsubscribe = undefined;
    liveStreams.delete(endStream);
    pairedShareStreamChecks.delete(reauthorizeIfPairingShareChanged);
    sessionGuard?.checks.delete(reauthorizeIfSessionChanged);
    req.off("close", cleanup);
    res.off("close", cleanup);
  };

  const writer = createSseFrameWriter(res, cleanup, () => cleaned);
  const writeOrClose = writer.writeOrClose;
  endStream = writer.endStream;
  const reauthorizeIfPairingShareChanged = (): boolean => {
    if (pairedShare === undefined || isPairedShareCurrent(pairedShare)) return false;
    if (!writeOrClose(formatReauthorizeRequiredEvent(scope.value))) return true;
    endStream();
    return true;
  };

  const reauthorizeIfPairingShareExpired = (): boolean => {
    if (pairedShare === undefined || !isTailnetShareOver(pairedShare.expiresAt, Date.now())) return false;
    if (!writeOrClose(formatReauthorizeRequiredEvent(scope.value))) return true;
    endStream();
    return true;
  };

  const reauthorizeIfSessionChanged = (): boolean => {
    if (sessionGuard === undefined) return false;
    let current = false;
    try {
      current = sessionGuard.isCurrent();
    } catch {
      // Session-store faults are an authorization failure, never a bypass.
    }
    if (current) return false;
    if (!writeOrClose(formatReauthorizeRequiredEvent(scope.value))) return true;
    endStream();
    return true;
  };

  const resyncIfScopeChanged = (): boolean => {
    let latest: TailnetObserverScope;
    try {
      latest = currentScope();
    } catch {
      endStream();
      return true;
    }
    if (latest.value === scope.value) return false;
    if (!writeOrClose(formatResyncRequiredEvent(latest.value))) return true;
    endStream();
    return true;
  };

  req.on("close", cleanup);
  res.on("close", cleanup);

  const onEvent = (event: SharedConversationEventEnvelope) => {
    if (reauthorizeIfPairingShareExpired() || reauthorizeIfSessionChanged()) return;
    if (resyncIfScopeChanged()) return;
    writeOrClose(formatSseEvent(event, scope.value));
  };
  const subscription = afterCursor === undefined
    ? store.subscribe(conversationId, onEvent)
    : store.subscribe(conversationId, onEvent, { afterCursor });
  if (subscription.replay.snapshotRequired) {
    subscription.unsubscribe();
    cleanup();
    sendSnapshotRequired(res, scope.value, subscription.replay.latestCursor);
    return;
  }
  unsubscribe = subscription.unsubscribe;
  liveStreams.add(endStream);
  if (pairedShare !== undefined) pairedShareStreamChecks.add(reauthorizeIfPairingShareChanged);
  if (sessionGuard !== undefined) sessionGuard.checks.add(reauthorizeIfSessionChanged);

  try {
    res.writeHead(200, {
      "content-type": SSE_CONTENT_TYPE,
      "cache-control": "no-store, no-transform",
      connection: "keep-alive",
      "x-content-type-options": "nosniff",
    });
    res.socket?.setNoDelay(true);
    if (!writeOrClose(`retry: ${SSE_RETRY_MS}\n: connected\n\n`)) return;
    if (reauthorizeIfSessionChanged()) return;
    if (reauthorizeIfPairingShareChanged()) return;
    for (const event of subscription.replay.events) {
      if (reauthorizeIfPairingShareExpired() || reauthorizeIfSessionChanged()) return;
      if (resyncIfScopeChanged()) return;
      if (!writeOrClose(formatSseEvent(event, scope.value))) return;
    }
  } catch {
    cleanup();
    if (!res.destroyed) res.destroy();
    return;
  }
  heartbeat = setInterval(() => {
    if (reauthorizeIfSessionChanged()) return;
    writeOrClose(": ping\n\n");
  }, SSE_HEARTBEAT_MS);
  let checkingOwner = false;
  scopeCheck = setInterval(() => {
    if (checkingOwner || cleaned) return;
    checkingOwner = true;
    void (async () => {
      if (refreshOwnerIdentity && !await refreshOwnerIdentity()) { if (!cleaned) { writeOrClose(formatReauthorizeRequiredEvent(scope.value)); endStream(); } return; }
      if (cleaned || reauthorizeIfSessionChanged() || reauthorizeIfPairingShareChanged()) return;
      resyncIfScopeChanged();
    })().catch(() => endStream()).finally(() => { checkingOwner = false; });
  }, SSE_HEARTBEAT_MS);
  scopeCheck.unref();
  heartbeat.unref();
  maximumLifetime = setTimeout(() => {
    if (cleaned) return;
    if (!writeOrClose(lifetimeAction === "reconnect"
      ? formatReconnectRequiredEvent(scope.value)
      : formatReauthorizeRequiredEvent(scope.value))) return;
    endStream();
  }, maxStreamLifetimeMs);
  maximumLifetime.unref();
}

function formatSseEvent(event: SharedConversationEventEnvelope, scope: string): string {
  return `id: ${event.cursor}\nevent: conversation\ndata: ${JSON.stringify(toTailnetObserverEvent(event, scope))}\n\n`;
}

function toTailnetObserverEvent(
  event: SharedConversationEventEnvelope,
  scope: string,
): TailnetObserverEvent {
  return {
    version: event.version,
    cursor: event.cursor,
    emittedAt: event.emittedAt,
    event: event.event,
    scope,
  };
}

function toTailnetObserverSnapshot(
  snapshot: SharedConversationSnapshot,
  scope: string,
): TailnetObserverSnapshot {
  return {
    version: snapshot.version,
    cursor: snapshot.cursor,
    updatedAt: snapshot.updatedAt,
    busy: snapshot.busy,
    awaitingLocalApproval: snapshot.awaitingLocalApproval,
    assistantText: snapshot.assistantText,
    scope,
  };
}

function formatResyncRequiredEvent(scope: string): string {
  return `event: resync-required\ndata: ${JSON.stringify({ scope })}\n\n`;
}

function formatReauthorizeRequiredEvent(scope: string): string {
  return `event: reauthorize-required\ndata: ${JSON.stringify({ scope })}\n\n`;
}

function formatReconnectRequiredEvent(scope: string): string {
  return `event: reconnect-required\ndata: ${JSON.stringify({ scope })}\n\n`;
}

function sendSnapshotRequired(res: ServerResponse, scope: string, latestCursor: number): void {
  sendJson(res, 409, {
    ok: false,
    error: "snapshot-required",
    scope,
    latestCursor,
  });
}
function sendJson(res: ServerResponse, status: number, payload: unknown, extraHeaders: Readonly<Record<string, string>> = {}): void {
  sendJsonResponse(res, status, payload, {
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    ...extraHeaders,
  });
}

function resolveAfterCursor(
  query: string | null,
  lastEventId: string | undefined,
): number | undefined | "invalid" {
  const fromQuery = parseAfterCursor(query);
  const fromHeader = parseAfterCursor(lastEventId === "" ? undefined : lastEventId);
  if (fromQuery === "invalid" || fromHeader === "invalid") return "invalid";
  if (fromQuery !== undefined && fromHeader !== undefined && fromQuery !== fromHeader) return "invalid";
  return fromQuery ?? fromHeader;
}

function parseScope(raw: string | null): string | undefined | "invalid" {
  if (raw === null) return undefined;
  return UUID_PATTERN.test(raw)
    ? raw
    : "invalid";
}

function hasRequestBody(req: IncomingMessage): boolean {
  const contentLength = singleHeader(req.headers, "content-length");
  return (contentLength !== undefined && contentLength !== "0")
    || singleHeader(req.headers, "transfer-encoding") !== undefined;
}

function createScopeTracker(getCurrentConversationId: () => string): TailnetObserverScopeReader {
  let currentConversationId: string | undefined;
  let scope = "";
  return () => {
    const conversationId = getCurrentConversationId();
    if (typeof conversationId !== "string" || conversationId.trim().length === 0) {
      throw new Error("tailnet observer current conversation id unavailable");
    }
    if (conversationId !== currentConversationId) {
      currentConversationId = conversationId;
      scope = randomUUID();
    }
    return { conversationId, value: scope };
  };
}
function parseAfterCursor(raw: string | null | undefined): number | undefined | "invalid" {
  if (raw === null || raw === undefined) return undefined;
  if (!/^(0|[1-9]\d*)$/.test(raw)) return "invalid";
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) ? parsed : "invalid";
}
function hasHeader(headers: IncomingHttpHeaders, name: string): boolean {
  return Object.keys(headers).some((key) => key.toLowerCase() === name);
}

function singleHeader(headers: IncomingHttpHeaders, name: string): string | undefined {
  let found: string | undefined;
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== name) continue;
    if (typeof value !== "string" || found !== undefined) return undefined;
    found = value;
  }
  return found;
}

function isSafeLogin(value: string | undefined): value is string {
  return typeof value === "string"
    && value.length > 0
    && value.length <= 512
    && value.trim().length > 0
    && !hasControlChars(value);
}

function isValidTailnetAuthorization(value: TailnetAuthorization | undefined): boolean {
  if (value === undefined) return false;
  return value.kind === "tailnet-identity"
    || (value.kind === "app-capability" && isTailnetAppCapabilityKey(value.capability));
}
