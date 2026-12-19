import { isOwnerOnlyDacl, isWindowsPrivateSystemRule, mapWindowsGenericRights, WINDOWS_ADMINISTRATORS_SID, windowsGrantingRules, windowsOwnerRules, type WindowsDaclFacts } from "./windows-path-facts.js";

// FILE_GENERIC_READ | FILE_GENERIC_EXECUTE (including SYNCHRONIZE), with no mutating rights.
const WINDOWS_HOME_ROOT_READ_ONLY_RIGHTS = 0x1200a9;

/**
 * A foreign root entry Ave accepts (with a diagnostic): an allow of read-only rights that applies to the root alone. Traversal into the
 * home may be shared; an inheritable entry (OI or CI) of any rights flows into every unprotected child (workspace, logs, plugin data),
 * so it is an extra principal. All mutating rights remain exclusive to the owner.
 */
export function isWindowsHomeRootForeignTraversal(rule: { accessControlType: number; fileSystemRights: number; inheritanceFlags: number }): boolean {
  return rule.accessControlType === 0 && rule.inheritanceFlags === 0
    && (mapWindowsGenericRights(rule.fileSystemRights) & ~WINDOWS_HOME_ROOT_READ_ONLY_RIGHTS) === 0;
}

/** Besides the user, the principals that may write to the workspace: SYSTEM and Administrators (lead decision 2026-11-02). */
export const WINDOWS_WORKSPACE_TRUSTED_WRITERS: ReadonlySet<string> = new Set(["S-1-5-18", WINDOWS_ADMINISTRATORS_SID]);

/**
 * The workspace is the cwd, the default workspace root and the in-project auto-write scope, so any other principal that can write to
 * it, through an explicit or an inherited allow, is an extra principal there. A foreign read-only allow is reported, not refused.
 */
export function isWindowsWorkspaceForeignWriter(rule: { sid: string; accessControlType: number; fileSystemRights: number }, userSid: string): boolean {
  return rule.sid !== userSid && !WINDOWS_WORKSPACE_TRUSTED_WRITERS.has(rule.sid) && rule.accessControlType === 0
    && (mapWindowsGenericRights(rule.fileSystemRights) & ~WINDOWS_HOME_ROOT_READ_ONLY_RIGHTS) !== 0;
}

export function isWindowsHomeRootSafe(facts: WindowsDaclFacts): boolean {
  if (!facts.dacl?.protected) return false;
  // Deny entries (a sandbox account's FILE_DELETE_CHILD deny among them) remove rights and never grant any.
  const rules = windowsGrantingRules(windowsOwnerRules(facts.dacl));
  const privateRules = rules.filter(rule => rule.sid === facts.currentUserSid || isWindowsPrivateSystemRule(rule));
  return isOwnerOnlyDacl({ ownerSid: facts.dacl.owner, elevated: facts.elevated, rules: privateRules }, facts.currentUserSid)
    && rules.every(rule => privateRules.includes(rule) || isWindowsHomeRootForeignTraversal(rule));
}

/** Host-managed executables (uv, Python installs, venvs, the uv cache). A protected boundary that Repair never copies into: a
 * nonconforming one is replaced with an empty directory, and its contents are rebuilt on demand. */
export const AVE_HOME_RUNTIME_DIRECTORY = "runtime";

/** Names the protected migration inputs; ave-home.ts re-exports them under their `config/` names. */
export const AVE_HOME_TRUST_MANIFEST_NAME = ".ave-trust-manifest.json";
export const AVE_HOME_CONFIGURATION_SOURCES_NAME = ".ave-config-sources.json";
/** The diagnostic prefix of a commit that found user files in an uncommitted `config/`: the home is refused for recovery. */
export const AVE_HOME_CONFIGURATION_RECOVERY = "Configuration requires recovery";
