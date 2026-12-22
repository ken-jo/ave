export interface StagedWindowsJobCheckout {
  launcher: string;
  receipt: Record<string, unknown>;
  sha256: string;
  sourceSha256: string;
  receiptSha256: string;
}

export function windowsJobPe(arch?: string, dll?: string): Buffer;
export function stageWindowsJobCheckout(root: string, arch?: string): StagedWindowsJobCheckout;
export function recordWindowsJobPackageFixture(appOutDir: string, arch: string): void;
