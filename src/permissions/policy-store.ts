

import { basename, dirname, join, resolve } from "node:path";
import { sha256Hex } from "../lib/hex-digest-equal.js";
import { createLogger } from "../lib/logger.js";
import { bindAveHomeFilesSync } from "../shared/ave-home-authority.js";
import { isPlainRecord } from "../shared/is-record.js";
import { aveHome, aveHomeConfigurationDirectory, AveHomeConfigurationUntrustedError } from "../shared/ave-home.js";
import { parsePolicyDocument } from "../shared/configuration-document.js";
import { checkAdminPolicyPath } from "../shared/ave-home-test-guard.js";
import type { AdminPolicyDiagnostic, PolicySource } from "../shared/policy-editability.js";
import { DEFAULT_REQUIRE_EXPLICIT_APPROVAL } from "../shared/policy-editability.js";
import { adminPolicyAbsenceTimedOut, auditAdminPolicyFailure, isAdminPolicyFileAbsent, readAdminPolicyFile } from "../lib/admin-policy-file.js";
import { WindowsPolicyReadError } from "../shared/windows-admin-policy.js";
import { inspectAveHomeConfigurationFile, readAveHomeConfigurationFile, readAveHomeRestrictionSource, resolveConfigurationFile, withAveHomeConfigurationWrite, writeOwnerConfigurationFile } from "../shared/ave-home-configuration-access.js";
const log = createLogger("policy-store");

export const USER_POLICY_FILENAME = "policy.json";

export const userPolicyPath = (home = aveHome()): string => resolve(aveHomeConfigurationDirectory(home), USER_POLICY_FILENAME);

export function getAdminPolicyPath(): string {
  switch (process.platform) {
    case "darwin":
      return "/Library/Application Support/Ave/policy.json";
    case "win32": {
      const path = join(process.env.ProgramData ?? "C:\\ProgramData", "Ave", "policy.json");
      checkAdminPolicyPath(path);
      return path;
    }
    case "linux":
      return "/etc/ave/policy.json";
    default:

      return "/nonexistent/ave/policy.json";
  }
}

export interface PolicyFile {
  version: 1;

  requireExplicitApproval: boolean;

  managed: boolean;
  updatedAt: string;
}

export type PolicyPatch = Partial<Pick<PolicyFile, "requireExplicitApproval">>;

export class PolicyWriteError extends Error {
  constructor(readonly code: "managed" | "invalid-patch" | "unreadable", message: string) {
    super(message);
    this.name = "PolicyWriteError";
  }
}

export function validatePolicyPatch(patch: unknown): PolicyPatch {
  if (!isPlainRecord(patch)
    || Object.keys(patch).some((key) => key !== "requireExplicitApproval")) {
    throw new PolicyWriteError("invalid-patch", "Policy patch contains unsupported fields.");
  }
  const value = patch.requireExplicitApproval;
  if (value !== undefined && typeof value !== "boolean") {
    throw new PolicyWriteError("invalid-patch", "Explicit approval must be a boolean.");
  }
  return value === undefined ? {} : { requireExplicitApproval: value };
}

export interface LoadedPolicy extends PolicyFile, AdminPolicyDiagnostic {
  source: PolicySource;

  adminOverrides?: string[];

  adminPath?: string;
}

function defaultPolicy(): PolicyFile {
  return {
    version: 1,
    requireExplicitApproval: DEFAULT_REQUIRE_EXPLICIT_APPROVAL,
    managed: false,
    updatedAt: new Date().toISOString(),
  };
}

// Read (single file)

// The fields a policy file states, each checked; a field the file does not state is absent. The file is written by hand or by device management (the admin file also carries other sections, such as `marketplaces`), so nothing here trusts its shape: a safety field of the wrong type reads as its safe value, never as "off".
interface StatedPolicy {
  requireExplicitApproval?: boolean;
  managed?: boolean;
  updatedAt?: string;
}

type PolicyFileRead =
  | { status: "absent" }
  // `damaged`: the file was read, and these bytes are no policy. Without it the file could not be read.
  | { status: "invalid"; reason: string; damaged?: Buffer }
  | { status: "valid"; fields: StatedPolicy };

// The safe value of each boolean safety field: explicit approval on, edits locked.
const SAFE_BOOLEANS = { requireExplicitApproval: true, managed: true } as const;

function statedPolicy(filePath: string, parsed: Record<string, unknown>): StatedPolicy {
  const stated: StatedPolicy = {};
  for (const field of Object.keys(SAFE_BOOLEANS) as Array<keyof typeof SAFE_BOOLEANS>) {
    const value = parsed[field];
    if (value === undefined) continue;
    if (typeof value === "boolean") {
      stated[field] = value;
    } else {
      log.error(`${field} in ${filePath} is not a boolean — read as ${SAFE_BOOLEANS[field]}`);
      stated[field] = SAFE_BOOLEANS[field];
    }
  }
  if (typeof parsed.updatedAt === "string") stated.updatedAt = parsed.updatedAt;
  return stated;
}

// A whole policy: what the file states over the defaults, so an unstated requireExplicitApproval stays true.
function completePolicy(stated: StatedPolicy): PolicyFile {
  return { ...defaultPolicy(), ...stated, version: 1 };
}

async function readPolicyFile(filePath: string, source: "admin" | "user" | "locked-user"): Promise<PolicyFileRead> {
  const administrative = source === "admin";
  const invalid = (cause: string, audit = true) => {
    const reason = `invalid policy file at ${filePath}: ${cause}`;
    log.error(reason);
    if (administrative && audit) auditAdminPolicyFailure(reason);
    return { status: "invalid" as const, reason };
  };
  let bytes: Buffer | undefined;
  try {
    bytes = administrative ? await readAdminPolicyFile(filePath)
      : source === "user" && process.platform === "win32" ? await inspectAveHomeConfigurationFile(filePath)
      : readAveHomeConfigurationFile(filePath);
    if (bytes === undefined) return { status: "absent" };
  } catch (err: unknown) {
    if (err instanceof AveHomeConfigurationUntrustedError) throw err;
    const code = (err as NodeJS.ErrnoException | null | undefined)?.code;
    if (await isAdminPolicyFileAbsent(filePath, err)) return { status: "absent" };
    const cause = err instanceof WindowsPolicyReadError ? err.message : `read failed (${typeof code === "string" ? code : "unknown error"})`;
    return invalid(adminPolicyAbsenceTimedOut(err) ? `${cause}; absence check timed out` : cause, false);
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = parsePolicyDocument(bytes.toString("utf8"));
  } catch (error) {
    return { ...invalid((error as Error).message), damaged: bytes };
  }
  return { status: "valid", fields: statedPolicy(filePath, parsed) };
}

// The closed restriction overlay of a user policy that reads as absent (a refused home's unverified root file): only the safety
// booleans, and only when they make Ave stricter. Anything else in the file, and a file that does not parse, applies nothing.
function restrictionOverlay(userPath: string): StatedPolicy {
  const bytes = readAveHomeRestrictionSource(userPath);
  if (bytes === undefined) return {};
  let stated: StatedPolicy;
  try { stated = statedPolicy(userPath, parsePolicyDocument(bytes.toString("utf8"))); }
  catch { return {}; }
  const overlay: StatedPolicy = {};
  for (const field of Object.keys(SAFE_BOOLEANS) as Array<keyof typeof SAFE_BOOLEANS>) {
    if (stated[field] === true) overlay[field] = true;
  }
  return overlay;
}

// Load policy. A valid admin file overrides only the fields it states. An invalid or unreadable admin file requires explicit approval and locks edits. Returned `source` field: - "defaults": no file exists, so defaults are used - "user": only the user file exists - "admin": only the admin file exists - "merged": both exist, with admin overriding user values @param userPath User policy file path (default: ~/.ave/config/policy.json) @param adminPath Admin policy file path (default: getAdminPolicyPath)
export async function loadPolicy(
  userPath = userPolicyPath(),
  adminPath = getAdminPolicyPath(),
  onStep?: PolicyLoadStep,
): Promise<LoadedPolicy> {
  const resolveStarted = performance.now();
  userPath = resolveConfigurationFile(userPath);
  onStep?.("policy-resolve", performance.now() - resolveStarted);
  const loaded = await loadPolicySources(userPath, adminPath, onStep);
  const overlayStarted = performance.now();
  const overlay = restrictionOverlay(userPath);
  onStep?.("policy-overlay", performance.now() - overlayStarted);
  return {
    ...loaded,
    requireExplicitApproval: loaded.requireExplicitApproval || overlay.requireExplicitApproval === true,
    managed: loaded.managed || overlay.managed === true,
  };
}

/** Boot timing only: each read is reported once it returns. */
export type PolicyLoadStep = (step: "policy-resolve" | "policy-user-sync" | "policy-admin-sync" | "policy-admin-read" | "policy-overlay", durationMs: number) => void;

async function loadPolicySources(userPath: string, adminPath: string, onStep?: PolicyLoadStep): Promise<LoadedPolicy> {
  // Each read's synchronous part is timed on its own; whatever either read still awaits lands in policy-admin-read.
  const userStarted = performance.now();
  const userPending = readPolicyFile(userPath, "user");
  onStep?.("policy-user-sync", performance.now() - userStarted);
  // The admin read is asynchronous on every platform; admin-sync times only its synchronous start.
  const adminStarted = performance.now();
  const adminPending = readPolicyFile(adminPath, "admin");
  onStep?.("policy-admin-sync", performance.now() - adminStarted);
  const [userRead, adminRead] = await Promise.all([userPending, adminPending]);
  onStep?.("policy-admin-read", performance.now() - adminStarted);
  const userFile = userRead.status === "valid" ? userRead.fields : null;
  const diagnostic = adminRead.status === "invalid" ? { adminStatus: "invalid" as const, adminReason: adminRead.reason } : {};
  const adminFile: StatedPolicy | null = adminRead.status === "valid"
    ? adminRead.fields
    : adminRead.status === "invalid" ? SAFE_BOOLEANS : null;

  // case 1: neither exists, so use defaults.
  if (!userFile && !adminFile) {
    return { ...defaultPolicy(), source: "defaults" };
  }

  // case 2: only the user file exists.
  if (userFile && !adminFile) {
    return { ...completePolicy(userFile), source: "user" };
  }

  // case 3: only the admin file exists.
  if (!userFile && adminFile) {
    return { ...completePolicy(adminFile), source: "admin", adminPath, ...diagnostic };
  }

  // case 4: both exist, so merge with admin taking precedence over what it states.
  const base = completePolicy(userFile!);
  const overrides: string[] = [];
  const merged = { ...base };

  const adminFields = adminFile!;
  // requireExplicitApproval
  if (adminFields.requireExplicitApproval !== undefined &&
      adminFields.requireExplicitApproval !== base.requireExplicitApproval) {
    merged.requireExplicitApproval = adminFields.requireExplicitApproval;
    overrides.push("requireExplicitApproval");
  }
  // managed: admin true → always true
  if (adminFields.managed === true) {
    merged.managed = true;
    if (!base.managed) overrides.push("managed");
  }
  // updatedAt: use admin's timestamp when merged
  merged.updatedAt = adminFields.updatedAt ?? base.updatedAt;

  return {
    ...merged,
    version: 1,
    source: "merged",
    adminPath,
    adminOverrides: overrides,
    ...diagnostic,
  };
}

// A copy beside the file, named after its content: what a damaged policy said stays with the user when a save replaces it.
function keepDamagedPolicy(userPath: string, bytes: Buffer): void {
  const copy = join(dirname(userPath), `.${basename(userPath)}.damaged-${sha256Hex(bytes).slice(0, 12)}.bak`);
  try {
    bindAveHomeFilesSync(copy).write(copy, bytes, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
}

// User writes accept only policy preferences. Administrative files, including unreadable files,
// and managed user policies keep editing locked.
export async function savePolicy(
  patch: PolicyPatch,
  userPath = userPolicyPath(),
  adminPath = getAdminPolicyPath(),
): Promise<PolicyFile> {
  const validated = validatePolicyPatch(patch);
  return withAveHomeConfigurationWrite(userPath, async (userPath) => {
    // Check admin-dir first.
    const adminFile = await readPolicyFile(adminPath, "admin");
    if (adminFile.status !== "absent") {
      throw new PolicyWriteError("managed", "Policy is managed by IT (admin-dir file exists)");
    }

    const userRead = await readPolicyFile(userPath, "locked-user");
    if (userRead.status === "invalid") {
      if (userRead.damaged === undefined) throw new PolicyWriteError("unreadable", "The policy file cannot be read now, so nothing was saved. Try again.");
      keepDamagedPolicy(userPath, userRead.damaged);
    }
    const existing = userRead.status === "valid" ? userRead.fields : null;

    // A user policy marked managed remains read-only.
    if (existing?.managed === true) {
      throw new PolicyWriteError("managed", "Managed policy cannot be changed by the user.");
    }

    const current = existing ? completePolicy(existing) : defaultPolicy();
    const updated: PolicyFile = {
      ...current,
      ...validated,
      version: 1,
      managed: current.managed, // Users cannot change managed.
      updatedAt: new Date().toISOString(),
    };

    await writeOwnerConfigurationFile(userPath, `${JSON.stringify(updated, null, 2)}\n`, 0o600);

    return updated;
  });
}
