/** Boot removes interrupted runtime-dependency staging before any install can run. Kept apart from the store so the boot path
 * loads one `rm`, not the extractor, decoder and parsers. */
import { rm } from "node:fs/promises";
import { join } from "node:path";

export const DEPENDENCY_STAGING_DIR = ".staging";

export async function sweepDependencyStaging(runtimeRoot: string): Promise<void> {
  await rm(join(runtimeRoot, DEPENDENCY_STAGING_DIR), { recursive: true, force: true });
}
