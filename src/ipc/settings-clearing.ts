import type { JsonObject } from "../core-protocol/json.js";
import { isLLMVendor, type LLMVendorSettings } from "../shared/llm-vendor-defaults.js";

type Members = Record<string, unknown>;
const isMembers = (value: unknown): value is Members => typeof value === "object" && value !== null && !Array.isArray(value);

const PROVIDER_SETTINGS = {
  model: true, enableThinking: true, thinkingBudgetTokens: true, outputTokenLimit: true, outputTokenLimitSetByUser: true, contextWindow: true,
  catalogModel: true, imageInput: true, baseUrl: true, wire: true, vertexProject: true, vertexLocation: true, presetModels: true,
} as const satisfies Record<keyof LLMVendorSettings, true>;

/**
 * The settings a window's patch clears by naming them with `undefined`. The store gives that a meaning for a section's own
 * settings and for a provider's. For a member of `llm` itself it means "leave alone", the same as not naming it.
 */
export function clearedSettings(patch: unknown): string[][] {
  if (!isMembers(patch)) return [];
  const cleared: string[][] = [];
  const collect = (members: unknown, path: string[], deep: boolean) => {
    if (!isMembers(members)) return;
    for (const [name, value] of Object.entries(members)) {
      if (value === undefined) cleared.push([...path, name]);
      else if (deep) collect(value, [...path, name], true);
    }
  };
  for (const [section, members] of Object.entries(patch)) {
    if (section !== "llm") collect(members, [section], false);
    else if (isMembers(members) && isMembers(members.vendors)) collect(members.vendors, ["llm", "vendors"], true);
  }
  return cleared;
}

/** `llm.vendors.<vendor>.<setting>`, or one model's `imageInput`: the only settings a patch may clear. */
function isClearable([llm, vendors, vendor, setting, model, ...rest]: readonly string[]): boolean {
  return llm === "llm" && vendors === "vendors" && isLLMVendor(vendor) && setting !== undefined && Object.hasOwn(PROVIDER_SETTINGS, setting)
    && (model === undefined || setting === "imageInput") && rest.length === 0;
}

/** The patch as the window meant it, or null when a name is not a setting it may clear, or also has a value. */
export function restoreClearedSettings(patch: JsonObject, cleared: readonly string[][]): Members | null {
  if (cleared.length === 0) return patch;
  const restored: Members = structuredClone(patch);
  for (const path of cleared) {
    if (!isClearable(path)) return null;
    let members: unknown = restored;
    for (const name of path.slice(0, -1)) members = isMembers(members) && Object.hasOwn(members, name) ? members[name] : undefined;
    const name = path.at(-1);
    if (name === undefined || !isMembers(members) || Object.hasOwn(members, name)) return null;
    members[name] = undefined;
  }
  return restored;
}
