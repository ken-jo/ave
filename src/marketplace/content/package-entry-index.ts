import { canonicalZipEntryPathIdentity } from "../../plugins/zip-entry-path.js";
import { MarketplaceError } from "../errors.js";

type EntryKind = "directory" | "file" | "excluded";

interface Entry {
  path: string;
  kind: EntryKind;
  explicit: boolean;
}

/** Index portable destinations before filtering or materializing entries. */
export class PackageEntryIndex {
  private readonly entries = new Map<string, Entry>();

  add(path: string, kind: EntryKind): void {
    const parts = path.split("/");
    for (let index = 1; index < parts.length; index += 1) {
      this.record(parts.slice(0, index).join("/"), "directory", false);
    }
    this.record(path, kind, true);
  }

  private record(path: string, kind: EntryKind, explicit: boolean): void {
    const key = canonicalZipEntryPathIdentity(path);
    const prior = this.entries.get(key);
    if (prior && (prior.path !== path || prior.kind !== kind || (prior.explicit && explicit))) {
      throw new MarketplaceError("CONTENT_RULE_VIOLATION", `Package entry collides with another destination: ${path}`);
    }
    if (!prior || explicit) this.entries.set(key, { path, kind, explicit });
  }
}
