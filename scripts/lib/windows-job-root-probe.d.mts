export interface ResolvedJobRootProbe {
  path: string;
  binarySha256: string;
  receiptSha256?: string;
}

export interface ResolveJobRootProbeOptions {
  root?: string;
  arch?: string;
  env?: NodeJS.ProcessEnv;
  expectedReceiptSha256?: string;
  expectedBinarySha256?: string;
}

export function resolveJobRootProbe(options?: ResolveJobRootProbeOptions): ResolvedJobRootProbe;
