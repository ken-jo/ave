import { createContext, useContext, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { isMotionReady } from "./motion-ready.js";

/**
 * "New since this surface went live" (docs/DESIGN.md, Motion R2). The scope is told the ids of everything its data holds.
 * The first non-empty list for a `scopeKey` is the population: all of it was already there (a saved chat opening, a
 * session switch, a checkpoint view and back), whether or not its item has mounted yet, so an item that mounts later — a
 * collapsed group expanded, a forced-open search, a regroup — stays still. After that, an id the scope has never been
 * told enters once, when its item mounts in the commit that brought it. A new `scopeKey` starts a new population.
 */
interface ScopeState {
  key: string;
  generation: number;
  entries: number;
  /** Every id the data has held since the population, ids of this commit included once it has committed. */
  known: Set<string> | null;
}

interface EnterScopeApi {
  entersLive(id: string): boolean;
  generation(): number;
}

const EnterScopeContext = createContext<EnterScopeApi | null>(null);

export function EnterScope({ scopeKey, ids, entryCount = 0, children }: {
  /** Changing it starts a new population: a different session, project or list. */
  scopeKey: string;
  /** The ids of every item the data holds now, rendered or not. */
  ids: readonly string[];
  entryCount?: number;
  children: ReactNode;
}) {
  const state = useRef<ScopeState>({ key: scopeKey, generation: 0, entries: 0, known: null });
  if (state.current.key !== scopeKey) {
    state.current = { key: scopeKey, generation: state.current.generation + 1, entries: 0, known: null };
  }
  // The population is decided during render, before any item of it renders.
  if (state.current.known === null && (ids.length || entryCount)) {
    state.current.known = new Set(ids);
    state.current.entries = entryCount;
  }
  const api = useMemo<EnterScopeApi>(() => ({
    entersLive: (id) => state.current.known !== null && !state.current.known.has(id)
      && !(id.startsWith("entry:") && Number(id.slice(6)) < state.current.entries) && isMotionReady(),
    generation: () => state.current.generation,
  }), []);
  // After the commit, this commit's arrivals are known: a later remount of them is not an arrival.
  useLayoutEffect(() => {
    const known = state.current.known;
    if (known) for (const id of ids) known.add(id);
    state.current.entries = Math.max(entryCount, state.current.entries);
  }, [ids, entryCount]);
  return <EnterScopeContext.Provider value={api}>{children}</EnterScopeContext.Provider>;
}

/**
 * Whether this item arrives live and should play its enter. Decided once, at mount, and dropped when the scope starts a
 * new population (an item reused across a session switch is not an arrival there). Outside a scope nothing is known to be
 * new, so nothing enters.
 */
export function useEntersLive(id: string | undefined): boolean {
  const scope = useContext(EnterScopeContext);
  const [decision] = useState(() => ({
    enters: id !== undefined && (scope?.entersLive(id) ?? false),
    generation: scope?.generation() ?? 0,
  }));
  return decision.enters && scope !== null && decision.generation === scope.generation();
}
