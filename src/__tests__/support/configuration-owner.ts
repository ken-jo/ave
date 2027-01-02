import { resolve } from "node:path";
import { afterEach, beforeAll, beforeEach, expect } from "vitest";
import { configureHostResources } from "../../main/host-resources.js";
import { aveHome, ensureAveHomePrivate } from "../../shared/ave-home.js";
import { migrateAveHomeConfiguration } from "../../shared/ave-home-configuration.js";
import { setAveHomeConfigurationOwner } from "../../shared/ave-home-configuration-access.js";

export function useConfigurationOwner(): void {
  beforeAll(() => configureHostResources({ resourcePath: resolve("resources"), isPackaged: false }));
  beforeEach(() => setAveHomeConfigurationOwner({ hasSingleInstanceLock: () => true }));
  afterEach(() => setAveHomeConfigurationOwner(undefined));
}

/** The owner of a home that is made private and has its `config/`, as every start leaves it before anything saves settings.
 * A suite that picks its own AVE_HOME does so in a hook registered before this one. */
export function usePreparedConfigurationHome(): void {
  useConfigurationOwner();
  beforeEach(() => {
    const privacy = ensureAveHomePrivate(aveHome());
    expect(privacy.enforcement).not.toBe("none");
    migrateAveHomeConfiguration(aveHome(), privacy);
  });
}
