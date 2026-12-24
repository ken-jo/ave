import { useEffect, useMemo, useRef, useState } from "react";
import {
  DEFAULT_SUBSCRIPTION_RUNTIME_CAPABILITIES,
  isSubscriptionRuntimeProvableOnUse,
  type SubscriptionChatRuntimeSelection,
  type SubscriptionRuntimeCapabilities,
} from "../../../shared/subscription-runtime.js";
import type { AveApi } from "../types.js";
import { selectSubscriptionRuntimeUiPolicy, type SubscriptionRuntimeUiPolicy } from "../utils/subscription-runtime-ui-policy.js";

/** What a composer may offer on `runtime`, from its verified status. Null asks nothing and allows what an API route allows. Keep the
 * object stable while the runtime is the same: a new one reads the status again. */
export function useSubscriptionRuntimePolicy(
  api: AveApi, runtime: SubscriptionChatRuntimeSelection | null, settingsLoaded: boolean,
): SubscriptionRuntimeUiPolicy {
  const [status, setStatus] = useState<{
    runtime: SubscriptionChatRuntimeSelection; capabilities: SubscriptionRuntimeCapabilities; provableOnUse: boolean;
  } | null>(null);
  const [revision, setRevision] = useState(0);
  const requestRef = useRef(0);
  const revisionByProviderRef = useRef(new Map<string, number>());

  useEffect(() => {
    if (!runtime) return;
    return api.onSubscriptionRuntimeStatusUpdated((event) => {
      if (runtime.provider !== event.provider) return;
      if (event.revision <= (revisionByProviderRef.current.get(event.provider) ?? 0)) return;
      revisionByProviderRef.current.set(event.provider, event.revision);
      // Invalidate synchronously before React schedules the re-probe. A status response that was already in flight must not put
      // stale capabilities back after logout, login, verification, or a runtime reconfiguration.
      requestRef.current += 1;
      setStatus(null);
      setRevision(event.revision);
    });
  }, [api, runtime]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: a new status revision reads the status again.
  useEffect(() => {
    if (!runtime) return;
    setStatus(null);
    const { provider } = runtime;
    let poll: number | undefined;
    const readStatus = async (refresh = false): Promise<void> => {
      window.clearTimeout(poll);
      const request = ++requestRef.current;
      const result = await (refresh
        ? api.subscriptionRuntimeStatus(provider, { refresh: true })
        : api.subscriptionRuntimeStatus(provider)).catch(() => null);
      if (request !== requestRef.current) return;
      const read = result?.ok && result.status.provider === provider ? result.status : null;
      if (read?.connection === "pending" || read?.pendingLogin != null) {
        poll = window.setTimeout(() => void readStatus(), 3_000);
      }
      setStatus({
        runtime,
        capabilities: read?.capabilities ?? DEFAULT_SUBSCRIPTION_RUNTIME_CAPABILITIES,
        provableOnUse: read !== null && isSubscriptionRuntimeProvableOnUse(read),
      });
    };
    const handleFocus = () => void readStatus(true);
    void readStatus();
    window.addEventListener("focus", handleFocus);
    return () => {
      window.clearTimeout(poll);
      window.removeEventListener("focus", handleFocus);
      requestRef.current += 1;
    };
  }, [api, runtime, revision]);

  // The status of an earlier runtime never speaks for this one.
  const current = status?.runtime === runtime ? status : null;
  return useMemo(() => selectSubscriptionRuntimeUiPolicy({
    activeSubscriptionRuntime: runtime,
    settingsLoaded,
    capabilities: current?.capabilities ?? null,
    provableOnUse: current?.provableOnUse ?? false,
  }), [runtime, settingsLoaded, current]);
}
