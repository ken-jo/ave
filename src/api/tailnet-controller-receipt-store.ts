import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { isMissingPathError } from "../lib/atomic-file.js";
import { withInProcessFileQueue } from "../lib/with-file-lock.js";
import { replaceAveHomeAuthorityFileIfAsync } from "../shared/ave-home-authority.js";
import { aveHome } from "../shared/ave-home.js";
import { UUID_PATTERN } from "../shared/uuid.js";
import { hasExactKeys, isRecord } from "../shared/is-record.js";
import { SHA256_HEX } from "../lib/hex-digest-equal.js";
import { isNonNegativeSafeInteger } from "../shared/safe-integer.js";

const STORE_VERSION = 1;
const DEFAULT_FILE_NAME = "command-receipts.json";
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1_000;
const DEFAULT_MAX_RECEIPTS = 4_096;

type ReceiptState = "reserved" | "terminal";

interface ReceiptRecord {
  keyDigest: string;
  intentDigest: string;
  conversationDigest: string;
  acceptedAt: number;
  expiresAt: number;
  state: ReceiptState;
  ownerId?: string;
}

interface ReceiptStateFile {
  version: typeof STORE_VERSION;
  receipts: ReceiptRecord[];
}

export interface TailnetControllerReceiptReservation {
  /** SHA-256 of the caller-scoped idempotency key; never the raw command ID. */
  keyDigest: string;
  /** SHA-256 of the canonical command intent; never the raw command input. */
  intentDigest: string;
  /** SHA-256 of the private conversation ID; never the raw conversation ID. */
  conversationDigest: string;
  ownerId: string;
}

export type TailnetControllerReceiptReserveResult =
  | { kind: "reserved" }
  | { kind: "duplicate" }
  | { kind: "outcome-unknown" }
  | { kind: "conflict" }
  | { kind: "capacity-exhausted" };

export interface CreateTailnetControllerReceiptStoreOptions {
  filePath?: string;
  now?: () => number;
  ttlMs?: number;
  /** Maximum retained receipts. Unresolved reservations are never expired. */
  maxReceipts?: number;
}

function initialState(): ReceiptStateFile {
  return { version: STORE_VERSION, receipts: [] };
}

function validRecord(value: unknown, ttlMs: number): value is ReceiptRecord {
  if (!isRecord(value) || (value.state !== "reserved" && value.state !== "terminal")) return false;
  const expectedKeys = value.state === "reserved"
    ? ["keyDigest", "intentDigest", "conversationDigest", "acceptedAt", "expiresAt", "state", "ownerId"]
    : ["keyDigest", "intentDigest", "conversationDigest", "acceptedAt", "expiresAt", "state"];
  if (!hasExactKeys(value, expectedKeys)) return false;
  if (![value.keyDigest, value.intentDigest, value.conversationDigest].every((entry) => typeof entry === "string" && SHA256_HEX.test(entry))) return false;
  if (!isNonNegativeSafeInteger(value.acceptedAt) || !isNonNegativeSafeInteger(value.expiresAt) || value.expiresAt <= value.acceptedAt || value.expiresAt - value.acceptedAt !== ttlMs) return false;
  return value.state !== "reserved" || (typeof value.ownerId === "string" && UUID_PATTERN.test(value.ownerId));
}

function validState(value: unknown, ttlMs: number, maxReceipts: number): value is ReceiptStateFile {
  if (!isRecord(value) || !hasExactKeys(value, ["version", "receipts"]) || value.version !== STORE_VERSION || !Array.isArray(value.receipts) || value.receipts.length > maxReceipts || !value.receipts.every((record) => validRecord(record, ttlMs))) return false;
  const keys = new Set<string>();
  for (const record of value.receipts) {
    if (keys.has(record.keyDigest)) return false;
    keys.add(record.keyDigest);
  }
  return true;
}

function invalidStoreError(): Error {
  return new Error("tailnet-controller-receipt-store-invalid");
}

function unavailableReceiptError(): Error {
  return new Error("tailnet-controller-receipt-store-reservation-invalid");
}

// Persist plaintext-free receipts before submission; unresolved reservations never expire or replay after a crash.
export class TailnetControllerReceiptStore {
  private readonly filePath: string;
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly maxReceipts: number;

  constructor(options: CreateTailnetControllerReceiptStoreOptions = {}) {
    this.filePath = resolve(options.filePath ?? join(aveHome(), "tailnet-controller", DEFAULT_FILE_NAME));
    this.now = options.now ?? Date.now;
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.maxReceipts = options.maxReceipts ?? DEFAULT_MAX_RECEIPTS;
    if (!Number.isSafeInteger(this.ttlMs) || this.ttlMs <= 0) throw new Error("tailnet-controller-receipt-store-ttl-invalid");
    if (!Number.isSafeInteger(this.maxReceipts) || this.maxReceipts < 1) throw new Error("tailnet-controller-receipt-store-capacity-invalid");
  }

  // Reserve before command submission; inputs are digests or local UUIDs, never request plaintext.
  reserve(
    { keyDigest, intentDigest, conversationDigest, ownerId }: Readonly<TailnetControllerReceiptReservation>,
    current?: () => boolean,
  ): Promise<TailnetControllerReceiptReserveResult> {
    return this.update<TailnetControllerReceiptReserveResult>((receipts) => {
      this.assertReservation({ keyDigest, intentDigest, conversationDigest, ownerId });
      const existing = receipts.find((record) => record.keyDigest === keyDigest);
      if (existing) {
        if (existing.intentDigest !== intentDigest || existing.conversationDigest !== conversationDigest) return { kind: "conflict" };
        if (existing.state === "terminal" || existing.ownerId === ownerId) return { kind: "duplicate" };
        return { kind: "outcome-unknown" };
      }
      if (receipts.length >= this.maxReceipts) return { kind: "capacity-exhausted" };
      receipts.push({ keyDigest, intentDigest, conversationDigest, ...this.nextReceiptWindow(), state: "reserved", ownerId });
      return { kind: "reserved" };
    }, current);
  }

  releaseReserved(input: Readonly<Pick<TailnetControllerReceiptReservation, "keyDigest" | "ownerId">>): Promise<void> {
    return this.finish(input, "release");
  }

  settle(input: Readonly<Pick<TailnetControllerReceiptReservation, "keyDigest" | "ownerId">>): Promise<void> {
    return this.finish(input, "settle");
  }

  private finish(
    { keyDigest, ownerId }: Readonly<Pick<TailnetControllerReceiptReservation, "keyDigest" | "ownerId">>,
    action: "release" | "settle",
  ): Promise<void> {
    return this.update((receipts) => {
      this.assertKeyAndOwner({ keyDigest, ownerId });
      const index = receipts.findIndex((record) => record.keyDigest === keyDigest);
      const record = receipts[index];
      if (!record || record.state !== "reserved" || record.ownerId !== ownerId) throw unavailableReceiptError();
      if (action === "release") {
        receipts.splice(index, 1);
        return;
      }
      receipts[index] = {
        keyDigest, intentDigest: record.intentDigest, conversationDigest: record.conversationDigest,
        ...this.nextReceiptWindow(), state: "terminal",
      };
    });
  }

  private assertReservation(input: Readonly<TailnetControllerReceiptReservation>): void {
    if (!SHA256_HEX.test(input.keyDigest) || !SHA256_HEX.test(input.intentDigest) || !SHA256_HEX.test(input.conversationDigest) || !UUID_PATTERN.test(input.ownerId)) throw invalidStoreError();
  }

  private assertKeyAndOwner(input: Readonly<Pick<TailnetControllerReceiptReservation, "keyDigest" | "ownerId">>): void {
    if (!SHA256_HEX.test(input.keyDigest) || !UUID_PATTERN.test(input.ownerId)) throw invalidStoreError();
  }

  // Queue the entire read/prune/mutate cycle across server restarts sharing this file.
  // A retry must not replace a newer replay fence installed while the file was locked.
  private update<T>(mutate: (receipts: ReceiptRecord[]) => T, current?: () => boolean): Promise<T> {
    return withInProcessFileQueue(this.filePath, async () => {
      const before = this.read();
      const state = before === null ? initialState() : this.parse(before);
      const now = this.now();
      if (!isNonNegativeSafeInteger(now)) throw invalidStoreError();
      const receipts = state.receipts.filter((record) => record.state === "reserved" || record.expiresAt > now);
      const result = mutate(receipts);
      if (receipts.length !== state.receipts.length || receipts.some((record, index) => record !== state.receipts[index])) {
        const next = { version: STORE_VERSION, receipts };
        if (!validState(next, this.ttlMs, this.maxReceipts)) throw invalidStoreError();
        const canCommit = () => (current?.() ?? true) && this.read() === before;
        if (!await replaceAveHomeAuthorityFileIfAsync(this.filePath, `${JSON.stringify(next)}\n`, canCommit, 0o600)) {
          throw unavailableReceiptError();
        }
      }
      return result;
    });
  }

  private read(): string | null {
    try {
      return readFileSync(this.filePath, "utf8");
    } catch (error) {
      if (isMissingPathError(error)) return null;
      throw invalidStoreError();
    }
  }

  private parse(text: string): ReceiptStateFile {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      throw invalidStoreError();
    }
    if (!validState(parsed, this.ttlMs, this.maxReceipts)) throw invalidStoreError();
    return parsed;
  }

  private nextReceiptWindow(): Pick<ReceiptRecord, "acceptedAt" | "expiresAt"> {
    const acceptedAt = this.now();
    if (!isNonNegativeSafeInteger(acceptedAt) || acceptedAt > Number.MAX_SAFE_INTEGER - this.ttlMs) {
      throw invalidStoreError();
    }
    return { acceptedAt, expiresAt: acceptedAt + this.ttlMs };
  }
}

export function createTailnetControllerReceiptStore(
  options: CreateTailnetControllerReceiptStoreOptions = {},
): TailnetControllerReceiptStore {
  return new TailnetControllerReceiptStore(options);
}
