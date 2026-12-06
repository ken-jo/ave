import type { SecretEncryption } from "../../data/secret-document-store.js";

export const repairTestEncryption: SecretEncryption = {
  isAsyncEncryptionAvailable: async () => true,
  getSelectedStorageBackend: () => "gnome_libsecret",
  encryptStringAsync: async (value) => Buffer.from(value, "utf8"),
  decryptStringAsync: async (bytes) => ({ result: bytes.toString("utf8"), shouldReEncrypt: false }),
};
