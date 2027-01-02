import { isAdminPolicyFileAbsent, readAdminPolicyFile } from "../lib/admin-policy-file.js";
import { getAdminPolicyPath } from "../permissions/policy-store.js";
import { parsePolicyDocument } from "../shared/configuration-document.js";
import { parseHookConfig, refusingEntries, type HookConfigEntry } from "./hook-config.js";
import { EVERY_TOOL_CALL } from "./script-hook-types.js";
import { t } from "../i18n/index.js";
import { bindHookConfigPaths, hashHookConfigDefinition, loadHookConfig } from "./hook-config-trust.js";
import { basename, dirname } from "node:path";
import { createLogger } from "../lib/logger.js";

const log = createLogger("hook-source-policy");

export type HookSourceKind = "user" | "system" | "project" | "managed";

export interface HookRuntimePolicy {
  /** The administrator's file is there but cannot be used: what it holds is not known, so tool calls are refused. */
  unreadable?: string;
  allowManagedHooksOnly: boolean;
  allowedHttpHookUrls: string[];
  httpHookAllowedEnvVars: string[];
  managedHooks: HookConfigEntry[];
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string") ? value : [];
}

/** Only the administrator policy path can supply managed authority or network exceptions. */
export async function loadHookRuntimePolicy(adminPath = getAdminPolicyPath()): Promise<HookRuntimePolicy> {
  const closed: HookRuntimePolicy = {
    allowManagedHooksOnly: true, allowedHttpHookUrls: [], httpHookAllowedEnvVars: [], managedHooks: [],
  };
  const refusing = (): HookRuntimePolicy => ({ ...closed, unreadable: adminPath,
    managedHooks: refusingEntries(basename(adminPath), t("be_hooks.administratorUnreadable", { path: adminPath }), "managed", EVERY_TOOL_CALL) });
  let bytes: Buffer;
  try {
    bytes = await readAdminPolicyFile(adminPath);
  } catch (error) {
    return await isAdminPolicyFileAbsent(adminPath, error) ? { ...closed, allowManagedHooksOnly: false } : refusing();
  }
  let raw: Record<string, unknown>;
  try { raw = parsePolicyDocument(bytes.toString("utf8")); }
  catch { return refusing(); }
  const parsed = parseHookConfig({ hooks: raw.hooks });
  if (parsed.errors.length > 0 || parsed.warnings.length > 0) {
    log.warn("Managed hook configuration is invalid; tool calls are refused");
    return refusing();
  }
  try { bindHookConfigPaths(parsed.entries, dirname(adminPath)); }
  catch { return refusing(); }
  const { trustHash: policyHash, errors, fileDependencies } = hashHookConfigDefinition(bytes, parsed.entries);
  if (errors.length > 0) {
    log.warn("Managed hook configuration has unreadable script anchors; tool calls are refused");
    return refusing();
  }
  return {
    allowManagedHooksOnly: raw.allowManagedHooksOnly === undefined ? false : raw.allowManagedHooksOnly !== false,
    allowedHttpHookUrls: stringList(raw.allowedHttpHookUrls),
    httpHookAllowedEnvVars: stringList(raw.httpHookAllowedEnvVars).filter((name) => /^[A-Za-z_][A-Za-z0-9_]*$/u.test(name)),
    managedHooks: parsed.entries.map((entry) => ({ ...entry, hookSource: "managed", configPath: adminPath, reviewedHash: policyHash,
      fileDependencies: fileDependencies.get(entry.id),
      validateTrust: () => {
        try {
          const current = loadHookConfig(adminPath);
          return current.errors.length === 0 && current.trustHash === policyHash;
        }
        catch { return false; }
      },
    })),
  };
}
