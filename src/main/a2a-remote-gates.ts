import type { SettingsService } from "../data/settings-store.js";
import { resolveEnvBackedBoolean } from "../shared/env-backed-settings.js";

// The receiver bearer's secret key. It lives here, not in the runtime module, so the boot-time receiver lifecycle can name it without loading
// the remote runtime (store, client, transport) that stays unloaded while both gates are off.
export const A2A_REMOTE_RECEIVER_SECRET_KEY = "a2a.remote.receiver-bearer";

export interface A2ARemoteGateSnapshot {
  outboundRouting: boolean;
  receiverProfile: boolean;
}

// Boot-only immutable snapshot; neither gate widens loopback access.
export function snapshotA2ARemoteGates(
  settings: Pick<SettingsService, "get">,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Readonly<A2ARemoteGateSnapshot> {
  const features = settings.get("features");
  // Same rule, same registry, same fail-closed `=== true` as the loopback gates in local-api-server.ts — see resolveLoopbackRouteFamilies.
  return Object.freeze({
    outboundRouting: resolveEnvBackedBoolean(
      "features.a2aRemoteRouting",
      features?.a2aRemoteRouting === true,
      env,
      false,
    ),
    receiverProfile: resolveEnvBackedBoolean(
      "features.a2aRemoteReceiver",
      features?.a2aRemoteReceiver === true,
      env,
      false,
    ),
  });
}

// Remote A2A exists only when at least one gate is on; with both off there is no runtime to build.
export function isA2ARemoteEnabled(gates: Readonly<A2ARemoteGateSnapshot>): boolean {
  return gates.outboundRouting || gates.receiverProfile;
}
