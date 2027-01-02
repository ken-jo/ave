import { resolve } from "node:path";
import { readDevelopmentOnlyEnvVar } from "../shared/development-env-policy.js";
import { getHostResources } from "./host-resources.js";
import { SESSION_CONTROL_DEADLINE_MS, SessionCore } from "./session-core.js";
import { windowsQueryCore } from "./windows-paths/query-core.js";

declare const __AVE_SESSION_CORE__: { relativePath: string; sha256: string } | null;

let hostLockedCore: SessionCore | undefined;

export function sessionCore(): SessionCore | undefined {
  return hostLockedCore ?? windowsQueryCore();
}

// On Unix the existing exclusive transaction remains the only file writer.
// Start the private, authenticated service only after acquiring that lock.
// A selected service must never silently degrade to host-only execution.
export async function attachSessionCore(held: () => boolean): Promise<void> {
  if (process.platform === "win32") return;
  if (typeof __AVE_SESSION_CORE__ === "undefined" || !__AVE_SESSION_CORE__) return;
  const { resourcePath, isPackaged } = getHostResources();
  if (readDevelopmentOnlyEnvVar("AVE_NATIVE_SESSION_CORE", process.env, isPackaged) !== "1") return;
  if (hostLockedCore || !held()) throw new Error("Session owner unavailable");
  const { relativePath, sha256 } = __AVE_SESSION_CORE__;
  const { launchPosixCore } = await import("./posix-core-launch.js");
  const core = new SessionCore(resolve(resourcePath, "..", relativePath),
    (file, args, options) => launchPosixCore(file, sha256, args, options), SESSION_CONTROL_DEADLINE_MS);
  hostLockedCore = core;
  try {
    await core.attachHostLock(held);
  } catch (error) {
    await core.shutdown()?.catch(() => {});
    throw error;
  }
}
