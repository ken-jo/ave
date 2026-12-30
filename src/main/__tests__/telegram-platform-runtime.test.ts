import { createHmac } from "node:crypto";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ELECTRON_DECRYPT_FAILED_MESSAGE,
  MemorySecretStore,
  SafeStorageSecretStore,
  type SafeStorageLike,
  type SecretStore,
} from "../../lib/protected-secret-store.js";
import {
  createTelegramActorDigester,
  ensureTelegramPlatformActorSecret,
  TELEGRAM_PLATFORM_ACTOR_SECRET_NAME,
} from "../telegram-platform-runtime.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { unavailableSecretEncryption } from "../../__tests__/support/host-runtime.js";

const OWNER_ID = "123456789";
const BOT_FINGERPRINT = "a".repeat(64);

describe("Telegram platform actor secret", () => {
  it("persists only a random actor secret, never any Telegram plaintext", async () => {
    const secrets = new RecordingSecretStore();
    await ensureTelegramPlatformActorSecret(secrets);

    expect([...secrets.values.keys()]).toEqual([TELEGRAM_PLATFORM_ACTOR_SECRET_NAME]);
    const persisted = [...secrets.values.values()].join("\n");
    expect(persisted).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(persisted).not.toContain(BOT_FINGERPRINT);
  });

  it("rejects a stored actor secret that decrypts to the wrong shape", async () => {
    const secrets = new MemorySecretStore();
    await secrets.write(TELEGRAM_PLATFORM_ACTOR_SECRET_NAME, "short");
    await expect(ensureTelegramPlatformActorSecret(secrets)).rejects.toThrow(
      "telegram-platform-runtime-actor-secret-invalid",
    );
  });
});

// Use the real encrypted secret store with a throwing decryptor to model keychain reset or machine restore; an in-memory store cannot expose rotation.
describe("actor key rotation", () => {
  let directories: string[] = [];

  afterEach(async () => {
    for (const directory of directories) await cleanupTmpDir(directory);
    directories = [];
  });

  // Breaking decryption reopens the store as the next boot would, since that open unwraps the data key and is where the loss surfaces.
  async function encryptedSecrets(): Promise<{
    readonly store: SecretStore;
    readonly dir: string;
    breakDecryption: () => Promise<void>;
  }> {
    const dir = mkdtempSync(join(tmpdir(), "ave-telegram-actor-secret-"));
    directories.push(dir);
    const state = { broken: false };
    const encryption: SafeStorageLike = {
      isAsyncEncryptionAvailable: async () => true,
      encryptStringAsync: async (value: string) => Buffer.from(`enc:${value}`, "utf8"),
      decryptStringAsync: async (value: Buffer) => {
        if (state.broken) throw new Error(ELECTRON_DECRYPT_FAILED_MESSAGE);
        return { shouldReEncrypt: false, result: value.toString("utf8").replace(/^enc:/, "") };
      },
    };
    let store: SecretStore = await SafeStorageSecretStore.open(encryption, dir);
    return {
      get store() {
        return store;
      },
      dir,
      breakDecryption: async () => {
        state.broken = true;
        store = await SafeStorageSecretStore.open(encryption, dir);
      },
    };
  }

  const digesterOver = (secretStore: SecretStore) =>
    createTelegramActorDigester({ encryption: unavailableSecretEncryption, botFingerprint: BOT_FINGERPRINT, secretStore });

  it("returns a single persisted actor identity to concurrent creators", async () => {
    const { store } = await encryptedSecrets();
    const identities = await Promise.all(Array.from({ length: 8 }, () => ensureTelegramPlatformActorSecret(store)));
    expect(new Set(identities).size).toBe(1);
    expect(store.read(TELEGRAM_PLATFORM_ACTOR_SECRET_NAME, 128)).toBe(identities[0]);
  });

  it("mints a fresh secret when the stored one can no longer be decrypted", async () => {
    const secrets = await encryptedSecrets();
    const first = await ensureTelegramPlatformActorSecret(secrets.store);
    // Positive control: while the ciphertext is readable the key is stable, so the change below is the broken decryption and nothing else.
    expect(await ensureTelegramPlatformActorSecret(secrets.store)).toBe(first);

    await secrets.breakDecryption();
    const second = await ensureTelegramPlatformActorSecret(secrets.store);

    expect(second).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(second).not.toBe(first);
    // Quarantined, not deleted: the unreadable ciphertext is the evidence.
    expect(readdirSync(secrets.dir).some((name) => name.includes("quarantined"))).toBe(true);
  });

  it("renames every actor when the key rotates, so a stored pairing digest stops matching", async () => {
    const secrets = await encryptedSecrets();
    const before = await digesterOver(secrets.store);
    const pairedActorDigest = before.digestFor(OWNER_ID);
    expect(pairedActorDigest).toMatch(/^[a-f0-9]{64}$/);

    // Positive control: a second digester over the same readable key answers identically, which is what makes a persisted pairing usable at all.
    const same = await digesterOver(secrets.store);
    expect(same.actorKeyDigest).toBe(before.actorKeyDigest);
    expect(same.digestFor(OWNER_ID)).toBe(pairedActorDigest);

    await secrets.breakDecryption();
    const after = await digesterOver(secrets.store);

    expect(after.actorKeyDigest).not.toBe(before.actorKeyDigest);
    expect(after.digestFor(OWNER_ID)).not.toBe(pairedActorDigest);
  });

  it("names the key with a digest that is neither the key nor any other derivation of it", async () => {
    const secrets = await encryptedSecrets();
    const actorSecret = await ensureTelegramPlatformActorSecret(secrets.store);
    const digester = await digesterOver(secrets.store);

    expect(digester.actorKeyDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(digester.actorKeyDigest).not.toContain(actorSecret);
    // Pins the domain string: this mirror is the only other copy of it.
    expect(digester.actorKeyDigest).toBe(
      createHmac("sha256", actorSecret)
        .update("ave/telegram-platform-bridge/actor-key/v1\0", "utf8")
        .digest("hex"),
    );
    // Same key, different domain — the two must not be interchangeable.
    expect(digester.actorKeyDigest).not.toBe(digester.digestFor(OWNER_ID));
    expect(digester.digestFor("not-a-telegram-id")).toBeNull();
  });
});

class RecordingSecretStore implements SecretStore {
  readonly values = new Map<string, string>();

  read(name: string, maxBytes: number): string | null {
    void maxBytes;
    return this.values.get(name) ?? null;
  }

  async write(name: string, value: string): Promise<void> {
    this.values.set(name, value);
  }
}
