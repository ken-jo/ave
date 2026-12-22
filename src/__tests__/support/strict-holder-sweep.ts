import { expect } from "vitest";
import { captureHolderExitBaseline } from "../../permissions/holder-exit-baseline.js";
import { newHolderLabels, runHolderSweep, verifyHolderSweepHelper } from "../../permissions/holder-label-sweep.js";
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";

/** Measure the host's strict result on an unused label. A persistent unreadable exit must
 * block verification without its baseline, even when every targeted process is gone. */
export async function strictHolderSweepVerified(resources: string, home: string): Promise<boolean> {
  const helper = verifyHolderSweepHelper(resources);
  const label = newHolderLabels(home).holder;
  const baseline = captureHolderExitBaseline(label);
  const timeout = TOOL_TIMEOUT_POLICY.mxcMacHolderSweepMs;
  const strict = await runHolderSweep(helper, "sweep", label, timeout);
  if (strict.verified) {
    expect(strict.signalled).toBe(0);
    return true;
  }
  expect(strict.reason).toBe("the sweep was unclean (exit 3)");
  expect(baseline).toBeDefined();
  expect(await runHolderSweep(helper, "sweep", label, timeout, baseline)).toEqual({ verified: true, signalled: 0 });
  return false;
}
