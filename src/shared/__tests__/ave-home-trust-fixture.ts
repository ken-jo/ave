import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, expect, vi } from "vitest";
import { useConfigurationOwner as registerConfigurationOwner } from "../../__tests__/support/configuration-owner.js";
import { setFixtureOwner } from "../../__tests__/support/fixture-owner.js";
import { useTempPaths as registerTempPaths } from "../../__tests__/test-helpers.js";
import { _resetAveHomePrivacyForTest, ensureAveHomePrivate } from "../ave-home.js";
import { setAveHomeConfigurationOwner } from "../ave-home-configuration-access.js";
import { migrateAveHomeConfiguration } from "../ave-home-configuration.js";
import { _resetAveHomeTrustForTest, evaluateAveHomeTrustAtBoot } from "../ave-home-trust.js";

export const SERVERS = JSON.stringify({
  servers: [{ name: "files", command: "/opt/tools/mcp-files --token secret-arg", env: { TOKEN: "env-secret" } }],
});

export function registerAveHomeTrustFixture() {
  registerConfigurationOwner();
  const paths = registerTempPaths("ave-home-trust-", ".ave");

  afterEach(() => {
    _resetAveHomeTrustForTest();
    _resetAveHomePrivacyForTest();
    setAveHomeConfigurationOwner({ hasSingleInstanceLock: () => true });
    vi.unstubAllEnvs();
  });

  function home(): string {
    const dir = paths();
    setFixtureOwner(dirname(dir));
    expect(ensureAveHomePrivate(dir).enforcement).not.toBe("none");
    vi.stubEnv("AVE_HOME", dir);
    return dir;
  }

  function put(dir: string, rel: string, bytes: string): string {
    const path = join(dir, ...rel.split("/"));
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, bytes);
    return path;
  }

  function boot(dir: string): ReturnType<typeof evaluateAveHomeTrustAtBoot> {
    _resetAveHomeTrustForTest();
    _resetAveHomePrivacyForTest();
    const privacy = ensureAveHomePrivate(dir);
    migrateAveHomeConfiguration(dir, privacy);
    return evaluateAveHomeTrustAtBoot(dir, privacy.enforcement === "win32-dacl" ? privacy.staleScan : undefined);
  }

  function bootWithScan(dir: string, scan: Parameters<typeof evaluateAveHomeTrustAtBoot>[1]): ReturnType<typeof evaluateAveHomeTrustAtBoot> {
    _resetAveHomeTrustForTest();
    _resetAveHomePrivacyForTest();
    migrateAveHomeConfiguration(dir, ensureAveHomePrivate(dir));
    return evaluateAveHomeTrustAtBoot(dir, scan);
  }

  function manifestKey(rel: string): string {
    return process.platform === "win32" ? rel.toLowerCase() : rel;
  }

  function manifest(dir: string): { state: string; entries: Record<string, { current?: string; pendingWrite?: string }> } {
    return JSON.parse(readFileSync(join(dir, "config", ".ave-trust-manifest.json"), "utf8"));
  }

  return { paths, home, put, boot, bootWithScan, manifestKey, manifest };
}
