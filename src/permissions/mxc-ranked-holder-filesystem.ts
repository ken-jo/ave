import { admitWindowsLookupPaths } from "./admitted-obligation.js";
import { MxcProcessContractError, MxcWritableDenyAncestorError } from "./mxc-extension-errors.js";
import { strictlyUnder, type MxcFilesystemGrants } from "./mxc-windows.js";

/** Check both the emitted ranks and their admitted targets before a Windows holder can start. */
export function assertMxcRankedDeniesOutsideWrites(
  grants: Pick<MxcFilesystemGrants, "readwrite" | "denied">,
  targetOf?: (path: string) => string | undefined,
): void {
  const admitted = targetOf === undefined ? admitWindowsLookupPaths([...grants.readwrite, ...grants.denied], "mxc-launch") : undefined;
  const lookup = targetOf ?? ((path: string) => admitted?.get(path)?.target);
  const forms = (path: string): readonly string[] => {
    const target = lookup(path);
    if (target === undefined) throw new MxcProcessContractError("Container filesystem footprint could not be admitted");
    return [path, target];
  };
  // A writable ancestor can move an object away from the name a path deny protects.
  const writes = grants.readwrite.map(write => ({ write, forms: forms(write) }));
  for (const [deny, denyForms] of grants.denied.map(deny => [deny, forms(deny)] as const)) {
    const grant = writes.find(write => write.forms.some(form => denyForms.some(denied => strictlyUnder(denied, form))));
    if (grant !== undefined) throw new MxcWritableDenyAncestorError(deny, grant.write);
  }
}
