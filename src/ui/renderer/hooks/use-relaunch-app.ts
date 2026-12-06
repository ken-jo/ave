import { useState } from "react";
import type { AppRelaunchError } from "../../../shared/app-relaunch.js";
import { getApi } from "../api-client.js";

/** Relaunch on an explicit user action; a thrown call reads as `relaunch-failed`. */
export function useRelaunchApp() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<AppRelaunchError | null>(null);
  const relaunch = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const result = await getApi().relaunchApp();
      if (!result.ok) setError(result.error);
    } catch {
      setError("relaunch-failed");
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, clearError: () => setError(null), relaunch };
}
