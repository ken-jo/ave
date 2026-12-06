/** Only unpackaged staging may use loopback HTTP overrides; keep staging move records separate from production. */
import { join } from "node:path";
import { telemetryLevel } from "../../shared/telemetry-policy.js";
import type { TelemetrySettings } from "../../data/settings-store.js";
import { AVE_SERVICE_BASE_URL, SERVICE_MOVE_RECORD_FILES, ServiceClient, readPolicyServiceBase } from "../../marketplace/service/client.js";
import { getAdminPolicyPath } from "../../permissions/policy-store.js";
import { getAveAppVersion } from "../../shared/app-version.js";
import { aveHome } from "../../shared/ave-home.js";
import { readDevelopmentEnvVar } from "../dev-flags.js";

/** Without telemetry consent, return null without reading the service document. */
export function consentedTelemetryEndpoint(
  settings: () => TelemetrySettings,
  service: Pick<ServiceClient, "ensureResolved" | "telemetryEndpoint">,
): () => string | null | undefined {
  const allowed = () => {
    const current = settings();
    const level = telemetryLevel(current);
    return current.telemetryPromptAnswered === true && (level === "error" || level === "all");
  };
  if (allowed()) service.ensureResolved();
  return () => {
    if (!allowed()) return null;
    service.ensureResolved();
    return service.telemetryEndpoint();
  };
}

export function createServiceClient(
  fetchImpl: typeof fetch,
  stagingBase = readDevelopmentEnvVar("AVE_SERVICE_BASE_URL"),
): ServiceClient {
  return new ServiceClient({
    fetchImpl,
    buildBase: stagingBase ?? AVE_SERVICE_BASE_URL,
    policyBase: () => readPolicyServiceBase(getAdminPolicyPath()),
    statePath: join(aveHome(), "marketplaces", SERVICE_MOVE_RECORD_FILES[stagingBase === undefined ? "production" : "staging"]),
    appVersion: getAveAppVersion(),
    allowLoopbackHttp: stagingBase !== undefined,
  });
}
