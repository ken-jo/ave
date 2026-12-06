// Suite-plan builders shared by the CI planning script tests.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { CiSuitePlan } from "../../../scripts/verify-ci-shard-count.mjs";

/** An affected plan as planCiSuite writes it; a null tracedEvent is a best-effort selection. */
export function affectedPlan(tests: string[], tracedEvent: CiSuitePlan["tracedEvent"] | null = "pull_request", reason = "pull request into main; traced"): CiSuitePlan {
  return { mode: "affected", reason, tests, ...(tracedEvent && { tracedEvent }) };
}

/** Reads a repository file the way the suite planner does: null when it is absent. */
export function readRepoText(root: string): (path: string) => string | null {
  return path => { try { return readFileSync(resolve(root, path), "utf8"); } catch { return null; } };
}
