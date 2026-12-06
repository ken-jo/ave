import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_GENERATOR_PATH = fileURLToPath(new URL("../generate-ave-icons.cjs", import.meta.url));
// The generator writes the manifest last, marking completed output.
const GENERATED_ASSETS_MANIFEST = join("build", "generated-assets.json");

const errorText = (error) => (error instanceof Error ? error.message : String(error));

// Fresh worktrees lack ignored branding assets required by tests; use the generator manifest as inventory.
export function missingGeneratedAssets({
  cwd = process.cwd(),
  manifestPath = GENERATED_ASSETS_MANIFEST,
} = {}) {
  const manifest = join(cwd, manifestPath);
  if (!existsSync(manifest)) return [manifestPath];
  let listed;
  try {
    listed = JSON.parse(readFileSync(manifest, "utf8"));
  } catch {
    return [manifestPath];
  }
  if (!Array.isArray(listed) || listed.some((entry) => typeof entry !== "string")) {
    return [manifestPath];
  }
  return listed.filter((entry) => !existsSync(join(cwd, entry)));
}

// Generate only missing assets; build preparation and drift checks own regeneration.
export function ensureGeneratedAssets({
  cwd = process.cwd(),
  manifestPath = GENERATED_ASSETS_MANIFEST,
  generatorPath = DEFAULT_GENERATOR_PATH,
  nodeExecPath = process.execPath,
  runSync = spawnSync,
  log = (line) => console.error(line),
  tag = "electron-vitest-assets",
} = {}) {
  const missing = missingGeneratedAssets({ cwd, manifestPath });
  if (missing.length === 0) return { generated: false, missing };
  log(`[${tag}] generating branding assets; missing: ${missing.join(", ")}`);
  const result = runSync(nodeExecPath, [generatorPath], {
    cwd,
    shell: false,
    stdio: "inherit",
    windowsHide: true,
  });
  if (result.error || result.status !== 0) {
    const reason = result.error ? errorText(result.error) : `generator exited ${result.status}`;
    throw new Error(`[${tag}-unavailable] ${reason}`, {
      cause: result.error,
    });
  }
  const stillMissing = missingGeneratedAssets({ cwd, manifestPath });
  if (stillMissing.length > 0) {
    throw new Error(
      `[${tag}-unavailable] generator left assets missing: ${stillMissing.join(", ")}`,
    );
  }
  return { generated: true, missing };
}
