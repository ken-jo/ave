// Inject the persisted corporate CA before the first outbound request; changes require a new process.
import { resolveCorpCaConfig, type CorpCaConfig } from "../shared/corp-ca-config.js";
import { readPersistedSystemSectionSync } from "./persisted-settings-sync.js";

// {@link resolveCorpCaConfig} against the settings file for this profile.
export function readPersistedCorpCaConfigSync(
  userDataPath: string,
  env: NodeJS.ProcessEnv = process.env,
): CorpCaConfig {
  // An atomic settings replacement must never mix one policy's switch with another's trust anchor.
  const system = readPersistedSystemSectionSync(userDataPath);
  return resolveCorpCaConfig(
    {
      enabled: typeof system?.corpCaEnabled === "boolean" ? system.corpCaEnabled : undefined,
      commonName: typeof system?.corpCaCommonName === "string" ? system.corpCaCommonName : undefined,
      debugLog: typeof system?.corpCaDebugLog === "boolean" ? system.corpCaDebugLog : undefined,
    },
    env,
  );
}
