import data from "./marketplace.json";

/**
 * The official marketplace's catalog at one recorded commit
 * (`scripts/marketplace-snapshot.mjs` writes `marketplace.json`). Pages name
 * packages only through `pkg()`, which fails the build for a name the catalog
 * does not have, so the site cannot show a package that does not exist.
 */

export type Pkg = (typeof data.packages)[number];

export const CATALOG = data.source;
const PACKAGES = data.packages;

export function pkg(name: string): Pkg {
  const found = PACKAGES.find((p) => p.name === name);
  if (!found) throw new Error(`the marketplace catalog at ${CATALOG.commit} has no package "${name}"`);
  return found;
}

export function packagesOf(kind: string): Pkg[] {
  return PACKAGES.filter((p) => p.kind === kind);
}

export const TOTAL = PACKAGES.length;

/** Every package kind the catalog has. */
export const KINDS = Object.keys(data.counts);
