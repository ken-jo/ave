import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { verifiedFileIdentity } from "../../shared/verified-file-identity.js";

/** Admission snapshot for a synthetic repository whose paths are all readable by the test. */
export function admittedGitFixtureEntries(root: string): ReadonlyMap<string, string> {
  const entries = new Map<string, string>();
  const visit = (path: string) => {
    const stat = lstatSync(path, { bigint: true });
    entries.set(path, verifiedFileIdentity(stat));
    if (stat.isDirectory()) for (const name of readdirSync(path)) visit(join(path, name));
  };
  visit(root);
  return entries;
}
