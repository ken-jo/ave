import { isHostWorkspaceConsumable } from "../shared/host-workspace-gate.js";
import { discoverHookTrustFiles, HOOKS_CONFIG_FILENAME } from "./hook-config-trust.js";
import { readLockfile } from "./hook-discovery.js";
import { disableHook } from "./hook-discovery.js";
import { changedHookRefusal } from "./hook-accepted-text.js";
import { join } from "node:path";

/** Recheck the reviewed definition after approval waits and immediately before execution. */
export function createHookTrustValidator(options: {
  hooksDir: string; disabledDir?: string; fileName: string; expectedSha256: string; lockfilePath: string; sourceId?: string; projectRoot?: string;
}): { validateTrust: () => boolean; changedText: () => string | undefined } {
  let changed: string | undefined;
  const validateTrust = () => {
    try {
      const lockfile = readLockfile(options.lockfilePath);
      if (options.projectRoot && !lockfile?.trustedProjects?.includes(options.projectRoot)) return false;
      if (!lockfile?.hooks.some((entry) => entry.sourceId === options.sourceId
        && entry.fileName === options.fileName && entry.sha256 === options.expectedSha256)) return false;
      if (options.projectRoot && !isHostWorkspaceConsumable(options.projectRoot)) return false;
      const discovered = discoverHookTrustFiles(options.hooksDir);
      const current = discovered.hooks.find((hook) => hook.fileName === options.fileName);
      if (!current) return false;
      if (current.sha256 !== options.expectedSha256
        || options.fileName === HOOKS_CONFIG_FILENAME && discovered.config.errors.length > 0) {
        // What cannot be used stays where it is for the person to settle.
        if (discovered.unusable.names.has(options.fileName)) return false;
        // Before the move: afterwards there is nothing to compare.
        changed = changedHookRefusal(options.lockfilePath, options.sourceId, current, options.expectedSha256);
        // Deny immediately, including while the quarantine cause is pending.
        void disableHook(current, options.disabledDir ?? join(options.hooksDir, ".disabled"), "system-quarantine").catch(() => undefined);
        return false;
      }
      return true;
    } catch { return false; }
  };
  return { validateTrust, changedText: () => changed };
}
