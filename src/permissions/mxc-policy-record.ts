import type { BigIntStats } from "node:fs";
import { win32 } from "node:path";
import { admitLocalPath, admitLocalRoute, assertLocalityDecisionUsable, localFs } from "../shared/local-path-io.js";
import { admitWindowsReparse, pinWindowsPaths, windowsObjectKey, windowsPathKey, type WindowsPathFacts } from "../shared/windows-path-facts.js";
import { isWindowsPathKindHelperUnavailable } from "../shared/windows-paths/path-kind-errors.js";
import type { AdmittedObligation, ObligationSet, UnresolvedReason } from "./admitted-obligation.js";

// Two changes in one clock tick leave the same time, so a time this close to the clock proves nothing about the listing after it. The margin is wider than the slowest tick of the file system clock (15.6 ms) and the host clock's distance from it.
const SETTLED_MS = 100n;
const NS_PER_MS = 1_000_000n;

// Refusals the spelling alone decides: no change on disk makes such a row resolve.
const SPELLING_REASONS: ReadonlySet<UnresolvedReason> = new Set(["unbound-rooted", "drive-relative", "relative", "share"]);

interface FolderStamp {
  readonly path: string;
  readonly dev: bigint;
  readonly ino: bigint;
  readonly changeTime: bigint;
}

interface GitMarkerObservation {
  readonly path: string;
  readonly parentIdentity: string;
  readonly vacant: boolean;
}

/** Whether `facts` still show the object, or the missing name, an obligation was admitted for. */
export function matchesAdmittedPath(path: string, obligation: AdmittedObligation, facts: WindowsPathFacts | undefined): boolean {
  if (!facts || admitWindowsReparse(facts, "grant") !== true) return false;
  if (obligation.kind === "missing" ? facts.exists !== false : facts.exists !== true
    || facts.directory !== obligation.directory || facts.canonical === null || windowsPathKey(facts.canonical) !== windowsPathKey(path)) return false;
  const existing = [...facts.ancestors, facts].filter(component => component.exists === true);
  const anchor = existing.at(-1)?.canonical;
  return anchor != null && windowsPathKey(anchor) === windowsPathKey(obligation.anchorTarget)
    && existing.length === obligation.chain.length
    && existing.every((component, index) => {
      const identity = obligation.chain[index];
      return identity !== undefined && windowsObjectKey(identity) === windowsObjectKey(component);
    });
}

/** The parts of path facts a container policy depends on. */
export function policyPathFacts(facts: readonly WindowsPathFacts[]) {
  return facts.map(row => [...row.ancestors, row].map(part => [part.exists,
    part.exists === true ? windowsObjectKey(part) : null, part.canonical, part.directory, part.reparseTag, part.reparseTarget]));
}

/**
 * What one container policy was read from, written down where each row and each listing is made: the rows asked for, every object and
 * missing name they were admitted to, and every folder listed for a pattern with its identity and change time from before the listing.
 * While all of it is unchanged, building the policy again gives the same rows.
 */
export class MxcPolicyRecord {
  private question = "";
  private readonly objects = new Map<string, AdmittedObligation>();
  private readonly routes = new Map<string, string>();
  private readonly folders: FolderStamp[] = [];
  private readonly markers: GitMarkerObservation[] = [];
  private granted: { readonly paths: readonly string[]; readonly facts: string } | undefined;
  private reason: string | undefined;

  /** Why this record cannot stand in for a new build. */
  get unchecked(): string | undefined {
    return this.reason ?? (this.granted === undefined ? "incomplete" : undefined);
  }

  leaveUnchecked(reason: string): void {
    this.reason ??= reason;
  }

  ask(question: string): void {
    this.question = question;
  }

  admit(set: ObligationSet): void {
    for (const entry of set.admitted) {
      // The whole chain is in the key: two answers for one path inside a build are both kept, and no later state matches both.
      this.objects.set([windowsPathKey(entry.target), entry.kind, ...entry.chain.map(windowsObjectKey)].join("\0"), entry);
      if (windowsPathKey(entry.origin.row) !== windowsPathKey(entry.target)) this.routes.set(entry.origin.row, entry.target);
    }
    if (set.unresolved.some(({ reason }) => !SPELLING_REASONS.has(reason))) this.leaveUnchecked("unresolved row");
  }

  observeMarkers(markers: readonly GitMarkerObservation[]): void {
    this.markers.push(...markers);
  }

  /** Reads a folder, or a reparse entry, before it is listed or judged. */
  stamp(path: string): BigIntStats | undefined {
    const clock = BigInt(Date.now());
    const stats = localFs.lstatBigint(admitLocalPath(path));
    if (stats === undefined) return undefined;
    if (stats.ctimeNs <= 0n) this.leaveUnchecked("unreadable folder time");
    else if (stats.ctimeNs / NS_PER_MS + SETTLED_MS >= clock) this.leaveUnchecked("folder changed just now");
    this.folders.push({ path, dev: stats.dev, ino: stats.ino, changeTime: stats.ctimeNs });
    return stats;
  }

  /** The facts of the rows handed over. Identities and times are compared only on volumes that keep them: NTFS. */
  complete(paths: readonly string[], facts: readonly WindowsPathFacts[]): void {
    this.granted = { paths, facts: JSON.stringify(policyPathFacts(facts)) };
    this.requireNtfs(facts);
  }

  private requireNtfs(facts: readonly WindowsPathFacts[]): boolean {
    const volumes = new Set<bigint>();
    for (const part of facts.flatMap(row => [...row.ancestors, row])) {
      if (part.exists !== true) continue;
      if (part.fileSystemName !== "NTFS" || part.volumeSerialNumber === null) {
        this.leaveUnchecked("not an NTFS volume");
        return false;
      }
      volumes.add(BigInt(part.volumeSerialNumber));
    }
    if (this.folders.every(folder => volumes.has(folder.dev))) return true;
    this.leaveUnchecked("folder on an unproven volume");
    return false;
  }

  /** What differs from the record now, or undefined while everything still holds. Reads folder times first: they are the cheapest. */
  difference(question: string): string | undefined {
    if (this.unchecked !== undefined || this.granted === undefined) return this.unchecked;
    if (question !== this.question) return "rows";
    try {
      return this.folderDifference() ?? this.routeDifference() ?? this.objectDifference(this.granted);
    } catch (error) {
      // A failed drive query or a helper that does not answer refuses. Any other failed read proves nothing here, and the new build judges it.
      assertLocalityDecisionUsable();
      if (isWindowsPathKindHelperUnavailable(error)) throw error;
      return "unreadable";
    }
  }

  private folderDifference(): string | undefined {
    return this.folders.every(({ path, dev, ino, changeTime }) => {
      const now = localFs.lstatBigint(admitLocalPath(path));
      return now !== undefined && now.dev === dev && now.ino === ino && now.ctimeNs === changeTime;
    }) ? undefined : "folder";
  }

  private routeDifference(): string | undefined {
    for (const [row, target] of this.routes) {
      const { physical } = admitLocalRoute(row, { projectMissing: true });
      if (physical === undefined || windowsPathKey(physical) !== windowsPathKey(target)) return "link";
    }
    return undefined;
  }

  private objectDifference(granted: { readonly paths: readonly string[]; readonly facts: string }): string | undefined {
    const files = new Set([...this.objects.values()].filter(entry => entry.kind === "file").map(entry => windowsPathKey(entry.target)));
    // The helper cannot open a name below a file. While the file is the same object, nothing exists below it.
    const objects = [...this.objects.values()].filter(entry => entry.kind !== "missing" || !files.has(windowsPathKey(entry.anchorTarget)));
    const paths = [...new Set([...granted.paths, ...objects.map(entry => entry.target), ...this.markers.map(marker => marker.path)])];
    // The drive mappings are read again before anything on them is opened.
    for (const root of new Set(paths.map(path => win32.parse(path).root))) admitLocalPath(root);
    const facts = pinWindowsPaths(paths, { batch: true });
    const byPath = new Map(paths.map((path, index) => [path, facts[index]]));
    const grantedFacts = granted.paths.flatMap(path => byPath.get(path) ?? []);
    if (JSON.stringify(policyPathFacts(grantedFacts)) !== granted.facts) return "granted path";
    if (!objects.every(entry => matchesAdmittedPath(entry.target, entry, byPath.get(entry.target)))) return "path";
    const markerHolds = ({ path, parentIdentity, vacant }: GitMarkerObservation): boolean => {
      const fact = byPath.get(path);
      const anchor = fact?.ancestors.at(-1);
      return fact?.exists === !vacant && fact.reparseTag === 0 && anchor?.exists === true && windowsObjectKey(anchor) === parentIdentity;
    };
    if (!this.markers.every(markerHolds)) return "git marker";
    return this.requireNtfs(facts) ? undefined : this.unchecked;
  }
}
