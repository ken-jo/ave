import type { JsonObject } from "../core-protocol/json.js";
import { isLLMVendor, type LLMVendorSettings } from "../shared/llm-vendor-defaults.js";

type Members = Record<string, unknown>;
const isMembers = (value: unknown): value is Members => typeof value === "object" && value !== null && !Array.isArray(value);

const PROVIDER_SETTINGS = {
  model: true, enableThinking: true, thinkingBudgetTokens: true, outputTokenLimit: true, outputTokenLimitSetByUser: true, contextWindow: true,
  catalogModel: true, imageInput: true, baseUrl: true, wire: true, vertexProject: true, vertexLocation: true, presetModels: true,
} as const satisfies Record<keyof LLMVendorSettings, true>;

/** The provider form sends these two as `undefined` when it does not change them, and the store reads that as "leave alone". */
const LEFT_ALONE = new Set(["provider", "marketplaceProviderPresetId"]);

/**
 * The settings a window's patch names with `undefined`, at every level the store merges: a section's settings, the groups inside
 * `appearance`, and each provider's settings. Deeper, `undefined` sits inside one stored value, where it means the same as absent.
 */
export function clearedSettings(patch: unknown): string[][] {
  if (!isMembers(patch)) return [];
  const cleared: string[][] = [];
  const collect = (members: unknown, path: string[], levels: number) => {
    if (!isMembers(members) || levels === 0) return;
    for (const [name, value] of Object.entries(members)) {
      if (value === undefined) cleared.push([...path, name]);
      else collect(value, [...path, name], levels - 1);
    }
  };
  for (const [section, members] of Object.entries(patch)) {
    if (section === "llm" && isMembers(members)) {
      const { vendors, ...own } = members;
      collect(Object.fromEntries(Object.entries(own).filter(([name]) => !LEFT_ALONE.has(name))), ["llm"], 1);
      // A provider, its settings, and the models inside one of them.
      collect(vendors, ["llm", "vendors"], 3);
    } else {
      collect(members, [section], section === "appearance" ? 2 : 1);
    }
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
