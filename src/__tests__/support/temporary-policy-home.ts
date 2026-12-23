import { mkdtempSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, vi } from "vitest";
import * as policyHome from "../../shared/policy-home.js";
import { cleanupTmpDir } from "./tmp-dir-teardown.js";

/**
 * Anchors the path policy at an empty home for every test of the file on Windows, where the policy lists `.ave` under each home of the account.
 * With the real home, a file that another process adds or removes there during the listing refuses the call under test. Returns the home the policy uses.
 */
export function withTemporaryPolicyHome(): string {
  if (process.platform !== "win32") return homedir();
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), "ave-policy-home-")));
  beforeEach(() => { vi.spyOn(policyHome, "policyHomeAnchors").mockReturnValue([home]); });
  afterAll(() => cleanupTmpDir(home));
  return home;
}
