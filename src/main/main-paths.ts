import { resolve } from "node:path";
import { getRuntimePaths } from "./runtime-paths.js";

export { resolveRuntimePathsFromModuleUrl } from "./runtime-paths.js";

const runtimePaths = getRuntimePaths();

const distSrcDir = runtimePaths.distSrcDir;
export const mainDir = runtimePaths.mainDir;
export const projectRoot = runtimePaths.projectRoot;

// Resolve a host-owned asset emitted alongside `preload.cjs` in `dist/src`.
export function runtimeAssetPath(...segments: string[]): string {
  return resolve(distSrcDir, ...segments);
}
