import { lstatSync, realpathSync } from "node:fs";
import { win32 as winPath } from "node:path";
import { t } from "../i18n/index.js";
import { createWindowsPrivateDirectory, upgradeLegacyPrivateDirectory } from "../shared/ave-home.js";
import {
  admitWindowsReparse, isOwnerOnlyDacl, isWindowsPrivateSystemRule, pinWindowsPaths, readWindowsDacls, windowsOwnerRules, windowsPathKey,
  type WindowsDaclFacts, type WindowsPathFacts,
} from "../shared/windows-path-facts.js";

/** How the Windows runtime root is created and proved. Production uses `WINDOWS_RUNTIME_HOST`; a test replaces either. */
export interface MxcWindowsRuntimeHost {
  /** Create with a protected descriptor while using the verified parent. An existing directory is left as it is. */
  createPrivateDirectory(path: string, parentIdentity: string): "verified" | "target-absent";
  readPathFacts(path: string): WindowsPathFacts;
  /** Give a root of the exact older user-only shape SYSTEM's entry and re-inherit its "homes" child (only the latter when the
   * root already has both entries); any other shape is left. */
  upgradeLegacyPrivateDirectory(path: string, elevated: boolean): void;
  /** What the OS reports for `path` on a retained handle: identity, filesystem, every component's link state, descriptor. */
  readFacts(path: string): WindowsDaclFacts;
}

export const WINDOWS_RUNTIME_HOST: MxcWindowsRuntimeHost = Object.freeze({
  createPrivateDirectory: createWindowsPrivateDirectory,
  readPathFacts: (path: string): WindowsPathFacts => {
    const [facts] = pinWindowsPaths([path]);
    if (facts === undefined) throw new Error("The OS reported nothing for the path");
    return facts;
  },
  upgradeLegacyPrivateDirectory: (path: string, elevated: boolean): void => { upgradeLegacyPrivateDirectory(path, elevated); },
  readFacts: (path: string): WindowsDaclFacts => {
    const [facts] = readWindowsDacls([path]);
    if (facts === undefined) throw new Error("The OS reported nothing for the path");
    return facts;
  },
});

// An elevated run's directories are owned by the Administrators group, as the root proof accepts.
function ownedByThisAccount(facts: WindowsDaclFacts): boolean {
  const owner = facts.dacl?.owner;
  return owner === facts.currentUserSid || (facts.elevated && owner === "S-1-5-32-544");
}

/** The legacy private shape shared by the root and its `homes` child (native `PrivateGrant`): protected, owned by the
 * user or by Administrators on an elevated run, with exactly one explicit allow for the user's inheritable full control. */
export function isLegacyPrivateRoot(facts: WindowsDaclFacts): boolean {
  const dacl = facts.dacl;
  const [only] = dacl?.aces ?? [];
  return dacl?.protected === true && !dacl.nullDacl && ownedByThisAccount(facts) && dacl.aces.length === 1
    && only !== undefined && only.type === 0 && only.flags === 3 && only.mask === 0x1f01ff && only.sid === facts.currentUserSid;
}

/** A protected user-and-SYSTEM root whose existing `homes` needs the native `ReinheritChild` repair. */
export function needsHomesReinherit(facts: WindowsDaclFacts, homes: WindowsDaclFacts | undefined): boolean {
  const dacl = facts.dacl;
  const [user, system] = dacl?.aces ?? [];
  const grant = (ace: typeof user, sid: string): boolean =>
    ace !== undefined && ace.type === 0 && ace.flags === 3 && ace.mask === 0x1f01ff && ace.sid === sid;
  const child = homes?.dacl;
  return dacl?.protected === true && !dacl.nullDacl && ownedByThisAccount(facts) && dacl.aces.length === 2
    && grant(user, facts.currentUserSid) && grant(system, "S-1-5-18") && child !== undefined && child !== null
    && (child.protected
      ? isLegacyPrivateRoot({ ...facts, dacl: child })
      : !child.nullDacl && ownedByThisAccount({ ...facts, dacl: child }) && staleInheritance(child.aces, facts.currentUserSid));
}

/** A protected HOME parent can be used as it stands when it grants both private inheritable entries. */
export function hasPrivateHomesGrants(facts: WindowsDaclFacts): boolean {
  const dacl = facts.dacl;
  if (dacl === null || dacl.nullDacl) return false;
  try {
    const rules = windowsOwnerRules(dacl);
    return isOwnerOnlyDacl({ ownerSid: dacl.owner, elevated: facts.elevated, rules }, facts.currentUserSid)
      && rules.some(isWindowsPrivateSystemRule);
  } catch {
    return false;
  }
}

// The re-inherit step's own test: inherited allow entries other than exactly one each of the user's and SYSTEM's full control.
function staleInheritance(aces: NonNullable<WindowsDaclFacts["dacl"]>["aces"], userSid: string): boolean {
  let own = false;
  let system = false;
  for (const ace of aces) {
    if ((ace.flags & 0x10) === 0 || ace.type === 1) continue;
    if (ace.type !== 0 || ace.mask !== 0x1f01ff || ace.flags !== 0x13) return true;
    if (ace.sid === userSid && !own) own = true;
    else if (ace.sid === "S-1-5-18" && !system) system = true;
    else return true;
  }
  return !own || !system;
}

/**
 * Why the directory at `planned` cannot be the runtime root, or undefined when it can: a real directory on an NTFS
 * volume, reached through no link or junction, whose path is the planned one (a mapped drive or a share reports
 * another), owned by this account, with a protected descriptor whose granting entries are this account's inheritable
 * full control and, optionally, the system account's. Deny entries grant nothing and are ignored: the sandbox account's read deny is stamped on this root.
 */
export function windowsRuntimeRootFailure(facts: WindowsDaclFacts, planned: string): string | undefined {
  if (facts.exists !== true || !facts.directory) return "it is not a directory";
  if (admitWindowsReparse(facts, "evidence") !== true) return "it is a link or junction, or lies below one";
  // Access control lists are an NTFS feature; a volume that does not report its filesystem is not assumed to have them.
  if (facts.fileSystemName !== "NTFS") return "it is not on an NTFS volume";
  if (facts.canonical === null || windowsPathKey(facts.canonical) !== windowsPathKey(planned)) {
    return "it resolves to another path: a share, a mapped drive or an alias";
  }
  const dacl = facts.dacl;
  if (dacl === null || dacl.nullDacl) return "it has no access control list";
  if (!dacl.protected) return "it inherits access from the directory above it";
  let rules: ReturnType<typeof windowsOwnerRules>;
  try {
    rules = windowsOwnerRules(dacl);
  } catch {
    return "its access control list has an entry of an unknown kind";
  }
  // An elevated run created it: its owner is the Administrators group, which a normal run of this account is not.
  if (dacl.owner === "S-1-5-32-544" && !facts.elevated) return t("be_mxcRuntimeRoot.elevatedOwned", { path: planned });
  if (!isOwnerOnlyDacl({ ownerSid: dacl.owner, elevated: facts.elevated, rules }, facts.currentUserSid)) {
    return "it is another account's, or open to other accounts";
  }
  return undefined;
}

/**
 * Why the established root at `root` is no longer reached the way it was proved, or undefined when it is: the root,
 * the app's directory and the local application data directory are each a real directory, and the path resolves to
 * itself. A renamed directory with a junction planted at its name still leads to the same root, so the root's identity
 * alone does not show it.
 */
export function windowsRuntimeRootMoved(root: string): string | undefined {
  const appDirectory = winPath.dirname(root);
  try {
    for (const path of [root, appDirectory, winPath.dirname(appDirectory)]) {
      const entry = lstatSync(path);
      if (entry.isSymbolicLink() || !entry.isDirectory()) return `${path} is now a link, a junction or not a directory`;
    }
    const resolved = realpathSync.native(root);
    return windowsPathKey(resolved) === windowsPathKey(root) ? undefined : `it now resolves to ${resolved}`;
  } catch (error) {
    return `its path could not be read again: ${(error as Error).message}`;
  }
}
