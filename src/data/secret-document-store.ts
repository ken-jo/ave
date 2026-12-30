import { createHash } from "node:crypto";
import {
  closeSync,
  fstatSync,
  lstatSync,
  type BigIntStats,
} from "node:fs";
import { basename, dirname, resolve } from "node:path";

import { isMissingPathError, PRIVATE_FILE_MODE } from "../lib/atomic-file.js";
import { fileIdentityKey, sameFileIdentity } from "../lib/file-identity.js";
import { createLogger } from "../lib/logger.js";
import { FileLockReleaseError, withInProcessFileQueue } from "../lib/with-file-lock.js";
import { bindAveHomeFilesSync, openReadOnlyFileSync } from "../shared/ave-home-authority.js";
import { isRecord, hasOnlyKeys } from "../shared/is-record.js";
import { configurationAncestryStamp, inspectAveHomeConfigurationFile, readAveHomeConfigurationFile, readAveHomeConfigurationFileOrAbsence, resolveConfigurationFile, withAveHomeConfigurationWrite, writeOwnerConfigurationFile } from "../shared/ave-home-configuration-access.js";

const DOCUMENT_VERSION = 1;
const MAX_SECRET_DOCUMENT_BYTES = 4 * 1024 * 1024;
const MAX_SECRET_KEY_LENGTH = 1_024;
const log = createLogger("secret-document-store");

export type SecretPolicy = "packaged" | "development";

export interface SecretDecryptionResult {
  /** The host rotated or upgraded its key; re-encrypt and persist where a write path exists. */
  shouldReEncrypt: boolean;
  result: string;
}

/** Mirrors Electron's async safeStorage API; the deprecated sync methods must not be used. */
export interface SecretEncryption {
  isAsyncEncryptionAvailable(): Promise<boolean>;
  getSelectedStorageBackend():
    | "basic_text"
    | "gnome_libsecret"
    | "kwallet"
    | "kwallet5"
    | "kwallet6"
    | "external_key"
    | "unknown";
  encryptStringAsync(value: string): Promise<Buffer>;
  decryptStringAsync(value: Buffer): Promise<SecretDecryptionResult>;
}

type SecretEntry =
  | { encoding: "safe-storage" | "external-key"; value: string }
  | { encoding: "plain-development"; value: string };

interface SecretDocument {
  version: typeof DOCUMENT_VERSION;
  mutation?: number;
  entries: Record<string, SecretEntry>;
}

export interface SecretDocumentIdentity {
  fingerprint: string;
  mutation: number | null;
}

interface SecretStoreRuntime {
  read(path: string): string;
  exists(path: string): boolean;
  repairMode(path: string, mode: number): boolean;
  writeAtomic(path: string, content: string, mode: number): void | Promise<void>;
  lock<T>(anchorPath: string, callback: () => Promise<T>): Promise<T>;
  warn(event: SecretStoreReconciliationWarning): void;
}

export interface SecretStoreReconciliationWarning {
  reason: "atomic-directory-sync-unconfirmed" | "lock-release-failed-after-commit";
  path: string;
  error: unknown;
}

function isSameRegularFile(left: BigIntStats, right: BigIntStats): boolean {
  return left.isFile()
    && right.isFile()
    && sameFileIdentity(left, right)
    && left.size === right.size;
}

function documentFingerprint(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

function repairSecretFileMode(path: string, mode: number): boolean {
  if (process.platform === "win32") return false;
  let fd: number | undefined;
  try {
    const before = lstatSync(path, { bigint: true });
    if (!before.isFile() || before.isSymbolicLink()) {
      throw new SecretDocumentValidationError("Secret document must be a regular file");
    }
    fd = openReadOnlyFileSync(path, { noFollow: true });
    const opened = fstatSync(fd, { bigint: true });
    if (!isSameRegularFile(before, opened)) {
      throw new SecretDocumentValidationError("Secret document changed during mode repair");
    }
    const changed = (opened.mode & 0o777n) !== BigInt(mode);
    if (changed) bindAveHomeFilesSync(path).chmodDescriptor(fd, mode);
    if (!isSameRegularFile(opened, lstatSync(path, { bigint: true }))) {
      throw new SecretDocumentValidationError("Secret document changed during mode repair");
    }
    return changed;
  } catch (error) {
    if (error instanceof SecretDocumentValidationError) throw error;
    throw new SecretDocumentValidationError("Secret document mode could not be repaired", error);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

const DEFAULT_RUNTIME: SecretStoreRuntime = {
  read: (path) => {
    const bytes = readAveHomeConfigurationFile(path);
    if (bytes === undefined) throw new SecretDocumentValidationError("Secret document does not exist");
    try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
    catch (error) { throw new SecretDocumentValidationError("Secret document is not valid UTF-8", error); }
  },
  exists: (path) => readAveHomeConfigurationFile(path) !== undefined,
  repairMode: repairSecretFileMode,
  writeAtomic: writeOwnerConfigurationFile,
  lock: withInProcessFileQueue,
  warn: (event) => {
    log.warn(
      { err: event.error, path: event.path, reason: event.reason },
      event.reason === "atomic-directory-sync-unconfirmed"
        ? "secret document rename committed; exact bytes verified after parent directory sync failure"
        : "secret document commit completed but lock release failed; exact bytes verified and stale-lock recovery may be required",
    );
  },
};

interface StoredState {
  kind: "absent" | "canonical" | "legacy";
  document: SecretDocument;
  raw: string | null;
}

interface ExpectedState {
  exists: boolean;
  bytes: string | null;
}

interface MutationResult<T> {
  value: T;
  expected: ExpectedState;
}

const mutationQueues = new Map<string, Promise<void>>();

export class SecretDocumentValidationError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "SecretDocumentValidationError";
  }
}

export class SecretDocumentDecryptionError extends Error {
  constructor() {
    super("Stored secret could not be decrypted");
    this.name = "SecretDocumentDecryptionError";
  }
}

export class SecretEncryptionUnavailableError extends Error {
  constructor() {
    super("Host encryption is unavailable for encrypted secret storage");
    this.name = "SecretEncryptionUnavailableError";
  }
}

function validateSecretKey(key: string): void {
  if (typeof key !== "string"
    || key.length === 0
    || key.length > MAX_SECRET_KEY_LENGTH
    || key.includes("\0")) {
    throw new SecretDocumentValidationError("Secret document contains an invalid key");
  }
}

function isCanonicalBase64(value: string): boolean {
  if (value.length === 0 || value.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return false;
  try {
    return Buffer.from(value, "base64").toString("base64") === value;
  } catch {
    return false;
  }
}

function cloneDocument(document: SecretDocument): SecretDocument {
  const entries = Object.create(null) as Record<string, SecretEntry>;
  for (const [key, entry] of Object.entries(document.entries)) {
    entries[key] = { ...entry };
  }
  return {
    version: DOCUMENT_VERSION,
    ...(document.mutation === undefined ? {} : { mutation: document.mutation }),
    entries,
  };
}

function emptyDocument(): SecretDocument {
  return { version: DOCUMENT_VERSION, entries: Object.create(null) as Record<string, SecretEntry> };
}

function validateCanonicalDocument(value: unknown): SecretDocument {
  if (!isRecord(value)
    || !hasOnlyKeys(value, ["version", "mutation", "entries"])
    || value.version !== DOCUMENT_VERSION
    || !isRecord(value.entries)) {
    throw new SecretDocumentValidationError("Invalid versioned secret document");
  }
  if (value.mutation !== undefined
    && (!Number.isSafeInteger(value.mutation) || (value.mutation as number) < 1)) {
    throw new SecretDocumentValidationError("Invalid secret document mutation counter");
  }
  const entries = Object.create(null) as Record<string, SecretEntry>;
  for (const [key, candidate] of Object.entries(value.entries)) {
    validateSecretKey(key);
    if (!isRecord(candidate)
      || !hasOnlyKeys(candidate, ["encoding", "value"])
      || typeof candidate.value !== "string") {
      throw new SecretDocumentValidationError("Secret document contains an invalid entry");
    }
    if (candidate.encoding === "safe-storage" || candidate.encoding === "external-key") {
      if (!isCanonicalBase64(candidate.value)) {
        throw new SecretDocumentValidationError("Secret document contains invalid ciphertext encoding");
      }
      entries[key] = { encoding: candidate.encoding, value: candidate.value };
    } else if (candidate.encoding === "plain-development") {
      entries[key] = { encoding: "plain-development", value: candidate.value };
    } else {
      throw new SecretDocumentValidationError("Secret document contains an invalid entry encoding");
    }
  }
  return { version: DOCUMENT_VERSION, ...(value.mutation === undefined ? {} : { mutation: value.mutation as number }), entries };
}

function validateLegacyDocument(value: unknown): Record<string, string> {
  if (!isRecord(value)) throw new SecretDocumentValidationError("Invalid legacy secret document");
  const entries = Object.entries(value);
  for (const [key, stored] of entries) {
    validateSecretKey(key);
    if (typeof stored !== "string") {
      throw new SecretDocumentValidationError("Legacy secret document must be a flat string map");
    }
    if (!stored.startsWith("plain:") && !isCanonicalBase64(stored)) {
      throw new SecretDocumentValidationError("Legacy secret document contains invalid ciphertext encoding");
    }
  }
  return Object.fromEntries(entries) as Record<string, string>;
}

function parseStoredState(raw: string, allowLegacy: boolean): StoredState {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new SecretDocumentValidationError("Secret document contains invalid JSON");
  }
  const hasVersionedMarker = isRecord(parsed)
    && (Object.hasOwn(parsed, "version") || Object.hasOwn(parsed, "entries"));
  if (hasVersionedMarker) {
    return { kind: "canonical", document: validateCanonicalDocument(parsed), raw };
  }
  try {
    return { kind: "canonical", document: validateCanonicalDocument(parsed), raw };
  } catch (canonicalError) {
    if (!allowLegacy) throw canonicalError;
  }
  const legacy = validateLegacyDocument(parsed);
  return {
    kind: "legacy",
    document: {
      version: DOCUMENT_VERSION,
      entries: Object.fromEntries(
        Object.entries(legacy).map(([key, value]) => [
          key,
          value.startsWith("plain:")
            ? { encoding: "plain-development" as const, value: value.slice(6) }
            : { encoding: "safe-storage" as const, value },
        ]),
      ),
    },
    raw,
  };
}

function canonicalBytes(document: SecretDocument): string {
  const entries = Object.fromEntries(
    Object.keys(document.entries).sort().map((key) => [key, document.entries[key]]),
  );
  return `${JSON.stringify({ version: DOCUMENT_VERSION, ...(document.mutation === undefined ? {} : { mutation: document.mutation }), entries }, null, 2)}\n`;
}

async function enqueueMutation<T>(path: string, callback: () => Promise<T>): Promise<T> {
  const previous = mutationQueues.get(path) ?? Promise.resolve();
  let release!: () => void;
  const pending = new Promise<void>((resolvePending) => { release = resolvePending; });
  const tail = previous.catch(() => undefined).then(() => pending);
  mutationQueues.set(path, tail);
  await previous.catch(() => undefined);
  try {
    return await callback();
  } finally {
    release();
    if (mutationQueues.get(path) === tail) mutationQueues.delete(path);
  }
}

export const MCP_OAUTH_INDEX_KEY = "mcp.oauth.index";

export interface SecretDocumentStoreOptions {
  path: string;
  policy: SecretPolicy;
  encryption: SecretEncryption;
  onCommittedSecretsChanged?: (keys: readonly string[], before: SecretDocumentIdentity | null, after: SecretDocumentIdentity) => void;
  platform?: NodeJS.Platform;
  runtime?: Partial<SecretStoreRuntime>;
}

export class SecretDocumentStore {
  private readonly originalPath: string;
  get path(): string { return resolveConfigurationFile(this.originalPath); }
  get lockAnchorPath(): string { return resolve(dirname(this.path), `${basename(this.path)}.lock-anchor`); }
  private readonly policy: SecretPolicy;
  private readonly encryption: SecretEncryption;
  private readonly externalKey: boolean;
  private readonly platform: NodeJS.Platform;
  private readonly runtime: SecretStoreRuntime;
  private readonly onCommittedSecretsChanged?: (keys: readonly string[], before: SecretDocumentIdentity | null, after: SecretDocumentIdentity) => void;
  private cachedIdentity?: { stamp: string; identity: SecretDocumentIdentity | null };
  // Ciphertext a read was asked to re-encrypt, by entry; the next mutation rewrites entries still holding it. No plaintext is kept.
  private readonly pendingReEncryption = new Map<string, string>();
  // Ciphertext whose last decrypt failed, by entry (a reset keychain, say). Presence checks skip the decrypt, so without this
  // record a credential nothing can read would keep reporting as set.
  private readonly undecryptable = new Map<string, string>();
  // The parsed committed document as stored: encrypted entries stay ciphertext and no decrypted value is kept. A
  // `plain-development` entry is plaintext in the file itself, and the packaged policy refuses those.
  private cachedState?: { stamp: string; state: StoredState; compatible: boolean };
  // Where the document was last pinned absent: reused only while every ancestor is the same non-link directory and the parent is unchanged since the pin.
  private cachedAbsence?: { path: string; chain: string };

  constructor(options: SecretDocumentStoreOptions) {
    this.originalPath = resolve(options.path);
    this.encryption = options.encryption;
    this.externalKey = this.encryption.getSelectedStorageBackend() === "external_key";
    this.policy = this.externalKey ? "packaged" : options.policy;
    this.platform = options.platform ?? process.platform;
    this.runtime = { ...DEFAULT_RUNTIME, ...options.runtime };
    this.onCommittedSecretsChanged = options.onCommittedSecretsChanged;
  }

  identity(): SecretDocumentIdentity | null {
    if (this.runtime.read !== DEFAULT_RUNTIME.read || this.runtime.exists !== DEFAULT_RUNTIME.exists) {
      return this.readIdentity();
    }
    const stamp = this.statStamp();
    if (stamp === "missing") return this.readIdentity();
    if (this.cachedIdentity?.stamp === stamp) return this.cachedIdentity.identity;
    const identity = this.readIdentity();
    // Do not reuse samples across metadata changes observed by the stable reader.
    const after = this.statStamp();
    if (after === stamp) this.cachedIdentity = { stamp, identity };
    return identity;
  }

  private statStamp(): string {
    try {
      const stat = lstatSync(this.path, { bigint: true });
      if (!stat.isFile() || stat.size > BigInt(MAX_SECRET_DOCUMENT_BYTES)) {
        throw new SecretDocumentValidationError("Secret document must be a bounded regular file");
      }
      return `${fileIdentityKey(stat)}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
    } catch (error) {
      if (isMissingPathError(error)) return "missing";
      throw error;
    }
  }

  private readIdentity(): SecretDocumentIdentity | null {
    if (this.runtime.read === DEFAULT_RUNTIME.read && this.runtime.exists === DEFAULT_RUNTIME.exists) {
      const bytes = readAveHomeConfigurationFile(this.path);
      if (bytes === undefined) return null;
      const raw = new TextDecoder("utf8", { fatal: true }).decode(bytes);
      const state = parseStoredState(raw, false);
      return { fingerprint: documentFingerprint(raw), mutation: state.document.mutation ?? null };
    }
    if (!this.runtime.exists(this.path)) return null;
    const raw = this.runtime.read(this.path);
    const state = parseStoredState(raw, false);
    return { fingerprint: documentFingerprint(raw), mutation: state.document.mutation ?? null };
  }

  /** Discard absent names in one read. A candidate still needs the normal presence and encryption checks. */
  storedCandidates(keys: readonly string[]): string[] {
    for (const key of keys) validateSecretKey(key);
    const state = this.readCommittedState();
    this.assertCompatibleBackend(state);
    return keys.filter(key => Object.hasOwn(state.document.entries, key));
  }

  async has(key: string): Promise<boolean> {
    validateSecretKey(key);
    const state = this.readCommittedState();
    this.assertCompatibleBackend(state);
    if (!Object.hasOwn(state.document.entries, key)) return false;
    const entry = state.document.entries[key];
    if (entry.encoding === "plain-development") {
      if (this.policy === "packaged") throw new SecretEncryptionUnavailableError();
    } else if (!await this.isEncryptionUsable()) {
      throw new SecretEncryptionUnavailableError();
    } else if (this.undecryptable.get(key) === entry.value) {
      return false;
    }
    return true;
  }

  async get(key: string): Promise<string | null> {
    validateSecretKey(key);
    const state = this.readCommittedState();
    await this.assertCompatibleCommittedDocument(state);
    return this.committedValue(state, key);
  }

  /** `get` for each key, all against one committed document. */
  async getMany(keys: readonly string[]): Promise<Map<string, string | null>> {
    for (const key of keys) validateSecretKey(key);
    const state = this.readCommittedState();
    await this.assertCompatibleCommittedDocument(state);
    const values = new Map<string, string | null>();
    for (const key of keys) values.set(key, await this.committedValue(state, key));
    return values;
  }

  private async committedValue(state: StoredState, key: string): Promise<string | null> {
    if (!Object.hasOwn(state.document.entries, key)) return null;
    const entry = state.document.entries[key];
    if (entry.encoding === "plain-development") {
      if (this.policy === "packaged") throw new SecretEncryptionUnavailableError();
      return entry.value;
    }
    if (!await this.isEncryptionUsable()) throw new SecretEncryptionUnavailableError();
    return this.decryptEntry(key, entry.value);
  }

  async getEncrypted(key: string): Promise<string | null> {
    validateSecretKey(key);
    const state = this.readCommittedState();
    await this.assertCompatibleCommittedDocument(state);
    if (!Object.hasOwn(state.document.entries, key)) return null;
    const entry = state.document.entries[key];
    if (entry.encoding === "plain-development") {
      if (this.policy === "packaged") throw new SecretEncryptionUnavailableError();
      return null;
    }
    if (!await this.isEncryptionUsable()) throw new SecretEncryptionUnavailableError();
    return this.decryptEntry(key, entry.value);
  }

  async set(key: string, value: string, options?: { requireEncrypted?: boolean }): Promise<void> {
    validateSecretKey(key);
    const requireEncrypted = options?.requireEncrypted === true;
    await this.mutate(false, async (document) => {
      await this.assertWritesAvailable();
      await this.upgradePlainEntries(document);
      document.entries[key] = await this.encode(value, requireEncrypted);
    }, { forceWrite: true, forceChangedKeys: [key] });
  }

  async delete(key: string): Promise<boolean> {
    validateSecretKey(key);
    return this.mutate(false, async (document) => {
      if (!Object.hasOwn(document.entries, key)) return false;
      await this.assertWritesAvailable();
      await this.upgradePlainEntries(document);
      delete document.entries[key];
      return true;
    });
  }

  async deleteMany(keys: Iterable<string>): Promise<number> {
    const requested = [...keys];
    for (const key of requested) validateSecretKey(key);
    return this.mutate(false, async (document) => {
      await this.assertWritesAvailable();
      await this.upgradePlainEntries(document);
      let deleted = 0;
      for (const key of requested) {
        if (!Object.hasOwn(document.entries, key)) continue;
        delete document.entries[key];
        deleted += 1;
      }
      return deleted;
    });
  }

  /** Move stored ciphertext without decryption; the destination wins, and absent sources cause no write. */
  async move(from: string, to: string): Promise<boolean> {
    validateSecretKey(from);
    validateSecretKey(to);
    return this.mutate(false, async (document) => {
      if (!Object.hasOwn(document.entries, from)) return false;
      await this.assertWritesAvailable();
      await this.upgradePlainEntries(document);
      if (!Object.hasOwn(document.entries, to)) document.entries[to] = document.entries[from];
      delete document.entries[from];
      return true;
    });
  }

  async migrate(): Promise<boolean> {
    // This only decides whether to enter the migration. mutate reads the current
    // document under the owner's write lock before changing any bytes.
    const present = this.runtime.exists === DEFAULT_RUNTIME.exists && process.platform === "win32"
      ? (await inspectAveHomeConfigurationFile(this.path)) !== undefined
      : this.runtime.exists(this.path);
    if (!present) return false;
    return this.mutate(true, async (document, source, modeWasRepaired) => {
      const encryptionAvailable = await this.isEncryptionUsable();
      const hasPlain = Object.values(document.entries)
        .some((entry) => entry.encoding === "plain-development");
      const hasStoredSecrets = Object.keys(document.entries).length > 0;
      const needsWrite = source === "legacy" || hasPlain && encryptionAvailable;
      if (this.policy === "packaged" && !encryptionAvailable && hasStoredSecrets) {
        throw new SecretEncryptionUnavailableError();
      }
      if (source === "legacy" && encryptionAvailable) await this.reencryptLegacyEntries(document);
      await this.upgradePlainEntries(document);
      if (source === "legacy" && !encryptionAvailable) {
        for (const [key, entry] of Object.entries(document.entries)) {
          if (entry.encoding === "safe-storage") {
            throw new SecretEncryptionUnavailableError();
          }
          document.entries[key] = { ...entry };
        }
      }
      return needsWrite || modeWasRepaired;
    }, { repairModeBeforeRead: true, rewriteLegacy: true });
  }

  // Same stamp discipline as identity(): reuse a parse only while the file's metadata is unchanged across the read.
  private readCommittedState(): StoredState {
    if (this.runtime.read !== DEFAULT_RUNTIME.read || this.runtime.exists !== DEFAULT_RUNTIME.exists) {
      return this.readState(false);
    }
    // An unstampable entry is left to the guarded read, which reports it.
    const stamp = this.committedStamp();
    if (stamp === "missing") return this.readAbsentCandidate();
    if (stamp === undefined) return this.readState(false);
    if (this.cachedState?.stamp === stamp) return this.cachedState.state;
    const state = this.readState(false);
    if (this.committedStamp() === stamp) this.cachedState = { stamp, state, compatible: false };
    return state;
  }

  private committedStamp(): string | undefined {
    try {
      return this.statStamp();
    } catch {
      return undefined;
    }
  }

  private readAbsentCandidate(): StoredState {
    const path = this.path;
    const chain = configurationAncestryStamp(path);
    if (chain !== undefined && this.cachedAbsence?.path === path && this.cachedAbsence.chain === chain) {
      return { kind: "absent", document: emptyDocument(), raw: null };
    }
    this.cachedAbsence = undefined;
    const read = readAveHomeConfigurationFileOrAbsence(path);
    if (read.bytes !== undefined) return parseStoredState(new TextDecoder("utf8", { fatal: true }).decode(read.bytes), false);
    if (read.absentIn !== undefined && read.absentIn === configurationAncestryStamp(path) && this.committedStamp() === "missing") {
      this.cachedAbsence = { path, chain: read.absentIn };
    }
    return { kind: "absent", document: emptyDocument(), raw: null };
  }

  private async assertCompatibleCommittedDocument(state: StoredState): Promise<void> {
    const cached = this.cachedState?.state === state ? this.cachedState : undefined;
    if (cached?.compatible && (!this.externalKey || await this.isEncryptionUsable())) return;
    await this.assertCompatibleDocument(state);
    if (cached) cached.compatible = true;
  }

  private readState(allowLegacy: boolean): StoredState {
    if (this.runtime.read === DEFAULT_RUNTIME.read && this.runtime.exists === DEFAULT_RUNTIME.exists) {
      const bytes = readAveHomeConfigurationFile(this.path);
      if (bytes === undefined) return { kind: "absent", document: emptyDocument(), raw: null };
      return parseStoredState(new TextDecoder("utf8", { fatal: true }).decode(bytes), allowLegacy);
    }
    if (!this.runtime.exists(this.path)) {
      return { kind: "absent", document: emptyDocument(), raw: null };
    }
    try {
      return parseStoredState(this.runtime.read(this.path), allowLegacy);
    } catch (error) {
      if (error instanceof SecretDocumentValidationError) throw error;
      throw new SecretDocumentValidationError("Secret document could not be read safely", error);
    }
  }

  private async encode(value: string, requireEncrypted = false): Promise<SecretEntry> {
    if (await this.isEncryptionUsable(requireEncrypted)) {
      return {
        encoding: this.externalKey ? "external-key" : "safe-storage",
        value: (await this.encryption.encryptStringAsync(value)).toString("base64"),
      };
    }
    if (this.policy === "packaged" || requireEncrypted) throw new SecretEncryptionUnavailableError();
    return { encoding: "plain-development", value };
  }

  private async assertWritesAvailable(): Promise<void> {
    if (this.policy === "packaged" && !await this.isEncryptionUsable()) {
      throw new SecretEncryptionUnavailableError();
    }
  }

  /** Check encrypted-at-rest availability before offering credential storage. */
  async canStoreEncrypted(): Promise<boolean> {
    return this.isEncryptionUsable(true);
  }

  private async isEncryptionUsable(requireEncrypted = false): Promise<boolean> {
    if (!await this.encryption.isAsyncEncryptionAvailable()) return false;
    if ((!requireEncrypted && this.policy !== "packaged") || this.platform !== "linux") return true;
    try {
      const backend = this.encryption.getSelectedStorageBackend();
      return backend !== "basic_text" && backend !== "unknown";
    } catch {
      return false;
    }
  }

  private async decrypt(value: string): Promise<SecretDecryptionResult> {
    let decrypted: SecretDecryptionResult;
    try {
      decrypted = await this.encryption.decryptStringAsync(Buffer.from(value, "base64"));
    } catch {
      throw new SecretDocumentDecryptionError();
    }
    if (typeof decrypted?.result !== "string") throw new SecretDocumentDecryptionError();
    return { shouldReEncrypt: decrypted.shouldReEncrypt === true, result: decrypted.result };
  }

  private async decryptEntry(key: string, value: string): Promise<string> {
    let decrypted: SecretDecryptionResult;
    try {
      decrypted = await this.decrypt(value);
    } catch (error) {
      if (error instanceof SecretDocumentDecryptionError) this.undecryptable.set(key, value);
      throw error;
    }
    this.undecryptable.delete(key);
    if (decrypted.shouldReEncrypt) this.pendingReEncryption.set(key, value);
    return decrypted.result;
  }

  /**
   * Re-encrypt entries a read flagged, provided they still hold the flagged ciphertext. An entry that fails keeps its
   * current ciphertext and stays pending, so the mutation that triggered this still lands.
   */
  private async reEncryptPendingEntries(document: SecretDocument): Promise<void> {
    if (this.pendingReEncryption.size === 0) return;
    const pending = [...this.pendingReEncryption];
    this.pendingReEncryption.clear();
    const retryLater = (key: string, ciphertext: string) => {
      if (!this.pendingReEncryption.has(key)) this.pendingReEncryption.set(key, ciphertext);
    };
    if (!await this.isEncryptionUsable()) {
      for (const [key, ciphertext] of pending) retryLater(key, ciphertext);
      return;
    }
    for (const [key, ciphertext] of pending) {
      const entry = Object.hasOwn(document.entries, key) ? document.entries[key] : undefined;
      if (entry === undefined || entry.encoding === "plain-development" || entry.value !== ciphertext) continue;
      try {
        document.entries[key] = await this.encode((await this.decrypt(entry.value)).result, true);
      } catch {
        retryLater(key, ciphertext);
      }
    }
  }

  private assertCompatibleBackend(state: StoredState): void {
    if (this.externalKey && state.kind === "legacy") {
      throw new SecretDocumentValidationError("External-key storage cannot migrate a legacy secret document");
    }
    for (const entry of Object.values(state.document.entries)) {
      if (this.externalKey ? entry.encoding !== "external-key" : entry.encoding === "external-key") {
        throw new SecretDocumentValidationError("Secret document requires a different encryption backend");
      }
    }
  }

  private async assertCompatibleDocument(state: StoredState): Promise<void> {
    this.assertCompatibleBackend(state);
    // Authenticate the whole document before reads or mutations so wrong keys cannot destroy unreadable credentials.
    if (this.externalKey) {
      for (const entry of Object.values(state.document.entries)) {
        if (!await this.isEncryptionUsable()) throw new SecretEncryptionUnavailableError();
        await this.decrypt(entry.value);
      }
    }
  }

  private async reencryptLegacyEntries(document: SecretDocument): Promise<void> {
    const replacements: Array<[string, SecretEntry]> = [];
    for (const [key, entry] of Object.entries(document.entries)) {
      const plaintext = entry.encoding === "safe-storage"
        ? (await this.decrypt(entry.value)).result
        : entry.value;
      replacements.push([key, await this.encode(plaintext, entry.encoding !== "plain-development")]);
    }
    for (const [key, entry] of replacements) document.entries[key] = entry;
  }

  private async upgradePlainEntries(document: SecretDocument): Promise<void> {
    if (!await this.isEncryptionUsable()) {
      if (this.policy === "packaged"
        && Object.values(document.entries).some((entry) => entry.encoding === "plain-development")) {
        throw new SecretEncryptionUnavailableError();
      }
      return;
    }
    const upgrades: Array<[string, SecretEntry]> = [];
    for (const [key, entry] of Object.entries(document.entries)) {
      if (entry.encoding !== "plain-development") continue;
      upgrades.push([key, await this.encode(entry.value)]);
    }
    for (const [key, entry] of upgrades) document.entries[key] = entry;
  }

  private matchesExpected(expected: ExpectedState): boolean {
    if (!expected.exists) return !this.runtime.exists(this.path);
    return this.runtime.exists(this.path) && this.runtime.read(this.path) === expected.bytes;
  }

  private async mutate<T>(
    allowLegacy: boolean,
    callback: (
      document: SecretDocument,
      source: StoredState["kind"],
      modeWasRepaired: boolean,
    ) => T | Promise<T>,
    options: { repairModeBeforeRead?: boolean; rewriteLegacy?: boolean; forceWrite?: boolean; forceChangedKeys?: readonly string[] } = {},
  ): Promise<T> {
    return enqueueMutation(this.originalPath, () => withAveHomeConfigurationWrite(this.originalPath, async () => {
      let completed: MutationResult<T>;
      try {
        completed = await this.runtime.lock(this.lockAnchorPath, async () => {
          if (this.externalKey) await this.assertCompatibleDocument(this.readState(allowLegacy));
          const modeWasRepaired = options.repairModeBeforeRead === true
            && this.platform !== "win32"
            && this.runtime.exists(this.path)
            ? this.runtime.repairMode(this.path, PRIVATE_FILE_MODE)
            : false;
          const state = this.readState(allowLegacy);
          await this.assertCompatibleDocument(state);
          const document = cloneDocument(state.document);
          const before = canonicalBytes(state.document);
          const value = await callback(document, state.kind, modeWasRepaired);
          if (state.kind === "canonical") await this.reEncryptPendingEntries(document);
          const contentChanged = canonicalBytes(document) !== before
            || (options.rewriteLegacy === true && state.kind === "legacy");
          const shouldWrite = (contentChanged || options.forceWrite === true)
            && (state.kind !== "absent" || Object.keys(document.entries).length > 0);
          if (shouldWrite) {
            const previousMutation = state.document.mutation ?? 0;
            if (previousMutation >= Number.MAX_SAFE_INTEGER) {
              throw new SecretDocumentValidationError("Secret document mutation counter exhausted");
            }
            document.mutation = previousMutation + 1;
            const intended = canonicalBytes(document);
            try {
              await this.runtime.writeAtomic(this.path, intended, PRIVATE_FILE_MODE);
            } catch (error) {
              if ((error as { committed?: unknown }).committed !== true
                || this.runtime.read(this.path) !== intended) {
                throw error;
              }
              this.runtime.warn({
                reason: "atomic-directory-sync-unconfirmed",
                path: this.path,
                error,
              });
            }
            const changedKeys = new Set([...Object.keys(state.document.entries), ...Object.keys(document.entries)]);
            const changed = [...changedKeys].filter((key) => {
              const beforeEntry = state.document.entries[key];
              const afterEntry = document.entries[key];
              return beforeEntry?.encoding !== afterEntry?.encoding || beforeEntry?.value !== afterEntry?.value;
            });
            if (changed.length === 0) changed.push(...(options.forceChangedKeys ?? Object.keys(document.entries)));
            this.cachedIdentity = undefined;
            this.cachedState = undefined;
            this.cachedAbsence = undefined;
            this.onCommittedSecretsChanged?.(
              changed,
              state.raw === null ? null : { fingerprint: documentFingerprint(state.raw), mutation: state.document.mutation ?? null },
              { fingerprint: documentFingerprint(intended), mutation: document.mutation },
            );
          }
          const intended = canonicalBytes(document);
          return {
            value,
            expected: shouldWrite
              ? { exists: true, bytes: intended }
              : { exists: state.kind !== "absent", bytes: state.raw },
          };
        });
      } catch (error) {
        if (!(error instanceof FileLockReleaseError)) throw error;
        const result = error.result as MutationResult<T>;
        if (!this.matchesExpected(result.expected)) throw error;
        this.runtime.warn({
          reason: "lock-release-failed-after-commit",
          path: this.path,
          error: error.releaseError,
        });
        completed = result;
      }
      return completed.value;
    }));
  }
}
