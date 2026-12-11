import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";

/**
 * Point the runtime floor at a cache of the caller's own until the returned function restores it. A test that plants
 * files at the floor and removes them needs this: the run's shared floor holds the live roots of other test files,
 * and on Windows it is the one root the run's set-up published by identity (`config/vitest.globalSetup.ts`), which
 * every later file in the run is refused once it is removed and made again.
 */
export function useOwnRuntimeCache(label: string): () => void {
  const shared = process.env.AVE_TEST_SANDBOX_BASE;
  if (shared === undefined) throw new Error("the test run sets AVE_TEST_SANDBOX_BASE");
  const own = mkdtempSync(join(shared, `${label}-`));
  process.env.AVE_TEST_SANDBOX_BASE = own;
  return () => {
    process.env.AVE_TEST_SANDBOX_BASE = shared;
    rmSync(own, { recursive: true, force: true });
  };
}
