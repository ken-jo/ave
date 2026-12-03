import { win32 } from "node:path";
import { admitWindowsLookupPaths, type AdmittedObligation } from "./admitted-obligation.js";
import { MxcProcessContractError, MxcProtectedNameLimitationError, MxcWritableDenyAncestorError, type ProtectedNameScope } from "./mxc-extension-errors.js";
import { isWindowsPathAtOrUnder, strictlyUnder, type MxcFilesystemGrants, type MxcRankedPath } from "./mxc-windows.js";

const samePath = (left: string, right: string): boolean => isWindowsPathAtOrUnder(left, right) && isWindowsPathAtOrUnder(right, left);

/**
 * Refuse an emitted deny that a holder could move out from under its name by renaming a writable ancestor. Both the
 * emitted ranks and their admitted targets are checked. A direct child of a write root keeps its deny whether the name
 * exists or is vacant. The root must be the only in-grant ancestor in both spellings. Deeper denies stay refused.
 */
export function assertMxcNoWritableDenyAncestorExposure(
  grants: Pick<MxcFilesystemGrants, "readwrite" | "denied">,
  admitted: ReadonlyMap<string, AdmittedObligation> = admitWindowsLookupPaths([...grants.readwrite, ...grants.denied], "mxc-launch"),
): void {
  for (const conflict of writableDenyAncestorConflicts(grants, admitted)) throw conflict;
}

function* writableDenyAncestorConflicts(
  grants: Pick<MxcFilesystemGrants, "readwrite" | "denied">,
  admitted: ReadonlyMap<string, AdmittedObligation>,
): Iterable<MxcWritableDenyAncestorError> {
  const observed = (path: string): AdmittedObligation => {
    const entry = admitted.get(path);
    if (entry === undefined) throw new MxcProcessContractError("Container filesystem footprint could not be admitted");
    return entry;
  };
  const writes = grants.readwrite.map(write => ({ write, forms: [write, observed(write).target] }));
  const coveringWrite = (path: string) => writes.find(write => write.forms.some(form => strictlyUnder(path, form)));
  for (const deny of grants.denied) {
    const { kind, target, anchorTarget } = observed(deny);
    const coveringGrants = writes.filter(write => write.forms.some(form => strictlyUnder(deny, form) || strictlyUnder(target, form)));
    const [grant] = coveringGrants;
    if (grant === undefined) continue;
    const targetParent = win32.dirname(target);
    const directRootChild = (kind !== "missing" || samePath(anchorTarget, targetParent))
      && coveringWrite(win32.dirname(win32.normalize(deny))) === undefined
      && coveringWrite(targetParent) === undefined
      && coveringGrants.every(write => write.forms.every(form => coveringWrite(form) === undefined));
    if (!directRootChild) yield new MxcWritableDenyAncestorError(deny, grant.write);
  }
}

/** The exclusive F preflight result in docs/architecture/permission-decision-tree.md. */
export function inspectMxcProtectedNameLimitation(
  grants: Pick<MxcFilesystemGrants, "readwrite" | "denied">,
  admitted: ReadonlyMap<string, AdmittedObligation>,
  ranked: readonly MxcRankedPath[],
  stagingRoot: string | undefined,
): MxcProtectedNameLimitationError | undefined {
  const conflicts = [...writableDenyAncestorConflicts(grants, admitted)];
  const [first] = conflicts;
  if (first === undefined) return undefined;
  const identity = (entry: AdmittedObligation | undefined) => entry === undefined ? undefined
    : JSON.stringify([entry.kind, entry.identity, entry.anchor, entry.chain]);
  const stagingName = stagingRoot === undefined ? undefined : win32.join(stagingRoot, ".ave");
  // The private staging incarnation is retired before F. Seal its namespace and relative name.
  const stablePath = (path: string) => stagingRoot !== undefined && isWindowsPathAtOrUnder(path, stagingRoot)
    ? win32.join("<holder-staging>", win32.relative(stagingRoot, path)) : path;
  const scope: ProtectedNameScope[number][] = [];
  for (const { denied, grant } of conflicts) {
    const match = ranked.filter(row => row.obligation.polarity.effect === "deny" && samePath(row.path, denied));
    const observed = identity(admitted.get(denied));
    if (match.length === 0 || observed === undefined || match.some(row => row.obligation.polarity.access !== "write"
      || !samePath(row.obligation.target, denied) || identity(row.obligation) !== observed)) throw first;
    if (match.every(row => row.requiredWriteDeny === true)) {
      scope.push({ denied: stablePath(denied), grant: stablePath(grant), kind: "required-protected-name" });
    } else if (stagingName !== undefined && samePath(denied, stagingName)
      && match.every(row => row.obligation.origin.source === "per-command" && samePath(row.obligation.origin.row, stagingName))) {
      scope.push({ denied: stablePath(denied), grant: stablePath(grant), kind: "staging" });
    } else {
      throw first;
    }
  }
  return new MxcProtectedNameLimitationError(first, Object.freeze(scope.map(entry => Object.freeze(entry))));
}
