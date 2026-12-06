// Suite-plan builders shared by the CI planning script tests.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { CiSuitePlan } from "../../../scripts/verify-ci-shard-count.mjs";

export const TRACED_REASON = "1 changed module(s) reach 1 test file(s); 0 changed test file(s); 0 test file(s) name a changed path; 0 lock suite file(s); 1 must-run file(s)";

export function affectedPlan(tests: string[], reason = `pull request into main; ${TRACED_REASON}`): CiSuitePlan {
  return { mode: "affected", reason, tests };
}

/** Reads a repository file the way the suite planner does: null when it is absent. */
export function readRepoText(root: string): (path: string) => string | null {
  return path => { try { return readFileSync(resolve(root, path), "utf8"); } catch { return null; } };
}
