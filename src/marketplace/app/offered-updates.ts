/** The extension updates the last published status offered, for a refusal that can name the remedy without a lookup. */
import type { PackageUpdateView, UpdatePackageState } from "../../shared/git-marketplace.js";

const OFFERED: ReadonlySet<UpdatePackageState> = new Set(["automatic", "waiting", "needs-review", "manual", "failed"]);
let extensions: ReadonlySet<string> = new Set();

export function recordOfferedUpdates(packages: readonly Pick<PackageUpdateView, "key" | "state">[]): void {
  extensions = new Set(packages.filter(({ key, state }) => key.kind === "plugin" && OFFERED.has(state)).map(({ key }) => key.name));
}

export function isExtensionUpdateOffered(pluginId: string): boolean {
  return extensions.has(pluginId);
}
