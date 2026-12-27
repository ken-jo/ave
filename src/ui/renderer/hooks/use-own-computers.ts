import { useEffect, useState } from "react";
import type { OwnComputersSnapshot } from "../../../shared/own-computers.js";
import type { AveApi } from "../types.js";

/** The person's other computers as they are now; null until read, and in a window that may not read them. */
export function useOwnComputers(api: AveApi): OwnComputersSnapshot | null {
  const [computers, setComputers] = useState<OwnComputersSnapshot | null>(null);
  useEffect(() => {
    const refresh = async () => {
      const result = await api.ownComputers.snapshot().catch(() => null);
      setComputers(result?.ok ? result.snapshot : null);
    };
    void refresh();
    return api.ownComputers.onChanged(() => { void refresh(); });
  }, [api]);
  return computers;
}
