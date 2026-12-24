import { existsSync } from "node:fs";
import { join } from "node:path";
import type { SecretEncryption } from "../data/secret-document-store.js";
import { aveHome } from "../shared/ave-home.js";
import { SAFE_STORAGE_ENTRY_SUFFIX, SafeStorageSecretStore, type SecretStore } from "./protected-secret-store.js";

/** Unreadable external authority must never mint a new identity. */
export async function createHostSecretStore(encryption: SecretEncryption, dir?: string): Promise<SecretStore> {
  return SafeStorageSecretStore.open(
    encryption,
    dir,
    encryption.getSelectedStorageBackend() === "external_key" ? "reject" : "quarantine",
    "read-write",
    isLiveSecret,
  );
}

/** Whether the entry is stored, without opening the store: that would create its key. */
export function hasHostSecret(name: string): boolean {
  return existsSync(join(aveHome(), "secrets", `${name}${SAFE_STORAGE_ENTRY_SUFFIX}`));
}

function isLiveSecret(name: string): boolean {
  return name !== "audit-hmac.key" &&
    name !== "rationale-invocation-journal-head-v1" &&
    !name.startsWith("audit-seal-") &&
    !name.startsWith("rationale-audit-checkpoint-") &&
    !name.startsWith("rationale-invocation-journal-checkpoint-v1-");
}
