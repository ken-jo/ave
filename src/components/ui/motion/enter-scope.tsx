import { createContext, useContext, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { isMotionReady } from "./motion-ready.js";

/**
 * "New since this surface went live" (docs/DESIGN.md, Motion R2). A surface's first non-empty population is what was
 * already there — a saved chat opening, a session switch — so none of it enters. After that commit the scope is live, and
 * an item whose id it has never committed enters once. A remount of a committed id (regrouping, a key change) stays still,
 * and a new `scopeKey` starts a new population.
 */
interface ScopeState {
  key: string;
  live: boolean;
  committed: Set<string>;
}

interface EnterScopeApi {
  entersLive(id: string): boolean;
  commit(id: string): void;
}

const EnterScopeContext = createContext<EnterScopeApi | null>(null);

export function EnterScope({ scopeKey, populated, children }: {
  /** Changing it starts a new population: a different session, project or list. */
  scopeKey: string;
  /** Whether this commit renders any item; the first commit that does is the population. */
  populated: boolean;
  children: ReactNode;
}) {
  const state = useRef<ScopeState>({ key: scopeKey, live: false, committed: new Set() });
  if (state.current.key !== scopeKey) state.current = { key: scopeKey, live: false, committed: new Set() };
  const api = useMemo<EnterScopeApi>(() => ({
    entersLive: (id) => state.current.live && !state.current.committed.has(id) && isMotionReady(),
    commit: (id) => {
      state.current.committed.add(id);
    },
  }), []);
  // Children's layout effects run first, so the population's own items have committed before the scope goes live.
  useLayoutEffect(() => {
    if (populated) state.current.live = true;
  });
  return <EnterScopeContext.Provider value={api}>{children}</EnterScopeContext.Provider>;
}

/**
 * Whether this item arrives live and should play its enter. Decided once, at mount. Outside a scope nothing is known to
 * be new, so nothing enters.
 */
export function useEntersLive(id: string | undefined): boolean {
  const scope = useContext(EnterScopeContext);
  const [enters] = useState(() => id !== undefined && scope !== null && scope.entersLive(id));
  useLayoutEffect(() => {
    if (id !== undefined) scope?.commit(id);
  }, [scope, id]);
  return enters;
}
