import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";

export const SIMULATED_MXC_RUNTIME_ROOT = "C:\\runtime-cache\\ai.agent-connector.ave\\mxc-runtime";
/** The staging parent of suites that lay out synthetic Windows paths and touch no disk. */
export const SYNTHETIC_MXC_STAGING_PARENT = win32.join(SIMULATED_MXC_RUNTIME_ROOT, "staging");

let suiteRoot: string | undefined;

/**
 * A real, empty staging parent that belongs to the calling suite alone. A suite that counts staging entries mocks
 * `mxcStagingParent` with it: the runtime root's own staging parent is shared by every suite of a run.
 */
export function suiteMxcStagingParent(): string {
  if (suiteRoot !== undefined) return join(suiteRoot, "staging");
  suiteRoot = realpathSync.native(mkdtempSync(join(tmpdir(), "mxc-staging-")));
  const parent = join(suiteRoot, "staging");
  mkdirSync(parent);
  return parent;
}

/** Remove the suite's staging parent, if it made one; for the suite's afterAll. */
export function removeSuiteMxcStagingParent(): void {
  if (suiteRoot !== undefined) rmSync(suiteRoot, { recursive: true, force: true });
  suiteRoot = undefined;
}

const host = process.platform;

/** The staging parent a suite mocks `mxcStagingParent` with: its own real one on a Windows host, the synthetic drive
 * path on another kernel, which no disk call reaches. The host is bound here: the returned function ignores the
 * platform production passes. */
export function mxcStagingParentFor(
  nativeHost: NodeJS.Platform = host,
  suiteParent: () => string = suiteMxcStagingParent,
): () => string {
  return nativeHost === "win32" ? () => suiteParent() : () => SYNTHETIC_MXC_STAGING_PARENT;
}
