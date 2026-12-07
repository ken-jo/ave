// The POSIX container ranking as it was before its path keys were computed once per ranking: the equivalence test's
// oracle, kept verbatim (only exports renamed). Test-only; never imported by the product.
import { posix } from "node:path";
import type { ContainerBackend } from "../../../shared/container-platform.js";
import { canonicalPath, PosixContainerPolicyError, type PosixFilesystemGrants, type PosixPolicyLookups } from "../../mxc-posix.js";
import { mxcPolicyRows, type MxcFilesystemGrants, type MxcPolicyRows, type MxcWatchedRow } from "../../mxc-windows.js";
import { userDenyCoversPierce, type PolicyModel } from "../../policy-model.js";

type NestedGrantRule = "deny-wins" | "most-specific";

const NESTED_GRANT_RULE: Readonly<Partial<Record<ContainerBackend, NestedGrantRule>>> = Object.freeze({
  seatbelt: "deny-wins",
  bubblewrap: "most-specific",
});

interface BubblewrapPlaceholder {
  readonly path: string;
  readonly ancestor: string;
  readonly device: bigint;
  readonly inode: bigint;
  readonly birth?: bigint;
  readonly parents: readonly string[];
}

function isAbsent(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP";
}

function pathKey(path: string, foldsCase: boolean): string {
  return foldsCase ? path.normalize("NFC").toLowerCase() : path;
}

export function oracleAtOrUnder(path: string, root: string, foldsCase: boolean): boolean {
  const key = pathKey(path, foldsCase);
  const parent = pathKey(root, foldsCase);
  return key === parent || key.startsWith(parent === "/" ? parent : `${parent}/`);
}

export function oracleNearestEnclosing(path: string, candidates: readonly string[], foldsCase: boolean): string | undefined {
  let nearest: string | undefined;
  for (const candidate of candidates) {
    if ((nearest === undefined || candidate.length > nearest.length) && oracleAtOrUnder(path, candidate, foldsCase)) {
      nearest = candidate;
    }
  }
  return nearest;
}

export function oracleAssertDenyOutcomes(
  readDenies: readonly string[], writeFloor: readonly string[], result: MxcFilesystemGrants, foldsCase: boolean,
  nestedRule: NestedGrantRule = "deny-wins",
): void {
  const readGrants = [...result.readwrite, ...result.readonly];
  for (const [rows, grants, stamps] of [
    [readDenies, readGrants, result.denied],
    [writeFloor, result.readwrite, [...result.denied, ...result.readonly]],
  ]) {
    for (const row of rows) {
      const grant = oracleNearestEnclosing(row, grants, foldsCase);
      const stamp = oracleNearestEnclosing(row, stamps, foldsCase);
      if (grant !== undefined && (stamp === undefined
        || (nestedRule === "most-specific" && stamp.length < grant.length))) {
        throw new PosixContainerPolicyError("deny-without-outcome", `Container deny has no outcome: ${row}`);
      }
    }
  }
}

const MAX_CARVE_ENTRIES = 2_000;
const MAX_CARVE_GRANTS = 400;
const BUBBLEWRAP_PRIVATE_MOUNTS = ["/proc", "/dev", "/run"] as const;

function carveGrants(
  readwrite: readonly string[], readonly: readonly string[], readDenies: readonly string[],
  writeFloor: readonly string[], lookups: PosixPolicyLookups,
  finalize: (grants: MxcFilesystemGrants) => MxcFilesystemGrants,
): Omit<PosixFilesystemGrants, "ungrantedDenies"> {
  const key = (path: string) => pathKey(path, lookups.foldsCase);
  const covers = (root: string, path: string) => oracleAtOrUnder(path, root, lookups.foldsCase);
  const grants = [...readwrite, ...readonly];
  const chain = new Map<string, string>([["/", "/"]]);
  const carvedDenies = new Set<string>();
  for (const deny of readDenies) {
    const reopened = grants.filter(grant => key(deny) !== key(grant) && covers(deny, grant));
    if (reopened.length === 0) continue;
    carvedDenies.add(deny);
    for (const grant of reopened) {
      for (let dir = posix.dirname(grant); ; dir = posix.dirname(dir)) {
        chain.set(key(dir), dir);
        if (dir === "/") break;
      }
    }
  }

  // The root is always carved. Any other chain folder is carved only where it covers a carved deny: a grant wholly inside
  // one (a plugin's install root above its data root, both inside the Ave home) stays a grant of its own, its subpath.
  const coversCarvedDeny = (path: string) => [...carvedDenies].some(deny => covers(path, deny));
  const carvedChain = (path: string) => chain.has(key(path)) && (path === "/" || coversCarvedDeny(path));
  const carvedWriteRoots = readwrite.filter(path => path !== "/" && carvedChain(path));
  const carvedWriteFloor = writeFloor.filter(path => carvedWriteRoots.some(root => covers(root, path)));
  let rw = readwrite.filter(path => !carvedChain(path));
  let ro = readonly.filter(path => !carvedChain(path));
  const denied = readDenies.filter(deny => !carvedDenies.has(deny));
  let final = finalize({ readwrite: rw, readonly: ro, denied });
  const firstExcess = [...final.readwrite, ...final.readonly][MAX_CARVE_GRANTS];
  if (firstExcess !== undefined) {
    throw new PosixContainerPolicyError("grant-limit-exceeded", `Container grant limit (${MAX_CARVE_GRANTS}) exceeded at: ${firstExcess}`);
  }
  const grantKeys = new Set(grants.map(key));
  const keptWhole = [...rw, ...ro];
  const emitted = new Set(keptWhole.map(key));
  const limited: string[] = [];
  let remainingEntries = MAX_CARVE_ENTRIES;
  const chainFolders = [...chain.values()].sort((left, right) => left.length - right.length);
  for (const folder of chainFolders) {
    // A grant kept whole already opens its subtree, including the chain folders down to a deeper grant inside it.
    if (keptWhole.some(kept => covers(kept, folder))) continue;
    const enclosing = oracleNearestEnclosing(folder, grants, lookups.foldsCase);
    if (enclosing === undefined) continue;
    // A surviving grant reopens its subtree inside a carved deny. Denies inside that grant still apply.
    const activeDenies = readDenies.filter(deny => !covers(deny, enclosing));
    if (activeDenies.some(deny => covers(deny, folder))) continue;
    const candidates = new Map<string, string>();
    try {
      const children = lookups.children(folder, remainingEntries + 1);
      if (children.length > remainingEntries) {
        remainingEntries = 0;
        limited.push(folder);
        continue;
      }
      remainingEntries -= children.length;
      for (const name of children) {
        const child = posix.join(folder, name);
        if (child === "/dev" || chain.has(key(child))) continue;
        let resolved: string;
        try {
          resolved = lookups.canonical(child);
        } catch (error) {
          if (isAbsent(error)) continue;
          throw error;
        }
        const resolvedKey = key(resolved);
        if (!covers(enclosing, resolved) || !lookups.exists(resolved) || resolved === "/dev" || chain.has(resolvedKey)
          || grantKeys.has(resolvedKey) || emitted.has(resolvedKey)) continue;
        if (activeDenies.some(deny => covers(deny, resolved))) continue;
        if (resolvedKey !== key(child)
          && (chainFolders.some(path => covers(resolved, path))
            || grants.some(path => covers(resolved, path) || covers(path, resolved)))) continue;
        candidates.set(resolvedKey, resolved);
      }
    } catch {
      throw new PosixContainerPolicyError("chain-unreadable", `Container cannot read chain folder: ${folder}`);
    }

    if (candidates.size === 0) continue;
    if (emitted.size + candidates.size > MAX_CARVE_GRANTS) {
      limited.push(folder);
      continue;
    }
    const canWrite = readwrite.some(root => key(root) === key(enclosing));
    const nextRw = [...rw];
    const nextRo = [...ro];
    for (const path of candidates.values()) {
      const output = canWrite && !writeFloor.some(floor => covers(floor, path)) ? nextRw : nextRo;
      output.push(path);
    }
    const next = finalize({ readwrite: nextRw, readonly: nextRo, denied });
    if (next.readwrite.length + next.readonly.length > MAX_CARVE_GRANTS) {
      limited.push(folder);
      continue;
    }
    rw = nextRw;
    ro = nextRo;
    final = next;
    for (const id of candidates.keys()) emitted.add(id);
  }
  return {
    ...final,
    chainFolders,
    ...(carvedWriteRoots.length > 0 ? { carvedWrites: { roots: carvedWriteRoots, readonly: carvedWriteFloor } } : {}),
    ...(limited.length > 0 ? { carvedReadLimitedAt: limited } : {}),
  };
}

function rankRows(
  model: PolicyModel, nestedRule: NestedGrantRule, lookups: PosixPolicyLookups,
  inspectWriteRoots?: (roots: readonly string[]) => void,
): PosixFilesystemGrants {
  const canonicalRows = { ...model, rows: model.rows.map((row) => ({ ...row, path: canonicalPath(row.path, row.literal, lookups) })) };
  const rows: MxcPolicyRows = mxcPolicyRows(canonicalRows);
  if (nestedRule === "most-specific" && rows.writeGrants.includes("/")) {
    throw new PosixContainerPolicyError("root-write-grant", "Container cannot grant write access to /");
  }
  const key = (path: string) => pathKey(path, lookups.foldsCase);
  const covers = (root: string, path: string) => oracleAtOrUnder(path, root, lookups.foldsCase);
  const strictlyCovers = (root: string, path: string) => key(root) !== key(path) && covers(root, path);
  const coveredBy = (path: string, roots: readonly string[]) => roots.some((root) => covers(root, path));
  const dedupe = (paths: readonly string[]) => {
    const seen = new Set<string>();
    return paths.filter((path) => {
      const id = key(path);
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    });
  };

  for (const pierce of rows.floorPierces) {
    const rule = rows.userDenies.find((deny) => covers(deny, pierce));
    if (rule !== undefined) throw userDenyCoversPierce(rule, pierce);
  }
  const pierces = new Set(rows.floorPierces.map(key));
  const readDenies = dedupe([
    ...rows.readDenies, ...rows.protectedFloor.filter((floor) => !pierces.has(key(floor))), ...rows.userDenies,
  ]);
  const readDenyKeys = new Set(readDenies.map(key));
  const readSurvives = (path: string) => !readDenyKeys.has(key(path))
    && !coveredBy(path, rows.userDenies)
    && (!coveredBy(path, rows.protectedFloor) || coveredBy(path, rows.floorPierces))
    && lookups.exists(path);
  const writeFloorRows = [...rows.writeFloor, ...rows.protectedFloor];
  const writeSurvives = (path: string) => !coveredBy(path, writeFloorRows);
  const admittedWriteRoots = dedupe(rows.writeGrants);
  inspectWriteRoots?.(admittedWriteRoots);
  const writable = admittedWriteRoots.filter(readSurvives);
  const writableGrants = writable.filter(writeSurvives);
  const readonlyGrants = [
    ...dedupe(rows.readGrants).filter(readSurvives), ...writable.filter((path) => !writeSurvives(path)),
  ];
  const finalize = (carved: MxcFilesystemGrants): MxcFilesystemGrants => {
    const { readwrite, readonly: requestedReadonly } = carved;
    const requestedGrants = [...readwrite, ...requestedReadonly];
    const reachedDenies = carved.denied.filter((deny) => requestedGrants.some((grant) => strictlyCovers(grant, deny)));
    const retainedDenies: string[] = [];
    for (const deny of reachedDenies.toSorted((a, b) => a.length - b.length)) {
      const parent = oracleNearestEnclosing(deny, retainedDenies, lookups.foldsCase);
      if (parent === undefined || (nestedRule === "most-specific" && requestedGrants.some(
        (grant) => strictlyCovers(parent, grant) && strictlyCovers(grant, deny),
      ))) {
        retainedDenies.push(deny);
      }
    }
    const retained = new Set(retainedDenies);
    const denied = reachedDenies.filter((deny) => retained.has(deny));

    if (nestedRule === "deny-wins") {
      for (const grant of requestedGrants) {
        const deny = denied.find((path) => strictlyCovers(path, grant));
        if (deny !== undefined) {
          throw new PosixContainerPolicyError("nested-grant-under-deny", `Container grant ${grant} is nested under deny ${deny}`);
        }
      }
    }

    const writeFloor = writeFloorRows.filter((path) => readwrite.some((grant) => strictlyCovers(grant, path)));
    const writableKeys = new Set(readwrite.map(key));
    // Seatbelt renders nested read-only rows as write denies. An additive read
    // beneath an effective write grant needs no such row. Keep floor-demoted
    // grants and read exceptions whose covering write grant was carved away.
    const readOnlyGrants = nestedRule === "deny-wins" ? requestedReadonly.filter(path =>
      !writeSurvives(path) || !readwrite.some(grant => oracleAtOrUnder(path, grant, false))) : requestedReadonly;
    const readonly = dedupe([
      ...readOnlyGrants, ...writeFloor.filter((path) => {
        const deny = oracleNearestEnclosing(path, denied, lookups.foldsCase);
        if (deny === undefined) return true;
        if (nestedRule === "deny-wins") return false;
        const write = oracleNearestEnclosing(path, readwrite, lookups.foldsCase);
        return write !== undefined && write.length > deny.length;
      }),
    ]).filter((path) => !writableKeys.has(key(path)));

    return { readwrite, readonly, denied };
  };
  const result = nestedRule === "deny-wins"
    ? carveGrants(writableGrants, readonlyGrants, readDenies, writeFloorRows, lookups, finalize)
    : { ...finalize({ readwrite: writableGrants, readonly: readonlyGrants, denied: readDenies }), chainFolders: [] };
  oracleAssertDenyOutcomes(readDenies, writeFloorRows, result, lookups.foldsCase, nestedRule);
  const deniedKeys = new Set(result.denied.map(key));
  return { ...result, ungrantedDenies: readDenies.filter(deny => !deniedKeys.has(key(deny))) };
}

function bubblewrapReadBase(result: PosixFilesystemGrants, lookups: PosixPolicyLookups): PosixFilesystemGrants {
  if (!result.readonly.includes("/")) return result;

  const children = lookups.children("/", MAX_CARVE_ENTRIES + 1);
  if (children.length > MAX_CARVE_ENTRIES) {
    throw new PosixContainerPolicyError("grant-limit-exceeded", "Container cannot enumerate the root within its grant limit");
  }
  const readonly = result.readonly.filter((path) => path !== "/");
  const excluded = [...BUBBLEWRAP_PRIVATE_MOUNTS, ...result.denied, ...result.readwrite, ...readonly];
  const rootGrants = new Set<string>();
  for (const name of children) {
    const path = posix.join("/", name);
    if (BUBBLEWRAP_PRIVATE_MOUNTS.some((root) => oracleAtOrUnder(path, root, false)) || !lookups.readable(path)) continue;

    const canonical = canonicalPath(path, true, lookups);
    if (canonical === "/" || !lookups.exists(canonical) || excluded.some((root) => oracleAtOrUnder(canonical, root, false))) continue;
    rootGrants.add(canonical);
  }

  for (const path of rootGrants) {
    let parent = posix.dirname(path);
    while (parent !== "/" && !rootGrants.has(parent)) parent = posix.dirname(parent);
    if (parent === "/") readonly.push(path);
  }
  return { ...result, readonly };
}

function applyBubblewrapRows(result: PosixFilesystemGrants, lookups: PosixPolicyLookups): PosixFilesystemGrants {
  const { readwrite, readonly, denied } = bubblewrapReadBase(result, lookups);
  const enclosingRows = [...readwrite, ...readonly, ...denied];
  const writeRows = new Set(readwrite);
  const pins = new Set<string>();
  const placeholders: BubblewrapPlaceholder[] = [];
  const watched: MxcWatchedRow[] = [];
  const projectedReadonly: string[] = [];
  const projectedDenied: string[] = [];
  // A nested write root is a mount point, but the folders above it inside the enclosing write root are not. Renaming one
  // of them carries the nested mount, and every row below it, away, so each existing folder between the two is pinned.
  for (const path of readwrite) {
    const parent = posix.dirname(path);
    if (parent === path) continue;
    const enclosing = oracleNearestEnclosing(parent, enclosingRows, false);
    if (enclosing === undefined || !writeRows.has(enclosing)) continue;
    for (let folder = parent; folder !== enclosing; folder = posix.dirname(folder)) {
      if (lookups.directoryIdentity(folder) !== undefined) pins.add(folder);
    }
  }
  for (const [path, isDenied] of [
    ...readonly.map((path) => [path, false] as const),
    ...denied.map((path) => [path, true] as const),
  ]) {
    const parent = posix.dirname(path);
    const enclosing = oracleNearestEnclosing(parent, enclosingRows, false);
    const exists = lookups.exists(path);
    if (exists) (isDenied ? projectedDenied : projectedReadonly).push(path);
    if (enclosing === undefined || !writeRows.has(enclosing)) continue;
    for (let folder = parent; folder !== enclosing; folder = posix.dirname(folder)) {
      if (!exists || lookups.directoryIdentity(folder) !== undefined) pins.add(folder);
    }
    if (exists) continue;

    const parents: string[] = [];
    let ancestor = parent;
    let identity = lookups.directoryIdentity(ancestor);
    while (identity === undefined && ancestor !== enclosing && !lookups.exists(ancestor)) {
      parents.unshift(ancestor);
      ancestor = posix.dirname(ancestor);
      identity = lookups.directoryIdentity(ancestor);
    }
    if (identity === undefined) {
      throw new PosixContainerPolicyError("placeholder-parent-unproved", `Container cannot prove a parent of: ${path}`);
    }
    if (lookups.watchedRoots?.some((root) => oracleAtOrUnder(enclosing, root, lookups.foldsCase)) === true) {
      // Neither emitted nor created: the nearest existing folder's identity, checked again at the start and the release.
      watched.push({ path, anchor: ancestor, volumeSerial: String(identity.device), fileId: String(identity.inode),
        ...(identity.birth === undefined ? {} : { birth: String(identity.birth) }) });
      for (const folder of parents) pins.delete(folder);
      continue;
    }
    placeholders.push({ path, ancestor, ...identity, parents });
    projectedDenied.push(path);
  }

  const writable = [...readwrite, ...pins];
  const firstExcess = [...writable, ...projectedReadonly, ...projectedDenied][MAX_CARVE_GRANTS];
  if (firstExcess !== undefined) {
    throw new PosixContainerPolicyError("grant-limit-exceeded", `Container grant limit (${MAX_CARVE_GRANTS}) exceeded at: ${firstExcess}`);
  }
  return { ...result, readwrite: writable, readonly: projectedReadonly, denied: projectedDenied, pins: [...pins], placeholders,
    ...(watched.length === 0 ? {} : { watched }) };
}

/** Rank the literal rows and retain the carve information needed to render the profile. */
export function oracleRankPosixContainerRows(
  model: PolicyModel, backend: ContainerBackend, lookups: PosixPolicyLookups,
  inspectWriteRoots?: (roots: readonly string[]) => void,
): PosixFilesystemGrants {
  const rule = Object.hasOwn(NESTED_GRANT_RULE, backend) ? NESTED_GRANT_RULE[backend] : undefined;
  if (rule === undefined) throw new PosixContainerPolicyError("backend-unmeasured", `Container precedence is unmeasured for ${backend}`);
  const result = rankRows(model, rule, lookups, inspectWriteRoots);
  return backend === "bubblewrap" ? applyBubblewrapRows(result, lookups) : result;
}

/**
 * The deny-wins check from the old ranking's `finalize`, verbatim apart from its closure's helpers, which are spelled out
 * here with the old ranking's `strictlyCovers`: a grant strictly inside a kept deny is refused, naming the first such deny.
 */
export function oracleAssertNoGrantUnderDeny(requestedGrants: readonly string[], denied: readonly string[], foldsCase: boolean): void {
  const key = (path: string) => pathKey(path, foldsCase);
  const covers = (root: string, path: string) => oracleAtOrUnder(path, root, foldsCase);
  const strictlyCovers = (root: string, path: string) => key(root) !== key(path) && covers(root, path);
  for (const grant of requestedGrants) {
    const deny = denied.find((path) => strictlyCovers(path, grant));
    if (deny !== undefined) {
      throw new PosixContainerPolicyError("nested-grant-under-deny", `Container grant ${grant} is nested under deny ${deny}`);
    }
  }
}
