import { useEffect, useState } from "react";

/** Whole minutes until `endsAt`, counted up so the last minute reads 1. */
export function useMinutesLeft(endsAt: number | null): number {
  const [, setTick] = useState(0);
  useEffect(() => {
    if (endsAt === null) return;
    const timer = setInterval(() => setTick((tick) => tick + 1), 10_000);
    return () => clearInterval(timer);
  }, [endsAt]);
  return endsAt === null ? 0 : Math.max(1, Math.ceil((endsAt - Date.now()) / 60_000));
}
