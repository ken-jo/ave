import { lstatSync, realpathSync } from "node:fs";
import { win32 as winPath } from "node:path";
import { t } from "../i18n/index.js";
import { createWindowsPrivateDirectory, upgradeLegacyPrivateDirectory } from "../shared/ave-home.js";
import {
  admitWindowsReparse, isOwnerOnlyDacl, pinWindowsPaths, readWindowsDacls, WINDOWS_FILE_ALL_ACCESS, WINDOWS_SYSTEM_SID, windowsOwnerRules, windowsPathKey,
  type WindowsDaclFacts, type WindowsPathFacts,
} from "../shared/windows-path-facts.js";

/** How the Windows runtime root is created and proved. Production uses `WINDOWS_RUNTIME_HOST`; a test replaces either. */
export interface MxcWindowsRuntimeHost {
  /** Create with a protected descriptor while using the verified parent. An existing directory is left as it is. */
  createPrivateDirectory(path: string, parentIdentity: string): "verified" | "target-absent";
  readPathFacts(path: string): WindowsPathFacts;
  /** "upgraded" includes native verification of the HOME parent or its absence. "unchanged" means the root failed the migration guard;
   * "homes-invalid" means the protected HOME parent was left unchanged because it does not have a migratable private descriptor. */
  upgradeLegacyPrivateDirectory: typeof upgradeLegacyPrivateDirectory;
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
  upgradeLegacyPrivateDirectory,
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

type WindowsDaclAce = NonNullable<WindowsDaclFacts["dacl"]>["aces"][number];

function privateGrant(ace: WindowsDaclAce | undefined, sid: string): boolean {
  return ace !== undefined && ace.type === 0 && ace.flags === 3 && ace.mask === WINDOWS_FILE_ALL_ACCESS && ace.sid === sid;
}

/** The legacy private shape shared by the root and its `homes` child (native `PrivateGrant`): protected, owned by the
 * user or by Administrators on an elevated run, with exactly one explicit allow for the user's inheritable full control. */
export function isLegacyPrivateRoot(facts: WindowsDaclFacts): boolean {
  const dacl = facts.dacl;
  const [only] = dacl?.aces ?? [];
  return dacl?.protected === true && !dacl.nullDacl && ownedByThisAccount(facts) && dacl.aces.length === 1
    && privateGrant(only, facts.currentUserSid);
}

/** A protected user-and-SYSTEM root whose existing `homes` needs the native `ReinheritChild` repair. */
export function needsHomesReinherit(facts: WindowsDaclFacts, homes: WindowsDaclFacts | undefined): boolean {
  const dacl = facts.dacl;
  const [first, second] = dacl?.aces ?? [];
  const child = homes?.dacl;
  return dacl?.protected === true && !dacl.nullDacl && ownedByThisAccount(facts) && dacl.aces.length === 2
    && ((privateGrant(first, facts.currentUserSid) && privateGrant(second, WINDOWS_SYSTEM_SID))
      || (privateGrant(first, WINDOWS_SYSTEM_SID) && privateGrant(second, facts.currentUserSid)))
    && child !== undefined && child !== null
    && (child.protected
      ? isLegacyPrivateRoot({ ...facts, dacl: child })
      : !child.nullDacl && ownedByThisAccount({ ...facts, dacl: child }) && staleInheritance(child.aces, facts.currentUserSid));
}

/**
 * A protected HOME parent can be kept as is when it is owned by the user (or Administrators on an elevated run)
 * and its DACL contains exactly two explicit object- and container-inheritable full-control allow ACEs, one for
 * the user and one for SYSTEM, in either order. The private descriptor needs only these grants, so any extra
 * ACE, including a deny for any SID, is refused. Native `ReinheritChild` uses this same shape.
 */
export function hasPrivateHomesGrants(facts: WindowsDaclFacts): boolean {
  const dacl = facts.dacl;
  if (dacl?.protected !== true || dacl.nullDacl || !ownedByThisAccount(facts) || dacl.aces.length !== 2) return false;
  const [first, second] = dacl.aces;
  const user = facts.currentUserSid;
  return (privateGrant(first, user) && privateGrant(second, WINDOWS_SYSTEM_SID))
    || (privateGrant(first, WINDOWS_SYSTEM_SID) && privateGrant(second, user));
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
