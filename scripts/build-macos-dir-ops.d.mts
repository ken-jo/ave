export interface MacosDirOpsBuild {
  readonly helper: string;
  readonly sourceSha256: string;
  readonly binarySha256: string;
  readonly imageSha256: string;
  readonly toolchain: string;
  readonly target: string;
  readonly feature: null;
}
export const MACOS_DIR_OPS_EXECUTABLE: string;
export const MACOS_DIR_OPS_TEST_BUILDS: ReadonlyArray<{ readonly executable: string; readonly feature: string }>;
export function macosDirOpsOutput(root: string, arch: string, executable?: string): string;
export function macosDirOpsCrateFiles(root: string): string[];
export function buildMacosDirOps(options?: {
  root?: string; arch?: string; ifStale?: boolean; testBuilds?: boolean; platform?: NodeJS.Platform;
  log?: (line: string) => void; spawn?: typeof import("node:child_process").spawnSync; env?: NodeJS.ProcessEnv;
}): MacosDirOpsBuild | null;
