import { isAdminPolicyFileAbsent, readAdminPolicyFile } from "../lib/admin-policy-file.js";
import { getAdminPolicyPath } from "../permissions/policy-store.js";
import { parsePolicyDocument } from "../shared/configuration-document.js";
import { parseHookConfig, refusingEntries, type HookConfigEntry } from "./hook-config.js";
import { EVERY_TOOL_CALL, type HookEvent } from "./script-hook-types.js";
import { t } from "../i18n/index.js";
import { bindHookConfigPaths, hashHookConfigDefinition, loadHookConfig } from "./hook-config-trust.js";
import { basename, dirname } from "node:path";
import { createLogger } from "../lib/logger.js";

const log = createLogger("hook-source-policy");

export type HookSourceKind = "user" | "system" | "project" | "managed";

export interface HookRuntimePolicy {
  /** The administrator's file is there but cannot be used: what it holds is not known, so tool calls are refused. */
  unreadable?: string;
  /** Definitions of that file that this Ave cannot use and that judge no tool call; the others hold. */
  leftOut?: string[];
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
  const refusing = (reason: string): HookRuntimePolicy => ({ ...closed, unreadable: adminPath,
    managedHooks: refusingEntries(basename(adminPath), t("be_hooks.administratorUnreadable", { path: adminPath, reason }), "managed", EVERY_TOOL_CALL) });
  let bytes: Buffer;
  try {
    bytes = await readAdminPolicyFile(adminPath);
  } catch (error) {
    return await isAdminPolicyFileAbsent(adminPath, error) ? { ...closed, allowManagedHooksOnly: false } : refusing(t("be_hooks.administratorNoRead"));
  }
  let raw: Record<string, unknown>;
  try { raw = parsePolicyDocument(bytes.toString("utf8")); }
  catch { return refusing(t("be_hooks.administratorNoParse")); }
  const parsed = parseHookConfig({ hooks: raw.hooks });
  const judgesTools = (event: HookEvent | undefined) => EVERY_TOOL_CALL.some((call) => call.event === event);
  const unusable = (id: string) => {
    log.warn("Managed hook definition %s cannot be used; tool calls are refused", id);
    return refusing(t("be_hooks.administratorDefinition", { id }));
  };
  const judging = parsed.broken.find(({ id, event }) => id === "hooks" || judgesTools(event));
  if (judging) return unusable(judging.id);
  try { bindHookConfigPaths(parsed.entries, dirname(adminPath)); }
  catch { return refusing(t("be_hooks.administratorNoRead")); }
  const { trustHash: policyHash, errors, fileDependencies } = hashHookConfigDefinition(bytes, parsed.entries);
  // Its program or a script it names cannot be read.
  const unread = errors.length === 0 ? [] : parsed.entries.filter((entry) => hashHookConfigDefinition(bytes, [entry]).errors.length > 0);
  const judgingUnread = unread.find(({ event }) => judgesTools(event));
  if (judgingUnread) return unusable(judgingUnread.id);
  const leftOut = [...parsed.broken, ...unread].map(({ id }) => id);
  if (leftOut.length > 0) log.warn("Managed hook definitions not used: %s", leftOut.join(", "));
  const used = parsed.entries.filter(({ id }) => !leftOut.some((left) => id === left || id.startsWith(`${left}.`)));
  return {
    ...(leftOut.length > 0 ? { leftOut } : {}),
    allowManagedHooksOnly: raw.allowManagedHooksOnly === undefined ? false : raw.allowManagedHooksOnly !== false,
    allowedHttpHookUrls: stringList(raw.allowedHttpHookUrls),
    httpHookAllowedEnvVars: stringList(raw.httpHookAllowedEnvVars).filter((name) => /^[A-Za-z_][A-Za-z0-9_]*$/u.test(name)),
    managedHooks: used.map((entry) => ({ ...entry, hookSource: "managed", configPath: adminPath, reviewedHash: policyHash,
      fileDependencies: fileDependencies.get(entry.id),
      validateTrust: () => {
        try {
          // The hash covers the file and every script, also those of a definition that was left out.
          return loadHookConfig(adminPath).trustHash === policyHash;
        }
        catch { return false; }
      },
    })),
  };
}
