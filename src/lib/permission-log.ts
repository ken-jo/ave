import { createHash, randomUUID } from "node:crypto";
import { isStructuralUuid } from "../shared/dlp-safe-id.js";
import { maskSensitiveData } from "../shared/dlp.js";
import { isPositiveSafeInteger } from "../shared/safe-integer.js";
import { UUID_PATTERN } from "../shared/uuid.js";
import { SHA256_HEX } from "./hex-digest-equal.js";
import { createLogger } from "./logger.js";

const CORRELATION_ID_DIGITS = "ghijklmnop";
const LOG_ID_MAX_LENGTH = 128;
const LOG_ID_TOKEN_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;
const COMPACT_STAGE_UUID_PATTERN = /^[0-9a-f]{12}4[0-9a-f]{3}[89ab][0-9a-f]{15}$/;
const QUARANTINE_SLOT_PREFIX_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[0-9a-f]{12}-$/;
let log: ReturnType<typeof createLogger> | undefined;

type PermissionLogFields = Readonly<Record<string, string | number | boolean | undefined>>;
type PermissionLogLevel = "info" | "warn";
type PermissionLogIdFormat = "token" | "bundled-server" | "local-source" | "graph-hash" | "uuid" | "session" | "workflow-stage" | "workflow-proposal" | "quarantine-slot";

export function createPermissionCorrelationId(): string {
  // Keep UUID entropy while avoiding numeric PII matches in logs and exports.
  return randomUUID().replaceAll("-", "").replace(/\d/g, (digit) => CORRELATION_ID_DIGITS.charAt(Number(digit)));
}

export function logPermissionEvent(
  event: string,
  fields: PermissionLogFields,
  level: PermissionLogLevel = "info",
): void {
  try {
    log ??= createLogger("permissions", true);
    log[level]({ ...fields, event }, event);
  } catch {
    // Log delivery cannot affect permission or execution state.
  }
}

function matchesSessionFormat(value: string): boolean {
  if (isStructuralUuid(value)) return true;
  const [scope, itemOrTemplate, runId, invocationId, ...extra] = value.split(":");
  if (scope === "work-board") {
    return itemOrTemplate !== undefined && runId === undefined && UUID_PATTERN.test(itemOrTemplate);
  }
  return scope === "workflow-output" && extra.length === 0
    && itemOrTemplate !== undefined && /^[1-9][0-9]*$/.test(itemOrTemplate)
    && Number.isSafeInteger(Number(itemOrTemplate))
    && runId !== undefined && UUID_PATTERN.test(runId)
    && invocationId !== undefined && UUID_PATTERN.test(invocationId);
}

function matchesLogIdFormat(value: string, format: PermissionLogIdFormat): boolean {
  switch (format) {
    case "token": return false;
    case "bundled-server": return /^plugin_[a-f0-9]{24}$/.test(value);
    case "local-source": return /^local-[a-f0-9]{32}$/.test(value);
    case "graph-hash": return SHA256_HEX.test(value);
    case "uuid": return UUID_PATTERN.test(value);
    case "session": return matchesSessionFormat(value);
    case "workflow-stage": return COMPACT_STAGE_UUID_PATTERN.test(value);
    case "workflow-proposal": return value.startsWith("proposal-") && UUID_PATTERN.test(value.slice("proposal-".length));
    case "quarantine-slot": return QUARANTINE_SLOT_PREFIX_PATTERN.test(value.slice(0, -36)) && UUID_PATTERN.test(value.slice(-36));
  }
}

/** Use a structural format only for an ID minted by the host or resolved against its record. */
export function permissionLogId(value: unknown, format: PermissionLogIdFormat | "work-item" = "token"): string | undefined {
  if (format === "work-item") {
    if (!isPositiveSafeInteger(value)) return undefined;
    value = String(value);
  }
  if (typeof value !== "string" || value.length > LOG_ID_MAX_LENGTH || /\s/.test(value)) return undefined;
  const structural = format === "work-item" || matchesLogIdFormat(value, format);
  if (!structural && !LOG_ID_TOKEN_PATTERN.test(value)) return undefined;
  // Bound identifiers can contain incidental PII matches. Credentials still require scanning.
  return maskSensitiveData(value, { pii: !structural }).detections.length === 0 ? value : undefined;
}

export function permissionLogDigestId(value: string): string | undefined {
  const digest = createHash("sha256").update(value).digest("hex");
  // Encode the decimal digits outside the hex alphabet to avoid incidental PII matches.
  return permissionLogId(digest.replace(/\d/g, digit => CORRELATION_ID_DIGITS.charAt(Number(digit))));
}

export function permissionLogReasonCode(value: string): string | undefined {
  return value.length <= 128 && /^[a-zA-Z0-9][a-zA-Z0-9_-]*(?::[a-zA-Z0-9][a-zA-Z0-9_-]*)*$/.test(value)
    ? value
    : undefined;
}
