import {
  createCipheriv,
  createDecipheriv,
  createSecretKey,
  randomBytes,
  type KeyObject,
} from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  writeFileSync,
  chmodSync,
} from "node:fs";
import { join } from "node:path";
import { platform } from "node:process";
import { aveHome } from "../shared/ave-home.js";
import { createUtf8FileAtomicIf, isMissingPathError, PRIVATE_FILE_MODE, replaceUtf8FileAtomicIf, withBoundAtomicWrite } from "./atomic-file.js";
import { withInProcessFileQueue } from "./with-file-lock.js";
import { readStableRegularFileUtf8 } from "./stable-regular-file.js";
import { renameFileOnceSync } from "./transient-fs-lock-retry.js";
import { platformHostFor } from "../main/platform-host.js";

// `safe:v1:` stores OS-protected ciphertext.
const SAFE_STORAGE_SECRET_PREFIX = "safe:v1:";
// `safe:v2:` is AES-256-GCM under the store data key, bound to the entry name.
const SAFE_STORAGE_ENVELOPE_PREFIX = "safe:v2:";
export const SAFE_STORAGE_ENTRY_SUFFIX = ".safe-storage";
// A distinct suffix, so no entry name can address the data key file.
const SAFE_STORAGE_DATA_KEY_FILE = "store-data.safe-storage-key";
const SAFE_STORAGE_DATA_KEY_FILE_BYTES = 64 * 1024;
const DATA_KEY_BYTES = 32;
const ENVELOPE_NONCE_BYTES = 12;
const ENVELOPE_TAG_BYTES = 16;
const DEFAULT_SECRET_READ_MAX_BYTES = 1024 * 1024;
const MAX_SECRET_READ_LIMIT_BYTES = 16 * 1024 * 1024;
const MAX_SAFE_STORAGE_FILE_BYTES = 32 * 1024 * 1024;

function envelopeAad(name: string): Buffer {
  return Buffer.from(`ave-secret-store:v2\0${name}`, "utf8");
}

function hardenSecretDirectory(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  platformHostFor(platform).chmodPrivate(dir, 0o700);
}

/** Atomic secret replacement uses exclusive 0600 staging, fsync, retried rename, and directory fsync; no post-rename chmod. */
function withSecretWrite<T>(dir: string, path: string, admit: (() => void) | undefined, write: () => T): T {
  const persist = () => {
    hardenSecretDirectory(dir);
    return write();
  };
  if (!admit) return persist();
  admit();
  return withBoundAtomicWrite(path, admit, persist);
}

function assertSecretReadLimit(maxBytes: number): void {
  if (!Number.isSafeInteger(maxBytes) ||
      maxBytes < 1 || maxBytes > MAX_SECRET_READ_LIMIT_BYTES) {
    throw new TypeError("secret read byte limit is invalid");
  }
}

function assertStoredSecretReadLimit(maxBytes: number): void {
  if (!Number.isSafeInteger(maxBytes) ||
      maxBytes < 1 || maxBytes > MAX_SAFE_STORAGE_FILE_BYTES) {
    throw new TypeError("stored secret read byte limit is invalid");
  }
}

/** Stable-read an existing POSIX owner-only 0600 authority file. */
function readStablePrivateRegularFileUtf8(
  filePath: string,
  maxBytes: number,
  label: string,
): string | null {
  return readStableRegularFileUtf8(filePath, maxBytes, label, true);
}

function readSecretFileUtf8Bounded(
  filePath: string,
  maxStoredBytes: number,
): string | null {
  assertStoredSecretReadLimit(maxStoredBytes);
  const text = readStableRegularFileUtf8(filePath, maxStoredBytes, "secret authority");
  return text === null ? null : text.replace(/\n$/, "");
}

function assertSecretValueWithinLimit(value: string, maxBytes: number): void {
  if (Buffer.byteLength(value, "utf8") > maxBytes) {
    throw new Error("secret authority value exceeds read byte limit");
  }
}

function safeStorageFileLimit(maxValueBytes: number): number {
  return Math.min(
    MAX_SAFE_STORAGE_FILE_BYTES,
    maxValueBytes * 16 + 4 * 1024,
  );
}

export interface SecretStore {
  /** Limit decoded UTF-8 reads to maxBytes; return null only when absent. */
  read(name: string, maxBytes: number): string | null;
  /** Validate immediately before each publish attempt. Notify the owner as soon as rename commits, even if the final flush fails. */
  write(name: string, value: string, validate?: () => void, committed?: () => void): Promise<void>;
  createIfAbsent?(name: string, value: string): Promise<boolean>;
}

/** Async storage protects the data key. */
export interface SafeStorageLike {
  isAsyncEncryptionAvailable(): Promise<boolean>;
  encryptStringAsync(value: string): Promise<Buffer>;
  decryptStringAsync(value: Buffer): Promise<{ shouldReEncrypt: boolean; result: string }>;
}

/** Temporary keychain unavailability leaves the ciphertext intact. */
class SafeStorageTemporarilyUnavailableError extends Error {
  constructor() {
    super("Electron safeStorage is temporarily unavailable; the secret store was not opened");
    this.name = "SafeStorageTemporarilyUnavailableError";
  }
}

/** Classify known decrypt failures without quarantining temporarily unavailable entries. */
export const ELECTRON_DECRYPT_FAILED_MESSAGE = "Error while decrypting the ciphertext provided to safeStorage.decryptStringAsync.";
const ELECTRON_DECRYPT_TEMPORARILY_UNAVAILABLE_MESSAGE = "safeStorage.decryptStringAsync is temporarily unavailable. Please try again.";

/**
 * A permanent decrypt failure or an invalid ciphertext encoding.
 * Only this is quarantined. Any other failure (an unrecognized failure, a locked keychain) is rethrown and moves no file, since
 * quarantining the data key would discard every entry it wraps.
 */
class UnreadableCiphertextError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "UnreadableCiphertextError";
  }
}

/** Encrypt under a store data key that OS-backed storage wraps; entries stay mode-0600 files. */
export class SafeStorageSecretStore implements SecretStore {
  private readonly dir: string;
  private dataKey: KeyObject | null = null;
  // Only `existing-read-only` stores keep decrypted pre-envelope values: they cannot rewrite them.
  private readonly legacyValues = new Map<string, string>();
  private opened = false;

  private constructor(
    private readonly safeStorage: SafeStorageLike,
    dir: string | undefined,
    private readonly unreadablePolicy: "quarantine" | "reject",
    private readonly access: "read-write" | "existing-read-only",
    private readonly admitWrite?: () => void,
  ) {
    this.dir = dir ?? join(aveHome(), "secrets");
  }

  /**
   * Opening unwraps or mints the store's
   * data key once. Pre-envelope `safe:v1:` entries are re-encrypted here.
   */
  static async open(
    safeStorage: SafeStorageLike,
    dir?: string,
    unreadablePolicy: "quarantine" | "reject" = "quarantine",
    access: "read-write" | "existing-read-only" = "read-write",
    migrateEntry: (name: string) => boolean = () => true,
    admitWrite?: () => void,
  ): Promise<SafeStorageSecretStore> {
    const store = new SafeStorageSecretStore(safeStorage, dir, unreadablePolicy, access, admitWrite);
    if (access === "read-write") {
      admitWrite?.();
      hardenSecretDirectory(store.dir);
    }
    if (!await safeStorage.isAsyncEncryptionAvailable()) {
      throw new Error("Electron safeStorage encryption is not available");
    }
    await store.loadDataKey();
    await store.migrateLegacyEntries(migrateEntry);
    store.opened = true;
    return store;
  }

  private path(name: string): string {
    if (/[/\\]|\.\./.test(name)) {
      throw new Error(`invalid secret name: ${name}`);
    }
    return join(this.dir, `${name}${SAFE_STORAGE_ENTRY_SUFFIX}`);
  }

  private get keyPath(): string {
    return join(this.dir, SAFE_STORAGE_DATA_KEY_FILE);
  }

  private readStored(path: string, maxFileBytes: number): string | null {
    return this.access === "existing-read-only"
      ? readStablePrivateRegularFileUtf8(path, maxFileBytes, "secret authority")?.replace(/\n$/, "") ?? null
      : readSecretFileUtf8Bounded(path, maxFileBytes);
  }

  private async unwrap(stored: string): Promise<{ value: string; shouldReEncrypt: boolean }> {
    if (!stored.startsWith(SAFE_STORAGE_SECRET_PREFIX)) {
      throw new UnreadableCiphertextError("Secret ciphertext has an unsupported encryption format");
    }
    const encoded = stored.slice(SAFE_STORAGE_SECRET_PREFIX.length);
    const ciphertext = Buffer.from(encoded, "base64");
    if (this.unreadablePolicy === "reject"
      && (ciphertext.length === 0 || ciphertext.toString("base64") !== encoded)) {
      throw new UnreadableCiphertextError("Secret ciphertext encoding is invalid");
    }
    let decrypted: Awaited<ReturnType<SafeStorageLike["decryptStringAsync"]>>;
    try {
      decrypted = await this.safeStorage.decryptStringAsync(ciphertext);
    } catch (error) {
      const message = error instanceof Error ? error.message : undefined;
      if (message === ELECTRON_DECRYPT_TEMPORARILY_UNAVAILABLE_MESSAGE) throw new SafeStorageTemporarilyUnavailableError();
      if (message === ELECTRON_DECRYPT_FAILED_MESSAGE) throw new UnreadableCiphertextError("Stored secret could not be decrypted", { cause: error });
      throw error;
    }
    // A resolved decrypt without a string breaks safeStorage's contract, not the ciphertext: fail closed and keep the file.
    if (typeof decrypted?.result !== "string") throw new Error("safeStorage.decryptStringAsync resolved without a string result");
    return { value: decrypted.result, shouldReEncrypt: decrypted.shouldReEncrypt === true };
  }

  private async wrap(value: string): Promise<string> {
    return SAFE_STORAGE_SECRET_PREFIX + (await this.safeStorage.encryptStringAsync(value)).toString("base64");
  }

  private async loadDataKey(): Promise<void> {
    const stored = this.readStored(this.keyPath, SAFE_STORAGE_DATA_KEY_FILE_BYTES);
    if (stored !== null) {
      let unwrapped: { value: string; shouldReEncrypt: boolean };
      try {
        unwrapped = await this.unwrap(stored);
      } catch (err) {
        if (err instanceof SafeStorageTemporarilyUnavailableError) throw err;
        if (this.unreadablePolicy === "reject") throw new Error("Stored secret could not be decrypted");
        if (this.access === "existing-read-only") throw new Error("Stored secret could not be decrypted");
        if (!(err instanceof UnreadableCiphertextError)) throw err;
        // Same as an unreadable entry: keep the forensic copy and start over, so every entry it wrapped is quarantined on read.
        // The replacement is wrapped first, so a rejected encrypt leaves the unreadable key in place instead of no key at all.
        const replacement = await this.wrapNewDataKey();
        if (this.readStored(this.keyPath, SAFE_STORAGE_DATA_KEY_FILE_BYTES) !== stored) {
          // Another opener replaced the key while this one was encrypting: use theirs.
          replacement.key.fill(0);
          await this.loadDataKey();
          return;
        }
        this.quarantineUnreadableSecret(SAFE_STORAGE_DATA_KEY_FILE, this.keyPath, "decrypt-failed", err);
        await this.publishDataKey(replacement);
        return;
      }
      const key = Buffer.from(unwrapped.value, "base64");
      if (key.length !== DATA_KEY_BYTES || key.toString("base64") !== unwrapped.value) {
        key.fill(0);
        throw new Error("secret store data key is invalid");
      }
      this.dataKey = createSecretKey(key);
      key.fill(0);
      if (unwrapped.shouldReEncrypt && this.access === "read-write") {
        // The OS key rotated: rewrap the same data key; entries need no change.
        const rewrapped = await this.wrap(unwrapped.value);
        await withSecretWrite(this.dir, this.keyPath, this.admitWrite, () =>
          replaceUtf8FileAtomicIf(this.keyPath, rewrapped, () =>
            this.readStored(this.keyPath, SAFE_STORAGE_DATA_KEY_FILE_BYTES) === stored));
      }
      return;
    }
    if (this.access === "read-write") await this.mintDataKey();
  }

  private async mintDataKey(): Promise<void> {
    await this.publishDataKey(await this.wrapNewDataKey());
  }

  private async wrapNewDataKey(): Promise<{ key: Buffer; wrapped: string }> {
    const key = randomBytes(DATA_KEY_BYTES);
    try {
      return { key, wrapped: await this.wrap(key.toString("base64")) };
    } catch (error) {
      key.fill(0);
      throw error;
    }
  }

  private async publishDataKey({ key, wrapped }: { key: Buffer; wrapped: string }): Promise<void> {
    // Publish with link(2) so a concurrent opener never sees a partial key and exactly one minted key wins.
    try {
      const created = await withSecretWrite(this.dir, this.keyPath, this.admitWrite, () =>
        createUtf8FileAtomicIf(this.keyPath, wrapped, () => true));
      if (!created) {
        key.fill(0);
        await this.loadDataKey();
        return;
      }
      this.dataKey = createSecretKey(key);
    } finally {
      key.fill(0);
    }
  }

  private async migrateLegacyEntries(migrateEntry: (name: string) => boolean): Promise<void> {
    let names: string[];
    try {
      names = readdirSync(this.dir);
    } catch (error) {
      if (isMissingPathError(error)) return;
      throw error;
    }
    for (const file of names) {
      if (!file.endsWith(SAFE_STORAGE_ENTRY_SUFFIX)) continue;
      const name = file.slice(0, -SAFE_STORAGE_ENTRY_SUFFIX.length);
      if (!migrateEntry(name)) continue;
      const p = join(this.dir, file);
      const stored = this.readStored(p, MAX_SAFE_STORAGE_FILE_BYTES);
      if (stored === null || !stored.startsWith(SAFE_STORAGE_SECRET_PREFIX)) continue;
      let value: string;
      try {
        value = (await this.unwrap(stored)).value;
      } catch (err) {
        if (err instanceof SafeStorageTemporarilyUnavailableError) throw err;
        if (!(err instanceof UnreadableCiphertextError)) throw err;
        // Reject stores leave unreadable entries in place; reading them fails closed.
        if (this.unreadablePolicy === "quarantine" && this.access === "read-write"
          && this.readStored(p, MAX_SAFE_STORAGE_FILE_BYTES) === stored) {
          this.quarantineUnreadableSecret(name, p, "decrypt-failed", err);
        }
        continue;
      }
      if (this.access === "existing-read-only") {
        this.legacyValues.set(name, value);
      } else {
        await withSecretWrite(this.dir, p, this.admitWrite, () =>
          replaceUtf8FileAtomicIf(p, this.seal(name, value), () => this.readStored(p, MAX_SAFE_STORAGE_FILE_BYTES) === stored));
      }
    }
  }

  private requireOpen(): void {
    if (!this.opened) throw new Error("secret store is not open");
  }

  private requireDataKey(): KeyObject {
    if (this.dataKey === null) throw new Error("Electron safeStorage encryption is not available");
    return this.dataKey;
  }

  private seal(name: string, value: string): string {
    const nonce = randomBytes(ENVELOPE_NONCE_BYTES);
    const cipher = createCipheriv("aes-256-gcm", this.requireDataKey(), nonce, { authTagLength: ENVELOPE_TAG_BYTES });
    cipher.setAAD(envelopeAad(name));
    const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
    return SAFE_STORAGE_ENVELOPE_PREFIX + Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]).toString("base64");
  }

  private openSealed(name: string, stored: string): string {
    const encoded = stored.slice(SAFE_STORAGE_ENVELOPE_PREFIX.length);
    const sealed = Buffer.from(encoded, "base64");
    if (sealed.toString("base64") !== encoded || sealed.length < ENVELOPE_NONCE_BYTES + ENVELOPE_TAG_BYTES) {
      throw new Error("Secret ciphertext encoding is invalid");
    }
    const decipher = createDecipheriv(
      "aes-256-gcm",
      this.requireDataKey(),
      sealed.subarray(0, ENVELOPE_NONCE_BYTES),
      { authTagLength: ENVELOPE_TAG_BYTES },
    );
    decipher.setAAD(envelopeAad(name));
    decipher.setAuthTag(sealed.subarray(ENVELOPE_NONCE_BYTES, ENVELOPE_NONCE_BYTES + ENVELOPE_TAG_BYTES));
    const plaintext = Buffer.concat([
      decipher.update(sealed.subarray(ENVELOPE_NONCE_BYTES + ENVELOPE_TAG_BYTES)),
      decipher.final(),
    ]);
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(plaintext);
    } finally {
      plaintext.fill(0);
    }
  }

  private quarantinePath(path: string, createdAt: string): string {
    const stamp = createdAt.replace(/[:.]/g, "-");
    for (let i = 0; i < 100; i++) {
      const suffix = i === 0 ? "" : `-${i}`;
      const candidate = `${path}.quarantined-${stamp}${suffix}`;
      if (!existsSync(candidate)) return candidate;
    }
    throw new Error(`could not allocate quarantine path for ${path}`);
  }

  private quarantineUnreadableSecret(
    name: string,
    path: string,
    reason: "invalid-prefix" | "decrypt-failed",
    cause?: unknown,
  ): void {
    const createdAt = new Date().toISOString();
    const quarantinedPath = this.quarantinePath(path, createdAt);
    this.admitWrite?.();
    renameFileOnceSync(path, quarantinedPath);
    try { this.admitWrite?.(); chmodSync(quarantinedPath, 0o600); } catch {  }

    const marker = {
      schemaVersion: 1,
      type: "safe-storage-secret-quarantined",
      secretName: name,
      reason,
      createdAt,
      originalPath: path,
      quarantinedPath,
      cause: cause instanceof Error ? cause.message : undefined,
    };
    try {
      const markerPath = `${path}.recovery-${createdAt.replace(/[:.]/g, "-")}.json`;
      this.admitWrite?.();
      writeFileSync(markerPath, `${JSON.stringify(marker)}\n`, {
        encoding: "utf-8",
        mode: 0o600,
      });
      try { this.admitWrite?.(); chmodSync(markerPath, 0o600); } catch {  }
    } catch {
      /* The quarantined ciphertext is the critical forensic artifact. */
    }
  }

  read(
    name: string,
    maxBytes = DEFAULT_SECRET_READ_MAX_BYTES,
  ): string | null {
    this.requireOpen();
    assertSecretReadLimit(maxBytes);
    const p = this.path(name);
    const legacy = this.legacyValues.get(name);
    const stored = this.readStored(p, safeStorageFileLimit(maxBytes));
    if (stored === null) return null;
    if (legacy !== undefined && stored.startsWith(SAFE_STORAGE_SECRET_PREFIX)) {
      assertSecretValueWithinLimit(legacy, maxBytes);
      return legacy;
    }
    if (stored.startsWith(SAFE_STORAGE_SECRET_PREFIX)) {
      // Pre-envelope entries are re-encrypted at open; one appearing later is never destroyed.
      throw new Error("Stored secret could not be decrypted");
    }
    if (!stored.startsWith(SAFE_STORAGE_ENVELOPE_PREFIX)) {
      if (this.unreadablePolicy === "reject") throw new Error("Secret ciphertext has an unsupported encryption format");
      this.quarantineUnreadableSecret(name, p, "invalid-prefix");
      return null;
    }
    let value: string;
    try {
      value = this.openSealed(name, stored);
    } catch (err) {
      if (this.unreadablePolicy === "reject" || this.access === "existing-read-only") {
        throw new Error("Stored secret could not be decrypted");
      }
      this.quarantineUnreadableSecret(name, p, "decrypt-failed", err);
      return null;
    }
    assertSecretValueWithinLimit(value, maxBytes);
    return value;
  }

  private assertWritable(name: string): void {
    if (this.access === "existing-read-only") {
      throw new Error("secret authority store is read-only");
    }
    this.requireOpen();
    if (this.unreadablePolicy === "reject") this.read(name);
  }

  createIfAbsent(name: string, value: string): Promise<boolean> {
    const path = this.path(name);
    return withInProcessFileQueue(path, () => {
      this.assertWritable(name);
      return withSecretWrite(this.dir, path, this.admitWrite, () =>
        createUtf8FileAtomicIf(path, this.seal(name, value), () => true));
    });
  }

  async write(name: string, value: string, validate?: () => void, committed?: () => void): Promise<void> {
    const path = this.path(name);
    await withInProcessFileQueue(path, async () => {
      this.assertWritable(name);
      const before = this.readStored(path, MAX_SAFE_STORAGE_FILE_BYTES);
      await withSecretWrite(this.dir, path, this.admitWrite, () =>
        replaceUtf8FileAtomicIf(path, this.seal(name, value), () => {
          this.admitWrite?.();
          if (this.readStored(path, MAX_SAFE_STORAGE_FILE_BYTES) !== before) throw new Error("Secret changed during write");
          validate?.();
          return true;
        }, PRIVATE_FILE_MODE, undefined, committed));
    });
  }
}

export class MemorySecretStore implements SecretStore {
  private readonly map = new Map<string, string>();
  read(
    name: string,
    maxBytes = DEFAULT_SECRET_READ_MAX_BYTES,
  ): string | null {
    assertSecretReadLimit(maxBytes);
    const value = this.map.get(name);
    if (value === undefined) return null;
    assertSecretValueWithinLimit(value, maxBytes);
    return value;
  }
  async write(name: string, value: string, validate?: () => void, committed?: () => void): Promise<void> {
    validate?.();
    this.map.set(name, value);
    committed?.();
  }
}
