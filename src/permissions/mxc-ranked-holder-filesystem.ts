import { win32 } from "node:path";
import { admitWindowsLookupPaths, type AdmittedObligation } from "./admitted-obligation.js";
import { MxcProcessContractError, MxcWritableDenyAncestorError } from "./mxc-extension-errors.js";
import { isWindowsPathAtOrUnder, strictlyUnder, type MxcFilesystemGrants } from "./mxc-windows.js";

/**
 * Refuse an emitted deny that a holder could move out from under its name by renaming a writable ancestor. Both the
 * emitted ranks and their admitted targets are checked. A direct child of a write root keeps its deny whether the name
 * exists or is vacant. The root must be the only in-grant ancestor in both spellings. Deeper denies stay refused.
 */
export function assertMxcNoWritableDenyAncestorExposure(
  grants: Pick<MxcFilesystemGrants, "readwrite" | "denied">,
  admitted?: ReadonlyMap<string, AdmittedObligation>,
): void {
  for (const { denied, grant } of mxcWritableDenyAncestorConflicts(grants, admitted)) {
    throw new MxcWritableDenyAncestorError(denied, grant);
  }
}

export interface MxcWritableDenyAncestorConflict {
  readonly denied: string;
  readonly grant: string;
  readonly deny: AdmittedObligation;
  readonly write: AdmittedObligation;
}

export function* mxcWritableDenyAncestorConflicts(
  grants: Pick<MxcFilesystemGrants, "readwrite" | "denied">,
  admitted: ReadonlyMap<string, AdmittedObligation> = admitWindowsLookupPaths([...grants.readwrite, ...grants.denied], "mxc-launch"),
): Iterable<MxcWritableDenyAncestorConflict> {
  const observed = (path: string): AdmittedObligation => {
    const entry = admitted.get(path);
    if (entry === undefined) throw new MxcProcessContractError("Container filesystem footprint could not be admitted");
    return entry;
  };
  const writes = grants.readwrite.map(path => {
    const entry = observed(path);
    return { path, entry, forms: [path, entry.target] };
  });
  const coveringWrite = (path: string) => writes.find(write => write.forms.some(form => strictlyUnder(path, form)));
  const samePath = (left: string, right: string): boolean => isWindowsPathAtOrUnder(left, right) && isWindowsPathAtOrUnder(right, left);
  for (const denied of grants.denied) {
    const deny = observed(denied);
    const { kind, target, anchorTarget } = deny;
    const coveringGrants = writes.filter(write => write.forms.some(form => strictlyUnder(denied, form) || strictlyUnder(target, form)));
    if (coveringGrants.length === 0) continue;
    const targetParent = win32.dirname(target);
    const directRootChild = (kind !== "missing" || samePath(anchorTarget, targetParent))
      && coveringWrite(win32.dirname(win32.normalize(denied))) === undefined
      && coveringWrite(targetParent) === undefined
      && coveringGrants.every(write => write.forms.every(form => coveringWrite(form) === undefined));
    if (!directRootChild) {
      for (const { path, entry } of coveringGrants) yield { denied, grant: path, deny, write: entry };
    }
  }
}
