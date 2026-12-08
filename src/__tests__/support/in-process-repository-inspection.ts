import { vi } from "vitest";
import type { AuthorizeGitCommonDirectory } from "../../permissions/rules/git-repository-inspection-client.js";

/**
 * Test double for git-repository-inspection-client.js: the same synchronous inspection,
 * run in the test's own thread so its filesystem spies and fixture stabilisation apply.
 * The worker transport itself is covered by git-repository-inspection-client.test.ts.
 */
export async function inProcessRepositoryInspectionModule() {
  const { inspectGitRepository } = await import("../../permissions/rules/git-repository-inputs.js");
  return {
    inspectGitRepositoryAsync: vi.fn(async (cwd: string, authorizeCommon?: AuthorizeGitCommonDirectory) => {
      const result = inspectGitRepository(cwd, null);
      if (result === null || "stateFingerprint" in result) return result;
      const entries = await authorizeCommon?.(result);
      if (!entries) return null;
      const checked = inspectGitRepository(cwd, { ...result, entries });
      return checked !== null && "stateFingerprint" in checked ? checked : null;
    }),
  };
}
