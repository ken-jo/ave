import { readdirSync } from "node:fs";
import { join } from "node:path";

/** Every TypeScript source under `dir`, tests left out. */
export function productionSources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "__tests__" ? [] : productionSources(path);
    return /\.tsx?$/u.test(entry.name) ? [path] : [];
  });
}
