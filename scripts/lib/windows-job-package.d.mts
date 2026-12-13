export const WINDOWS_JOB_BUNDLE_PIN: string;
export function windowsJobBundlePinDeclaration(sha256: string): string;
export function buildWindowsJob(root: string, arch?: string): string;
export function recordWindowsJobPackageBuild(input: {
  appOutDir: string;
  arch: string;
  resources: string;
  sha256: string;
}): void;
export function assertPackagedWindowsJob(appOutDir: string, arch: string): void;
