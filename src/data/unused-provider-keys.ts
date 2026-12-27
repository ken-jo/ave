import { parseStrictJson } from "../marketplace/catalog/strict-json.js";
import type { LedgerEntry } from "../marketplace/content/ledger.js";
import { isRecord } from "../shared/is-record.js";
import { isMarketplaceProviderPresetId, marketplaceProviderPresetSecretKey } from "../shared/marketplace-package-assets.js";

const entryName = (id: string, revision: string | null) =>
  revision ? `${marketplaceProviderPresetSecretKey(id)}.${revision}` : marketplaceProviderPresetSecretKey(id);

/** The provider key entries a settings document names. Throws unless every provider in it can be read. */
export function namedProviderKeys(text: string): string[] {
  const document = parseStrictJson(text);
  const marketplace = isRecord(document) ? document.marketplace ?? {} : undefined;
  if (!isRecord(marketplace)) throw new Error("Settings document cannot be read whole");
  const { installedProviderPresets: presets = [], contentProviderKeyRevisions: revisions = {} } = marketplace;
  if (!Array.isArray(presets) || !isRecord(revisions)) throw new Error("Settings document cannot be read whole");
  const names = Object.entries(revisions).map(([id, revision]) => {
    if (typeof revision !== "string" || !revision) throw new Error("Settings document cannot be read whole");
    return entryName(id, revision);
  });
  for (const preset of presets) {
    const id: unknown = isRecord(preset) ? preset.providerId : undefined;
    if (typeof id !== "string" || !isMarketplaceProviderPresetId(id)) throw new Error("Settings document cannot be read whole");
    if (!Object.hasOwn(revisions, id)) names.push(entryName(id, null));
  }
  return names;
}

/** The key entries of the installs that each provider's current install or removal replaced. A provider whose newest row was never selected has none. */
export function replacedProviderKeys(rows: readonly LedgerEntry[], selections: Readonly<Record<string, string | null>>): string[] {
  const providers = rows.filter(({ kind }) => kind === "provider");
  const newest = new Map(providers.map((row) => [row.name, row]));
  return [...newest].flatMap(([id, current]) => {
    const selected = selections[`provider:${id}`];
    if (selected === undefined ? !current.settingsBinding?.removed : selected !== current.origin.installId) return [];
    const names = new Set<string>();
    const seen = new Set<LedgerEntry>();
    for (let row = current; !seen.has(row);) {
      seen.add(row);
      const binding: LedgerEntry["settingsBinding"] = row.settingsBinding;
      if (row !== current && !binding?.removed) names.add(entryName(id, binding?.credentialRevision ?? null));
      // A first install or a repaired list says nothing about earlier keys.
      if (!binding?.predecessor) break;
      const previous = providers.find(({ name, origin }) => name === id && origin.installId === binding.predecessor);
      if (!previous) {
        // Only an install from before the list kept them has no row. It used the plain name.
        names.add(entryName(id, null));
        break;
      }
      row = previous;
    }
    return [...names];
  });
}
