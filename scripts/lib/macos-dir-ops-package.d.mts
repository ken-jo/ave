import type { MacosDirOpsBuild } from "../build-macos-dir-ops.mjs";
export const MACOS_DIR_OPS_BUNDLE_PIN: string;
export function macosDirOpsBundlePinDeclaration(imageSha256: string): string;
export function recordMacosDirOpsPackageBuild(options: { appOutDir: string; build: MacosDirOpsBuild; bundleDir: string }): void;
export function assertPackagedMacosDirOps(appOutDir: string, resourcesDir: string): void;
export function assertSignedMacosDirOps(appOutDir: string, resourcesDir: string, app: string, options?: {
  verifyAppSeal?: boolean; run?: typeof import("node:child_process").spawnSync;
}): void;
export function verifyReleasedMacosDirOps(resourcesDir: string, packageContract?: string): string;
