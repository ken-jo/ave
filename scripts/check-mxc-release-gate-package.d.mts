export interface MxcReleaseGatePackageCheck {
  readonly status: "ungated" | "verified";
  readonly file: string;
}
export declare function checkMxcReleaseGatePackage(options: {
  resources: string;
  arch: string;
  verified: boolean;
  appVersion?: string;
  pins?: unknown;
}): Promise<MxcReleaseGatePackageCheck>;
export declare function parseArguments(argv: readonly string[]): { resources: string; arch: string; verified: boolean };
