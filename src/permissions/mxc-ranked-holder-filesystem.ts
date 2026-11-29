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
  admitted: ReadonlyMap<string, AdmittedObligation> = admitWindowsLookupPaths([...grants.readwrite, ...grants.denied], "mxc-launch"),
): void {
  const observed = (path: string): AdmittedObligation => {
    const entry = admitted.get(path);
    if (entry === undefined) throw new MxcProcessContractError("Container filesystem footprint could not be admitted");
    return entry;
  };
  const writes = grants.readwrite.map(write => ({ write, forms: [write, observed(write).target] }));
  const coveringWrite = (path: string) => writes.find(write => write.forms.some(form => strictlyUnder(path, form)));
  const samePath = (left: string, right: string): boolean => isWindowsPathAtOrUnder(left, right) && isWindowsPathAtOrUnder(right, left);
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
    if (!directRootChild) throw new MxcWritableDenyAncestorError(deny, grant.write);
  }
}
