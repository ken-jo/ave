import { win32 } from "node:path";
import { canonicalStringify } from "../shared/canonical-json.js";
import { admitWindowsLookupPaths, type AdmittedObligation } from "./admitted-obligation.js";
import { MxcProcessContractError, MxcProtectedNameLimitationError, MxcWritableDenyAncestorError, type ProtectedNameScope } from "./mxc-extension-errors.js";
import { isWindowsPathAtOrUnder, strictlyUnder, type MxcFilesystemGrants, type MxcRankedPath } from "./mxc-windows.js";

const samePath = (left: string, right: string): boolean => isWindowsPathAtOrUnder(left, right) && isWindowsPathAtOrUnder(right, left);

function obligationIdentity(entry: AdmittedObligation): string {
  return canonicalStringify([entry.kind, entry.target, entry.identity, entry.anchor, entry.anchorTarget, entry.chain]);
}

/** Staging has already been retired. Re-observe every persistent name in the sealed scope. */
export function protectedNameScopeIsCurrent(scope: ProtectedNameScope): boolean {
  const proofs = scope.flatMap(entry => entry.identities);
  const admitted = admitWindowsLookupPaths(proofs.map(proof => proof.path), "mxc-launch");
  return proofs.every(({ path, fingerprint }) => {
    const observed = admitted.get(path);
    return observed !== undefined && obligationIdentity(observed) === fingerprint;
  });
}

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
  backendLossEpoch: number,
  configuredWriteDenies: readonly string[],
): MxcProtectedNameLimitationError | undefined {
  const conflicts = [...writableDenyAncestorConflicts(grants, admitted)];
  const [first] = conflicts;
  if (first === undefined) return undefined;
  const stagingName = stagingRoot === undefined ? undefined : win32.join(stagingRoot, ".ave");
  // The private staging incarnation is retired before F. Seal its namespace and relative name.
  const stablePath = (path: string) => stagingRoot !== undefined && isWindowsPathAtOrUnder(path, stagingRoot)
    ? win32.join("<holder-staging>", win32.relative(stagingRoot, path)) : path;
  const scope: ProtectedNameScope[number][] = [];
  for (const { denied, grant } of conflicts) {
    const match = ranked.filter(row => row.obligation.polarity.effect === "deny" && samePath(row.path, denied));
    const observed = admitted.get(denied);
    if (match.length === 0 || observed === undefined || match.some(row => row.obligation.polarity.access !== "write"
      || !samePath(row.obligation.target, denied) || obligationIdentity(row.obligation) !== obligationIdentity(observed)
      || configuredWriteDenies.some(path => samePath(path, row.obligation.origin.row) || samePath(path, denied)))) throw first;
    const identities = Object.freeze([...new Set([denied, ...grants.readwrite.filter(path => {
      const target = admitted.get(path)?.target;
      return [path, target].some(form => form !== undefined && [denied, observed.target].some(name => strictlyUnder(name, form)));
    })])].filter(path => stablePath(path) === path).sort().map(path => {
      const entry = admitted.get(path);
      if (!entry) throw first;
      return Object.freeze({ path, fingerprint: obligationIdentity(entry) });
    }));
    const denyRows = Object.freeze(match.map(({ obligation: { origin }, requiredWriteDeny }) =>
      Object.freeze({ row: stablePath(origin.row), source: requiredWriteDeny ? "floor" as const : origin.source })));
    if (match.every(row => row.requiredWriteDeny === true)) {
      scope.push({ denied: stablePath(denied), grant: stablePath(grant), kind: "required-protected-name", denyRows, identities });
    } else if (stagingName !== undefined && samePath(denied, stagingName)
      && match.every(row => samePath(row.obligation.origin.row, stagingName))) {
      scope.push({ denied: stablePath(denied), grant: stablePath(grant), kind: "staging", denyRows, identities });
    } else {
      throw first;
    }
  }
  return new MxcProtectedNameLimitationError(first, Object.freeze(scope.map(entry => Object.freeze(entry))), backendLossEpoch);
}
