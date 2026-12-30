import { randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import { configurationAncestryStamp, replaceOwnerConfigurationFileIf, resolveConfigurationFile, writeOwnerConfigurationFile } from "../shared/ave-home-configuration-access.js";
import { UUID_PATTERN } from "../shared/uuid.js";
import { isWindowsPathAtOrUnder } from "../shared/windows-paths/containment.js";
import { ApprovalPersistenceError, refreshApprovalPersistence, type ApprovalPersistenceGuard } from "./approval-persistence-guard.js";
import {
  assertWorkspaceAuthorityWritable,
  notifyPluginDirectoryReadGrantsChanged,
  permissionSettingsPath,
  inspectSettingsDocument,
  readSettingsDocument,
  readSettingsObjectForUpdate,
  withPermissionSettingsWrite,
} from "./permission-settings-store.js";
import {
  PluginDirectoryReadGrantError,
  type DirectoryReadSupervisorIdentity,
  type PluginDirectoryReadGrant,
  type PluginDirectoryReadGrantDirectory,
  type PluginDirectoryReadGrantPrincipal,
} from "./plugin-directory-read-grant-types.js";

function parsePluginDirectoryReadGrants(raw: unknown): readonly PluginDirectoryReadGrant[] {
  if (raw === undefined) return [];
  const refuse = () => new PluginDirectoryReadGrantError("plugin-read-root-unverified");
  if (!Array.isArray(raw)) throw refuse();
  const ids = new Set<string>();
  return raw.map((entry: unknown) => {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) throw refuse();
    const {
      grantId, pluginId, installSourceIdentity, approvedScopeHash, workerId,
      canonicalPath, volumeIdentity, directoryIdentity, ancestorIdentities, approvedAt, revocationPending, supervisors, holderBootIdentifier,
    } = entry as Partial<PluginDirectoryReadGrant>;
    if (typeof grantId !== "string" || !UUID_PATTERN.test(grantId) || ids.has(grantId)
      || typeof pluginId !== "string" || !/^[a-z][a-z0-9-]*$/u.test(pluginId)
      || typeof workerId !== "string" || !/^[a-z0-9][a-z0-9._-]{0,127}$/u.test(workerId)
      || typeof approvedScopeHash !== "string" || !/^[a-f0-9]{64}$/u.test(approvedScopeHash)
      || typeof installSourceIdentity !== "string" || !installSourceIdentity
      || typeof canonicalPath !== "string" || !/^[a-z]:\\.+/iu.test(canonicalPath)
      || typeof volumeIdentity !== "string" || !volumeIdentity
      || typeof directoryIdentity !== "string" || !/^[a-f0-9]{48}$/u.test(directoryIdentity)
      || !Array.isArray(ancestorIdentities) || ancestorIdentities.length === 0
      || !ancestorIdentities.every((id: unknown) => typeof id === "string" && /^[a-f0-9]{48}$/u.test(id))
      || typeof approvedAt !== "string" || !Number.isFinite(Date.parse(approvedAt))
      || (revocationPending !== undefined && revocationPending !== true)
      || (holderBootIdentifier !== undefined && (typeof holderBootIdentifier !== "string"
        || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(holderBootIdentifier)
        || holderBootIdentifier === "00000000-0000-0000-0000-000000000000"))) throw refuse();
    if (supervisors !== undefined && (!Array.isArray(supervisors) || supervisors.some(owner => !owner
      || !Number.isInteger(owner.pid) || owner.pid <= 0 || owner.pid > 0xffffffff
      || typeof owner.creationTime !== "string" || !/^[1-9][0-9]{0,19}$/u.test(owner.creationTime)))) throw refuse();
    ids.add(grantId);
    return Object.freeze({
      grantId, pluginId, installSourceIdentity, approvedScopeHash, workerId,
      canonicalPath, volumeIdentity, directoryIdentity, ancestorIdentities: Object.freeze([...ancestorIdentities]),
      approvedAt, ...(revocationPending === true ? { revocationPending } : {}),
      ...(holderBootIdentifier === undefined ? {} : { holderBootIdentifier }),
      ...(supervisors === undefined ? {} : {
        supervisors: Object.freeze(supervisors.map(({ pid, creationTime }) => Object.freeze({ pid, creationTime }))),
      }),
    });
  });
}

export function readPluginDirectoryReadGrants(pathOverride?: string): readonly PluginDirectoryReadGrant[] {
  const filePath = pathOverride ?? permissionSettingsPath();
  try {
    return directoryGrants(readSettingsDocument(filePath));
  } catch (error) {
    return directoryGrantReadFailure(error);
  }
}

// Only for discovery of pending work. Grant admission always reads the current store.
export async function inspectPendingDirectoryReadRevocations(pathOverride?: string) {
  try {
    return directoryGrants(await inspectSettingsDocument(pathOverride ?? permissionSettingsPath())).filter(grant => grant.revocationPending);
  } catch (error) {
    return directoryGrantReadFailure(error);
  }
}

// A different leaf, in-place edit, changed parent or replacement of any ancestor
// invalidates speculative discovery. An unmeasurable path always takes the normal read.
function revocationStoreStamp(path: string): string | undefined {
  try {
    const target = resolveConfigurationFile(path);
    const chain = configurationAncestryStamp(target);
    if (chain === undefined) return;
    const file = lstatSync(target, { bigint: true, throwIfNoEntry: false });
    if (file === undefined) return JSON.stringify([target, chain, "missing"]);
    if (!file.isFile() || file.isSymbolicLink() || file.nlink !== 1n || file.ino === 0n) return;
    return JSON.stringify([target, chain, ...[file.dev, file.ino, file.size, file.ctimeNs, file.mtimeNs].map(String)]);
  } catch {
    return undefined;
  }
}

/** Boot may discover withdrawal IDs during the sandbox check. This carries no
 * grants, file contents or authority. Retirement still reads the current grant under the write lock. */
export async function inspectBootDirectoryReadRevocations(pathOverride?: string) {
  const path = pathOverride ?? permissionSettingsPath();
  const before = revocationStoreStamp(path);
  if (before === undefined) return;
  const pending = (await inspectPendingDirectoryReadRevocations(path)).map(({ pluginId, grantId }) => ({ pluginId, grantId }));
  if (revocationStoreStamp(path) !== before) return;
  return () => (pathOverride ?? permissionSettingsPath()) === path && revocationStoreStamp(path) === before ? pending : undefined;
}

function directoryGrants(document: Record<string, unknown>) {
  const permissions = (document.permissions ?? {}) as Record<string, unknown>;
  return Object.freeze(parsePluginDirectoryReadGrants(permissions.pluginDirectoryReadGrants));
}

function directoryGrantReadFailure(error: unknown): readonly PluginDirectoryReadGrant[] {
  if ((error as NodeJS.ErrnoException).code === "ENOENT") return Object.freeze([]);
  throw new PluginDirectoryReadGrantError("plugin-read-root-unverified", { cause: error });
}

async function mutatePluginDirectoryReadGrants(
  mutation: (grants: readonly PluginDirectoryReadGrant[]) =>
    readonly PluginDirectoryReadGrant[] | Promise<readonly PluginDirectoryReadGrant[]>,
  pathOverride?: string,
  authority?: ApprovalPersistenceGuard,
  notify = true,
): Promise<void> {
  const filePath = pathOverride ?? permissionSettingsPath();
  await withPermissionSettingsWrite(filePath, async (boundPath) => {
    if (authority) await refreshApprovalPersistence(authority);
    const document = readSettingsObjectForUpdate(boundPath);
    const permissions = (document.permissions ?? {}) as Record<string, unknown>;
    const current = parsePluginDirectoryReadGrants(permissions.pluginDirectoryReadGrants);
    const next = await mutation(current);
    if (next === current) return;
    const body = JSON.stringify({
      ...document,
      permissions: { ...permissions, pluginDirectoryReadGrants: parsePluginDirectoryReadGrants(next) },
    }, null, 2);
    assertWorkspaceAuthorityWritable(boundPath);
    try {
      if (authority) {
        if (!await replaceOwnerConfigurationFileIf(boundPath, body, authority.isCurrent, 0o600)) {
          throw new ApprovalPersistenceError();
        }
      } else {
        await writeOwnerConfigurationFile(boundPath, body, 0o600);
      }
    } finally {
      if (notify) notifyPluginDirectoryReadGrantsChanged();
    }
  });
}

export async function approvePluginDirectoryReadGrant(
  principal: PluginDirectoryReadGrantPrincipal,
  directory: PluginDirectoryReadGrantDirectory,
  authority: ApprovalPersistenceGuard,
  pathOverride?: string,
): Promise<PluginDirectoryReadGrant> {
  const grant: PluginDirectoryReadGrant = {
    ...principal, ...directory, grantId: randomUUID(), approvedAt: new Date().toISOString(), supervisors: [],
  };
  let saved = grant;
  await mutatePluginDirectoryReadGrants((current) => {
    const matchingRoot = (record: PluginDirectoryReadGrant) => record.pluginId === grant.pluginId
      && record.canonicalPath.toLowerCase() === grant.canonicalPath.toLowerCase();
    if (current.some(record => matchingRoot(record) && record.revocationPending)) {
      throw new PluginDirectoryReadGrantError("plugin-read-root-revocation-pending");
    }
    if (current.some(record => record.pluginId === grant.pluginId && !matchingRoot(record)
      && (isWindowsPathAtOrUnder(grant.canonicalPath, record.canonicalPath)
        || isWindowsPathAtOrUnder(record.canonicalPath, grant.canonicalPath)))) {
      throw new PluginDirectoryReadGrantError("plugin-read-root-protected");
    }
    const previous = current.find(matchingRoot);
    // A reapproval can replace the grant while the old holder is still retiring.
    if (previous) {
      const { supervisors: _, ...approval } = grant;
      saved = {
        ...approval,
        ...(previous.supervisors === undefined ? {} : { supervisors: previous.supervisors }),
        ...(previous.holderBootIdentifier === undefined ? {} : { holderBootIdentifier: previous.holderBootIdentifier }),
      };
    }
    return [...current.filter(record => !matchingRoot(record)), saved];
  }, pathOverride, authority);
  return saved;
}

/** Record the supervisor before authorizing native creation. The same write lock serializes revocation. */
export async function recordPluginDirectoryReadSupervisor(
  grantIds: readonly string[],
  supervisor: DirectoryReadSupervisorIdentity,
  pathOverride?: string,
): Promise<void> {
  await mutatePluginDirectoryReadGrants(async current => {
    for (const id of grantIds) {
      const grant = current.find(record => record.grantId === id);
      if (grant?.revocationPending) throw new PluginDirectoryReadGrantError("plugin-read-root-revocation-pending");
      if (grant?.supervisors === undefined) throw new PluginDirectoryReadGrantError("plugin-read-root-unverified");
    }
    const { windowsDirectoryReadBootIdentifier } = await import("./windows-directory-read-supervisor.js");
    const holderBootIdentifier = windowsDirectoryReadBootIdentifier();
    return current.map(record => grantIds.includes(record.grantId) ? {
      ...record,
      supervisors: [...(record.supervisors ?? []), supervisor],
      holderBootIdentifier,
    } : record);
  }, pathOverride, undefined, false);
}

/** Forget a launch only after its authenticated teardown has verified the holder tree. */
export async function recordPluginDirectoryReadSupervisorRelease(
  supervisor: DirectoryReadSupervisorIdentity,
  pathOverride?: string,
): Promise<void> {
  await mutatePluginDirectoryReadGrants(current => {
    const matches = (owner: DirectoryReadSupervisorIdentity) =>
      owner.pid === supervisor.pid && owner.creationTime === supervisor.creationTime;
    if (!current.some(record => record.supervisors?.some(matches))) return current;
    return current.map(record => record.supervisors?.some(matches)
      ? { ...record, supervisors: record.supervisors.filter(owner => !matches(owner)) }
      : record);
  }, pathOverride, undefined, false);
}

/** Keep the withdrawal journal until the lifecycle owner has verified release. */
export async function beginPluginDirectoryReadRevocation(grantId: string, pathOverride?: string): Promise<void> {
  await mutatePluginDirectoryReadGrants((current) => {
    const grant = current.find(record => record.grantId === grantId);
    if (!grant) throw new PluginDirectoryReadGrantError("plugin-read-root-unapproved");
    if (grant.revocationPending) return current;
    return current.map(record => record === grant ? { ...record, revocationPending: true } : record);
  }, pathOverride);
}

export async function finishPluginDirectoryReadRevocations(grantIds: readonly string[], pathOverride?: string): Promise<void> {
  const requested = new Set(grantIds);
  let fenced = false;
  await mutatePluginDirectoryReadGrants(async current => {
    const { windowsDirectoryReadBootIdentifier } = await import("./windows-directory-read-supervisor.js");
    const bootIdentifier = windowsDirectoryReadBootIdentifier();
    let changed = false;
    const next = current.flatMap(grant => {
      if (!grant.revocationPending || !requested.has(grant.grantId)) return [grant];
      if (grant.supervisors?.length === 0
        || (bootIdentifier !== undefined && grant.holderBootIdentifier !== undefined
          && grant.holderBootIdentifier !== bootIdentifier)) {
        changed = true;
        return [];
      }
      fenced = true;
      if (grant.holderBootIdentifier === undefined && bootIdentifier !== undefined) {
        changed = true;
        return [{ ...grant, holderBootIdentifier: bootIdentifier }];
      }
      return [grant];
    });
    return changed ? next : current;
  }, pathOverride);
  // Persist all boot observations before reporting that any holder is unresolved.
  if (fenced) throw new PluginDirectoryReadGrantError("plugin-read-root-revocation-pending");
}
