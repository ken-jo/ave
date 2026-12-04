import { AsyncLocalStorage } from "node:async_hooks";
import { createLogger } from "../lib/logger.js";
import { TailnetOwnerIdentityError } from "./tailnet-owner-identity.js";
import { isTailnetPairingDisplayMetadata, normalizeTailnetPairingDisplayTimes, sanitizeTailnetDeviceLabel, type TailnetOwnerIdentityErrorCode, type TailnetPairingDisplayMetadata, type TailnetSharingPairingSummary } from "../shared/tailnet-sharing.js";
// Pairing identifies an account without granting transcript or control access; an exact current conversation needs a separate bounded share. Never
// persist raw logins, invite codes, or conversation IDs.
import { randomBytes as nodeRandomBytes, randomUUID as nodeRandomUuid } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { TailnetPairingShareBinding } from "../shared/chat-origin.js";
import { SHA256_HEX, sha256Hex, timingSafeEqualHexDigest } from "../lib/hex-digest-equal.js";
import {
  openFeatureNamespace,
  type FeatureNamespaceHandle,
} from "./storage/feature-namespace.js";
import { UUID_PATTERN } from "../shared/uuid.js";
import { isMissingPathError } from "../lib/atomic-file.js";
import { hasExactKeys, isRecord } from "../shared/is-record.js";
import { isNonNegativeSafeInteger, isPositiveSafeInteger } from "../shared/safe-integer.js";

const log = createLogger("tailnet-pairing-share-store");
const STORE_VERSION = 2;
const LAST_SEEN_WRITE_INTERVAL_MS = 60_000;
const DEFAULT_FILE_NAME = "pairing-share.json";
const DEFAULT_INVITE_TTL_MS = 10 * 60 * 1_000;
const DEFAULT_PENDING_TTL_MS = 10 * 60 * 1_000;
const DEFAULT_SHARE_TTL_MS = 8 * 60 * 60 * 1_000;
const MAX_INVITE_TTL_MS = 24 * 60 * 60 * 1_000;
const MAX_SHARE_TTL_MS = 24 * 60 * 60 * 1_000;
const TERMINAL_RETENTION_MS = 7 * 24 * 60 * 60 * 1_000;
const MAX_INVITATIONS = 64;
const MAX_PAIRINGS = 128;
const MAX_SHARES = 256;

const ACTOR_ID = /^tailnet:[a-f0-9]{64}$/;

const TAILNET_SHARING_FEATURE = "tailnet-sharing";
export type TailnetSharePermission = "observe" | "control";
export type TailnetShareActorId = `tailnet:${string}`;

export interface TailnetPairingInvitation {
  readonly id: string;
  // Raw high-entropy secret returned exactly once; it is never persisted.
  readonly code: string;
  readonly expiresAt: number;
}

export interface TailnetPairingClaim {
  readonly pairingId: string;
  readonly expiresAt: number;
}

export interface TailnetPairingShareAuthority {
  readonly expiresAt: number;
  readonly actorId: TailnetShareActorId;
  readonly pairing: TailnetPairingShareBinding;
  readonly permission: TailnetSharePermission;
}


interface TailnetOwnerShareSummary {
  readonly id: string;
  readonly pairingId: string;
  readonly isCurrentConversation: boolean;
  readonly actorFingerprint: string;
  readonly permission: TailnetSharePermission;
  readonly expiresAt: number;
}

export interface TailnetOwnerSharingSnapshot {
  readonly ownerIdentityError?: TailnetOwnerIdentityErrorCode;
  readonly invitations: readonly { readonly id: string; readonly expiresAt: number }[];
  readonly pairings: readonly TailnetSharingPairingSummary[];
  readonly shares: readonly TailnetOwnerShareSummary[];
}

export interface CreateTailnetPairingShareStoreOptions {
  readonly getOwnerActorId?: () => TailnetShareActorId | null;
  readonly namespace?: FeatureNamespaceHandle;
  readonly fileName?: string;
  readonly now?: () => number;
  readonly randomUuid?: () => string;
  readonly randomBytes?: (size: number) => Buffer;
  readonly defaultInvitationTtlMs?: number;
  readonly defaultShareTtlMs?: number;
}

interface StoredInvitation {
  readonly id: string;
  readonly codeDigest: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly state: "open" | "claimed";
  readonly pairingId: string | null;
}

interface StoredPairing extends TailnetPairingDisplayMetadata {
  readonly id: string;
  readonly actorId: TailnetShareActorId;
  readonly invitationId: string;
  readonly createdAt: number;
  readonly state: "pending" | "active" | "revoked" | "expired";
  readonly epoch: number;
  readonly expiresAt: number | null;
  readonly activatedAt: number | null;
  readonly terminalAt: number | null;
}

interface StoredShare {
  readonly id: string;
  readonly pairingId: string;
  readonly actorId: TailnetShareActorId;
  readonly pairingEpoch: number;
  readonly conversationDigest: string;
  readonly scope: string;
  readonly permission: TailnetSharePermission;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly state: "active" | "revoked" | "expired";
  readonly epoch: number;
  readonly terminalAt: number | null;
}

interface StoreState {
  readonly version: typeof STORE_VERSION;
  readonly invitations: readonly StoredInvitation[];
  readonly pairings: readonly StoredPairing[];
  readonly shares: readonly StoredShare[];
}

type ChangeListener = () => void;

function initialState(): StoreState {
  return { version: STORE_VERSION, invitations: [], pairings: [], shares: [] };
}

function uuid(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

// Whether a value is an actor id this store would accept. Exported because the own-device admission record persists one of these ids and has to validate
// the bytes it reads back. A second pattern kept beside that record would be a second opinion on what an actor id is.
export function isTailnetShareActorId(value: unknown): value is TailnetShareActorId {
  return typeof value === "string" && ACTOR_ID.test(value);
}

function digest(value: unknown): value is string {
  return typeof value === "string" && SHA256_HEX.test(value);
}

function validInvitation(value: unknown): value is StoredInvitation {
  return isRecord(value)
    && hasExactKeys(value, ["id", "codeDigest", "createdAt", "expiresAt", "state", "pairingId"])
    && uuid(value.id)
    && digest(value.codeDigest)
    && isNonNegativeSafeInteger(value.createdAt)
    && isNonNegativeSafeInteger(value.expiresAt)
    && value.expiresAt > value.createdAt
    && (value.state === "open" || value.state === "claimed")
    && ((value.state === "open" && value.pairingId === null)
      || (value.state === "claimed" && uuid(value.pairingId)));
}

const LEGACY_PAIRING_KEYS = [
  "id", "actorId", "invitationId", "createdAt", "state", "epoch",
  "expiresAt", "activatedAt", "terminalAt",
] as const;

const UNKNOWN_PAIRING_METADATA = Object.freeze({ label: null, lastSeenAt: null, claimedAt: null });

function migrateStore(value: unknown): unknown {
  if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.pairings)) return value;
  if (value.pairings.length > MAX_PAIRINGS || !value.pairings.every(pairing => isRecord(pairing) && hasExactKeys(pairing, LEGACY_PAIRING_KEYS))) throw fail();
  return {
    ...value,
    version: STORE_VERSION,
    pairings: value.pairings.map(pairing => ({ ...pairing, ...UNKNOWN_PAIRING_METADATA })),
  };
}

function validPairing(value: unknown): value is StoredPairing {
  if (
    !isRecord(value)
    || !hasExactKeys(value, [...LEGACY_PAIRING_KEYS, "label", "lastSeenAt", "claimedAt"])
    || !isTailnetPairingDisplayMetadata(value)
    || !uuid(value.id)
    || !isTailnetShareActorId(value.actorId)
    || !uuid(value.invitationId)
    || !isNonNegativeSafeInteger(value.createdAt)
    || !isPositiveSafeInteger(value.epoch)
    || !["pending", "active", "revoked", "expired"].includes(String(value.state))
    || !(value.expiresAt === null || isNonNegativeSafeInteger(value.expiresAt))
    || !(value.activatedAt === null || isNonNegativeSafeInteger(value.activatedAt))
    || !(value.terminalAt === null || isNonNegativeSafeInteger(value.terminalAt))
  ) {
    return false;
  }
  if (value.state === "pending") {
    return isNonNegativeSafeInteger(value.expiresAt)
      && value.expiresAt > value.createdAt
      && value.activatedAt === null
      && value.terminalAt === null;
  }
  if (value.state === "active") {
    return value.expiresAt === null
      && isNonNegativeSafeInteger(value.activatedAt)
      && value.activatedAt >= value.createdAt
      && value.terminalAt === null;
  }
  return value.expiresAt === null
    && value.label === null && value.lastSeenAt === null && value.claimedAt === null
    && value.activatedAt === null
    && isNonNegativeSafeInteger(value.terminalAt)
    && value.terminalAt >= value.createdAt;
}

function validShare(value: unknown): value is StoredShare {
  if (
    !isRecord(value)
    || !hasExactKeys(value, [
      "id", "pairingId", "actorId", "pairingEpoch", "conversationDigest",
      "scope", "permission", "createdAt", "expiresAt", "state", "epoch", "terminalAt",
    ])
    || !uuid(value.id)
    || !uuid(value.pairingId)
    || !isTailnetShareActorId(value.actorId)
    || !isPositiveSafeInteger(value.pairingEpoch)
    || !digest(value.conversationDigest)
    || !uuid(value.scope)
    || (value.permission !== "observe" && value.permission !== "control")
    || !isNonNegativeSafeInteger(value.createdAt)
    || !isNonNegativeSafeInteger(value.expiresAt)
    || value.expiresAt <= value.createdAt
    || !["active", "revoked", "expired"].includes(String(value.state))
    || !isPositiveSafeInteger(value.epoch)
    || !(value.terminalAt === null || isNonNegativeSafeInteger(value.terminalAt))
  ) {
    return false;
  }
  return value.state === "active"
    ? value.terminalAt === null
    : isNonNegativeSafeInteger(value.terminalAt) && value.terminalAt >= value.createdAt;
}

function validState(value: unknown): value is StoreState {
  if (
    !isRecord(value)
    || !hasExactKeys(value, ["version", "invitations", "pairings", "shares"])
    || value.version !== STORE_VERSION
    || !Array.isArray(value.invitations)
    || !Array.isArray(value.pairings)
    || !Array.isArray(value.shares)
    || value.invitations.length > MAX_INVITATIONS
    || value.pairings.length > MAX_PAIRINGS
    || value.shares.length > MAX_SHARES
    || !value.invitations.every(validInvitation)
    || !value.pairings.every(validPairing)
    || !value.shares.every(validShare)
  ) {
    return false;
  }
  const invitationIds = new Set<string>();
  const pairings = new Map<string, StoredPairing>();
  const shareIds = new Set<string>();
  for (const invitation of value.invitations) {
    if (invitationIds.has(invitation.id)) return false;
    invitationIds.add(invitation.id);
  }
  for (const pairing of value.pairings) {
    if (pairings.has(pairing.id) || !invitationIds.has(pairing.invitationId)) return false;
    pairings.set(pairing.id, pairing);
  }
  for (const share of value.shares) {
    const pairing = pairings.get(share.pairingId);
    if (shareIds.has(share.id) || !pairing) return false;
    if (
      share.state === "active"
      && (
        pairing.state !== "active"
        || pairing.actorId !== share.actorId
        || pairing.epoch !== share.pairingEpoch
      )
    ) {
      return false;
    }
    shareIds.add(share.id);
  }
  return true;
}

function fail(): Error {
  return new Error("tailnet-pairing-share-store-invalid");
}

function capacity(): Error {
  return new Error("tailnet-pairing-share-store-capacity-reached");
}

function inviteDigest(code: string): string {
  return sha256Hex("tailnet-pairing-invite-v1\0" + code);
}

function conversationDigest(value: string): string {
  return sha256Hex("tailnet-share-conversation-v1\0" + value);
}

function permits(granted: TailnetSharePermission, required: TailnetSharePermission): boolean {
  return granted === "control" || required === "observe";
}

function validDuration(value: number, maximum: number): boolean {
  return Number.isSafeInteger(value) && value > 0 && value <= maximum;
}

function addDuration(now: number, duration: number): number {
  if (now > Number.MAX_SAFE_INTEGER - duration) throw fail();
  return now + duration;
}

function nextEpoch(value: number): number {
  if (!isPositiveSafeInteger(value) || value === Number.MAX_SAFE_INTEGER) throw fail();
  return value + 1;
}

function conversationId(value: unknown): value is string {
  return typeof value === "string"
    && value.length > 0
    && value.length <= 512
    && value.trim().length > 0
    && !/[\u0000-\u001f\u007f]/.test(value);
}

function invitationCode(value: unknown): value is string {
  return typeof value === "string" && /^ave-pair-v1\.[A-Za-z0-9_-]{43}$/.test(value);
}

function binding(pairing: StoredPairing, share: StoredShare): TailnetPairingShareBinding {
  return Object.freeze({
    pairingId: pairing.id,
    pairingEpoch: pairing.epoch,
    shareId: share.id,
    shareEpoch: share.epoch,
    scope: share.scope,
  });
}

function validBinding(value: unknown): value is TailnetPairingShareBinding {
  return isRecord(value)
    && hasExactKeys(value, ["pairingId", "pairingEpoch", "shareId", "shareEpoch", "scope"])
    && uuid(value.pairingId)
    && isPositiveSafeInteger(value.pairingEpoch)
    && uuid(value.shareId)
    && isPositiveSafeInteger(value.shareEpoch)
    && uuid(value.scope);
}

function sameBinding(left: TailnetPairingShareBinding, right: TailnetPairingShareBinding): boolean {
  return left.pairingId === right.pairingId
    && left.pairingEpoch === right.pairingEpoch
    && left.shareId === right.shareId
    && left.shareEpoch === right.shareEpoch
    && left.scope === right.scope;
}

function fingerprint(value: TailnetShareActorId): string {
  return value.slice("tailnet:".length, "tailnet:".length + 12);
}

function terminalSince(value: { readonly state: string; readonly terminalAt: number | null }, now: number): boolean {
  return value.state !== "active" && value.state !== "pending"
    && value.terminalAt !== null
    && now - value.terminalAt > TERMINAL_RETENTION_MS;
}

function prune(state: StoreState, now: number): { readonly state: StoreState; readonly changed: boolean } {
  let changed = false;
  const pairings = state.pairings.map((entry): StoredPairing => {
    if (entry.state !== "pending" || entry.expiresAt === null || entry.expiresAt > now) return entry;
    changed = true;
    return {
      ...entry,
      ...UNKNOWN_PAIRING_METADATA,
      state: "expired",
      epoch: nextEpoch(entry.epoch),
      expiresAt: null,
      terminalAt: now,
    };
  });
  const pairsById = new Map(pairings.map((entry) => [entry.id, entry] as const));
  const shares = state.shares.map((entry): StoredShare => {
    const pairing = pairsById.get(entry.pairingId);
    if (
      entry.state !== "active"
      || (entry.expiresAt > now
        && pairing?.state === "active"
        && pairing.epoch === entry.pairingEpoch)
    ) {
      return entry;
    }
    changed = true;
    return {
      ...entry,
      state: "expired",
      epoch: nextEpoch(entry.epoch),
      terminalAt: now,
    };
  });
  const retainedShares = shares.filter((entry) => {
    const keep = !terminalSince(entry, now);
    changed ||= !keep;
    return keep;
  });
  const sharePairingIds = new Set(retainedShares.map((entry) => entry.pairingId));
  const retainedPairings = pairings.filter((entry) => {
    const keep = !terminalSince(entry, now) || sharePairingIds.has(entry.id);
    changed ||= !keep;
    return keep;
  });
  const pairingInvitationIds = new Set(retainedPairings.map((entry) => entry.invitationId));
  const invitations = state.invitations.filter((entry) => {
    const keep = entry.state === "open"
      ? entry.expiresAt > now
      : pairingInvitationIds.has(entry.id);
    changed ||= !keep;
    return keep;
  });
  return {
    state: {
      version: STORE_VERSION,
      invitations,
      pairings: retainedPairings,
      shares: retainedShares,
    },
    changed,
  };
}

class AsyncMutex {
  private tail: Promise<void> = Promise.resolve();

  async run<T>(work: () => Promise<T>): Promise<T> {
    const previous = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await work();
    } finally {
      release();
    }
  }
}

function revokePairingIds(state: StoreState, ids: ReadonlySet<string>, now: number): StoreState {
  return {
    ...state,
    pairings: state.pairings.map(pairing => ids.has(pairing.id) && (pairing.state === "active" || pairing.state === "pending")
      ? { ...pairing, ...UNKNOWN_PAIRING_METADATA, state: "revoked", epoch: nextEpoch(pairing.epoch), expiresAt: null, activatedAt: null, terminalAt: now } : pairing),
    shares: state.shares.map(share => ids.has(share.pairingId) && share.state === "active"
      ? { ...share, state: "revoked", epoch: nextEpoch(share.epoch), terminalAt: now } : share),
  };
}

// Call open() before use. Corrupt state fails closed rather than becoming an empty permission database.
export class TailnetPairingShareStore {
  private readonly namespace: FeatureNamespaceHandle;
  private readonly fileName: string;
  private readonly activityFileName: string;
  private activity: ReadonlyMap<string, number> = new Map();
  private activityReadStarted = false;
  private readonly activityWrites = new Set<"update" | "cleanup">();
  private readonly now: () => number;
  private readonly randomUuid: () => string;
  private readonly randomBytes: (size: number) => Buffer;
  private readonly invitationTtlMs: number;
  private readonly shareTtlMs: number;
  private readonly mutex = new AsyncMutex();
  private readonly ownerGuards = new AsyncLocalStorage<() => void>();
  private readonly displayListeners = new Set<ChangeListener>();
  private readonly listeners = new Set<ChangeListener>();
  private state: StoreState | undefined;
  private readonly getOwnerActorId: () => TailnetShareActorId | null;
  private readonly invalidatedPairings = new Set<string>();
  private ownerReconciliationQueued = false;

  constructor(options: CreateTailnetPairingShareStoreOptions = {}) {
    this.getOwnerActorId = options.getOwnerActorId ?? (() => null);
    this.namespace = options.namespace ?? openFeatureNamespace(TAILNET_SHARING_FEATURE, undefined, { role: "authority" });
    this.fileName = options.fileName ?? DEFAULT_FILE_NAME;
    this.activityFileName = `${this.fileName}.activity.json`;
    this.now = options.now ?? Date.now;
    this.randomUuid = options.randomUuid ?? nodeRandomUuid;
    this.randomBytes = options.randomBytes ?? nodeRandomBytes;
    this.invitationTtlMs = options.defaultInvitationTtlMs ?? DEFAULT_INVITE_TTL_MS;
    this.shareTtlMs = options.defaultShareTtlMs ?? DEFAULT_SHARE_TTL_MS;
    if (
      !/^[a-z0-9][a-z0-9._-]{0,127}\.json$/i.test(this.fileName)
      || !validDuration(this.invitationTtlMs, MAX_INVITE_TTL_MS)
      || !validDuration(this.shareTtlMs, MAX_SHARE_TTL_MS)
    ) {
      throw fail();
    }
  }

  async open(): Promise<void> {
    await this.mutex.run(async () => {
      if (this.state !== undefined) return;
      let raw: string;
      try {
        raw = await readFile(join(this.namespace.dir, this.fileName), "utf8");
      } catch (error) {
        if (isMissingPathError(error)) {
          this.state = initialState();
          return;
        }
        throw fail();
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw) as unknown;
      } catch {
        throw fail();
      }
      // Display metadata is normalized in memory and saved with the next authority write.
      const migrated = migrateStore(parsed);
      const normalized = isRecord(migrated) && Array.isArray(migrated.pairings) && migrated.pairings.length <= MAX_PAIRINGS
        ? { ...migrated, pairings: migrated.pairings.map(normalizeTailnetPairingDisplayTimes) }
        : migrated;
      if (!validState(normalized)) throw fail();
      const pruned = { ...prune(normalized, this.checkedNow()) };
      const owner = this.ownerActorId();
      const invalid = owner === null ? [] : pruned.state.pairings.filter(pairing => (pairing.state === "pending" || pairing.state === "active") && pairing.actorId !== owner);
      if (invalid.length > 0) {
        const invalidIds = new Set(invalid.map(pairing => pairing.id));
        const now = this.checkedNow();
        pruned.state = revokePairingIds(pruned.state, invalidIds, now);
        pruned.changed = true;
      }
      this.state = pruned.state;
      if (pruned.changed) await this.persist(pruned.state);
    });
    if (!this.activityReadStarted) {
      this.activityReadStarted = true;
      void this.loadActivity();
    }
  }

  withOwnerIdentityGuard<T>(guard: () => void, operation: () => Promise<T>): Promise<T> {
    return this.ownerGuards.run(guard, operation);
  }

  notifyOwnerIdentityChanged(): void {
    this.ownerActorId();
    this.emitChange();
  }

  subscribe(listener: ChangeListener, options?: { includeDisplay?: boolean }): () => void {
    this.listeners.add(listener);
    if (options?.includeDisplay) this.displayListeners.add(listener);
    return () => {
      this.listeners.delete(listener);
      this.displayListeners.delete(listener);
    };
  }

  async createInvitation(ttlMs = this.invitationTtlMs): Promise<TailnetPairingInvitation> {
    if (!validDuration(ttlMs, MAX_INVITE_TTL_MS)) throw fail();
    return await this.mutate((state, now) => {
      if (this.ownerActorId() === null) throw new TailnetOwnerIdentityError("tailnet-owner-identity-unavailable");
      if (state.invitations.filter((entry) => entry.state === "open").length >= MAX_INVITATIONS) {
        throw capacity();
      }
      const id = this.nextUuid();
      const code = "ave-pair-v1." + this.randomBytes(32).toString("base64url");
      if (!invitationCode(code)) throw fail();
      const invitation: StoredInvitation = {
        id,
        codeDigest: inviteDigest(code),
        createdAt: now,
        expiresAt: addDuration(now, ttlMs),
        state: "open",
        pairingId: null,
      };
      return {
        state: { ...state, invitations: [...state.invitations, invitation] },
        value: Object.freeze({ id, code, expiresAt: invitation.expiresAt }),
        changed: true,
      };
    });
  }

  async claimInvitation(
    code: string,
    claimedActorId: TailnetShareActorId,
    deviceLabel?: string,
  ): Promise<TailnetPairingClaim | null> {
    if (!invitationCode(code) || !isTailnetShareActorId(claimedActorId)) return null;
    return await this.mutate((state, now) => {
      this.assertOwnerActor(claimedActorId);
      const codeDigest = inviteDigest(code);
      const invitationIndex = state.invitations.findIndex((entry) => (
        entry.state === "open"
        && entry.expiresAt > now
        && timingSafeEqualHexDigest(entry.codeDigest, codeDigest)
      ));
      if (invitationIndex < 0) return { state, value: null, changed: false };
      if (state.pairings.some((entry) => (
        entry.actorId === claimedActorId
        && (entry.state === "pending" || entry.state === "active")
      ))) {
        return { state, value: null, changed: false };
      }
      if (state.pairings.length >= MAX_PAIRINGS) throw capacity();
      const pairingId = this.nextUuid();
      const expiresAt = addDuration(now, DEFAULT_PENDING_TTL_MS);
      const invitations = [...state.invitations];
      invitations[invitationIndex] = {
        ...invitations[invitationIndex]!,
        state: "claimed",
        pairingId,
      };
      const pairing: StoredPairing = {
        id: pairingId,
        actorId: claimedActorId,
        invitationId: invitations[invitationIndex]!.id,
        createdAt: now,
        state: "pending",
        label: sanitizeTailnetDeviceLabel(deviceLabel),
        claimedAt: now,
        lastSeenAt: now,
        epoch: 1,
        expiresAt,
        activatedAt: null,
        terminalAt: null,
      };
      return {
        state: { ...state, invitations, pairings: [...state.pairings, pairing] },
        value: Object.freeze({ pairingId, expiresAt }),
        changed: true,
      };
    });
  }

  // Reuse existing pending or active pairing on reload so waiting pages cannot spend invitation budget repeatedly.
  currentPairing(resolvedActorId: TailnetShareActorId): TailnetSharingPairingSummary | null {
    if (!isTailnetShareActorId(resolvedActorId)) return null;
    const state = this.requireState();
    const now = this.checkedNow();
    const pairing = state.pairings.find((entry): entry is StoredPairing & { state: "pending" | "active" } => (
      entry.actorId === resolvedActorId
      && (
        entry.state === "active"
        || (entry.state === "pending" && entry.expiresAt !== null && entry.expiresAt > now)
      )
    ));
    return pairing === undefined
      ? null
      : Object.freeze({
          id: pairing.id,
          actorFingerprint: fingerprint(pairing.actorId),
          state: pairing.state,
          expiresAt: pairing.expiresAt,
          label: pairing.label,
          claimedAt: pairing.claimedAt,
          lastSeenAt: this.displayLastSeenAt(pairing),
        });
  }

  enqueueAuthenticatedAccess(actorId: TailnetShareActorId, pairingId: string, assertIdentity: () => void): void {
    try {
      assertIdentity();
      if (this.getOwnerActorId() !== actorId) return;
      const now = this.checkedNow();
      const pairing = this.state?.pairings.find(entry => entry.id === pairingId && entry.actorId === actorId
        && this.canDisplayActivity(entry, now));
      if (!pairing) return;
      const lastSeenAt = this.displayLastSeenAt(pairing);
      if (lastSeenAt !== null && now - lastSeenAt < LAST_SEEN_WRITE_INTERVAL_MS) return;
      if (!isTailnetPairingDisplayMetadata({ ...UNKNOWN_PAIRING_METADATA, lastSeenAt: now })) return;
      this.activity = new Map(this.activity).set(pairingId, now);
      this.flushActivity("update");
      queueMicrotask(() => this.notifyListeners(this.displayListeners));
    } catch (error) {
      if (!(error instanceof TailnetOwnerIdentityError)) log.warn("tailnet-last-seen-enqueue-failed");
    }
  }

  private canDisplayActivity(pairing: StoredPairing, now: number): boolean {
    return !this.invalidatedPairings.has(pairing.id) && (pairing.state === "active"
      || (pairing.state === "pending" && pairing.expiresAt !== null && pairing.expiresAt > now));
  }

  private displayLastSeenAt(pairing: StoredPairing): number | null {
    const lastSeenAt = this.activity.get(pairing.id);
    return lastSeenAt === undefined ? pairing.lastSeenAt : Math.max(pairing.lastSeenAt ?? 0, lastSeenAt);
  }

  private liveActivity(entries: Iterable<readonly [string, unknown]>): ReadonlyMap<string, number> {
    const now = this.checkedNow();
    const live = new Map(this.state?.pairings
      .filter(pairing => this.canDisplayActivity(pairing, now))
      .map(pairing => [pairing.id, pairing.createdAt]));
    const activity = new Map<string, number>();
    for (const [id, lastSeenAt] of entries) {
      const createdAt = live.get(id);
      if (createdAt !== undefined && isNonNegativeSafeInteger(lastSeenAt)
        && lastSeenAt >= createdAt && lastSeenAt <= now) activity.set(id, lastSeenAt);
    }
    return activity;
  }

  private async loadActivity(): Promise<void> {
    try {
      const saved = await this.namespace.readJson<unknown>(this.activityFileName, null);
      if (saved === null) return;
      const entries = isRecord(saved) ? Object.entries(saved) : [];
      const live = this.liveActivity(entries);
      if (live.size > 0) {
        this.activity = new Map([...live, ...this.activity]);
        this.notifyListeners(this.displayListeners);
      }
      if (!isRecord(saved) || live.size !== entries.length) this.flushActivity("cleanup");
    } catch {
      log.warn("tailnet-last-seen-read-failed");
    }
  }

  // Cleanup can overtake a stalled update. Each lane has one write in flight
  // and uses the latest snapshot when it needs to repair an older write.
  private flushActivity(kind: "update" | "cleanup"): void {
    if (this.activityWrites.has(kind)) return;
    this.activityWrites.add(kind);
    const activity = this.activity;
    void Promise.resolve()
      .then(() => this.namespace.writeJson(this.activityFileName, Object.fromEntries(this.liveActivity(activity))))
      .catch(() => { log.warn("tailnet-last-seen-write-failed"); })
      .finally(() => {
        this.activityWrites.delete(kind);
        if (this.activity !== activity) this.flushActivity(kind);
      });
  }
  async activatePairing(pairingId: string): Promise<boolean> {
    if (!uuid(pairingId)) return false;
    return await this.mutate((state, now) => {
      const index = state.pairings.findIndex((entry) => entry.id === pairingId);
      const pairing = state.pairings[index];
      if (
        !pairing
        || pairing.state !== "pending"
        || pairing.expiresAt === null
        || pairing.expiresAt <= now
      ) {
        return { state, value: false, changed: false };
      }
      this.assertOwnerActor(pairing.actorId);
      if (this.invalidatedPairings.has(pairing.id)) throw new TailnetOwnerIdentityError("tailnet-owner-identity-mismatch");
      const pairings = [...state.pairings];
      pairings[index] = {
        ...pairing,
        state: "active",
        expiresAt: null,
        activatedAt: now,
      };
      return { state: { ...state, pairings }, value: true, changed: true };
    });
  }

  async createShare(input: Readonly<{
    pairingId: string;
    conversationId: string;
    permission?: TailnetSharePermission;
    ttlMs?: number;
  }>): Promise<TailnetPairingShareAuthority | null> {
    const permission = input.permission ?? "observe";
    const ttlMs = input.ttlMs ?? this.shareTtlMs;
    if (
      !uuid(input.pairingId)
      || !conversationId(input.conversationId)
      || (permission !== "observe" && permission !== "control")
      || !validDuration(ttlMs, MAX_SHARE_TTL_MS)
    ) {
      return null;
    }
    return await this.mutate((state, now) => {
      const pairing = state.pairings.find((entry) => (
        entry.id === input.pairingId && entry.state === "active" && !this.invalidatedPairings.has(entry.id)
      ));
      if (!pairing) return { state, value: null, changed: false };
      this.assertOwnerActor(pairing.actorId);
      const targetDigest = conversationDigest(input.conversationId);
      const shares = state.shares.map((entry): StoredShare => (
        entry.state === "active"
        && entry.pairingId === pairing.id
        && entry.conversationDigest === targetDigest
          ? {
              ...entry,
              state: "revoked",
              epoch: nextEpoch(entry.epoch),
              terminalAt: now,
            }
          : entry
      ));
      if (shares.length >= MAX_SHARES) throw capacity();
      const share: StoredShare = {
        id: this.nextUuid(),
        pairingId: pairing.id,
        actorId: pairing.actorId,
        pairingEpoch: pairing.epoch,
        conversationDigest: targetDigest,
        scope: this.nextUuid(),
        permission,
        createdAt: now,
        expiresAt: addDuration(now, ttlMs),
        state: "active",
        epoch: 1,
        terminalAt: null,
      };
      return {
        state: { ...state, shares: [...shares, share] },
        value: Object.freeze({
          actorId: pairing.actorId,
          pairing: binding(pairing, share),
          expiresAt: share.expiresAt,
          permission,
        }),
        changed: true,
      };
    });
  }

  async revokeShare(shareId: string): Promise<boolean> {
    if (!uuid(shareId)) return false;
    return await this.mutate((state, now) => {
      const index = state.shares.findIndex((entry) => entry.id === shareId);
      const share = state.shares[index];
      if (!share || share.state !== "active") return { state, value: false, changed: false };
      const shares = [...state.shares];
      shares[index] = {
        ...share,
        state: "revoked",
        epoch: nextEpoch(share.epoch),
        terminalAt: now,
      };
      return { state: { ...state, shares }, value: true, changed: true };
    });
  }

  async revokePairing(pairingId: string): Promise<boolean> {
    if (!uuid(pairingId)) return false;
    return await this.mutate((state, now) => {
      const index = state.pairings.findIndex((entry) => entry.id === pairingId);
      const pairing = state.pairings[index];
      if (!pairing || (pairing.state !== "pending" && pairing.state !== "active")) {
        return { state, value: false, changed: false };
      }
      const pairings = [...state.pairings];
      pairings[index] = {
        ...pairing,
        ...UNKNOWN_PAIRING_METADATA,
        state: "revoked",
        epoch: nextEpoch(pairing.epoch),
        expiresAt: null,
        activatedAt: null,
        terminalAt: now,
      };
      const shares = state.shares.map((share): StoredShare => (
        share.pairingId === pairing.id && share.state === "active"
          ? {
              ...share,
              state: "revoked",
              epoch: nextEpoch(share.epoch),
              terminalAt: now,
            }
          : share
      ));
      return { state: { ...state, pairings, shares }, value: true, changed: true };
    });
  }

  resolveActiveShare(
    resolvedActorId: TailnetShareActorId,
    currentConversationId: string,
    required: TailnetSharePermission,
  ): TailnetPairingShareAuthority | null {
    if (!isTailnetShareActorId(resolvedActorId) || !conversationId(currentConversationId) || resolvedActorId !== this.ownerActorId()) return null;
    const state = this.requireState();
    const now = this.checkedNow();
    const pairing = state.pairings.find((entry) => (
      entry.actorId === resolvedActorId && entry.state === "active" && !this.invalidatedPairings.has(entry.id)
    ));
    if (!pairing) return null;
    const targetDigest = conversationDigest(currentConversationId);
    const share = state.shares.find((entry) => (
      entry.state === "active"
      && entry.pairingId === pairing.id
      && entry.pairingEpoch === pairing.epoch
      && entry.actorId === resolvedActorId
      && entry.conversationDigest === targetDigest
      && entry.expiresAt > now
      && permits(entry.permission, required)
    ));
    return share
      ? Object.freeze({
          actorId: resolvedActorId,
          pairing: binding(pairing, share),
          permission: share.permission,
          expiresAt: share.expiresAt,
        })
      : null;
  }

  isAuthorityCurrent(
    authority: TailnetPairingShareAuthority,
    currentConversationId: string,
    required: TailnetSharePermission = "control",
  ): boolean {
    if (!authority || !isTailnetShareActorId(authority.actorId) || !validBinding(authority.pairing)) return false;
    const latest = this.resolveActiveShare(authority.actorId, currentConversationId, required);
    return latest !== null
      && permits(latest.permission, required)
      && sameBinding(latest.pairing, authority.pairing);
  }

  ownerSnapshot(currentConversationId: string | null = null): TailnetOwnerSharingSnapshot {
    const stored = this.requireState();
    const currentDigest = currentConversationId === null ? null : conversationDigest(currentConversationId);
    const owner = this.ownerActorId();
    const ownerIdentityError: TailnetOwnerIdentityErrorCode | undefined = owner === null ? "tailnet-owner-identity-unavailable" : stored.pairings.some(pairing => (pairing.state === "active" || pairing.state === "pending" && pairing.expiresAt !== null && pairing.expiresAt > this.checkedNow()) && pairing.actorId !== owner) ? "tailnet-owner-identity-mismatch" : undefined;
    const state = { ...stored, pairings: stored.pairings.filter(pairing => pairing.actorId === owner && !this.invalidatedPairings.has(pairing.id)), shares: stored.shares.filter(share => share.actorId === owner && !this.invalidatedPairings.has(share.pairingId)) };
    const now = this.checkedNow();
    return Object.freeze({
      ...(ownerIdentityError === undefined ? {} : { ownerIdentityError }),
      invitations: state.invitations
        .filter((entry) => entry.state === "open" && entry.expiresAt > now)
        .map((entry) => Object.freeze({ id: entry.id, expiresAt: entry.expiresAt })),
      pairings: state.pairings
        .filter((entry): entry is StoredPairing & { state: "pending" | "active" } => (
          entry.state === "active"
          || (entry.state === "pending" && entry.expiresAt !== null && entry.expiresAt > now)
        ))
        .map((entry) => Object.freeze({
          id: entry.id,
          actorFingerprint: fingerprint(entry.actorId),
          state: entry.state,
          expiresAt: entry.expiresAt,
          label: entry.label,
          claimedAt: entry.claimedAt,
          lastSeenAt: this.displayLastSeenAt(entry),
        })),
      shares: state.shares
        .filter((entry) => entry.state === "active" && entry.expiresAt > now)
        .map((entry) => Object.freeze({
          id: entry.id,
          pairingId: entry.pairingId,
          isCurrentConversation: entry.conversationDigest === currentDigest,
          actorFingerprint: fingerprint(entry.actorId),
          permission: entry.permission,
          expiresAt: entry.expiresAt,
        })),
    });
  }

  private async mutate<T>(
    operation: (state: StoreState, now: number) => {
      readonly state: StoreState;
      readonly value: T;
      readonly changed: boolean;
    },
  ): Promise<T> {
    const guard = this.ownerGuards.getStore();
    return await this.mutex.run(async () => {
      guard?.();
      const pruned = prune(this.requireState(), this.checkedNow());
      const outcome = operation(pruned.state, this.checkedNow());
      if (pruned.changed || outcome.changed) {
        if (!validState(outcome.state)) throw fail();
        guard?.();
        await this.persist(outcome.state);
        try { guard?.(); } catch (error) {
          try { await this.persist(pruned.state); } catch { this.state = undefined; log.error("tailnet-owner-mutation-rollback-failed"); throw fail(); }
          throw error;
        }
        this.state = outcome.state;
        this.emitChange();
      }
      return outcome.value;
    });
  }

  private ownerActorId(): TailnetShareActorId | null {
    let owner: TailnetShareActorId | null = null;
    try { const value = this.getOwnerActorId(); owner = isTailnetShareActorId(value) ? value : null; } catch { /* Unreadable host identity suspends existing access. */ }
    const invalid = owner === null ? [] : this.state?.pairings.filter(pairing => (pairing.state === "pending" || pairing.state === "active") && pairing.actorId !== owner) ?? [];
    for (const pairing of invalid) this.invalidatedPairings.add(pairing.id);
    if (invalid.length > 0 && !this.ownerReconciliationQueued) {
      this.ownerReconciliationQueued = true;
      void this.mutex.run(async () => {
        try {
          const state = this.requireState();
          const now = this.checkedNow();
          const next = revokePairingIds(state, this.invalidatedPairings, now);
          await this.persist(next);
          this.state = next;
          this.emitChange();
        } finally { this.ownerReconciliationQueued = false; }
      }).catch(() => { log.error("tailnet-owner-identity-revocation-persist-failed"); });
    }
    return owner;
  }

  private assertOwnerActor(actor: TailnetShareActorId): void {
    const owner = this.ownerActorId();
    if (owner === null) throw new TailnetOwnerIdentityError("tailnet-owner-identity-unavailable");
    if (actor !== owner) throw new TailnetOwnerIdentityError("tailnet-owner-identity-mismatch");
  }

  private requireState(): StoreState {
    if (this.state === undefined) throw new Error("tailnet-pairing-share-store-not-open");
    return this.state;
  }

  private checkedNow(): number {
    const value = this.now();
    if (!isNonNegativeSafeInteger(value)) throw fail();
    return value;
  }

  private nextUuid(): string {
    const value = this.randomUuid();
    if (!uuid(value)) throw fail();
    return value;
  }

  private async persist(value: StoreState): Promise<void> {
    if (!validState(value)) throw fail();
    try {
      await this.namespace.writeJson(this.fileName, value);
    } catch {
      throw fail();
    }
  }

  private emitChange(): void {
    queueMicrotask(() => {
      try {
        const live = this.liveActivity(this.activity);
        if (live.size === this.activity.size) return;
        this.activity = live;
        this.flushActivity("cleanup");
      } catch {
        log.warn("tailnet-last-seen-cleanup-failed");
      }
    });
    this.notifyListeners(this.listeners);
  }

  private notifyListeners(listeners: ReadonlySet<ChangeListener>): void {
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {
        // Subscribers cannot interrupt store updates.
      }
    }
  }
}

export function createTailnetPairingShareStore(
  options: CreateTailnetPairingShareStoreOptions = {},
): TailnetPairingShareStore {
  return new TailnetPairingShareStore(options);
}
