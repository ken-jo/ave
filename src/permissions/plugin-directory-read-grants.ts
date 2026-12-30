import { isWindowsPathAtOrUnder } from "../shared/windows-paths/containment.js";
import { readPluginDirectoryReadGrants } from "./plugin-directory-read-grant-store.js";
import {
  PluginDirectoryReadGrantError,
  type PluginDirectoryReadGrant,
  type PluginDirectoryReadGrantDirectory,
  type PluginDirectoryReadGrantPrincipal,
} from "./plugin-directory-read-grant-types.js";
import type { HeldPluginDirectoryReadRoot } from "./windows-plugin-directory-read-hold.js";

const DIRECTORY_READ_CAPABILITY = "host:approved-directory-read:";

/** A declaration supplies only the worker recipient the host will show in its approval. */
export function declaredPluginDirectoryReadWorker(capabilities: readonly string[] | undefined): string | undefined {
  const matches = (capabilities ?? []).filter(capability => capability.startsWith(DIRECTORY_READ_CAPABILITY));
  if (matches.length !== 1) return undefined;
  const worker = matches[0].slice(DIRECTORY_READ_CAPABILITY.length);
  return /^[a-z0-9][a-z0-9._-]{0,127}$/u.test(worker) ? worker : undefined;
}

export function samePluginDirectoryReadIdentity(
  left: PluginDirectoryReadGrantDirectory,
  right: PluginDirectoryReadGrantDirectory,
): boolean {
  return left.canonicalPath === right.canonicalPath
    && left.volumeIdentity === right.volumeIdentity
    && left.directoryIdentity === right.directoryIdentity
    && left.ancestorIdentities.length === right.ancestorIdentities.length
    && left.ancestorIdentities.every((identity, index) => identity === right.ancestorIdentities[index]);
}

export function samePluginDirectoryReadPrincipal(
  left: PluginDirectoryReadGrantPrincipal,
  right: PluginDirectoryReadGrantPrincipal,
): boolean {
  return left.pluginId === right.pluginId && left.installSourceIdentity === right.installSourceIdentity
    && left.approvedScopeHash === right.approvedScopeHash && left.workerId === right.workerId;
}

export interface PluginDirectoryReadGrantSnapshot {
  readonly grants: readonly Omit<PluginDirectoryReadGrant, "supervisors" | "holderBootIdentifier">[];
  assertCurrent(): void;
}

/** Capture one incarnation's grants. Worker launches carry this same snapshot across effect approval. */
export function capturePluginDirectoryReadGrants(
  principal: PluginDirectoryReadGrantPrincipal | Pick<PluginDirectoryReadGrantPrincipal, "pluginId">,
  pathOverride?: string,
): PluginDirectoryReadGrantSnapshot {
  const read = () => readPluginDirectoryReadGrants(pathOverride).filter(record => record.pluginId === principal.pluginId)
    .map(({ supervisors: _, holderBootIdentifier: _boot, ...approval }) => approval);
  const grants = read();
  if (grants.some(grant => grant.revocationPending)) {
    throw new PluginDirectoryReadGrantError("plugin-read-root-revocation-pending");
  }
  if (grants.some(grant => !("workerId" in principal) || !samePluginDirectoryReadPrincipal(grant, principal))) {
    throw new PluginDirectoryReadGrantError("plugin-read-root-changed");
  }
  const revision = JSON.stringify(grants);
  return {
    grants: Object.freeze(grants),
    assertCurrent() {
      const current = read();
      if (current.some(grant => grant.revocationPending)) {
        throw new PluginDirectoryReadGrantError("plugin-read-root-revocation-pending");
      }
      if (JSON.stringify(current) !== revision) throw new PluginDirectoryReadGrantError("plugin-read-root-changed");
    },
  };
}

export async function loadVerifiedPluginDirectoryReadRoot(): Promise<(grant: PluginDirectoryReadGrantDirectory) => HeldPluginDirectoryReadRoot> {
  const { holdPluginDirectoryReadRoot } = await import("./windows-plugin-directory-read-hold.js");
  return grant => {
    const hold = holdPluginDirectoryReadRoot(grant.canonicalPath);
    if (!samePluginDirectoryReadIdentity(grant, hold.directory)) {
      hold.release();
      throw new PluginDirectoryReadGrantError("plugin-read-root-changed");
    }
    return hold;
  };
}

/** A separately approved read root supplies no authority for a containing root or a descendant grant. */
export function partitionPluginDirectoryReadPaths(
  paths: readonly string[],
  workerId: string,
  snapshot: PluginDirectoryReadGrantSnapshot,
): { approved: string[]; ordinary: string[] } {
  snapshot.assertCurrent();
  const approved: string[] = [];
  const ordinary: string[] = [];
  for (const path of paths) {
    const grant = snapshot.grants.find(candidate => isWindowsPathAtOrUnder(path, candidate.canonicalPath)
      || isWindowsPathAtOrUnder(candidate.canonicalPath, path));
    if (grant === undefined) ordinary.push(path);
    else if (grant.canonicalPath === path && grant.workerId === workerId) approved.push(path);
    else throw new PluginDirectoryReadGrantError("plugin-read-root-unapproved");
  }
  return { approved, ordinary };
}
