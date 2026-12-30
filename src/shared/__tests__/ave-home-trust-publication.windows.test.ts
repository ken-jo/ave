import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerAveHomeTrustFixture } from "./ave-home-trust-fixture.js";
import { ensureAveHomePrivate, requireAveHomeEffectSeal, setAveHomePrivacyAtBoot, win32SystemBinary } from "../ave-home.js";
import { readAveHomeConfigurationFile, setAveHomeConfigurationOwner } from "../ave-home-configuration-access.js";
import { batchAveHomeInputWrites, writeAveHomeInputFileSync } from "../ave-home-trust.js";
import * as effects from "../windows-home-effect.js";
import { writeAveHomeAuthorityFileAsync } from "../ave-home-authority.js";
import * as facts from "../windows-path-facts.js";

const { home, boot, manifest, manifestKey } = registerAveHomeTrustFixture();

function sealed() {
  const root = home();
  boot(root);
  const privacy = ensureAveHomePrivate(root);
  expect(privacy.enforcement).toBe("win32-dacl");
  setAveHomePrivacyAtBoot(privacy);
  requireAveHomeEffectSeal();
  const settings = join(root, "settings.json");
  const target = join(root, "AGENTS.md");
  readAveHomeConfigurationFile(settings);
  return { root, target, settings };
}

afterEach(() => { vi.restoreAllMocks(); });

describe.runIf(process.platform === "win32")("sealed trust publication", () => {
  it("rechecks a sibling change, persists intent and completion, and reads settings without a synchronous helper", async () => {
    const { root, settings, target } = sealed();
    const wait = vi.spyOn(Atomics, "wait");
    const helper = vi.spyOn(facts, "readWindowsDacls");
    mkdirSync(join(root, "other"));
    writeAveHomeInputFileSync(target, "# first", { flag: "wx" });
    const key = manifestKey("AGENTS.md");
    const first = manifest(root).entries[key];
    expect(first?.current).toBeTruthy();
    expect(first?.pendingWrite).toBeUndefined();
    await writeAveHomeAuthorityFileAsync(target, "# second");
    const second = manifest(root).entries[key];
    expect(second?.current).toBeTruthy();
    expect(second?.current).not.toBe(first?.current);
    expect(second?.pendingWrite).toBeUndefined();
    expect(readFileSync(target, "utf8")).toBe("# second");
    expect(readAveHomeConfigurationFile(settings)?.toString()).toBe("{}\n");
    expect(helper).not.toHaveBeenCalled();
    expect(wait).not.toHaveBeenCalled();
  });

  it.each(["owner", "ACL", "junction"])("never renews the publication after a changed %s", async change => {
    const { root, target } = sealed();
    const before = manifest(root);
    mkdirSync(join(root, "other"));
    const config = join(root, "config");
    const moved = join(root, "moved");
    if (change === "owner") setAveHomeConfigurationOwner(undefined);
    if (change === "ACL") execFileSync(win32SystemBinary("icacls"), [root, "/grant", "*S-1-1-0:R", "/q"], { windowsHide: true, stdio: "pipe" });
    if (change === "junction") {
      renameSync(config, moved);
      symlinkSync(moved, config, "junction");
    }
    await expect(async () => writeAveHomeAuthorityFileAsync(target, "# denied")).rejects.toThrow();
    expect(manifest(root)).toEqual(before);
  });

  it("does not renew an old file proof after a separate writer replaces settings", () => {
    const { root, settings } = sealed();
    const file = join(root, "config", "settings.json");
    mkdirSync(join(root, "other"));
    renameSync(file, `${file}.original`);
    writeFileSync(file, '{"other":true}');
    const helper = vi.spyOn(facts, "readWindowsDacls");
    expect(readAveHomeConfigurationFile(settings)?.toString()).toBe('{"other":true}');
    expect(helper).toHaveBeenCalled();
  });

  it("requires full verification when the native group differs from the certified group", () => {
    const { root, settings } = sealed();
    mkdirSync(join(root, "sibling"));
    const acquire = effects.acquireWindowsHomeRoot;
    const held = vi.spyOn(effects, "acquireWindowsHomeRoot").mockImplementation((...args) => {
      const result = acquire(...args);
      return result && { ...result, dacl: { ...result.dacl, group: "S-1-0-0" } };
    });
    const helper = vi.spyOn(facts, "readWindowsDacls");
    expect(readAveHomeConfigurationFile(settings)?.toString()).toBe("{}\n");
    expect(held).toHaveBeenCalled();
    expect(helper).toHaveBeenCalled();
  });

  it.each([false, true])("inspects a cold batch asynchronously before writing (owner changed=%s)", async changed => {
    const { root, target } = sealed();
    writeFileSync(join(root, "config", "sibling"), "changed");
    const before = manifest(root);
    const read = facts.readWindowsBootDacls;
    const inspection = vi.spyOn(facts, "readWindowsBootDacls").mockImplementationOnce(async (...args) => {
      const rows = await read(...args);
      if (changed) setAveHomeConfigurationOwner({ hasSingleInstanceLock: () => true });
      return rows;
    });
    const wait = vi.spyOn(Atomics, "wait");
    const batch = vi.fn(() => writeAveHomeInputFileSync(target, "# batch", { flag: "wx" }));
    const pending = batchAveHomeInputWrites(batch);
    expect(batch).not.toHaveBeenCalled();
    if (changed) {
      await expect(pending).rejects.toThrow();
      expect(batch).not.toHaveBeenCalled();
      expect(manifest(root)).toEqual(before);
    } else {
      await pending;
      expect(batch).toHaveBeenCalledOnce();
      expect(manifest(root).entries[manifestKey("AGENTS.md")]?.current).toBeTruthy();
    }
    expect(inspection).toHaveBeenCalled();
    expect(wait).not.toHaveBeenCalled();
  });
});
