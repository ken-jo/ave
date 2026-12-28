import { useCallback, useEffect, useRef, useState } from "react";
import type { SandboxCapabilityInfo } from "../../../shared/sandbox-capability-info.js";
import type { AveApi, AvePermissionApi } from "../types.js";

const CAPABILITY_QUERY_ATTEMPTS = 3;
const CAPABILITY_QUERY_RETRY_MS = 1_000;

/** Read the host snapshot; a failed query is uncertainty, never an execution plan. The snapshot is re-read when settings change and
 * when main reports a sandbox status change, since the Windows MXC check can settle seconds after the first read. */
export function useSandboxCapability(
  permission: (Pick<AvePermissionApi, "sandboxCapability"> & Partial<Pick<AvePermissionApi, "onSandboxCapabilityChanged">>) | undefined,
  subscribeToSettings?: AveApi["onSettingsUpdated"],
) {
  const [capability, setCapability] = useState<SandboxCapabilityInfo | null>(null);
  const [statusQueryFailed, setStatusQueryFailed] = useState(false);
  const mounted = useRef(false);
  const generation = useRef(0);
  const retryTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const refresh = useCallback(async (): Promise<SandboxCapabilityInfo | null> => {
    const current = ++generation.current;
    clearTimeout(retryTimer.current);
    let attempts = 0;
    const query = async (): Promise<SandboxCapabilityInfo | null> => {
      attempts += 1;
      try {
        if (typeof permission?.sandboxCapability !== "function") throw new Error("Sandbox capability query unavailable");
        const next = await permission.sandboxCapability();
        if (mounted.current && current === generation.current) {
          setCapability(next);
          setStatusQueryFailed(false);
        }
        return next;
      } catch {
        if (mounted.current && current === generation.current) {
          setStatusQueryFailed(true);
          if (attempts < CAPABILITY_QUERY_ATTEMPTS) {
            retryTimer.current = setTimeout(() => { void query(); }, CAPABILITY_QUERY_RETRY_MS);
          }
        }
        return null;
      }
    };
    return query();
  }, [permission]);

  useEffect(() => {
    mounted.current = true;
    void refresh();
    // A status hint or explicit refresh always reads immediately. It also
    // covers any earlier settings notification from the same dispatch.
    const unsubscribe = subscribeToSettings?.(() => {
      const current = ++generation.current;
      queueMicrotask(() => {
        if (current === generation.current) void refresh();
      });
    });
    const unsubscribeSandbox = permission?.onSandboxCapabilityChanged?.(() => { void refresh(); });
    return () => {
      mounted.current = false;
      generation.current += 1;
      clearTimeout(retryTimer.current);
      unsubscribe?.();
      unsubscribeSandbox?.();
    };
  }, [refresh, subscribeToSettings, permission]);

  return { capability, statusQueryFailed, refresh };
}
