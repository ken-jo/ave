/** Boot clears interrupted staging without loading the extractor, decoder or parsers. */
import { join } from "node:path";
import { bindAveHomeFiles } from "../../shared/ave-home-authority.js";

export const DEPENDENCY_STAGING_DIR = ".staging";

export async function sweepDependencyStaging(runtimeRoot: string): Promise<void> {
  const path = join(runtimeRoot, DEPENDENCY_STAGING_DIR);
  await bindAveHomeFiles(path).remove(path, { recursive: true, force: true });
}
