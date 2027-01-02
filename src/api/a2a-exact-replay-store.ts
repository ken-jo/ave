import { createSerialQueue } from "../lib/serial-queue.js";
import { isDeepStrictEqual } from "node:util";
import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import type { FeatureNamespaceHandle } from "../main/storage/feature-namespace.js";
import type { A2ASendMessageResult } from "../shared/a2a-wire.js";
import { maskA2AMessage } from "../engine/a2a-subagent-message-codec.js";
import { A2A_EXACT_SEND_REPLAY_RETENTION_MS } from "./a2a-remote-contracts.js";
import type { A2AOsEncryption } from "./a2a-remote-store.js";
import { DataKeySession } from "./a2a-data-key-session.js";
import { canonicalizeA2ARemoteTask } from "./a2a-task-store.js";
import { isRecord, hasExactKeys } from "../shared/is-record.js";
import { sha256Hex } from "../lib/hex-digest-equal.js";

const STORE_VERSION = 2;
const DEFAULT_FILE = "exact-send-replay.json";
const DIGEST = /^[a-f0-9]{64}$/;

type ReplayState = "in-progress" | "completed" | "outcome-unknown" | "RETENTION_EXPIRED";

interface ReplayRecord {
  keyToken: string;
  callerToken: string;
  messageToken: string;
  bodySha256: string;
  intentSha256: string;
  firstAcceptedAt: string;
  expiresAt: string;
  state: ReplayState;
  ownerTokenHmac?: string;
  resultCiphertext?: string;
  resultIv?: string;
  resultAuthTag?: string;
  resultCiphertextSha256?: string;
}

interface ReplayStateFile {
  version: typeof STORE_VERSION;
  encryptedDataKey?: string;
  records: ReplayRecord[];
}

export interface CreateA2AExactReplayStoreOptions {
  namespace: Pick<FeatureNamespaceHandle, "readJson" | "writeJson">;
  encryption: A2AOsEncryption;
  fileName?: string;
  maxKeysPerGeneration: number;
  now?: () => Date;
  makeOwnerToken?: () => string;
  random?: (size: number) => Buffer;
  retentionMs?: number;
}

export type A2AReplayBeginResult =
  | { kind: "owner"; ownerToken: string }
  | { kind: "completed"; result: A2ASendMessageResult }
  | { kind: "in-progress" }
  | { kind: "conflict" }
  | { kind: "retention-expired" }
  | { kind: "outcome-unknown" }
  | { kind: "capacity-exhausted" };

function decodeCanonicalBase64(value: string): Buffer | null {
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) return null;
  const decoded = Buffer.from(value, "base64");
  return decoded.toString("base64") === value ? decoded : null;
}

function hmac(key: Buffer, domain: string, value: string): string {
  return createHmac("sha256", key).update(domain).update("\0").update(value).digest("hex");
}

function initialState(): ReplayStateFile {
  return { version: STORE_VERSION, records: [] };
}

function validRecord(value: unknown): value is ReplayRecord {
  if (!isRecord(value) || typeof value.state !== "string" || !["in-progress", "completed", "outcome-unknown", "RETENTION_EXPIRED"].includes(value.state)) return false;
  const common = ["keyToken", "callerToken", "messageToken", "bodySha256", "intentSha256", "firstAcceptedAt", "expiresAt", "state"];
  const stateKeys = value.state === "in-progress" ? ["ownerTokenHmac"]
    : value.state === "completed" ? ["resultCiphertext", "resultIv", "resultAuthTag", "resultCiphertextSha256"] : [];
  if (!hasExactKeys(value, [...common, ...stateKeys])) return false;
  if (![value.keyToken, value.callerToken, value.messageToken, value.bodySha256, value.intentSha256].every((entry) => typeof entry === "string" && DIGEST.test(entry))) return false;
  if (typeof value.firstAcceptedAt !== "string" || !Number.isFinite(Date.parse(value.firstAcceptedAt)) || typeof value.expiresAt !== "string" || !Number.isFinite(Date.parse(value.expiresAt))) return false;
  if (value.state === "in-progress" && (typeof value.ownerTokenHmac !== "string" || !DIGEST.test(value.ownerTokenHmac))) return false;
  if (value.state === "completed" && (typeof value.resultCiphertext !== "string" || typeof value.resultIv !== "string" || typeof value.resultAuthTag !== "string" || typeof value.resultCiphertextSha256 !== "string" || !DIGEST.test(value.resultCiphertextSha256))) return false;
  return true;
}

function validState(value: unknown): value is ReplayStateFile {
  if (!isRecord(value)) return false;
  const keys = value.encryptedDataKey === undefined ? ["version", "records"] : ["version", "encryptedDataKey", "records"];
  return hasExactKeys(value, keys) && value.version === STORE_VERSION
    && Array.isArray(value.records) && (value.encryptedDataKey === undefined
      ? value.records.length === 0
      : typeof value.encryptedDataKey === "string" && value.encryptedDataKey.length > 0)
    && value.records.every(validRecord);
}

const replayPolicy = { blockedNotice: "replay", policy: "block", validate: validState } as const;

function validResult(value: unknown): value is A2ASendMessageResult {
  if (!isRecord(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== 1) return false;
  if (keys[0] === "task") return canonicalizeA2ARemoteTask(value.task) !== null;
  if (keys[0] !== "message" || !isRecord(value.message)) return false;
  try { return isRecord(maskA2AMessage(value.message as never).message); } catch { return false; }
}

export class A2AExactReplayStore {
  private readonly fileName: string;
  private readonly now: () => Date;
  private readonly makeOwnerToken: () => string;
  private readonly random: (size: number) => Buffer;
  private readonly retentionMs: number;
  private state: ReplayStateFile | undefined;
  private readonly queue = createSerialQueue();
  private keySession?: DataKeySession;

  constructor(private readonly options: CreateA2AExactReplayStoreOptions) {
    if (!Number.isInteger(options.maxKeysPerGeneration) || options.maxKeysPerGeneration < 1) throw new Error("a2a-replay-capacity-invalid");
    this.fileName = options.fileName ?? DEFAULT_FILE;
    this.now = options.now ?? (() => new Date());
    this.makeOwnerToken = options.makeOwnerToken ?? randomUUID;
    this.random = options.random ?? randomBytes;
    this.retentionMs = options.retentionMs ?? A2A_EXACT_SEND_REPLAY_RETENTION_MS;
  }

  private async withLock<T>(operation: (state: ReplayStateFile) => Promise<T> | T): Promise<T> {
    return await this.queue(async () => {
      try {
        return await operation(await this.load());
      } finally {
        this.keySession?.close();
      }
    });
  }

  private session(): DataKeySession {
    this.keySession ??= new DataKeySession(this.options.encryption, this.random, {
      unavailable: "a2a-replay-encryption-unavailable",
      invalid: "a2a-replay-key-invalid",
      decodeWrapped: decodeCanonicalBase64,
      decodeKey: decodeCanonicalBase64,
    });
    return this.keySession;
  }

  private dataKey(state: ReplayStateFile): Buffer {
    return this.session().take(state);
  }

  private async load(): Promise<ReplayStateFile> {
    // A warm cache cannot prove the ledger is still readable. Reject removal or
    // replacement while live owners exist, without treating a lock as a crash.
    let raw: unknown;
    try {
      raw = await this.options.namespace.readJson<unknown>(this.fileName, initialState(), replayPolicy);
    } catch {
      throw new Error("a2a-replay-store-unavailable");
    }
    if (!validState(raw) || (this.state && !isDeepStrictEqual(raw, this.state))) throw new Error("a2a-replay-store-invalid");
    // Each operation mutates its own copy. A failed write leaves the last
    // confirmed snapshot and any live owner unchanged.
    const state = structuredClone(raw);
    let changed = await this.session().open(state);
    if (!this.state) {
      this.validateLoadedState(state);
      for (const record of state.records) {
        if (record.state === "in-progress") {
          record.state = "outcome-unknown";
          delete record.ownerTokenHmac;
          changed = true;
        }
      }
    }
    if (changed) await this.persist(state);
    else this.state = raw;
    return state;
  }

  private validateLoadedState(state: ReplayStateFile): void {
    if (state.records.length > 0 && !state.encryptedDataKey) throw new Error("a2a-replay-store-invalid");
    if (state.encryptedDataKey) { const key = this.dataKey(state); key.fill(0); }
    const keys = new Set<string>();
    const callerMessages = new Set<string>();
    const owners = new Set<string>();
    const perCaller = new Map<string, number>();
    for (const record of state.records) {
      const callerMessage = `${record.callerToken}\0${record.messageToken}`;
      if (keys.has(record.keyToken) || callerMessages.has(callerMessage)) throw new Error("a2a-replay-store-invalid");
      keys.add(record.keyToken); callerMessages.add(callerMessage);
      const count = (perCaller.get(record.callerToken) ?? 0) + 1;
      perCaller.set(record.callerToken, count);
      if (count > this.options.maxKeysPerGeneration) throw new Error("a2a-replay-store-invalid");
      const first = Date.parse(record.firstAcceptedAt);
      const expires = Date.parse(record.expiresAt);
      if (expires <= first || expires - first !== this.retentionMs) throw new Error("a2a-replay-store-invalid");
      if (record.ownerTokenHmac) {
        if (owners.has(record.ownerTokenHmac)) throw new Error("a2a-replay-store-invalid");
        owners.add(record.ownerTokenHmac);
      }
      if (record.state === "completed") {
        const ciphertext = decodeCanonicalBase64(record.resultCiphertext!);
        const iv = decodeCanonicalBase64(record.resultIv!);
        const tag = decodeCanonicalBase64(record.resultAuthTag!);
        const valid = ciphertext !== null && ciphertext.byteLength > 0
          && iv?.byteLength === 12 && tag?.byteLength === 16
          && sha256Hex(ciphertext) === record.resultCiphertextSha256;
        ciphertext?.fill(0); iv?.fill(0); tag?.fill(0);
        if (!valid) throw new Error("a2a-replay-store-invalid");
        try { this.decryptResult(state, record); } catch { throw new Error("a2a-replay-store-invalid"); }
      }
    }
  }

  private async persist(state: ReplayStateFile): Promise<void> {
    try {
      await this.options.namespace.writeJson(this.fileName, state, replayPolicy);
    } catch {
      throw new Error("a2a-replay-store-unavailable");
    }
    // Only advance the trusted snapshot after the write, including expiry,
    // key rotation and recovery of an owner interrupted by a process exit.
    this.state = structuredClone(state);
  }

  private async expireUnlocked(state: ReplayStateFile): Promise<number> {
    const now = this.now().getTime();
    let changed = 0;
    for (const record of state.records) {
      if (record.state !== "RETENTION_EXPIRED" && Date.parse(record.expiresAt) <= now) {
        record.state = "RETENTION_EXPIRED";
        delete record.ownerTokenHmac;
        delete record.resultCiphertext;
        delete record.resultIv;
        delete record.resultAuthTag;
        delete record.resultCiphertextSha256;
        changed += 1;
      }
    }
    if (changed) await this.persist(state);
    return changed;
  }

  private decryptResult(state: ReplayStateFile, record: ReplayRecord): A2ASendMessageResult {
    const key = this.dataKey(state);
    try {
      const ciphertext = Buffer.from(record.resultCiphertext!, "base64");
      if (sha256Hex(ciphertext) !== record.resultCiphertextSha256) throw new Error("a2a-replay-result-corrupt");
      const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(record.resultIv!, "base64"));
      decipher.setAAD(Buffer.from(`result\0${record.keyToken}\0${record.bodySha256}\0${record.intentSha256}`));
      decipher.setAuthTag(Buffer.from(record.resultAuthTag!, "base64"));
      const value = JSON.parse(Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8")) as unknown;
      if (!validResult(value)) throw new Error("a2a-replay-result-invalid");
      return structuredClone(value);
    } finally { key.fill(0); }
  }

  async begin(input: Readonly<{ callerGenerationId: string; messageId: string; bodySha256: string; intentSha256: string }>): Promise<A2AReplayBeginResult> {
    if (!DIGEST.test(input.bodySha256) || !DIGEST.test(input.intentSha256)) throw new Error("a2a-replay-digest-invalid");
    return await this.withLock(async (state) => {
      await this.expireUnlocked(state);
      const key = this.dataKey(state);
      try {
        const callerToken = hmac(key, "caller", input.callerGenerationId);
        const messageToken = hmac(key, "message", input.messageId);
        const keyToken = hmac(key, "replay", `${callerToken}\0${messageToken}`);
        const existing = state.records.find((record) => record.keyToken === keyToken);
        if (existing) {
          if (existing.bodySha256 !== input.bodySha256 || existing.intentSha256 !== input.intentSha256) return { kind: "conflict" };
          if (existing.state === "completed") return { kind: "completed", result: this.decryptResult(state, existing) };
          if (existing.state === "in-progress") return { kind: "in-progress" };
          if (existing.state === "outcome-unknown") return { kind: "outcome-unknown" };
          return { kind: "retention-expired" };
        }
        if (state.records.filter((record) => record.callerToken === callerToken).length >= this.options.maxKeysPerGeneration) return { kind: "capacity-exhausted" };
        const ownerToken = this.makeOwnerToken();
        const accepted = this.now().getTime();
        state.records.push({ keyToken, callerToken, messageToken, bodySha256: input.bodySha256, intentSha256: input.intentSha256, firstAcceptedAt: new Date(accepted).toISOString(), expiresAt: new Date(accepted + this.retentionMs).toISOString(), state: "in-progress", ownerTokenHmac: hmac(key, "owner", ownerToken) });
        await this.persist(state);
        return { kind: "owner", ownerToken };
      } finally { key.fill(0); }
    });
  }

  async complete(ownerToken: string, result: A2ASendMessageResult): Promise<boolean> {
    if (!validResult(result)) throw new Error("a2a-replay-result-oneof-invalid");
    return await this.withLock(async (state) => {
      await this.expireUnlocked(state);
      const key = this.dataKey(state);
      try {
        const token = Buffer.from(hmac(key, "owner", ownerToken), "hex");
        const index = state.records.findIndex((record) => record.state === "in-progress" && record.ownerTokenHmac && timingSafeEqual(Buffer.from(record.ownerTokenHmac, "hex"), token));
        if (index < 0) return false;
        const record = state.records[index]!;
        const iv = this.random(12);
        const cipher = createCipheriv("aes-256-gcm", key, iv);
        cipher.setAAD(Buffer.from(`result\0${record.keyToken}\0${record.bodySha256}\0${record.intentSha256}`));
        const ciphertext = Buffer.concat([cipher.update(JSON.stringify(result), "utf8"), cipher.final()]);
        record.state = "completed";
        delete record.ownerTokenHmac;
        record.resultCiphertext = ciphertext.toString("base64");
        record.resultIv = iv.toString("base64");
        record.resultAuthTag = cipher.getAuthTag().toString("base64");
        record.resultCiphertextSha256 = sha256Hex(ciphertext);
        await this.persist(state);
        return true;
      } finally { key.fill(0); }
    });
  }

  async markOutcomeUnknown(ownerToken: string): Promise<boolean> {
    return await this.withLock(async (state) => {
      await this.expireUnlocked(state);
      const key = this.dataKey(state);
      try {
        const token = Buffer.from(hmac(key, "owner", ownerToken), "hex");
        const index = state.records.findIndex((record) => record.state === "in-progress" && record.ownerTokenHmac && timingSafeEqual(Buffer.from(record.ownerTokenHmac, "hex"), token));
        if (index < 0) return false;
        state.records[index]!.state = "outcome-unknown";
        delete state.records[index]!.ownerTokenHmac;
        await this.persist(state);
        return true;
      } finally { key.fill(0); }
    });
  }

  async expireDue(): Promise<number> { return await this.withLock((state) => this.expireUnlocked(state)); }
}
