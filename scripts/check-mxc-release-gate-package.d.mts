export interface MxcReleaseGatePackageCheck {
  readonly status: "ungated" | "unverified" | "verified";
  readonly file: string;
  readonly payloadSha256?: string;
}
export declare function checkMxcReleaseGatePackage(options: {
  resources: string;
  arch: string;
  verified: boolean;
  payloadSha256?: string;
  appVersion?: string;
  pins?: unknown;
}): Promise<MxcReleaseGatePackageCheck>;
export declare function checkSuppliedMxcReleaseGateRecord(options: {
  directory: string;
  arch: string;
  payloadSha256: string;
  receiptFile?: string;
  appVersion?: string;
  pins?: unknown;
}): Promise<{ readonly status: "supplied"; readonly file: string }>;
export declare function parseArguments(argv: readonly string[]): {
  resources?: string;
  directory?: string;
  supplied?: boolean;
  arch: string;
  verified?: boolean;
  payloadSha256?: string;
};
