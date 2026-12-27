import { useConfigurationOwner } from "../../__tests__/support/configuration-owner.js";

useConfigurationOwner();

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const reads = vi.hoisted(() => ({ count: 0 }));
const pins = vi.hoisted(() => ({ count: 0, fail: false }));
vi.mock("../../shared/ave-home-configuration-access.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../shared/ave-home-configuration-access.js")>();
  return {
    ...actual,
    readAveHomeConfigurationFile: (path: string) => {
      reads.count += 1;
      return actual.readAveHomeConfigurationFile(path);
    },
    readAveHomeConfigurationFileOrAbsence: (path: string) => {
      reads.count += 1;
      return actual.readAveHomeConfigurationFileOrAbsence(path);
    },
  };
});
vi.mock("../../shared/windows-path-facts.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../shared/windows-path-facts.js")>();
  return {
    ...actual,
    pinWindowsPaths: (...args: Parameters<typeof actual.pinWindowsPaths>) => {
      pins.count += 1;
      if (pins.fail) throw new Error("pin failed");
      return actual.pinWindowsPaths(...args);
    },
  };
});

const { lstatSync, mkdirSync, mkdtempSync, renameSync, symlinkSync, writeFileSync } = await import("node:fs");
const { tmpdir } = await import("node:os");
const { join } = await import("node:path");
const { cleanupTmpDir } = await import("../../__tests__/support/tmp-dir-teardown.js");
const { SecretDocumentStore } = await import("../secret-document-store.js");
type SecretEncryption = import("../secret-document-store.js").SecretEncryption;

function encryption(): SecretEncryption & { decryptStringAsync: ReturnType<typeof vi.fn> } {
  return {
    isAsyncEncryptionAvailable: async () => true,
    getSelectedStorageBackend: () => "gnome_libsecret",
    encryptStringAsync: async (value) => Buffer.from(`sealed:${value}`, "utf-8"),
    decryptStringAsync: vi.fn(async (value: Buffer) => ({ shouldReEncrypt: false, result: value.toString("utf-8").slice(7) })),
  };
}

describe("SecretDocumentStore committed-document reads", () => {
  let root: string;
  let path: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "ave-secret-read-cache-"));
    path = join(root, "ave-secrets.json");
    reads.count = 0;
    pins.count = 0;
    pins.fail = false;
  });

  afterEach(async () => {
    await cleanupTmpDir(root);
  });

  it("parses an unchanged document once across repeated reads", async () => {
    const store = new SecretDocumentStore({ path, policy: "packaged", encryption: encryption() });
    await store.set("alpha", "fixture-value");
    reads.count = 0;
    expect(await store.get("alpha")).toBe("fixture-value");
    expect(await store.has("alpha")).toBe(true);
    expect(await store.get("alpha")).toBe("fixture-value");
    expect(await store.get("missing")).toBeNull();
    expect(reads.count).toBe(1);
  });

  it("answers several keys from one read, each as get would", async () => {
    const writer = new SecretDocumentStore({ path, policy: "packaged", encryption: encryption() });
    await writer.set("alpha", "first");
    await writer.set("beta", "second");
    const store = new SecretDocumentStore({ path, policy: "packaged", encryption: encryption() });
    reads.count = 0;
    expect(await store.getMany(["alpha", "missing", "beta"])).toEqual(new Map([["alpha", "first"], ["missing", null], ["beta", "second"]]));
    expect(reads.count).toBe(1);
    for (const key of ["alpha", "missing", "beta"]) expect(await store.getMany([key])).toEqual(new Map([[key, await store.get(key)]]));
  });

  it("checks candidate names in one document without decrypting or retaining a result across calls", async () => {
    const enc = encryption();
    const store = new SecretDocumentStore({ path, policy: "packaged", encryption: enc });
    const writer = new SecretDocumentStore({ path, policy: "packaged", encryption: enc });
    const keys = ["missing", "beta"];
    expect(store.storedCandidates(keys)).toEqual([]);
    await writer.set("beta", "fixture-value");
    reads.count = 0;
    expect(store.storedCandidates(keys)).toEqual(["beta"]);
    expect(reads.count).toBe(1);
    expect(enc.decryptStringAsync).not.toHaveBeenCalled();
    await writer.delete("beta");
    expect(store.storedCandidates(keys)).toEqual([]);
    writeFileSync(path, "{");
    expect(() => store.storedCandidates(keys)).toThrow();
  });

  it("refuses an incompatible document even for an absent candidate", async () => {
    const writer = new SecretDocumentStore({ path, policy: "packaged", encryption: encryption() });
    await writer.set("alpha", "fixture-value");
    const store = new SecretDocumentStore({
      path, policy: "packaged", encryption: { ...encryption(), getSelectedStorageBackend: () => "external_key" },
    });
    expect(() => store.storedCandidates(["beta"])).toThrow("different encryption backend");
  });

  it("still decrypts on every get rather than retaining plaintext", async () => {
    const enc = encryption();
    const store = new SecretDocumentStore({ path, policy: "packaged", encryption: enc });
    await store.set("alpha", "fixture-value");
    await store.get("alpha");
    await store.get("alpha");
    expect(enc.decryptStringAsync).toHaveBeenCalledTimes(2);
  });

  it("observes its own writes and another writer's committed document", async () => {
    const store = new SecretDocumentStore({ path, policy: "packaged", encryption: encryption() });
    const other = new SecretDocumentStore({ path, policy: "packaged", encryption: encryption() });
    await store.set("alpha", "first");
    expect(await store.get("alpha")).toBe("first");
    await store.set("alpha", "second");
    expect(await store.get("alpha")).toBe("second");
    await other.set("alpha", "third");
    expect(await store.get("alpha")).toBe("third");
    await other.delete("alpha");
    expect(await store.get("alpha")).toBeNull();
    expect(await store.has("alpha")).toBe(false);
  });

  it("stops reporting a credential as present once it fails to decrypt, until it is saved again", async () => {
    const enc = encryption();
    const store = new SecretDocumentStore({ path, policy: "packaged", encryption: enc });
    await store.set("alpha", "fixture-value");
    expect(await store.has("alpha")).toBe(true);

    // The keychain was reset: the stored ciphertext no longer decrypts.
    enc.decryptStringAsync.mockRejectedValueOnce(new Error("keychain reset"));
    await expect(store.get("alpha")).rejects.toThrow();
    expect(await store.has("alpha")).toBe(false);

    await store.set("alpha", "fresh-value");
    expect(await store.has("alpha")).toBe(true);
    expect(await store.get("alpha")).toBe("fresh-value");
  });
});

describe.runIf(process.platform === "win32")("SecretDocumentStore verified-absent reads", () => {
  let root: string;
  let path: string;
  const cleanup: string[] = [];

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "ave-secret-absent-"));
    path = join(root, "ave-secrets.json");
    cleanup.push(root);
    reads.count = 0;
    pins.count = 0;
    pins.fail = false;
  });

  afterEach(async () => {
    pins.fail = false;
    for (const directory of cleanup.splice(0)) await cleanupTmpDir(directory);
  });

  // Multiple creations can share one Windows timestamp. Establish the changed
  // directory stamp before testing the store, without retrying the store call.
  async function changeParentStamp() {
    const stamp = () => lstatSync(root, { bigint: true }).ctimeNs;
    const before = stamp();
    let next = 0;
    await vi.waitFor(() => {
      writeFileSync(join(root, `sibling-${next++}.txt`), "x", { flag: "wx" });
      expect(stamp()).not.toBe(before);
    });
  }

  it("pins an absent document in one read, then serves repeated get/has without pinning", async () => {
    const store = new SecretDocumentStore({ path, policy: "packaged", encryption: encryption() });
    for (let index = 0; index < 51; index++) {
      if (index % 2 === 0) expect(await store.get(`key-${index}`)).toBeNull();
      else expect(await store.has(`key-${index}`)).toBe(false);
    }
    expect(reads.count).toBe(1);
    // One full read: the reader's two existence probes of the same path.
    expect(pins.count).toBe(2);
  });

  it("re-pins once the parent directory is replaced", async () => {
    const store = new SecretDocumentStore({ path, policy: "packaged", encryption: encryption() });
    expect(await store.get("alpha")).toBeNull();
    const pinned = pins.count;
    const moved = `${root}-moved`;
    renameSync(root, moved);
    cleanup.push(moved);
    mkdirSync(root);
    expect(await store.get("alpha")).toBeNull();
    expect(reads.count).toBe(2);
    expect(pins.count).toBeGreaterThan(pinned);
  });

  it("refuses, as an uncached read does, once an ancestor above the parent becomes a junction", async () => {
    const nested = join(root, "outer", "inner", "ave-secrets.json");
    mkdirSync(join(root, "outer", "inner"), { recursive: true });
    const store = new SecretDocumentStore({ path: nested, policy: "packaged", encryption: encryption() });
    expect(await store.get("alpha")).toBeNull();
    expect(await store.get("alpha")).toBeNull();
    expect(reads.count).toBe(1);
    renameSync(join(root, "outer"), join(root, "outer-real"));
    symlinkSync(join(root, "outer-real"), join(root, "outer"), "junction");
    const fresh = new SecretDocumentStore({ path: nested, policy: "packaged", encryption: encryption() });
    await expect(fresh.get("alpha")).rejects.toThrow();
    await expect(store.get("alpha")).rejects.toThrow();
  });

  it("re-pins once an entry is created beside the document", async () => {
    const store = new SecretDocumentStore({ path, policy: "packaged", encryption: encryption() });
    expect(await store.get("alpha")).toBeNull();
    await changeParentStamp();
    expect(await store.get("alpha")).toBeNull();
    expect(reads.count).toBe(2);
  });

  it("reads the document the app writes after a cached absence", async () => {
    const store = new SecretDocumentStore({ path, policy: "packaged", encryption: encryption() });
    const other = new SecretDocumentStore({ path, policy: "packaged", encryption: encryption() });
    expect(await store.get("alpha")).toBeNull();
    expect(await other.get("beta")).toBeNull();
    await store.set("alpha", "fixture-value");
    expect(await store.get("alpha")).toBe("fixture-value");
    await other.set("beta", "other-value");
    expect(await store.has("beta")).toBe(true);
    expect(await store.get("beta")).toBe("other-value");
  });

  it("never serves a failed pin as absent", async () => {
    const store = new SecretDocumentStore({ path, policy: "packaged", encryption: encryption() });
    pins.fail = true;
    await expect(store.get("alpha")).rejects.toThrow();
    pins.fail = false;
    const before = pins.count;
    expect(await store.get("alpha")).toBeNull();
    expect(pins.count).toBeGreaterThan(before);

    await changeParentStamp();
    pins.fail = true;
    await expect(store.get("alpha")).rejects.toThrow();
    await expect(store.has("alpha")).rejects.toThrow();
    pins.fail = false;
    const healed = pins.count;
    expect(await store.get("alpha")).toBeNull();
    expect(pins.count).toBeGreaterThan(healed);
  });
});
