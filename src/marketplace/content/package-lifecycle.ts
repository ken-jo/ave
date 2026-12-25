import type { LedgerEntry } from "./ledger.js";

type LifecycleOutcome<Generation, Target extends RepairTarget<string>> =
  | { state: "settled"; generation: Generation; pendingRollback?: true; standalone?: never }
  | { state: "settled"; standalone: Pick<Target, "kind" | "name">; generation?: never; pendingRollback?: never }
  | { state: "replacing"; target: Target }
  | { state: "withheld-ambiguous" | "repairing"; target: Target }
  | { state: "removed" };

export type PackageLifecycle<Generation = LedgerEntry, Target extends RepairTarget<string> = RepairTarget> =
  LifecycleOutcome<Generation, Target> & { retained: readonly Generation[] };

export interface RepairTarget<Kind extends string = LedgerEntry["kind"]> {
  kind: Kind;
  name: string;
  canRepair: boolean;
  /** The ledger is missing: the person may remove these files by name, nothing else. */
  canRemove?: true;
  version?: string;
}

interface LifecycleEvidence<Generation, Target extends RepairTarget<string>> {
  target: Target;
  retained: readonly Generation[];
  unavailable: boolean;
  repair?: { selected: Generation | undefined; beforeMatches: boolean };
  journal?: { predecessor?: Generation; abortToAbsence: boolean };
  held: boolean;
  selected?: Generation;
  standalone: boolean;
  isRemoved?: (generation: Generation) => boolean;
}

function outcome<Generation, Target extends RepairTarget<string>>(evidence: LifecycleEvidence<Generation, Target>): LifecycleOutcome<Generation, Target> {
  const selectedState = (generation: Generation | undefined): LifecycleOutcome<Generation, Target> =>
    generation !== undefined && !evidence.isRemoved?.(generation) ? { state: "settled", generation } : { state: "removed" };
  const { target, repair, journal } = evidence;
  if (evidence.unavailable) return { state: "withheld-ambiguous", target: { ...target, canRepair: false } };
  if (repair) {
    if (repair.selected) return selectedState(repair.selected);
    return repair.beforeMatches ? { state: "repairing", target }
      : { state: "withheld-ambiguous", target: { ...target, canRepair: false } };
  }
  if (journal?.predecessor) return { state: "settled", generation: journal.predecessor, pendingRollback: true };
  if (journal?.abortToAbsence) return { state: "replacing", target: { ...target, canRepair: false } };
  if (journal || evidence.held) return { state: "withheld-ambiguous", target };
  if (!evidence.selected && evidence.standalone) return { state: "settled", standalone: { kind: target.kind, name: target.name } };
  return selectedState(evidence.selected);
}

export function resolvePackageLifecycle<Generation, Target extends RepairTarget<string>>(
  evidence: LifecycleEvidence<Generation, Target>,
): PackageLifecycle<Generation, Target> {
  return { ...outcome(evidence), retained: evidence.retained };
}
