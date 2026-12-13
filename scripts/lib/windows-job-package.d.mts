export const WINDOWS_JOB_BUNDLE_PIN: string;
export const WINDOWS_CONTAINED_JOB_LAUNCHER: string;
export function windowsJobBundlePinDeclaration(sha256: string): string;
export function windowsJobBuildReceiptPath(arch?: string): string;
export function pinWindowsJob(root: string, arch?: string, options?: { containedLauncher?: string }): {
  sha256: string;
  sourceSha256: string;
};
export function recordWindowsJobPackageBuild(input: {
  appOutDir: string;
  arch: string;
  root: string;
  sha256: string;
  sourceSha256: string;
}): void;
export function assertWindowsJobPackageBuild(root: string, arch: string, pin: {
  sha256: string;
  sourceSha256: string;
}): void;
export function assertPackagedWindowsJob(appOutDir: string, arch: string): void;
