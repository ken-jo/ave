export interface WindowsWindowCaptureBuild {
  readonly helper: string;
  readonly testWindow: string | undefined;
}
export declare const WINDOWS_WINDOW_CAPTURE_TEST_WINDOW: string;
export declare function windowsWindowCaptureOutput(root: string, arch: string, executable?: string): string;
export declare function windowsWindowCaptureCargoArgs(manifest: string, targetDir: string, arch: string, testBuilds?: boolean): string[];
export declare function buildWindowsWindowCapture(options?: {
  root?: string; arch?: string; ifStale?: boolean; testBuilds?: boolean; fetch?: boolean; platform?: NodeJS.Platform;
  log?: (line: string) => void; spawn?: typeof import("node:child_process").spawnSync; env?: NodeJS.ProcessEnv;
}): WindowsWindowCaptureBuild | null;
