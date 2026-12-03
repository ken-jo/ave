import type { LedgerEntry } from "./ledger.js";

type LifecycleOutcome =
  | { state: "settled"; generation: LedgerEntry; pendingRollback?: true }
  | { state: "replacing"; target: RepairTarget }
  | { state: "withheld-ambiguous" | "repairing"; target: RepairTarget }
  | { state: "removed" };

export type PackageLifecycle = LifecycleOutcome & { retained: readonly LedgerEntry[] };

export interface RepairTarget {
  kind: LedgerEntry["kind"];
  name: string;
  canRepair: boolean;
  version?: string;
}

interface LifecycleEvidence {
  target: RepairTarget;
  retained: readonly LedgerEntry[];
  unavailable: boolean;
  repair?: { selected: LedgerEntry | undefined; beforeMatches: boolean };
  journal?: { predecessor?: LedgerEntry; abortToAbsence: boolean };
  held: boolean;
  selected?: LedgerEntry;
}

function selectedState(generation: LedgerEntry | undefined): LifecycleOutcome {
  return generation && !generation.settingsBinding?.removed ? { state: "settled", generation } : { state: "removed" };
}

function outcome(evidence: LifecycleEvidence): LifecycleOutcome {
  const { target, repair, journal } = evidence;
  if (evidence.unavailable) return { state: "withheld-ambiguous", target: { ...target, canRepair: false } };
  if (repair) {
    if (repair.selected) return selectedState(repair.selected);
    return { state: repair.beforeMatches ? "repairing" : "withheld-ambiguous", target };
  }
  if (journal?.predecessor) return { state: "settled", generation: journal.predecessor, pendingRollback: true };
  if (journal?.abortToAbsence) return { state: "replacing", target: { ...target, canRepair: false } };
  if (journal || evidence.held) return { state: "withheld-ambiguous", target };
  return selectedState(evidence.selected);
}

export function resolvePackageLifecycle(evidence: LifecycleEvidence): PackageLifecycle {
  return { ...outcome(evidence), retained: evidence.retained };
}
