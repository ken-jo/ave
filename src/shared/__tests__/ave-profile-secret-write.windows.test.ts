import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SecretDocumentStore, type SecretEncryption } from "../../data/secret-document-store.js";
import { registerAveHomeTrustFixture } from "./ave-home-trust-fixture.js";
import { ensureAveHomePrivate, requireAveHomeEffectSeal, setAveHomePrivacyAtBoot, win32SystemBinary } from "../ave-home.js";
import { setAveHomeConfigurationOwner } from "../ave-home-configuration-access.js";
import * as facts from "../windows-path-facts.js";

const { home, boot } = registerAveHomeTrustFixture();

function fixture(interrupt?: (path: string, root: string) => void) {
  const root = home();
  boot(root);
  const privacy = ensureAveHomePrivate(root);
  expect(privacy.enforcement).toBe("win32-dacl");
  setAveHomePrivacyAtBoot(privacy);
  requireAveHomeEffectSeal();
  const profile = join(dirname(root), "external", "profile");
  mkdirSync(profile, { recursive: true });
  const path = join(profile, "ave-secrets.json");
  const encryption: SecretEncryption = {
    isAsyncEncryptionAvailable: async () => true,
    getSelectedStorageBackend: () => "gnome_libsecret",
    encryptStringAsync: async value => {
      await Promise.resolve();
      interrupt?.(path, root);
      return Buffer.from(`sealed:${value}`);
    },
    decryptStringAsync: async value => ({ result: value.toString().slice(7), shouldReEncrypt: false }),
  };
  const changed = vi.fn();
  const store = new SecretDocumentStore({ path, policy: "packaged", encryption, onCommittedSecretsChanged: changed });
  return { root, profile, path, store, changed };
}

afterEach(() => { vi.restoreAllMocks(); });

describe.runIf(process.platform === "win32")("Windows profile secret operation owner", () => {
  it("creates and updates under the live profile chain without synchronous path helpers", async () => {
    const { store, changed } = fixture();
    const waits = vi.spyOn(Atomics, "wait");
    const syncPins = vi.spyOn(facts, "pinWindowsPaths");
    const syncDacls = vi.spyOn(facts, "readWindowsDacls");
    const inventory = vi.spyOn(facts, "readWindowsBootDacls");
    for (let i = 0; i < 4; ++i) {
      await store.set("alpha", `fixture-${i}`);
      expect(changed).toHaveBeenCalledTimes(i + 1);
      expect(await store.get("alpha")).toBe(`fixture-${i}`);
    }
    expect(inventory).toHaveBeenCalled();
    expect(syncPins).not.toHaveBeenCalled();
    expect(syncDacls).not.toHaveBeenCalled();
    expect(waits).not.toHaveBeenCalled();
  });

  it.each(["owner", "ACL", "document"])("rejects a changed %s after encryption began", async change => {
    let interrupted = false;
    const { store, path, changed } = fixture((target, root) => {
      if (change === "owner") setAveHomeConfigurationOwner({ hasSingleInstanceLock: () => true });
      if (change === "ACL") execFileSync(win32SystemBinary("icacls"), [root, "/grant", "*S-1-1-0:R", "/q"], { windowsHide: true, stdio: "pipe" });
      if (change === "document") writeFileSync(target, "concurrent");
      interrupted = true;
    });
    await expect(store.set("alpha", "fixture")).rejects.toThrow();
    expect(interrupted).toBe(true);
    expect(changed).not.toHaveBeenCalled();
    if (change === "document") expect(readFileSync(path, "utf8")).toBe("concurrent");
    else expect(existsSync(path)).toBe(false);
  });

  it.each(["junction", "replaced parent"])("does not admit a %s substituted during inspection", async change => {
    const { store, profile, path, changed } = fixture();
    const original = facts.readWindowsBootDacls;
    let moved = false;
    vi.spyOn(facts, "readWindowsBootDacls").mockImplementationOnce(async (...args) => {
      const result = await original(...args);
      if (change === "junction") {
        renameSync(profile, `${profile}.old`);
        symlinkSync(`${profile}.old`, profile, "junction");
      } else {
        const parent = dirname(profile);
        renameSync(parent, `${parent}.old`);
        mkdirSync(parent);
        renameSync(join(`${parent}.old`, "profile"), profile);
      }
      moved = true;
      return result;
    });
    await expect(store.set("alpha", "fixture")).rejects.toThrow();
    expect(moved).toBe(true);
    expect(changed).not.toHaveBeenCalled();
    expect(existsSync(path)).toBe(false);
  });
});
