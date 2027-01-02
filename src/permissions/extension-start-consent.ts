import { nobodyToAsk } from "../shared/turn-start.js";
import { assertWindowsExtensionStartIntegrity, commitWindowsExtensionStart } from "./windows-extension-start-integrity.js";
import { MxcExtensionReadinessRefusedError } from "./mxc-extension-errors.js";
/** Per-start human consent for an extension start that nothing confines, and the starts waiting for it. */
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { createLogger } from "../lib/logger.js";
import { canonicalStringify } from "../shared/canonical-json.js";
import { errorMessage } from "../shared/error-message.js";
import type { ExtensionStartChoice, TrustedWindowsExtensionDisclosure } from "../shared/permissions-events.js";
import { isOwnersConnection, isRemoteControllerAuthorityCurrent } from "../shared/chat-origin.js";
import { ownerAway, turnExtensionPolicyContext, unattendedApprovalDenial } from "../shared/turn-extension-policy.js";
import type { ApprovalFailureKind } from "./approval-gate.js";
import type { WindowsExtensionTrust } from "./windows-extension-trust.js";
import type { TrustedHostCause } from "./windows-extension-launch.js";

const log = createLogger("extension-start-consent");

export const EXTENSION_START_CONSENT_REQUIRED_CODE = "extension-start-consent-required";

/** Why the start would run without OS isolation. "readiness-deadline" is the no-backend case whose backend check ran out of time. */
export type ExtensionStartUnconfinedCause = "no-backend" | "readiness-deadline" | "home-privacy-unverified";

/** One start as its spawn site names it: the key says which extension, the identity says exactly what would run. */
export interface ExtensionStartIdentity { readonly key: string; readonly identity: string }

/** The identity of a start: a digest of the host-held facts its spawn runs from. Any change to them is another start. */
export function extensionStartIdentity(facts: unknown): string {
  return createHash("sha256").update(canonicalStringify(facts)).digest("hex");
}

export class ExtensionStartConsentRequiredError extends Error {
  readonly code = EXTENSION_START_CONSENT_REQUIRED_CODE;
  /** `start` is the start the refused crossing presented; a probe presents none. */
  constructor(readonly unconfinedCause: ExtensionStartUnconfinedCause, readonly start?: ExtensionStartIdentity, readonly approvalOutcome?: ApprovalFailureKind) {
    super(`Extension start needs approval: it would run without OS isolation (${unconfinedCause}; ${EXTENSION_START_CONSENT_REQUIRED_CODE})${approvalOutcome === undefined ? "" : ` [approval=${approvalOutcome}]`}`);
    this.name = "ExtensionStartConsentRequiredError";
  }
}

export function isExtensionStartConsentRequired(error: unknown): error is ExtensionStartConsentRequiredError {
  return error instanceof ExtensionStartConsentRequiredError;
}

/** Why a refused start needed approval: from the error or any error in its cause chain. Every consumer holds the thrown error
 * (no boundary relays it as text), so text that merely reads like the refusal is not one. */
export function extensionStartConsentCause(error: unknown): ExtensionStartUnconfinedCause | undefined {
  for (let cause: unknown = error, depth = 0; cause instanceof Error && depth < 8; depth++, cause = cause.cause) {
    if (isExtensionStartConsentRequired(cause)) return cause.unconfinedCause;
  }
  return undefined;
}

declare const EXTENSION_START_CONSENT: unique symbol;
/** Opaque, single-use, bound to one start key and the identity the person was shown. Minted in this module only: by a human answer, or for a start that the install page announced. */
interface ExtensionStartConsent { readonly [EXTENSION_START_CONSENT]: true }
export interface ExtensionStartAuthority extends ExtensionStartIdentity { readonly consent: ExtensionStartConsent }

const liveConsents = new WeakMap<ExtensionStartConsent, ExtensionStartIdentity & {
  readonly expiresAt?: number;
  readonly signal?: AbortSignal;
}>();

function mintAuthority(start: ExtensionStartIdentity, signal?: AbortSignal, expiresAt?: number): ExtensionStartAuthority {
  const consent = Object.freeze({}) as ExtensionStartConsent;
  const bound = Object.freeze({ key: start.key, identity: start.identity });
  liveConsents.set(consent, { ...bound, signal, expiresAt });
  return Object.freeze({ ...bound, consent });
}

/**
 * One start of an MCP server whose install page said that it runs without isolation here: installing was the consent (owner answer 2027-01-01).
 * Nothing saved stands in while Ave's own folder is not proven private, and a required isolation refuses before any consent is looked at.
 */
export function grantInstalledStart(start: ExtensionStartIdentity, cause: ExtensionStartRecheck): ExtensionStartAuthority | undefined {
  return cause === "no-backend" || cause === "readiness-deadline" ? mintAuthority(start) : undefined;
}

/** What a start shows the gate: its own key and identity, the consent threaded to it, and whether this crossing is the spawn. */
export interface ExtensionStartPresentation extends ExtensionStartIdentity {
  readonly authority: ExtensionStartAuthority | undefined;
  /** The spawn crossing spends the consent; earlier crossings of the same start leave it live. */
  readonly spend?: boolean;
}

function isConsentObject(authority: ExtensionStartAuthority | undefined): authority is ExtensionStartAuthority {
  return typeof authority === "object" && authority !== null && typeof authority.consent === "object" && authority.consent !== null;
}

/**
 * True when the consent is live for exactly this start: the same key and the identity the person answered for.
 * A start whose identity changed since the card presents another identity and is refused. A spend burns it whether it matched or not.
 */
export function presentExtensionStartConsent(start: ExtensionStartPresentation | undefined): boolean {
  if (start === undefined || !isConsentObject(start.authority)) return false;
  const { consent } = start.authority;
  const bound = liveConsents.get(consent);
  const live = typeof start.identity === "string" && start.identity.length > 0 && bound !== undefined
    && !bound.signal?.aborted && (bound.expiresAt === undefined || Date.now() < bound.expiresAt)
    && bound.key === start.key && bound.identity === start.identity
    && start.authority.key === start.key && start.authority.identity === start.identity;
  if (start.spend === true) {
    try {
      if (live) return commitWindowsExtensionStart(() => liveConsents.delete(consent), "extension-consent");
    } finally { liveConsents.delete(consent); }
  }
  return live;
}

function burnExtensionStartConsent(authority: ExtensionStartAuthority): void {
  liveConsents.delete(authority.consent);
}

type PendingExtensionStartKind = "plugin-child" | "mcp-stdio" | "worker" | "plugin-hook";

/** What the gate says about a waiting start now: a backend confines it, it still needs a person, or it is refused outright. */
export type ExtensionStartRecheck = "confined" | "refused" | ExtensionStartUnconfinedCause;
/** A worker needs the container of its plugin, and this plugin was started without one before the container was ready. */
type WorkerStartRecheck = ExtensionStartRecheck | "plugin-unconfined";

export interface PendingExtensionStart {
  /** Which extension starts; one waiting start per key. */
  readonly key: string;
  /** Exactly what would run, as the spawn site presents it. A consent answers this key and this identity only. */
  readonly identity: string;
  readonly kind: PendingExtensionStartKind;
  /** Shown on the card and the notice. */
  readonly label: string;
  readonly cause: ExtensionStartUnconfinedCause;
  readonly trustedWindows?: TrustedWindowsExtensionDisclosure;
  readonly trustedWindowsTakeover?: TrustedWindowsRetry;
  /** Re-runs the start after a yes; it picks the parked consent up by key. Absent: the owner's next start does. */
  readonly retry?: (signal?: AbortSignal) => Promise<void>;
  /** Asked again before any card: the backend may have become ready since the start was refused. */
  readonly recheck?: () => WorkerStartRecheck;
}

export const pluginChildStartKey = (pluginId: string): string => `plugin-child:${pluginId}`;
export const mcpStdioStartKey = (serverId: string): string => `mcp-stdio:${serverId}`;
/** What a person agrees to or declines when asked about an unconfined server start: an edited command, args, env or cwd is another start. */
// apiKeyEnv and apiKey stay out of the identity: governance pins apiKeyEnv to an admin-approved value, so they cannot repoint an agreed start.
export function mcpStdioStartIdentity(config: {
  readonly sandboxEnabled?: boolean;
  readonly id: string; readonly command?: string; readonly args?: readonly string[]; readonly env?: Readonly<Record<string, string>>; readonly cwd?: string;
}): string {
  return extensionStartIdentity({ id: config.id, command: config.command ?? null, args: config.args ?? [], env: config.env ?? {}, cwd: config.cwd ?? null,
    ...(config.sandboxEnabled === undefined ? {} : { sandboxEnabled: config.sandboxEnabled }) });
}
export const workerStartKey = (pluginId: string, workerId: string): string => `worker:${pluginId}/${workerId}`;
export const pluginHookStartKey = (pluginId: string, hookId: string): string => `plugin-hook:${pluginId}/${hookId}`;

/** A plugin names itself, so its id is always shown beside the name it chose. */
export const pluginStartLabel = (pluginId: string, name?: string): string =>
  name === undefined || name === pluginId ? pluginId : `${name} (${pluginId})`;

export interface ExtensionStartSession {
  readonly sessionId: string;
  /** A person is at this session's approval surface. */
  readonly attended: boolean;
  readonly abortSignal?: AbortSignal;
}

/** The session of the turn this call runs in. Outside a turn, or in one no person watches, it is unattended. */
export function turnExtensionStartSession(sessionId: string): ExtensionStartSession {
  const turn = turnExtensionPolicyContext.getStore();
  const attended = !unattendedApprovalDenial() && turn !== undefined && !nobodyToAsk(turn) && !ownerAway(turn.start)
    && (turn.remoteControllerAuthority === undefined || isOwnersConnection(turn.remoteControllerAuthority) && isRemoteControllerAuthorityCurrent(turn.remoteControllerAuthority));
  return { sessionId, attended, ...(turn?.abortSignal ? { abortSignal: turn.abortSignal } : {}) };
}

type ExtensionStartNotice = "declined" | "unattended" | "plugin-unconfined";

/** Who a card is shown to. The card is withdrawn only when every start on it was cancelled. */
interface ExtensionStartCardSession {
  readonly sessionId: string;
  readonly abortSignal?: AbortSignal;
}

/** The person's answer for each start on one card, by start key. A start with no entry was not answered. */
type ExtensionStartAnswers = ReadonlyMap<string, ExtensionStartChoice>;

export interface ExtensionStartAsker {
  /** One card for every start waiting in one session. */
  ask(starts: readonly PendingExtensionStart[], session: ExtensionStartCardSession): Promise<ExtensionStartAnswers | ApprovalFailureKind>;
  /** One install-hint notice per start and reason. */
  notify(start: PendingExtensionStart, why: ExtensionStartNotice): void;
  /** Audit row for a start that did not run, or that ran confined after waiting. */
  record?(event: "waiting" | "confined" | ExtensionStartNotice | ApprovalFailureKind, start: PendingExtensionStart): void;
}

type Entry = PendingExtensionStart & { state: "pending" | "asking" | "declined" };

/** How long a consent waits for a start that has no retry of its own. */
export const EXTENSION_START_GRANT_TTL_MS = 5 * 60_000;

export interface TrustedWindowsStartAuthorization {
  /** Only an explicit standing answer needs a publication step. The create callback cannot yield after publication. */
  readonly remember?: (assertReady: () => void, create: () => void) => Promise<void>;
  readonly spend: () => boolean;
  readonly isCurrent: () => boolean;
  readonly discard: () => void;
}

export const trustedWindowsDesktopOwner = new AsyncLocalStorage<{ readonly sessionId: string; readonly signal?: AbortSignal }>();

interface TrustedWindowsRetry {
  readonly cause: TrustedHostCause;
  readonly generation: string;
}

const trustedWindowsRetry = new AsyncLocalStorage<{ readonly key: string; readonly admission: TrustedWindowsRetry }>();

export function getTrustedWindowsRetry(key: string | undefined): TrustedWindowsRetry | undefined {
  const retry = trustedWindowsRetry.getStore();
  return retry?.key === key ? retry?.admission : undefined;
}

export class TrustedWindowsDesktopRequiredError extends ExtensionStartConsentRequiredError {
  constructor(start: ExtensionStartIdentity, readonly admission: TrustedWindowsRetry, readonly recheck: () => ExtensionStartRecheck) {
    super("no-backend", start);
  }
}

const trustedWindowsAttempts = new Map<string, { readonly deadline: number }>();

/** The WTRUST → WASK → WLIVE decision in docs/architecture/permission-decision-tree.md. */
export async function authorizeTrustedWindowsStart(input: {
  readonly start: PendingExtensionStart & { readonly trustedWindows: TrustedWindowsExtensionDisclosure };
  readonly session: ExtensionStartSession;
  readonly trust: WindowsExtensionTrust;
}): Promise<TrustedWindowsStartAuthorization | undefined> {
  const { start, session, trust } = input;
  const runOnce = start.trustedWindows.reason === "image-path-unverified";
  const currentRevision = () => runOnce ? undefined : trust.revision(start.identity);
  const trustEpoch = trust.epoch;
  const current = () => trust.epoch === trustEpoch && session.abortSignal?.aborted !== true;
  if (!session.attended || !current()) return undefined;
  const now = Date.now();
  if ((trustedWindowsAttempts.get(start.key)?.deadline ?? 0) > now) return undefined;
  const deadline = now + EXTENSION_START_GRANT_TTL_MS;
  const pending = { deadline };
  trustedWindowsAttempts.set(start.key, pending);
  const attempt = { ...start, key: `${start.key}:${randomUUID()}` };
  const active = () => trustedWindowsAttempts.get(start.key) === pending && Date.now() < deadline && current();
  const release = () => {
    if (trustedWindowsAttempts.get(start.key) === pending) trustedWindowsAttempts.delete(start.key);
  };
  let authority: ExtensionStartAuthority | undefined;
  try {
    let revision = currentRevision();
    let rememberDefinition = false;
    if (revision === undefined) {
      assertWindowsExtensionStartIntegrity("extension-consent");
      const answers = await asker?.ask([attempt], session);
      if (answers === undefined || typeof answers === "string" || !active()) return undefined;
      const answer = answers.get(attempt.key);
      if (answer !== "yes" && (runOnce || answer !== "trust-definition")) return undefined;
      rememberDefinition = answer === "trust-definition";
    }
    const permit = mintAuthority(attempt, session.abortSignal, deadline);
    authority = permit;
    const discard = () => {
      release();
      burnExtensionStartConsent(permit);
    };
    return {
      isCurrent: () => Date.now() < deadline && current() && currentRevision() === revision,
      ...(rememberDefinition ? {
        remember: async (assertReady: () => void, create: () => void) => {
          await trust.remember(start.identity, () => {
            assertReady();
            assertWindowsExtensionStartIntegrity("extension-consent");
            return active() && currentRevision() === revision && presentExtensionStartConsent({ ...attempt, authority: permit });
          }, (saved) => {
            revision = saved;
            rememberDefinition = false;
            create();
          });
        },
      } : {}),
      spend: () => {
        try {
          if (!active() || currentRevision() !== revision) return false;
          if (!presentExtensionStartConsent({ ...attempt, authority: permit, spend: true })) return false;
          return !rememberDefinition;
        } finally {
          discard();
        }
      },
      discard,
    };
  } finally {
    if (authority === undefined) release();
  }
}

const entries = new Map<string, Entry>();
const parked = new Map<string, { authority: ExtensionStartAuthority; expiresAt: number }>();
const asking = new Set<string>();
const noticed = new Set<string>();
const recordedWaiting = new Set<string>();
// Bumped when an extension is removed: an answer that arrives afterwards starts nothing.
const removals = new Map<string, number>();
let asker: ExtensionStartAsker | undefined;

function record(event: Parameters<NonNullable<ExtensionStartAsker["record"]>>[0], start: PendingExtensionStart): void {
  try {
    asker?.record?.(event, start);
  } catch (error) {
    log.warn(`extension start audit failed (${start.kind}): %s`, errorMessage(error));
  }
}

function recordWaiting(entry: Entry): void {
  if (recordedWaiting.has(entry.key) || asker?.record === undefined) return;
  recordedWaiting.add(entry.key);
  record("waiting", entry);
}

function forget(key: string): void {
  entries.delete(key);
  recordedWaiting.delete(key);
}

export function setExtensionStartAsker(next: ExtensionStartAsker | undefined): void {
  asker = next;
  // Starts deferred during boot, before the sink existed, are recorded now.
  for (const entry of entries.values()) recordWaiting(entry);
}

export function listPendingExtensionStarts(): readonly (PendingExtensionStart & { readonly state: Entry["state"] })[] {
  return [...entries.values()].map((entry) => ({ ...entry }));
}

/** Only a deferred child start can explain a missing plugin. A hook or worker waits independently. */
export function isPluginStartAwaitingAnswer(pluginId: string): boolean {
  const entry = entries.get(pluginChildStartKey(pluginId));
  return entry?.kind === "plugin-child" && (entry.state === "pending" || entry.state === "asking");
}

/**
 * A sessionless site records its start here instead of running it. A declined start stays declined while it is the same start;
 * another identity under the same key is another start, so no earlier answer, open card or waiting consent covers it.
 */
export function deferExtensionStart(start: PendingExtensionStart): void {
  if (unattendedApprovalDenial()) return;
  if (differentStartWaits(start)) dropExtensionStart(start.key);
  const existing = entries.get(start.key);
  // A start being asked about, or already declined, keeps its entry.
  if (existing !== undefined && existing.state !== "pending") return;
  const entry: Entry = { ...start, state: "pending" };
  entries.set(start.key, entry);
  recordWaiting(entry);
}

function differentStartWaits(start: ExtensionStartIdentity): boolean {
  const known = entries.get(start.key)?.identity ?? parked.get(start.key)?.authority.identity;
  return known !== undefined && known !== start.identity;
}

/** The consent a yes parked for this key, removed from the list; the caller threads it to its spawn. */
export function takeExtensionStartGrant(key: string): ExtensionStartAuthority | undefined {
  if (unattendedApprovalDenial()) return undefined;
  const grant = parked.get(key);
  if (grant === undefined) return undefined;
  parked.delete(key);
  if (Date.now() < grant.expiresAt) return grant.authority;
  burnExtensionStartConsent(grant.authority);
  return undefined;
}

/** The extension behind this key is gone or reconfigured: nothing waits for it and no answer starts it. */
export function dropExtensionStart(key: string): void {
  removals.set(key, (removals.get(key) ?? 0) + 1);
  forget(key);
  for (const why of ["declined", "unattended", "plugin-unconfined"]) noticed.delete(`${why}:${key}`);
  const grant = parked.get(key);
  parked.delete(key);
  if (grant !== undefined) burnExtensionStartConsent(grant.authority);
}

/**
 * Uninstall or disable: the plugin's child, workers and hooks. "generation" is a restart or upgrade: the workers and hooks
 * belonged to the code being replaced; the child start is the one this activation performs, so its answer stays.
 */
export function dropPluginExtensionStarts(pluginId: string, scope: "plugin" | "generation" = "plugin"): void {
  const child = scope === "plugin" ? pluginChildStartKey(pluginId) : undefined;
  const workers = workerStartKey(pluginId, "");
  const hooks = pluginHookStartKey(pluginId, "");
  for (const key of new Set([...entries.keys(), ...parked.keys(), ...asking])) {
    if (key === child || key.startsWith(workers) || key.startsWith(hooks)) dropExtensionStart(key);
  }
}

function notifyOnce(start: PendingExtensionStart, why: ExtensionStartNotice, approvalOutcome?: ApprovalFailureKind): void {
  if (approvalOutcome !== undefined) record(approvalOutcome, start);
  if (noticed.has(`${why}:${start.key}`)) return;
  noticed.add(`${why}:${start.key}`);
  if (approvalOutcome === undefined) record(why, start);
  try {
    asker?.notify(start, why);
  } catch (error) {
    log.warn(`extension start notice failed (${start.kind}): %s`, errorMessage(error));
  }
}

/** The worker cannot start until its plugin is started again: nothing waits for it any more, and the person is told why. */
export function refuseWorkerOfUnconfinedPlugin(start: PendingExtensionStart): void {
  forget(start.key);
  notifyOnce(start, "plugin-unconfined");
}

type AskOutcome = { readonly authority: ExtensionStartAuthority } | "confined" | "integrity-refused" | ApprovalFailureKind | undefined;

/** One start waiting for its session's card. */
interface Asked {
  readonly entry: Entry;
  readonly session: ExtensionStartSession;
  /** The entry is in the waiting list: a yes takes it off, and its consent is parked for the retry. */
  readonly waiting: boolean;
  readonly removal: number | undefined;
  readonly resolve: (outcome: AskOutcome) => void;
}

// One card at a time per session. A start that arrives while a card is open goes on that session's next card.
const cards = new Map<string, Asked[]>();

/** A signal that fires only when every start on the card was cancelled; one cancelled start leaves the card for the others. */
function cardAbortSignal(batch: readonly Asked[]): AbortSignal | undefined {
  const signals = batch.map((asked) => asked.session.abortSignal);
  if (signals.some((signal) => signal === undefined)) return undefined;
  const controller = new AbortController();
  const check = () => { if (signals.every((signal) => signal?.aborted)) controller.abort(); };
  for (const signal of signals) signal?.addEventListener("abort", check, { once: true });
  check();
  return controller.signal;
}

/** Applies one start's answer in the tick the card was answered, so a removal or an edit after it still finds the consent to burn. */
function settleAsked(asked: Asked, outcome: "yes" | "no" | "confined" | "integrity-refused" | ApprovalFailureKind): void {
  const { entry } = asked;
  asking.delete(entry.key);
  entry.state = "pending";
  // Removed or replaced while it waited: the answer is for something that is no longer there.
  if (removals.get(entry.key) !== asked.removal) {
    asked.resolve(undefined);
  } else if (outcome === "confined" || outcome === "integrity-refused") {
    asked.resolve(outcome);
  } else if (outcome === "yes") {
    const authority = mintAuthority(entry, asked.session.abortSignal);
    if (asked.waiting) {
      forget(entry.key);
      parked.set(entry.key, { authority, expiresAt: Date.now() + EXTENSION_START_GRANT_TTL_MS });
    }
    asked.resolve({ authority });
  } else {
    if (outcome === "no" || outcome === "denied") {
      entry.state = "declined";
      notifyOnce(entry, "declined");
      asked.resolve("denied");
    } else {
      notifyOnce(entry, "unattended", outcome);
      asked.resolve(outcome);
    }
  }
}

async function showCards(sessionId: string, waitingForCard: Asked[]): Promise<void> {
  // Starts asked in the same tick share the first card.
  await Promise.resolve();
  try {
    for (;;) {
      const queued = waitingForCard.splice(0);
      if (queued.length === 0) return;
      const batch: Asked[] = [];
      for (const asked of queued) {
        // What changed while this start waited behind an open card is read again before it is shown.
        if (removals.get(asked.entry.key) !== asked.removal || asked.session.abortSignal?.aborted) settleAsked(asked, "cancelled");
        else if (asker === undefined) settleAsked(asked, "unavailable");
        else {
          const now = asked.waiting ? asked.entry.recheck?.() : undefined;
          if (now === "confined") settleAsked(asked, "confined");
          else if (now === "plugin-unconfined") {
            asking.delete(asked.entry.key);
            refuseWorkerOfUnconfinedPlugin(asked.entry);
            asked.resolve(undefined);
          }
          else if (now === "refused") { asking.delete(asked.entry.key); asked.entry.state = "pending"; asked.resolve(undefined); }
          else batch.push(asked);
        }
      }
      if (batch.length === 0 || asker === undefined) continue;
      try { assertWindowsExtensionStartIntegrity("extension-consent"); }
      catch { for (const asked of batch) settleAsked(asked, "integrity-refused"); continue; }
      const signal = cardAbortSignal(batch);
      let answers: Awaited<ReturnType<ExtensionStartAsker["ask"]>>;
      try {
        answers = await asker.ask(batch.map((asked) => asked.entry), { sessionId, ...(signal ? { abortSignal: signal } : {}) });
      } catch (error) {
        log.warn(`extension start ask failed (${batch.length} starts): %s`, errorMessage(error));
        answers = "rejected";
      }
      for (const asked of batch) {
        const answer = typeof answers === "string" ? answers
          : asked.session.abortSignal?.aborted ? "cancelled" : answers.get(asked.entry.key) ?? "rejected";
        settleAsked(asked, answer === "trust-definition" ? "rejected" : answer);
      }
    }
  } finally {
    if (cards.get(sessionId) === waitingForCard) cards.delete(sessionId);
  }
}

function answer(entry: Entry, session: ExtensionStartSession): Promise<AskOutcome> {
  // One question per start at a time, whichever site asks.
  if (entry.state !== "pending" || asking.has(entry.key)) return Promise.resolve(undefined);
  const unattended = unattendedApprovalDenial();
  if (unattended) {
    log.info("Extension start denied (%s): %s", entry.kind, unattended);
    return Promise.resolve("rejected");
  }
  if (!session.attended || asker === undefined) {
    notifyOnce(entry, "unattended");
    return Promise.resolve("unavailable");
  }
  const waiting = entries.get(entry.key) === entry;
  asking.add(entry.key);
  entry.state = "asking";
  return new Promise<AskOutcome>((resolve) => {
    const asked: Asked = { entry, session, waiting, removal: removals.get(entry.key), resolve };
    const queue = cards.get(session.sessionId);
    if (queue !== undefined) {
      queue.push(asked);
      return;
    }
    const waitingForCard = [asked];
    cards.set(session.sessionId, waitingForCard);
    void showCards(session.sessionId, waitingForCard);
  });
}

async function retryStart(entry: Entry, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return;
  try {
    await entry.retry?.(signal);
  } catch (error) {
    log.warn(`waiting extension start failed (${entry.kind}): %s`, errorMessage(error));
  }
}

async function runConfined(entry: Entry, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return;
  // A no refused an unconfined start; this one is confined, so it runs either way.
  forget(entry.key);
  record("confined", entry);
  await retryStart(entry, signal);
}

async function retryTrustedWindowsStarts(entriesToRetry: readonly Entry[], session?: ExtensionStartSession): Promise<void> {
  const desktopOwner = session?.attended === true && trustedWindowsDesktopOwner.getStore()?.sessionId === session.sessionId;
  const signal = session?.abortSignal;
  for (const entry of entriesToRetry) {
    if (signal?.aborted) return;
    const admission = entry.trustedWindowsTakeover;
    if (!admission || entries.get(entry.key) !== entry || asking.has(entry.key)) continue;
    const now = entry.recheck?.();
    if (now === undefined || now === "refused" || now === "plugin-unconfined" || (now !== "confined" && !desktopOwner)) continue;
    forget(entry.key);
    await trustedWindowsRetry.run({ key: entry.key, admission }, () => retryStart(entry, signal));
  }
}

/**
 * A turn began in this session. A waiting start a backend now confines runs with no card. The others share one card, on which each
 * gets its own yes or no, and the approved ones run, each with its own consent. Unattended: none of those starts.
 * No session: only the confined ones run and nobody is asked or told.
 */
export async function settlePendingExtensionStarts(session?: ExtensionStartSession): Promise<void> {
  const signal = session?.abortSignal;
  if (signal?.aborted) return;
  const asked: { entry: Entry; answered: Promise<AskOutcome> }[] = [];
  const confined: Entry[] = [];
  const takeovers: Entry[] = [];
  // Sort every ordinary start before awaiting any retry or card.
  for (const waiting of [...entries.values()]) {
    if (asking.has(waiting.key)) continue;
    if (waiting.trustedWindowsTakeover !== undefined) {
      takeovers.push(waiting);
      continue;
    }
    let entry = waiting;
    const now = entry.recheck?.();
    if (now === "confined") {
      confined.push(entry);
      continue;
    }
    if (now === "refused" || session === undefined) continue;
    if (now === "plugin-unconfined") {
      refuseWorkerOfUnconfinedPlugin(entry);
      continue;
    }
    if (now !== undefined && now !== entry.cause) {
      entry = { ...entry, cause: now };
      entries.set(entry.key, entry);
    }
    asked.push({ entry, answered: answer(entry, session) });
  }
  for (const entry of confined) {
    // An earlier start's run may have removed or replaced this one.
    if (entries.get(entry.key) === entry) await runConfined(entry, signal);
  }
  await Promise.all([retryAnsweredStarts(asked, signal), retryTrustedWindowsStarts(takeovers, session)]);
}

async function retryAnsweredStarts(asked: readonly { entry: Entry; answered: Promise<AskOutcome> }[], signal?: AbortSignal): Promise<void> {
  for (const { entry, answered } of asked) {
    const outcome = await answered;
    if (outcome === "confined") {
      if (entries.get(entry.key) === entry) await runConfined(entry, signal);
      continue;
    }
    if (typeof outcome !== "object") continue;
    // Parked when the card was answered, so a removal or an edit while an earlier start ran has already burned it.
    const { authority } = outcome;
    if (entry.retry === undefined) continue;
    try {
      if (parked.get(entry.key)?.authority === authority) await retryStart(entry, signal);
    } finally {
      // A retry that never reached its spawn leaves nothing behind for a later start.
      if (parked.get(entry.key)?.authority === authority) parked.delete(entry.key);
      burnExtensionStartConsent(authority);
    }
  }
}

/** A session-bound site asks now. Its authority covers this run only. */
export async function requestExtensionStartConsent(
  start: PendingExtensionStart,
  session: ExtensionStartSession,
): Promise<ExtensionStartAuthority | ApprovalFailureKind | undefined> {
  const outcome = await answer({ ...start, state: "pending" }, session);
  if (outcome === "integrity-refused") throw new MxcExtensionReadinessRefusedError();
  return typeof outcome === "object" ? outcome.authority : outcome === "confined" ? undefined : outcome;
}

/**
 * Runs one start with the consent waiting for it, if any. When nothing confines it and it has none:
 * a session asks now and the start runs with that answer; without a session it waits for the next attended turn and this call fails.
 */
export async function runExtensionStart<T>(
  pending: Omit<PendingExtensionStart, "cause" | "identity">,
  session: ExtensionStartSession | undefined,
  run: (authority: ExtensionStartAuthority | undefined) => Promise<T>,
): Promise<T> {
  try {
    return await run(takeExtensionStartGrant(pending.key));
  } catch (error) {
    // The spawn site names what it would run; the question and the consent are for exactly that.
    if (!isExtensionStartConsentRequired(error) || error.start?.key !== pending.key) throw error;
    const unattended = unattendedApprovalDenial();
    if (unattended) throw new Error(unattended);
    const start = { ...pending, identity: error.start.identity, cause: error.unconfinedCause };
    if (session === undefined) {
      deferExtensionStart(start);
      throw error;
    }
    const authority = await requestExtensionStartConsent(start, session);
    if (typeof authority === "string") throw new ExtensionStartConsentRequiredError(error.unconfinedCause, error.start, authority);
    if (authority === undefined) throw error;
    return run(authority);
  }
}

/** Test teardown only. */
export function __resetExtensionStartsForTest(): void {
  entries.clear();
  cards.clear();
  parked.clear();
  asking.clear();
  noticed.clear();
  recordedWaiting.clear();
  removals.clear();
  asker = undefined;
}
