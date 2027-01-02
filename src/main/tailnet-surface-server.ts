import { EndedNotSavedError } from "../shared/ended-not-saved.js";
import { isTailnetWebOrigin } from "../shared/tailnet-web-origin.js";
import { getTailnetPairingDisplayStore } from "./tailnet-pairing-display-store.js";
import { createLogger } from "../lib/logger.js";
import { logPermissionEvent, permissionLogId } from "../lib/permission-log.js";
import { resolveTailnetObserverApply } from "./tailnet-observer-apply.js";
import { runTailscaleCommand, tailscaleCliPath, type TailscaleCommandRunner } from "./tailnet-cli.js";
export type { TailscaleCommandResult, TailscaleCommandRunner } from "./tailnet-cli.js";
import { tailnetOwnerLoginFromStatus } from "./tailnet-owner-identity.js";
import { createTailnetOwnerIdentityPolicy, probeTailnetOwnerIdentityGuard } from "./tailnet-owner-policy.js";
import type { SecretEncryption } from "../data/secret-document-store.js";
// The owner must enable the listener and approve the exact serve command; never retain admin credentials or mutate tailnet policy.
import { readFile } from "node:fs/promises";
import { createServer as createPortProbe } from "node:net";
import { join } from "node:path";
import { platform as hostPlatform } from "node:process";
import {
  createTailnetControllerReceiptStore,
  type TailnetControllerReceiptStore,
} from "../api/tailnet-controller-receipt-store.js";
import type {
  startTailnetSurfaceServer,
  TailnetPairingDeviceStatus,
  TailnetSurfaceServer,
} from "../api/tailnet-surface-server.js";
import type { AnswerPaired } from "./own-computer-tailscale-way.js";
import type { OwnComputerReceiver } from "./own-computer-receiver.js";
import type { RemoteEnvironmentIngress } from "../api/tailnet-remote-environment.js";
import type { TailnetWorkDecisions } from "./tailnet-work-decisions.js";
import {
  DEFAULT_TAILNET_OBSERVER_PORT,
  isTailnetAppCapabilityKey,
  parseTailnetAuthorization,
  TAILNET_OBSERVER_PORT_BLOCKED,
  TAILNET_PORT_CONFINED_WORKER_RANGE,
  type TailnetAuthorization,
  type TailnetObserverPortBlock,
} from "../shared/tailnet-observer-config.js";
import type { ConversationSurfaceRuntime } from "../engine/conversation-surface-runtime.js";
import { isRecord } from "../shared/is-record.js";
import type { TailscaleEnvironmentView } from "../shared/tailnet-observer-config.js";
import type { ConversationCommandPort } from "./conversation-command-port.js";
import {
  openFeatureNamespace,
  type FeatureNamespaceHandle,
} from "./storage/feature-namespace.js";
import type { TailnetPairedSharingRuntime } from "./tailnet-paired-sharing-runtime.js";
import {
  isTailnetShareActorId,
  type TailnetOwnerPairingSummary,
  type TailnetPairingShareStore,
  type TailnetShareActorId,
} from "./tailnet-pairing-share-store.js";
import { TAILNET_WORK_DECISION_PATH } from "../shared/tailnet-work-decisions.js";
import { assertTailnetListenerPortAllowed, readTailnetListenerPortPolicy } from "../permissions/tailnet-listener-policy.js";
import { getWindowsTailnetPortHint } from "./tailnet-port-hint.js";

export interface TailnetObserverConfig {
  readonly port: number;
  readonly authorization: TailnetAuthorization;
  readonly controllerEnabled: boolean;
  readonly pairedSharingEnabled: boolean;
  readonly webOrigin?: string;
}

export interface TailnetObserverServer {
  readonly port: number;
}

// Every key the observer configuration is made of, in both of its sources.
type TailnetObserverConfigKey =
  | "enabled"
  | "authorization"
  | "port"
  | "controllerEnabled"
  | "pairedSharingEnabled"
  | "webEnabled"
  | "webOrigin";

// Where a key's effective value came from. Provenance is not decoration. A stale shell profile must not be able to masquerade as the approved host-owned
// configuration, so every surface that shows the effective config shows this beside it.
type TailnetObserverConfigSource = "file" | "env-override" | "unset";

type TailnetObserverConfigProvenance =
  Readonly<Record<TailnetObserverConfigKey, TailnetObserverConfigSource>>;

export interface TailnetObserverResolution {
  readonly config: TailnetObserverConfig | null;
  readonly provenance: TailnetObserverConfigProvenance;
  // Whether a host-owned configuration file contributed anything at all.
  readonly fileConfigured: boolean;
}

// Keep authorization in the host-owned namespace, never renderer-writable settings.
export interface TailnetObserverConfigFile {
  readonly enabled?: boolean;
  readonly authorization?: TailnetAuthorization;
  readonly port?: number;
  readonly controllerEnabled?: boolean;
  readonly pairedSharingEnabled?: boolean;
  readonly webEnabled?: boolean;
  readonly webOrigin?: string;
}

const log = createLogger("tailnet-surface-server");
const TAILNET_FEATURE_NAMESPACE = "tailnet";
const TAILNET_OBSERVER_CONFIG_FILE = "observer.json";
const TAILNET_OWN_DEVICE_ADMISSION_FILE = "own-device-admission.json";
export const IMPLICIT_TAILNET_OBSERVER_PORT = 46_173;

const CONFIG_KEYS: readonly TailnetObserverConfigKey[] = [
  "enabled",
  "authorization",
  "port",
  "controllerEnabled",
  "pairedSharingEnabled",
  "webEnabled",
  "webOrigin",
];

const ENV_KEY: Readonly<Record<TailnetObserverConfigKey, string>> = {
  enabled: "AVE_TAILNET_OBSERVER",
  authorization: "AVE_TAILNET_OBSERVER_AUTHORIZATION",
  port: "AVE_TAILNET_OBSERVER_PORT",
  controllerEnabled: "AVE_TAILNET_CONTROLLER",
  pairedSharingEnabled: "AVE_TAILNET_PAIRED_SHARING",
  webEnabled: "AVE_TAILNET_WEB",
  webOrigin: "AVE_TAILNET_WEB_ORIGIN",
};

const BOOLEAN_FILE_KEYS = [
  "enabled",
  "controllerEnabled",
  "pairedSharingEnabled",
  "webEnabled",
] as const;

// One layer of raw strings — the single vocabulary both sources are validated in. The file is projected onto it rather than validated separately, so the
// two sources cannot drift into two different notions of a valid port.
type RawLayer = Partial<Record<TailnetObserverConfigKey, string>>;

interface TailnetObserverServerDependencies {
  startServer: typeof startTailnetSurfaceServer;
  // How the host-owned configuration file is read. Injected by the lifecycle tests so their matrix stays an environment question and does not depend on
  // whether the developer running them happens to have an observer configured.
  readConfigFile: () => Promise<TailnetObserverConfigFile | null>;
  // How this desktop's own Tailscale state is read when a remote asks whether it is the owner's own device. Injected for the same reason as the config
  // file: the question must not become "is Tailscale running on the machine the tests happen to run on".
  probeEnvironment: () => Promise<TailscaleEnvironment>;
  // Where the own-device admission record is read from. Injected for the same reason as the two above: a test must not read — or write — the state of
  // whoever happens to be running it.
  openTailnetNamespace: () => FeatureNamespaceHandle;
}

export interface StartTailnetObserverServerOptions {
  /** What the person can switch during a run. Read at each start of the listener, and it wins over the fields of the same name. */
  readonly connections?: () => Pick<StartTailnetObserverServerOptions, "tailnetPairedSharingRuntime" | "ownComputers" | "ownComputerJobs" | "remoteEnvironment">;
  readonly encryption: SecretEncryption;
  readonly conversationSurfaceRuntime: ConversationSurfaceRuntime;
  readonly getCurrentConversationId: () => string;
  readonly workDecisions?: Pick<TailnetWorkDecisions, "decide" | "list">;
  readonly isConversationBusy: () => boolean;
  readonly waitingMessages?: Parameters<typeof startTailnetSurfaceServer>[0]["waitingMessages"];
  // Present only in main-process composition; controller stays OFF without it.
  readonly conversationCommandPort?: ConversationCommandPort;
  // Host-owned durable controller receipt store; injectable only for lifecycle tests.
  readonly tailnetControllerReceiptStore?: TailnetControllerReceiptStore;
  // Host-owned P2 pairing runtime. `null` explicitly means boot setup failed; the listener must not silently construct a distinct runtime for itself.
  readonly tailnetPairedSharingRuntime?: TailnetPairedSharingRuntime | null;
  readonly ownComputers?: OwnComputerReceiver;
  readonly ownComputerJobs?: AnswerPaired;
  readonly remoteEnvironment?: RemoteEnvironmentIngress;
  readonly env?: NodeJS.ProcessEnv;
  readonly log?: (message: string) => void;
  // Where automatic own-device grants are recorded. The listener's log is a developer-facing stream; an admission that skipped the approval click belongs
  // in the same audit log every other grant of this authority already lands in.
  readonly dependencies?: Partial<TailnetObserverServerDependencies>;
}

function envLayer(env: NodeJS.ProcessEnv): RawLayer {
  const layer: RawLayer = {};
  for (const key of CONFIG_KEYS) {
    const value = env[ENV_KEY[key]];
    if (value !== undefined) layer[key] = value;
  }
  return layer;
}

export function tailnetObserverEnableOverride(env: NodeJS.ProcessEnv = process.env): boolean | undefined {
  const enabled = env[ENV_KEY.enabled];
  return enabled === undefined ? undefined : enabled === "1";
}

// Project the file onto the raw vocabulary. `false` becomes an ABSENT key rather than `"0"`: every boolean below accepts `"1"` or absence and rejects
// anything else, and a file saying "controller off" has to mean the same thing as a file that never mentioned the controller.
function fileLayer(file: TailnetObserverConfigFile): RawLayer {
  const layer: RawLayer = {};
  for (const key of BOOLEAN_FILE_KEYS) {
    if (file[key] === true) layer[key] = "1";
  }
  if (file.authorization !== undefined) {
    layer.authorization = authorizationLayerValue(file.authorization);
  }
  if (file.port !== undefined) layer.port = String(file.port);
  if (file.webOrigin !== undefined) layer.webOrigin = file.webOrigin;
  return layer;
}

// Reject malformed files before fileLayer; never boot with silently ignored partial configuration.
export function parseTailnetObserverConfigFile(raw: unknown): TailnetObserverConfigFile {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("tailnet-observer-config-file-invalid");
  }
  const source = raw as Record<string, unknown>;
  for (const key of Object.keys(source)) {
    if (!(CONFIG_KEYS as readonly string[]).includes(key)) {
      throw new Error("tailnet-observer-config-file-invalid");
    }
  }
  const file: Record<string, unknown> = {};
  for (const key of BOOLEAN_FILE_KEYS) {
    const value = source[key];
    if (value === undefined) continue;
    if (typeof value !== "boolean") throw new Error("tailnet-observer-config-file-invalid");
    file[key] = value;
  }
  if (source.webOrigin !== undefined) {
    if (typeof source.webOrigin !== "string") {
      throw new Error("tailnet-observer-config-file-invalid");
    }
    file.webOrigin = source.webOrigin;
  }
  if (source.authorization !== undefined) {
    const authorization = parseTailnetAuthorization(source.authorization);
    if (authorization === null) throw new Error("tailnet-observer-config-file-invalid");
    file.authorization = authorization;
  }
  if (source.port !== undefined) {
    if (typeof source.port !== "number") throw new Error("tailnet-observer-config-file-invalid");
    file.port = source.port;
  }
  return Object.freeze(file) as TailnetObserverConfigFile;
}

function provenanceOf(file: RawLayer, env: RawLayer): TailnetObserverConfigProvenance {
  const provenance = {} as Record<TailnetObserverConfigKey, TailnetObserverConfigSource>;
  for (const key of CONFIG_KEYS) {
    provenance[key] = env[key] !== undefined
      ? "env-override"
      : file[key] !== undefined ? "file" : "unset";
  }
  return Object.freeze(provenance);
}

// Environment overrides file values with visible provenance; enabling requires an explicit authorization boundary, and disabled mode has no side effects.
function resolveFromLayers(file: RawLayer, env: RawLayer): TailnetObserverResolution {
  const merged: RawLayer = { ...file, ...env };
  const provenance = provenanceOf(file, env);
  const fileConfigured = Object.keys(file).length > 0;
  if (merged.enabled !== "1") return { config: null, provenance, fileConfigured };

  const authorization = parseAuthorizationLayerValue(merged.authorization);

  const rawPort = merged.port;
  const port = rawPort === undefined
    ? IMPLICIT_TAILNET_OBSERVER_PORT
    : parseFixedPort(rawPort);
  const rawController = merged.controllerEnabled;
  if (rawController !== undefined && rawController !== "1") {
    throw new Error("tailnet-controller-enable-invalid");
  }
  const rawPairedSharing = merged.pairedSharingEnabled;
  if (rawPairedSharing !== undefined && rawPairedSharing !== "1") {
    throw new Error("tailnet-paired-sharing-enable-invalid");
  }
  // The controller accepts remote commands that reach the user's agent, so it needs the pairing boundary for the same reason the web adapter does. Without
  // this, enabling the controller alone leaves the share authorizer undefined — i.e. no pairing gate at all on the native routes.
  if (rawController === "1" && rawPairedSharing !== "1") {
    throw new Error("tailnet-controller-requires-paired-sharing");
  }
  const rawWeb = merged.webEnabled;
  if (rawWeb !== undefined && rawWeb !== "1") {
    throw new Error("tailnet-web-enable-invalid");
  }
  let webOrigin: string | undefined;
  if (rawWeb === "1") {
    if (rawPairedSharing !== "1") {
      throw new Error("tailnet-web-requires-paired-sharing");
    }
    const configuredOrigin = merged.webOrigin;
    if (!isTailnetWebOrigin(configuredOrigin)) {
      throw new Error("tailnet-web-origin-missing-or-invalid");
    }
    webOrigin = configuredOrigin;
  }

  return {
    config: Object.freeze({
      port,
      authorization,
      controllerEnabled: rawController === "1",
      pairedSharingEnabled: rawPairedSharing === "1",
      ...(webOrigin === undefined ? {} : { webOrigin }),
    }),
    provenance,
    fileConfigured,
  };
}

// The environment layer on its own. {@link loadTailnetObserverConfig} is what production boots through; this is the same resolution with no file
// underneath, for callers that hold only an environment and for the contract tests that pin the env vocabulary.
export function resolveTailnetObserverConfig(
  env: NodeJS.ProcessEnv = process.env,
): TailnetObserverConfig | null {
  return resolveFromLayers({}, envLayer(env)).config;
}

// Read the host-owned file, distinguishing "absent" from "unreadable".
export async function readTailnetObserverConfigFile(
  namespace: FeatureNamespaceHandle = openFeatureNamespace(TAILNET_FEATURE_NAMESPACE, undefined, { role: "authority" }),
): Promise<TailnetObserverConfigFile | null> {
  let text: string;
  try {
    text = await readFile(join(namespace.dir, TAILNET_OBSERVER_CONFIG_FILE), "utf8");
  } catch (err) {
    // Absent is the default-OFF state and must stay side-effect free. Anything else is a configuration the host cannot read, which is not the same thing and
    // must not resolve to "the user never enabled this".
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error("tailnet-observer-config-file-unreadable");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("tailnet-observer-config-file-invalid");
  }
  return parseTailnetObserverConfigFile(parsed);
}

// Validate a proposed file without environment overrides before persisting it so the next boot cannot inherit a hidden dependency.
export async function writeTailnetObserverConfigFile(
  file: TailnetObserverConfigFile,
  namespace: FeatureNamespaceHandle = openFeatureNamespace(TAILNET_FEATURE_NAMESPACE, undefined, { role: "authority" }),
): Promise<void> {
  const parsed = parseTailnetObserverConfigFile(file);
  if (parsed.port !== undefined) parseFixedPort(String(parsed.port));
  resolveFromLayers(fileLayer(parsed), {});
  await namespace.writeJson(TAILNET_OBSERVER_CONFIG_FILE, file);
}

// Resolve the observer configuration the way production boots it: the host-owned file first, the environment as an override layer on top.
export async function loadTailnetObserverConfig(options: {
  readonly env?: NodeJS.ProcessEnv;
  // @internal deterministic injection; production reads the host-owned file.
  readonly readConfigFile?: () => Promise<TailnetObserverConfigFile | null>;
} = {}): Promise<TailnetObserverResolution> {
  const read = options.readConfigFile ?? (() => readTailnetObserverConfigFile());
  const file = await read();
  return resolveFromLayers(
    file === null ? {} : fileLayer(file),
    envLayer(options.env ?? process.env),
  );
}

let activePairedSharingRuntime: TailnetPairedSharingRuntime | null = null;
let activeServer: TailnetSurfaceServer | null = null;
let startPromise: Promise<TailnetObserverServer | null> | null = null;
let activeStartAttempt: number | null = null;
let startAttemptSequence = 0;
let stopPromise: Promise<void> | null = null;
let lifecycleGeneration = 0;
let stopped = false;

let activeConfig: TailnetObserverConfig | null = null;
let lastStartError: string | null = null;
let portBlock: TailnetObserverPortBlock | null = null;
// Retain composition inputs so saved configuration can restart the listener without requiring an app relaunch.
let compositionOptions: StartTailnetObserverServerOptions | null = null;
// Serializes restarts against each other; boot's own latch handles the first.
let lifecycleChain: Promise<unknown> = Promise.resolve();

// The main-owned P2 runtime is intentionally never exposed to a remote surface.
export function getTailnetPairedSharingRuntime(): TailnetPairedSharingRuntime | null {
  return activePairedSharingRuntime;
}

export interface TailnetObserverRuntimeState {
  // The port the listener actually bound, or null when nothing is listening.
  readonly listeningPort: number | null;
  // The configuration the running listener booted with.
  readonly activeConfig: TailnetObserverConfig | null;
  // The kebab-case code of the last failed start. Boot logs this and continues, which is why "the observer is not up and I cannot tell why" used to
  // require reading the main-process log. It is kept here so a diagnostics surface can answer the question in the app.
  readonly lastStartError: string | null;
  readonly portBlock: TailnetObserverPortBlock | null;
}

export function getTailnetObserverRuntimeState(): TailnetObserverRuntimeState {
  return Object.freeze({
    listeningPort: activeServer?.port ?? null,
    activeConfig,
    lastStartError,
    portBlock,
  });
}

function probeLoopbackBind(port: number): Promise<number | null> {
  return new Promise(resolve => {
    const probe = createPortProbe();
    probe.once("error", () => resolve(null));
    probe.listen({ host: "127.0.0.1", port, exclusive: true }, () => {
      const address = probe.address();
      const bound = typeof address === "object" && address !== null ? address.port : null;
      probe.close(() => resolve(bound));
    });
  });
}

// Persist the selected port so restart cannot move the serve target.
// Probe-to-bind races remain explicit start failures, never silent fallback to a different port.
export async function chooseObserverPort(
  preferred: number,
  { explicit, listeningPort }: { explicit: boolean; listeningPort: number | null },
): Promise<number | null> {
  const isAllowed = await readTailnetListenerPortPolicy();
  const canBind = async (port: number) => port === listeningPort || await probeLoopbackBind(port) !== null;
  if (isAllowed(preferred)) {
    if (await canBind(preferred)) return preferred;
  } else if (explicit) {
    throw new Error(TAILNET_PORT_CONFINED_WORKER_RANGE);
  }
  if (preferred !== DEFAULT_TAILNET_OBSERVER_PORT && isAllowed(DEFAULT_TAILNET_OBSERVER_PORT)) {
    if (await canBind(DEFAULT_TAILNET_OBSERVER_PORT)) return DEFAULT_TAILNET_OBSERVER_PORT;
  }

  const bound = await probeLoopbackBind(0);
  if (bound === null || isAllowed(bound)) return bound;
  // The ephemeral range may itself be covered by the permit. Try eligible unprivileged ports explicitly.
  for (let candidate = 1024; candidate <= 65_535; candidate++) {
    if (isAllowed(candidate) && await probeLoopbackBind(candidate) !== null) return candidate;
  }
  return null;
}

function dependencies(
  overrides: Partial<TailnetObserverServerDependencies> | undefined,
): TailnetObserverServerDependencies {
  return {
    // Tailnet is default-off ingress: load the HTTP surface (and its web UI) only when an approved observer actually starts.
    startServer: async (options) => (await import("../api/tailnet-surface-server.js")).startTailnetSurfaceServer(options),
    readConfigFile: () => readTailnetObserverConfigFile(),
    probeEnvironment: () => probeTailscaleEnvironment(),
    openTailnetNamespace: () => openFeatureNamespace(TAILNET_FEATURE_NAMESPACE, undefined, { role: "authority" }),
    ...overrides,
  };
}

// Store only the admitted actor’s opaque HMAC ID in a separate ledger; renderer-driven config rewrites must not erase grants.
interface TailnetOwnDeviceAdmissionRecord {
  readonly version: 1;
  readonly admittedActorId: TailnetShareActorId | null;
}

// What an automatic admission did, for the audit log.
type TailnetOwnDeviceAdmissionAction = "granted" | "revoked";

type TailnetOwnDeviceAdmissionAudit = (
  action: TailnetOwnDeviceAdmissionAction,
  actorFingerprint: string,
  pairingId: string,
) => void;

const admissionPolicy = {
  blockedNotice: "device",
  policy: "block",
  validate: (raw: unknown): raw is TailnetOwnDeviceAdmissionRecord =>
    isRecord(raw) && raw.version === 1 && (raw.admittedActorId === null || isTailnetShareActorId(raw.admittedActorId)),
} as const;

// null is a confirmed absence of a grant. undefined blocks changes without
// disabling the manual pairing path or the rest of the observer settings.
async function readOwnDeviceAdmission(
  namespace: FeatureNamespaceHandle,
): Promise<TailnetShareActorId | null | undefined> {
  try {
    const raw = await namespace.readJson<unknown>(TAILNET_OWN_DEVICE_ADMISSION_FILE, { version: 1, admittedActorId: null }, admissionPolicy);
    return admissionPolicy.validate(raw) ? raw.admittedActorId : undefined;
  } catch {
    return undefined;
  }
}

async function writeOwnDeviceAdmission(namespace: FeatureNamespaceHandle, admittedActorId: TailnetShareActorId | null): Promise<void> {
  try {
    await namespace.writeJson<TailnetOwnDeviceAdmissionRecord>(TAILNET_OWN_DEVICE_ADMISSION_FILE, { version: 1, admittedActorId }, admissionPolicy);
  } catch {
    throw new Error("tailnet-own-device-admission-unavailable");
  }
}

// Revoke the previous account before recording the next grant so partial failure leaves less access.
async function applyOwnDeviceAdmission(input: {
  readonly store: TailnetPairingShareStore;
  readonly namespace: FeatureNamespaceHandle;
  readonly audit: TailnetOwnDeviceAdmissionAudit;
  readonly previousActorId: TailnetShareActorId | null;
  readonly nextActorId: TailnetShareActorId | null;
  readonly assertIdentity?: () => void;
}): Promise<void> {
  const changed = input.previousActorId !== input.nextActorId;
  if (changed && input.previousActorId !== null) {
    // `revokePairing` also revokes that pairing's live conversation shares, so the access really goes away rather than the desktop merely declining to hand out the next one.
    const previous = input.store.currentPairing(input.previousActorId);
    if (previous !== null && await input.store.revokePairing(previous.id)) {
      input.audit("revoked", previous.actorFingerprint, previous.id);
    }
  }
  if (changed) {
    // The record moves only after the revocation is on disk, so a failure leaves something to try again.
    await input.store.saveEndings();
    input.assertIdentity?.();
    await writeOwnDeviceAdmission(input.namespace, input.nextActorId);
    try { input.assertIdentity?.(); } catch (error) {
      await writeOwnDeviceAdmission(input.namespace, input.previousActorId);
      throw error;
    }
  }
  if (input.nextActorId === null) return;
  // Exactly what a human approving this device on the desktop does — the same store call the owner service makes — so the setting cannot grow a second,
  // wider idea of what approval means. A pairing already active answers false and is not audited twice.
  const pairing = input.store.currentPairing(input.nextActorId);
  if (pairing !== null && pairing.state === "pending" && await input.store.activatePairing(pairing.id)) {
    input.audit("granted", pairing.actorFingerprint, pairing.id);
  }
}

// The current tailnet login can pair its own device without a code; skipping approval remains a separate default-off choice read live.
// Return the store’s actual state on every path so redeemed pairings do not request another code.
async function resolveTailnetDeviceStatus(input: {
  readonly store: TailnetPairingShareStore;
  readonly namespace: FeatureNamespaceHandle;
  readonly audit: TailnetOwnDeviceAdmissionAudit;
  readonly getOwnerLogin: () => string | null;
  readonly assertIdentity: () => void;
  readonly login: string;
  readonly actorId: TailnetShareActorId;
}): Promise<TailnetPairingDeviceStatus> {
  input.assertIdentity();
  const ownerLogin = input.getOwnerLogin();
  // Compare logins without logging or echoing them; an unreadable probe matches no identity and grants nothing.
  if (ownerLogin !== input.login) {
    return pairingDeviceStatus(input.store.currentPairing(input.actorId), false);
  }
  // A pairing this actor already has is the answer; minting a second invitation on every five-second reload would spend the invitation budget and then be
  // refused by `claimInvitation` for being already paired.
  const existing = input.store.currentPairing(input.actorId);
  if (existing === null) {
    const invitation = await input.store.createInvitation();
    if (await input.store.claimInvitation(invitation.code, input.actorId) === null) {
      return pairingDeviceStatus(null, true);
    }
  }
  const admitted = await readOwnDeviceAdmission(input.namespace);
  // If the desktop account changed, revoke the old automatic grant before moving admission; disabled admission leaves pairing pending.
  if (admitted !== null && admitted !== undefined && !endedOwnDeviceAdmission.has(input.store)) {
    await applyOwnDeviceAdmission({
      store: input.store,
      namespace: input.namespace,
      audit: input.audit,
      previousActorId: admitted,
      nextActorId: input.actorId,
      assertIdentity: input.assertIdentity,
    });
  }
  return pairingDeviceStatus(input.store.currentPairing(input.actorId), true);
}

// Project the store's pairing summary onto the listener's device vocabulary.
function pairingDeviceStatus(
  pairing: TailnetOwnerPairingSummary | null,
  ownDevice: boolean,
): TailnetPairingDeviceStatus {
  return Object.freeze({
    pairing: pairing === null ? "none" as const : pairing.state,
    ownDevice,
  });
}

// Switched off in this run, whatever the saved record says.
const endedOwnDeviceAdmission = new WeakSet<TailnetPairingShareStore>();

// Enabling requires a readable current login and approves its pending device; disabling revokes both pairing and all dependent shares.
export async function setTailnetOwnDeviceAdmission(
  enabled: boolean,
  overrides: {
    readonly runtime?: TailnetPairedSharingRuntime | null;
    readonly namespace?: FeatureNamespaceHandle;
  } = {},
): Promise<void> {
  const runtime = overrides.runtime === undefined ? activePairedSharingRuntime : overrides.runtime;
  if (runtime === null) throw new Error("tailnet-own-device-admission-unavailable");
  const namespace = overrides.namespace ?? openFeatureNamespace(TAILNET_FEATURE_NAMESPACE, undefined, { role: "authority" });
  if (!enabled) endedOwnDeviceAdmission.add(runtime.store);
  const previousActorId = await readOwnDeviceAdmission(namespace);
  if (previousActorId === undefined) throw new Error("tailnet-own-device-admission-unavailable");
  let nextActorId: TailnetShareActorId | null = null;
  const proof = enabled ? await probeTailnetOwnerIdentityGuard(runtime.authorizer) : undefined;
  if (enabled) {
    nextActorId = proof!.evidence.ownerLogin === null ? null : runtime.authorizer.actorIdFor(proof!.evidence.ownerLogin);
    if (nextActorId === null) throw new Error("tailnet-own-device-admission-login-unreadable");
  }
  const apply = () => applyOwnDeviceAdmission({
    ...(proof ? { assertIdentity: proof.assertCurrent } : {}),
    store: runtime.store,
    namespace,
    audit: ownDeviceAdmissionAudit(),
    previousActorId,
    nextActorId,
  });
  if (proof) { await runtime.store.withOwnerIdentityGuard(proof.assertCurrent, apply); proof.assertCurrent(); }
  else await apply().catch((error: unknown) => { throw new EndedNotSavedError(error); });
  if (enabled) endedOwnDeviceAdmission.delete(runtime.store);
}

// A missing record confirms the default off state. An unreadable record cannot confirm a revocation.
export async function isTailnetOwnDeviceAdmissionEnabled(
  namespace: FeatureNamespaceHandle = openFeatureNamespace(TAILNET_FEATURE_NAMESPACE, undefined, { role: "authority" }),
): Promise<boolean | null> {
  const grant = await readOwnDeviceAdmission(namespace);
  return grant === undefined ? null : isTailnetShareActorId(grant);
}

// Write automatic grants and revocations to the same audit log the IPC layer uses, so a grant nobody clicked for is not the one event with no record.
// The account appears only as the store's own opaque fingerprint — never a login.
function ownDeviceAdmissionAudit(): TailnetOwnDeviceAdmissionAudit {
  return (action, _actorFingerprint, _pairingId) => {
    logPermissionEvent("remote_device_admission", { sessionId: permissionLogId("tailnet-own-device-admission"), action: permissionLogId(action) });
  };
}

function recordTailnetObserverStartError(error: unknown): void {
  lastStartError = error instanceof Error ? error.message : "tailnet-observer-start-failed";
}

async function startForBoot(
  composed: StartTailnetObserverServerOptions,
  generation: number,
  mode?: "apply",
): Promise<TailnetObserverServer | null> {
  const options = { ...composed, ...composed.connections?.() };
  // Resolve before listener construction so a disabled observer opens no port.
  const resolved = dependencies(options.dependencies);
  const env = options.env ?? process.env;
  const file = await resolved.readConfigFile();
  const { config } = await loadTailnetObserverConfig({ env, readConfigFile: async () => file });
  if (!config) {
    if (mode === "apply" && generation === lifecycleGeneration) {
      ({ portBlock, lastStartError } = resolveTailnetObserverApply(file?.enabled === true, tailnetObserverEnableOverride(env), null, {
        boundPort: activeServer?.port ?? null, portBlock, lastStartError,
      }));
    }
    return null;
  }
  await assertTailnetListenerPortAllowed(config.port);
  if (config.controllerEnabled && options.conversationCommandPort === undefined) {
    throw new Error("tailnet-controller-command-port-unavailable");
  }
  const receiptStore = config.controllerEnabled
    ? options.tailnetControllerReceiptStore ?? createTailnetControllerReceiptStore()
    : undefined;
  const pairedSharingRuntime = config.pairedSharingEnabled ? options.tailnetPairedSharingRuntime ?? undefined : undefined;
  if (config.pairedSharingEnabled && pairedSharingRuntime === undefined) {
    throw new Error("tailnet-paired-sharing-runtime-unavailable");
  }

  const identityPolicy = pairedSharingRuntime?.authorizer ?? createTailnetOwnerIdentityPolicy();
  const recordPairingDisplay = (record: (store: ReturnType<typeof getTailnetPairingDisplayStore>) => void) => {
    if (pairedSharingRuntime === undefined) return;
    try {
      record(getTailnetPairingDisplayStore(pairedSharingRuntime.store));
    } catch {
      log.warn("tailnet-pairing-display-update-failed");
    }
  };
  const { webOrigin } = config;
  const server = await resolved.startServer({
    host: "127.0.0.1",
    port: config.port,
    authorization: config.authorization,
    probeOwnerIdentity: identityPolicy.probeOwnerIdentity,
    ownerIdentityError: identityPolicy.ownerIdentityError,
    projectionStore: options.conversationSurfaceRuntime.sharedProjection,
    getCurrentConversationId: options.getCurrentConversationId,
    isConversationBusy: options.isConversationBusy,
    ...(options.waitingMessages && { waitingMessages: options.waitingMessages }),
    ...(pairedSharingRuntime === undefined ? {} : { pairedSharing: {
      ...pairedSharingRuntime.authorizer,
      authorize: (...args) => {
        const result = pairedSharingRuntime.authorizer.authorize(...args);
        if (result !== null) recordPairingDisplay(store => store.touch(result.pairedShare.pairingId, Date.now()));
        return result;
      },
    } }),
    ...(pairedSharingRuntime === undefined
      ? {}
      : {
          pairing: {
            claimInvitation: async (code, actorId, assertIdentity, label) => {
              const result = await pairedSharingRuntime.store.withOwnerIdentityGuard(assertIdentity, () => pairedSharingRuntime.store.claimInvitation(code, actorId));
              if (result !== null && label !== undefined) recordPairingDisplay(store => store.setLabel(result.pairingId, label));
              return result;
            },
            deviceStatus: async (login, actorId, assertIdentity) => {
              const result = await pairedSharingRuntime.store.withOwnerIdentityGuard(assertIdentity, () => resolveTailnetDeviceStatus({
                store: pairedSharingRuntime.store,
                namespace: resolved.openTailnetNamespace(),
                audit: ownDeviceAdmissionAudit(),
                assertIdentity,
                getOwnerLogin: pairedSharingRuntime.authorizer.currentOwnerLogin,
                login,
                actorId,
              }));
              if (result.pairing !== "none") recordPairingDisplay(store => {
                const pairing = pairedSharingRuntime.store.currentPairing(actorId);
                if (pairing !== null) store.touch(pairing.id, Date.now());
              });
              return result;
            },
          },
        }),
    ...(options.ownComputers === undefined ? {} : { ownComputers: options.ownComputers }),
    ...(options.remoteEnvironment === undefined ? {} : { remoteEnvironment: options.remoteEnvironment }),
    ...(options.ownComputerJobs === undefined ? {} : { ownComputerJobs: options.ownComputerJobs }),
    ...(config.controllerEnabled
      ? {
          controller: {
            commandPort: options.conversationCommandPort!,
            receiptStore: receiptStore!,
          },
        }
      : {}),
    ...(webOrigin === undefined ? {} : { web: {
      origin: webOrigin,
      ...(receiptStore && options.workDecisions ? { workDecisions: {
        ...options.workDecisions,
        receipts: receiptStore,
        verifyServeTarget: () => verifyPrivateServeTarget(webOrigin, config.port),
      } } : {}),
    } }),
    log: (message) => options.log?.("[tailnet-observer] " + message),
  }).catch(async (error: unknown) => {
    const code = isRecord(error) ? error.code : undefined;
    let failure = error;
    if (code === "EADDRINUSE" || code === "EACCES") {
      const port = config.port;
      const hint = await getWindowsTailnetPortHint(port);
      if (generation === lifecycleGeneration) portBlock = Object.freeze({ code, port, hint });
      failure = new Error(TAILNET_OBSERVER_PORT_BLOCKED, { cause: error });
    } else if (mode === "apply" && isRecord(error) && error.syscall === "listen") {
      failure = new Error("tailnet-observer-start-failed", { cause: error });
    } else {
      throw error;
    }
    throw failure;
  });
  if (generation !== lifecycleGeneration) {
    await server.close();
    return null;
  }

  activeServer = server;
  ({ portBlock, lastStartError } = resolveTailnetObserverApply(file?.enabled === true, tailnetObserverEnableOverride(env), config.port, {
    boundPort: server.port, boundNow: true, portBlock, lastStartError,
  }));
  activeConfig = config;
  activePairedSharingRuntime = pairedSharingRuntime ?? null;
  options.log?.(
    "[tailnet-observer] listener ready on 127.0.0.1:" + server.port + "; configure Serve separately",
  );
  return Object.freeze({ port: server.port });
}

// Idempotently start the explicitly configured observer for this app boot.
export async function maybeStartTailnetObserverServer(
  options: StartTailnetObserverServerOptions,
): Promise<TailnetObserverServer | null> {
  if (stopped) return null;
  compositionOptions = options;
  if (stopPromise) {
    await stopPromise;
    return null;
  }
  if (activeServer) return Object.freeze({ port: activeServer.port });
  if (startPromise) return await startPromise;

  const attempt = ++startAttemptSequence;
  activeStartAttempt = attempt;
  // Record why a start failed. Boot logs the throw and carries on, so without this the only account of a misconfigured observer is a main-process log line
  // the user of a packaged app never sees.
  const generation = lifecycleGeneration;
  const pending = startForBoot(options, generation).catch((error: unknown) => {
    if (generation === lifecycleGeneration) recordTailnetObserverStartError(error);
    throw error;
  });
  startPromise = pending;
  try {
    return await pending;
  } finally {
    if (activeStartAttempt === attempt) {
      startPromise = null;
      activeStartAttempt = null;
    }
  }
}

type TailnetObserverRestartResult = TailnetObserverServer | null | "startup-failed";

// Advance the lifecycle generation before restart so an earlier in-flight start cannot install stale configuration.
async function restartOnce(mode?: "apply"): Promise<TailnetObserverRestartResult> {
  if (stopped) throw new Error("tailnet-observer-stopped");
  const options = compositionOptions;
  if (options === null) throw new Error("tailnet-observer-not-composed");
  if (startPromise) await startPromise.catch(() => undefined);
  if (stopPromise) await stopPromise.catch(() => undefined);
  if (stopped) throw new Error("tailnet-observer-stopped");

  lifecycleGeneration += 1;
  const generation = lifecycleGeneration;
  activeConfig = null;
  activePairedSharingRuntime = null;
  const current = takeActiveServer();
  if (current) await current.close();

  try {
    return await startForBoot(options, generation, mode);
  } catch (error) {
    if (generation === lifecycleGeneration) recordTailnetObserverStartError(error);
    if (mode === "apply") return "startup-failed";
    throw error;
  }
}

// Apply a saved configuration to the running process. Callers are the owner-facing configuration service; a restart is the whole reason "takes effect
// the next time the app starts" is gone.
export function restartTailnetObserverServer(mode?: undefined): Promise<TailnetObserverServer | null>;
export function restartTailnetObserverServer(mode: "apply" | undefined): Promise<TailnetObserverRestartResult>;
export function restartTailnetObserverServer(mode?: "apply"): Promise<TailnetObserverRestartResult> {
  const restart = () => restartOnce(mode);
  const next = lifecycleChain.then(restart, restart);
  lifecycleChain = next.then(() => undefined, () => undefined);
  return next;
}

/** Remove capabilities from the bound listener without admitting or binding a port. */
export function reduceTailnetObserverCapabilities(config: TailnetObserverConfig): Promise<void> {
  const reduce = async (): Promise<void> => {
    if (startPromise) await startPromise.catch(() => undefined);
    if (!activeServer || !activeConfig) return;
    const { webOrigin, ...bound } = activeConfig;
    const pairedSharingEnabled = bound.pairedSharingEnabled && config.pairedSharingEnabled;
    const controllerEnabled = pairedSharingEnabled && bound.controllerEnabled && config.controllerEnabled;
    const webEnabled = pairedSharingEnabled && webOrigin !== undefined && webOrigin === config.webOrigin;
    activeServer.reduceCapabilities({ controllerEnabled, pairedSharingEnabled, webEnabled });
    activeConfig = { ...bound, pairedSharingEnabled, controllerEnabled, ...(webEnabled ? { webOrigin } : {}) };
    if (!pairedSharingEnabled) activePairedSharingRuntime = null;
  };
  const next = lifecycleChain.then(reduce, reduce);
  lifecycleChain = next.then(() => undefined, () => undefined);
  return next;
}

/** Close the listener for this run without reading the saved configuration, which may still say that it is on. */
export function closeTailnetObserverListener(): Promise<void> {
  const close = async (): Promise<void> => {
    if (startPromise) await startPromise.catch(() => undefined);
    lifecycleGeneration += 1;
    activeConfig = null;
    activePairedSharingRuntime = null;
    await takeActiveServer()?.close();
  };
  const next = lifecycleChain.then(close, close);
  lifecycleChain = next.then(() => undefined, () => undefined);
  return next;
}

async function stopForShutdown(): Promise<void> {
  stopped = true;
  lifecycleGeneration += 1;
  activeConfig = null;
  activePairedSharingRuntime = null;
  const pending = startPromise;
  const current = takeActiveServer();
  if (current) await current.close();
  if (pending) await pending.catch(() => undefined);

  // A listener may finish starting after the generation check raced shutdown.
  const late = takeActiveServer();
  if (late) await late.close();
}

function takeActiveServer(): TailnetSurfaceServer | null {
  const current = activeServer;
  activeServer = null;
  return current;
}

// Close live observer streams before the owning application runtime is disposed.
export function stopTailnetObserverServer(): Promise<void> {
  if (stopPromise) return stopPromise;
  const pending = stopForShutdown();
  const tracked = pending.finally(() => {
    if (stopPromise === tracked) stopPromise = null;
  });
  stopPromise = tracked;
  return tracked;
}

// @internal Test-only reset; production has one immutable boot snapshot.
export function resetTailnetObserverServerForTests(): void {
  if (process.env.NODE_ENV !== "test") {
    throw new Error("tailnet-observer-test-reset-outside-test");
  }
  if (activeServer || startPromise || stopPromise || activeStartAttempt !== null) {
    throw new Error("tailnet-observer-test-reset-while-active");
  }
  lifecycleGeneration += 1;
  stopped = false;
  activeConfig = null;
  lastStartError = null;
  portBlock = null;
  activePairedSharingRuntime = null;
  compositionOptions = null;
  lifecycleChain = Promise.resolve();
}

// Bound verbatim setup diagnostics shown by the Settings surface.
const TAILSCALE_DETAIL_MAX_CHARS = 2_000;

// The probe's own view plus the binary it spoke to, which never leaves main.
export interface TailscaleEnvironment extends TailscaleEnvironmentView {
  readonly cliPath: string | null;
  readonly privateServePort: number | null;
}

// Trim CLI output to what a person can read, without rewording it.
function cliDetail(...candidates: readonly string[]): string | null {
  for (const candidate of candidates) {
    const trimmed = candidate.trim();
    if (trimmed.length > 0) return trimmed.slice(0, TAILSCALE_DETAIL_MAX_CHARS);
  }
  return null;
}

function environmentOf(
  partial: Partial<TailscaleEnvironment> & Pick<TailscaleEnvironment, "state">,
): TailscaleEnvironment {
  return Object.freeze({
    state: partial.state,
    cliPath: partial.cliPath ?? null,
    privateServePort: partial.privateServePort ?? null,
    login: partial.login ?? null,
    dnsName: partial.dnsName ?? null,
    tailnetName: partial.tailnetName ?? null,
    serveConfigured: partial.serveConfigured === true,
    serveTargetPort: partial.serveTargetPort ?? null,
    detail: partial.detail ?? null,
  });
}

function selfDnsName(status: Record<string, unknown>): string | null {
  const self = status.Self;
  if (!isRecord(self) || typeof self.DNSName !== "string") return null;
  const name = self.DNSName.replace(/\.$/, "");
  return name.length === 0 ? null : name;
}

function selfLogin(status: Record<string, unknown>): string | null { return tailnetOwnerLoginFromStatus(status); }

function currentTailnetName(status: Record<string, unknown>): string | null {
  const tailnet = status.CurrentTailnet;
  if (!isRecord(tailnet) || typeof tailnet.Name !== "string" || tailnet.Name.length === 0) {
    return null;
  }
  return tailnet.Name;
}

function loopbackProxyPort(proxy: string): number | null {
  let parsed: URL;
  try {
    parsed = new URL(proxy);
  } catch {
    return null;
  }
  if (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost") return null;
  const port = Number(parsed.port);
  return Number.isSafeInteger(port) && port > 0 && port <= 65_535 ? port : null;
}

export function isPrivateServeTarget(raw: unknown, origin: string, port: number): boolean {
  if (!isRecord(raw) || !isRecord(raw.Web) || !isRecord(raw.TCP)) return false;
  if (raw.AllowFunnel !== undefined && (!isRecord(raw.AllowFunnel) || Object.values(raw.AllowFunnel).some(value => value !== false))) return false;
  // Additional configurations can expose another route to the same listener.
  if ([raw.Foreground, raw.Services].some(value => value !== undefined && (!isRecord(value) || Object.keys(value).length > 0))) return false;
  if (Object.values(raw.TCP).some(entry => !isRecord(entry) || entry.TCPForward !== undefined)) return false;
  const https = raw.TCP["443"];
  if (!isTailnetWebOrigin(origin) || !isRecord(https) || https.HTTPS !== true) return false;
  const hostPort = `${new URL(origin).hostname}:443`;
  const listeners = serveWebHandlers(raw.Web).filter(handler => handler.hostPort === hostPort);
  const proxy = `http://127.0.0.1:${port}`;
  return listeners.some(handler => handler.mount === "/" && handler.proxy === proxy)
    && listeners.every(handler => handler.mount === "/" || handler.proxy === proxy
      || (handler.mount !== TAILNET_WORK_DECISION_PATH
        && !TAILNET_WORK_DECISION_PATH.startsWith(handler.mount.endsWith("/") ? handler.mount : `${handler.mount}/`)));
}

async function verifyPrivateServeTarget(origin: string, port: number): Promise<boolean> {
  try {
    const serve = await runTailscaleCommand(tailscaleCliPath(hostPlatform), ["serve", "status", "--json"]);
    return serve.kind === "ran" && serve.code === 0 && isPrivateServeTarget(JSON.parse(serve.stdout), origin, port);
  } catch {
    return false;
  }
}

function serveWebHandlers(web: Record<string, unknown>) {
  return Object.entries(web).flatMap(([hostPort, listener]) => {
    if (!isRecord(listener) || !isRecord(listener.Handlers)) return [];
    return Object.entries(listener.Handlers).flatMap(([mount, handler]) =>
      isRecord(handler) ? [{ hostPort, mount, proxy: typeof handler.Proxy === "string" ? handler.Proxy : undefined }] : []);
  });
}

function readServeStatus(raw: unknown): { configured: boolean; targetPort: number | null } {
  if (!isRecord(raw) || !isRecord(raw.Web)) return { configured: false, targetPort: null };
  const handlers = serveWebHandlers(raw.Web);
  for (const { proxy } of handlers) {
    if (proxy === undefined) continue;
    const port = loopbackProxyPort(proxy);
    if (port !== null) return { configured: true, targetPort: port };
  }
  return { configured: handlers.length > 0, targetPort: null };
}

// Return named observed states only; never invent account, DNS, or port values missing from CLI output.
export async function probeTailscaleEnvironment(options: {
  readonly runCommand?: TailscaleCommandRunner;
  readonly platform?: NodeJS.Platform;
} = {}): Promise<TailscaleEnvironment> {
  const run = options.runCommand ?? runTailscaleCommand;
  const cliPath = tailscaleCliPath(options.platform ?? hostPlatform);

  const status = await run(cliPath, ["status", "--json"]);
  if (status.kind === "not-found") return environmentOf({ state: "cli-not-found" });
  if (status.kind === "failed") {
    return environmentOf({ state: "cli-failed", cliPath, detail: cliDetail(status.detail) });
  }
  if (status.code !== 0) {
    return environmentOf({
      state: "cli-failed",
      cliPath,
      detail: cliDetail(status.stderr, status.stdout),
    });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(status.stdout);
  } catch {
    return environmentOf({ state: "cli-failed", cliPath, detail: cliDetail(status.stdout) });
  }
  if (!isRecord(parsed)) {
    return environmentOf({ state: "cli-failed", cliPath, detail: cliDetail(status.stdout) });
  }

  const backendState = typeof parsed.BackendState === "string" ? parsed.BackendState : "";
  if (backendState === "NeedsLogin" || backendState === "NoState") {
    return environmentOf({ state: "logged-out", cliPath });
  }
  if (backendState !== "Running") {
    return environmentOf({ state: "stopped", cliPath, detail: cliDetail(backendState) });
  }

  const serve = await run(cliPath, ["serve", "status", "--json"]);
  const dnsName = selfDnsName(parsed);
  const origin = tailnetWebOriginFor(dnsName);
  let privateServePort: number | null = null;
  let serveStatus = { configured: false, targetPort: null as number | null };
  if (serve.kind === "ran" && serve.code === 0) {
    try {
      const serveConfig: unknown = JSON.parse(serve.stdout);
      serveStatus = readServeStatus(serveConfig);
      if (origin !== null && isRecord(serveConfig) && isRecord(serveConfig.Web)) {
        const root = serveWebHandlers(serveConfig.Web).find(handler => handler.hostPort === `${new URL(origin).hostname}:443` && handler.mount === "/");
        const port = root?.proxy === undefined ? null : loopbackProxyPort(root.proxy);
        if (port !== null && isPrivateServeTarget(serveConfig, origin, port)) privateServePort = port;
      }
    } catch {
      // Serve reports "nothing configured" as output this app cannot parse on some versions. That is not a reason to call the node unusable, and it stays
      // visible: `serveConfigured` remains false until Serve says so.
      serveStatus = { configured: false, targetPort: null };
    }
  }

  return environmentOf({
    state: "ready",
    cliPath,
    login: selfLogin(parsed),
    dnsName,
    privateServePort,
    tailnetName: currentTailnetName(parsed),
    serveConfigured: serveStatus.configured,
    serveTargetPort: serveStatus.targetPort,
  });
}

// The origin a MagicDNS name implies. Derived, never typed: an origin that does not match the name Tailscale serves fails as `403 same-origin-required`
// at the remote browser, with nothing on the desktop saying why.
export function tailnetWebOriginFor(dnsName: string | null): string | null {
  if (dnsName === null) return null;
  const origin = "https://" + dnsName;
  return isTailnetWebOrigin(origin) ? origin : null;
}

// The argv `tailscale serve` is run with — the single source of the shown command.
function tailscaleServeArgs(port: number): readonly string[] {
  return ["serve", "--bg", "--https=443", "http://127.0.0.1:" + port];
}

function shellWord(value: string): string {
  return /[\s"'\\]/.test(value) ? JSON.stringify(value) : value;
}

// The command, as text, for the confirmation step that shows it before it runs. Built from the same argv the run uses, so the sentence on screen cannot
// drift from what actually executes.
export function tailscaleServeCommandText(cliPath: string, port: number): string {
  return [cliPath, ...tailscaleServeArgs(port)].map(shellWord).join(" ");
}

export type TailscaleServeOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: "cli-not-found" | "command-failed"; readonly output: string | null };

// The caller must approve this exact serve command before execution; return provider diagnostics needed for repair.
export async function configureTailscaleServe(options: {
  readonly cliPath: string;
  readonly port: number;
  readonly runCommand?: TailscaleCommandRunner;
}): Promise<TailscaleServeOutcome> {
  const run = options.runCommand ?? runTailscaleCommand;
  const result = await run(options.cliPath, tailscaleServeArgs(options.port));
  if (result.kind === "not-found") {
    return Object.freeze({ ok: false as const, reason: "cli-not-found" as const, output: null });
  }
  if (result.kind === "failed") {
    return Object.freeze({
      ok: false as const,
      reason: "command-failed" as const,
      output: cliDetail(result.detail),
    });
  }
  if (result.code !== 0) {
    return Object.freeze({
      ok: false as const,
      reason: "command-failed" as const,
      output: cliDetail(result.stderr, result.stdout),
    });
  }
  return Object.freeze({ ok: true as const });
}

function parseFixedPort(value: string): number {
  if (!/^[1-9]\d*$/.test(value)) {
    throw new Error("tailnet-observer-port-invalid");
  }
  const port = Number(value);
  if (!Number.isSafeInteger(port) || port > 65_535) {
    throw new Error("tailnet-observer-port-invalid");
  }
  return port;
}

// The raw-layer spelling of an authorization choice. The file and the environment are merged in one vocabulary of strings, so the union has to survive a
// round trip through that vocabulary rather than get a second, file-only representation the environment could not express.
function authorizationLayerValue(authorization: TailnetAuthorization): string {
  return authorization.kind === "tailnet-identity"
    ? "tailnet-identity"
    : "app-capability:" + authorization.capability;
}

function parseAuthorizationLayerValue(raw: string | undefined): TailnetAuthorization {
  if (raw === "tailnet-identity") return Object.freeze({ kind: "tailnet-identity" as const });
  const capability = raw?.startsWith("app-capability:") === true
    ? raw.slice("app-capability:".length)
    : undefined;
  if (!isTailnetAppCapabilityKey(capability)) {
    throw new Error("tailnet-observer-authorization-missing-or-invalid");
  }
  return Object.freeze({ kind: "app-capability" as const, capability });
}
