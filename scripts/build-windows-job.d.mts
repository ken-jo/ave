export interface WindowsJobBuildResult {
  sha256: string;
  sourceSha256: string;
  receiptSha256: string;
  launcher: string;
}

export function buildWindowsJob(options?: {
  root?: string;
  arch?: string;
  outDir?: string;
  fixtures?: boolean;
  failureFixture?: boolean;
  queryFailureFixture?: boolean;
  policyReaderFixture?: boolean;
  tokenCapabilitiesFixture?: boolean;
}): WindowsJobBuildResult;
