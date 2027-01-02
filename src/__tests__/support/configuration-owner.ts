import { resolve } from "node:path";
import { afterEach, beforeAll, beforeEach, expect, vi } from "vitest";
import { useTempPaths } from "../test-helpers.js";
import { configureHostResources } from "../../main/host-resources.js";
import { aveHome, ensureAveHomePrivate } from "../../shared/ave-home.js";
import { migrateAveHomeConfiguration } from "../../shared/ave-home-configuration.js";
import { setAveHomeConfigurationOwner } from "../../shared/ave-home-configuration-access.js";

export function useConfigurationOwner(): void {
  beforeAll(() => configureHostResources({ resourcePath: resolve("resources"), isPackaged: false }));
  beforeEach(() => setAveHomeConfigurationOwner({ hasSingleInstanceLock: () => true }));
  afterEach(() => setAveHomeConfigurationOwner(undefined));
}

/** The owner of a new home that is made private and has its `config/`, as every start leaves it before anything saves settings.
 * The home gets its own folder: one that exists already may have the rights of the folder above it. */
export function usePreparedConfigurationHome(): void {
  const freshHome = useTempPaths("prepared-home-", ".ave");
  useConfigurationOwner();
  beforeEach(() => {
    vi.stubEnv("AVE_HOME", freshHome());
    const privacy = ensureAveHomePrivate(aveHome());
    expect(privacy.enforcement).not.toBe("none");
    migrateAveHomeConfiguration(aveHome(), privacy);
  });
  afterEach(() => vi.unstubAllEnvs());
}
