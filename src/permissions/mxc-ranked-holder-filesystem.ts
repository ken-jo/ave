import { win32 } from "node:path";
import { admitWindowsLookupPaths, type AdmittedObligation } from "./admitted-obligation.js";
import { MxcProcessContractError, MxcWritableDenyAncestorError } from "./mxc-extension-errors.js";
import { isWindowsPathAtOrUnder, strictlyUnder, type MxcFilesystemGrants } from "./mxc-windows.js";

/**
 * Refuse an emitted deny that a holder could move out from under its name by renaming a writable ancestor. Both the
 * emitted ranks and their admitted targets are checked. One shape is admitted: a vacant name whose parent exists and is
 * a write root, with no write grant above that parent in either spelling. Nothing is there to carry away, the name stays
 * denied against creation, and the holder has no in-grant ancestor to rename or replace. An occupied deny, a vacant deny
 * beneath an in-grant directory and a vacant deny with a missing parent stay refused.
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
    const grant = coveringWrite(deny) ?? coveringWrite(target);
    if (grant === undefined) continue;
    const vacantRootChild = kind === "missing" && samePath(anchorTarget, win32.dirname(target))
      && [deny, target].every(form => coveringWrite(win32.dirname(form)) === undefined);
    if (!vacantRootChild) throw new MxcWritableDenyAncestorError(deny, grant.write);
  }
}
