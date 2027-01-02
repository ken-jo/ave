interface WatchedPairings {
  subscribe(listener: () => void): () => void;
  ownerSnapshot(): { readonly shares: readonly { readonly expiresAt: number | null }[] };
}

/** Node clamps a longer delay to one millisecond. */
const LONGEST_TIMER_MS = 2_147_483_647;

/** Calls `check` whenever a share may have ended: at each change of the pairings, and when the next share runs out, which changes nothing in the store. */
export function watchPairingEnds(pairings: WatchedPairings, check: () => void): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const look = () => {
    clearTimeout(timer);
    check();
    const ends = pairings.ownerSnapshot().shares.flatMap(({ expiresAt }) => expiresAt === null ? [] : [expiresAt]);
    if (ends.length === 0) return;
    timer = setTimeout(look, Math.min(Math.max(Math.min(...ends) - Date.now(), 0) + 1, LONGEST_TIMER_MS));
    timer.unref?.();
  };
  const unsubscribe = pairings.subscribe(look);
  look();
  return () => { unsubscribe(); clearTimeout(timer); };
}
